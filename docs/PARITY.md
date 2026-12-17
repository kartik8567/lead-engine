# Parity checklist: Apps Script original → lead-engine

This file lists every feature, rule and report found in the original Google Apps Script system, and where it
lives in this repository. It was written **before** the port started and each line was ticked only after the
rule was implemented and checked against the running app (see "How it was verified" at the bottom).

Sources read (all read-only): `LeadsToFinalDb.gs`, `MetaFormToFinalDb.gs`, `MetaCapiLeads.gs`, `LeadsClean.gs`,
`LeadGuard.gs`, `EmailBounceGuard.gs`, `StopRequests.gs`, `Nurture.gs`, `NurtureEmails.gs`, `NurtureWA.gs`,
`EmailTracking.gs`, plus the shared helpers they call: the follow-up engine + OTP backend
(`website-backends/*-leadguard.gs`: `enrolLead_`, `priorLead_`, `scoreLead_`, `processDue_`, `handleInbound_`,
`handleSendOtp_`, `handleVerifyOtp_`, `handleWebinarStart_`, `confirmWebinarLead_`, `waNumber_`), and the
WhatsApp caps in `WaJourney.gs` (`jrSend_`). The Supabase mirror (`01_setup.sql`, `SupabaseMirror.gs`) gave the
sheet/tab names that became tables.

Sheet → table map: `Sheet1` → `lead_events` (raw log) · `followups` → `followups` · `messages` → `messages` ·
`inbox` → `inbox` · `sequences` → `sequences` · `courses` → `courses` · `events` → `webinars` ·
`meta_form_leads*` + chatbot/popup side sheets → `inbound_submissions` · `leads_to_db_log` / `meta_form_sync_log`
→ `inbound_submissions.result` · `leads_clean` / `people` / `call_queue` / `lead_dashboard` → tables of the same
name · `email_bounced` + Unsubscribed → `email_suppressions` · `stop_requests` → `stop_requests` ·
`nurture_nov26` / `nurture_sends` → `nurture_audience` / `nurture_sends` · `wa_nov26` → `wa_audience` ·
`email_plan` / `email_tracking` → views over `messages` + `email_events` · `capi_sends` → `capi_sends` ·
`lead_guard_log` → `guard_log` · `lead_rescue` → `lead_rescue`.

Legend: `[x]` ported and verified · `[~]` ported in adapted form (reason given) · `[ ]` not ported (see the
"Not ported, and why" section).

## A. Ingestion: every source into one raw log

