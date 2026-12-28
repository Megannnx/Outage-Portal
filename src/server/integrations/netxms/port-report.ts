/**
 * Daily Managed Networks port report (07:00 Africa/Johannesburg, every day).
 *
 * For the sites under the "Managed Networks (3rd Party Monitoring)" container, list every
 * port whose current state is not its expected state — and only those:
 *   - expected UP but operationally DOWN
 *   - expected DOWN but operationally UP
 *   - expected UP but UNKNOWN: NetXMS cannot read the port
 * and every switch NetXMS cannot reach. Its ports are all "unknown" in NetXMS, so without this
 * the whole switch would be missing from the report.
 * Ports set to Ignore/Auto, unmanaged (status 6) or disabled (status 7) are left out, and so
 * are the ports of unmanaged switches.
 *
 * NetXMS calls (all within the 5.0.8 safety rules): one throttled GET per container and switch
 * below Managed Networks (always fresh: about 350 calls, 2 minutes), three plain filter
 * queries, then one GET per wrong port whose cached copy is older than 20 hours. The portal
 * records the first time it sees each port in the wrong state, because NetXMS does not keep a
 * "down since" time for ports (it does for switches).
 */
import { and, eq, inArray, lt, notInArray, or, sql } from "drizzle-orm";
import { format } from "date-fns";
import type { DB } from "../../db/client";
import { netxmsPortReports, netxmsPortStates } from "../../db/schema";
import { getSettings, type Settings } from "../../domain/settings";
import { enqueue } from "../../scheduler/jobs";
import { clock, addMinutes } from "../../lib/clock";
import { healthError, healthOk } from "../../lib/alerts";
import { inTz, zonedWallTime } from "../../lib/time";
import type { NetxmsClient } from "./client";
import { childrenOf, getObject, upsertSummaries, type CachedObject } from "./objects";
import { runNetxmsScan } from "./scan";

export const PROBLEMS = {
  expected_up_is_down: { label: "Expected up, is down", filter: "type == INTERFACE && expectedState == 0 && operState == 2 && status != 6 && status != 7" },
  expected_down_is_up: { label: "Expected down, is up", filter: "type == INTERFACE && expectedState == 1 && operState == 1 && status != 6 && status != 7" },
  expected_up_unknown: { label: "Expected up, state unknown", filter: "type == INTERFACE && expectedState == 0 && operState == 0 && status != 6 && status != 7" },
} as const;
type PortProblem = keyof typeof PROBLEMS;
export type Problem = PortProblem | "device_unreachable";
/** Shown as the port of a "switch not reachable" row. */
export const WHOLE_SWITCH = "(whole switch)";
const UNMANAGED = 6;
const HOLDS_DEVICES = new Set(["container", "rack", "cluster", "chassis"]);
const FIELDS = ["expectedState", "operState", "adminState", "status"];

const EXPECTED: Record<string, string> = { "0": "Up", "1": "Down", "2": "Ignore", "3": "Auto" };
const OPER: Record<string, string> = { "0": "Unknown", "1": "Up", "2": "Down", "3": "Testing", "4": "Unknown", "5": "Dormant", "6": "Not present", "7": "Lower layer down" };
const ADMIN: Record<string, string> = { "0": "Unknown", "1": "Enabled", "2": "Shut down", "3": "Testing" };

export interface PortRow {
  siteId: number; site: string; deviceId: number; device: string; deviceIp: string; deviceAlias: string; deviceDownSince: string | null;
  interfaceId: number; port: string; alias: string; description: string; speed: string;
  expected: string; actual: string; admin: string; problem: Problem; problemLabel: string;
  since: string; newToday: boolean;
}
export interface PortReportSummary {
  container: string; sitesInContainer: number; excludedSites?: string[]; sitesAffected: number; devicesAffected: number;
  problemPorts: number; newToday: number; interfacesChecked: number; apiCalls: number;
  devicesChecked: number; devicesUnreachable: number; unknownPorts: number; devicesUnreadable: number;
  recipients: string[]; delivery: string;
}

const HOUR = 3600_000;

export function reportDate(d = clock.now()): string { return format(inTz(d), "yyyy-MM-dd"); }

function reportDueAt(s: Settings, now = clock.now()): Date {
  const [h, m] = s.netxmsReportTime.split(":").map(Number);
  return zonedWallTime(now, h, m);
}

