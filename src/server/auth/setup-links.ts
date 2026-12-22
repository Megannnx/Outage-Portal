/**
 * One-time account setup links (Dec 2026).
 *
 * Administrators create accounts without a password. When they are ready, they copy a
 * setup link for the person (Admin › Users) and send it themselves; the portal never
 * emails it. The person opens the link, chooses their own password, then signs in and
 * sets up two-factor as usual. A link works once, expires after SETUP_LINK_DAYS, and
 * creating a new link cancels the person's earlier unused ones. The same link also
 * works as a password reset for an existing account (two-factor is left as it is).
 */
import { and, eq, gt, isNull } from "drizzle-orm";
import type { DB, Tx } from "../db/client";
import { sessions, userSetupTokens, users } from "../db/schema";
import { randomToken, sha256 } from "../lib/crypto";
import { clock } from "../lib/clock";
import { AppError, badRequest, notFound } from "../lib/errors";
import { audit, type Actor } from "../audit/audit";
import { hashPassword } from "./session";

export const SETUP_LINK_DAYS = 7;
/** Stored as the password hash of an account that has no password yet. Never matches a password. */
export const NO_PASSWORD = "!setup-pending";

const invalid = () => new AppError("invalid_link", "This setup link is not valid or has expired. Ask an administrator for a new one.", 400);

/** Makes the person's unused links stop working. */
export async function cancelSetupLinks(tx: Tx, userId: string) {
  await tx.update(userSetupTokens).set({ usedAt: clock.now() }).where(and(eq(userSetupTokens.userId, userId), isNull(userSetupTokens.usedAt)));
}

/** Creates a new link for the user. Returns the path (the token is in the #fragment, so it never reaches server logs). */
export async function createSetupLink(db: DB, actor: Actor, userId: string) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u || u.removedAt) throw notFound("User not found");
  if (!u.active) throw badRequest("This user is deactivated. Activate them first.");
  const token = randomToken();
  const expiresAt = new Date(clock.now().getTime() + SETUP_LINK_DAYS * 86_400_000);
  await db.transaction(async (tx) => {
    await cancelSetupLinks(tx, u.id);
    await tx.insert(userSetupTokens).values({ userId: u.id, tokenHash: sha256(token), expiresAt, createdBy: actor.id });
    await audit(tx, actor, "user.setup_link_created", "user", u.id, undefined, { email: u.email, expiresAt: expiresAt.toISOString() });
  });
  return { path: `/setup/account#${token}`, expiresAt, email: u.email, name: u.name };
}

async function findValid(db: DB, token: string) {
  if (!token || token.length < 20 || token.length > 200) throw invalid();
  const [row] = await db.select({ t: userSetupTokens, u: users }).from(userSetupTokens)
    .innerJoin(users, eq(users.id, userSetupTokens.userId))
    .where(and(eq(userSetupTokens.tokenHash, sha256(token)), isNull(userSetupTokens.usedAt), gt(userSetupTokens.expiresAt, clock.now())));
  if (!row || !row.u.active) throw invalid();
  return row;
}

/** What the setup page shows before the person chooses a password. */
export async function inspectSetupLink(db: DB, token: string) {
  const { u } = await findValid(db, token);
  return { name: u.name, email: u.email, firstTime: u.passwordHash === NO_PASSWORD };
}

/** Sets the person's password and uses up the link. Signs them out everywhere. */
export async function completeSetupLink(db: DB, token: string, password: string, ip: string | null = null) {
  const { t, u } = await findValid(db, token);
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    // Use the link up first, so two simultaneous submissions cannot both succeed.
    const used = await tx.update(userSetupTokens).set({ usedAt: clock.now() })
      .where(and(eq(userSetupTokens.id, t.id), isNull(userSetupTokens.usedAt))).returning({ id: userSetupTokens.id });
    if (!used.length) throw invalid();
    await tx.update(users).set({ passwordHash, failedLogins: 0, lockedUntil: null }).where(eq(users.id, u.id));
    await tx.update(sessions).set({ revokedAt: clock.now() }).where(and(eq(sessions.userId, u.id), isNull(sessions.revokedAt)));
    await audit(tx, { id: u.id, label: u.email, ip }, "user.setup_link_used", "user", u.id);
  });
  return { email: u.email };
}