| # | Rule (original) | Where now |
|---|---|---|
| A1 | [x] Website OTP **send**: valid email, tag must be in the allowed-tags list, 45 s cooldown per tag+email, 6-digit code, 10 min TTL, code emailed (`handleSendOtp_`) | `src/ingest/website.js` |
| A2 | [x] OTP **verify**: 6 digits required, expired → "request a new one", max 5 attempts, "N attempts left", success appends the raw row with name, phone, country code, IP, city, region, country, course, course code and attribution fields (`handleVerifyOtp_`) | `src/ingest/website.js` |
| A3 | [x] Webinar sign-up **started** (no code yet): row tagged `<tag>-unverified`; email or phone required; a 12-digit number starting 91 with no code becomes cc 91; phone kept only if 6–14 digits; one row per tag + email/phone per 30 min; a form may not send `-unverified` itself (`handleWebinarStart_`) | `src/ingest/website.js` |
| A4 | [x] Chatbot leads: "Student support" chats skipped; tag `chatbot-callback` / `chatbot-lead` / `chatbot-contact` by type; IP + city + country parsed from the chat notes; course code from "interested in", else from the page path; placement `chatbot · <type> · call <best time>`; UTM read from the page URL (`fbclid` → facebook) (`ltdbChatbotLeads_`) | `src/ingest/sources.js` |
| A5 | [x] Chatbot conversations: a returning visitor with a saved phone whose session has no lead row → `chatbot-chat`, placement `returning chat (N messages)` (`ltdbConversationLeads_`) | `src/ingest/sources.js` |
| A6 | [x] Website popup leads: `popup-blog` for guide/blog/article pages, else `popup-<page type>`; month-first dates; UTM + first-touch + pages viewed + visits + device copied; placement `popup · <hook>` (`ltdbPopupLeads_`) | `src/ingest/sources.js` |
| A7 | [x] One row per person **per source family** (chatbot, popup): a person already in the raw log with that family is never added again from it; repeats inside the same batch are de-duped; people from other families ARE added once | `src/ingest/sync.js` |
| A8 | [x] Held back: a person whose latest follow-up (enrolled in the last 14 days) is `unverified` is held, re-checked every run, added once the status changes (`ltdbUnverifiedPeople_`) | `src/ingest/sync.js` |
| A9 | [x] Test rows skipped (`test/testing/eval` in name, team domain, `test` in the email local part); CRM "Exclude from CRM" list (email or phone) skipped (`ltdbIsTest_`, `ltdbExclusions_`) | `src/lib/identity.js`, `exclusions` table |
| A10 | [~] Ad lead forms: Meta test leads / "dummy data" / `@meta.com` / team skipped with a reason; no email and no phone skipped; exclusion list; per-form **profile routing** (match + also + not regex over form, campaign, ad set and ad name → tag, course, code, campaign, content, label), default profile = webinar tag; skipped if the person already has that tag in the raw log in the last 14 days; repeats inside the batch de-duped; each lead id handled exactly once; UTM source instagram/facebook by `is_organic`, medium organic/paid, term = ad name, page `meta-instant-form`; placement `instant form · <label> · <platform> · <answers>`; every question field ending in `?` is an answer (`mftdRun_`, `mftdProfile_`) | `src/ingest/sync.js`, `config/brand.json` → `adFormProfiles` |
| A11 | [x] "Missing" check: a lead logged as added in the last 13 days that is no longer in the raw log is added again **once** and an alert is sent (`mftdMissing_`) | `src/ingest/sync.js` |
| A12 | [x] Phone parsing: `+cc number`, bare 10 digits → 91, 12 digits starting `91[6-9]` → 91, two-digit country-code list, `1`/`7`, else three digits; Meta's `p:+…` prefix (`ltdbPhone_`, `mftdPhone_`) | `src/lib/phone.js` |
| A13 | [x] Country from ISO code, else from the dial code (`ltdbCountry_`) | `src/lib/phone.js` |
| A14 | [x] Course code from free text or a page path, ordered rules, first match wins (`ltdbCourseCode_`) | `src/lib/course.js` + `config/brand.json` → `courseRules` |
| A15 | [x] Dates: day-first (chatbot) vs month-first (popup) text in the business time zone; ISO with offset (Meta) (`ltdbDate_`, `mftdDate_`) | `src/lib/dates.js` |
| A16 | [x] Identity keys: lower-case valid email and the last 10 phone digits (7+ digits) (`ltdbIds_`) | `src/lib/identity.js` |
| A17 | [x] Lead pushed in from any other tool (`?action=lead`, `pushLead_`) | `POST /webhooks/leads` |
| A18 | [~] Sync logs: what was added / skipped / held and why (`leads_to_db_log`, `meta_form_sync_log`) | `inbound_submissions.status/result`, page **Sync & jobs → Sync log** |
| A19 | [x] CSV import (product requirement for this rebuild; goes through the same rules as every other source) | `src/ingest/csv.js`, page **Settings → Import CSV** |
| A20 | [x] WhatsApp opt-in: an inbound WhatsApp from an unknown number becomes a `whatsapp-direct` lead (the tag LeadsClean already handles) | `src/engine/inbound.js` (`handleInbound`) |

## B. LeadGuard: nothing is silently dropped