/** Called from the worker sweep: queue today's report once the report time has passed. */
export async function maybeScheduleDailyReport(db: DB, s?: Settings) {
  const settings = s ?? await getSettings(db);
  const now = clock.now();
  const dueAt = reportDueAt(settings, now);
  if (now < dueAt) return null;
  const date = reportDate(now);
  const [row] = await db.insert(netxmsPortReports).values({ reportDate: date, trigger: "schedule" }).onConflictDoNothing().returning();
  let id = row?.id;
  if (!id) {
    // A manual run earlier today (before the report time) does not replace the scheduled one.
    const [r] = await db.update(netxmsPortReports).set({ trigger: "schedule", status: "queued", error: null })
      .where(and(eq(netxmsPortReports.reportDate, date), eq(netxmsPortReports.trigger, "manual"), lt(netxmsPortReports.createdAt, dueAt), sql`${netxmsPortReports.status} <> 'running'`))
      .returning();
    id = r?.id;
  }
  if (!id) return null;
  await enqueue(db, { kind: "netxms_port_report", runAt: now, dedupeKey: `netxms-report:${date}`, payload: { reportId: id }, maxAttempts: 6 });
  return id;
}

/** A report still "running" after this long was cut off (the worker restarted while making it). */
const STUCK_MINUTES = 30;
const cutOff = () => lt(netxmsPortReports.startedAt, addMinutes(clock.now(), -STUCK_MINUTES));

/** Called from the worker sweep: make today's cut-off report again, and mark an older one as failed. */
export async function recoverStuckReports(db: DB) {
  const stuck = await db.update(netxmsPortReports).set({ status: "failed", error: "The worker stopped while this report was being made" })
    .where(and(eq(netxmsPortReports.status, "running"), cutOff())).returning();
  for (const r of stuck.filter((x) => x.reportDate === reportDate())) {
    await db.update(netxmsPortReports).set({ status: "queued", error: null }).where(eq(netxmsPortReports.id, r.id));
    await enqueue(db, { kind: "netxms_port_report", runAt: clock.now(), dedupeKey: `netxms-report:${r.reportDate}`, payload: { reportId: r.id }, maxAttempts: 6 });
  }
  return stuck.length;
}

/** "Run now" from the admin page: (re)builds today's report. */
export async function requestPortReport(db: DB) {
  const date = reportDate();
  await db.insert(netxmsPortReports).values({ reportDate: date, trigger: "manual" })
    .onConflictDoUpdate({ target: netxmsPortReports.reportDate, set: { status: "queued", error: null }, setWhere: or(sql`${netxmsPortReports.status} <> 'running'`, cutOff()) });
  const [row] = await db.select().from(netxmsPortReports).where(eq(netxmsPortReports.reportDate, date));
  await enqueue(db, { kind: "netxms_port_report", runAt: clock.now(), dedupeKey: `netxms-report:${date}`, payload: { reportId: row.id }, maxAttempts: 3 });
  return row;
}

