/**
 * Permanently removing a user (Dec 2026): the profile is wiped, every record linked to them stays.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({
  cookies: () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: () => new Headers(),
}));
import { eq } from "drizzle-orm";
import { setup, down, run, incidentFor, s, type World } from "./helpers";
import { createResource, listResource, updateResource } from "@/server/admin/resources";
import { removeUser } from "@/server/admin/remove-user";
import { createSetupLink, inspectSetupLink } from "@/server/auth/setup-links";
import { createDispatch } from "@/server/incidents/actions";
import { internalAddresses } from "@/server/comms/internal";
import { login } from "@/server/auth/session";
import { verifyRecentAuditChain } from "@/server/audit/verify";

let w: World;
beforeEach(async () => { w = await setup(); });
const row = async (id: string) => (await w.db.select().from(s.users).where(eq(s.users.id, id)))[0];

describe("Removing a user permanently", () => {
  it("wipes the profile but keeps the incident, dispatch and audit records linked to them", async () => {
    await down(w.db, "1001");
    await run(w.db, 4);
    const inc = await incidentFor(w.db, w.dwv.id);
    const { dispatch } = await createDispatch(w.db, w.tech, { incidentId: inc.id });
    const before = await row(w.tech.id!);
    await w.db.update(s.users).set({ mfaEnabled: true, mfaSecretEnc: "secret" }).where(eq(s.users.id, before.id));
    await w.db.insert(s.sessions).values({ userId: before.id, tokenHash: "tech-session", mfaVerified: true, expiresAt: new Date(Date.now() + 3600_000) });
    const token = (await createSetupLink(w.db, w.admin, before.id)).path.split("#")[1];
    const auditBefore = (await w.db.select().from(s.auditLogs)).length;

    expect(await removeUser(w.db, w.admin, before.id, ` ${before.email.toUpperCase()} `)).toEqual({ name: before.name, stillEmailedBy: [] });

    const after = await row(before.id);
    expect(after).toMatchObject({ name: before.name, active: false, mfaEnabled: false, mfaSecretEnc: null, lastLoginAt: null });
    expect(after.email).not.toBe(before.email);
    expect(after.removedAt).not.toBeNull();
    expect(await w.db.select().from(s.sessions).where(eq(s.sessions.userId, before.id))).toHaveLength(0);
    await expect(inspectSetupLink(w.db, token)).rejects.toThrow(/not valid/);
    await expect(login(before.email, "any-password-at-all")).rejects.toThrow(/Incorrect/);

    // Linked records are untouched, including who logged the dispatch.
    const [d] = await w.db.select().from(s.technicianDispatches).where(eq(s.technicianDispatches.id, dispatch.id));
    expect(d.requestedBy).toBe(before.id);
    expect((await incidentFor(w.db, w.dwv.id)).id).toBe(inc.id);
    expect((await w.db.select().from(s.auditLogs)).length).toBe(auditBefore + 1);
    expect((await verifyRecentAuditChain(w.db)).ok).toBe(true);

    // Gone from the list and from internal e-mails, and cannot be edited or brought back.
    expect(((await listResource(w.db, "users")) as any[]).some((u) => u.id === before.id)).toBe(false);
    expect(await internalAddresses(w.db, { roles: ["technical"] })).not.toContain(before.email);
    await expect(updateResource(w.db, w.admin, "users", before.id, { active: true })).rejects.toThrow(/not found/i);
    await expect(createSetupLink(w.db, w.admin, before.id)).rejects.toThrow(/not found/i);
    await expect(removeUser(w.db, w.admin, before.id, before.email)).rejects.toThrow(/not found/i);

    // The same e-mail address can be used for a new account.
    const again: any = await createResource(w.db, w.admin, "users", { email: before.email, name: "New Person", role: "technical" });
    expect(again.id).not.toBe(before.id);
  });

  it("needs the right email address, and refuses your own account or a non-administrator", async () => {
    const desk = await row(w.desk.id!); const admin = await row(w.admin.id!);
    await expect(removeUser(w.db, w.admin, desk.id, "wrong@atec.test")).rejects.toThrow(/does not match/);
    await expect(removeUser(w.db, w.admin, admin.id, admin.email)).rejects.toThrow(/your own account/);
    await expect(removeUser(w.db, w.tech, desk.id, desk.email)).rejects.toThrow(/not allowed/);
    expect((await row(desk.id)).active).toBe(true);
  });

  it("says which alert rules still e-mail the address", async () => {
    const desk = await row(w.desk.id!);
    await w.db.insert(s.escalationRules).values({ trigger: "rfo_overdue", level: 5, afterMinutes: 1440, notifyEmails: [desk.email], description: "RFO outstanding 24h" });
    expect((await removeUser(w.db, w.admin, desk.id, desk.email)).stillEmailedBy).toEqual(["Alert rule: RFO outstanding 24h"]);
  });
});