| # | Rule (original) | Where now |
|---|---|---|
| B1 | [x] A lead write must be **proven**: append, read back, retry, else report "not saved" so the caller retries (`lgAppendRow_`, `dtSafeAppend_`) | `src/ingest/rawlog.js` (insert … RETURNING inside a transaction; failure → rescue) |
| B2 | [x] Rescue: rows a writer could not save are parked and moved into the raw log every 5 min; same email + tag within 15 min = "already there"; result written back on the parked row; alert on rescue (`lgRescue_`) | `lead_rescue` table, job `lead-guard` |
| B3 | [~] Watch: the raw log lost rows → alert (`lgWatch_`) | DB trigger blocks DELETE/UPDATE on `lead_events` + row-count watch in job `lead-guard` |
| B4 | [~] Nightly backup between 2 and 4 AM, one copy per day, 14 kept (`lgBackupIfDue_`, `lgBackupNow`) | job `backup` (cron `30 2 * * *`), `BACKUP_DIR` |
| B5 | [x] Alerts emailed to the team, at most once an hour per kind, every repair/rescue logged (`lgAlert_`, `lgLog_`) | `src/lib/alerts.js`, `guard_log` table, page **Sync & jobs → Sync log** |

## C. Follow-up engine (the "DB engine" every script above feeds)

| # | Rule (original) | Where now |
|---|---|---|
| C1 | [x] Every new raw-log row is enrolled in `followups`; `lead_id` = hash(created, email, tag, phone) so a re-run never enrols twice (`ingestNewLeads_`, `enrolLead_`) | `src/engine/enrol.js` |
| C2 | [x] Course from the Course Code column first, else from the tag's aliases (prefix stripped); sequence by tag rules (exact name, syllabus, webinar, quiz, demo, signup, default) (`courseFor_`, `courseByCode_`, `sequenceFor_`) | `src/engine/enrol.js` |
| C3 | [x] Same person (email or WhatsApp number) again within **14 days** = re-enquiry, not a new drip: repeats + 1, note "came back", re-score with the repeat bonus, HOT alert; a **different** course switches the drip and restarts at step 1 (only if active/done/blank); the same course is only noted; done/stopped → replied (`priorLead_`) | `src/engine/enrol.js` |
| C4 | [x] Unverified starts: follow-up parked as `unverified`, nothing is sent, team alerted; another unverified start is only noted; a verified row for an unverified person **confirms** the same follow-up and starts the sequence (`confirmWebinarLead_`) | `src/engine/enrol.js` |
| C5 | [x] No email and no WhatsApp number → status `no_channel` | `src/engine/enrol.js` |
| C6 | [x] Lead score 0–100 (tag points, named course, quiz answers, country tiers, pages viewed, visits, paid medium, repeat bonus) → HOT ≥ 60, WARM ≥ 35, else COLD; one-line attribution (`scoreLead_`, `attributionSummary_`) | `src/engine/score.js` |
| C7 | [x] Sending: quiet hours 21:00–09:00 business time (messages wait, never skip), at most **40 sends per run**, oldest due first, an event reminder more than 1 h late is skipped, a failed step is logged and consumed (never retried forever) (`processDue_`, `sendStep_`) | `src/engine/drip.js` |
| C8 | [x] Delays `0h` / `24h` / `3d` / `event-24h` / `event+2h`; event-relative steps with no usable event are skipped (`parseDelay_`, `dueFor_`, `advance_`) | `src/engine/drip.js` |
| C9 | [x] Channels `email` / `whatsapp` / `both`; WhatsApp modes `off` / `link` (team gets a one-tap wa.me link by email) / `api` (`sendStep_`) | `src/engine/drip.js` |
| C10 | [x] Inbound reply stops the drip (`replied`), a STOP word opts out (`opted_out`), team alerted (`handleInbound_`) | `src/engine/inbound.js` |
| C11 | [x] Team alerts: new lead (HOT first), unverified start, seat confirmed, came back | `src/engine/enrol.js` → `alerts` |
| C12 | [x] Pause / resume everything (`pauseAll`, `resumeAll`) | settings flag `engine_paused` |
| C13 | [x] WhatsApp number = dial code (from the cc column, else the country, else 91 for 10 digits) + number, leading zeros dropped, 10–15 digits (`waNumber_`, `DIAL`) | `src/lib/phone.js` |

