/**
 * NetXMS scan: copy every node and container (ID, name, IP) into `netxms_objects`, find the
 * Managed Networks container and its sites, and work out each portal site's MAIN ROUTER.
 *
 * ATEC naming in NetXMS: every site is a container named with the site's full name, and the
 * site's main router inside it is called "<ABBR> SR" (e.g. "DLM SR" in container "Delmore").
 * A site counts as down only when that SR stops responding.
 *
 * 1. Container match (preferred): the container whose name equals the portal site's name
 *    and holds exactly one SR. The result is a PROPOSAL — link the SR as main router and
 *    change the portal site code to the NetXMS abbreviation — applied by an administrator
 *    (Admin › NetXMS › Apply). When the code already matches, the SR is linked straight away.
 * 2. Fallback for sites without a matching container: link automatically only when exactly
 *    one SR (or, failing that, one router-like device) is named after the site code, or the
 *    headend IP equals one device's IP. Anything else is listed for review.
 * Existing links are only replaced through an applied proposal.
 *
 * NetXMS calls: two plain filter queries, plus one throttled GET per container and per SR
 * device whose parents are not cached yet (cache kept 7 days).
 */
import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { DB } from "../../db/client";
import { netxmsObjects, netxmsScans, siteMonitoringIdentifiers, sites } from "../../db/schema";
import { audit, SYSTEM, type Actor } from "../../audit/audit";
import { assertNoOpenOutage } from "../../incidents/open-outage";
import { getSettings, updateSettings } from "../../domain/settings";
import { clock } from "../../lib/clock";
import { healthError, healthOk } from "../../lib/alerts";
import { AppError } from "../../lib/errors";
import type { NetxmsClient } from "./client";
import { getObject, upsertSummaries } from "./objects";

const SR = /\bSR\b/i;
const ROUTER = /(\bSR\b|\bL3|GR\d|\bRTR|ROUTER|\bCORE\b|\bGW\b)/i;

type Dev = { id: number; name: string; ip: string };
export interface ReviewItem { siteId: string; code: string; site: string; reason: string; candidates: Dev[] }
export interface CodeProposal {
  siteId: string; site: string; code: string; newCode: string;
  containerId: number; container: string; srId: number; srName: string;
  /** link = SR to link, code unchanged · change = new code + SR · conflict = new code used by another site */
  action: "link" | "change" | "conflict"; replaces: string; note: string;
}
export interface ScanSummary {
  nodes: number; containers: number;
  managedNetworks: { id: number; name: string; sites: { id: number; name: string }[] } | null;
  alreadyLinked: number; linked: { code: string; site: string; objectId: number; device: string; how: string }[];
  needsReview: number;
  proposals?: CodeProposal[];
  containersWithoutSite?: { id: number; name: string; sr: string }[];
  srContainers?: { id: number; name: string; sr: string }[];
}

const norm = (s: string) => s.trim().toUpperCase();
/** "The Galleries" ≈ "Galleries", "3XCom MDU's (Fairway View)" ≈ "3xcom mdus fairway view". */
export function siteKey(name: string): string {
  return name.toLowerCase().replace(/&/g, " and ").replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim().replace(/^the /, "").replace(/\s+/g, " ");
}
/** "DLM SR" → "DLM", "SJV-SR" → "SJV", "SR YLW" → "YLW". */
export function srAbbreviation(name: string): string {
  const n = name.trim();
  const before = /^(.*?)[\s\-_]*\bSR\b/i.exec(n)?.[1]?.replace(/[\s\-_]+$/, "");
  if (before) return before.toUpperCase();
  const after = /\bSR\b[\s\-_]*([A-Za-z0-9]+)/i.exec(n)?.[1];
  return (after || n.split(/\s+/)[0]).toUpperCase();
}

