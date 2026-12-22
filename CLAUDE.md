# ATEC Outage Portal

This is the network outage communications portal for ATEC's FSN and FMAS fibre networks. It runs as Next.js 14 with Drizzle and Postgres 17. **Production is self-hosted** on an internal Linux VM (since 17 Nov 2026). The old Vercel + Supabase deployment is paused and no longer used.

**Start here:**
- `docs/HANDOVER.md`: background, decisions made and the original go-live plan. Its hosting and "current state" sections describe the earlier Vercel/Supabase setup; this file is the up-to-date summary.
- `docs/ARCHITECTURE.md`: how the system works.
- `docs/NETXMS_SETUP.md`: how the portal reads NetXMS (alarms, device IDs, daily port report).
- `docs/SELF_HOSTING.md` and `docs/OPERATIONS.md`: running the VM.

## Commands

- `npm ci`: install dependencies (Node 22).
- `npm run typecheck`, `npm test`: the tests need a Postgres at `postgres://portal:portal@localhost:5432/portal_test`, or wherever `TEST_DATABASE_URL` points. **Never point it at production**, because the tests drop the schema.
- `npm run dev` and `npm run worker`: run locally with a `.env.local` copied from `.env.example`.
- `npm run db:migrate`: applies `drizzle/*.sql` (the worker and the `migrate` container also apply them on start).

## Production (self-hosted)

- **Server:** `outageportal`, 172.26.16.34 (Ubuntu, Docker Compose), app in `/opt/atec-outage-portal`. Internal mode: plain HTTP on http://172.26.16.34:3000, reachable on the office network/VPN only. Services: `db`, `migrate`, `web`, two `worker` replicas, `backup`.
- **Admin CLI:** `sudo atec-portal status | restart | backup | …` (`deploy/atec-portal`).
- **Configuration and secrets:** `/opt/atec-outage-portal/.env` (root-only, mode 600). Includes the FSN/FMAS Gmail mailboxes (`SMTP_*`, working since 3 Dec 2026) and the NetXMS API login (`NETXMS_API_*`).
- **The server folder is not a git checkout.** Changes are deployed by copying tested code into `/opt/atec-outage-portal` and running `sudo docker compose build && sudo docker compose up -d` (the previous code and `.env` are backed up to `/root/` first). Pushing to GitHub does **not** deploy.
- **Testing before a deploy:** run the full suite on the server against a throwaway Postgres container (no Node/Docker on Megan's PC). Use the already-built `atec-outage-portal:latest` image so nothing is downloaded, and cap it (`--cpus 2 --memory 2g`) so the live portal stays responsive.
- **Vercel and Supabase are paused** (Dec 2026). Do not re-enable them or the `portal-tick` cron: two copies running would send duplicate messages.
- `DELIVERY_MODE=capture` and resident sending is **off**. Megan switches these on herself after sign-off. Never switch them on without being asked.

## Monitoring: NetXMS (read by the portal)

- NetXMS 5.0.8 server `netxms5`, Web API at **http://172.26.23.3:8000** (also 10.72.200.33), read-only user, port 8000 limited by iptables to the portal VM.
- The portal **pulls**: it reads the alarm list every 60 s, scans device IDs weekly, and builds the Managed Networks port report every day at 07:00 SAST. The push webhook (`/api/ingest/netxms`) is no longer used.
- **A site is down only when its main router is down:** the site's critical NetXMS object is the `<ABBR> SR` device in the NetXMS container named after the site; alarm event codes 28 (SYS_NODE_DOWN) and 68 (SYS_NODE_UNREACHABLE). Port and interface alarms never open an incident. One SR may serve several sites (shared routers): each linked site gets its own incident.
- Site codes in the portal follow the NetXMS SR abbreviation (e.g. `DLM SR` → `DLM`).
- Admin › NetXMS shows the connection, scan results, sites still without a main router, and the port report.

## Rules: do not break these

1. **Never name a backhaul provider, alias, Connexifi or circuit ID in anything sent to clients.** `src/server/comms/privacy.ts` enforces this (circuit IDs come from each site's *Circuit / reference*), including on the final rendered message. There is deliberately no provider placeholder.
2. **Resident safety lock (`settings.residentDelivery`):** `off`, then `test` (test account codes only), then `live`. Nothing may reach residents while it is `off`; the lock is re-checked at send time.
3. **Template wording is frozen once submitted,** and a database trigger enforces it. To change wording, create a new version, then submit it; it must be approved by an administrator who did not write, edit or submit it.
4. **`audit_logs` and `technical_updates` are append-only** (triggers), and the audit log is hash-chained.
5. **Customer wording comes only from approved templates and the admin vocabularies.** Extraction never writes customer text; the RFO is free text that Technical confirms.
6. **Never ask for, print or decrypt secrets.** Megan enters passwords and app passwords on the server herself (scripts prompt for them without echoing). Integration tokens are generated and stored in the database, and shown to admins in Admin › System.
7. **NetXMS 5.0.8 crashes on scripted object queries** (it did on 17 Nov 2026). Send only plain filter expressions to `POST /v1/objects/query`, otherwise single `GET /v1/objects/{id}`, `GET /v1/alarms` and `GET /v1/alarms/{id}`, spaced out with timeouts. Note: on 5.0.8 the `GET /v1/alarms` list is a summary (id, severity, state, source, message, lastChangeTime) without the event code — the portal fetches `/v1/alarms/{id}` for alarms on main routers to get it. `src/server/integrations/netxms/client.ts` refuses anything else. For one-off bulk exports, read the NetXMS database on netxms5 read-only instead of the API.
8. **Every behaviour change gets a test.** The tests run against real Postgres.
9. **Keep docs in step with behaviour.** Update `docs/*.md` and this file when things change.

## Still open before go-live (Dec 2026)

- Users: 6 Service Desk and 5 Technical accounts created 22 Dec 2026 without passwords; Megan sends each a one-time setup link (Admin › Users › Setup link) only when she is ready. Approve the pending templates (JP).
- ISP contacts loaded 21 Dec 2026 (generic NOC/support mailboxes only); Clear Access email still to come. Internal contacts set 22 Dec 2026: Tumelo is on the first "cause not confirmed" and "RFO overdue" escalations (on top of the roles), and `DISPATCH_EMAILS` is support@fibresuburb.co.za and desk@atec.co.za.
- Wave: collector build, API key, resident test.
- 37 sites have no NetXMS main router (no SR in NetXMS yet; the NOC is checking), so their outages are not detected.
- Daily port report: recipients (shown in the portal only, not emailed). FSN Networks and GAIA Fibonacci are excluded (`netxmsReportExcludeSites`).
- Incidents before 21 Dec 2026 were the capture-mode test period: their RFOs were waived.
- Off-server backups; HTTPS (kept on internal HTTP for now).
- Go live: Admin › System readiness green → `DELIVERY_MODE=live` → drill → residents `live` after the Wave test.
