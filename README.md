# lead-engine

One lead database fed by every source a course business uses. It validates every lead so none is lost, merges duplicates into people, builds a call queue for the sales team, and runs email and WhatsApp nurture drips. Those drips obey suppression lists and frequency caps. The engine also tracks opens and clicks, sends conversion events to the ads platform and pushes call-queue leads to a CRM.

This repository is a production-grade rebuild of an internal system I built and still run every day at an online-course company. The original was Google Apps Script on top of Google Sheets, with a few serverless functions. **The product is the same: the same features, rules, tabs and reports.** Only the platform changed: Node.js, PostgreSQL, a worker process, Docker and real auth. [`docs/PARITY.md`](docs/PARITY.md) lists every rule of the original, ticked off as it was ported. It also has a "Not ported, and why" section.

The demo brand is the fictional **Brightpath Academy**. Every name, email, phone number and message in the repo is synthetic.

![Lead dashboard](docs/screenshots/01-lead-dashboard.png)

---

## Contents

- [The problem](#the-problem)
- [Features](#features)
- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Data model](#data-model)
- [The rules](#the-rules): dedupe, suppression and caps, drip scheduling
- [Why not Apps Script + Sheets](#why-not-apps-script--sheets)
- [Run it](#run-it)
- [Configuration and branding](#configuration-and-branding)
- [API reference](#api-reference)
- [Testing](#testing)
- [Load test](#load-test)
- [Deploying to AWS](#deploying-to-aws)
- [Roadmap](#roadmap)

## The problem

A business that sells live online courses collects leads in many places:

- website forms with an email code check (OTP);
- webinar sign-ups that are started but never confirmed;
- ad lead forms;
- a website chatbot and a popup;
- WhatsApp messages;
- spreadsheets from events.

Each source has its own shape, and the same person turns up three times with `+91 98…`, `098…` and a typo in the email. Sales wants one call list. Marketing wants drips that never email a bounced address twice and never message someone who said STOP. Management wants to know what every campaign did, per day.

**Who it is for:** a small growth or sales-ops team (2 to 20 people) that has outgrown spreadsheets and scripts but does not want a heavyweight marketing suite. The rules live in code and in one brand file, so another business can deploy it as its own product.

## Features

| Area | What it does |
|---|---|
| **Ingestion** | Website OTP send/verify, unverified webinar starts, chatbot leads and returning chats, popup leads, ad lead forms (signed Meta webhook plus Graph fetch, with per-form routing profiles), WhatsApp opt-ins, leads pushed from other tools, and CSV import. Every delivery is idempotent. |
| **LeadGuard** | Every write is proven. Leads that fail to save are parked and rescued, the raw log is append-only (enforced by a DB trigger) and watched, a backup runs every night and 14 are kept, and alerts are rate-limited. |
| **Follow-up engine** | Enrols each new row, finds re-enquiries within 14 days, scores leads (HOT / WARM / COLD), confirms unverified starts, and runs drips over email, WhatsApp or both. It respects quiet hours, sends at most 40 messages per run (20 of them WhatsApp), and supports event-relative steps. |
| **LeadsClean** | Rebuilds `leads_clean`, `people`, `call_queue` and `lead_dashboard` every 15 minutes from the raw log, which it never changes. |
| **Suppression** | One bounce means the address is never emailed again, checked at send time. Unsubscribe uses a signed link with a confirm page. A STOP on WhatsApp stops every follow-up. |
| **Nurture** | Scheduled campaign emails per region, with personalisation, `.ics` invites, a per-region dashboard and a mailbox-provider report. WhatsApp templates go out per segment, with a dry run first. |
| **Email tracker** | Open pixel and signed click redirects. Reports per campaign and per day (sent, delivered, opened, clicked, bounced, unsubscribed, replies), plus the plan and per-recipient tabs. |
| **Conversions API** | Confirmed paid-social sign-ups are hashed and sent to Meta CAPI (mock by default), once per person per tag. |
| **CRM push** | Call-queue people are pushed to an outbound signed webhook, once per person and reason, with back-off. |
| **Platform** | Sessions with roles (viewer < manager < admin) and CSRF, audit log, zod-validated env, pino logs with request ids, `/healthz` and `/readyz`, graceful shutdown, and a worker built on a Postgres job queue with cron schedules. |

The UI copies the original Google Sheets tabs: a spreadsheet-style grid with sticky headers, sortable columns, a filter row, search, pagination and CSV export.

## Screenshots

| | |
|---|---|
| ![leads_clean](docs/screenshots/02-leads-clean.png) `leads_clean` | ![people](docs/screenshots/03-people.png) `people` |
| ![call queue](docs/screenshots/04-call-queue.png) Call queue | ![raw log](docs/screenshots/05-raw-log.png) Raw log (append-only) |
| ![tracker by campaign](docs/screenshots/06-email-tracker-campaigns.png) Email tracker, by campaign | ![tracker by day](docs/screenshots/07-email-tracker-per-day.png) Email tracker, by day |
| ![nurture](docs/screenshots/08-nurture-dashboard.png) Nurture dashboard per region | ![whatsapp](docs/screenshots/09-whatsapp.png) WhatsApp audience and templates |
| ![suppression](docs/screenshots/10-suppression.png) Suppression lists | ![sync and jobs](docs/screenshots/11-sync-and-jobs.png) Sync log, LeadGuard and jobs |
| ![recipients](docs/screenshots/10b-email-recipients.png) Email tracker, recipients | ![plan](docs/screenshots/10c-email-plan.png) Email tracker, plan |

The screenshots are made by `npm run screenshots`, which drives the locally installed Microsoft Edge through puppeteer-core.

## Architecture

```mermaid
flowchart LR
  subgraph Sources
    W[Website forms<br/>OTP + webinar start + popup]
    M[Meta lead ads<br/>webhook]
    C[Chatbot]
    WA[WhatsApp Cloud API<br/>webhook]
    P[Other tools<br/>signed push]
    CSV[CSV import]
  end
  subgraph App["app (Express 5, stateless, N replicas)"]
    API[Webhooks + public API<br/>signature check, zod, idempotency]
    UI[Dashboard + REST API<br/>sessions, roles, CSRF]
    T[Tracking<br/>pixel, click, unsubscribe]
  end
  subgraph Worker["worker (cron + job queue)"]
    S[sync-sources] --> E[engine: enrol + drip]
    LC[leads-clean]
    N[nurture-tick]
    B[bounce-sweep / stop-requests]
    G[lead-guard + backup]
    X[capi / crm-push]
  end
  DB[(PostgreSQL 16)]
  SMTP[[SMTP: Mailpit / SES]]
  META[[Meta Graph + CAPI<br/>mock by default]]
  WAP[[WhatsApp Cloud API<br/>mock by default]]
  CRM[[CRM webhook]]

  W & C & P & CSV --> API
  M & WA --> API
  API --> DB
  UI --> DB
  T --> DB
  DB <--> Worker
  E & N --> SMTP
  E & N --> WAP
  X --> META
  X --> CRM
  S --> META
```

- **The app** is stateless. Webhooks only *stage* a submission (`inbound_submissions`, unique on `(source, external_id)`) and answer fast. The rules run in the worker, the same way the original's 5-minute triggers did.
- **The worker** keeps a `schedules` table of 5-field cron expressions, evaluated in the brand time zone, and fires them into a `jobs` table. Runners claim jobs with `FOR UPDATE SKIP LOCKED`, so any number of workers can run. A partial unique index stops the same scheduled job from being queued twice. Failed jobs retry with exponential back-off, and stale jobs are requeued. Long jobs also take a Postgres advisory lock, the way `LockService` was used in the original.
- **Providers** (email, Meta Graph, Meta CAPI, WhatsApp, CRM) sit behind small interfaces. The mock is used unless the real keys are set in the environment.

| Apps Script trigger (original) | Schedule here |
|---|---|
| LeadsToFinalDb + MetaFormToFinalDb, every 5 min | `sync-sources` `*/5 * * * *` |
| follow-up engine, every 5 min | `engine-ingest`, `engine-tick` `*/5 * * * *` |
| LeadGuard, every 5 min | `lead-guard` `*/5 * * * *` |
| MetaCapiLeads, every 5 min | `capi` `*/5 * * * *` |
| LeadsClean, every 15 min | `leads-clean` `*/15 * * * *` |
| Nurture, every 15 min | `nurture-tick` `*/15 * * * *` |
| EmailBounceGuard, every 30 min | `bounce-sweep` `*/30 * * * *` |
| StopRequests, hourly | `stop-requests` `7 * * * *` |
| WhatsApp list rebuild | `wa-audience` `20 * * * *` |
| LeadGuard nightly backup (2 to 4 AM) | `backup` `30 2 * * *` |
| (new) housekeeping | `cleanup` `45 3 * * *` |

## Data model

The schema is in [`migrations/001_core.sql`](migrations/001_core.sql) and [`migrations/002_features.sql`](migrations/002_features.sql). Each sheet tab became a table:

| Table | Was (sheet tab) | Notes |
|---|---|---|
| `lead_events` | `Sheet1`, the raw log | Append-only. A trigger blocks UPDATE, DELETE and TRUNCATE. `idempotency_key` is unique. |
| `inbound_submissions` | `meta_form_leads`, chatbot and popup sheets, sync logs | Staged deliveries, unique on `(source, external_id)`, with status and reason. |
| `lead_rescue`, `guard_log`, `alerts_sent` | LeadGuard tabs | |
| `followups`, `messages`, `inbox` | engine tabs | `followups.lead_id` is a stable hash, so a re-run never enrols twice. |
| `email_events` | the email provider's event feed | Unique on `provider_event_id`. |
| `leads_clean`, `people`, `call_queue`, `clean_runs` | LeadsClean tabs | Rebuilt in a single transaction. |
| `email_suppressions`, `stop_requests`, `wa_excluded` | `email_bounced`, `stop_requests` | Only ever added to. Removing a row is admin-only and audited. |
| `nurture_emails`, `nurture_audience`, `nurture_sends`, `wa_audience` | nurture tabs | A partial unique index on `(email_id, lower(recipient))` where status is sent. |
| `capi_sends`, `crm_pushes` | `capi_sends` | Primary keys are `event_id` and `(person_id, reason)`. |
| `courses`, `sequences`, `webinars`, `customers`, `webinar_attendees`, `exclusions` | reference tabs | |
| `users`, `sessions`, `settings`, `audit_log`, `jobs`, `schedules` | (new) | Settings hold the original's script properties (GO and PAUSED switches). |

## The rules

The rules below are the rules of the original system. See [PARITY.md](docs/PARITY.md) for the complete list.

### Dedupe

- **Identity:** a lower-case valid email, or the **last 10 digits** of the phone. This makes `+91 98…`, `098…` and `98…` the same number.
- **People:** union-find over email **or** phone (8+ digits). Two rows that share either one are the same person. The name is the latest real name and the phone is the latest phone. Other emails are listed.
- **Highest stage wins:**
  - 7 Bought;
  - 6 Attended a webinar;
  - 5 Booked a 1:1 call;
  - 4 Registered for a webinar;
  - 3 Engaged;
  - 1 Started, code not entered.
- **Merge window:** the same action again within **14 days** is one `leads_clean` row with first and last time and a "times" count. Later than that, it becomes a new row. Dated webinar sign-ups always merge per date.
- **Verified beats unverified:** once a person enters the code for an action, their `-unverified` rows for that action are hidden. If they never verify, the row is kept as "code not entered" and goes to the call queue.
- **Engine re-enquiry:** the same email or WhatsApp number within 14 days is *not* a new drip. It adds 1 to the repeat count, re-scores the lead and alerts the team. A different course switches the drip.

### Suppression and frequency caps

- **Bounced once means never emailed again.** Hard bounces, soft bounces, invalid, blocked and spam events go onto a permanent list. Every sender checks the list **at send time**, not when the audience is built. The list is refreshed before a send if it is older than 30 minutes.
- **Unsubscribe:** a signed link. GET only shows a confirm page, so link scanners cannot unsubscribe people. POST suppresses the address for good.
- **STOP:** a STOP word on WhatsApp opts the person out at once. The hourly job maps the number to every email of that person, stops their follow-ups, turns off every list and records the request once.
- **WhatsApp caps:**
  - at most **1 marketing message per person per 20 h**;
  - only **09:30 to 21:00** business time (messages wait, never skip);
  - at most **20 WhatsApp messages per engine run**;
  - marketing templates never go to +1 numbers, people who paid, or anyone who said STOP;
  - a queued message expires after its maximum age.
- **Engine caps:** quiet hours from 21:00 to 09:00, at most 40 sends per run with the oldest due first. An event reminder that is more than 1 h late is skipped.

### Drip scheduling

- Delays are written `0h`, `24h` or `3d` (after sign-up) or `event-24h` and `event+2h` (relative to the webinar the tag maps to). If a step has no usable event, it is skipped and logged.
- Each run sends the due steps, then moves the lead to the next sendable step. A failed step is logged and consumed, so it is never retried forever.
- Nurture campaign emails each have one send moment per region, for example 10:30 local in the home region and 10:00 New York for the US. An email still goes out up to 24 h late, which covers outages. It goes once per address, and a unique index enforces this too. A provider 5xx error stops that email until the next tick.
- Nothing sends unless the `nurture_go` switch is `yes` and `nurture_paused` is not. WhatsApp broadcasts are a dry run until `wa_go` is `yes`.

## Why not Apps Script + Sheets

The original worked, and it ran a real business. These are the reasons it was rebuilt:

| Concern | Apps Script + Sheets | Here |
|---|---|---|
| **Quotas** | 6 min per execution, about 90 min of trigger runtime a day on consumer accounts, and daily caps on email and URL fetches. Long jobs had to save a cursor and continue in the next run. | No runtime cap. Jobs have their own time budgets and the worker scales out. |
| **Trigger limits** | 20 triggers per user per script. The real system hit this limit and had to merge jobs into shared ticks. | Any number of cron schedules in a table, changeable without a deploy. |
| **Concurrency** | `LockService` around whole runs. Two webhooks arriving together could race on "find the last row and append". | Row locks, `SKIP LOCKED`, advisory locks, unique constraints and upserts. |
| **Data integrity** | Anyone with edit access can sort, filter-delete or overwrite a column. A filter left on a tab once hid three days of leads, which is why LeadGuard exists. | The raw log is append-only (enforced by a trigger), every other table has constraints, and every change runs in a transaction. Role-based access and an audit log. |
| **Idempotency** | Dedupe by scanning the sheet for an id. | Unique keys on every inbound id (leadgen id, WhatsApp message id, email event id). |
| **Scale** | Slow above about 50k rows. Every read loads the whole tab. | Indexed queries and paginated views. See the load test. |
| **Testing and deploys** | Copy-paste into the editor with no tests. | 50 automated tests against real Postgres, CI, and Docker images. |

## Run it

You need Docker Desktop. Then run:

```bash
docker compose up --build
```

This starts Postgres, Mailpit, a one-shot `setup` container (migrations and the demo seed), the app and the worker. The first start replays 45 days of synthetic traffic through the real pipeline, which takes about 8–9 minutes on a laptop (see "Seed" below). After that:

| What | Where |
|---|---|
| App | http://localhost:8205 |
| Mailpit (all outgoing mail) | http://localhost:8225 |
| Postgres | `localhost:5645`, user/password/db `leadengine` |
| Demo signup form (OTP, popup) | http://localhost:8205/demo |

**Demo logins**

| Role | Email | Password |
|---|---|---|
| admin | `admin@brightpath.example` | `demo-admin-pass` |
| manager | `manager@brightpath.example` | `demo-manager-pass` |
| viewer | `viewer@brightpath.example` | `demo-viewer-pass` |

`docker compose down -v` removes everything.

**Seed.** `scripts/seed.js` does not insert finished rows. It moves a clock through 45 days in 2-hour steps and calls the real entry points along the way:

- OTP sends and verifies, webinar starts, ad lead form webhooks, chatbot and popup leads, WhatsApp opt-ins, pushes and a CSV import;
- then the real sync, engine, nurture, bounce and STOP jobs.

The seed also adds real-world mess:

- people who sign up several times;
- `+91` and `0`-prefixed phones;
- typo emails;
- unverified starts that are verified later (or never);
- addresses that bounce;
- STOP and other replies;
- webinar attendance (some by name only);
- purchases.

**Without Docker for the app** (Postgres from compose):

```bash
docker compose up -d postgres mailpit
cp .env.example .env    # then fill in the secrets
npm ci
node --env-file=.env src/db/migrate.js
node --env-file=.env scripts/seed.js --days 20
node --env-file=.env src/server.js      # and in a second terminal:
node --env-file=.env src/worker/index.js
```

## Configuration and branding

- **Environment:** see [`.env.example`](.env.example). It is validated with zod at startup, and a bad value stops the process with a clear message. Secrets are `SESSION_SECRET`, `TRACKING_SECRET` and `WEBHOOK_SECRET`. Third-party keys (`META_*`, `WHATSAPP_*`, `CRM_WEBHOOK_*`) are optional: leave them empty and the mocks are used.
- **Brand:** everything a customer would change is in [`config/brand.json`](config/brand.json), plus the logo and banner in `config/assets/`:
  - name, logo, colours, address and time zone;
  - team domain and team emails (left out of every report);
  - home country and dial code, regions with send times;
  - courses and the course-code rules;
  - allowed form tags, webinar tags and action labels;
  - ad-form routing profiles;
  - CAPI window and confirmed-tag regex;
  - sender names per email set, and WhatsApp templates per segment.

  Point `BRAND_CONFIG` at another file to rebrand without touching code.
- **Switches** (page **Settings**, admin only, audited):
  - `engine_paused`;
  - `nurture_go` and `nurture_paused`;
  - `wa_go`;
  - `capi_go`.

## API reference

All inbound webhooks validate their body with zod and are idempotent. Requests that are too large, unsigned or invalid get `400`, `401` or `413` with `{ error, requestId }`.

| Endpoint | Auth | Body / notes |
|---|---|---|
| `GET /webhooks/meta/leadgen` | `hub.verify_token` | Meta subscription handshake |
| `POST /webhooks/meta/leadgen` | `X-Hub-Signature-256` (app secret) | Standard `leadgen` change payload. Each `leadgen_id` is fetched from Graph (mock by default) and staged once. |
| `GET/POST /webhooks/whatsapp` | handshake / `X-Hub-Signature-256` | Cloud API messages. Replies and STOP words go to the engine. Unknown numbers become `whatsapp-direct` leads. Each message id is handled once. |
| `POST /webhooks/leads` | `X-Signature: sha256=HMAC(WEBHOOK_SECRET, body)`, optional `X-Timestamp` (5 min window, signed as `ts.body`) | `{ id?, name?, email?, phone?, phone_country_code?, tag?, country?, city?, course?, utm_*?, page?, placement?, timestamp? }`. Email or phone is required. Returns `202` when new and `200 {duplicate:true}` when seen before. |
| `POST /webhooks/chatbot` | `X-Signature` | `{ kind: "lead" \| "conversation", id, data }` |
| `POST /webhooks/email-events` | `X-Signature` | `{ events: [{ id, message_uid?, email, event, at? }] }`. Accepts provider aliases (`hard_bounce`, `complaint`, …). |
| `POST /webhooks/email-inbound` | `X-Signature` | `{ id, from, text }`: an email reply stops the drip |
| `POST /api/public/otp/send`, `/otp/verify`, `/webinar-start`, `/popup` | CORS allow-list + per-IP rate limit | The website form endpoints |
| `GET /t/o/:uid.gif`, `GET /t/c/:uid?u&s`, `GET/POST /u/:token` | HMAC tokens | Open pixel, signed click redirect, unsubscribe |
| `GET /healthz`, `GET /readyz` | none | Liveness, and readiness (DB reachable and not shutting down) |

Example push:

```bash
body='{"id":"crm-123","name":"Asha Rao","email":"asha@mail.example","phone":"9876543210","phone_country_code":"91","tag":"enquiry"}'
sig=$(printf %s "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | cut -d' ' -f2)
curl -X POST localhost:8205/webhooks/leads -H 'content-type: application/json' -H "x-signature: sha256=$sig" -d "$body"
```

The dashboard API (`/api/...`) uses the session cookie and needs `X-CSRF-Token` on writes. Key endpoints:

- `GET /api/views/:name?sort=&dir=&page=&pageSize=&q=&f.<col>=<op><value>` (`format=csv` exports the view);
- `GET /api/dashboard/leads`;
- `GET /api/nurture/dashboard?region=`;
- `GET /api/email/campaigns`;
- `POST /api/jobs/run {kind}`;
- `POST /api/import/csv`;
- `PUT /api/settings/:key`.

## Testing

```bash
docker compose up -d postgres     # creates leadengine_test as well
npm test                          # node:test + supertest against real Postgres
npm run lint
```

There are **50 tests in 6 files**, and all of them pass. They run against a real Postgres database, which is reset between tests:

- **unit** (15): phone parsing, identity keys, course rules, dates, delays, score, cron, CSV parser, tokens.
- **ingestion** (10):
  - OTP flow (cooldown, attempts, expiry);
  - unverified start, then verify;
  - chatbot and popup family rules;
  - Meta forms (test leads, profiles, 14-day tag rule, each lead id once, "missing" re-add);
  - signed push idempotency and bad signatures;
  - CSV import twice.
- **dedupe** (8): email-or-phone union, `+91` / `0` / bare numbers, highest stage, 14-day merge window, unverified hidden after verify, attendance by name, call-queue priorities, engine re-enquiry.
- **suppression and caps** (10):
  - bounce, then never emailed again, checked at send time;
  - unsubscribe GET/POST;
  - signed clicks;
  - STOP handling;
  - WhatsApp caps (window, +1, 20 h, expiry) and 20 per run;
  - nurture once per address;
  - the tracker counts a refused send as sent + bounced.
- **api** (7): health and readiness, login cookie flags, roles and CSRF, drip and quiet hours, view filters, sort whitelist and CSV formula escaping, CAPI rules and hashing, CRM push idempotency.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint and the tests with a `postgres:16` service, then builds the Docker image.

## Load test

```bash
docker compose up --build -d     # then
npm run loadtest                 # autocannon, 50 connections, 20 s per phase
```

[`scripts/loadtest.js`](scripts/loadtest.js) sends HMAC-signed leads to `POST /webhooks/leads`. Each request goes through signature check, zod validation and a staged upsert. Phase 1 sends unique leads, and phase 2 replays the same ids to measure the idempotent path.

Measured on a Windows 11 laptop: Docker Desktop with 4 vCPU and 2 GB, which was **shared with 7 other projects' stacks (about 30 containers)** during the run. The app, the worker (which processed the new leads during the run) and Postgres were all in that VM. There was 1 app process, `DB_POOL_MAX=10`, 50 connections and 20 s per phase:

| Phase | Requests | Throughput | p50 | p97.5 | p99 | Errors / non-2xx |
|---|---|---|---|---|---|---|
| Unique signed leads (insert + nudge the sync job) | 2,599 | **130 req/s** | 284 ms | 1,337 ms | 1,524 ms | 0 / 0 |
| Replayed duplicates (idempotent path) | 5,749 | **287 req/s** | 146 ms | 493 ms | 565 ms | 0 / 0 |

After both phases, `select count(*), count(distinct external_id)` returned **2,649 / 2,649**. Every lead was stored exactly once, even though phase 2 sent 5,749 replays of the same ids.

One finding from the first run: unique leads ran at 51 req/s with a p99 of 6.4 s. Every request was nudging the `sync-sources` job through `INSERT … ON CONFLICT` on a partial unique index, so 50 concurrent requests queued on the same index entry. Adding a plain read first (skip the insert if a job is already queued) gave **2.5× the throughput and a 4× lower p99**. On a dedicated host, throughput is bounded by Postgres commit latency. The app is stateless, so it scales horizontally behind the ALB.

## Deploying to AWS

This is a written guide. Nothing here is deployed.

1. **Network:** a VPC with two public subnets (ALB) and two private subnets (tasks, database), and NAT for outbound calls to Meta and WhatsApp.
2. **Database:** RDS for PostgreSQL 16, Multi-AZ, in the private subnets, with automated backups and PITR. Set the parameter group `rds.force_ssl=1`. Size: `db.t4g.medium` covers this workload with a lot of room. Connection count is roughly (app tasks × `DB_POOL_MAX`) + (worker tasks × `WORKER_CONCURRENCY` + 2). Put RDS Proxy in front if tasks scale out a lot.
3. **Secrets:** AWS Secrets Manager holds `DATABASE_URL`, `SESSION_SECRET`, `TRACKING_SECRET`, `WEBHOOK_SECRET`, `META_*`, `WHATSAPP_*`, the SMTP credentials and `CRM_WEBHOOK_SECRET`. ECS injects them through the task definition's `secrets`. The brand file is baked into the image or mounted from S3 or EFS.
4. **Image:** push the Dockerfile image to ECR. It runs as a non-root user with tini as PID 1, and has a `HEALTHCHECK`.
5. **ECS Fargate, two services from the same image:**
   - **app:** `node src/server.js`, 2 or more tasks behind an **ALB**. Target group health check on `/readyz`, deregistration delay 30 s (the server drains in under 20 s on SIGTERM). Set `COOKIE_SECURE=true` and `PUBLIC_BASE_URL=https://…`, and add an ACM certificate on the HTTPS listener. Autoscale on CPU or ALB request count.
   - **worker:** `node src/worker/index.js`, 1 or more tasks with no load balancer. Several workers are safe because of `SKIP LOCKED` and advisory locks.
   - **migrations:** a one-off ECS task `node src/db/migrate.js` run before each deploy, for example as a pipeline step. It takes an advisory lock.
6. **Email:** Amazon SES with SMTP credentials in `SMTP_*`, a verified domain with DKIM, SPF and DMARC, and a configuration set. Route SES bounce and complaint notifications through SNS, then to a small Lambda or an HTTPS subscription, then to `POST /webhooks/email-events`. These events feed the "bounced once" list.
7. **Schedules:** the worker's own cron table is enough. To keep workers at zero when idle, use **EventBridge Scheduler** instead to start an ECS `RunTask` per schedule (for example `node -e "…runJob('leads-clean')"`) and set the worker service to 0 tasks. Both modes use the same handlers.
8. **Webhooks:** point Meta's lead-ads and WhatsApp webhooks at `https://<alb-domain>/webhooks/meta/leadgen` and `/webhooks/whatsapp`, with `META_APP_SECRET` and `META_VERIFY_TOKEN` set. Put AWS WAF on the ALB with rate-based rules for `/api/public/*`.
9. **Observability:** pino JSON logs go to CloudWatch Logs through `awslogs`, and the request id is in every line and response. Set CloudWatch alarms on ALB 5xx, target health, RDS CPU and connections, and the count of dead jobs (`select count(*) from jobs where status='dead'`).
10. **Backups:** set `BACKUP_DIR` to an EFS mount, or replace the nightly JSONL job with RDS snapshots plus an S3 export.

## Roadmap

- Real Meta Graph mode: fetch the form name with the lead (profile routing uses it; the mock supplies it today).
- SES event webhook adapter (SNS signature verification) packaged in the repo.
- A visual editor for sequences and nurture emails, which are seed/SQL-managed today.
- Partitioning `messages` and `email_events` by month once they pass about 50M rows, plus materialised daily rollups for the tracker.
- OpenTelemetry traces across the app and worker.
- Multi-tenant mode: a `tenant_id` on every table and one brand file per tenant.

## License

MIT © Kartik Kuhar