## D. LeadsClean: leads_clean, people, call_queue, lead_dashboard

| # | Rule (original) | Where now |
|---|---|---|
| D1 | [x] The raw log is never modified; the four tables are rebuilt every 15 min | job `leads-clean`, `src/clean/leadsClean.js` |
| D2 | [x] Left out: blank (no email, no phone, bad date), team/test, junk email with no phone (`.con`, `@gnail.`, `@gmial.`, `@example.com`…, `abc@`); junk email kept as "other email" when a phone exists | `src/clean/leadsClean.js` |
| D3 | [x] Action = tag without `-unverified` (+ course code for 1:1 bookings, + next webinar date for dated webinar series) with the original labels (`lcAction_`) | `src/clean/leadsClean.js` |
| D4 | [x] Same action again within **14 days** = one row with first/last time and "times"; later = a new row; dated webinar sign-ups always merge per date | `src/clean/leadsClean.js` |
| D5 | [x] Verified row exists for an action → its `-unverified` rows are hidden; only unverified → kept as "code not entered" | `src/clean/leadsClean.js` |
| D6 | [x] People: union-find over email **or** last-10 phone (8+ digits) → one person; name = latest real name; phone = latest phone; other emails listed | `src/clean/leadsClean.js` |
| D7 | [x] Stage, highest reached wins: 7 Bought · 6 Attended a webinar · 5 Booked a 1:1 call · 4 Registered for a webinar · 3 Engaged · 1 Started, code not entered | `src/clean/leadsClean.js` |
| D8 | [x] Attended = email in an attendee list, or name match (2+ word names exactly / as prefix; single names only for people registered for a past webinar), minus a keep-out list; Bought = customer list or follow-up `converted_at` | `src/clean/leadsClean.js` |
| D9 | [x] Do not contact: "said STOP" (stop list or follow-up status) else "unsubscribed / bounced" | `src/clean/leadsClean.js` |
| D10 | [x] Call queue: not bought, not DNC, has a phone; P1 phone-only chatbot/WhatsApp lead; started but never entered the code within 30 days → P1 demo / P2 webinar / P3 other; P3 phone-only; sorted by priority then most recent | `src/clean/leadsClean.js` |
| D11 | [x] Columns exactly as the tabs: leads_clean (15), people (20), call_queue (11) | migration `002_features.sql` |
| D12 | [x] lead_dashboard: people by stage (people, new 7 d, new 30 d, DNC) + total; people by action (verified, code-not-entered-only, active 7 d); data-quality block (raw rows, clean rows, people, unverified hidden/kept, repeats merged, merged by phone, phone-only, team/test, junk, blank, call queue) | page **Lead dashboard** |

## E. Suppression

| # | Rule (original) | Where now |
|---|---|---|
| E1 | [x] **Bounced once = never emailed again**: hard bounce, soft bounce, invalid, blocked and spam events from the last 30 days are added to a permanent list; code only ever adds; swept every 30 min and refreshed before any sender uses it if older than 30 min; audiences marked send = no, reason "bounced" (`bgSweep`, `bgMaybeSweep_`, `bgMarkAudiences_`) | `src/suppression/bounces.js`, job `bounce-sweep` |
| E2 | [x] Suppression is checked **at send time** by every email sender (drip, nurture, alerts excluded) (`nurtSuppressed_`) | `src/providers/mailer.js` → `sendTracked()` |
| E3 | [x] Unsubscribe: signed link, shared "Unsubscribed" list | `GET/POST /u/:token`, `email_suppressions` reason `unsubscribed` |
| E4 | [x] STOP requests, hourly: opt-out regex over WhatsApp replies; number (last 10) → emails via raw log + follow-ups; follow-ups → `stopped` (unless stopped/converted) with a note; audiences send = no; WhatsApp excluded list "Said STOP"; one log row per person the first time (`stopRequestsTick`) | `src/suppression/stopRequests.js`, job `stop-requests` |
| E5 | [x] Letting one person back in = deleting their row by hand | admin-only `DELETE /api/suppressions/:email` (audited) |