export async function runPortReport(db: DB, client: NetxmsClient, reportId: string) {
  // Claim the report; a second worker that picks the job up while it is still running backs off.
  const [claimed] = await db.update(netxmsPortReports).set({ status: "running", startedAt: clock.now(), error: null })
    .where(and(eq(netxmsPortReports.id, reportId), or(sql`${netxmsPortReports.status} <> 'running'`, cutOff())))
    .returning();
  if (!claimed) return null;
  const callsBefore = client.calls;
  try {
    let settings = await getSettings(db);
    if (!settings.netxmsManagedNetworksId) { await runNetxmsScan(db, client); settings = await getSettings(db); }
    const containerId = settings.netxmsManagedNetworksId;
    if (!containerId) throw new Error(`NetXMS container "${settings.netxmsManagedNetworksName}" was not found — check the name in Admin › Policies or the NetXMS user's access`);
    const container = await getObject(db, client, containerId, 0);

    // Every switch below the container, with its ports and whether NetXMS can reach it right now.
    const excluded = new Set(settings.netxmsReportExcludeSites.map(normName));
    const { devices, sites, excludedSites, unreadable } = await listDevices(db, client, container, excluded);
    // Never let "NetXMS listed nothing" look like "every port is in its expected state".
    if (!devices.length) throw new Error(`NetXMS listed no switches under "${container.name}" — check the NetXMS user's access to that container`);

    const now = clock.now();
    const found = new Map<number, { problem: PortProblem; name: string; alias: string; fields: Record<string, string> }>();
    for (const [problem, p] of Object.entries(PROBLEMS) as [PortProblem, (typeof PROBLEMS)[PortProblem]][]) {
      const rows = await client.query(p.filter, FIELDS);
      await upsertSummaries(db, rows);
      for (const r of rows) found.set(r.object.id, { problem, name: r.object.name, alias: r.object.alias, fields: r.fields });
    }

    const out: PortRow[] = [];
    const inScope: { id: number; problem: Problem; nodeId: number }[] = [];
    for (const { site, node } of devices) {
      if (Number((node.details as any).status) === UNMANAGED) continue; // not monitored in NetXMS
      const downSince = downSinceOf(node);
      const base = { siteId: site.id, site: site.name, deviceId: node.id, device: node.name, deviceIp: node.primaryIp, deviceAlias: node.alias, deviceDownSince: downSince };
      if (downSince) out.push({
        ...base, interfaceId: node.id, port: WHOLE_SWITCH, alias: "", description: "", speed: "", expected: "Up", actual: "Not reachable", admin: "",
        problem: "device_unreachable", problemLabel: "Switch not reachable", since: downSince, newToday: reportDate(new Date(downSince)) === claimed.reportDate,
      });
      for (const id of childrenOf(node)) {
        const f = found.get(id);
        if (!f) continue;
        // NetXMS gives a device whose ports it never read one made-up port called "unknown"; the switch row says it all.
        if (downSince && f.name.trim().toLowerCase() === "unknown") continue;
        const unknown = f.problem === "expected_up_unknown";
        const iface = unknown ? null : await getObject(db, client, id, 20 * HOUR); // fresh port details daily
        const d = (iface?.details ?? {}) as Record<string, any>;
        const row: PortRow = {
          ...base, interfaceId: id, port: iface?.name || f.name, alias: String(d.ifAlias ?? iface?.alias ?? f.alias ?? ""), description: String(d.description ?? ""),
          speed: fmtSpeed(d.speed), expected: EXPECTED[f.fields.expectedState] ?? f.fields.expectedState, actual: OPER[f.fields.operState] ?? f.fields.operState,
          admin: ADMIN[f.fields.adminState] ?? f.fields.adminState ?? "", problem: f.problem, problemLabel: PROBLEMS[f.problem].label,
          since: "", newToday: false,
        };
        if (unknown && downSince) row.since = downSince; // unknown because the switch does not answer
        else inScope.push({ id, problem: f.problem, nodeId: node.id });
        out.push(row);
      }
    }

    // First-seen bookkeeping: keep the time while the problem persists, reset when it changes, drop when fixed.
    for (const p of inScope) {
      await db.insert(netxmsPortStates).values({ interfaceId: p.id, nodeId: p.nodeId, problem: p.problem, firstSeenAt: now, lastSeenAt: now })
        .onConflictDoUpdate({
          target: netxmsPortStates.interfaceId,
          set: {
            nodeId: p.nodeId, lastSeenAt: now, problem: p.problem,
            firstSeenAt: sql`case when ${netxmsPortStates.problem} = ${p.problem} then ${netxmsPortStates.firstSeenAt} else ${now.toISOString()}::timestamptz end`,
          },
        });
    }
    const ids = inScope.map((p) => p.id);
    await db.delete(netxmsPortStates).where(ids.length ? notInArray(netxmsPortStates.interfaceId, ids) : sql`true`);
    const states = new Map((ids.length ? await db.select().from(netxmsPortStates).where(inArray(netxmsPortStates.interfaceId, ids)) : []).map((s) => [s.interfaceId, s]));
    for (const r of out) {
      if (r.since) continue; // dated by NetXMS (switch not reachable)
      const st = states.get(r.interfaceId);
      r.since = (st?.firstSeenAt ?? now).toISOString();
      // By report day, not by hours: two daily runs are rarely exactly 24 hours apart.
      r.newToday = !!st && reportDate(st.firstSeenAt) === claimed.reportDate;
    }
    const whole = (r: PortRow) => r.problem === "device_unreachable" ? 0 : 1;
    out.sort((a, b) => a.site.localeCompare(b.site) || a.device.localeCompare(b.device, undefined, { numeric: true }) || whole(a) - whole(b) || a.port.localeCompare(b.port, undefined, { numeric: true }));

    const wrong = out.filter((r) => r.problem === "expected_up_is_down" || r.problem === "expected_down_is_up");
    const summary: PortReportSummary = {
      container: container.name || settings.netxmsManagedNetworksName, sitesInContainer: sites, excludedSites,
      devicesChecked: devices.length, devicesUnreachable: out.filter((r) => r.problem === "device_unreachable").length,
      unknownPorts: out.filter((r) => r.problem === "expected_up_unknown").length, devicesUnreadable: unreadable,
      sitesAffected: new Set(out.map((r) => r.siteId)).size, devicesAffected: new Set(out.map((r) => r.deviceId)).size,
      problemPorts: wrong.length, newToday: out.filter((r) => r.newToday).length, interfacesChecked: found.size, apiCalls: client.calls - callsBefore,
      recipients: settings.netxmsReportRecipients,
      delivery: settings.netxmsReportRecipients.length ? "Recipients set — emailing is not built yet" : "Not sent — recipients still to be decided (shown in the portal only)",
    };
    await db.update(netxmsPortReports).set({ status: "done", generatedAt: clock.now(), containerId, summary, rows: out, error: null }).where(eq(netxmsPortReports.id, reportId));
    await healthOk(db, "netxms:port_report", "NetXMS daily port report", { date: claimed.reportDate, problemPorts: wrong.length, devicesUnreachable: summary.devicesUnreachable });
    return { summary, rows: out };
  } catch (e) {
    await db.update(netxmsPortReports).set({ status: "failed", error: (e as Error).message.slice(0, 1000) }).where(eq(netxmsPortReports.id, reportId));
    await healthError(db, "netxms:port_report", "NetXMS daily port report", (e as Error).message);
    throw e;
  }
}