export async function runNetxmsScan(db: DB, client: NetxmsClient, actor: Actor = SYSTEM): Promise<{ id: string; summary: ScanSummary; review: ReviewItem[] }> {
  // One scan at a time (a long first scan can outlive the job lease and be picked up again).
  const [busy] = await db.select().from(netxmsScans)
    .where(and(eq(netxmsScans.status, "running"), gt(netxmsScans.startedAt, new Date(clock.now().getTime() - 30 * 60_000)))).limit(1);
  if (busy) return { id: busy.id, summary: busy.summary as ScanSummary, review: busy.review as ReviewItem[] };
  const [scan] = await db.insert(netxmsScans).values({ startedAt: clock.now() }).returning();
  try {
    const settings = await getSettings(db);
    const nodes = await client.query("type == NODE", ["primaryIP"]);
    const containers = await client.query("type == CONTAINER");
    await upsertSummaries(db, nodes);
    await upsertSummaries(db, containers);
    const containerIds = new Set(containers.map((c) => c.object.id));
    const containerName = new Map(containers.map((c) => [c.object.id, c.object.name]));

    // ── Containers: parents (cached) so the Managed Networks sites are known by ID ──
    const parents = new Map<number, number[]>();
    for (const c of containers) parents.set(c.object.id, (await getObject(db, client, c.object.id)).parentIds ?? []);
    const wanted = norm(settings.netxmsManagedNetworksName);
    const mn = containers.find((c) => norm(c.object.name) === wanted) ?? containers.find((c) => /managed\s+networks/i.test(c.object.name));
    let managedNetworks: ScanSummary["managedNetworks"] = null;
    if (mn) {
      managedNetworks = {
        id: mn.object.id, name: mn.object.name,
        sites: containers.filter((c) => parents.get(c.object.id)?.includes(mn.object.id)).map((c) => ({ id: c.object.id, name: c.object.name })).sort((a, b) => a.name.localeCompare(b.name)),
      };
      if (settings.netxmsManagedNetworksId !== mn.object.id) await updateSettings(db, { netxmsManagedNetworksId: mn.object.id }, actor.id);
    }

    // ── SR devices → the container (site) they sit in ──
    const srBySite = new Map<number, Dev[]>();
    for (const n of nodes.filter((x) => SR.test(x.object.name))) {
      const o = await getObject(db, client, n.object.id);
      for (const p of o.parentIds ?? []) if (containerIds.has(p)) srBySite.set(p, [...(srBySite.get(p) ?? []), { id: n.object.id, name: n.object.name, ip: o.primaryIp }]);
    }

    const cached = await db.select({ id: netxmsObjects.id, ip: netxmsObjects.primaryIp }).from(netxmsObjects).where(inArray(netxmsObjects.id, nodes.map((n) => n.object.id).concat(-1)));
    const ipOf = new Map(cached.map((r) => [r.id, r.ip]));
    const nodeList: Dev[] = nodes.map((n) => ({ id: n.object.id, name: n.object.name, ip: ipOf.get(n.object.id) ?? "" }));
    const nodeIds = new Set(nodeList.map((n) => n.id));
    const byIp = new Map<string, Dev[]>();
    for (const n of nodeList) if (n.ip) byIp.set(n.ip, [...(byIp.get(n.ip) ?? []), n]);

    const allSites = (await db.select().from(sites).where(eq(sites.active, true))).filter((s) => !s.code.startsWith("DEMO-")).sort((a, b) => a.code.localeCompare(b.code));
    const idents = await db.select().from(siteMonitoringIdentifiers);
    const taken = new Map(idents.filter((i) => i.matchType === "object_id" && ["netxms", "any"].includes(i.source)).map((i) => [i.value, i.siteId]));
    const codeOwner = new Map(allSites.map((s) => [norm(s.code), s.id]));
    const review: ReviewItem[] = [];
    const linked: ScanSummary["linked"] = [];
    const proposals: CodeProposal[] = [];
    const usedContainers = new Set<number>();
    let alreadyLinked = 0;

    const containersByKey = new Map<string, number[]>();
    for (const c of containers) containersByKey.set(siteKey(c.object.name), [...(containersByKey.get(siteKey(c.object.name)) ?? []), c.object.id]);
    // Container → the portal site with the same name; its SR must never be claimed by another site's code.
    const containerOwner = new Map<number, string>();
    for (const s of allSites) for (const cid of containersByKey.get(siteKey(s.name)) ?? []) containerOwner.set(cid, s.id);
    const srHome = new Map<number, number[]>();
    for (const [cid, devs] of srBySite) for (const d of devs) srHome.set(d.id, [...(srHome.get(d.id) ?? []), cid]);
    const belongsElsewhere = (devId: number, siteId: string) => (srHome.get(devId) ?? []).some((cid) => containerOwner.has(cid) && containerOwner.get(cid) !== siteId);

    const link = async (siteId: string, dev: Dev, how: string, code: string, siteName: string) => {
      await db.insert(siteMonitoringIdentifiers).values({ siteId, source: "netxms", matchType: "object_id", value: String(dev.id), critical: true, label: `${dev.name} (main router)` }).onConflictDoNothing();
      taken.set(String(dev.id), siteId);
      await audit(db, actor, "site.netxms_linked", "site", siteId, null, { objectId: dev.id, device: dev.name, how });
      linked.push({ code, site: siteName, objectId: dev.id, device: dev.name, how });
    };

    for (const site of allSites) {
      const mine = idents.filter((i) => i.siteId === site.id);
      const objectLinks = mine.filter((i) => i.matchType === "object_id" && ["netxms", "any"].includes(i.source) && i.critical);

      // 1. Container with the site's full name, holding exactly one SR.
      const cands = (containersByKey.get(siteKey(site.name)) ?? []).filter((id) => srBySite.has(id));
      if (cands.length === 1 && srBySite.get(cands[0])!.length === 1) {
        const cid = cands[0]; const sr = srBySite.get(cands[0])![0];
        usedContainers.add(cid);
        const newCode = srAbbreviation(sr.name);
        const srLinked = objectLinks.some((i) => i.value === String(sr.id));
        const others = objectLinks.filter((i) => i.value !== String(sr.id));
        const owner = codeOwner.get(newCode);
        const codeConflict = norm(site.code) !== newCode && owner && owner !== site.id;
        const srElsewhere = taken.has(String(sr.id)) && taken.get(String(sr.id)) !== site.id;
        if (norm(site.code) === newCode && !others.length && !srElsewhere) {
          if (srLinked) alreadyLinked++;
          else await link(site.id, sr, `SR in NetXMS container "${containerName.get(cid)}"`, site.code, site.name);
          continue;
        }
        if (srLinked && norm(site.code) === newCode) { alreadyLinked++; continue; }
        proposals.push({
          siteId: site.id, site: site.name, code: site.code, newCode, containerId: cid, container: containerName.get(cid) ?? "", srId: sr.id, srName: sr.name,
          action: codeConflict || srElsewhere ? "conflict" : norm(site.code) === newCode ? "link" : "change",
          replaces: others.map((o) => o.label || o.value).join(", "),
          note: srElsewhere ? `${sr.name} is already linked to another site` : codeConflict ? `Code ${newCode} is already used by another portal site` : "",
        });
        continue;
      }

      if (objectLinks.length) {
        alreadyLinked++;
        const gone = objectLinks.filter((i) => !nodeIds.has(Number(i.value)));
        if (gone.length) review.push({ siteId: site.id, code: site.code, site: site.name, reason: `Linked NetXMS device ${gone.map((g) => g.value).join(", ")} no longer exists in NetXMS (or the API user cannot see it)`, candidates: [] });
        continue;
      }

      // 2. Fallbacks: headend IP, then devices named after the site code.
      const ips = mine.filter((i) => i.matchType === "ip").map((i) => i.value.trim());
      const byIpHits = ips.flatMap((ip) => byIp.get(ip) ?? []);
      const code = norm(site.code);
      const named = nodeList.filter((n) => { const u = norm(n.name); return u === code || u.startsWith(`${code} `) || u.startsWith(`${code}-`) || u.startsWith(`${code}_`); });
      const srs = named.filter((n) => SR.test(n.name) && !belongsElsewhere(n.id, site.id));
      const routers = named.filter((n) => ROUTER.test(n.name) && !belongsElsewhere(n.id, site.id));
      let pick: { node: Dev; how: string } | null = null;
      // A container with the site's name but several SRs needs a person; never guess past it.
      if (cands.length) pick = null;
      else if (srs.length === 1) pick = { node: srs[0], how: `SR named after site code ${site.code}` };
      else if (!srs.length && byIpHits.length === 1) pick = { node: byIpHits[0], how: `headend IP ${byIpHits[0].ip}` };
      else if (!srs.length && !byIpHits.length && routers.length === 1) pick = { node: routers[0], how: `router named after site code ${site.code}` };
      if (pick && taken.has(String(pick.node.id)) && taken.get(String(pick.node.id)) !== site.id) {
        review.push({ siteId: site.id, code: site.code, site: site.name, reason: `${pick.node.name} (${pick.node.id}) matched by ${pick.how} but is already linked to another site`, candidates: [pick.node] });
        continue;
      }
      if (pick) { await link(site.id, pick.node, pick.how, site.code, site.name); continue; }
      const candidates = [...srs, ...byIpHits, ...routers, ...named].filter((n, i, a) => a.findIndex((x) => x.id === n.id) === i).slice(0, 10);
      const reason = cands.length > 1 ? `${cands.length} NetXMS containers are named "${site.name}"`
        : cands.length === 1 ? `Container "${containerName.get(cands[0])}" holds ${srBySite.get(cands[0])!.length} SR devices — choose the main router`
        : srs.length > 1 ? `${srs.length} SR devices are named after ${site.code} — choose the main router`
        : byIpHits.length > 1 ? `${byIpHits.length} NetXMS devices share the headend IP ${ips.join(", ")}`
        : named.length ? `No NetXMS container named "${site.name}"; devices named after ${site.code} found, but no SR`
        : `No NetXMS container named "${site.name}" with an SR, and no device named after ${site.code}`;
      review.push({ siteId: site.id, code: site.code, site: site.name, reason, candidates: cands.length === 1 ? srBySite.get(cands[0])! : candidates });
    }

    const containersWithoutSite = [...srBySite.entries()]
      .filter(([cid, srs]) => !usedContainers.has(cid) && !allSites.some((s) => siteKey(s.name) === siteKey(containerName.get(cid) ?? ""))
        && !srs.some((d) => taken.has(String(d.id)))) // already matched by hand
      .map(([cid, srs]) => ({ id: cid, name: containerName.get(cid) ?? String(cid), sr: srs.map((s) => s.name).join(", ") }))
      .sort((a, b) => a.name.localeCompare(b.name));

    // Every container with exactly one SR — offered when an administrator shares a router between sites.
    const srContainers = [...srBySite.entries()].filter(([, srs]) => srs.length === 1)
      .map(([cid, srs]) => ({ id: cid, name: containerName.get(cid) ?? String(cid), sr: srs[0].name })).sort((a, b) => a.name.localeCompare(b.name));
    const summary: ScanSummary = { nodes: nodes.length, containers: containers.length, managedNetworks, alreadyLinked, linked, needsReview: review.length, proposals, containersWithoutSite, srContainers };
    await db.update(netxmsScans).set({ status: "done", finishedAt: clock.now(), summary, review }).where(eq(netxmsScans.id, scan.id));
    await healthOk(db, "netxms:scan", "NetXMS scan (device IDs)", { nodes: nodes.length, containers: containers.length, linked: linked.length, proposals: proposals.length, needsReview: review.length });
    return { id: scan.id, summary, review };
  } catch (e) {
    await db.update(netxmsScans).set({ status: "failed", finishedAt: clock.now(), error: (e as Error).message.slice(0, 1000) }).where(eq(netxmsScans.id, scan.id));
    await healthError(db, "netxms:scan", "NetXMS scan (device IDs)", (e as Error).message);
    throw e;
  }
}

