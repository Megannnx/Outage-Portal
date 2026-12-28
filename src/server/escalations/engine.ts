/**
 * Escalation sweep — evaluated every 30 s by exactly one worker (advisory lock).
 * Conditions are derived from incident state in the database, so the sweep is
 * idempotent: escalations are keyed (incident, rule, subject) and auto-resolve
 * when the condition clears. Customer communications never depend on this.
 */
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { DB, Tx } from "../db/client";
import {
  alerts, causeOptions, communicationDeliveries, communicationSchedules, communications, escalationRules, escalations,
  incidents, integrationHealth, sites, technicianDispatches,
} from "../db/schema";
import { clock, minutesBetween, addMinutes } from "../lib/clock";
import { getSettings } from "../domain/settings";
import { isBusinessHours, fmtDuration, fmtDateTime } from "../lib/time";
import { queueInternal, internalAddresses } from "../comms/internal";
import { raiseAlert, resolveAlert } from "../lib/alerts";
import { addTimeline } from "../incidents/timeline";
import type { TechState } from "../domain/catalog";
import { residentTransport } from "../integrations/wave";
import { dispatchMissing } from "../../lib/dispatch";

export const TRIGGERS = {
  cause_overdue: "Service Desk has not confirmed the cause",
  dispatch_not_created: "Server-room power confirmed but no technician dispatch logged",
  dispatch_unacknowledged: "Technician dispatch not acknowledged",
  technical_update_overdue: "No technical update received",
  eta_passed: "ETA has passed and the link is still down",
  rfo_overdue: "Link restored but RFO not received",
  communication_overdue: "Scheduled customer update is overdue (scheduler stalled?)",
  delivery_failed: "Customer communication failed to deliver",
} as const;
export type Trigger = keyof typeof TRIGGERS;

interface Condition {
  incidentId: string; subjectRef: string; since: Date; message: string; team: string;
  /** The link is up but not yet confirmed stable: keep what was raised, raise nothing new. If it drops again, nothing was lost. */
  hold?: boolean;
}

async function conditions(tx: Tx, trigger: Trigger, now: Date): Promise<Condition[]> {
  const out: Condition[] = [];
  const open = await tx.select({ i: incidents, site: sites }).from(incidents).innerJoin(sites, eq(sites.id, incidents.siteId))
    .where(inArray(incidents.phase, ["active", "restoring", "awaiting_rfo"]));
  for (const { i, site } of open) {
    const base = `${i.reference} ${site.name}`;
    const ts = (i.techState ?? {}) as TechState;
    const hold = i.phase === "restoring", ongoing = i.phase === "active" || hold;
    switch (trigger) {
      case "cause_overdue":
        if (ongoing && !i.causeKey && i.validatedAt) out.push({ hold, incidentId: i.id, subjectRef: "", since: i.validatedAt, message: `${base}: cause not confirmed`, team: site.technicalTeam });
        break;
      case "dispatch_not_created": {
        if (!ongoing || !i.causeKey || !i.causeConfirmedAt) break;
        const [c] = await tx.select().from(causeOptions).where(eq(causeOptions.key, i.causeKey));
        if (!c?.requiresDispatch) break;
        const ds = await tx.select().from(technicianDispatches).where(eq(technicianDispatches.incidentId, i.id));
        if (dispatchMissing(ds)) out.push({ hold, incidentId: i.id, subjectRef: i.causeConfirmedAt.toISOString(), since: i.causeConfirmedAt, message: `${base}: ${c.label} — URGENT technician dispatch not yet logged`, team: site.technicalTeam });
        break;
      }
      case "dispatch_unacknowledged": {
        const ds = await tx.select().from(technicianDispatches).where(and(eq(technicianDispatches.incidentId, i.id), inArray(technicianDispatches.status, ["requested", "sent"])));
        for (const d of ds) out.push({ incidentId: i.id, subjectRef: d.id, since: d.requestedAt, message: `${base}: dispatch ${d.reference} not acknowledged`, team: d.team });
        break;
      }
      case "technical_update_overdue":
        if (ongoing && i.technicalAssigned) {
          const since = i.lastTechnicalUpdateAt ?? i.causeConfirmedAt ?? i.validatedAt ?? i.createdAt;
          out.push({ hold, incidentId: i.id, subjectRef: since.toISOString(), since, message: `${base}: no technical update since ${fmtDateTime(since)}`, team: i.assignedTeam ?? site.technicalTeam });
        }
        break;
      case "eta_passed":
        if (ongoing && ts.eta && !ts.etaUnavailable && new Date(ts.eta) < now)
          out.push({ hold, incidentId: i.id, subjectRef: ts.eta, since: new Date(ts.eta), message: `${base}: ETA ${fmtDateTime(ts.eta)} has passed — customers will no longer be quoted it; obtain a new ETA`, team: i.assignedTeam ?? site.technicalTeam });
        break;
      case "rfo_overdue":
        if (i.phase === "awaiting_rfo" && i.rfoStatus === "awaiting" && i.restorationConfirmedAt)
          out.push({ incidentId: i.id, subjectRef: "", since: i.restorationConfirmedAt, message: `${base}: RFO outstanding for ${fmtDuration((now.getTime() - i.restorationConfirmedAt.getTime()) / 1000)}`, team: i.assignedTeam ?? site.technicalTeam });
        break;
      case "communication_overdue": {
        const [s] = await tx.select().from(communicationSchedules).where(eq(communicationSchedules.incidentId, i.id));
        if (s?.active && s.nextDueAt && s.nextDueAt < now) out.push({ incidentId: i.id, subjectRef: s.nextDueAt.toISOString(), since: s.nextDueAt, message: `${base}: customer update due at ${fmtDateTime(s.nextDueAt)} has not gone out`, team: site.technicalTeam });
        break;
      }
      case "delivery_failed": {
        const failed = await tx.select({ c: communications }).from(communications)
          .where(and(eq(communications.incidentId, i.id), inArray(communications.status, ["failed", "partially_failed"])));
        for (const { c } of failed) out.push({ incidentId: i.id, subjectRef: c.id, since: c.createdAt, message: `${base}: "${c.kind}" to ${c.audience} ${c.status.replace("_", " ")}`, team: site.technicalTeam });
        break;
      }
    }
  }
  return out;
}

