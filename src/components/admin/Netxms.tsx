"use client";
import { useState } from "react";
import { api, dateTime, useApi } from "@/lib/client";
import { Badge, Button, Card, Empty, ErrorNote } from "@/components/ui";
import { groupReport, portLine, reportText, sinceText, unreachableLine, unreadableLine, type ReportRow } from "@/lib/port-report-text";

/** Rough name similarity so the most likely NetXMS container is listed first. */
function similarity(a: string, b: string) {
  const w = (s: string) => s.toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((x) => x.length > 2 && !["the", "estate", "lifestyle"].includes(x));
  const A = w(a), B = w(b);
  return A.reduce((n, x) => n + (B.some((y) => y.slice(0, 4) === x.slice(0, 4)) ? 1 : 0), 0) / Math.max(1, Math.max(A.length, B.length));
}

type Cont = { id: number; name: string; sr: string };
function ContainerPick({ site, containers, all, act }: { site: { siteId: string; code: string; site: string }; containers: Cont[]; all: Cont[]; act: (body: Record<string, unknown>, done: string) => Promise<void> }) {
  const [share, setShare] = useState(false);
  const list = share ? all : containers;
  const sorted = [...list].sort((a, b) => similarity(site.site, b.name) - similarity(site.site, a.name) || a.name.localeCompare(b.name));
  const best = sorted[0] && similarity(site.site, sorted[0].name) >= 0.5 ? String(sorted[0].id) : "";
  const [picked, setPicked] = useState<string | null>(null);
  const cid = picked ?? best;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2">
      <select className="rounded border border-line bg-background px-2 py-1 text-[12px]" value={cid} onChange={(e) => setPicked(e.target.value)}>
        <option value="">{share ? "Container whose SR also serves this site…" : "NetXMS container with a different name…"}</option>
        {sorted.map((c) => <option key={c.id} value={c.id}>{c.name} — {c.sr}</option>)}
      </select>
      <label className="flex items-center gap-1 text-[12px] text-ink-secondary" title="The same SR also serves another portal site (e.g. one router for two estates). The site keeps its own code if the SR's code is already taken.">
        <input type="checkbox" checked={share} onChange={(e) => { setShare(e.target.checked); setPicked(null); }} /> shared router
      </label>
      <Button size="sm" variant="ghost" disabled={!cid} onClick={() => act({ action: "match", siteId: site.siteId, containerId: Number(cid), share }, `${site.code} matched${share ? " (shared router)" : ""}.`)}>Use this container</Button>
    </div>
  );
}

type Proposal = { siteId: string; site: string; code: string; newCode: string; container: string; srId: number; srName: string; action: "link" | "change" | "conflict"; replaces: string; note: string };

function Proposals({ items, act }: { items: Proposal[]; act: (body: Record<string, unknown>, done: string) => Promise<void> }) {
  const ok = items.filter((p) => p.action !== "conflict");
  return (
    <details open>
      <summary className="cursor-pointer font-semibold">Matched by NetXMS container name ({items.length}) — link each site's SR and use the NetXMS abbreviation</summary>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" variant="primary" disabled={!ok.length} onClick={() => act({ action: "apply" }, "Done.")}>Apply all {ok.length}</Button>
        <span className="text-2xs text-ink-muted">Changes the portal site code to the abbreviation used in NetXMS and makes the SR the only main router. Every change is in the audit log.</span>
      </div>
      <table className="mt-2 w-full text-[12.5px]">
        <thead><tr className="text-left text-2xs uppercase text-ink-muted"><th className="py-1 pr-2">Portal site</th><th className="pr-2">Code now</th><th className="pr-2">NetXMS code</th><th className="pr-2">NetXMS container → main router</th><th /></tr></thead>
        <tbody>{items.map((p) => (
          <tr key={p.siteId} className="border-t border-line align-top">
            <td className="py-1 pr-2">{p.site}</td>
            <td className="pr-2 font-mono">{p.code}</td>
            <td className="pr-2 font-mono">{p.newCode === p.code.toUpperCase() ? <span className="text-ink-muted">same</span> : <b>{p.newCode}</b>}</td>
            <td className="pr-2">{p.container} → {p.srName} <span className="text-ink-muted">#{p.srId}</span>
              {p.replaces && <div className="text-2xs text-ink-muted">replaces {p.replaces}</div>}
              {p.note && <div className="text-2xs text-primary-bright">{p.note}</div>}</td>
            <td className="whitespace-nowrap">{p.action !== "conflict" && <Button size="sm" variant="ghost" onClick={() => act({ action: "apply", siteIds: [p.siteId] }, `${p.code} → ${p.newCode}:`)}>Apply</Button>}</td>
          </tr>
        ))}</tbody>
      </table>
    </details>
  );
}

