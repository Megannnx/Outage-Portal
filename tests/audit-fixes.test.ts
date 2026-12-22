/**
 * The eight must-fix findings of the 22 Dec 2026 audit: outages that never close or are missed,
 * final messages that get stuck, email failures, circuit numbers, linked outages, template submit.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { setup, down, up, run, tick, advance, at, incidentFor, captured, captureControl, s, type World } from "./helpers";
import { NetxmsClient, parseAlarm } from "@/server/integrations/netxms/client";
import { pollNetxmsAlarms } from "@/server/integrations/netxms/alarms";
import { exportSitesWorkbook, importSitesWorkbook } from "@/server/admin/site-import";
import { deleteResource, updateResource } from "@/server/admin/resources";
import { closeOutageManually } from "@/server/incidents/close";
import { decideCorrelation, resendFinal, submitRfo, waiveRfo } from "@/server/incidents/actions";
import { claimNotices, reportResult } from "@/server/integrations/wave";
import { classifySmtpError } from "@/server/comms/adapters/smtp";
import { runInternalNotify } from "@/server/comms/internal";
import { circuitTerms } from "@/server/comms/privacy";
import { createDraft, submitForApproval } from "@/server/comms/templates";
import { can } from "@/server/auth/permissions";
import ExcelJS from "exceljs";

let w: World;
const failSends = (n: number, transient: boolean, accountWide = false) => Object.assign(captureControl, { failNext: n, transient, accountWide });
beforeEach(async () => { w = await setup(); failSends(0, true); });
afterEach(() => { failSends(0, true); });

const RFO = "A contractor damaged the fibre route and the cable was re-spliced.";
const alarm = (id: number, source: number, created: Date) => parseAlarm({ id, source, eventCode: 28, eventName: "SYS_NODE_DOWN", state: 0, severity: 4, message: "Node down", creationTime: created.toISOString(), lastChangeTime: created.toISOString() });
/** One poll of a NetXMS that currently reports exactly these alarms. */
const poll = (...list: ReturnType<typeof alarm>[]) => pollNetxmsAlarms(w.db, { alarms: async () => list.map((a) => ({ ...a })) } as unknown as NetxmsClient);
const dwv = () => incidentFor(w.db, w.dwv.id);
const openAlert = async (key: string) => (await w.db.select().from(s.alerts).where(and(eq(s.alerts.key, key), isNull(s.alerts.resolvedAt)))).length > 0;
const residents = async (mode: string, accounts: string[] = []) => {
  await w.db.delete(s.settings).where(eq(s.settings.key, "residentDelivery"));
  await w.db.insert(s.settings).values([{ key: "residentDelivery", value: mode }, { key: "residentTestAccounts", value: accounts }]);
};
async function restoredDwv() {
  await down(w.db, "1001"); await run(w.db, 4);
  await up(w.db, "1001"); await run(w.db, 6);
  const inc = await dwv();
  expect(inc.phase).toBe("awaiting_rfo");
  return inc;
}

