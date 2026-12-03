/** Data for the Admin › NetXMS page. Never returns the NetXMS password. */
import { desc, eq, like } from "drizzle-orm";
import type { DB } from "../../db/client";
import { integrationHealth, netxmsPortReports, netxmsScans } from "../../db/schema";
import { getSettings } from "../../domain/settings";
import { netxmsConfig } from "./client";

export async function netxmsOverview(db: DB) {
  const cfg = netxmsConfig();
  const s = await getSettings(db);
  const health = await db.select().from(integrationHealth).where(like(integrationHealth.key, "netxms:%"));
  const [scan] = await db.select().from(netxmsScans).orderBy(desc(netxmsScans.startedAt)).limit(1);
  const reports = await db.select({
    id: netxmsPortReports.id, reportDate: netxmsPortReports.reportDate, status: netxmsPortReports.status, trigger: netxmsPortReports.trigger,
    generatedAt: netxmsPortReports.generatedAt, summary: netxmsPortReports.summary, error: netxmsPortReports.error,
  }).from(netxmsPortReports).orderBy(desc(netxmsPortReports.reportDate)).limit(31);
  const latestDone = reports.find((r) => r.status === "done");
  const [latest] = latestDone ? await db.select().from(netxmsPortReports).where(eq(netxmsPortReports.id, latestDone.id)) : [];
  return {
    configured: !!cfg, url: cfg?.url ?? null, user: cfg?.user ?? null,
    settings: {
      pollSeconds: s.netxmsPollSeconds, reportTime: s.netxmsReportTime, downEventCodes: s.netxmsDownEventCodes,
      managedNetworksName: s.netxmsManagedNetworksName, managedNetworksId: s.netxmsManagedNetworksId, recipients: s.netxmsReportRecipients,
    },
    health, scan: scan ?? null, reports, latest: latest ?? null,
  };
}

export async function reportByDate(db: DB, date: string) {
  const [r] = await db.select().from(netxmsPortReports).where(eq(netxmsPortReports.reportDate, date));
  return r ?? null;
}
