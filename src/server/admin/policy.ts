/**
 * Policy changes made by an administrator. Only the fields that person changed are written, and
 * only if nobody else changed the same field since they opened the page.
 */
import { sql } from "drizzle-orm";
import type { DB } from "../db/client";
import { audit, type Actor } from "../audit/audit";
import { getSettings, updateSettings, SettingsSchema, type Settings } from "../domain/settings";
import { badRequest, conflict } from "../lib/errors";
import { canonicalJson } from "../lib/crypto";

const LABELS: Partial<Record<keyof Settings, string>> = {
  residentDelivery: "Who receives resident messages", residentTestAccounts: "Test account codes",
  supportContactByNetwork: "Support contact (FSN / FMAS)", supportContact: "Support contact (no network)",
};
const label = (k: string) => LABELS[k as keyof Settings] ?? k.replace(/([A-Z])/g, " $1").toLowerCase().replace(/^./, (c) => c.toUpperCase());
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

export async function changePolicy(db: DB, actor: Actor, changes: Record<string, unknown>, expected: Record<string, unknown>): Promise<Settings> {
  const unknown = Object.keys(changes).filter((k) => !(k in SettingsSchema.shape));
  if (unknown.length) throw badRequest(`Unknown setting: ${unknown.join(", ")}`);
  const parsed = SettingsSchema.partial().parse(changes) as Record<string, unknown>;
  // Only the fields that were sent: the schema fills in its defaults for the others.
  const patch = Object.fromEntries(Object.keys(changes).filter((k) => parsed[k] !== undefined).map((k) => [k, parsed[k]]));
  if (Array.isArray(patch.deliveryRetryMinutes) && !patch.deliveryRetryMinutes.length) throw badRequest("Give at least one retry step for deliveries, for example 1, 3, 10.");
  for (const p of (patch.telegramPatterns as string[] | undefined) ?? []) {
    try { new RegExp(p); } catch { throw badRequest(`Not a valid pattern: ${p}`); }
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(7210002)`); // one policy change at a time
    const before = (await getSettings(tx)) as Record<string, unknown>;
    const wanted = Object.keys(patch).filter((k) => !same(before[k], patch[k]));
    const clash = wanted.filter((k) => !(k in expected) || !same(before[k], expected[k]));
    if (clash.length) throw conflict(`Nothing was saved: someone else has changed ${clash.map((k) => `“${label(k)}”`).join(", ")} since you opened this page. Reload the page to see the current values, then make your change again.`);
    if (!wanted.length) return before as Settings;
    const only = (from: Record<string, unknown>) => Object.fromEntries(wanted.map((k) => [k, from[k]]));
    const after = await updateSettings(tx, only(patch) as Partial<Settings>, actor.id);
    await audit(tx, actor, "settings.updated", "settings", "global", only(before), only(patch));
    return after;
  });
}
