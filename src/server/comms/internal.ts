/**
 * Internal notifications (Technical, supervisors, escalations).
 * Kept completely separate from customer communications: different code path,
 * different subject prefix, never uses customer templates or recipient lists.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { DB, Tx } from "../db/client";
import { internalSends, recipients, technicianDispatches, users } from "../db/schema";
import { enqueue } from "../scheduler/jobs";
import { clock } from "../lib/clock";
import { getAdapter, DeliveryError } from "./adapters";
import { raiseAlert, resolveAlert } from "../lib/alerts";
import { sha256 } from "../lib/crypto";

export interface InternalMessage { to: string[]; subject: string; text: string; incidentId?: string | null; dispatchId?: string | null; key: string }

export async function queueInternal(db: Tx, m: InternalMessage) {
  const to = [...new Set(m.to.map((x) => x.trim().toLowerCase()).filter(Boolean))];
  if (!to.length) {
    await raiseAlert(db, `internal_no_recipients:${m.key}`, "warning", `Internal notification "${m.subject}" has no recipients configured`, m.incidentId);
    return;
  }
  await enqueue(db, {
    kind: "internal_notify", runAt: clock.now(), incidentId: m.incidentId ?? null, dedupeKey: `internal:${sha256(m.key)}`,
    payload: { ...m, to, subject: `[INTERNAL] ${m.subject}` }, maxAttempts: 14, // keeps trying for about 4 hours
  });
}

/** Team mailboxes + users holding the given roles. */
export async function internalAddresses(db: Tx, opts: { team?: string | null; roles?: string[]; emails?: string[] }) {
  const out: string[] = [...(opts.emails ?? [])];
  if (opts.team) {
    const rs = await db.select().from(recipients).where(and(eq(recipients.audience, "internal"), eq(recipients.team, opts.team), eq(recipients.status, "active")));
    out.push(...rs.map((r) => r.email));
  }
  if (opts.roles?.length) {
    const us = await db.select().from(users).where(and(inArray(users.role, opts.roles as ("admin" | "technical" | "service_desk")[]), eq(users.active, true)));
    out.push(...us.map((u) => u.email));
  }
  return [...new Set(out.map((e) => e.toLowerCase()))];
}

export async function runInternalNotify(db: DB, payload: InternalMessage) {
  const adapter = getAdapter("smtp");
  const err = adapter.configError();
  if (err) {
    await raiseAlert(db, "adapter_config:smtp", "critical", `SMTP is not configured (${err}). Internal notifications cannot be sent.`);
    throw new DeliveryError(err, true);
  }
  await resolveAlert(db, "adapter_config:smtp");
  const done = new Set((await db.select({ a: internalSends.address }).from(internalSends).where(eq(internalSends.messageKey, payload.key))).map((r) => r.a));
  // One bad address must never stop the people after it: each address stands on its own.
  const refused: string[] = [];
  let retry: DeliveryError | null = null;
  for (const to of payload.to) {
    if (done.has(to)) continue; // already sent on an earlier attempt
    try {
      await adapter.send({
        deliveryId: sha256(`${payload.key}|${to}`).slice(0, 32), address: to, subject: payload.subject, text: payload.text,
        html: `<pre style="font-family:Arial,sans-serif;white-space:pre-wrap">${payload.text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`,
        meta: { incidentReference: "", siteCode: "", audience: "internal", kind: "internal" },
      });
    } catch (e) {
      const de = e instanceof DeliveryError ? e : new DeliveryError((e as Error).message, true);
      if (de.transient) retry = de; else refused.push(`${to} (${de.message})`);
      if (de.accountWide) break; // login or server trouble: nobody else would get it now either
      continue;
    }
    done.add(to);
    await db.insert(internalSends).values({ messageKey: payload.key, address: to, sentAt: clock.now() }).onConflictDoNothing();
  }
  await resolveAlert(db, `internal_no_recipients:${payload.key}`);
  if (payload.dispatchId && done.size) {
    await db.update(technicianDispatches).set({ status: "sent", sentAt: clock.now() })
      .where(and(eq(technicianDispatches.id, payload.dispatchId), eq(technicianDispatches.status, "requested")));
  }
  const problem = [refused.length ? `refused for ${refused.join(", ")}` : "", retry ? `retrying after: ${retry.message}` : ""].filter(Boolean).join("; ");
  if (problem) await raiseAlert(db, `internal_failed:${payload.key}`, done.size ? "warning" : "critical", `"${payload.subject}" reached ${done.size} of ${payload.to.length} people (${problem})`, payload.incidentId);
  else await resolveAlert(db, `internal_failed:${payload.key}`);
  if (retry) throw retry; // the job runs again, for the people who have not had it yet
}
