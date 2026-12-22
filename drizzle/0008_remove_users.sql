-- Permanently removed users (Dec 2026). Incidents, RFOs, dispatches and approvals point at the
-- user row, so it stays as an empty shell holding only the name; everything else is wiped.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "removed_at" timestamp with time zone;
