import { z } from "zod";
import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { closeOutageManually } from "@/server/incidents/close";
export const POST = route({ perm: "incident.close", body: z.object({ restoredAt: z.string().datetime({ offset: true }), reason: z.string().max(1000), sendNotice: z.boolean(), expectedVersion: z.number().int() }) },
  async ({ params, body, actor }) => closeOutageManually(getDb(), actor, { incidentId: params.id, ...body }));
