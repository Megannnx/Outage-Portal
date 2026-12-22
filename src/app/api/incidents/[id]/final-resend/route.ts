import { z } from "zod";
import { route } from "@/server/api";
import { getDb } from "@/server/db/client";
import { resendFinal } from "@/server/incidents/actions";
export const POST = route({ perm: "incident.rfo", body: z.object({ expectedVersion: z.number().int() }) },
  async ({ params, body, actor }) => resendFinal(getDb(), actor, { incidentId: params.id, ...body }));