/**
 * Apply container-match proposals from the latest scan: link the SR as the site's only main
 * router and change the site code to the NetXMS abbreviation. Each site is its own
 * transaction; conflicts are skipped and reported.
 */
export async function applyCodeProposals(db: DB, actor: Actor, siteIds?: string[]) {
  const [scan] = await db.select().from(netxmsScans).where(eq(netxmsScans.status, "done")).orderBy(desc(netxmsScans.startedAt)).limit(1);
  const all = ((scan?.summary as ScanSummary | undefined)?.proposals ?? []);
  const chosen = all.filter((p) => !siteIds || siteIds.includes(p.siteId));
  const applied: { code: string; newCode: string; sr: string }[] = [];
  const skipped: { code: string; reason: string }[] = [];
  for (const p of chosen) {
    try {
      await applyMatch(db, actor, p);
      applied.push({ code: p.code, newCode: p.newCode, sr: p.srName });
    } catch (e) {
      skipped.push({ code: p.code, reason: (e as Error).message });
    }
  }
  if (scan && applied.length) {
    const done = new Set(chosen.filter((p) => applied.some((a) => a.code === p.code)).map((p) => p.siteId));
    const s = scan.summary as ScanSummary;
    await db.update(netxmsScans).set({ summary: { ...s, proposals: all.filter((p) => !done.has(p.siteId)), linked: [...s.linked, ...applied.map((a) => ({ code: a.newCode, site: "", objectId: 0, device: a.sr, how: `applied (was ${a.code})` }))] } }).where(eq(netxmsScans.id, scan.id));
  }
  return { applied, skipped };
}

