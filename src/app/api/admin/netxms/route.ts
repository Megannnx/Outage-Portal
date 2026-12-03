import { z } from "zod";
import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { audit } from "@/server/audit/audit";
import { enqueue } from "@/server/scheduler/jobs";
import { clock } from "@/server/lib/clock";
import { AppError } from "@/server/lib/errors";
import { netxmsConfig } from "@/server/integrations/netxms/client";
import { netxmsOverview } from "@/server/integrations/netxms/admin";
import { requestPortReport } from "@/server/integrations/netxms/port-report";
import { applyCodeProposals, linkSiteToDevice, matchSiteToContainer } from "@/server/integrations/netxms/scan";

export const dynamic = "force-dynamic";

export const GET = route({ perm: "admin.config" }, async () => netxmsOverview(getDb()));

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("scan") }),
  z.object({ action: z.literal("report") }),
  z.object({ action: z.literal("link"), siteId: z.string().uuid(), objectId: z.number().int().positive(), share: z.boolean().optional() }),
  /** Apply container-match proposals (all when siteIds is omitted). */
  z.object({ action: z.literal("apply"), siteIds: z.array(z.string().uuid()).optional() }),
  /** Match a site to a NetXMS container chosen by an administrator (names differ). */
  z.object({ action: z.literal("match"), siteId: z.string().uuid(), containerId: z.number().int().positive(), share: z.boolean().optional() }),
]);

export const POST = route({ perm: "admin.config", body: Body }, async ({ body, actor }) => {
  const db = getDb();
  if (body.action === "link") return linkSiteToDevice(db, actor, body.siteId, body.objectId, body.share ?? false);
  if (body.action === "apply") return applyCodeProposals(db, actor, body.siteIds);
  if (body.action === "match") return matchSiteToContainer(db, actor, body.siteId, body.containerId, body.share ?? false);
  if (!netxmsConfig()) throw new AppError("not_configured", "NetXMS API is not configured — set NETXMS_API_URL, NETXMS_API_USER and NETXMS_API_PASSWORD in .env and restart", 503);
  if (body.action === "scan") {
    await enqueue(db, { kind: "netxms_scan", runAt: clock.now(), dedupeKey: "netxms-scan", maxAttempts: 3 });
    await audit(db, actor, "netxms.scan_requested", "netxms", "scan");
    return { queued: true };
  }
  const r = await requestPortReport(db);
  await audit(db, actor, "netxms.port_report_requested", "netxms_port_report", r.reportDate);
  return { queued: true, reportDate: r.reportDate };
});
