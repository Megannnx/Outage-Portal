/**
 * The smaller findings of the 22 Dec 2026 audit: reports, port report, stale alerts, escalations
 * after a flap, late copies, test account codes, and checks that must not stop each other.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { setup, advance, at, setTime, down, up, run, tick, incidentFor, commsFor, captured, captureControl, s, type World } from "./helpers";
import { buildReport, findings, periodName, trend } from "@/server/reports/metrics";
import { parseReportQuery } from "@/server/reports/query";
import { changePolicy } from "@/server/admin/policy";
import { getSettings, updateSettings } from "@/server/domain/settings";
import { deliverCommunication } from "@/server/comms/engine";
import { confirmCause, createDispatch, setDispatchStatus, submitTechnicalUpdate } from "@/server/incidents/actions";
import { listIncidents } from "@/server/queries";
import { dispatchMissing } from "@/lib/dispatch";
import { closeStaleAlerts } from "@/server/escalations/stale-alerts";
import { runEscalationSweep, runHealthSweep } from "@/server/escalations/engine";
import { recoverStuckReports, runPortReport, type PortRow } from "@/server/integrations/netxms/port-report";
import type { NetxmsClient } from "@/server/integrations/netxms/client";
import { raiseAlert } from "@/server/lib/alerts";
import { runSweep } from "@/server/scheduler/sweep";

let w: World;
beforeEach(async () => { w = await setup(); });
afterEach(() => { vi.unstubAllEnvs(); captureControl.failNext = 0; });
const isOpen = async (key: string) => (await w.db.select().from(s.alerts).where(and(eq(s.alerts.key, key), isNull(s.alerts.resolvedAt)))).length > 0;

describe("reports", () => {
  let n = 0;
  const outage = (siteId: string, start: string, minutes: number | null, extra: object = {}) => w.db.insert(s.incidents).values({
    reference: `INC-T-${++n}`, siteId, phase: minutes == null ? "active" : "resolved", status: minutes == null ? "awaiting_cause" : "resolved",
    outageStartedAt: new Date(start), detectedAt: new Date(start), restoredAt: minutes == null ? null : new Date(new Date(start).getTime() + minutes * 60_000), rfoStatus: "sent", ...extra,
  } as any);
  const query = (q: string) => parseReportQuery(new URL(`http://x/api/reports?${q}`));

  it("keeps two sites with the same name apart, and names other sites without a code", async () => {
    const [fsn] = await w.db.insert(s.sites).values({ code: "SRL", name: "Silver Leaf", network: "FSN" }).returning();
    const [fmas] = await w.db.insert(s.sites).values({ code: "SLF", name: "Silver  leaf", network: "FMAS" }).returning();
    await outage(fsn.id, "2026-11-03T08:00:00Z", 60); await outage(fsn.id, "2026-11-04T08:00:00Z", 60);
    await outage(fmas.id, "2026-11-05T08:00:00Z", 30); await outage(w.dwv.id, "2026-11-06T08:00:00Z", 30);
    const r = await buildReport(w.db, query("month=2026-11").filters);
    expect(r.bySite.map((x) => [x.name, x.count])).toEqual([["Silver Leaf (SRL)", 2], ["Silver  leaf (SLF)", 1], ["Dowerview", 1]]);
    expect(r.repeatSites.map((x) => x.name)).toEqual(["Silver Leaf (SRL)"]);
    expect(r.incidents.map((x) => x.site)).toEqual(["Silver Leaf (SRL)", "Silver Leaf (SRL)", "Silver  leaf (SLF)", "Dowerview"]);
  });

  it("the trend follows every filter and agrees with the report's own totals", async () => {
    await outage(w.dwv.id, "2026-10-10T08:00:00Z", 120); await outage(w.hzd.id, "2026-10-11T08:00:00Z", 60);
    await outage(w.dwv.id, "2026-11-10T08:00:00Z", 90, { assignedTeam: "Field" });
    await outage(w.dwv.id, "2026-11-30T21:00:00Z", 180);  // starts 23:00 SAST on the 30th, restored in December: counts in November
    await outage(w.mdw.id, "2026-11-12T08:00:00Z", null); // still down: counted, adds no downtime
    const month = "month=2026-11";
    const last = async (q: string) => { const f = query(q).filters; const t = await trend(w.db, f); const r = await buildReport(w.db, f);
      expect(t).toHaveLength(6);
      expect(t[5]).toMatchObject({ month: "2026-11", outages: r.summary.qualifyingOutages, downtimeHours: Math.round(r.summary.totalDowntimeSec / 360) / 10 });
      return t; };
    expect((await last(month)).map((x) => x.outages)).toEqual([0, 0, 0, 0, 2, 3]);
    expect((await last(`${month}&siteId=${w.dwv.id}`)).map((x) => [x.outages, x.downtimeHours]).slice(4)).toEqual([[1, 2], [2, 4.5]]);
    expect((await last(`${month}&estate=Hazeldean Estate`)).map((x) => x.outages).slice(4)).toEqual([1, 0]);
    expect((await last(`${month}&team=Field`)).map((x) => x.outages).slice(4)).toEqual([0, 1]);
    expect((await last(`${month}&providerId=${w.dfa.id}`)).at(-1)!.outages).toBe(3);
    expect((await last(`${month}&causeKey=power_area`)).at(-1)!.outages).toBe(0);
    expect((await last(`${month}&status=resolved`)).at(-1)!.outages).toBe(2);
    expect((await trend(w.db, query("from=2026-11-01&to=2026-11-12").filters)).at(-1)!.month).toBe("2026-11");
  });

  it("compares a month with the calendar month before it, and says so", async () => {
    const span = (q: string) => { const { prevFilters: p } = query(q); return [p.from.toISOString(), p.to.toISOString()]; };
    expect(span("month=2026-12")).toEqual(["2026-10-31T22:00:00.000Z", "2026-11-30T22:00:00.000Z"]);
    expect(span("month=2026-03")).toEqual(["2026-01-31T22:00:00.000Z", "2026-02-28T22:00:00.000Z"]);
    expect(span("month=2027-01")).toEqual(["2026-11-30T22:00:00.000Z", "2026-12-31T22:00:00.000Z"]);
    expect(span("from=2026-11-10&to=2026-11-12")).toEqual(["2026-11-06T22:00:00.000Z", "2026-11-09T22:00:00.000Z"]);
    expect(periodName(query("from=2026-11-10&to=2026-11-12").filters)).toBe("10 Nov 2026 – 12 Nov 2026");

    for (const d of ["01", "02", "03"]) { await outage(w.dwv.id, `2026-10-${d}T08:00:00Z`, 30); await outage(w.dwv.id, `2026-11-${d}T08:00:00Z`, 30); }
    const text = async () => { const q = query("month=2026-11"); return findings(await buildReport(w.db, q.filters), await buildReport(w.db, q.prevFilters)).map((f) => f.text).join("\n"); };
    expect(await text()).toContain("There were 3 outages, the same number as in October 2026. This period is not finished yet.");
    await outage(w.dwv.id, "2026-11-04T08:00:00Z", 30);
    setTime(new Date("2026-12-02T08:00:00Z"));
    expect(await text()).toContain("Outages increased from 3 in October 2026 to 4.");
    expect(await text()).not.toContain("not finished");
  });
});

describe("policies", () => {
  it("a test account code entered twice is kept once and never blocks an outage", async () => {
    const page = await getSettings(w.db);
    const after = await changePolicy(w.db, w.admin, { residentTestAccounts: ["T100", " T100 ", "T200"] }, { residentTestAccounts: page.residentTestAccounts });
    expect(after.residentTestAccounts).toEqual(["T100", "T200"]);
    // Also when the double code was stored before this fix.
    await w.db.update(s.settings).set({ value: ["T100", "T100"] }).where(eq(s.settings.key, "residentTestAccounts"));
    await w.db.update(s.settings).set({ value: "test" }).where(eq(s.settings.key, "residentDelivery"));
    await down(w.db, "1001"); await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    expect(inc.phase).toBe("active");
    expect((await w.db.select().from(s.communicationDeliveries)).filter((d) => d.address === "account:T100")).toHaveLength(1);
  });

  it("the delivery retry steps cannot be emptied", async () => {
    const page = await getSettings(w.db);
    await expect(changePolicy(w.db, w.admin, { deliveryRetryMinutes: [] }, { deliveryRetryMinutes: page.deliveryRetryMinutes })).rejects.toThrow(/at least one retry step/);
  });
});

describe("port report", () => {
  const client = {
    calls: 0,
    query: async (q: string) => q.includes("expectedState == 0") && q.includes("operState == 2") ? [{ object: { id: 9001, guid: "", class: "interface", name: "Port4", alias: "", category: 0, timestamp: 0, status: 0 }, fields: { expectedState: "0", operState: "2", adminState: "1", status: "4" } }] : [],
    object: async (id: number) => ({ 500: { id, class: "container", name: "Managed Networks", parents: [2], children: [501] }, 501: { id, class: "container", name: "Illovo Central", parents: [500], children: [8001] }, 8001: { id, class: "node", name: "IOC L2ACS31", parents: [501], children: [9001] } })[id],
  } as unknown as NetxmsClient;
  const day = async () => (await w.db.select().from(s.netxmsPortReports)).sort((a, b) => a.reportDate.localeCompare(b.reportDate)).at(-1)!;

  it("a port seen yesterday is not new today, even when today's run is a little earlier in the day", async () => {
    await updateSettings(w.db, { netxmsManagedNetworksId: 500 }, null);
    const fresh = { detailsAt: new Date("2026-11-20T00:00:00Z"), details: {} };
    await w.db.insert(s.netxmsObjects).values([
      { id: 9001, class: "interface", name: "Port4", parentIds: [8001], ...fresh },
    ] as any);
    setTime(new Date("2026-11-17T05:00:40Z"));
    const [a] = await w.db.insert(s.netxmsPortReports).values({ reportDate: "2026-11-17", trigger: "schedule" }).returning();
    await runPortReport(w.db, client, a.id);
    expect(((await day()).rows as PortRow[]).map((r) => r.newToday)).toEqual([true]);
    setTime(new Date("2026-11-18T05:00:10Z")); // 23 h 59 m 30 s later
    const [b] = await w.db.insert(s.netxmsPortReports).values({ reportDate: "2026-11-18", trigger: "schedule" }).returning();
    await runPortReport(w.db, client, b.id);
    expect(((await day()).rows as PortRow[]).map((r) => r.newToday)).toEqual([false]);
  });

  it("a report cut off by a restart is queued again; an older one is marked as failed", async () => {
    const started = at();
    await w.db.insert(s.netxmsPortReports).values([
      { reportDate: "2026-11-16", trigger: "schedule", status: "running", startedAt: started }, { reportDate: "2026-11-15", trigger: "schedule", status: "running", startedAt: new Date(started.getTime() - 86400_000) },
    ]);
    advance(20);
    expect(await recoverStuckReports(w.db)).toBe(1); // only yesterday's: today's may still be busy
    advance(15);
    expect(await recoverStuckReports(w.db)).toBe(1);
    const status = Object.fromEntries((await w.db.select().from(s.netxmsPortReports)).map((r) => [r.reportDate, r.status]));
    expect(status).toEqual({ "2026-11-15": "failed", "2026-11-16": "queued" });
    const jobs = await w.db.select().from(s.jobs).where(eq(s.jobs.kind, "netxms_port_report"));
    expect(jobs.map((j) => j.dedupeKey)).toEqual(["netxms-report:2026-11-16"]);
  });
});

describe("escalations and a link that flaps", () => {
  const escalated = async () => (await w.db.select().from(s.escalations).where(eq(s.escalations.trigger, "cause_overdue"))).sort((a, b) => a.level - b.level);
  const mails = async () => (await w.db.select().from(s.jobs).where(eq(s.jobs.kind, "internal_notify"))).filter((j) => (j.payload as any).key.startsWith("esc:")).length;

  it("stay open through a short recovery, nothing is emailed twice, and later levels still follow", async () => {
    await down(w.db, "1001"); await run(w.db, 14); await runEscalationSweep(w.db); // level 1 only
    const inc = await incidentFor(w.db, w.dwv.id);
    const before = await escalated(), sent = await mails();
    expect(before.map((e) => e.level)).toEqual([1]);
    await up(w.db, "1001"); await run(w.db, 2); await runEscalationSweep(w.db);
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("restoring");
    expect((await escalated()).every((e) => !e.resolvedAt)).toBe(true);
    await down(w.db, "1001"); await run(w.db, 1); await runEscalationSweep(w.db);
    expect(await isOpen(`cause_overdue:${inc.id}`)).toBe(true);
    expect(await mails()).toBe(sent);
    await run(w.db, 30); await runEscalationSweep(w.db);
    expect((await escalated()).map((e) => e.level)).toEqual([1, 2]);
  });

  it("raise nothing new while the link is up and being checked", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    await up(w.db, "1001"); advance(200); await runEscalationSweep(w.db); // no job has run: still 'restoring'
    expect((await incidentFor(w.db, w.dwv.id)).phase).toBe("restoring");
    expect(await escalated()).toEqual([]);
  });

  it("one that was resolved is raised and emailed again when its condition returns", async () => {
    await down(w.db, "1001"); await run(w.db, 28); await runEscalationSweep(w.db);
    const n = await mails();
    await w.db.update(s.escalations).set({ resolvedAt: at() });
    await w.db.update(s.alerts).set({ resolvedAt: at() });
    advance(1); await runEscalationSweep(w.db); await runEscalationSweep(w.db);
    expect((await escalated()).every((e) => !e.resolvedAt)).toBe(true);
    expect(await mails()).toBe(2 * n);
    expect(await isOpen(`cause_overdue:${(await incidentFor(w.db, w.dwv.id)).id}`)).toBe(true);
  });
});

describe("a message only partly sent when the link is restored", () => {
  it("the waiting copies are stopped: nobody reads 'still down' after 'restored'", async () => {
    await down(w.db, "1001"); await run(w.db, 10);
    const inc = await incidentFor(w.db, w.dwv.id);
    captureControl.failNext = 2;
    await submitTechnicalUpdate(w.db, w.tech, { incidentId: inc.id, text: "Techs on site", facts: { technicians: "on_site" } });
    await tick(w.db);
    const of = async () => (await commsFor(w.db, inc.id)).filter((c) => c.kind === "technicians_on_site" && c.audience === "isp")[0];
    const copies = async () => (await w.db.select().from(s.communicationDeliveries).where(eq(s.communicationDeliveries.communicationId, (await of()).id))).map((d) => d.status).sort();
    expect(await copies()).toContain("accepted");
    expect(await copies()).toContain("deferred");
    const sent = captured.filter((m) => m.meta.kind === "technicians_on_site").length;

    await up(w.db, "1001", new Date(at().getTime() - 6 * 60_000)); // up 6 minutes ago: already stable
    await run(w.db, 90);
    expect(captured.filter((m) => m.meta.kind === "technicians_on_site")).toHaveLength(sent);
    expect(await copies()).not.toContain("deferred");
    expect(await copies()).toContain("cancelled");
    expect((await of()).status).toBe("sent");
    expect(await isOpen(`delivery_retry:${(await of()).id}`)).toBe(false);
    expect(new Set(captured.filter((m) => m.meta.kind === "restored_awaiting_rfo" && m.meta.audience === "isp").map((m) => m.address)).size).toBe(3);
  });

  it("the same when the copy is only found waiting at the next attempt", async () => {
    await down(w.db, "1001"); await run(w.db, 10);
    await up(w.db, "1001"); await run(w.db, 8);
    const inc = await incidentFor(w.db, w.dwv.id);
    expect(inc.phase).toBe("awaiting_rfo");
    const c = (await commsFor(w.db, inc.id)).find((x) => x.purpose === "initial" && x.audience === "isp")!;
    const [d] = await w.db.select().from(s.communicationDeliveries).where(eq(s.communicationDeliveries.communicationId, c.id)).limit(1);
    await w.db.update(s.communications).set({ status: "sending" }).where(eq(s.communications.id, c.id));
    await w.db.update(s.communicationDeliveries).set({ status: "deferred" }).where(eq(s.communicationDeliveries.id, d.id));
    const n = captured.length;
    await deliverCommunication(w.db, c.id);
    expect(captured).toHaveLength(n);
    expect((await w.db.select().from(s.communicationDeliveries).where(eq(s.communicationDeliveries.id, d.id)))[0].status).toBe("cancelled");
    expect((await commsFor(w.db, inc.id)).find((x) => x.id === c.id)!.status).toBe("sent");
  });
});

describe("alerts whose cause is gone", () => {
  it("close by themselves; the others stay open", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    const [bad] = await w.db.select().from(s.recipients).where(eq(s.recipients.email, "noc@bravo.test"));
    await w.db.update(s.recipients).set({ status: "invalid" }).where(eq(s.recipients.id, bad.id));
    const [job] = await w.db.insert(s.jobs).values({ kind: "smtp_test", runAt: at(), status: "dead" }).returning();
    await down(w.db, "7777"); // no site has this object
    const [comm] = await commsFor(w.db, inc.id);
    await w.db.update(s.communications).set({ status: "partially_failed" }).where(eq(s.communications.id, comm.id));
    const keys = {
      template: "template_missing:initial_outage:isp", unmatched: "unmatched:netxms:7777", recipient: `recipient_invalid:${bad.id}`, dead: `dead_job:${job.id}`,
      none: `no_recipients:${w.mdw.id}:isp`, retro: `retrospective:${inc.id}`, privat: `private_term:${inc.id}:no_update:isp`, failed: `delivery_failed:${comm.id}`,
    };
    for (const k of Object.values(keys)) await raiseAlert(w.db, k, "warning", k, inc.id);
    const open = async () => { const out: string[] = []; for (const [n, k] of Object.entries(keys)) if (await isOpen(k)) out.push(n); return out; };
    advance(1); await closeStaleAlerts(w.db);
    expect(await open()).toEqual(Object.keys(keys)); // nothing was put right yet (MDW's only ISP contact is the invalid one)

    await w.db.update(s.templateVersions).set({ publishedAt: at() }).where(eq(s.templateVersions.status, "published"));
    await w.db.insert(s.siteMonitoringIdentifiers).values({ siteId: w.mdw.id, source: "netxms", matchType: "object_id", value: "7777" });
    await w.db.update(s.recipients).set({ status: "active" }).where(eq(s.recipients.id, bad.id));
    await w.db.update(s.jobs).set({ status: "pending" }).where(eq(s.jobs.id, job.id));
    await closeStaleAlerts(w.db);
    expect(await open()).toEqual(["retro", "privat", "failed"]);

    await w.db.update(s.incidents).set({ phase: "resolved", status: "resolved", resolvedAt: at() }).where(eq(s.incidents.id, inc.id));
    await closeStaleAlerts(w.db);
    expect(await open()).toEqual(["failed"]); // someone may still need a phone call
    advance(8 * 1440); await closeStaleAlerts(w.db);
    expect(await open()).toEqual([]);
  });

  it("'Wave has not collected' is raised when CLIENT_API_URL is set but empty", async () => {
    vi.stubEnv("CLIENT_API_URL", "");
    await updateSettings(w.db, { residentDelivery: "test", residentTestAccounts: ["T100"] }, null);
    await down(w.db, "1001"); await run(w.db, 4);
    await w.db.update(s.communicationDeliveries).set({ updatedAt: at() }); // rows are stamped by the database clock, not the test clock
    advance(6);
    await runHealthSweep(w.db);
    expect(await isOpen("wave_not_collecting")).toBe(true);
  });
});

describe("a completed dispatch while the site is still down", () => {
  it("counts as done everywhere; a cancelled one does not, and another can be logged", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    await confirmCause(w.db, w.desk, { incidentId: inc.id, causeKey: "power_server_room" });
    const state = async () => {
      await runEscalationSweep(w.db);
      const ds = await w.db.select().from(s.technicianDispatches).where(eq(s.technicianDispatches.incidentId, inc.id));
      const item = (await listIncidents(w.db, "service_desk")).find((x) => x.id === inc.id)!;
      const chased = (await w.db.select().from(s.escalations).where(and(eq(s.escalations.trigger, "dispatch_not_created"), isNull(s.escalations.resolvedAt)))).length > 0;
      return { status: item.status, screen: dispatchMissing(ds), list: item.actions.some((a) => a.label === "LOG URGENT TECHNICIAN"), chased };
    };
    const asked = { status: "technician_required", screen: true, list: true, chased: true };
    advance(6);
    expect(await state()).toEqual(asked);

    const first = await createDispatch(w.db, w.desk, { incidentId: inc.id });
    await setDispatchStatus(w.db, w.desk, { dispatchId: first.dispatch.id, status: "cancelled" });
    expect(await state()).toEqual(asked);

    const second = await createDispatch(w.db, w.desk, { incidentId: inc.id });
    await setDispatchStatus(w.db, w.desk, { dispatchId: second.dispatch.id, status: "on_site" });
    expect((await state()).status).toBe("technician_investigating");
    await setDispatchStatus(w.db, w.desk, { dispatchId: second.dispatch.id, status: "completed" });
    advance(30);
    expect(await state()).toEqual({ status: "under_investigation", screen: false, list: false, chased: false });

    await createDispatch(w.db, w.desk, { incidentId: inc.id }); // someone must go back
    expect(await state()).toEqual({ status: "technician_required", screen: false, list: false, chased: false });
  });
});

describe("the worker's regular checks", () => {
  it("one that fails raises an alert and never stops the others", async () => {
    const ran: string[] = [];
    const steps = (broken: boolean) => [
      { key: "a", label: "First check", run: async () => { ran.push("a"); if (broken) throw new Error("boom"); } },
      { key: "b", label: "Second check", run: async () => { ran.push("b"); } },
    ];
    await runSweep(w.db, steps(true));
    expect(ran).toEqual(["a", "b"]);
    expect(await isOpen("sweep_failed:a")).toBe(true);
    expect(await isOpen("sweep_failed:b")).toBe(false);
    await runSweep(w.db, steps(false));
    expect(await isOpen("sweep_failed:a")).toBe(false);
  });

  it("the real checks all run without an error", async () => {
    await down(w.db, "1001"); await run(w.db, 30);
    await runSweep(w.db);
    expect((await w.db.select().from(s.alerts)).filter((a) => a.key.startsWith("sweep_failed:"))).toEqual([]);
  });
});
