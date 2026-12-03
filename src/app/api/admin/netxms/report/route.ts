import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { notFound, badRequest } from "@/server/lib/errors";
import { reportByDate } from "@/server/integrations/netxms/admin";
import { portReportCsv, type PortRow } from "@/server/integrations/netxms/port-report";

export const dynamic = "force-dynamic";

/** GET /api/admin/netxms/report?date=2026-11-18[&format=csv] */
export const GET = route({ perm: "admin.config" }, async ({ req }) => {
  const date = req.nextUrl.searchParams.get("date") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest("date must be YYYY-MM-DD");
  const r = await reportByDate(getDb(), date);
  if (!r) throw notFound("No port report for that date");
  if (req.nextUrl.searchParams.get("format") === "csv") {
    return new Response("﻿" + portReportCsv(r.rows as PortRow[]), {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="managed-networks-ports-${date}.csv"` },
    });
  }
  return r;
});