describe("1. changes to a site during its outage", () => {
  it("uploading the unchanged spreadsheet leaves the outage able to end", async () => {
    const a = alarm(1, 1001, at());
    await poll(a); await run(w.db, 4);
    const res = await importSitesWorkbook(w.db, w.admin, await exportSitesWorkbook(w.db), true);
    expect(res).toMatchObject({ applied: true, changes: [], errors: [] });
    const mdw = await w.db.select().from(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.siteId, w.mdw.id));
    expect(mdw.map((i) => i.value).sort()).toEqual(["3001", "3002"]); // a site with two routers keeps both
    expect((await poll()).ups).toBe(1);
    expect((await dwv()).phase).toBe("restoring");
  });

  it("a new router in the spreadsheet is refused for a site that is down", async () => {
    await down(w.db, "1001"); await run(w.db, 4);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load((await exportSitesWorkbook(w.db)) as unknown as ArrayBuffer);
    wb.getWorksheet("Sites")!.eachRow((r) => { if (r.getCell(4).value === "Dowerview") r.getCell(6).value = 4711; });
    const res = await importSitesWorkbook(w.db, w.admin, Buffer.from(await wb.xlsx.writeBuffer()), true);
    expect(res.applied).toBe(false);
    expect(res.errors[0].message).toMatch(/open outage/);
  });

  it("switching the site off, or changing or removing its router, waits until the outage is over", async () => {
    const [link] = await w.db.select().from(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.value, "1001"));
    await down(w.db, "1001"); await run(w.db, 4);
    await expect(updateResource(w.db, w.admin, "sites", w.dwv.id, { active: false })).rejects.toThrow(/open outage/);
    await expect(deleteResource(w.db, w.admin, "sites", w.dwv.id)).rejects.toThrow(/open outage/);
    await expect(updateResource(w.db, w.admin, "identifiers", link.id, { value: "9" })).rejects.toThrow(/open outage/);
    await expect(deleteResource(w.db, w.admin, "identifiers", link.id)).rejects.toThrow(/open outage/);
    await updateResource(w.db, w.admin, "sites", w.dwv.id, { address: "1 Main Road" }); // other edits still work
    await updateResource(w.db, w.admin, "sites", w.hzd.id, { active: false });           // so do other sites
    await up(w.db, "1001"); await run(w.db, 6);
    await updateResource(w.db, w.admin, "sites", w.dwv.id, { active: false });
  });

  it("an administrator can close an outage monitoring can no longer end, but not one that is really down", async () => {
    await down(w.db, "1001"); await run(w.db, 10);
    const inc = await dwv();
    const input = { incidentId: inc.id, restoredAt: new Date(at().getTime() - 60_000).toISOString(), reason: "Router was replaced on site", sendNotice: true };
    await expect(closeOutageManually(w.db, w.admin, input)).rejects.toThrow(/still reports/);
    await w.db.delete(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.value, "1001"));
    await expect(closeOutageManually(w.db, w.admin, { ...input, restoredAt: new Date(at().getTime() + 3600_000).toISOString() })).rejects.toThrow(/not in the future/);
    captured.length = 0;
    await closeOutageManually(w.db, w.admin, input); await run(w.db, 130);
    const after = await dwv();
    expect(after).toMatchObject({ phase: "awaiting_rfo", rfoStatus: "awaiting", downtimeSeconds: 9 * 60 });
    expect(new Set(captured.map((m) => m.meta.kind))).toEqual(new Set(["restored_awaiting_rfo"])); // and no more "still down"
    expect(can("technical", "incident.close") || can("service_desk", "incident.close")).toBe(false);
  });
});

describe("2. missed and false recoveries", () => {
  it("a router that drops again seconds after recovering is still down, and nobody is told it is restored", async () => {
    await poll(alarm(1, 1001, at())); await run(w.db, 4);
    await poll();
    expect((await dwv()).phase).toBe("restoring");
    const second = alarm(2, 1001, new Date(at().getTime() - 2000)); // raised just before the portal noted the recovery
    advance(1); await poll(second);
    expect(await dwv()).toMatchObject({ phase: "active", flapCount: 1 });
    await run(w.db, 10); await poll(second);
    expect((await dwv()).phase).toBe("active");
    expect(captured.some((m) => m.meta.kind === "restored_awaiting_rfo")).toBe(false);
    await poll();
    expect((await dwv()).phase).toBe("restoring");
  });

  it("an empty or unknown reply is an error, not a recovery", async () => {
    await poll(alarm(1, 1001, at())); await run(w.db, 4);
    for (const body of ["", "{}", "null", '{"alarms":null}']) {
      const fetchImpl = (async (url: string) => new Response(url.endsWith("/login") ? '{"token":"t"}' : body, { status: 200 })) as unknown as typeof fetch;
      const client = new NetxmsClient({ url: "http://nx.test:8000", user: "u", password: "p", minIntervalMs: 0, timeoutMs: 1000, queryTimeoutMs: 1000 }, fetchImpl, async () => {});
      await expect(pollNetxmsAlarms(w.db, client)).rejects.toThrow(/no alarm list/);
    }
    expect((await dwv()).phase).toBe("active");
  });

  it("a wrongly empty alarm list corrects itself on the next poll", async () => {
    const a = alarm(1, 1001, at());
    await poll(a); await run(w.db, 4);
    await poll(); advance(1); await poll(a);
    expect((await dwv()).phase).toBe("active");
    expect(await w.db.select().from(s.incidents)).toHaveLength(1);
  });

  it("a re-created router link picks the outage up again", async () => {
    const a = alarm(1, 1001, at());
    await poll(a); await run(w.db, 4);
    await w.db.delete(s.siteMonitoringIdentifiers).where(eq(s.siteMonitoringIdentifiers.value, "1001"));
    await w.db.insert(s.siteMonitoringIdentifiers).values({ siteId: w.dwv.id, source: "netxms", matchType: "object_id", value: "1001" });
    await poll(a);
    expect(await w.db.select().from(s.incidents)).toHaveLength(1);
    await poll();
    expect((await dwv()).phase).toBe("restoring");
  });

  it("a NetXMS clock running ahead of the portal's cannot leave a site stuck as down", async () => {
    await poll(alarm(1, 1001, new Date(at().getTime() + 2 * 60_000)));
    advance(1); await poll();
    expect((await dwv()).phase).toBe("interruption");
  });
});

