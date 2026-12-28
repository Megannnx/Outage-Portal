/**
 * Permanently remove a user's profile while keeping every record linked to them.
 *
 * Causes, technical updates, RFOs, dispatches and template approvals point at the user row,
 * so the row stays as a shell holding only the person's name. Their email address, password,
 * two-factor secret, sessions and setup links are wiped, they disappear from Admin › Users,
 * and the email address can be used for a new account. This cannot be undone.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DB } from "../db/client";
import { escalationRules, recipients, sessions, userSetupTokens, users } from "../db/schema";
import { audit, type Actor } from "../audit/audit";
import { clock } from "../lib/clock";
import { badRequest, forbidden, notFound } from "../lib/errors";

export async function removeUser(db: DB, actor: Actor, userId: string, confirmEmail: string) {
  return db.transaction(async (tx) => {
    // Lock the administrators first, so two of them cannot remove each other at the same moment.
    const admins = await tx.select({ id: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.active, true))).orderBy(users.id).for("update");
    if (!admins.some((a) => a.id === actor.id)) throw forbidden();
    const [u] = await tx.select().from(users).where(and(eq(users.id, userId), isNull(users.removedAt))).for("update");
    if (!u) throw notFound("User not found");
    if (u.id === actor.id) throw badRequest("You cannot remove your own account. Ask another administrator.");
    if (confirmEmail.trim().toLowerCase() !== u.email.toLowerCase()) throw badRequest("The email address does not match this user. Nothing was removed.");

    await tx.delete(sessions).where(eq(sessions.userId, u.id));
    await tx.delete(userSetupTokens).where(eq(userSetupTokens.userId, u.id));
    await tx.update(users).set({
      email: `removed-${u.id}@removed.invalid`, passwordHash: "!removed", mfaSecretEnc: null, mfaEnabled: false,
      active: false, failedLogins: 0, lockedUntil: null, lastLoginAt: null, removedAt: clock.now(),
    }).where(eq(users.id, u.id));
    await audit(tx, actor, "users.removed", "users", u.id, { name: u.name, email: u.email, role: u.role }, null);

    // Addresses typed into alert rules or contacts are separate from the profile: report them, don't guess.
    const rules = await tx.select({ d: escalationRules.description, t: escalationRules.trigger, e: escalationRules.notifyEmails }).from(escalationRules).where(eq(escalationRules.active, true));
    const contacts = await tx.select({ id: recipients.id }).from(recipients).where(sql`lower(${recipients.email}) = lower(${u.email})`);
    return {
      name: u.name,
      stillEmailedBy: [
        ...rules.filter((r) => r.e.some((x) => x.toLowerCase() === u.email.toLowerCase())).map((r) => `Alert rule: ${r.d || r.t}`),
        ...(contacts.length ? ["ISPs & contacts list"] : []),
      ],
    };
  });
}