type Match = Pick<CodeProposal, "siteId" | "code" | "newCode" | "srId" | "srName" | "container"> & {
  /** The SR also serves other sites (e.g. one Anemoon SR for Annemoon Estate and Village). */
  share?: boolean;
};

/** One site: new code (if different) + the SR as its only main router, in one transaction. */
async function applyMatch(db: DB, actor: Actor, p: Match) {
  await db.transaction(async (tx) => {
    const [site] = await tx.select().from(sites).where(eq(sites.id, p.siteId));
    if (!site) throw new AppError("gone", "site no longer exists");
    if (site.code !== p.code) throw new AppError("stale", `code changed to ${site.code} since the scan — run the scan again`);
    if (norm(site.code) !== p.newCode) {
      const [clash] = await tx.select({ id: sites.id }).from(sites).where(and(sql`upper(${sites.code}) = ${p.newCode}`, ne(sites.id, site.id)));
      // A shared SR's abbreviation can only be one site's code; the others keep theirs.
      if (clash && !p.share) throw new AppError("conflict", `code ${p.newCode} is already used by another site`);
      if (!clash) {
        await tx.update(sites).set({ code: p.newCode }).where(eq(sites.id, site.id));
        await audit(tx, actor, "site.code_changed", "site", site.id, { code: site.code }, { code: p.newCode, reason: `NetXMS abbreviation of ${p.srName} in container "${p.container}"` });
      }
    }
    const [elsewhere] = await tx.select().from(siteMonitoringIdentifiers).where(and(eq(siteMonitoringIdentifiers.source, "netxms"), eq(siteMonitoringIdentifiers.matchType, "object_id"), eq(siteMonitoringIdentifiers.value, String(p.srId)), ne(siteMonitoringIdentifiers.siteId, site.id)));
    if (elsewhere && !p.share) throw new AppError("conflict", `${p.srName} is already linked to another site — tick "shared router" if it serves both`);
    const replaced = and(eq(siteMonitoringIdentifiers.siteId, site.id), inArray(siteMonitoringIdentifiers.source, ["netxms", "any"]),
      eq(siteMonitoringIdentifiers.matchType, "object_id"), eq(siteMonitoringIdentifiers.critical, true), ne(siteMonitoringIdentifiers.value, String(p.srId)));
    if ((await tx.select({ id: siteMonitoringIdentifiers.id }).from(siteMonitoringIdentifiers).where(replaced)).length)
      await assertNoOpenOutage(tx, site.id, "replacing its main router");
    const old = await tx.delete(siteMonitoringIdentifiers).where(replaced).returning();
    await tx.insert(siteMonitoringIdentifiers).values({ siteId: site.id, source: "netxms", matchType: "object_id", value: String(p.srId), critical: true, label: `${p.srName} (main router)` }).onConflictDoNothing();
    await audit(tx, actor, "site.netxms_linked", "site", site.id, old.length ? { replaced: old.map((o) => o.label || o.value) } : null, { objectId: p.srId, device: p.srName, how: `SR in NetXMS container "${p.container}"${elsewhere ? " (shared with another site)" : ""}` });
  });
}

