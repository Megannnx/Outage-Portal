/**
 * NetXMS Web API integration (pull): alarm-driven site outages, device-ID scan and the
 * daily Managed Networks port report — against a fake NetXMS 5.0.8 API.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { setup, run, advance, setTime, incidentFor, s, type World } from "./helpers";
import { NetxmsClient, setNetxmsClientForTests, assertPlainFilter } from "@/server/integrations/netxms/client";
import { pollNetxmsAlarms } from "@/server/integrations/netxms/alarms";
import { applyCodeProposals, matchSiteToContainer, runNetxmsScan, siteKey, srAbbreviation } from "@/server/integrations/netxms/scan";
import { maybeScheduleDailyReport, requestPortReport, portReportCsv, runPortReport, type PortRow } from "@/server/integrations/netxms/port-report";
import { deviceHeading, groupReport, reportText, sinceText } from "@/lib/port-report-text";
import { getSettings, updateSettings } from "@/server/domain/settings";
import { drain } from "@/server/scheduler/runner";

type Obj = Record<string, any>;
interface Fake {
  token: string; logins: number; alarms: Obj[]; alarmsFail: boolean; alarmDetails: Record<number, Obj>;
  objects: Record<number, Obj>; forbidden: Set<number>;
  query: (filter: string) => Obj[];
  calls: { method: string; path: string; body?: any }[];
}

function fakeNetxms(init: Partial<Fake> = {}) {
  const f: Fake = { token: "tok-1", logins: 0, alarms: [], alarmsFail: false, alarmDetails: {}, objects: {}, forbidden: new Set(), query: () => [], calls: [], ...init };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (url: string, req: RequestInit) => {
    const path = new URL(url).pathname;
    const body = req.body ? JSON.parse(String(req.body)) : undefined;
    f.calls.push({ method: req.method ?? "GET", path, body });
    if (path === "/v1/login") {
      if (body.username !== "portal" || body.password !== "secret") return json(401, {});
      f.logins++;
      return json(201, { token: f.token, userId: 9 });
    }
    if ((req.headers as Record<string, string>).authorization !== `Bearer ${f.token}`) return json(401, {});
    if (path === "/v1/alarms") { if (f.alarmsFail) throw new TypeError("fetch failed"); return json(200, f.alarms); }
    const al = /^\/v1\/alarms\/(\d+)$/.exec(path);
    if (al) return f.alarmDetails[Number(al[1])] ? json(200, f.alarmDetails[Number(al[1])]) : json(404, {});
    if (path === "/v1/objects/query") {
      const oper = /operState == (\d)/.exec(body.query)?.[1]; // like NetXMS: only rows in the state asked for
      return json(200, f.query(body.query).filter((r) => !oper || r.fields?.operState === undefined || r.fields.operState === oper));
    }
    const m = /^\/v1\/objects\/(\d+)$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      if (f.forbidden.has(id)) return json(403, { reason: "access denied" });
      return f.objects[id] ? json(200, f.objects[id]) : json(404, {});
    }
    return json(404, {});
  }) as unknown as typeof fetch;
  const client = new NetxmsClient({ url: "http://nx.test:8000", user: "portal", password: "secret", minIntervalMs: 0, timeoutMs: 1000, queryTimeoutMs: 1000 }, fetchImpl, async () => {});
  return { f, client };
}

const row = (id: number, cls: string, name: string, fields: Record<string, string> = {}) => ({ object: { id, guid: "", class: cls, name, alias: "", category: 0, timestamp: 0, status: 0 }, fields });
const alarm = (id: number, source: number, eventCode: number, extra: Obj = {}) => ({ id, source, eventCode, eventName: "", state: 0, severity: 4, message: "", key: "", creationTime: "2026-11-16T06:00:00Z", lastChangeTime: "2026-11-16T06:00:00Z", ...extra });

let w: World;
beforeEach(async () => { w = await setup(); });
afterEach(() => setNetxmsClientForTests(undefined));

describe("NetXMS client safety", () => {
  it("refuses scripted queries before anything is sent", async () => {
    const { f, client } = fakeNetxms();
    for (const bad of ["with x = { $object->node->name } type == INTERFACE", "type == NODE; x()", "$node->name == 'a'"])
      await expect(client.query(bad)).rejects.toThrow(/scripted query/);
    expect(f.calls).toHaveLength(0);
    expect(() => assertPlainFilter("type == INTERFACE && expectedState == 0 && operState == 2 && status != 6 && status != 7")).not.toThrow();
  });

  it("logs in again once when NetXMS restarted and the token died", async () => {
    const { f, client } = fakeNetxms();
    await client.alarms();
    f.token = "tok-2"; // netxmsd restart
    await client.alarms();
    expect(f.logins).toBe(2);
  });
});

describe("Site outages from NetXMS alarms", () => {
  it("only a node-down alarm on the site's main router opens an incident; the site comes up when the alarm clears", async () => {
    const { f, client } = fakeNetxms({
      alarms: [
        alarm(1, 2001, 5),   // interface down on HZD's main router → ignored
        alarm(2, 5555, 28),  // node down on a device that is no site's main router → ignored
        alarm(3, 1001, 28),  // DWV main router down → site down
      ],
    });
    const r = await pollNetxmsAlarms(w.db, client);
    expect(r.downs).toBe(1);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("validating");
    expect(await incidentFor(w.db, w.hzd.id)).toBeUndefined();
    expect((await w.db.select().from(s.alerts)).some((a) => a.key.includes("5555"))).toBe(false);

    expect((await pollNetxmsAlarms(w.db, client)).downs).toBe(0); // same alarm again → nothing new
    await run(w.db, 4);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("active");

    f.alarms = [alarm(1, 2001, 5)]; // DWV alarm terminated (SYS_NODE_UP)
    expect((await pollNetxmsAlarms(w.db, client)).ups).toBe(1);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("restoring");
  });

  it("one router shared by two sites: each site gets its own incident, and both restore together", async () => {
    // Like the Anemoon SR serving Annemoon Estate and Annemoon Village.
    await w.db.insert(s.siteMonitoringIdentifiers).values({ siteId: w.hzd.id, source: "netxms", matchType: "object_id", value: "1001", label: "shared SR" });
    const { f, client } = fakeNetxms({ alarms: [alarm(11, 1001, 28)] });
    const r = await pollNetxmsAlarms(w.db, client);
    expect(r.downs).toBe(1);
    const dwvInc = await incidentFor(w.db, w.dwv.id), hzdInc = await incidentFor(w.db, w.hzd.id);
    expect([dwvInc.phase, hzdInc.phase]).toEqual(["validating", "validating"]);
    expect(dwvInc.id).not.toBe(hzdInc.id);
    expect(await pollNetxmsAlarms(w.db, client)).toMatchObject({ downs: 0 }); // nothing new on the next read
    await run(w.db, 4);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("active");
    expect((await incidentFor(w.db, w.hzd.id)).phase).toBe("active");
    f.alarms = [];
    expect((await pollNetxmsAlarms(w.db, client)).ups).toBe(1); // one "up" covers both sites
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("restoring");
    expect((await incidentFor(w.db, w.hzd.id)).phase).toBe("restoring");
    const events = await w.db.select().from(s.monitoringEvents).where(eq(s.monitoringEvents.objectRef, "1001"));
    expect(new Set(events.map((e) => e.siteId)).size).toBe(2);
  });

  it("NetXMS 5.0.8 summary list (no event code): details are fetched for main-router alarms only, once", async () => {
    // Exactly the shape netxms5 returned on 3 Dec 2026: id, severity, state, source, message, lastChangeTime.
    const { f, client } = fakeNetxms({
      alarms: [
        { id: 9101, severity: 4, state: 0, source: 1001, message: "Node down", lastChangeTime: "2026-11-16T06:00:00Z" },
        { id: 9102, severity: 2, state: 0, source: 1001, message: "Interface \"pppoe-out-Tarana\" changed state to DOWN", lastChangeTime: "2026-11-16T05:00:00Z" },
        { id: 9103, severity: 2, state: 0, source: 7777, message: "Node down", lastChangeTime: "2026-11-16T05:00:00Z" }, // not a main router
      ],
      alarmDetails: {
        9101: { id: 9101, source: 1001, eventCode: 28, eventName: "SYS_NODE_DOWN", state: 0, creationTime: "2026-11-16T06:00:00Z", message: "Node down" },
        9102: { id: 9102, source: 1001, eventCode: 5, eventName: "SYS_IF_DOWN", state: 0, creationTime: "2026-11-16T05:00:00Z", message: "Interface down" },
      },
    });
    const r = await pollNetxmsAlarms(w.db, client);
    expect(r.downs).toBe(1);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("validating");
    const detailCalls = () => f.calls.filter((c) => /^\/v1\/alarms\/\d+$/.test(c.path)).map((c) => c.path);
    expect(detailCalls().sort()).toEqual(["/v1/alarms/9101", "/v1/alarms/9102"]); // never 9103 (not a main router)
    await pollNetxmsAlarms(w.db, client);
    expect(detailCalls()).toHaveLength(2); // remembered, not fetched again
  });

  it("an unreachable API never marks a down site as restored, and alerts after 3 failed reads", async () => {
    const { f, client } = fakeNetxms({ alarms: [alarm(7, 1001, 68)] }); // SYS_NODE_UNREACHABLE
    await pollNetxmsAlarms(w.db, client);
    await run(w.db, 4);
    f.alarmsFail = true;
    for (let i = 0; i < 3; i++) await expect(pollNetxmsAlarms(w.db, client)).rejects.toThrow();
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("active");
    const alerts = await w.db.select().from(s.alerts);
    expect(alerts.some((a) => a.key === "netxms_api_down" && !a.resolvedAt)).toBe(true);
    f.alarmsFail = false;
    await pollNetxmsAlarms(w.db, client);
    expect((await w.db.select().from(s.alerts)).some((a) => a.key === "netxms_api_down" && !a.resolvedAt)).toBe(false);
  });
});

describe("Device-ID scan", () => {
  it("stores IDs, finds Managed Networks, links main routers only when unambiguous", async () => {
    const [kng] = await w.db.insert(s.sites).values({ code: "KNG", name: "Kingsview" }).returning();
    const [sil] = await w.db.insert(s.sites).values({ code: "SIL", name: "Silver Leaf" }).returning();
    const [edh] = await w.db.insert(s.sites).values({ code: "EDH", name: "Edward Heights" }).returning();
    const [dlm] = await w.db.insert(s.sites).values({ code: "DLM2", name: "Delmore" }).returning(); // provisional code
    await w.db.insert(s.siteMonitoringIdentifiers).values({ siteId: kng.id, source: "netxms", matchType: "ip", value: "10.75.5.1" });
    const { f, client } = fakeNetxms({
      query: (q) => q === "type == NODE" ? [
        row(2001, "node", "HZD L3GR10", { primaryIP: "10.75.9.1" }), row(3001, "node", "MDW L3GR10"), row(3002, "node", "MDW L3GR11"),
        row(4005, "node", "KNG-CORE", { primaryIP: "10.75.5.1" }),
        row(4006, "node", "SIL SR"), row(4007, "node", "SIL2 SR"),
        row(4008, "node", "EDH L3GR10"), row(4009, "node", "EDH L2ACS1"),
        row(4010, "node", "DLM SR"), row(4013, "node", "DLM L2ACS21"),
        row(4011, "node", "DWV SR"), row(4012, "node", "XYZ SR"),
      ] : q === "type == CONTAINER" ? [
        row(500, "container", "Managed Networks (3rd Party Monitoring)"), row(501, "container", "Illovo Central"), row(502, "container", "Oxford Five One"), row(600, "container", "FMAS"),
        row(700, "container", "Delmore"), row(701, "container", "Dowerview"), row(702, "container", "The Silver Leaf"), row(703, "container", "Nowhere Estate"),
      ] : [],
      objects: {
        500: { id: 500, class: "container", name: "Managed Networks (3rd Party Monitoring)", parents: [2] }, 501: { id: 501, name: "Illovo Central", parents: [500] },
        502: { id: 502, name: "Oxford Five One", parents: [500] }, 600: { id: 600, name: "FMAS", parents: [2] },
        700: { id: 700, name: "Delmore", parents: [600] }, 701: { id: 701, name: "Dowerview", parents: [600] }, 702: { id: 702, name: "The Silver Leaf", parents: [600] }, 703: { id: 703, name: "Nowhere Estate", parents: [600] },
        4006: { id: 4006, class: "node", name: "SIL SR", parents: [1833, 702] }, 4007: { id: 4007, class: "node", name: "SIL2 SR", parents: [702] },
        4010: { id: 4010, class: "node", name: "DLM SR", primaryIp: "10.75.70.1", parents: [700] }, 4011: { id: 4011, class: "node", name: "DWV SR", parents: [701] },
        4012: { id: 4012, class: "node", name: "XYZ SR", parents: [703] },
      },
      forbidden: new Set([1833]),
    });
    const r = await runNetxmsScan(w.db, client);

    expect(f.calls.filter((c) => c.path === "/v1/objects/query").map((c) => c.body.query)).toEqual(["type == NODE", "type == CONTAINER"]);
    expect((await getSettings(w.db)).netxmsManagedNetworksId).toBe(500);
    expect(r.summary.managedNetworks?.sites.map((x) => x.id)).toEqual([501, 502]);
    expect(r.summary.linked.map((l) => [l.code, l.objectId])).toEqual([["EDH", 4008], ["KNG", 4005]]);
    // Container "Delmore" holds DLM SR → change the provisional code; "Dowerview" holds DWV SR → replace the L3 link.
    expect(r.summary.proposals?.map((p) => [p.code, p.newCode, p.srId, p.action])).toEqual([["DLM2", "DLM", 4010, "change"], ["DWV", "DWV", 4011, "link"]]);
    expect(r.summary.proposals?.[1].replaces).toBe("DWV L3GR10");
    expect(r.summary.containersWithoutSite?.map((c) => c.name)).toEqual(["Nowhere Estate"]);
    const review = new Map(r.review.map((x) => [x.code, x]));
    expect(review.get("SIL")?.reason).toMatch(/holds 2 SR/); // "The Silver Leaf" has two SRs → a person chooses
    expect(review.get("SIL")?.candidates.map((c) => c.id)).toEqual([4006, 4007]);
    expect(review.has("HZD")).toBe(false);
    const links = await w.db.select().from(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.siteId, edh.id));
    expect(links).toMatchObject([{ matchType: "object_id", value: "4008", critical: true }]);
    const cached = await w.db.select().from(s.netxmsObjects).where(eq(s.netxmsObjects.id, 4005));
    expect(cached[0]).toMatchObject({ name: "KNG-CORE", primaryIp: "10.75.5.1", class: "node" });

    // Apply: codes follow NetXMS, the SR becomes the only main router.
    const res = await applyCodeProposals(w.db, w.admin);
    expect(res.skipped).toEqual([]);
    expect((await w.db.select().from(s.sites).where(eq(s.sites.id, dlm.id)))[0].code).toBe("DLM");
    const dwvLinks = await w.db.select().from(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.siteId, w.dwv.id));
    expect(dwvLinks.filter((i) => i.critical && i.matchType === "object_id").map((i) => i.value)).toEqual(["4011"]);
    expect(dwvLinks.some((i) => i.matchType === "name_exact")).toBe(true); // non-critical identifiers are kept
    const audits = await w.db.select().from(s.auditLogs).where(eq(s.auditLogs.action, "site.code_changed"));
    expect(audits).toHaveLength(1);

    // An administrator matches a site whose name differs from the NetXMS container.
    await expect(matchSiteToContainer(w.db, w.admin, sil.id, 702)).rejects.toThrow(/2 SR devices/);
    expect(await matchSiteToContainer(w.db, w.admin, sil.id, 703)).toMatchObject({ code: "SIL", newCode: "XYZ", sr: "XYZ SR" });
    const silLinks = await w.db.select().from(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.siteId, sil.id));
    expect(silLinks.map((i) => i.value)).toEqual(["4012"]);
    expect((await w.db.select().from(s.sites).where(eq(s.sites.id, sil.id)))[0].code).toBe("XYZ");

    // The same SR also serves Kingsview: refused unless shared, and then Kingsview keeps its own code.
    await expect(matchSiteToContainer(w.db, w.admin, kng.id, 703)).rejects.toThrow(/already/);
    expect(await matchSiteToContainer(w.db, w.admin, kng.id, 703, true)).toMatchObject({ code: "KNG", newCode: "KNG", shared: true });
    const shared = await w.db.select().from(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.value, "4012"));
    expect(shared.map((i) => i.siteId).sort()).toEqual([kng.id, sil.id].sort());
  });

  it("works out the abbreviation from the SR name and matches full site names loosely", () => {
    expect(srAbbreviation("DLM SR")).toBe("DLM");
    expect(srAbbreviation("SJV-SR")).toBe("SJV");
    expect(srAbbreviation("SR YLW")).toBe("YLW");
    expect(srAbbreviation("IOC SR RB-CCR1009-7G-1S-1S+")).toBe("IOC");
    expect(siteKey("The Galleries")).toBe(siteKey("Galleries"));
    expect(siteKey("3XCom MDU's (Fairway View)")).toBe("3xcom mdus fairway view");
  });
});

describe("Daily Managed Networks port report", () => {
  function world() {
    return fakeNetxms({
      query: (q) => q.includes("expectedState == 0")
        ? [row(9001, "interface", "Port4", { expectedState: "0", operState: "2", adminState: "1", status: "4" }), row(9002, "interface", "sfp11", { expectedState: "0", operState: "2", adminState: "1", status: "4" })]
        : q.includes("expectedState == 1") ? [row(9003, "interface", "Port7", { expectedState: "1", operState: "1", adminState: "1", status: "1" })] : [],
      objects: {
        9001: { id: 9001, class: "interface", name: "Port4", ifAlias: "U604", description: "Ethernet Port on unit 1, port 4", speed: 1000000000, parents: [8001] },
        9002: { id: 9002, class: "interface", name: "sfp11", parents: [8002] },
        9003: { id: 9003, class: "interface", name: "Port7", ifAlias: "U607", parents: [8001] },
        8001: { id: 8001, class: "node", name: "IOC L2ACS31", primaryIp: "10.72.28.31", parents: [1833, 501], children: [9001, 9003], downSince: null },
        8002: { id: 8002, class: "node", name: "FMAS SW", parents: [600], children: [9002] },
        501: { id: 501, class: "container", name: "Illovo Central", parents: [500], children: [8001] },
        500: { id: 500, class: "container", name: "Managed Networks (3rd Party Monitoring)", parents: [2], children: [501] },
        600: { id: 600, class: "container", name: "FMAS", parents: [2] },
        2: { id: 2, class: "serviceroot", name: "Infrastructure Services", parents: [] },
      },
      forbidden: new Set([1833]), // subnet the API user may not read
    });
  }

  it("lists only Managed Networks ports that are not in their expected state, and remembers since when", async () => {
    const { f, client } = world();
    setNetxmsClientForTests(client);
    await updateSettings(w.db, { netxmsManagedNetworksId: 500 }, null);

    await requestPortReport(w.db);
    await drain(w.db);
    let [rep] = await w.db.select().from(s.netxmsPortReports);
    expect(rep.status).toBe("done");
    let rows = rep.rows as PortRow[];
    expect(rows.map((r) => [r.interfaceId, r.site, r.device, r.expected, r.actual])).toEqual([
      [9001, "Illovo Central", "IOC L2ACS31", "Up", "Down"],
      [9003, "Illovo Central", "IOC L2ACS31", "Down", "Up"],
    ]);
    expect(rows[0]).toMatchObject({ alias: "U604", speed: "1 Gbit/s", deviceIp: "10.72.28.31", newToday: true });
    const firstSeen = rows[0].since;
    // Only plain filters were sent.
    for (const c of f.calls.filter((x) => x.path === "/v1/objects/query")) expect(c.body.query).not.toMatch(/with|\$|->/);
    expect(portReportCsv(rows).split("\r\n")).toHaveLength(3);

    // Next day: port 9003 was fixed, 9001 is still down.
    advance(24 * 60);
    f.query = (q) => q.includes("expectedState == 0") ? [row(9001, "interface", "Port4", { expectedState: "0", operState: "2", adminState: "1", status: "4" })] : [];
    await requestPortReport(w.db);
    await drain(w.db);
    rep = (await w.db.select().from(s.netxmsPortReports)).find((x) => x.reportDate === "2026-11-17")!;
    rows = rep.rows as PortRow[];
    expect(rows.map((r) => r.interfaceId)).toEqual([9001]);
    expect(rows[0].since).toBe(firstSeen);
    expect(rows[0].newToday).toBe(false);
    expect((await w.db.select().from(s.netxmsPortStates)).map((p) => p.interfaceId)).toEqual([9001]);
  });

  it("lists switches NetXMS cannot reach, with their ports, and leaves out unmanaged switches", async () => {
    const { f, client } = world();
    const st = (expectedState: string, operState: string, status = "5") => ({ expectedState, operState, adminState: operState === "0" ? "0" : "1", status });
    f.query = (q) => q.includes("operState == 0") // ports NetXMS cannot read
      ? [row(9301, "interface", "Port10", st("0", "0")), row(9302, "interface", "Port2", st("0", "0")), row(9311, "interface", "unknown", st("0", "0")), row(9321, "interface", "Port1", st("0", "0")), row(9331, "interface", "Port9", st("0", "0"))]
      : q.includes("expectedState == 0") ? [row(9303, "interface", "VLAN72", st("0", "2", "4")), row(9332, "interface", "Port3", st("0", "2", "4"))] : [];
    Object.assign(f.objects, {
      500: { ...f.objects[500], children: [501] },
      501: { ...f.objects[501], children: [8301, 700] },
      700: { id: 700, class: "container", name: "Kiosks", parents: [501], children: [8311, 8321, 8331, 8341] }, // switches in a sub-container count too
      8301: { id: 8301, class: "node", name: "MTB L2ACS62 - Tent 1", alias: "ECS2100-10P", status: 4, parents: [501], children: [9301, 9302, 9303], downSince: "2026-11-05T13:34:00Z" },
      8311: { id: 8311, class: "node", name: "MTB L2ACS154", alias: "Ubiquiti P2P", status: 4, parents: [700], children: [9311], downSince: "2026-11-16T03:00:00Z" },
      8321: { id: 8321, class: "node", name: "HOU L2ACS100", alias: "HSA Guardhouse", status: 3, parents: [700], children: [9321], downSince: null },
      8331: { id: 8331, class: "node", name: "AE OLD", status: 6, parents: [700], children: [9331, 9332], downSince: "2024-09-12T05:25:00Z" },
      8341: { id: 8341, class: "node", name: "SD_Sec_L2ACS94", alias: "Kiosk4/5", status: 0, parents: [700], children: [], downSince: "2025-02-05T11:00:00Z" }, // no port expected up
      9303: { id: 9303, class: "interface", name: "VLAN72", parents: [8301] },
    });
    setNetxmsClientForTests(client);
    await updateSettings(w.db, { netxmsManagedNetworksId: 500 }, null);
    await requestPortReport(w.db);
    await drain(w.db);
    const [rep] = await w.db.select().from(s.netxmsPortReports);
    expect(rep.error).toBeNull();
    const rows = rep.rows as PortRow[];
    expect(rep.summary).toMatchObject({ problemPorts: 1, devicesUnreachable: 3, unknownPorts: 3, devicesChecked: 5, sitesInContainer: 1 });
    expect(reportText(groupReport(rows), (iso) => iso.slice(0, 10))).toBe([
      "Illovo Central",
      "HOU L2ACS100 (HSA Guardhouse)",
      "Port1 UNKNOWN (Exp UP)",
      "MTB L2ACS62 (Tent 1)",
      "SWITCH NOT REACHABLE since 2026-11-05",
      "VLAN72 DOWN (Exp UP)",
      "Port status unknown (Exp UP): Port2, Port10",
      "MTB L2ACS154",
      "SWITCH NOT REACHABLE since 2026-11-16",
      "SD_Sec_L2ACS94 (Kiosk4/5)",
      "SWITCH NOT REACHABLE since 2025-02-05",
    ].join("\n"));
    expect(rows.filter((r) => r.problem === "device_unreachable").map((r) => r.newToday)).toEqual([false, true, false]);
    // Unknown ports of a dead switch are not asked for one by one.
    expect(f.calls.some((c) => c.path === "/v1/objects/9301")).toBe(false);
    for (const c of f.calls.filter((x) => x.path === "/v1/objects/query")) expect(() => assertPlainFilter(c.body.query)).not.toThrow();
  });

  it("dates always show the year, in South African time", () => {
    expect(sinceText("2024-08-31T17:39:00Z")).toBe("31 Aug 2024 19:39");
    expect(sinceText("2026-12-31T22:05:00Z")).toBe("01 Jan 2027 00:05");
  });

  it("fails instead of looking clean when NetXMS lists no switches", async () => {
    const { f, client } = world();
    f.objects[500] = { ...f.objects[500], children: [] };
    await updateSettings(w.db, { netxmsManagedNetworksId: 500 }, null);
    const [r] = await w.db.insert(s.netxmsPortReports).values({ reportDate: "2026-11-16", trigger: "manual" }).returning();
    await expect(runPortReport(w.db, client, r.id)).rejects.toThrow(/listed no switches/);
    expect((await w.db.select().from(s.netxmsPortReports))[0].status).toBe("failed");
  });

  it("shows a switch's location the way the NOC writes it, never its model number", () => {
    expect(deviceHeading("HOU L2ACS52 H12 CoreB", "ES3528M-POE")).toBe("HOU L2ACS52 (H12 CoreB)");
    expect(deviceHeading("AE PTA - L2ACS131 - Server Room", "CRS328-24P-4S+")).toBe("AE PTA - L2ACS131 (Server Room)");
    expect(deviceHeading("SD_Sec_L2ACS37", "Kiosk7")).toBe("SD_Sec_L2ACS37 (Kiosk7)");
    for (const model of ["Mikrotik CRS328-4C-20S-4S+", "GPEN21", "RB-WAP-LTE", "HAP AC2", "BaseBox 5", "NetMetal 5", "Ubiquity ", "SMC6128PL2", ""])
      expect(deviceHeading("FRW-SEC L2ACS21", model)).toBe("FRW-SEC L2ACS21");
  });

  it("leaves out the sites that are never reported (FSN Networks, GAIA Fibonacci)", async () => {
    const { f, client } = world();
    const base = f.query;
    f.query = (q) => q.includes("expectedState == 0")
      ? [...base(q), row(9101, "interface", "ether3", { expectedState: "0", operState: "2", adminState: "1", status: "4" }), row(9201, "interface", "ether9", { expectedState: "0", operState: "2", adminState: "1", status: "4" })]
      : base(q);
    Object.assign(f.objects, {
      9101: { id: 9101, class: "interface", name: "ether3", parents: [8101] },
      9201: { id: 9201, class: "interface", name: "ether9", parents: [8201] },
      8101: { id: 8101, class: "node", name: "FSN CORE", parents: [502], children: [9101] },
      8201: { id: 8201, class: "node", name: "GAIA SW1", parents: [503], children: [9201] },
      502: { id: 502, class: "container", name: "FSN Networks", parents: [500], children: [8101] },
      503: { id: 503, class: "container", name: " gaia  fibonacci ", parents: [500], children: [8201] },
      500: { ...f.objects[500], children: [501, 502, 503] },
    });
    setNetxmsClientForTests(client);
    await updateSettings(w.db, { netxmsManagedNetworksId: 500 }, null);
    expect((await getSettings(w.db)).netxmsReportExcludeSites).toEqual(["FSN Networks", "GAIA Fibonacci"]);

    await requestPortReport(w.db);
    await drain(w.db);
    const [rep] = await w.db.select().from(s.netxmsPortReports);
    expect(rep.status).toBe("done");
    expect((rep.rows as PortRow[]).map((r) => r.site)).toEqual(["Illovo Central", "Illovo Central"]);
    expect((rep.summary as any).excludedSites.sort()).toEqual([" gaia  fibonacci ", "FSN Networks"].sort());
    expect((await w.db.select().from(s.netxmsPortStates)).map((p) => p.interfaceId).sort()).toEqual([9001, 9003]);
  });

  it("is queued once a day at 07:00 Johannesburg time", async () => {
    setTime(new Date("2026-11-17T04:59:00Z")); // 06:59 SAST
    expect(await maybeScheduleDailyReport(w.db)).toBeNull();
    setTime(new Date("2026-11-17T05:00:00Z")); // 07:00 SAST
    expect(await maybeScheduleDailyReport(w.db)).toBeTruthy();
    advance(1);
    expect(await maybeScheduleDailyReport(w.db)).toBeNull();
    const jobs = await w.db.select().from(s.jobs).where(eq(s.jobs.kind, "netxms_port_report"));
    expect(jobs).toHaveLength(1);
  });
});
