/**
 * Backhaul providers and circuit numbers are private: they must never appear in
 * anything sent to residents or ISPs. Customer wording comes from approved templates,
 * the cause/fault vocabularies and the verified RFO, so those are checked here
 * before they can be saved, approved or sent.
 */
import { backhaulProviders, sites } from "../db/schema";
import { badRequest } from "../lib/errors";
import type { Tx } from "../db/client";

/** Contract intermediaries that are also kept private. */
const ALWAYS_PRIVATE = ["Connexifi", "Connexify", "Gaia"];

/** A site's circuit reference, whole and in parts ("FTX12345 / LIT-778" also blocks "FTX12345"). Plain words are left alone. */
export function circuitTerms(ref: string): string[] {
  return [ref, ...ref.split(/[\s,;|/]+/)].map((t) => t.trim()).filter((t) => /\d/.test(t) && t.length >= (/^\d+$/.test(t) ? 6 : 5));
}

export async function privateTerms(db: Tx): Promise<string[]> {
  const provs = await db.select({ name: backhaulProviders.name, publicName: backhaulProviders.publicName, aliases: backhaulProviders.aliases }).from(backhaulProviders);
  const terms = new Set<string>(ALWAYS_PRIVATE);
  for (const p of provs) for (const t of [p.name, p.publicName, ...(p.aliases ?? [])]) if (t && t.trim().length >= 3) terms.add(t.trim());
  for (const s of await db.select({ ref: sites.circuitRef }).from(sites)) for (const t of circuitTerms(s.ref ?? "")) terms.add(t);
  return [...terms];
}

/** Site names may legitimately contain a provider word (e.g. "Arun" in "Arun Place"). */
export async function siteNamePhrases(db: Tx): Promise<string[]> {
  return (await db.select({ name: sites.name }).from(sites)).map((s) => s.name.trim()).filter(Boolean);
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (t: string, flags = "iu") => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(t)}($|[^\\p{L}\\p{N}])`, flags);

/**
 * First private term found in `text`, or null. `allowed` are whole phrases (site names)
 * that are blanked out before matching, so "Arun Place" passes but "Arun" on its own,
 * or "Arun Wireless", is still caught. A provider word is never switched off globally.
 */
export function findPrivateTerm(text: string, terms: string[], allowed: string[] = []): string | null {
  let t = text;
  // Longest first, so "Silver Lakes Estate" is removed before "Silver Lakes".
  for (const a of [...allowed].sort((x, y) => y.length - x.length)) if (a.length >= 3) t = t.replace(wordRe(a, "giu"), "$1 $2");
  for (const term of terms) if (wordRe(term).test(t)) return term;
  return null;
}

export async function assertNoPrivateTerms(db: Tx, text: string, what: string) {
  const hit = findPrivateTerm(text, await privateTerms(db), await siteNamePhrases(db));
  if (hit) throw badRequest(`${what} mentions "${hit}". Backhaul providers and circuit numbers are kept private and must not appear in client communications — please reword.`);
}
