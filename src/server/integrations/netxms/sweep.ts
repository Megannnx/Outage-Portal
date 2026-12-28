/**
 * NetXMS housekeeping run from the worker's 30-second sweep (one worker at a time):
 *  - read alarms every netxmsPollSeconds (site down/up detection),
 *  - queue the daily port report once the report time has passed,
 *  - queue a device-ID scan on first start and then weekly.
 * Does nothing when NETXMS_API_URL / NETXMS_API_USER / NETXMS_API_PASSWORD are not set.
 */
import { desc, eq, sql } from "drizzle-orm";
import type { DB } from "../../db/client";
import { netxmsScans } from "../../db/schema";
import { getSettings } from "../../domain/settings";
import { enqueue } from "../../scheduler/jobs";
import { clock, addMinutes } from "../../lib/clock";
import { getNetxmsClient } from "./client";
import { pollNetxmsAlarms } from "./alarms";
import { maybeScheduleDailyReport, recoverStuckReports } from "./port-report";

/** True for at most one caller per `seconds` (lease row in integration_health). */
async function takeLease(db: DB, key: string, seconds: number): Promise<boolean> {
  const now = clock.now();
  const r = await db.execute(sql`
    insert into integration_health (key, label, last_success_at) values (${key}, ${key}, ${now.toISOString()})
    on conflict (key) do update set last_success_at = excluded.last_success_at
      where integration_health.last_success_at is null or integration_health.last_success_at <= ${new Date(now.getTime() - seconds * 1000).toISOString()}
    returning key`);
  return r.rows.length > 0;
}

export async function runNetxmsSweep(db: DB) {
  const client = getNetxmsClient();
  if (!client) return;
  const s = await getSettings(db);
  if (await takeLease(db, "netxms_poll_lease", Math.max(20, s.netxmsPollSeconds - 5))) {
    try { await pollNetxmsAlarms(db, client); }
    catch (e) { console.error("[netxms] alarm poll failed:", (e as Error).message); }
  }
  try { await recoverStuckReports(db); await maybeScheduleDailyReport(db, s); }
  catch (e) { console.error("[netxms] scheduling the port report failed:", (e as Error).message); }
  const [lastOk] = await db.select().from(netxmsScans).where(eq(netxmsScans.status, "done")).orderBy(desc(netxmsScans.startedAt)).limit(1);
  const [latest] = await db.select().from(netxmsScans).orderBy(desc(netxmsScans.startedAt)).limit(1);
  // After a failed scan wait 6 hours before trying again on its own (the admin page can always run one).
  const backingOff = latest && latest.status !== "done" && latest.startedAt > addMinutes(clock.now(), latest.status === "running" ? -60 : -360);
  if (!backingOff && (!lastOk || lastOk.startedAt < addMinutes(clock.now(), -7 * 1440))) {
    await enqueue(db, { kind: "netxms_scan", runAt: clock.now(), dedupeKey: "netxms-scan", maxAttempts: 3 });
  }
}
