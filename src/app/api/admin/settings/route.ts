import { z } from "zod";
import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { getSettings } from "@/server/domain/settings";
import { changePolicy } from "@/server/admin/policy";
export const dynamic = "force-dynamic";
export const GET = route({ perm: "admin.config" }, async () => ({ settings: await getSettings(getDb()) }));
/** `expected`: the value of each changed field when the page was opened. */
export const PATCH = route({ perm: "admin.config", body: z.object({ changes: z.record(z.string(), z.unknown()), expected: z.record(z.string(), z.unknown()) }) },
  async ({ body, actor }) => ({ settings: await changePolicy(getDb(), actor, body.changes, body.expected) }));
