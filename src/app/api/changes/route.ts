import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { changeMark } from "@/server/live";
export const dynamic = "force-dynamic";
/** Asked by every open tab every few seconds (src/lib/client.ts). */
export const GET = route({ perm: "incident.view" }, async () => ({ mark: await changeMark(getDb()) }));