/**
 * An administrator matches a site to a NetXMS container whose name differs from the
 * portal's (e.g. "Pecan Place" ↔ "Peacan Place"): the container's single SR becomes the
 * main router and the site code becomes its NetXMS abbreviation. Uses the cached scan data.
 */
export async function matchSiteToContainer(db: DB, actor: Actor, siteId: string, containerId: number, share = false) {
  const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
  if (!site) throw new AppError("not_found", "Site not found", 404);
  const [container] = await db.select().from(netxmsObjects).where(eq(netxmsObjects.id, containerId));
  if (!container) throw new AppError("not_found", "NetXMS container not found — run the scan again", 404);
  const srs = await db.select().from(netxmsObjects).where(and(eq(netxmsObjects.class, "node"), sql`${netxmsObjects.name} ~* '\\mSR\\M'`, sql`${containerId} = any(${netxmsObjects.parentIds})`));
  if (srs.length !== 1) throw new AppError("ambiguous", srs.length ? `Container "${container.name}" holds ${srs.length} SR devices (${srs.map((s) => s.name).join(", ")})` : `No SR device found in container "${container.name}" — run the scan again`, 409);
  const sr = srs[0];
  const p: Match = { siteId, code: site.code, newCode: srAbbreviation(sr.name), srId: sr.id, srName: sr.name, container: container.name, share };
  await applyMatch(db, actor, p);
  const [after] = await db.select({ code: sites.code }).from(sites).where(eq(sites.id, siteId));
  return { code: site.code, newCode: after.code, sr: sr.name, container: container.name, shared: share };
}

/** Link a site to a NetXMS device chosen by an administrator from the scan's review list. */
export async function linkSiteToDevice(db: DB, actor: Actor, siteId: string, objectId: number, share = false) {
  const [obj] = await db.select().from(netxmsObjects).where(eq(netxmsObjects.id, objectId));
  const links = await db.select().from(siteMonitoringIdentifiers).where(and(eq(siteMonitoringIdentifiers.matchType, "object_id"), eq(siteMonitoringIdentifiers.source, "netxms"), eq(siteMonitoringIdentifiers.value, String(objectId))));
  if (!share && links.some((l) => l.siteId !== siteId)) throw new AppError("conflict", "That NetXMS device is already linked to another site — tick \"shared router\" if it serves both", 409);
  if (!links.some((l) => l.siteId === siteId)) await db.insert(siteMonitoringIdentifiers).values({ siteId, source: "netxms", matchType: "object_id", value: String(objectId), critical: true, label: `${obj?.name ?? objectId} (main router)` });
  await audit(db, actor, "site.netxms_linked", "site", siteId, null, { objectId, device: obj?.name ?? "", how: `chosen by administrator${share ? " (shared router)" : ""}` });
  return { ok: true };
}