/** Walk down from the Managed Networks container: its sites, and the switches in each (also in sub-containers). */
async function listDevices(db: DB, client: NetxmsClient, container: CachedObject, excluded: Set<string>) {
  const devices: { site: CachedObject; node: CachedObject }[] = [];
  const excludedSites: string[] = [];
  const seen = new Set<number>([container.id]);
  let sites = 0, unreadable = 0;
  for (const siteId of childrenOf(container)) {
    const site = await getObject(db, client, siteId, 0);
    if (site.class !== "container") continue;
    if (excluded.has(normName(site.name))) { excludedSites.push(site.name); continue; } // before any further NetXMS calls
    sites++;
    const queue = childrenOf(site);
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const o = await getObject(db, client, id, 0);
      if ((o.details as any).unreadable) unreadable++;
      else if (o.class === "node") devices.push({ site, node: o });
      else if (HOLDS_DEVICES.has(o.class)) queue.push(...childrenOf(o));
    }
  }
  return { devices, sites, excludedSites, unreadable };
}

/** When NetXMS lost contact with a switch (ISO), or null while it answers. */
function downSinceOf(node: CachedObject): string | null {
  const v = (node.details as any).downSince;
  const t = v ? new Date(typeof v === "number" ? v * 1000 : v) : null;
  return t && Number.isFinite(t.getTime()) && t.getTime() > 0 ? t.toISOString() : null;
}

function normName(s: string): string { return s.trim().replace(/\s+/g, " ").toLowerCase(); }

function fmtSpeed(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1e9) return `${+(n / 1e9).toFixed(1)} Gbit/s`;
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)} Mbit/s`;
  return `${+(n / 1e3).toFixed(1)} kbit/s`;
}

export function portReportCsv(rows: PortRow[]): string {
  const cols: [keyof PortRow, string][] = [["site", "Site"], ["device", "Device"], ["deviceAlias", "Device alias"], ["deviceIp", "Device IP"], ["port", "Port"], ["alias", "Alias"], ["description", "Description"],
    ["speed", "Speed"], ["expected", "Expected"], ["actual", "Actual"], ["admin", "Admin state"], ["problemLabel", "Problem"], ["since", "Wrong since (first seen by portal)"]];
  const esc = (v: unknown) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s; };
  return [cols.map((c) => c[1]).join(","), ...rows.map((r) => cols.map(([k]) => esc(r[k])).join(","))].join("\r\n");
}
