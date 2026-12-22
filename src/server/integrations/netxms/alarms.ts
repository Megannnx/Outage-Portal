/**
 * Site outage detection from NetXMS alarms (pull, every netxmsPollSeconds).
 *
 * A site is DOWN when its main router (the critical NetXMS object linked to the site) has
 * an outstanding or acknowledged alarm for a whole-device event (SYS_NODE_DOWN = 28,
 * SYS_NODE_UNREACHABLE = 68). Port/interface alarms, alarms on other devices and alarms
 * on non-critical devices are ignored.
 *
 * The site comes UP when that alarm is gone (terminated/resolved — NetXMS does this when
 * SYS_NODE_UP arrives). An "up" is only ever concluded from a SUCCESSFUL alarm read, so
 * the API being unreachable can never make a down site look restored.
 *
 * Every poll also compares states: a router with an active site-down alarm that the portal
 * holds as "up" (or has no state for) is taken down again, even though that alarm was
 * already seen. A router that drops again within seconds of recovering, a wrong "up", or a
 * re-created router link therefore corrects itself on the next poll.
 *
 * Both directions go through the normal incident engine (processEvent): 3-minute
 * validation, messages, stability check, RFO and reporting all work unchanged.
 * NetXMS calls per poll: one GET /v1/alarms.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "../../db/client";
import { monitoredObjectState, netxmsObjects, siteMonitoringIdentifiers, sites } from "../../db/schema";
import { getSettings } from "../../domain/settings";
import { processEvent } from "../../incidents/lifecycle";
import { healthError, healthOk, raiseAlert, resolveAlert } from "../../lib/alerts";
import { clock } from "../../lib/clock";
import type { NetxmsClient, NxAlarm } from "./client";

const ACTIVE = new Set([0, 1]); // outstanding, acknowledged
/** NetXMS's standard wording for SYS_NODE_DOWN / SYS_NODE_UNREACHABLE, used only when no event code is available. */
const NODE_DOWN_TEXT = /^\s*node (is )?(down|unreachable)\b/i;
/** Full alarm details by alarm id (alarm details never change their event code). */
const detailCache = new Map<number, NxAlarm>();

export interface PollResult { alarms: number; siteDownAlarms: number; downs: number; ups: number; results: { objectId: number; kind: "down" | "up"; result: string; incidentId?: string }[] }

