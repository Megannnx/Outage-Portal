import { desc, sql } from "drizzle-orm";
import type { DB, Tx } from "../db/client";
import { auditLogs } from "../db/schema";
import { sha256, canonicalJson } from "../lib/crypto";
import { clock } from "../lib/clock";

export interface Actor { id: string | null; label: string; ip?: string | null }
export const SYSTEM: Actor = { id: null, label: "System" };

/**
 * Append to the hash-chained audit log. Serialised with an advisory lock so the
 * chain stays linear under concurrent writers.
 *
 * Always runs in a transaction (a savepoint when the caller already has one): a
 * transaction-scoped advisory lock taken on a bare pool connection is released as
 * soon as that statement ends, which would let two writers chain onto the same row.
 */
export async function audit(db: Tx, actor: Actor, action: string, entityType: string, entityId: string, before?: unknown, after?: unknown) {
  // Both the root db and an open transaction expose transaction(); on a transaction it is a savepoint.
  await (db as DB).transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(7210001)`);
    const [prev] = await tx.select({ hash: auditLogs.hash }).from(auditLogs).orderBy(desc(auditLogs.id)).limit(1);
    const prevHash = prev?.hash ?? "genesis";
    const at = new Date(Math.floor(clock.now().getTime()));
    const payload = canonicalJson({ at: at.toISOString(), actor: actor.id, action, entityType, entityId, before: before ?? null, after: after ?? null });
    await tx.insert(auditLogs).values({
      at, actorId: actor.id, actorLabel: actor.label, action, entityType, entityId,
      before: before == null ? null : JSON.parse(canonicalJson(before)), after: after == null ? null : JSON.parse(canonicalJson(after)), ip: actor.ip ?? null,
      prevHash, hash: sha256(prevHash + payload),
    });
  });
}
