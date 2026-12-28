# Connecting NetXMS to the portal

## Current set-up (Nov 2026): the portal reads the NetXMS Web API

The portal **pulls** from NetXMS 5.0.8's built-in Web API (`http://172.26.23.3:8000`, read-only user). The push webhook described further down is no longer used.

**Configuration** (`/opt/atec-outage-portal/.env`, then `sudo atec-portal restart`):

```
NETXMS_API_URL=http://172.26.23.3:8000
NETXMS_API_USER=meganapi
NETXMS_API_PASSWORD=<set by the administrator, never in chat>
```

**What the portal does with it** (Admin › NetXMS shows all of it):

| Job | When | NetXMS calls |
|---|---|---|
| Site outage detection | every 60 s (`netxmsPollSeconds`) | `GET /v1/alarms` (a summary list on 5.0.8), plus `GET /v1/alarms/{id}` once per alarm on a main router to read its event code |
| Device-ID scan | on first start, then weekly, or "Scan NetXMS now" | `POST /v1/objects/query` with `type == NODE` and `type == CONTAINER`, plus one `GET /v1/objects/{id}` per container not cached in the last 7 days |
| Managed Networks port report | every day at 07:00 SAST, Monday–Sunday (`netxmsReportTime`) | two plain filter queries + cached, throttled `GET /v1/objects/{id}` |

**Site down rule.** A site is down only when its **main router** — the one critical NetXMS object linked to the site — has an outstanding or acknowledged alarm with event code 28 (`SYS_NODE_DOWN`) or 68 (`SYS_NODE_UNREACHABLE`). Port and interface alarms, and alarms on any other device in the site's container, never open an incident. The site is up again when that alarm is terminated or resolved (NetXMS does this on `SYS_NODE_UP`). Every poll also compares states: if a main router still has an active site-down alarm while the portal holds it as up, the portal takes it down again, so a second drop within seconds or a wrong "up" corrects itself within a minute. If the API cannot be read, or answers without an alarm list, nothing is marked as restored, and after 3 failed polls a critical alert says outages are not being detected.

**Device IDs.** The scan stores every node and container ID, name and IP in `netxms_objects`, so nothing is searched for by name again. It links a site to its main router automatically only when that is unambiguous: the site's headend IP equals one node's IP, or exactly one router-like node (L3 / GR / RTR / ROUTER / CORE / GW) is named after the site code. The rest are listed under "Sites to review" with candidate devices and a "Use as main router" button. It also finds the **Managed Networks (3rd Party Monitoring)** container and stores its ID (`netxmsManagedNetworksId`).

**Shared routers.** One SR can serve several portal sites (e.g. the Anemoon SR serves Annemoon Estate and Annemoon Village). Link it to each site with the **shared router** tick box under "Use this container"; the first site takes the SR's abbreviation as its code, the others keep theirs. When the router goes down, every linked site gets its own incident, messages and RFO; one "up" restores them all.

**Daily port report.** Ports at the sites under Managed Networks whose operational state is not their expected state: expected UP but DOWN, expected DOWN but UP, or expected UP but UNKNOWN (NetXMS cannot read the port). Ignore/Auto, unmanaged and disabled ports, and the ports of unmanaged switches, are left out; ports that are correct are not listed. **A switch NetXMS cannot reach is listed as "SWITCH NOT REACHABLE since …"**, with the ports that should be up: NetXMS keeps those ports as *unknown*, so before 28 Dec 2026 such switches were missing from the report. The page shows the report the way the NOC writes it (site, switch with its location, `Port3 DOWN (Exp UP)`), with Copy buttons per site and for all sites; the location comes from the device name, or from its NetXMS alias when that is not a model number. Each run reads every container and switch below Managed Networks afresh (one GET each, about 350 calls or 2 minutes); if NetXMS lists no switches the report fails instead of looking clean. The site containers named in `netxmsReportExcludeSites` (default **FSN Networks** and **GAIA Fibonacci**, decided 21 Dec 2026: they are not reported to anyone) are left out completely. NetXMS has no "down since" time, so the portal records when it first saw each port wrong; a port is marked *new* only in the report of the day it was first seen. A report cut off by a worker restart is made again after 30 minutes. CSV download per day in Admin › NetXMS.

> **TODO — report recipients (decided later, 17 Nov 2026).** The report is not emailed yet. Decide who receives it (one list, or each client only their own sites) and set `netxmsReportRecipients`; the readiness check shows a warning until then.

### NetXMS 5.0.8 safety rules (do not break)

NetXMS 5.0.8 crashed (SIGSEGV, ~4 min of degraded monitoring) on a scripted object query on 17 Nov 2026. The client in `src/server/integrations/netxms/client.ts` therefore:

* sends **only plain filter expressions** to `/v1/objects/query` — `with` clauses, `$object->…`, braces and semicolons are refused before they leave the portal;
* otherwise uses only `GET /v1/alarms` and single-object `GET /v1/objects/{id}`, cached in the database;
* waits ≥250 ms between calls, with 15 s (lookups) / 30 s (queries) timeouts;
* logs in again once on a 401 (the token is lost whenever `netxmsd` restarts).

If the API stops answering, check `top`, `uptime` and `journalctl -u netxms-server` on netxms5 before retrying.

---

