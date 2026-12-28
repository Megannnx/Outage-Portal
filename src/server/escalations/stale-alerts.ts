/**
 * Closes system alerts whose cause is gone. Escalation alerts close in the escalation sweep, and
 * alerts such as "worker behind" where they are raised; these are the ones that are raised once,
 * by an event, and would otherwise stay open until someone dismissed them.
 */
import { and, inArray, isNull, like, sql, type SQL } from "drizzle-orm";
import type { DB } from "../db/client";
import { alerts, communicationTemplates, templateVersions } from "../db/schema";
import { fallbackChain } from "../domain/catalog";
import { clock } from "../lib/clock";
import { resolveAlert } from "../lib/alerts";

/** A failed delivery may still need a phone call, so it outlives its incident by this long. */
export const KEEP_FAILED_DAYS = 7;

export async function closeStaleAlerts(db: DB) {
  const now = clock.now();
  const close = (prefix: string, gone: SQL) => db.execute(sql`
    update system_alerts a set resolved_at = ${now.toISOString()}::timestamptz
    where a.resolved_at is null and starts_with(a.key, ${prefix}) and (${gone})`);
  const over = sql`exists (select 1 from incidents i where i.id = a.incident_id and i.phase in ('resolved', 'interruption'))`;
  const longOver = sql`exists (select 1 from incidents i where i.id = a.incident_id and i.phase in ('resolved', 'interruption')
    and coalesce(i.resolved_at, i.restored_at) < ${new Date(now.getTime() - KEEP_FAILED_DAYS * 86400_000).toISOString()}::timestamptz)`;
  const id = sql`split_part(a.key, ':', 2)`;

  await closeMissingTemplates(db);
  await close("unmatched:", sql`exists (
    select 1 from monitoring_events e
      join site_monitoring_identifiers m on m.source in (e.source, 'any')
      join sites s on s.id = m.site_id and s.active
    where e.processing = 'unmatched' and a.key = 'unmatched:' || e.source || ':' || coalesce(nullif(e.object_ref, ''), e.object_name)
      and ((m.match_type = 'object_id' and m.value = e.object_ref)
        or (m.match_type = 'name_exact' and lower(m.value) = lower(e.object_name))
        or (m.match_type = 'name_prefix' and e.object_name <> '' and starts_with(lower(e.object_name), lower(m.value)))))`);
  await close("recipient_invalid:", sql`not exists (select 1 from recipients r where r.id::text = ${id} and r.status = 'invalid')`);
  await close("no_recipients:", sql`not exists (select 1 from sites s where s.id::text = ${id} and s.active)
    or (a.key like '%:isp' and exists (select 1 from site_isps l join isps p on p.id = l.isp_id and p.active
          join recipients r on r.isp_id = l.isp_id and r.audience = 'isp' and r.status = 'active' where l.site_id::text = ${id}))
    or (a.key like '%:resident' and exists (select 1 from recipients r where r.site_id::text = ${id} and r.audience = 'resident' and r.status = 'active'))`);
  await close("dead_job:", sql`not exists (select 1 from jobs j where j.id::text = ${id} and j.status = 'dead')`);
  await close("delivery_retry:", sql`not exists (select 1 from communications c where c.id::text = ${id} and c.status in ('queued', 'sending'))`);
  await close("delivery_failed:", sql`${longOver} or not exists (select 1 from communications c where c.id::text = ${id} and c.status in ('failed', 'partially_failed'))`);
  await close("internal_failed:", longOver);
  await close("internal_no_recipients:", longOver);
  for (const p of ["private_term:", "retrospective:", "final_failed:"]) await close(p, over);
}

/** "No published template" closes once wording that would have been used is published. */
async function closeMissingTemplates(db: DB) {
  const open = await db.select().from(alerts).where(and(isNull(alerts.resolvedAt), like(alerts.key, "template_missing:%")));
  for (const a of open) {
    const [, kind, audience] = a.key.split(":");
    const published = await db.select({ at: templateVersions.publishedAt }).from(templateVersions)
      .innerJoin(communicationTemplates, sql`${communicationTemplates.id} = ${templateVersions.templateId}`)
      .where(and(inArray(communicationTemplates.kind, fallbackChain(kind)), sql`${communicationTemplates.audience}::text in (${audience}, 'all')`, sql`${templateVersions.status} = 'published'`));
    // Published since the alert: wording that was already there then could not be filled in, which publishing did not cure.
    if (published.some((p) => p.at && p.at > a.raisedAt)) await resolveAlert(db, a.key);
  }
}
