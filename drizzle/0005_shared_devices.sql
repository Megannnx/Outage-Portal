-- One monitored device (e.g. a NetXMS main router) may serve several portal sites
-- (Anemoon SR → Annemoon Estate + Annemoon Village). Unique per site instead of globally.
DROP INDEX IF EXISTS "smi_uq";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "smi_uq" ON "site_monitoring_identifiers" USING btree ("site_id","source","match_type","value");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "smi_value_idx" ON "site_monitoring_identifiers" USING btree ("source","match_type","value");