## F. Nurture drip: scheduled emails

| # | Rule (original) | Where now |
|---|---|---|
| F1 | [x] Emails grouped in sets (W webinar, C new batch, M missed); one send moment per **region** (India + every non-US lead 10:30 IST; US 10:00 New York on the same date) with fixed-moment overrides (`nurtTimes_`, `NURT_FIXED`) | `src/nurture/schedule.js` |
| F2 | [x] Audience = follow-ups, one row per valid email; skipped with a reason: skip list, test inbox, status unverified / stopped / converted, `converted_at` set; rebuilt when older than 1 h (`nurtureBuildAudience`) | `src/nurture/audience.js` |
| F3 | [x] Tick every 15 min: an email goes when its send moment passed **less than 24 h ago**; per region; never twice to the same address (`email_id|email`); suppressed skipped; webinar set skipped for people who already attended; the recap waits until the attendee list exists and skips people who joined live (`nurtureTick_`) | `src/nurture/tick.js` |
| F4 | [x] Provider 5xx → `retry` and stop that email until the next tick; other errors → `failed`; every attempt logged with region (`nurture_sends`) | `src/nurture/tick.js` |
| F5 | [x] Time budget per tick (270 s) and trickle delay between sends | `NURTURE_TICK_BUDGET_MS`, `NURTURE_TRICKLE_MS` |
| F6 | [x] Per-lead personalisation: course from `course_code` (fallback = main course), `<!--IF:MAIN-->` blocks, `subject_other` for other courses, course tokens, first-name rules, unsubscribe link, plain-text part, `.ics` invite on pre-event webinar emails, sender name per set, reply-to, region tag (`nurtSendOne_`, `nurtPersonalize_`, `nurtFirstName_`, `nurtText_`, `nurtIcs_`, `nurtSender_`) | `src/nurture/render.js` |
| F7 | [x] Nothing sends unless GO = yes and PAUSED is not yes (`NURT_GO`, `NURT_PAUSED`) | settings flags, page **Settings** |
| F8 | [x] Test sends go to the test inbox only, subject `[TEST <id>]` (`nurtureSendTests`) | `POST /api/nurture/test` |
| F9 | [x] Dashboard per region: #, set, send time (local), subject, status (scheduled / sending / sent / missed / paused / off), target, sent, delivered, opened, open %, clicked, click %, unsub, bounced/failed, spam + totals (`nurtDashboardFor_`) | page **Nurture** |
| F10 | [x] Opens and clicks per mailbox provider for one email (`nurtureDomainReport`) | page **Nurture** → provider report |

## G. Nurture drip: WhatsApp

| # | Rule (original) | Where now |
|---|---|---|
| G1 | [x] List: one row per number (11+ digits); segments `home` (home dial code), `us_registrant` (+1 and a webinar tag), `us_other`, `other`; skip list / status skips; "not a valid home mobile"; "+home code but form came from <country>"; same number twice keeps the best segment; attended flag; send stamps survive a rebuild (`nurtureWaBuildLists`) | `src/nurture/waAudience.js` |
| G2 | [x] Templates per segment, webinar templates skipped for attendees, image header, body params, optional copy-code button (`NURT_WA_TEMPLATES`, `nurtWaPost_`) | `config/brand.json` → `waTemplates`, `src/nurture/waSend.js` |
| G3 | [x] DRY RUN ("would send") unless WA GO = yes; one stamp per template per number; pacing between sends (`nurtWaSendTemplate_`) | `src/nurture/waSend.js` |
| G4 | [x] Marketing templates never go to +1 numbers (utility only) | `src/nurture/waSend.js` |
| G5 | [x] Template test goes to the test number only (`nurtureWaTemplateTest`) | `POST /api/whatsapp/test` |
| G6 | [x] WhatsApp caps (`jrSend_`): at most **1 marketing message per person per 20 h**, only 09:30–21:00 business time, max 20 per tick, a queued message expires after its max age, never to STOP / paid numbers | `src/providers/whatsapp.js` → `capCheck()` / `sendWhatsApp()`; 20 per run in `src/engine/drip.js` |

