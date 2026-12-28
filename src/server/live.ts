import { sql } from "drizzle-orm";
import type { Tx } from "./db/client";

/** A cheap fingerprint of operational state: when it differs from the last one, open pages refetch. */
export async function changeMark(db: Tx): Promise<string> {
  const r = await db.execute(sql`select
    (select coalesce(max(updated_at)::text,'') from incidents) || '|' ||
    (select coalesce(max(id),0)::text from timeline_entries) || '|' ||
    (select count(*)::text from system_alerts where resolved_at is null) || '|' ||
    (select coalesce(max(updated_at)::text,'') from communication_deliveries) as mark`);
  return (r.rows[0] as { mark: string }).mark;
}