describe("3. final messages", () => {
  it("nobody to send to: the incident still resolves", async () => {
    await residents("off");
    const inc = await restoredDwv();
    await w.db.update(s.recipients).set({ status: "invalid" }).where(eq(s.recipients.audience, "isp"));
    await submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: RFO }); await tick(w.db);
    expect((await dwv()).phase).toBe("resolved");
  });

  it("failed for everyone: it can be sent again, and the incident then resolves", async () => {
    await residents("off");
    const inc = await restoredDwv();
    failSends(50, false);
    await submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: RFO });
    await expect(resendFinal(w.db, w.tech, { incidentId: inc.id })).rejects.toThrow(/still being delivered/);
    await tick(w.db);
    expect((await dwv()).phase).toBe("awaiting_rfo");
    expect(await openAlert(`final_failed:${inc.id}`)).toBe(true);
    failSends(0, true); captured.length = 0;
    await resendFinal(w.db, w.tech, { incidentId: inc.id }); await tick(w.db);
    expect((await dwv()).phase).toBe("resolved");
    expect(captured.map((m) => m.address).sort()).toEqual(["noc@alpha.test", "noc@bravo.test", "ops@alpha.test"]);
    expect(captured[0].text).toContain("re-spliced");
    expect(await openAlert(`final_failed:${inc.id}`)).toBe(false);
  });

  it("failed for everyone: an administrator can close it without sending", async () => {
    await residents("off");
    const inc = await restoredDwv();
    failSends(50, false);
    await submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: RFO }); await tick(w.db);
    await waiveRfo(w.db, w.admin, { incidentId: inc.id, reason: "ISPs were told by phone", sendFinal: false });
    expect(await dwv()).toMatchObject({ phase: "resolved", rfoStatus: "sent" });
  });

  it("the incident resolves once Wave reports the residents' final message", async () => {
    await residents("test", ["ACC1"]);
    const inc = await restoredDwv();
    await submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: RFO }); await tick(w.db);
    expect((await dwv()).phase).toBe("awaiting_rfo"); // residents still to come
    const { notices } = await claimNotices(w.db);
    for (const n of notices) await reportResult(w.db, n.delivery_id, { status: "delivered" });
    expect((await dwv()).phase).toBe("resolved");
  });
});

describe("4. email trouble on our side", () => {
  it("tells our own problems from a bad address", () => {
    const own = { transient: true, accountWide: true }, bad = { transient: false, accountWide: false };
    expect(classifySmtpError({ code: "EAUTH", responseCode: 535, message: "535-5.7.8 Username and Password not accepted" })).toEqual(own);
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 550, command: "DATA", response: "550-5.4.5 Daily user sending limit exceeded." })).toEqual(own);
    expect(classifySmtpError({ code: "ETIMEDOUT", message: "Connection timeout" })).toEqual(own);
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 550, command: "RCPT TO", response: "550 5.1.1 The email account that you tried to reach does not exist" })).toEqual(bad);
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 552, command: "RCPT TO", response: "552 5.2.2 The recipient's mailbox is over quota" })).toEqual(bad);
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 450, command: "RCPT TO", message: "450 greylisted" })).toEqual({ transient: true, accountWide: false });
  });

  it("a refused login delays the ISP messages, it does not fail them", async () => {
    await residents("off");
    await down(w.db, "1001");
    failSends(1, true, true); // one attempt is enough to know: the others are not tried against a refused login
    await run(w.db, 3);
    const ds = () => w.db.select().from(s.communicationDeliveries).where(eq(s.communicationDeliveries.channel, "smtp"));
    expect((await ds()).map((d) => d.status)).toEqual(["deferred", "deferred", "deferred"]);
    await run(w.db, 2);
    expect((await ds()).map((d) => d.status)).toEqual(["accepted", "accepted", "accepted"]);
  });

  it("the final message outlasts a login problem of several hours", async () => {
    await residents("off");
    const inc = await restoredDwv();
    failSends(10_000, true, true);
    await submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: RFO });
    await run(w.db, 240);
    expect((await dwv()).phase).toBe("awaiting_rfo");
    failSends(0, true);
    await run(w.db, 61);
    expect((await dwv()).phase).toBe("resolved");
  });
});

