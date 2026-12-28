/**
 * The regular checks one worker runs every 30 seconds. Each stands on its own: an error in one
 * (say, escalations) must never stop another, above all the reading of outages from NetXMS.
 */
import type { DB } from "../db/client";
import { runEscalationSweep, runHealthSweep } from "../escalations/engine";
import { closeStaleAlerts } from "../escalations/stale-alerts";
import { runNetxmsSweep } from "../integrations/netxms/sweep";
import { raiseAlert, resolveAlert } from "../lib/alerts";

export interface SweepStep { key: string; label: string; run: (db: DB) => Promise<unknown> }

export const SWEEP_STEPS: SweepStep[] = [
  { key: "netxms", label: "Reading NetXMS", run: runNetxmsSweep },
  { key: "escalations", label: "Checking escalations", run: runEscalationSweep },
  { key: "health", label: "Checking the portal's health", run: runHealthSweep },
  { key: "stale_alerts", label: "Closing finished alerts", run: closeStaleAlerts },
];

export async function runSweep(db: DB, steps: SweepStep[] = SWEEP_STEPS) {
  for (const s of steps) {
    try {
      await s.run(db);
      await resolveAlert(db, `sweep_failed:${s.key}`);
    } catch (e) {
      console.error(`[worker] ${s.label} failed:`, e);
      try { await raiseAlert(db, `sweep_failed:${s.key}`, "critical", `${s.label} failed (${(e as Error).message.slice(0, 300)}). It is tried again every 30 seconds; the other checks carry on.`); }
      catch { /* the database itself is unreachable: the health check reports that */ }
    }
  }
}
