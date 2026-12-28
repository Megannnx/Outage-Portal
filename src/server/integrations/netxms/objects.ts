/**
 * Local cache of NetXMS objects (IDs, names, IPs, parents) in `netxms_objects`.
 * Lookups go to the database first; NetXMS is only asked (one GET per object, throttled)
 * when an object is missing or its cached copy is older than the allowed age.
 */
import { eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "../../db/client";
import { netxmsObjects } from "../../db/schema";
import { clock } from "../../lib/clock";
import { AppError } from "../../lib/errors";
import { className, type NetxmsClient, type NxObjectSummary } from "./client";

export type CachedObject = typeof netxmsObjects.$inferSelect;

/** Fields kept from GET /v1/objects/{id} (everything else is dropped). */
const KEEP = [
  "id", "name", "alias", "class", "objectClass", "status", "primaryIp", "primaryIP", "ipAddress", "parents",
  "operState", "adminState", "expectedState", "ifAlias", "description", "speed", "index", "ifIndex", "macAddress", "type",
  "peerNodeId", "peerInterfaceId", "comments", "children", "downSince",
];

const DAY = 24 * 3600_000;

export async function upsertSummaries(db: Tx, rows: { object: NxObjectSummary; fields?: Record<string, string> }[]) {
  const now = clock.now();
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500).map((r) => ({
      id: r.object.id, class: r.object.class, name: r.object.name, alias: r.object.alias,
      primaryIp: cleanIp(r.fields?.primaryIP ?? r.fields?.primaryIp ?? ""), seenAt: now,
    }));
    if (!chunk.length) continue;
    await db.insert(netxmsObjects).values(chunk).onConflictDoUpdate({
      target: netxmsObjects.id,
      set: {
        class: sql`excluded.class`, name: sql`excluded.name`, alias: sql`excluded.alias`, seenAt: sql`excluded.seen_at`,
        // Keep a known IP if this query did not ask for it.
        primaryIp: sql`case when excluded.primary_ip <> '' then excluded.primary_ip else ${netxmsObjects.primaryIp} end`,
      },
    });
  }
}

export function cleanIp(v: unknown): string {
  const s = String(v ?? "").trim().replace(/\/\d+$/, "");
  return /^[0-9a-fA-F:.]+$/.test(s) && s !== "0.0.0.0" ? s : "";
}

function pick(o: Record<string, any>) {
  const out: Record<string, unknown> = {};
  for (const k of KEEP) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

function idList(p: any): number[] {
  return (Array.isArray(p) ? p : [p]).map((x: any) => Number(typeof x === "object" && x ? x.id ?? x.objectId : x)).filter((n) => Number.isFinite(n) && n > 0);
}
function parentsOf(o: Record<string, any>): number[] { return idList(o.parents ?? o.parentIds ?? o.parent ?? []); }
/** The objects directly below this one, as NetXMS last listed them. */
export function childrenOf(o: CachedObject): number[] { return idList((o.details as Record<string, any>).children ?? []); }

/**
 * One object with its parents. Uses the cache when it is younger than maxAgeMs.
 * Objects this NetXMS user may not read (e.g. subnets) are cached as "unreadable" with no
 * parents, so they are not asked for again until the cache entry expires.
 */
export async function getObject(db: Tx, client: NetxmsClient, id: number, maxAgeMs = 7 * DAY): Promise<CachedObject> {
  const [hit] = await db.select().from(netxmsObjects).where(eq(netxmsObjects.id, id));
  if (hit?.detailsAt && hit.parentIds && clock.now().getTime() - hit.detailsAt.getTime() < maxAgeMs) return hit;
  let o: Record<string, any>;
  try {
    o = (await client.object(id)) ?? {};
  } catch (e) {
    const status = (e as AppError).details && ((e as AppError).details as any).httpStatus;
    if (status === 403 || status === 404) o = { id, unreadable: true };
    else throw e;
  }
  const now = clock.now();
  const row = {
    id,
    class: o.unreadable ? (hit?.class || "unreadable") : className(o.class ?? o.objectClass ?? hit?.class),
    name: String(o.name ?? hit?.name ?? ""),
    alias: String(o.alias ?? hit?.alias ?? ""),
    primaryIp: cleanIp(o.primaryIp ?? o.primaryIP ?? o.ipAddress ?? "") || hit?.primaryIp || "",
    parentIds: o.unreadable ? [] : parentsOf(o),
    details: o.unreadable ? { unreadable: true } : pick(o),
    seenAt: now, detailsAt: now,
  };
  const [saved] = await db.insert(netxmsObjects).values(row).onConflictDoUpdate({ target: netxmsObjects.id, set: row }).returning();
  return saved;
}

/**
 * Walk up from an object until `targetId` is reached. Returns the chain from the object
 * up to (and including) the target, or null when the object is not under the target.
 * NetXMS objects can have several parents (e.g. a node is in a subnet and a container).
 */
export async function pathTo(db: Tx, client: NetxmsClient, id: number, targetId: number, maxAgeMs = 7 * DAY, maxDepth = 12): Promise<number[] | null> {
  const seen = new Set<number>([id]);
  let frontier: number[][] = [[id]];
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next: number[][] = [];
    for (const chain of frontier) {
      const o = await getObject(db, client, chain[chain.length - 1], maxAgeMs);
      for (const p of o.parentIds ?? []) {
        if (p === targetId) return [...chain, p];
        if (seen.has(p)) continue;
        seen.add(p);
        next.push([...chain, p]);
      }
    }
    frontier = next;
  }
  return null;
}

export async function cachedByIds(db: Tx, ids: number[]): Promise<Map<number, CachedObject>> {
  if (!ids.length) return new Map();
  const rows = await db.select().from(netxmsObjects).where(inArray(netxmsObjects.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}
