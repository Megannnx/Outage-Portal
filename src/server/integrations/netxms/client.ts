/**
 * NetXMS 5.0.8 Web API client (http://<netxms>:8000, NetXMS's built-in "webapi" module).
 *
 * HARD RULES (NetXMS 5.0.8 crashed on 17 Nov 2026 when sent a scripted object query):
 *  - Only plain filter expressions go to POST /v1/objects/query. Never `with` clauses,
 *    script fields or any other NXSL.
 *  - Everything else is a single-object GET (/v1/objects/{id}) or the alarm list.
 *  - Every call has a timeout, and calls are spaced out (default ≥250 ms apart).
 *  - The session token dies when netxmsd restarts: log in again once on a 401.
 */
import { AppError } from "../../lib/errors";

export interface NetxmsConfig {
  url: string;
  user: string;
  password: string;
  /** Minimum gap between two API calls. */
  minIntervalMs: number;
  timeoutMs: number;
  queryTimeoutMs: number;
}

export function netxmsConfig(env: NodeJS.ProcessEnv = process.env): NetxmsConfig | null {
  const url = (env.NETXMS_API_URL ?? "").trim().replace(/\/+$/, "");
  const user = env.NETXMS_API_USER ?? "";
  const password = env.NETXMS_API_PASSWORD ?? "";
  if (!url || !user || !password) return null;
  return {
    url, user, password,
    minIntervalMs: Number(env.NETXMS_API_MIN_INTERVAL_MS ?? 250),
    timeoutMs: Number(env.NETXMS_API_TIMEOUT_MS ?? 15_000),
    queryTimeoutMs: Number(env.NETXMS_API_QUERY_TIMEOUT_MS ?? 30_000),
  };
}

/** NetXMS object class numbers (as some API versions return them) → names. */
const CLASS_NAMES: Record<number, string> = {
  1: "subnet", 2: "node", 3: "interface", 4: "network", 5: "container", 6: "zone", 7: "servicenetwork",
  8: "serviceroot", 9: "template", 10: "templategroup", 11: "templateroot", 12: "networkservice", 13: "vpnconnector",
  14: "condition", 15: "cluster", 16: "businessserviceproto", 17: "asset", 18: "assetgroup", 19: "assetroot",
  20: "networkmaproot", 21: "networkmapgroup", 22: "networkmap", 23: "dashboardroot", 24: "dashboard",
  27: "businessserviceroot", 28: "businessservice", 29: "collector", 30: "circuit", 31: "mobiledevice",
  32: "rack", 33: "accesspoint", 34: "wirelessdomain", 35: "chassis", 36: "dashboardgroup", 37: "sensor",
};
export function className(c: unknown): string {
  if (typeof c === "number") return CLASS_NAMES[c] ?? String(c);
  return String(c ?? "").toLowerCase().replace(/^object_?/, "").replace(/[^a-z]/g, "");
}

/** NetXMS times come as ISO strings or epoch seconds depending on the field. */
export function nxTime(v: unknown): Date | null {
  if (v == null || v === "" || v === 0) return null;
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v);
  const s = String(v);
  if (/^\d+$/.test(s)) return nxTime(Number(s));
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export interface NxObjectSummary { id: number; class: string; name: string; alias: string; status: number }
export interface NxQueryRow { object: NxObjectSummary; fields: Record<string, string> }

export interface NxAlarm {
  id: number;
  source: number;          // source object id (the node)
  eventCode: number;
  eventName: string;
  state: number;           // 0 outstanding, 1 acknowledged, 2 resolved, 3 terminated
  severity: number;
  message: string;
  key: string;
  creationTime: Date | null;
  lastChangeTime: Date | null;
}

type FetchFn = typeof fetch;

export class NetxmsClient {
  private token: string | null = null;
  private lastCall = 0;
  /** Number of HTTP requests made (for tests and run summaries). */
  calls = 0;

