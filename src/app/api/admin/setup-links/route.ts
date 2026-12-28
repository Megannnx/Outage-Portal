import { z } from "zod";
import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { createSetupLink } from "@/server/auth/setup-links";
export const dynamic = "force-dynamic";
/** Administrators: create a one-time setup link for a user (shown once, never emailed by the portal). */
export const POST = route({ perm: "admin.config", body: z.object({ userId: z.string().uuid() }) }, async ({ body, actor }) => createSetupLink(getDb(), actor, body.userId));
