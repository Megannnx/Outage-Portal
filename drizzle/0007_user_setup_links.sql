-- One-time account setup links (Dec 2026). Administrators create accounts without a
-- password and send each person a link; the person chooses their own password.
-- Only a SHA-256 of the link token is stored.
CREATE TABLE IF NOT EXISTS "user_setup_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL UNIQUE,
  "expires_at" timestamp with time zone NOT NULL,
  "used_at" timestamp with time zone,
  "created_by" uuid REFERENCES "users"("id"),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "user_setup_tokens_user_idx" ON "user_setup_tokens" ("user_id");
