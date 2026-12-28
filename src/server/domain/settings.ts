import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "../db/client";
import { settings } from "../db/schema";

/** Every operational knob, with safe defaults. Stored in `settings`, edited by administrators. */
export const SettingsSchema = z.object({
  validationMinutes: z.number().int().min(1).max(30).default(3),
  updateIntervalMinutes: z.number().int().min(15).max(480).default(120),
  /** Restart the 2-hour clock after an immediate technical update. */
  resetIntervalOnImmediate: z.boolean().default(true),
  restorationStabilityMinutes: z.number().int().min(0).max(60).default(5),
  /** A new outage within this window after restoration is linked to the previous incident. */
  relatedIncidentWindowMinutes: z.number().int().min(0).max(1440).default(120),
  correlationWindowMinutes: z.number().int().min(1).max(60).default(10),
  /** Delivery retry backoff (minutes). After the last step the delivery is failed and alerted. */
  deliveryRetryMinutes: z.array(z.number().int().min(1)).default([1, 3, 10, 30, 60]),
  businessHoursStart: z.number().int().min(0).max(23).default(7),
  businessHoursEnd: z.number().int().min(1).max(24).default(18),
  supportContact: z.string().default("ATEC Support: support@atec.co.za"),
  /** Per-network support line (keyed by site network, e.g. FSN, FMAS); falls back to supportContact. */
  supportContactByNetwork: z.record(z.string(), z.string()).default({
    FSN: "Fibre Suburb Support: support@fibresuburb.co.za",
    FMAS: "FMAS Support: support@fmas.co.za",
  }),
  /**
   * Resident safety lock. off = nothing is ever sent to residents (messages are
   * prepared and visible, but not delivered); test = only the test account codes
   * below receive resident messages; live = the site's residents receive them.
   */
  residentDelivery: z.enum(["off", "test", "live"]).default("off"),
  residentTestAccounts: z.array(z.string().trim().min(1).max(64)).max(10).transform((xs) => [...new Set(xs)]).default([]),
  /** Hard bounces before a recipient is marked invalid. */
  bounceInvalidThreshold: z.number().int().min(1).max(10).default(2),
  /** Minimum extraction confidence for a fact to be pre-ticked. */
  extractionConfidence: z.number().min(0).max(1).default(0.8),
  /**
   * NetXMS event names (push webhook). Only whole-device events: a site is down when its
   * main router stops responding, never because one port or interface went down.
   */
  downEvents: z.array(z.string()).default(["SYS_NODE_DOWN", "SYS_NODE_UNREACHABLE"]),
  upEvents: z.array(z.string()).default(["SYS_NODE_UP"]),
  monitoringSilenceAlertMinutes: z.number().int().min(5).max(1440).default(60),
  /**
   * NetXMS Web API (pull). Alarm event codes that mean "the device itself is down":
   * 28 = SYS_NODE_DOWN, 68 = SYS_NODE_UNREACHABLE. Interface alarms (4/5, 45, 46, 62, 63) never count.
   */
  netxmsDownEventCodes: z.array(z.number().int()).default([28, 68]),
  netxmsPollSeconds: z.number().int().min(30).max(600).default(60),
  /** Daily Managed Networks port report, local time (Africa/Johannesburg), every day of the week. */
  netxmsReportTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("07:00"),
  netxmsManagedNetworksName: z.string().default("Managed Networks (3rd Party Monitoring)"),
  /** Found by the scan and kept here so the container is never searched for by name again. */
  netxmsManagedNetworksId: z.number().int().nullable().default(null),
  /** Who gets the daily port report. Not decided yet (17 Nov 2026) — the report is only shown in the portal until set. */
  netxmsReportRecipients: z.array(z.string().email()).default([]),
  /** Site containers under Managed Networks that are never reported (21 Dec 2026: not reported to anyone). Matched by name, case-insensitive. */
  netxmsReportExcludeSites: z.array(z.string().trim().min(1)).default(["FSN Networks", "GAIA Fibonacci"]),
  /** Telegram backup parser: regexes with named groups `object` and `state` (down|up words). */
  telegramPatterns: z.array(z.string()).default([
    "(?<object>[A-Z0-9][\\w .\\-/]+?)\\s+(?:is|went|changed to)\\s+(?<state>down|up|unreachable|offline|online)",
  ]),
});
export type Settings = z.infer<typeof SettingsSchema>;

/**
 * Resident safety lock for one resident delivery, read at the moment of sending.
 * Returns why the delivery must not go out, or null when it may.
 */
export function residentLockReason(s: Pick<Settings, "residentDelivery" | "residentTestAccounts">, d: { channel: string; address: string }): string | null {
  if (s.residentDelivery === "live") return null;
  if (s.residentDelivery === "test") {
    const isTestAccount = d.channel === "client_api" && d.address.startsWith("account:") && s.residentTestAccounts.includes(d.address.slice("account:".length));
    return isTestAccount ? null : "Resident test mode — real residents are not contacted";
  }
  return "Resident sending is locked until go-live (Admin › Settings)";
}

export async function getSettings(db: Tx): Promise<Settings> {
  const rows = await db.select().from(settings);
  const merged: Record<string, unknown> = {};
  for (const r of rows) merged[r.key] = r.value;
  return SettingsSchema.parse(merged);
}

/** Writes the given settings as they are. For changes made by a person use changePolicy (admin/policy.ts). */
export async function updateSettings(db: Tx, patch: Partial<Settings>, userId: string | null) {
  const current = await getSettings(db);
  const next = SettingsSchema.parse({ ...current, ...patch });
  for (const [k, v] of Object.entries(patch)) {
    await db.insert(settings).values({ key: k, value: (next as any)[k], updatedBy: userId ?? undefined })
      .onConflictDoUpdate({ target: settings.key, set: { value: (next as any)[k], updatedBy: userId ?? undefined, updatedAt: new Date() } });
  }
  void eq;
  return next;
}