describe("5. internal and dispatch emails", () => {
  const msg = (key: string) => ({ key, to: ["bad@atec.test", "b@atec.test", "c@atec.test"], subject: "[INTERNAL] URGENT DISPATCH", text: "go" });
  const got = () => captured.filter((m) => m.meta.kind === "internal").map((m) => m.address);

  it("a refused address does not stop the people after it", async () => {
    failSends(1, false);
    await runInternalNotify(w.db, msg("k1"));
    expect(got()).toEqual(["b@atec.test", "c@atec.test"]);
    const [a] = await w.db.select().from(s.alerts).where(eq(s.alerts.key, "internal_failed:k1"));
    expect(a.message).toContain("bad@atec.test");
  });

  it("a temporary failure is retried for that person only", async () => {
    failSends(1, true);
    await expect(runInternalNotify(w.db, msg("k2"))).rejects.toThrow();
    expect(got()).toEqual(["b@atec.test", "c@atec.test"]);
    await runInternalNotify(w.db, msg("k2"));
    expect(got()).toEqual(["b@atec.test", "c@atec.test", "bad@atec.test"]);
    expect(await openAlert("internal_failed:k2")).toBe(false);
  });
});

describe("6. circuit numbers", () => {
  it("are blocked in an RFO, whole or in part; ordinary wording is not", async () => {
    expect(circuitTerms("FTX12345 / LIT-778-1")).toEqual(expect.arrayContaining(["FTX12345", "LIT-778-1"]));
    expect(circuitTerms("Main road")).toEqual([]);
    await w.db.update(s.sites).set({ circuitRef: "FTX12345 / LIT-778-1" }).where(eq(s.sites.id, w.hzd.id));
    const inc = await restoredDwv();
    await expect(submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: "Fault on circuit ftx12345 was repaired." })).rejects.toThrow(/circuit numbers/);
    await submitRfo(w.db, w.tech, { incidentId: inc.id, rfoText: RFO });
  });
});

describe("7. linked outages", () => {
  const isp = () => captured.filter((m) => m.meta.audience === "isp" && m.meta.kind === "no_update").map((m) => ({ to: m.address, all: `${m.subject}\n${m.text}` }));
  async function linked() {
    await down(w.db, "1001"); await down(w.db, "2001"); await run(w.db, 3);
    const [sg] = await w.db.select().from(s.correlationSuggestions);
    await decideCorrelation(w.db, w.tech, { suggestionId: sg.id, accept: true });
    captured.length = 0;
  }

  it("each ISP gets one message naming exactly the sites it serves", async () => {
    await linked(); await run(w.db, 121);
    const m = isp();
    expect(m.map((x) => x.to).sort()).toEqual(["noc@alpha.test", "noc@bravo.test", "ops@alpha.test"]);
    const alpha = m.find((x) => x.to === "noc@alpha.test")!.all, bravo = m.find((x) => x.to === "noc@bravo.test")!.all;
    expect(alpha).toContain("Dowerview Estate and Hazeldean Estate");
    expect(alpha).toMatch(/INC-2026-000001, INC-2026-000002/);
    expect(bravo).toContain("Dowerview Estate");
    expect(bravo).not.toMatch(/Hazeldean|000002/);
  });

  it("an ISP that only serves the second site hears about that site, also while the first one is recovering", async () => {
    await w.db.delete(s.siteIsps).where(eq(s.siteIsps.siteId, w.hzd.id));
    await w.db.delete(s.siteIsps).where(and(eq(s.siteIsps.siteId, w.dwv.id), eq(s.siteIsps.ispId, w.ispB)));
    await w.db.insert(s.siteIsps).values({ siteId: w.hzd.id, ispId: w.ispB });
    await linked(); await run(w.db, 117);
    await up(w.db, "1001"); await run(w.db, 4);
    const m = isp();
    expect(m.map((x) => x.to)).toEqual(["noc@bravo.test"]);
    expect(m[0].all).toContain("Hazeldean Estate");
    expect(m[0].all).not.toContain("Dowerview");
  });
});

describe("8. template approval", () => {
  it("submits the wording on screen, not the last saved draft", async () => {
    const [t] = await w.db.select().from(s.communicationTemplates).where(eq(s.communicationTemplates.kind, "no_update"));
    const [cur] = await w.db.select().from(s.templateVersions).where(eq(s.templateVersions.templateId, t.id));
    const v = await createDraft(w.db, w.admin, { templateId: t.id, subject: cur.subject, body: cur.body });
    const body = cur.body.replace("Dear Client", "Dear Valued Client");
    await submitForApproval(w.db, w.admin, v.id, { subject: cur.subject, body });
    const [after] = await w.db.select().from(s.templateVersions).where(eq(s.templateVersions.id, v.id));
    expect(after).toMatchObject({ status: "pending_approval", body });
    expect(after.body).toContain("Dear Valued Client");
  });
});
