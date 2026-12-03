/**
 * Regression tests for the November 2026 security / correctness review.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { setup, down, run, incidentFor, commsFor, captured, s, advance, type World } from "./helpers";
import { claimNotices, currentOutages } from "@/server/integrations/wave";
import { createDraft, updateDraft, submitForApproval, approveVersion } from "@/server/comms/templates";
import { findPrivateTerm } from "@/server/comms/privacy";
import { claimDue, completeJob, enqueue, renewLease } from "@/server/scheduler/jobs";
import { audit } from "@/server/audit/audit";
import { verifyAuditChain } from "@/server/audit/verify";
import { safeNext } from "@/lib/safe-next";
import { clock } from "@/server/lib/clock";

let w: World;
beforeEach(async () => { w = await setup(); });
afterEach(() => { process.env.DELIVERY_MODE = "capture"; });

const setMode = async (mode: string, accounts: string[] = []) => {
  await w.db.delete(s.settings).where(eq(s.settings.key, "residentDelivery"));
  await w.db.delete(s.settings).where(eq(s.settings.key, "residentTestAccounts"));
  await w.db.insert(s.settings).values([{ key: "residentDelivery", value: mode }, { key: "residentTestAccounts", value: accounts }]);
};

describe("Wave portal banner obeys the delivery locks", () => {
  it("test mode: a delivered test-account notice never puts real wording on the estate banner", async () => {
    await setMode("test", ["ACC12345"]);
    await down(w.db, "1001");
    await run(w.db, 4);
    const { notices } = await claimNotices(w.db);
    expect(notices).toHaveLength(1);
    const { reportResult } = await import("@/server/integrations/wave");
    await reportResult(w.db, notices[0].delivery_id, { status: "delivered" });
    expect(await currentOutages(w.db)).toEqual([]);
    process.env.DELIVERY_MODE = "live";
    expect(await currentOutages(w.db)).toEqual([]); // still test mode for residents
  });

  it("capture mode: nothing on the banner even with resident sending live", async () => {
    await setMode("live");
    await down(w.db, "1001");
    await run(w.db, 4);
    expect(await currentOutages(w.db)).toEqual([]);
  });

  it("live delivery + live residents: the estate notice appears once it has gone to the estate list", async () => {
    await setMode("live");
    await down(w.db, "1001");
    await run(w.db, 4); // the capture adapter accepts the list:res-dwv delivery
    process.env.DELIVERY_MODE = "live";
    const out = await currentOutages(w.db);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ estate: "res-dwv", notice_status: "open" });
  });
});

describe("Resident lock is re-read at send / collection time", () => {
  it("switching from test to off stops a notice Wave has not collected yet", async () => {
    await setMode("test", ["ACC12345"]);
    await down(w.db, "1001");
    await run(w.db, 4);
    await setMode("off");
    expect((await claimNotices(w.db)).notices).toHaveLength(0);
    const inc = await incidentFor(w.db, w.dwv.id);
    const [res] = (await commsFor(w.db, inc.id)).filter((c) => c.audience === "resident");
    expect(res.status).toBe("cancelled");
    const ds = await w.db.select().from(s.communicationDeliveries).where(eq(s.communicationDeliveries.communicationId, res.id));
    expect(ds.every((d) => ["suppressed", "cancelled"].includes(d.status))).toBe(true);
  });

  it("a test account removed from the list is no longer handed to Wave", async () => {
    await setMode("test", ["ACC12345"]);
    await down(w.db, "1001");
    await run(w.db, 4);
    await setMode("test", ["OTHER999"]);
    expect((await claimNotices(w.db)).notices).toHaveLength(0);
  });
});

describe("Four-eyes template approval", () => {
  it("an administrator who edited someone else's draft cannot approve it", async () => {
    await w.db.update(s.users).set({ role: "admin" }).where(eq(s.users.id, w.tech.id!));
    const second = { id: w.tech.id, label: "Second admin" };
    const [tpl] = await w.db.select().from(s.communicationTemplates).where(eq(s.communicationTemplates.kind, "initial_outage"));
    const v = await createDraft(w.db, w.admin, { templateId: tpl.id, subject: "A {{site_name}}", body: "Wording A for {{site_name}}" });
    await updateDraft(w.db, second, { versionId: v.id, subject: "B {{site_name}}", body: "Wording B for {{site_name}}" });
    await submitForApproval(w.db, second, v.id);
    await expect(approveVersion(w.db, second, v.id)).rejects.toThrow(/own/);
    await expect(approveVersion(w.db, w.admin, v.id)).rejects.toThrow(/own/); // the original author too
  });

  it("whoever submits a draft cannot approve it", async () => {
    await w.db.update(s.users).set({ role: "admin" }).where(eq(s.users.id, w.tech.id!));
    const second = { id: w.tech.id, label: "Second admin" };
    const [tpl] = await w.db.select().from(s.communicationTemplates).where(eq(s.communicationTemplates.kind, "initial_outage"));
    const v = await createDraft(w.db, w.admin, { templateId: tpl.id, subject: "A {{site_name}}", body: "Wording A for {{site_name}}" });
    await submitForApproval(w.db, second, v.id);
    await expect(approveVersion(w.db, second, v.id)).rejects.toThrow(/own/);
  });
});

describe("Backhaul provider privacy", () => {
  it("a site name only exempts the exact site name, never the provider word everywhere", () => {
    const terms = ["Arun", "Openserve"];
    const sites = ["Arun Place", "Openserve Exchange"];
    expect(findPrivateTerm("Outage at Arun Place", terms, sites)).toBeNull();
    expect(findPrivateTerm("Outage at Openserve Exchange", terms, sites)).toBeNull();
    expect(findPrivateTerm("A fault on the Arun Wireless link", terms, sites)).toBe("Arun");
    expect(findPrivateTerm("Openserve reported a fibre break", terms, sites)).toBe("Openserve");
  });

  it("the final rendered message is checked: a provider alias added after approval blocks the send", async () => {
    // "interruption" appears in the approved initial wording; pretend it became a provider alias.
    await w.db.insert(s.backhaulProviders).values({ name: "Interruption Networks", publicName: "Interruption Networks", aliases: ["interruption"] });
    await down(w.db, "1001");
    await run(w.db, 4);
    expect(captured.filter((m) => m.meta.kind === "initial_outage")).toHaveLength(0);
    const alerts = await w.db.select().from(s.alerts);
    expect(alerts.some((a) => a.key.startsWith("private_term:"))).toBe(true);
  });
});

describe("Job leases", () => {
  it("a worker whose lease expired cannot complete a job another worker took over", async () => {
    await enqueue(w.db, { kind: "smtp_test", runAt: clock.now(), payload: { to: "x@test", network: "" } });
    const [a] = await claimDue(w.db, "worker-a");
    expect(a).toBeTruthy();
    advance(6); // worker-a stalled past its 5-minute lease
    const [b] = await claimDue(w.db, "worker-b");
    expect(b.id).toBe(a.id);
    expect(await renewLease(w.db, a.id, "worker-a")).toBe(false);
    await completeJob(w.db, a.id, "worker-a");
    const [row] = await w.db.select().from(s.jobs).where(eq(s.jobs.id, a.id));
    expect(row.status).toBe("running");
    expect(row.lockedBy).toBe("worker-b");
    expect(await renewLease(w.db, b.id, "worker-b")).toBe(true);
  });
});

describe("Audit chain", () => {
  it("stays linear when many entries are written at once outside a transaction", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => audit(w.db, w.admin, "test.concurrent", "test", String(i))));
    const rows = await w.db.select().from(s.auditLogs).where(and(eq(s.auditLogs.action, "test.concurrent")));
    expect(rows).toHaveLength(12);
    expect(new Set(rows.map((r) => r.prevHash)).size).toBe(12);
    expect((await verifyAuditChain(w.db)).ok).toBe(true);
  });
});

describe("Post-login redirect", () => {
  const o = "https://portal.example";
  it("allows same-site paths only", () => {
    expect(safeNext("/incidents/123?tab=comms", o)).toBe("/incidents/123?tab=comms");
    expect(safeNext(null, o)).toBe("/");
    expect(safeNext("//evil.com", o)).toBe("/");
    expect(safeNext("/\\evil.com", o)).toBe("/");
    expect(safeNext("https://evil.com", o)).toBe("/");
    expect(safeNext("/%5Cevil.com", o)).toBe("/%5Cevil.com"); // encoded: stays a local path
  });
});