export async function runEscalationSweep(db: DB) {
  const now = clock.now();
  const settings = await getSettings(db);
  const rules = await db.select().from(escalationRules).where(eq(escalationRules.active, true));
  const byTrigger = new Map<string, typeof rules>();
  for (const r of rules) byTrigger.set(r.trigger, [...(byTrigger.get(r.trigger) ?? []), r].sort((a, b) => a.level - b.level));

  const failed: string[] = [];
  for (const trigger of Object.keys(TRIGGERS) as Trigger[]) {
    const tRules = byTrigger.get(trigger) ?? [];
    try { await db.transaction(async (tx) => {
      const conds = await conditions(tx, trigger, now);
      const live = new Set<string>();
      for (const c of conds) {
        for (const rule of tRules) {
          const key = `${c.incidentId}|${rule.id}|${c.subjectRef}`;
          if (minutesBetween(c.since, now) < rule.afterMinutes) continue;
          live.add(key);
          if (c.hold) continue;
          const bh = isBusinessHours(now, settings.businessHoursStart, settings.businessHoursEnd);
          if (rule.window === "business_hours" && !bh) continue;
          if (rule.window === "after_hours" && bh) continue;
          // One row per incident, rule and subject. One that was resolved is opened again when its condition returns.
          const [row] = await tx.insert(escalations).values({
            incidentId: c.incidentId, ruleId: rule.id, trigger, level: rule.level, subjectRef: c.subjectRef, raisedAt: now, message: c.message,
          }).onConflictDoUpdate({
            target: [escalations.incidentId, escalations.ruleId, escalations.subjectRef],
            set: { resolvedAt: null, acknowledgedAt: null, acknowledgedBy: null, raisedAt: now, message: c.message },
            setWhere: sql`${escalations.resolvedAt} is not null`,
          }).returning();
          if (!row) continue; // already open
          const to = await internalAddresses(tx, { roles: rule.notifyRoles, emails: rule.notifyEmails, team: rule.notifyTeam ? c.team : null });
          await queueInternal(tx, {
            key: `esc:${row.id}:${now.getTime()}`, incidentId: c.incidentId, to,
            subject: `Escalation L${rule.level}: ${c.message}`,
            text: `${TRIGGERS[trigger]}.\n\n${c.message}\nOutstanding for ${fmtDuration((now.getTime() - c.since.getTime()) / 1000)} (threshold ${rule.afterMinutes} min).\n\nThis is an internal escalation. Customer communications continue automatically.`,
          });
          await tx.update(escalations).set({ notified: to }).where(eq(escalations.id, row.id));
          await addTimeline(tx, c.incidentId, "escalation", `Escalation L${rule.level}: ${TRIGGERS[trigger]} (${to.length} notified)`);
          await raiseAlert(tx, alertKeyFor(trigger, c.incidentId, c.subjectRef), rule.level >= 2 ? "critical" : "warning", c.message, c.incidentId);
        }
      }
      // Auto-resolve escalations whose condition has cleared.
      const openEsc = await tx.select().from(escalations).where(and(eq(escalations.trigger, trigger), isNull(escalations.resolvedAt)));
      for (const e of openEsc) {
        if (!live.has(`${e.incidentId}|${e.ruleId}|${e.subjectRef}`)) await tx.update(escalations).set({ resolvedAt: now }).where(eq(escalations.id, e.id));
      }
      // …and the alerts they raised: an alert stays open only while its condition is still live.
      const liveAlerts = new Set(conds.map((c) => alertKeyFor(trigger, c.incidentId, c.subjectRef)));
      const prefix = ALERT_PREFIX[trigger];
      const openAlerts = await tx.select({ key: alerts.key }).from(alerts).where(and(isNull(alerts.resolvedAt), sql`${alerts.key} like ${prefix + "%"}`));
      for (const a of openAlerts) if (!liveAlerts.has(a.key)) await resolveAlert(tx, a.key);
    }); } catch (e) { failed.push(`${trigger}: ${(e as Error).message}`); } // the other escalations still run
  }
  // "No recipients configured" warnings for escalation e-mails whose escalation has been resolved.
  await db.execute(sql`update system_alerts a set resolved_at = ${now.toISOString()}::timestamptz
    where a.resolved_at is null and a.key like 'internal_no_recipients:esc:%'
      and exists (select 1 from escalations e where e.resolved_at is not null and split_part(a.key, ':', 3) = e.id::text)`);
  if (failed.length) throw new Error(failed.join("; "));
}

