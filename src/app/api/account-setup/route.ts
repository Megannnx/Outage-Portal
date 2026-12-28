import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db/client";
import { errorResponse } from "@/server/api";
import { completeSetupLink, inspectSetupLink } from "@/server/auth/setup-links";
export const dynamic = "force-dynamic";
/**
 * Public (no sign-in): the one-time setup link page. POST only, so the token never
 * appears in a URL the server logs. Without a password it only checks the link.
 */
export async function POST(req: NextRequest) {
  try {
    const b = z.object({ token: z.string().min(20).max(200), password: z.string().max(200).optional() }).parse(await req.json());
    if (b.password === undefined) return NextResponse.json(await inspectSetupLink(getDb(), b.token));
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? null;
    return NextResponse.json(await completeSetupLink(getDb(), b.token, b.password, ip));
  } catch (e) { return errorResponse(e); }
}