## H. Email tracking dashboard

| # | Rule (original) | Where now |
|---|---|---|
| H1 | [x] email_plan: every journey email in order (key, journey, step, email, when it goes) with sent / delivered / opened / clicked / bounced (`ET_PLAN`) | page **Email tracker → Plan** |
| H2 | [x] email_tracking: one row per email sent (key, journey, step, email, name, address, country, sent at, status Bounced > Clicked > Opened > Delivered > Sent, delivered, opened, clicked, bounced, first open, first click, opens, clicks); team/test addresses left out (`etRun_`) | page **Email tracker → Recipients** |
| H3 | [~] Refreshed every 10 min (`etTick`) | live SQL views: always current |
| H4 | [x] Per campaign and per day: sent, delivered, opened, clicked, bounced, unsubscribed, replies (the tracker dashboard built on these tabs) | page **Email tracker → By campaign / By day** |
| H5 | [~] Opens and clicks recorded (the email provider did this for the original) | open pixel `/t/o/:id.gif`, signed click redirect `/t/c/:id` |

## I. Conversions to the ads platform (Meta CAPI)

| # | Rule (original) | Where now |
|---|---|---|
| I1 | [x] Only raw-log rows since the start date, UTM source facebook/instagram/fb/ig, confirmed (not `-unverified`) webinar or book-demo tags, not instant-form leads, not `leadform_thanks`, not the home country (pixel already counts it), under 7 days old, valid email (`capiCollect_`) | `src/capi/capi.js` |
| I2 | [x] `event_id` = prefix + sha256(email \| tag) (32 hex): one event per person per tag, logged so nothing is sent twice; max 50 per run; marked sent only on success (`capiRun_`) | `src/capi/capi.js`, `capi_sends` |
| I3 | [x] SHA-256 hashed email, phone (with country code), first name, city, country ISO; IP sent as is; event source URL from the landing page; custom data; optional test event code; logs never contain personal data | `src/capi/capi.js` |
| I4 | [x] On/off flag + campaign end date; preview counts by country · tag and skip reasons (`capiTick`, `capiPreview`) | settings flag `capi_go`, `GET /api/capi/preview` |

## J. Outbound CRM webhook

