/**
 * Monitoring links and the "active" switch of a site decide how its outage ends: the "up"
 * is matched through them. Changing them while the site is down would leave the incident
 * open forever, still telling customers the site is down. So those changes wait.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client";
import { incidents, sites } from "../db/schema";
import { conflict } from "../lib/errors";
import { lockSite } from "./lifecycle";

/** Open incident reference per site (validating, active or restoring). */
export async function openOutages(db: Tx): Promise<Map<string, string>> {
  const rows = await db.select({ siteId: incidents.siteId, reference: incidents.reference }).from(incidents)
    .where(inArray(incidents.phase, ["validating", "active", "restoring"]));
  return new Map(rows.map((r) => [r.siteId, r.reference]));
}

/** Call inside the transaction that makes the change: the site lock keeps a new outage from starting in between. */
export async function assertNoOpenOutage(tx: Tx, siteId: string, change: string) {
  await lockSite(tx, siteId);
  const [open] = await tx.select({ reference: incidents.reference, name: sites.name }).from(incidents)
    .innerJoin(sites, eq(sites.id, incidents.siteId))
    .where(and(eq(incidents.siteId, siteId), inArray(incidents.phase, ["validating", "active", "restoring"])));
  if (open) throw conflict(`${open.name} has an open outage (${open.reference}), so ${change} now would leave that outage open. Wait until it is restored, or close the outage first.`);
}
