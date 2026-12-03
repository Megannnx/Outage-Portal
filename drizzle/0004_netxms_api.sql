-- NetXMS Web API integration: object ID cache, daily port report and port problem history.
CREATE TABLE IF NOT EXISTS "netxms_objects" (
  "id" integer PRIMARY KEY,
  "class" text DEFAULT '' NOT NULL,
  "name" text DEFAULT '' NOT NULL,
  "alias" text DEFAULT '' NOT NULL,
  "primary_ip" text DEFAULT '' NOT NULL,
  -- NULL = parents not looked up yet (GET /v1/objects/{id} is only called when needed).
  "parent_ids" integer[],
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "details_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "netxms_objects_class_idx" ON "netxms_objects" ("class");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "netxms_objects_ip_idx" ON "netxms_objects" ("primary_ip");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "netxms_scans" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "status" text DEFAULT 'running' NOT NULL,
  "summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "review" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "error" text
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "netxms_port_states" (
  "interface_id" integer PRIMARY KEY,
  "node_id" integer,
  "problem" text NOT NULL,
  "first_seen_at" timestamp with time zone NOT NULL,
  "last_seen_at" timestamp with time zone NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "netxms_port_reports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "report_date" date NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "trigger" text DEFAULT 'schedule' NOT NULL,
  "started_at" timestamp with time zone,
  "container_id" integer,
  "generated_at" timestamp with time zone,
  "summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "rows" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "netxms_port_reports_date_uq" ON "netxms_port_reports" ("report_date");--> statement-breakpoint
-- A site is down only when its main router is down: interface events never count (saved settings too).
UPDATE "settings" SET "value" = "value" - 'SYS_IF_DOWN' WHERE "key" = 'downEvents' AND jsonb_typeof("value") = 'array';--> statement-breakpoint
UPDATE "settings" SET "value" = "value" - 'SYS_IF_UP' WHERE "key" = 'upEvents' AND jsonb_typeof("value") = 'array';