export async function pollNetxmsAlarms(db: DB, client: NetxmsClient): Promise<PollResult> {
  const settings = await getSettings(db);
  const routers = await db.select({ value: siteMonitoringIdentifiers.value }).from(siteMonitoringIdentifiers)
    .where(and(eq(siteMonitoringIdentifiers.matchType, "object_id"), inArray(siteMonitoringIdentifiers.source, ["netxms", "any"]), eq(siteMonitoringIdentifiers.critical, true)));
  const routerIds = new Set(routers.map((r) => Number(r.value)).filter(Number.isFinite));
  // What this poll can prove is true at the moment the list was requested, not after it was processed.
  const askedAt = clock.now();

  let alarms: NxAlarm[];
  try {
    alarms = await client.alarms();
  } catch (e) {
    await healthError(db, "netxms:api", "NetXMS Web API", (e as Error).message);
    const [h] = await db.execute(sql`select consecutive_errors as n from integration_health where key = 'netxms:api'`).then((r) => r.rows as { n: number }[]);
    if ((h?.n ?? 0) >= 3) await raiseAlert(db, "netxms_api_down", "critical", `The portal cannot read alarms from NetXMS (${(e as Error).message}) — site outages are NOT being detected`);
    throw e;
  }
  await healthOk(db, "netxms:api", "NetXMS Web API", { lastPoll: clock.now().toISOString(), alarms: alarms.length });
  // A successful read is proof NetXMS is talking to us (feeds the "NetXMS silent" alert).
  await healthOk(db, "monitoring:netxms", "NetXMS events", { lastEvent: `alarm poll (${alarms.length} active alarms)` });
  await resolveAlert(db, "netxms_api_down");

  // NetXMS 5.0.8's alarm list is a summary without event code or creation time: fetch the full
  // alarm (one GET each, remembered) for active alarms on main routers only.
  const onRouters = alarms.filter((a) => ACTIVE.has(a.state) && routerIds.has(a.source));
  const unclear = new Set<number>(); // routers with an alarm whose details could not be read: never conclude "up"
  for (const a of onRouters) {
    if (a.eventCode) continue;
    let full = detailCache.get(a.id);
    if (!full) {
      try { full = await client.alarm(a.id); detailCache.set(a.id, full); }
      catch (e) { console.error(`[netxms] alarm ${a.id} details:`, (e as Error).message); unclear.add(a.source); continue; }
    }
    a.eventCode = full.eventCode; a.eventName = full.eventName || a.eventName;
    a.creationTime = full.creationTime ?? a.creationTime ?? a.lastChangeTime;
  }
  if (detailCache.size > 2000) detailCache.clear();

  const codes = new Set(settings.netxmsDownEventCodes);
  const siteDown = onRouters.filter((a) => codes.has(a.eventCode) || (!a.eventCode && NODE_DOWN_TEXT.test(a.message)));
  // One alarm per router: the oldest one is when the outage started.
  const firstBySource = new Map<number, NxAlarm>();
  for (const a of siteDown) {
    const cur = firstBySource.get(a.source);
    if (!cur || (a.creationTime?.getTime() ?? Infinity) < (cur.creationTime?.getTime() ?? Infinity)) firstBySource.set(a.source, a);
  }

  const names = new Map((await db.select({ id: netxmsObjects.id, name: netxmsObjects.name }).from(netxmsObjects)
    .where(inArray(netxmsObjects.id, [...routerIds, -1]))).map((r) => [r.id, r.name]));
  const out: PollResult = { alarms: alarms.length, siteDownAlarms: siteDown.length, downs: 0, ups: 0, results: [] };

  for (const [objectId, a] of firstBySource) {
    const r = await processEvent(db, {
      source: "netxms", dedupeKey: `netxms-alarm:${a.id}`, kind: "down",
      eventName: a.eventName || (a.eventCode === 68 ? "SYS_NODE_UNREACHABLE" : "SYS_NODE_DOWN"),
      objectRef: String(objectId), objectName: names.get(objectId) ?? "",
      occurredAt: notInFuture(a.creationTime ?? a.lastChangeTime), raw: { via: "netxms-api", alarm: { ...a } },
    });
    if (r.result !== "duplicate") { out.downs++; out.results.push({ objectId, kind: "down", result: r.result, incidentId: r.incidentId }); }
  }

  // Active site-down alarm, but the portal does not hold the router as down → down (again).
  if (firstBySource.size) {
    const linked = await db.select({ id: siteMonitoringIdentifiers.id, value: siteMonitoringIdentifiers.value, state: monitoredObjectState.state, lastEventId: monitoredObjectState.lastEventId, lastEventAt: monitoredObjectState.lastEventAt })
      .from(siteMonitoringIdentifiers).innerJoin(sites, eq(sites.id, siteMonitoringIdentifiers.siteId))
      .leftJoin(monitoredObjectState, eq(monitoredObjectState.identifierId, siteMonitoringIdentifiers.id))
      .where(and(eq(sites.active, true), eq(siteMonitoringIdentifiers.critical, true), eq(siteMonitoringIdentifiers.matchType, "object_id"),
        inArray(siteMonitoringIdentifiers.source, ["netxms", "any"]), inArray(siteMonitoringIdentifiers.value, [...firstBySource.keys()].map(String))));
    const again = new Set<number>(); // one event covers every site on a shared router
    for (const l of linked) {
      const objectId = Number(l.value), a = firstBySource.get(objectId);
      if (!a || l.state === "down" || again.has(objectId)) continue;
      again.add(objectId);
      const r = await processEvent(db, {
        source: "netxms", dedupeKey: `netxms-alarm:${a.id}:again:${l.lastEventId ?? l.id}`, kind: "down",
        eventName: a.eventName || (a.eventCode === 68 ? "SYS_NODE_UNREACHABLE" : "SYS_NODE_DOWN"),
        objectRef: String(objectId), objectName: names.get(objectId) ?? "",
        occurredAt: later(notInFuture(a.creationTime ?? a.lastChangeTime), l.lastEventAt), raw: { via: "netxms-api", note: "Alarm still active in NetXMS", alarm: { ...a } },
      });
      if (r.result !== "duplicate") { out.downs++; out.results.push({ objectId, kind: "down", result: r.result, incidentId: r.incidentId }); }
    }
  }

  // Routers the portal holds as down whose site-down alarm has cleared → up.
  const downNow = await db.select({ value: siteMonitoringIdentifiers.value, lastEventId: monitoredObjectState.lastEventId, lastEventAt: monitoredObjectState.lastEventAt })
    .from(monitoredObjectState).innerJoin(siteMonitoringIdentifiers, eq(siteMonitoringIdentifiers.id, monitoredObjectState.identifierId))
    .where(and(eq(monitoredObjectState.state, "down"), eq(siteMonitoringIdentifiers.matchType, "object_id"), inArray(siteMonitoringIdentifiers.source, ["netxms", "any"])));
  const handled = new Set<number>(); // a shared router has one row per site; one "up" covers them all
  downNow.sort((x, y) => y.lastEventAt.getTime() - x.lastEventAt.getTime()); // newest first: the "up" must not predate any site's "down"
  for (const d of downNow) {
    const objectId = Number(d.value);
    if (firstBySource.has(objectId) || handled.has(objectId) || unclear.has(objectId)) continue;
    handled.add(objectId);
    const r = await processEvent(db, {
      source: "netxms", dedupeKey: `netxms-cleared:${objectId}:${d.lastEventId ?? "x"}`, kind: "up", eventName: "SYS_NODE_UP",
      objectRef: String(objectId), objectName: names.get(objectId) ?? "",
      occurredAt: later(askedAt, d.lastEventAt), raw: { via: "netxms-api", note: "Site-down alarm no longer active in NetXMS" },
    });
    if (r.result !== "duplicate") { out.ups++; out.results.push({ objectId, kind: "up", result: r.result, incidentId: r.incidentId }); }
  }
  return out;
}

/** The NetXMS and portal clocks can differ: an event is never dated before the one it follows. */
const later = (a: Date, b: Date | null) => (b && b > a ? b : a);

function notInFuture(d: Date | null): Date {
  const now = clock.now();
  return !d || d.getTime() > now.getTime() + 5 * 60_000 ? now : d;
}
