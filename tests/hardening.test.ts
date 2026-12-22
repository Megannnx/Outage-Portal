/**
 * Smaller review findings (Dec 2026): two-factor lockout, sign-out on password/2FA reset,
 * dispatch link expiry, replayed bounce callbacks, no duplicate internal emails, and the
 * audit check covering the newest entries.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
const cookie = vi.hoisted(() => ({ token: "" }));
vi.mock("next/headers", () => ({
  cookies: () => ({ get: () => (cookie.token ? { value: cookie.token } : undefined), set: () => {}, delete: () => {} }),
  headers: () => new Headers(),
}));
import { and, eq, isNull } from "drizzle-orm";
import { authenticator } from "otplib";
import { setup, down, run, advance, incidentFor, captured, s, type World } from "./helpers";
import { verifyMfa } from "@/server/auth/session";
import { encrypt, sha256 } from "@/server/lib/crypto";
import { updateResource } from "@/server/admin/resources";
import { createDispatch, acknowledgeDispatchByToken, DISPATCH_LINK_HOURS } from "@/server/incidents/actions";
import { applyDeliveryStatus } from "@/server/comms/delivery-status";
import { runInternalNotify } from "@/server/comms/internal";
import { audit } from "@/server/audit/audit";
import { verifyRecentAuditChain } from "@/server/audit/verify";

let w: World;
beforeEach(async () => { w = await setup(); cookie.token = ""; });

async function sessionFor(userId: string, mfaVerified = true) {
  const token = `tok-${Math.random().toString(36).slice(2)}`;
  const [row] = await w.db.insert(s.sessions).values({ userId, tokenHash: sha256(token), mfaVerified, expiresAt: new Date(Date.now() + 3600_000) }).returning();
  return { token, id: row.id };
}

describe("Two-factor lockout", () => {
  it("five wrong codes lock the account and end the half-signed-in session", async () => {
    const secret = authenticator.generateSecret();
    await w.db.update(s.users).set({ mfaEnabled: true, mfaSecretEnc: await encrypt(secret) }).where(eq(s.users.id, w.admin.id!));
    const sess = await sessionFor(w.admin.id!, false);
    cookie.token = sess.token;
    for (let i = 0; i < 4; i++) await expect(verifyMfa("000000")).rejects.toThrow(/not valid/);
    await expect(verifyMfa("000000")).rejects.toThrow(/Too many failed attempts/);
    const [u] = await w.db.select().from(s.users).where(eq(s.users.id, w.admin.id!));
    expect(u.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    const [row] = await w.db.select().from(s.sessions).where(eq(s.sessions.id, sess.id));
    expect(row.revokedAt).not.toBeNull();
    // Even the right code no longer works on that session.
    await expect(verifyMfa(authenticator.generate(secret))).rejects.toThrow(/sign in/i);
  });
});

describe("Password or two-factor reset signs the person out", () => {
  it("revokes every open session of that user", async () => {
    const a = await sessionFor(w.tech.id!); const b = await sessionFor(w.tech.id!);
    const other = await sessionFor(w.desk.id!);
    await updateResource(w.db, w.admin, "users", w.tech.id!, { password: "a-new-long-password-123" });
    const open = await w.db.select().from(s.sessions).where(and(eq(s.sessions.userId, w.tech.id!), isNull(s.sessions.revokedAt)));
    expect(open).toHaveLength(0);
    const [still] = await w.db.select().from(s.sessions).where(eq(s.sessions.id, other.id));
    expect(still.revokedAt).toBeNull();
    void a; void b;
  });

  it("also on a two-factor reset", async () => {
    await sessionFor(w.desk.id!);
    await updateResource(w.db, w.admin, "users", w.desk.id!, { resetMfa: true });
    const open = await w.db.select().from(s.sessions).where(and(eq(s.sessions.userId, w.desk.id!), isNull(s.sessions.revokedAt)));
    expect(open).toHaveLength(0);
  });
});

describe("Partial admin updates", () => {
  it("change only the fields that were sent, never resetting the others to their defaults", async () => {
    const [rule] = await w.db.insert(s.escalationRules).values({ trigger: "rfo_overdue", level: 5, afterMinutes: 1440, notifyRoles: ["technical"], notifyTeam: true, window: "business_hours", description: "RFO outstanding 24h" }).returning();
    const after = await updateResource(w.db, w.admin, "escalation-rules", rule.id, { notifyEmails: ["tumelo@atec.test"] });
    expect(after).toEqual({ ...rule, notifyEmails: ["tumelo@atec.test"] });
  });

  it("a password reset does not reactivate a deactivated user", async () => {
    await w.db.update(s.users).set({ active: false }).where(eq(s.users.id, w.tech.id!));
    await updateResource(w.db, w.admin, "users", w.tech.id!, { password: "a-new-long-password-123" });
    const [u] = await w.db.select().from(s.users).where(eq(s.users.id, w.tech.id!));
    expect(u.active).toBe(false);
  });
});

describe("Dispatch e-mail addresses", () => {
  it("every address in DISPATCH_EMAILS receives the dispatch", async () => {
    const old = process.env.DISPATCH_EMAILS;
    process.env.DISPATCH_EMAILS = "support@fibre.test,desk@atec.test";
    try {
      await down(w.db, "1001");
      await run(w.db, 4);
      const inc = await incidentFor(w.db, w.dwv.id);
      await createDispatch(w.db, w.desk, { incidentId: inc.id });
      const queued = (await w.db.select().from(s.jobs).where(eq(s.jobs.kind, "internal_notify"))).map((j) => j.payload as { subject: string; to: string[] });
      const dispatch = queued.filter((p) => p.subject.includes("URGENT DISPATCH"));
      expect(dispatch).toHaveLength(1);
      expect(dispatch[0].to).toEqual(expect.arrayContaining(["support@fibre.test", "desk@atec.test"]));
    } finally {
      if (old === undefined) delete process.env.DISPATCH_EMAILS; else process.env.DISPATCH_EMAILS = old;
    }
  });
});

describe("Dispatch acknowledgement links", () => {
  it("stop working after the expiry period", async () => {
    await down(w.db, "1001");
    await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    const { ackUrl } = await createDispatch(w.db, w.desk, { incidentId: inc.id });
    const token = ackUrl.split("/").pop()!;
    advance(DISPATCH_LINK_HOURS * 60 + 1);
    await expect(acknowledgeDispatchByToken(w.db, token, "Tom")).rejects.toThrow(/expired/);
  });

  it("still work inside the period", async () => {
    await down(w.db, "1001");
    await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    const { ackUrl } = await createDispatch(w.db, w.desk, { incidentId: inc.id });
    advance(60);
    const d = await acknowledgeDispatchByToken(w.db, ackUrl.split("/").pop()!, "Tom");
    expect(d.status).toBe("acknowledged");
  });
});

describe("Replayed bounce callbacks", () => {
  it("a repeated bounce for the same delivery is counted once", async () => {
    await down(w.db, "1001");
    await run(w.db, 4);
    const [d] = await w.db.select().from(s.communicationDeliveries).where(and(eq(s.communicationDeliveries.channel, "smtp"), eq(s.communicationDeliveries.status, "accepted")));
    expect(d?.recipientId).toBeTruthy();
    for (let i = 0; i < 3; i++) await applyDeliveryStatus(w.db, { deliveryId: d.id, status: "bounced", hard: true, detail: "550 no such user" });
    const [r] = await w.db.select().from(s.recipients).where(eq(s.recipients.id, d.recipientId!));
    expect(r.bounceCount).toBe(1);
    expect(r.status).toBe("active"); // threshold is 2 real bounces, not 1 bounce replayed
  });
});

describe("Internal and dispatch emails", () => {
  it("a retried job never re-sends to people who already received it", async () => {
    const msg = { key: "test-internal-1", to: ["a@atec.test", "b@atec.test"], subject: "[INTERNAL] test", text: "hello" };
    const before = captured.length;
    await runInternalNotify(w.db, msg);
    await runInternalNotify(w.db, msg); // e.g. the job was retried after a later failure
    expect(captured.length - before).toBe(2);
  });
});

describe("Audit log check", () => {
  it("verifies the newest entries, anchored on the one before them", async () => {
    for (let i = 0; i < 6; i++) await audit(w.db, w.admin, "test.entry", "test", String(i));
    const r = await verifyRecentAuditChain(w.db, 3);
    expect(r).toMatchObject({ ok: true, checked: 3 });
  });
});