## Older option: NetXMS pushes events to the portal (not in use)

The portal can also receive outage and restoration events pushed by NetXMS. Telegram stays as it is for people; the portal does not depend on it. (Telegram bots cannot read messages posted by other bots in groups, so "listening to the Telegram bot" is not a reliable integration.)

## 1. Create the ingestion token

On the portal host:

```bash
openssl rand -hex 32     # put this in .env as INGEST_TOKEN_NETXMS
```

Optionally restrict ingestion to the NetXMS server's address with `INGEST_ALLOWED_IPS=<netxms-ip>`.

## 2. Server action (Configuration › Actions)

Create an action **"Notify outage portal"** of type **Execute command on management server**:

```bash
curl -fsS -m 10 --retry 3 --retry-delay 2 -X POST "https://outages.atec.co.za/api/ingest/netxms" -H "Authorization: Bearer <INGEST_TOKEN_NETXMS>" -H "Content-Type: application/json" -d '{"event":"%N","code":%c,"object_id":%I,"object_name":"%n","ip":"%a","severity":%s,"timestamp":%T,"interface":"%<interfaceName>"}'
```

Macros used (NetXMS event-processing macros): `%N` event name, `%c` event code, `%I` object ID (decimal), `%n` object name, `%a` IP address, `%s` severity, `%T` event time (epoch seconds), `%<interfaceName>` interface name for interface events.

Notes:
* Re-sending is safe: the portal de-duplicates on object + event + timestamp, so `--retry` cannot create duplicate incidents.
* The user running `netxmsd` must be able to run `curl`. On Windows NetXMS servers use `C:\Windows\System32\curl.exe` and escape quotes for `cmd`.
* If object names may contain double quotes, drop `"object_name"` — the portal matches on object ID.
* Alternative without shell: an NXSL script action using NetXMS's built-in web-service support (`GetServerNode().getWebService(...)`) posting the same JSON.

## 3. Event processing policy (Configuration › Event Processing Policy)

Add a rule (keep your existing Telegram rule unchanged, the portal rule is additional):

| Source | Events | Action |
|---|---|---|
| Containers/nodes for your sites (or all) | `SYS_NODE_DOWN`, `SYS_NODE_UNREACHABLE`, `SYS_NODE_UP` | Notify outage portal |
| Uplink interfaces you want treated as "link" (optional) | `SYS_IF_DOWN`, `SYS_IF_UP` | Notify outage portal |

Event names treated as down/up are configurable in **Admin › Policies** if you use custom events.

## 4. Heartbeat (recommended)

So the portal can tell "no outages" from "NetXMS stopped talking to us", create a scheduled task on the NetXMS server (every 5 minutes) that runs:

```bash
curl -fsS -m 10 -X POST "https://outages.atec.co.za/api/ingest/netxms" -H "Authorization: Bearer <INGEST_TOKEN_NETXMS>" -H "Content-Type: application/json" -d "{\"event\":\"PORTAL_HEARTBEAT\",\"object_id\":0,\"timestamp\":$(date +%s)}"
```

The portal raises a critical alert when nothing (event or heartbeat) has arrived for `monitoringSilenceAlertMinutes` (default 60).

## 5. Map NetXMS objects to sites (Admin › Sites & monitoring)

For each site, add a **monitoring identifier**. The **headend IP** (e.g. `10.75.2.1`) works out of the box because NetXMS sends `%a` with every event; it is loaded for the FMAS sites from the backhaul sheet. Alternatively:

* **NetXMS object ID** of the device whose loss means *the site is down* (the headend/uplink router, e.g. `DWV L3GR10`) — mark **critical**. Object IDs are stable even if devices are renamed.
* Optional non-critical identifiers (e.g. name prefix `DWV L2`) are recorded for history but never open an incident on their own.
* A site is "down" when **any** critical identifier is down and "up" only when **all** are up.

Tip: limit the EPP rule to the headend routers (for example a NetXMS container or a filter on the 10.75.x.1 addresses), so access switches going down don't generate "unmatched object" alerts.

Events from objects not linked to a site raise an alert listing the unknown object in **Admin › System health**, so nothing is silently ignored.

## 6. Test

```bash
curl -s -X POST https://outages.atec.co.za/api/ingest/netxms -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d "{\"event\":\"SYS_NODE_DOWN\",\"object_id\":1001,\"object_name\":\"DWV L3GR10\",\"timestamp\":$(date +%s)}"
# → {"result":"processed","incidentId":"…"}  and the incident appears as "Validating" in the portal.
```

Do this with `DELIVERY_MODE=capture` first; then send the matching `SYS_NODE_UP` within 3 minutes to see a short interruption recorded without any messages.

## Telegram backup (optional)

1. Create a bot for the portal (BotFather) and add it as **administrator of a private channel**.
2. Add a NetXMS notification channel (Telegram driver) that posts outage messages into that channel, using names like `DWV L3GR10 is down`.
3. `setWebhook` to `https://…/api/ingest/telegram` with `secret_token` = `TELEGRAM_WEBHOOK_SECRET`; set `TELEGRAM_ALLOWED_CHAT_IDS`.
4. Add `name_exact` identifiers (source "Any") and adjust the parsing pattern in **Admin › Policies** if your message wording differs.

Events from both paths are de-duplicated by site state, so running both does not double-count.
