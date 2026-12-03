import { asc, desc } from "drizzle-orm";
import type { DB } from "../db/client";
import { auditLogs } from "../db/schema";
import { sha256, canonicalJson } from "../lib/crypto";

/** Recompute the hash chain to detect tampering (run from Admin › System health). */
export async function verifyAuditChain(db: DB, limit = 100000) {
  const rows = await db.select().from(auditLogs).orderBy(asc(auditLogs.id)).limit(limit);
  let prev = "genesis";
  for (const r of rows) {
    const payload = canonicalJson({ at: r.at.toISOString(), actor: r.actorId, action: r.action, entityType: r.entityType, entityId: r.entityId, before: r.before ?? null, after: r.after ?? null });
    if (r.prevHash !== prev || r.hash !== sha256(prev + payload)) return { ok: false, brokenAt: r.id, checked: rows.length };
    prev = r.hash;
  }
  return { ok: true, brokenAt: null, checked: rows.length };
}

/**
 * Verify the NEWEST `count` entries (where tampering would matter most), anchored on the
 * entry just before them, so the check stays fast however long the log grows.
 */
export async function verifyRecentAuditChain(db: DB, count = 2000) {
  const newest = await db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(count + 1);
  const rows = newest.reverse();
  if (rows.length <= count) return verifyAuditChain(db, count); // whole log fits: check from the start
  let prev = rows[0].hash; // anchor: the entry just before the checked range
  for (const r of rows.slice(1)) {
    const payload = canonicalJson({ at: r.at.toISOString(), actor: r.actorId, action: r.action, entityType: r.entityType, entityId: r.entityId, before: r.before ?? null, after: r.after ?? null });
    if (r.prevHash !== prev || r.hash !== sha256(prev + payload)) return { ok: false, brokenAt: r.id, checked: count };
    prev = r.hash;
  }
  return { ok: true, brokenAt: null, checked: count };
}