  constructor(readonly cfg: NetxmsConfig, private readonly fetchImpl: FetchFn = (u, i) => fetch(u, i), private readonly sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {}

  private async throttle() {
    const wait = this.lastCall + this.cfg.minIntervalMs - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.lastCall = Date.now();
  }

  private async http(method: string, path: string, body: unknown, timeoutMs: number, auth: boolean) {
    await this.throttle();
    this.calls++;
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth && this.token) headers.authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.url}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const msg = (e as Error).name === "TimeoutError" ? `timed out after ${Math.round(timeoutMs / 1000)} s` : (e as Error).message;
      throw new AppError("netxms_unreachable", `NetXMS API ${method} ${path}: ${msg}`, 502);
    }
    return res;
  }

  async login() {
    const res = await this.http("POST", "/v1/login", { username: this.cfg.user, password: this.cfg.password }, this.cfg.timeoutMs, false);
    const text = await res.text();
    if (!res.ok) throw new AppError("netxms_login_failed", `NetXMS login failed (HTTP ${res.status})${res.status === 401 ? " — check NETXMS_API_USER / NETXMS_API_PASSWORD" : ""}`, 502);
    let token: string | undefined;
    try { token = JSON.parse(text).token; } catch { /* handled below */ }
    if (!token) throw new AppError("netxms_login_failed", "NetXMS login returned no token", 502);
    this.token = token;
  }

  async logout() {
    if (!this.token) return;
    try { await this.http("POST", "/v1/logout", undefined, 5_000, true); } catch { /* best effort */ }
    this.token = null;
  }

  /** Authenticated JSON request; logs in first and once more on a 401 (token lost on netxmsd restart). */
  async request<T>(method: string, path: string, body?: unknown, timeoutMs = this.cfg.timeoutMs): Promise<T> {
    if (!this.token) await this.login();
    let res = await this.http(method, path, body, timeoutMs, true);
    if (res.status === 401) {
      this.token = null;
      await this.login();
      res = await this.http(method, path, body, timeoutMs, true);
    }
    const text = await res.text();
    if (!res.ok) throw new AppError("netxms_error", `NetXMS API ${method} ${path} → HTTP ${res.status} ${text.slice(0, 200)}`, 502, { httpStatus: res.status });
    try { return (text ? JSON.parse(text) : null) as T; }
    catch { throw new AppError("netxms_error", `NetXMS API ${method} ${path} returned invalid JSON`, 502); }
  }

  /**
   * Plain filter query. `filter` must be a simple boolean expression over object attributes
   * (e.g. `type == INTERFACE && expectedState == 0`) — see the rules at the top of this file.
   */
  async query(filter: string, fields: string[] = []): Promise<NxQueryRow[]> {
    assertPlainFilter(filter);
    const raw = await this.request<unknown>("POST", "/v1/objects/query", { query: filter, fields }, this.cfg.queryTimeoutMs);
    const list = Array.isArray(raw) ? raw : ((raw as any)?.objects ?? (raw as any)?.result ?? []);
    return (list as any[]).map((r) => {
      const o = r.object ?? r;
      const f: Record<string, string> = {};
      for (const [k, v] of Object.entries(r.fields ?? {})) f[k] = v == null ? "" : String(v);
      return { object: { id: Number(o.id), class: className(o.class ?? o.objectClass), name: String(o.name ?? ""), alias: String(o.alias ?? ""), status: Number(o.status ?? 0) }, fields: f };
    });
  }

  async object(id: number): Promise<Record<string, any>> {
    return this.request<Record<string, any>>("GET", `/v1/objects/${Math.trunc(id)}`);
  }

  /**
   * Active alarms. NetXMS 5.0.8 returns only a summary per alarm here
   * (id, severity, state, source, message, lastChangeTime) — no event code or creation
   * time; use alarm(id) for those.
   */
  async alarms(): Promise<NxAlarm[]> {
    const raw = await this.request<unknown>("GET", "/v1/alarms");
    const list = Array.isArray(raw) ? raw : (raw as any)?.alarms;
    // An empty or unknown reply is not "no alarms": that would mark every down site as restored.
    if (!Array.isArray(list)) throw new AppError("netxms_error", "NetXMS API GET /v1/alarms returned no alarm list (empty or unexpected reply)", 502);
    return (list as any[]).map(parseAlarm);
  }

  /** One alarm with all its details (event code, creation time, key). */
  async alarm(id: number): Promise<NxAlarm> {
    const raw = await this.request<any>("GET", `/v1/alarms/${Math.trunc(id)}`);
    return parseAlarm(raw?.alarm ?? raw);
  }
}

export function parseAlarm(a: any): NxAlarm {
  return {
    id: Number(a.id ?? a.alarmId),
    source: Number(a.source ?? a.sourceObject ?? a.sourceObjectId ?? 0),
    eventCode: Number(a.eventCode ?? a.sourceEventCode ?? 0),
    eventName: String(a.eventName ?? ""),
    state: Number(a.state ?? 0),
    severity: Number(a.severity ?? a.currentSeverity ?? 0),
    message: String(a.message ?? ""),
    key: String(a.key ?? ""),
    creationTime: nxTime(a.creationTime),
    lastChangeTime: nxTime(a.lastChangeTime),
  };
}


/**
 * Refuse anything but a plain filter: no `with` clauses, no `$` variables or object
 * navigation, no braces/semicolons (script blocks). Plain comparisons and && / || only.
 */
export function assertPlainFilter(filter: string) {
  if (/\bwith\b/i.test(filter) || /[${};]/.test(filter) || /->/.test(filter) || filter.length > 500)
    throw new AppError("netxms_unsafe_query", "Refusing to send a scripted query to NetXMS 5.0.8 (it crashes the NetXMS server). Use a plain filter expression only.", 400);
}

// ── Shared instance for the worker (token survives between polls) ──
let shared: NetxmsClient | null = null;
let override: NetxmsClient | null | undefined;

export function getNetxmsClient(): NetxmsClient | null {
  if (override !== undefined) return override;
  const cfg = netxmsConfig();
  if (!cfg) return null;
  if (!shared || shared.cfg.url !== cfg.url || shared.cfg.user !== cfg.user || shared.cfg.password !== cfg.password) shared = new NetxmsClient(cfg);
  return shared;
}

/** Tests: use this client (or null for "not configured"); pass undefined to go back to the environment. */
export function setNetxmsClientForTests(c: NetxmsClient | null | undefined) { override = c; }