type Row = ReportRow;

/** Copies text; also works on plain HTTP, where the browser's clipboard API is not available. */
async function copyText(text: string): Promise<boolean> {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch { /* use the fallback */ }
  const t = document.createElement("textarea");
  t.value = text; t.style.position = "fixed"; t.style.opacity = "0";
  document.body.appendChild(t); t.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { t.remove(); }
}

/** The report in the layout the NOC uses: site, switch (location), then one line per port. */
function PortReport({ rows }: { rows: Row[] }) {
  const sites = groupReport(rows);
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (key: string, list: typeof sites) => setCopied((await copyText(reportText(list))) ? key : `failed:${key}`);
  const label = (key: string, text: string) => copied === key ? "Copied" : copied === `failed:${key}` ? "Copy failed" : text;
  return (
    <div className="space-y-4">
      <Button size="sm" onClick={() => copy("all", sites)}>{label("all", "Copy all sites")}</Button>
      {sites.map((s) => (
        <section key={s.siteId} className="rounded-lg border border-line p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-bold">{s.site}</h3>
            <span className="text-2xs text-ink-muted">{s.devices.length} switch(es)</span>
            <Button size="sm" variant="ghost" onClick={() => copy(String(s.siteId), [s])}>{label(String(s.siteId), "Copy this site")}</Button>
          </div>
          <div className="grid gap-x-6 gap-y-3 md:grid-cols-2">
            {s.devices.map((d) => (
              <div key={d.deviceId} className="text-[12.5px]">
                <div className="font-semibold">{d.heading}</div>
                {d.downSince && <div className="font-semibold text-primary-bright">{unreachableLine(d)} {d.isNew && <Badge tone="amber">new</Badge>}</div>}
                {d.ports.map((r) => (
                  <div key={r.interfaceId}>
                    <span className={r.actual === "Down" ? "text-primary-bright" : "text-warning"}>{portLine(r)}</span>
                    <span className="text-2xs text-ink-muted"> {[r.alias, `since ${sinceText(r.since)}`].filter(Boolean).join(" · ")}</span> {r.newToday && <Badge tone="amber">new</Badge>}
                  </div>
                ))}
                {d.unreadable.length > 0 && <div className="text-ink-secondary">{unreadableLine(d)}</div>}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function Netxms() {
  const { data, reload, error } = useApi<any>("/api/admin/netxms", { live: true, interval: 15_000 });
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <div className="text-ink-muted">Loading…</div>;

  async function act(body: Record<string, unknown>, done: string) {
    setMsg(null); setErr(null);
    try {
      const r = await api<any>("/api/admin/netxms", { body });
      const extra = r?.applied ? ` ${r.applied.length} applied.${r.skipped?.length ? ` Skipped: ${r.skipped.map((x: any) => `${x.code} (${x.reason})`).join("; ")}` : ""}` : "";
      setMsg(done + extra); reload();
    }
    catch (e) { setErr((e as Error).message); }
  }
  const h = (k: string) => data.health.find((x: any) => x.key === k);
  const apiH = h("netxms:api");
  const scan = data.scan; const sum = scan?.summary ?? {};
  const latest = data.latest; const rows: Row[] = latest?.rows ?? [];

  return (
    <div className="space-y-4">
      {!data.configured && (
        <ErrorNote error="The NetXMS API is not configured. Add NETXMS_API_URL, NETXMS_API_USER and NETXMS_API_PASSWORD to /opt/atec-outage-portal/.env and restart the portal (sudo atec-portal restart)." />
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <Card title="NetXMS API">
          <div className={apiH?.consecutiveErrors ? "text-[18px] font-bold text-primary-bright" : "text-[18px] font-bold text-success"}>{!data.configured ? "Not configured" : apiH?.consecutiveErrors ? "NOT REACHABLE" : apiH?.lastSuccessAt ? "Connected" : "Waiting for first poll"}</div>
          <div className="text-2xs text-ink-muted">{data.url} as {data.user ?? "—"} · alarms read every {data.settings.pollSeconds} s · last OK {dateTime(apiH?.lastSuccessAt)}</div>
          {apiH?.lastError && apiH.consecutiveErrors > 0 && <div className="mt-1 text-2xs text-primary-bright">{apiH.lastError}</div>}
        </Card>
        <Card title="Outage detection">
          <div className="text-[13px]">A site is down when its <b>main router</b> has a node-down / unreachable alarm (event codes {data.settings.downEventCodes.join(", ")}). Port and interface alarms are ignored.</div>
        </Card>
        <Card title="Managed Networks container">
          <div className="text-[13px] font-semibold">{data.settings.managedNetworksName}</div>
          <div className="text-2xs text-ink-muted">{data.settings.managedNetworksId ? `NetXMS ID ${data.settings.managedNetworksId}` : "Not found yet — run a scan"} · {sum.managedNetworks?.sites?.length ?? "?"} site(s)</div>
        </Card>
        <Card title="Daily port report">
          <div className="text-[13px]">Every day at <b>{data.settings.reportTime}</b> (SAST)</div>
          <div className="text-2xs text-warning">{data.settings.recipients.length ? `Recipients: ${data.settings.recipients.join(", ")}` : "Recipients not decided yet — shown here only, not emailed."}</div>
        </Card>
      </div>
      {msg && <div className="text-[13px] text-success">{msg}</div>}
      {err && <ErrorNote error={err} />}

      <Card title="Device IDs (scan)" actions={<Button size="sm" disabled={!data.configured} onClick={() => act({ action: "scan" }, "Scan queued — results appear here in a minute or two.")}>Scan NetXMS now</Button>}>
        {!scan ? <Empty>No scan yet. The first scan runs automatically once the API is configured, then weekly.</Empty> : (
          <div className="space-y-3 text-[13px]">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={scan.status === "done" ? "green" : scan.status === "failed" ? "red" : "amber"}>{scan.status}</Badge>
              <span>{dateTime(scan.startedAt)}</span>
              {scan.status === "done" && <span className="text-ink-muted">{sum.nodes} devices · {sum.containers} containers · {sum.alreadyLinked} sites already linked · {sum.linked?.length ?? 0} linked by this scan · {sum.needsReview} to review</span>}
              {scan.error && <span className="text-primary-bright">{scan.error}</span>}
            </div>
            {sum.proposals?.length > 0 && <Proposals items={sum.proposals} act={act} />}
            {sum.containersWithoutSite?.length > 0 && (
              <details><summary className="cursor-pointer font-semibold">NetXMS sites with an SR but no portal site of the same name ({sum.containersWithoutSite.length})</summary>
                <ul className="mt-1 columns-1 text-[12.5px] md:columns-2">{sum.containersWithoutSite.map((c: any) => <li key={c.id}>{c.name} <span className="text-ink-muted">— {c.sr} · #{c.id}</span></li>)}</ul>
              </details>
            )}
            {sum.managedNetworks?.sites?.length > 0 &&<div><b>Managed Networks sites:</b> {sum.managedNetworks.sites.map((s: any) => `${s.name} (${s.id})`).join(" · ")}</div>}
            {sum.linked?.length > 0 && (
              <details><summary className="cursor-pointer font-semibold">Linked automatically by the last scan ({sum.linked.length})</summary>
                <table className="mt-1 w-full text-[12.5px]"><tbody>{sum.linked.map((l: any) => <tr key={l.code} className="border-t border-line"><td className="py-1 pr-2 font-mono">{l.code}</td><td className="pr-2">{l.site}</td><td className="pr-2">{l.device} <span className="text-ink-muted">#{l.objectId}</span></td><td className="text-ink-muted">{l.how}</td></tr>)}</tbody></table>
              </details>
            )}
            {(scan.review ?? []).length > 0 && (
              <details open><summary className="cursor-pointer font-semibold">Sites to review ({scan.review.length}) — pick each site's main router</summary>
                <table className="mt-1 w-full text-[12.5px]"><tbody>{scan.review.map((r: any) => (
                  <tr key={r.siteId} className="border-t border-line align-top">
                    <td className="py-1 pr-2 font-mono">{r.code}</td><td className="pr-2">{r.site}<div className="text-2xs text-ink-muted">{r.reason}</div></td>
                    <td className="py-1">{r.candidates.length ? r.candidates.map((c: any) => (
                      <div key={c.id} className="mb-1 flex items-center gap-2"><span>{c.name} <span className="text-ink-muted">#{c.id} {c.ip}</span></span>
                        <Button size="sm" variant="ghost" onClick={() => act({ action: "link", siteId: r.siteId, objectId: c.id }, `${r.code} linked to ${c.name}. Run the scan again to refresh this list.`)}>Use as main router</Button></div>
                    )) : <span className="text-ink-muted">No device candidates.</span>}
                      {(sum.containersWithoutSite?.length > 0 || sum.srContainers?.length > 0) && <ContainerPick site={r} containers={sum.containersWithoutSite ?? []} all={sum.srContainers ?? []} act={act} />}</td>
                  </tr>
                ))}</tbody></table>
              </details>
            )}
          </div>
        )}
      </Card>

      <Card title={`Managed Networks — ports not in their expected state${latest ? ` (${latest.reportDate})` : ""}`}
        actions={<div className="flex gap-2">{latest && <a className="inline-flex h-8 items-center rounded-lg border border-line px-3 text-[13px] font-semibold" href={`/api/admin/netxms/report?date=${latest.reportDate}&format=csv`}>Download CSV</a>}<Button size="sm" disabled={!data.configured} onClick={() => act({ action: "report" }, "Report queued — it appears here when finished (a few minutes the first time).")}>Run report now</Button></div>}>
        {!latest ? <Empty>No report yet. It runs every day at {data.settings.reportTime}.</Empty> : (
          <div className="space-y-2">
            <div className="text-[13px] text-ink-secondary">
              Generated {dateTime(latest.generatedAt)} · {latest.summary.problemPorts} port(s) in the wrong state{latest.summary.devicesUnreachable != null && <> · <b>{latest.summary.devicesUnreachable} switch(es) not reachable</b></>} · {latest.summary.devicesAffected} device(s) at {latest.summary.sitesAffected} of {latest.summary.sitesInContainer} site(s) · {latest.summary.newToday} new since yesterday
              {latest.summary.devicesChecked != null && <> · {latest.summary.devicesChecked} devices checked</>}
              {latest.summary.devicesUnreadable > 0 && <span className="text-warning"> · {latest.summary.devicesUnreadable} object(s) the NetXMS user may not read are not in this report</span>}
            </div>
            {!rows.length ? <Empty>Every port at the Managed Networks sites is in its expected state.</Empty> : (
              <PortReport rows={rows} />
            )}
          </div>
        )}
        {data.reports.length > 0 && (
          <details className="mt-3"><summary className="cursor-pointer text-[13px] font-semibold">History</summary>
            <ul className="mt-1 space-y-0.5 text-[12.5px]">{data.reports.map((r: any) => (
              <li key={r.id}><span className="font-mono">{r.reportDate}</span> · <Badge tone={r.status === "done" ? "green" : r.status === "failed" ? "red" : "amber"}>{r.status}</Badge> {r.status === "done" && <>{r.summary.problemPorts} port(s){r.summary.devicesUnreachable != null && ` · ${r.summary.devicesUnreachable} switch(es) not reachable`} · <a className="underline" href={`/api/admin/netxms/report?date=${r.reportDate}&format=csv`}>CSV</a></>}{r.error && <span className="text-primary-bright"> {r.error}</span>}</li>
            ))}</ul>
          </details>
        )}
      </Card>
    </div>
  );
}