| # | Rule | Where now |
|---|---|---|
| J1 | [~] Call-queue people are pushed to a CRM (the original's Sales CRM sync read the DB); signed body, retries with back-off, one push per person + reason | `src/crm/push.js`, job `crm-push` |

## K. Production platform (new, required by this rebuild)

| # | Item | Where |
|---|---|---|
| K1 | [x] Env validated at startup (zod) | `src/config/env.js` |
| K2 | [x] Users table, bcrypt, httpOnly session cookies, roles admin / manager / viewer, CSRF header | `src/http/auth.js` |
| K3 | [x] Webhook signature verification (Meta `X-Hub-Signature-256`, HMAC for other sources) | `src/http/signature.js` |
| K4 | [x] Input validation (zod), central error handler, pino logs with request ids, helmet, pagination | `src/http/` |
| K5 | [x] `/healthz`, `/readyz`, graceful shutdown (server + worker) | `src/server.js`, `src/worker/index.js` |
| K6 | [x] Idempotent ingestion (same event twice → stored once) | `inbound_submissions (source, external_id)` unique |
| K7 | [x] Worker with Postgres job table (`FOR UPDATE SKIP LOCKED`) + cron schedules | `src/worker/` |
| K8 | [x] Branding as a setting | `config/brand.json`, `config/assets/` |
| K9 | [x] Docker (multi-stage, non-root), compose, CI, tests, load test | repo root |

## Adapted items ([~]), why

- **A10**: the real Graph mode fetches field data but not the form name; profile routing works on the form name the mock (and a future Graph call) supplies. See the roadmap.
- **A18**: the two sync-log tabs are one table (`inbound_submissions` status + result) shown on one page.
- **B3**: Sheets could lose rows to a filter or a sort; Postgres cannot, so the watch is a DB trigger that refuses UPDATE/DELETE/TRUNCATE plus the original row-count check.
- **B4**: the spreadsheet copy is a gzip JSONL dump of the 8 lead tables in a repeatable-read snapshot (14 kept). In production RDS snapshots cover this too.
- **H3**: the 10-minute pull from the email provider is gone; the tracker views are live SQL over our own events.
- **H5**: opens and clicks are recorded by our own pixel and signed redirect instead of the provider's.
- **J1**: the original's sales CRM read the database directly; here call-queue people are pushed to a signed outbound webhook (mock CRM by default).

## Not ported, and why

| Original piece | Why not |
|---|---|
| LeadGuard Sheet1 filter repair, spare-row top-up, header watch | Sheets-only failure modes; a table has no filters, spare rows or movable headers. |
| Self-test functions (`*SelfTest`, `lgTest`) | Replaced by the 50 automated tests against real Postgres. |
| Workarounds for the 20-trigger limit (shared ticks, trigger re-installers) | Schedules are rows in a table; there is no limit. |
| The email provider's aggregated-report API pull | Our own events are the source of truth (H3, H5). |
| `nurtureTabTest` / lite variants / letter tests to a college inbox | One-off manual checks for one campaign; `POST /api/nurture/test` (F8) covers the purpose. |
| WhatsApp template creation and submission to Meta, `nurtureWaSetup` / `Diagnose`, freeform WA test | Account setup done once in Meta's UI; not part of the running product. |
| Account-specific country restriction on WhatsApp (one dial code blocked) | A rule for one WhatsApp account's status, not a product rule. Could be a brand.json list. |
| Shop abandoned-cart / purchase sync and the cart / signup / converted sequences | Payments and checkout were removed from the rebuild at the owner's request. A manual **Mark as customer** action (`POST /api/customers`) sets Bought and `converted`, which every rule that used purchases still reads. |
| Morning digest email, webinar attendance import script | Not in the listed source files; attendee CSV upload per webinar is provided instead (`POST /api/webinars/:id/attendees`). |
| Subject-line matching in EmailTracking | Every send now carries an explicit template key, so matching by subject is not needed. |

## How it was verified

1. **Automated tests** (50, `npm test`, real Postgres): each test name maps to rules above: ingestion A1-A20, dedupe D2-D10 + C3, suppression and caps E1-E4 + G6, nurture F3, CAPI I1-I3, CRM J1, platform K2-K6.
2. **Seeded run**: `docker compose up --build` from an empty volume replays 45 days of synthetic traffic through the real entry points (seed log: 3,896 raw rows → 3,078 clean rows, 2,388 people, 691 unverified hidden, 116 kept, 84 repeats merged, 37 merged by phone, 193 in the call queue, 27k messages, 186 suppressed addresses, 173 STOP requests, 7 CAPI events, 193 CRM pushes).
3. **Walk-through of the running app**: every page (lead dashboard, raw log, leads_clean, people, call queue, follow-ups, email tracker by campaign / by day / plan / recipients, nurture per region + provider report, WhatsApp, suppression, sync log, LeadGuard, CAPI, CRM push, jobs, schedules, settings, import, webinars, users, audit) was opened and checked against the rules; the worker ran every schedule for a day with all jobs `done` (see the screenshots in `docs/screenshots/`).
