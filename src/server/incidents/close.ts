/**
 * Exceptional workflow: an administrator closes an outage that monitoring can no longer end
 * by itself (for example the site was switched off, or its router was replaced). Refused
 * while NetXMS still reports the site's main router as down.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import type { DB } from "../db/client";
import { communications, incidents, sites } from "../db/schema";
import { audit, type Actor } from "../audit/audit";
import { cancelUnsentCommunications, createCommunications, finaliseResolution, stopSchedule } from "../comms/engine";
import { clock } from "../lib/clock";
import { badRequest, conflict, notFound } from "../lib/errors";
import { fmtDateTime, fmtDuration } from "../lib/time";
import { cancelJobs } from "../scheduler/jobs";
import { lockSite, setPhase, siteIsDown } from "./lifecycle";
import { addTimeline } from "./timeline";

export interface CloseOutageInput { incidentId: string; restoredAt: string; reason: string; sendNotice: boolean; expectedVersion?: number }

export async function closeOutageManually(db: DB, actor: Actor, input: CloseOutageInput) {
  const reason = input.reason.trim();
  if (reason.length < 10) throw badRequest("Give the reason (at least 10 characters)");
  return db.transaction(async (tx) => {
    const [pre] = await tx.select({ siteId: incidents.siteId }).from(incidents).where(eq(incidents.id, input.incidentId));
    if (!pre) throw notFound("Incident not found");
    await lockSite(tx, pre.siteId);
    const [inc] = await tx.select().from(incidents).where(eq(incidents.id, input.incidentId)).for("update");
    if (input.expectedVersion != null && input.expectedVersion !== inc.version)
      throw conflict("This incident was updated by someone else a moment ago. Review the latest information and try again.", { currentVersion: inc.version });
    if (!["validating", "active", "restoring"].includes(inc.phase)) throw badRequest("Only an open outage can be closed this way.");
    const [site] = await tx.select().from(sites).where(eq(sites.id, inc.siteId));
    if (site.active && (await siteIsDown(tx, site.id)))
      throw badRequest("NetXMS still reports this site's main router as down. The outage ends by itself when the router comes back.");

    const now = clock.now();
    const restoredAt = new Date(input.restoredAt);
    if (Number.isNaN(restoredAt.getTime()) || restoredAt <= inc.outageStartedAt || restoredAt > now)
      throw badRequest(`The restored time must be after the outage started (${fmtDateTime(inc.outageStartedAt)}) and not in the future.`);
    const downtimeSeconds = Math.round((restoredAt.getTime() - inc.outageStartedAt.getTime()) / 1000);

    const told = (await tx.select({ id: communications.id }).from(communications)
      .where(and(eq(communications.incidentId, inc.id), isNotNull(communications.sentAt))).limit(1)).length > 0;
    const notify = told && input.sendNotice; // customers who never heard of the outage get no "restored"

    const closed = await setPhase(tx, inc, "awaiting_rfo", {
      restoredAt, restorationConfirmedAt: now, downtimeSeconds, ...(inc.phase === "validating" ? { retrospective: true } : {}),
      rfoStatus: site.rfoRequired ? "awaiting" : "waived", rfoWaiverReason: site.rfoRequired ? null : "Site policy: RFO not required",
    }, "Closed manually by an administrator", actor.id);
    await cancelJobs(tx, inc.id, ["validate_outage", "verify_restoration"]);
    await stopSchedule(tx, inc.id, "Outage closed manually");
    await cancelUnsentCommunications(tx, inc.id, ["initial", "cause", "technical", "periodic"], "Outage closed before this update was sent");
    await audit(tx, actor, "incident.closed_manually", "incident", inc.id, { phase: inc.phase }, { restoredAt: restoredAt.toISOString(), reason, notify });
    await addTimeline(tx, inc.id, "system", `Outage closed manually: restored ${fmtDateTime(restoredAt)} after ${fmtDuration(downtimeSeconds)}. Reason: ${reason}`, actor);

    if (notify) await createCommunications(tx, {
      incidentId: inc.id, requestedKind: site.rfoRequired ? "restored_awaiting_rfo" : "final_no_rfo",
      purpose: site.rfoRequired ? "restoration" : "final", idempotencyBase: `${site.rfoRequired ? "restored" : "final"}:${inc.id}`, triggeredBy: actor.id,
    });
    if (!site.rfoRequired) {
      if (notify) await finaliseResolution(tx, inc.id);
      else await setPhase(tx, closed, "resolved", { resolvedAt: now }, "Closed manually, no RFO required", actor.id);
    }
    return { ok: true };
  });
}