const ALERT_PREFIX: Record<Trigger, string> = {
  cause_overdue: "cause_overdue:", dispatch_unacknowledged: "dispatch_unack:", rfo_overdue: "rfo_overdue:", technical_update_overdue: "tech_overdue:",
  dispatch_not_created: "esc:dispatch_not_created:", eta_passed: "esc:eta_passed:", communication_overdue: "esc:communication_overdue:", delivery_failed: "esc:delivery_failed:",
};

export function alertKeyFor(trigger: Trigger, incidentId: string, subjectRef: string): string {
  return trigger === "cause_overdue" ? `cause_overdue:${incidentId}` : trigger === "dispatch_unacknowledged" ? `dispatch_unack:${subjectRef}` :
    trigger === "rfo_overdue" ? `rfo_overdue:${incidentId}` : trigger === "technical_update_overdue" ? `tech_overdue:${incidentId}` : `esc:${trigger}:${incidentId}:${subjectRef}`;
}

/** Platform health: monitoring silence, stuck queues, dead jobs, bouncing ISPs. */
export async function runHealthSweep(db: DB) {
  const now = clock.now();
  const s = await getSettings(db);
  const [nx] = await db.select().from(integrationHealth).where(eq(integrationHealth.key, "monitoring:netxms"));
  if (nx?.lastSuccessAt && minutesBetween(nx.lastSuccessAt, now) > s.monitoringSilenceAlertMinutes)
    await raiseAlert(db, "monitoring_silent:netxms", "critical", `No events or heartbeats from NetXMS for ${Math.round(minutesBetween(nx.lastSuccessAt, now))} min — outages may not be detected`);
  else await resolveAlert(db, "monitoring_silent:netxms");

  const stuck = await db.execute(sql`select count(*)::int as n from jobs where status = 'pending' and run_at < ${addMinutes(now, -5).toISOString()}`);
  const n = (stuck.rows[0] as { n: number }).n;
  if (n > 0) await raiseAlert(db, "queue_backlog", "critical", `${n} scheduled job(s) are more than 5 minutes late — check the worker`);
  else await resolveAlert(db, "queue_backlog");

  const dead = await db.execute(sql`select count(*)::int as n from jobs where status = 'dead' and completed_at > ${addMinutes(now, -1440).toISOString()}`);
  const d = (dead.rows[0] as { n: number }).n;
  if (d > 0) await raiseAlert(db, "dead_jobs", "warning", `${d} job(s) failed permanently in the last 24h (dead-letter) — see Admin › System health`);
  else await resolveAlert(db, "dead_jobs");

  const pendingDeliveries = await db.select({ n: sql<number>`count(*)::int` }).from(communicationDeliveries)
    .where(and(inArray(communicationDeliveries.status, ["pending", "sending"]), lt(communicationDeliveries.updatedAt, addMinutes(now, -15))));
  if ((pendingDeliveries[0]?.n ?? 0) > 0) await raiseAlert(db, "delivery_stuck", "critical", `${pendingDeliveries[0].n} delivery(ies) stuck for over 15 minutes`);
  else await resolveAlert(db, "delivery_stuck");
  // Wave collects resident notices; if it stops collecting, residents are not being told.
  const waiting = await db.execute(sql`select count(*)::int as n, min(updated_at) as oldest from communication_deliveries where channel = 'client_api' and status = 'pending' and updated_at < ${addMinutes(now, -5).toISOString()}`);
  const w = waiting.rows[0] as { n: number; oldest: string | null };
  if (residentTransport() === "pull" && w.n > 0) await raiseAlert(db, "wave_not_collecting", "critical", `Wave has not collected ${w.n} resident notice(s) for over 5 minutes — residents are not being informed. Check Wave's connection to the portal.`);
  else await resolveAlert(db, "wave_not_collecting");
  if (process.env.BACKUP_ALERTS === "true") await checkBackup(db);
  void alerts;
  await runRetention(db);
}

