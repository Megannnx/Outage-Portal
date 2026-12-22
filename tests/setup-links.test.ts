/**
 * One-time account setup links (Dec 2026): accounts are created without a password,
 * and the person chooses their own through a link an administrator copies and sends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("next/headers", () => ({
  cookies: () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: () => new Headers(),
}));
import { and, eq, isNull } from "drizzle-orm";
import { setup, advance, s, type World } from "./helpers";
import { createResource, listResource } from "@/server/admin/resources";
import { login } from "@/server/auth/session";
import { createSetupLink, inspectSetupLink, completeSetupLink, NO_PASSWORD, SETUP_LINK_DAYS } from "@/server/auth/setup-links";
import { sha256 } from "@/server/lib/crypto";

let w: World;
beforeEach(async () => { w = await setup(); });

const tokenOf = (path: string) => path.split("#")[1];
async function newUser(email = "lebogang@atec.test") {
  const u: any = await createResource(w.db, w.admin, "users", { email, name: "Lebogang Test", role: "service_desk" });
  return u;
}

describe("Accounts without a password", () => {
  it("can be created without a password, cannot sign in, and show as 'password not set'", async () => {
    const u = await newUser();
    const [row] = await w.db.select().from(s.users).where(eq(s.users.id, u.id));
    expect(row.passwordHash).toBe(NO_PASSWORD);
    await expect(login("lebogang@atec.test", NO_PASSWORD)).rejects.toThrow(/Incorrect email or password/);
    await expect(login("lebogang@atec.test", "")).rejects.toThrow(/Incorrect email or password/);
    const list = (await listResource(w.db, "users")) as any[];
    const me = list.find((x) => x.id === u.id);
    expect(me.passwordSet).toBe(false);
    expect(me.passwordHash).toBeUndefined();
    expect(list.find((x) => x.id === w.admin.id).passwordSet).toBe(true);
  });
});

describe("Setup links", () => {
  it("let the person choose a password once, then sign in", async () => {
    const u = await newUser();
    const link = await createSetupLink(w.db, w.admin, u.id);
    expect(link.path).toMatch(/^\/setup\/account#.{40,}$/);
    const token = tokenOf(link.path);
    // Only a hash is stored.
    const [t] = await w.db.select().from(s.userSetupTokens).where(eq(s.userSetupTokens.userId, u.id));
    expect(t.tokenHash).toBe(sha256(token));
    expect(JSON.stringify(t)).not.toContain(token);

    expect(await inspectSetupLink(w.db, token)).toEqual({ name: "Lebogang Test", email: "lebogang@atec.test", firstTime: true });
    await expect(completeSetupLink(w.db, token, "short")).rejects.toThrow(/at least 12/);
    await completeSetupLink(w.db, token, "a-long-enough-password");
    await expect(login("lebogang@atec.test", "a-long-enough-password")).resolves.toEqual({ mfaPending: false });

    // Used up.
    await expect(inspectSetupLink(w.db, token)).rejects.toThrow(/not valid or has expired/);
    await expect(completeSetupLink(w.db, token, "another-long-password")).rejects.toThrow(/not valid or has expired/);
  });

  it(`expire after ${SETUP_LINK_DAYS} days`, async () => {
    const u = await newUser();
    const token = tokenOf((await createSetupLink(w.db, w.admin, u.id)).path);
    advance(SETUP_LINK_DAYS * 24 * 60 + 1);
    await expect(completeSetupLink(w.db, token, "a-long-enough-password")).rejects.toThrow(/not valid or has expired/);
  });

  it("a new link cancels the earlier one", async () => {
    const u = await newUser();
    const first = tokenOf((await createSetupLink(w.db, w.admin, u.id)).path);
    const second = tokenOf((await createSetupLink(w.db, w.admin, u.id)).path);
    await expect(inspectSetupLink(w.db, first)).rejects.toThrow(/not valid/);
    await expect(inspectSetupLink(w.db, second)).resolves.toMatchObject({ email: "lebogang@atec.test" });
  });

  it("do not work for deactivated users, or with a made-up token", async () => {
    const u = await newUser();
    const token = tokenOf((await createSetupLink(w.db, w.admin, u.id)).path);
    await w.db.update(s.users).set({ active: false }).where(eq(s.users.id, u.id));
    await expect(inspectSetupLink(w.db, token)).rejects.toThrow(/not valid/);
    await expect(createSetupLink(w.db, w.admin, u.id)).rejects.toThrow(/deactivated/);
    await expect(inspectSetupLink(w.db, "x".repeat(43))).rejects.toThrow(/not valid/);
  });

  it("work as a password reset: old sessions end, two-factor is kept, both steps are audited", async () => {
    await w.db.update(s.users).set({ mfaEnabled: true }).where(eq(s.users.id, w.tech.id!));
    await w.db.insert(s.sessions).values({ userId: w.tech.id!, tokenHash: "old-session", mfaVerified: true, expiresAt: new Date(Date.now() + 3600_000) });
    const token = tokenOf((await createSetupLink(w.db, w.admin, w.tech.id!)).path);
    expect((await inspectSetupLink(w.db, token)).firstTime).toBe(false);
    await completeSetupLink(w.db, token, "a-brand-new-password");
    const open = await w.db.select().from(s.sessions).where(and(eq(s.sessions.userId, w.tech.id!), isNull(s.sessions.revokedAt)));
    expect(open).toHaveLength(0);
    const [u] = await w.db.select().from(s.users).where(eq(s.users.id, w.tech.id!));
    expect(u.mfaEnabled).toBe(true);
    const actions = (await w.db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId, w.tech.id!))).map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["user.setup_link_created", "user.setup_link_used"]));
  });
});
