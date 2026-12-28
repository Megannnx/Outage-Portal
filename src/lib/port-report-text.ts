/**
 * The Managed Networks port report the way the NOC writes it by hand: per site, a heading per
 * switch with its location in brackets, then one line per port ("Port3 DOWN (Exp UP)").
 * Used by the admin page (screen and Copy buttons); no server code in here.
 */
export interface ReportRow {
  siteId: number; site: string; deviceId: number; device: string; deviceAlias?: string; interfaceId: number;
  port: string; alias: string; expected: string; actual: string; problem: string; since: string; newToday: boolean;
  /** Set when NetXMS cannot reach the switch: the time it stopped answering (ISO). */
  deviceDownSince?: string | null;
}
export interface DeviceGroup<R extends ReportRow = ReportRow> {
  deviceId: number; heading: string; downSince: string | null; isNew: boolean;
  /** Ports with a known wrong state (and unknown ones on a switch that does answer). */
  ports: R[];
  /** Ports expected up on a switch NetXMS cannot reach. */
  unreadable: R[];
}
export interface SiteGroup<R extends ReportRow = ReportRow> { siteId: number; site: string; devices: DeviceGroup<R>[] }

const MODEL_WORDS = /mikrotik|ubiquit|unifi|netgear|\bdell\b|poweredge|basebox|net ?metal|\bhap\b|routerboard|\brb\b|\bp2p\b|gpen|cisco|huawei|\bvm\b/i;
const MODEL_NUMBER = /\b[A-Z]{2,}-?\d{3,}/i;

/** The NetXMS alias of a switch holds its location ("HSA Guardhouse") or its model ("CRS328-24P-4S+"). Only a location is shown. */
export function locationFromAlias(alias: string | undefined): string {
  const a = (alias ?? "").trim();
  return !a || MODEL_WORDS.test(a) || MODEL_NUMBER.test(a) ? "" : a;
}

/** "HOU L2ACS52 H12 CoreB" becomes "HOU L2ACS52 (H12 CoreB)"; "HOU L2ACS100" with alias "HSA Guardhouse" becomes "HOU L2ACS100 (HSA Guardhouse)". */
export function deviceHeading(name: string, alias?: string): string {
  const n = name.trim();
  const m = /^(.*?L[23](?:ACS|DIS|AGR)\d+)(?:\s*[-–]\s*|\s+)(\S.*)$/.exec(n);
  if (m) return `${m[1]} (${m[2].trim()})`;
  const loc = locationFromAlias(alias);
  return loc && !n.toLowerCase().includes(loc.toLowerCase()) ? `${n} (${loc})` : n;
}

export function portLine(r: Pick<ReportRow, "port" | "expected" | "actual">): string {
  return `${r.port} ${r.actual.toUpperCase()} (Exp ${r.expected.toUpperCase()})`;
}

export function groupReport<R extends ReportRow>(rows: R[]): SiteGroup<R>[] {
  const sites = new Map<number, SiteGroup<R>>();
  const devices = new Map<string, DeviceGroup<R>>();
  for (const r of rows) {
    let s = sites.get(r.siteId);
    if (!s) sites.set(r.siteId, s = { siteId: r.siteId, site: r.site, devices: [] });
    const key = `${r.siteId}:${r.deviceId}`;
    let d = devices.get(key);
    if (!d) {
      d = { deviceId: r.deviceId, heading: deviceHeading(r.device, r.deviceAlias), downSince: r.deviceDownSince ?? null, isNew: false, ports: [], unreadable: [] };
      devices.set(key, d);
      s.devices.push(d);
    }
    if (r.problem === "device_unreachable") d.isNew = r.newToday;
    else if (r.problem === "expected_up_unknown" && d.downSince) d.unreadable.push(r);
    else d.ports.push(r);
  }
  return [...sites.values()];
}

/** "31 Aug 2024 19:39" in South African time. Always with the year: some switches have been off for more than a year. */
export function sinceText(iso: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Johannesburg", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.day} ${p.month} ${p.year} ${p.hour}:${p.minute}`;
}

export function unreachableLine(d: DeviceGroup, when: (iso: string) => string = sinceText): string {
  return `SWITCH NOT REACHABLE since ${when(d.downSince!)}`;
}
export function unreadableLine(d: DeviceGroup): string {
  return `Port status unknown (Exp UP): ${d.unreadable.map((r) => r.port).join(", ")}`;
}

/** Plain text for one or more sites, ready to paste into a message. */
export function reportText(sites: SiteGroup[], when: (iso: string) => string = sinceText): string {
  return sites.map((s) => [s.site, ...s.devices.flatMap((d) => [
    d.heading,
    ...(d.downSince ? [unreachableLine(d, when)] : []),
    ...d.ports.map(portLine),
    ...(d.unreadable.length ? [unreadableLine(d)] : []),
  ])].join("\n")).join("\n\n");
}
