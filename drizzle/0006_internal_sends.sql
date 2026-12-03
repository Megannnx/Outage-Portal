-- One row per internal/dispatch email recipient actually sent, so a retried job never re-sends
-- to the people who already received it.
CREATE TABLE IF NOT EXISTS "internal_sends" (
  "message_key" text NOT NULL,
  "address" text NOT NULL,
  "sent_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "internal_sends_pk" PRIMARY KEY ("message_key", "address")
);