/** The backup service (deploy/backup.sh) records every attempt under "backup"; one good backup is due every 24 hours. */
export const BACKUP_MAX_HOURS = 26;
export async function checkBackup(db: DB, workerUptimeSec = process.uptime()) {
  const [b] = await db.select().from(integrationHealth).where(eq(integrationHealth.key, "backup"));
  const last = b?.lastSuccessAt ?? null;
  const since = last ? `The last good backup was ${fmtDateTime(last)}.` : "There is no good backup on record.";
  if (b && b.consecutiveErrors > 0)
    await raiseAlert(db, "backup", "critical", `The database backup failed (${b.lastError ?? "no reason recorded"}). ${since} It is tried again every hour.`);
  // Nothing recorded yet: give a fresh install or upgrade an hour to make its first backup.
  else if (last ? minutesBetween(last, clock.now()) > BACKUP_MAX_HOURS * 60 : workerUptimeSec > 3600)
    await raiseAlert(db, "backup", "critical", `The nightly database backup is not running. ${since} Check the backup service on the server.`);
  else await resolveAlert(db, "backup");
}

/**
 * POPIA-aware retention: keep operational history for reporting, drop what is no
 * longer needed. Incident, communication and audit records are retained (business
 * records); raw payloads, sessions and finished jobs are not.
 */
export async function runRetention(db: DB) {
  const now = clock.now();
  const days = (n: number) => addMinutes(now, -n * 1440).toISOString();
  const raw = Number(process.env.RETENTION_RAW_EVENT_DAYS ?? 180);
  await db.execute(sql`update monitoring_events set raw = '{}'::jsonb where received_at < ${days(raw)} and raw <> '{}'::jsonb`);
  await db.execute(sql`delete from sessions where expires_at < ${days(30)} or revoked_at < ${days(30)}`);
  await db.execute(sql`delete from jobs where status in ('done','cancelled') and completed_at < ${days(Number(process.env.RETENTION_JOB_DAYS ?? 30))}`);
  await db.execute(sql`update delivery_events set raw = null where at < ${days(raw)} and raw is not null`);
  await db.execute(sql`delete from internal_sends where sent_at < ${days(90)}`);
}
