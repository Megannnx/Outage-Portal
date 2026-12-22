import { z } from "zod";
import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { removeUser } from "@/server/admin/remove-user";
export const dynamic = "force-dynamic";
/** Administrators: permanently remove a user's profile. Records linked to them are kept. */
export const POST = route({ perm: "admin.users", body: z.object({ userId: z.string().uuid(), confirmEmail: z.string().min(3).max(254) }) },
  async ({ body, actor }) => removeUser(getDb(), actor, body.userId, body.confirmEmail));
