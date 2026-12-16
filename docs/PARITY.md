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
| A1 | [ ] Website OTP **send**: valid email, tag must be in the allowed-tags list, 45 s cooldown per tag+email, 6-digit code, 10 min TTL, code emailed (`handleSendOtp_`) | `src/ingest/website.js` |
| A2 | [ ] OTP **verify**: 6 digits required, expired → "request a new one", max 5 attempts, "N attempts left", success appends the raw row with name, phone, country code, IP, city, region, country, course, course code and attribution fields (`handleVerifyOtp_`) | `src/ingest/website.js` |
| A3 | [ ] Webinar sign-up **started** (no code yet): row tagged `<tag>-unverified`; email or phone required; a 12-digit number starting 91 with no code becomes cc 91; phone kept only if 6–14 digits; one row per tag + email/phone per 30 min; a form may not send `-unverified` itself (`handleWebinarStart_`) | `src/ingest/website.js` |
| A4 | [ ] Chatbot leads: "Student support" chats skipped; tag `chatbot-callback` / `chatbot-lead` / `chatbot-contact` by type; IP + city + country parsed from the chat notes; course code from "interested in", else from the page path; placement `chatbot · <type> · call <best time>`; UTM read from the page URL (`fbclid` → facebook) (`ltdbChatbotLeads_`) | `src/ingest/sources.js` |
| A5 | [ ] Chatbot conversations: a returning visitor with a saved phone whose session has no lead row → `chatbot-chat`, placement `returning chat (N messages)` (`ltdbConversationLeads_`) | `src/ingest/sources.js` |
| A6 | [ ] Website popup leads: `popup-blog` for guide/blog/article pages, else `popup-<page type>`; month-first dates; UTM + first-touch + pages viewed + visits + device copied; placement `popup · <hook>` (`ltdbPopupLeads_`) | `src/ingest/sources.js` |
| A7 | [ ] One row per person **per source family** (chatbot, popup): a person already in the raw log with that family is never added again from it; repeats inside the same batch are de-duped; people from other families ARE added once | `src/ingest/sync.js` |
| A8 | [ ] Held back: a person whose latest follow-up (enrolled in the last 14 days) is `unverified` is held, re-checked every run, added once the status changes (`ltdbUnverifiedPeople_`) | `src/ingest/sync.js` |
| A9 | [ ] Test rows skipped (`test/testing/eval` in name, team domain, `test` in the email local part); CRM "Exclude from CRM" list (email or phone) skipped (`ltdbIsTest_`, `ltdbExclusions_`) | `src/lib/identity.js`, `exclusions` table |
| A10 | [ ] Ad lead forms: Meta test leads / "dummy data" / `@meta.com` / team skipped with a reason; no email and no phone skipped; exclusion list; per-form **profile routing** (match + also + not regex over form, campaign, ad set and ad name → tag, course, code, campaign, content, label), default profile = webinar tag; skipped if the person already has that tag in the raw log in the last 14 days; repeats inside the batch de-duped; each lead id handled exactly once; UTM source instagram/facebook by `is_organic`, medium organic/paid, term = ad name, page `meta-instant-form`; placement `instant form · <label> · <platform> · <answers>`; every question field ending in `?` is an answer (`mftdRun_`, `mftdProfile_`) | `src/ingest/sync.js`, `config/brand.json` → `adFormProfiles` |
| A11 | [ ] "Missing" check: a lead logged as added in the last 13 days that is no longer in the raw log is added again **once** and an alert is sent (`mftdMissing_`) | `src/ingest/sync.js` |
| A12 | [ ] Phone parsing: `+cc number`, bare 10 digits → 91, 12 digits starting `91[6-9]` → 91, two-digit country-code list, `1`/`7`, else three digits; Meta's `p:+…` prefix (`ltdbPhone_`, `mftdPhone_`) | `src/lib/phone.js` |
| A13 | [ ] Country from ISO code, else from the dial code (`ltdbCountry_`) | `src/lib/phone.js` |
| A14 | [ ] Course code from free text or a page path, ordered rules, first match wins (`ltdbCourseCode_`) | `src/lib/course.js` + `config/brand.json` → `courseRules` |
| A15 | [ ] Dates: day-first (chatbot) vs month-first (popup) text in the business time zone; ISO with offset (Meta) (`ltdbDate_`, `mftdDate_`) | `src/lib/dates.js` |
| A16 | [ ] Identity keys: lower-case valid email and the last 10 phone digits (7+ digits) (`ltdbIds_`) | `src/lib/identity.js` |
| A17 | [ ] Lead pushed in from any other tool (`?action=lead`, `pushLead_`) | `POST /webhooks/leads` |
| A18 | [ ] Sync logs: what was added / skipped / held and why (`leads_to_db_log`, `meta_form_sync_log`) | `inbound_submissions.status/result`, page **Sync log** |
| A19 | [ ] CSV import (product requirement for this rebuild; goes through the same rules as every other source) | `src/ingest/csv.js`, page **Import** |
| A20 | [ ] WhatsApp opt-in: an inbound WhatsApp from an unknown number becomes a `whatsapp-direct` lead (the tag LeadsClean already handles) | `src/ingest/whatsapp.js` |

## B. LeadGuard: nothing is silently dropped

| # | Rule (original) | Where now |
|---|---|---|
| B1 | [ ] A lead write must be **proven**: append, read back, retry, else report "not saved" so the caller retries (`lgAppendRow_`, `dtSafeAppend_`) | `src/ingest/rawlog.js` (insert … RETURNING inside a transaction; failure → rescue) |
| B2 | [ ] Rescue: rows a writer could not save are parked and moved into the raw log every 5 min; same email + tag within 15 min = "already there"; result written back on the parked row; alert on rescue (`lgRescue_`) | `lead_rescue` table, job `lead-guard` |
| B3 | [ ] Watch: the raw log lost rows → alert (`lgWatch_`) | DB trigger blocks DELETE/UPDATE on `lead_events` + row-count watch in job `lead-guard` |
| B4 | [ ] Nightly backup between 2 and 4 AM, one copy per day, 14 kept (`lgBackupIfDue_`, `lgBackupNow`) | job `backup` (cron `30 2 * * *`), `BACKUP_DIR` |
| B5 | [ ] Alerts emailed to the team, at most once an hour per kind, every repair/rescue logged (`lgAlert_`, `lgLog_`) | `src/lib/alerts.js`, `guard_log` table, page **Sync log** |

## C. Follow-up engine (the "DB engine" every script above feeds)

| # | Rule (original) | Where now |
|---|---|---|
| C1 | [ ] Every new raw-log row is enrolled in `followups`; `lead_id` = hash(created, email, tag, phone) so a re-run never enrols twice (`ingestNewLeads_`, `enrolLead_`) | `src/engine/enrol.js` |
| C2 | [ ] Course from the Course Code column first, else from the tag's aliases (prefix stripped); sequence by tag rules (exact name, syllabus, webinar, quiz, demo, signup, default) (`courseFor_`, `courseByCode_`, `sequenceFor_`) | `src/engine/enrol.js` |
| C3 | [ ] Same person (email or WhatsApp number) again within **14 days** = re-enquiry, not a new drip: repeats + 1, note "came back", re-score with the repeat bonus, HOT alert; a **different** course switches the drip and restarts at step 1 (only if active/done/blank); the same course is only noted; done/stopped → replied (`priorLead_`) | `src/engine/enrol.js` |
| C4 | [ ] Unverified starts: follow-up parked as `unverified`, nothing is sent, team alerted; another unverified start is only noted; a verified row for an unverified person **confirms** the same follow-up and starts the sequence (`confirmWebinarLead_`) | `src/engine/enrol.js` |
| C5 | [ ] No email and no WhatsApp number → status `no_channel` | `src/engine/enrol.js` |
| C6 | [ ] Lead score 0–100 (tag points, named course, quiz answers, country tiers, pages viewed, visits, paid medium, repeat bonus) → HOT ≥ 60, WARM ≥ 35, else COLD; one-line attribution (`scoreLead_`, `attributionSummary_`) | `src/engine/score.js` |
| C7 | [ ] Sending: quiet hours 21:00–09:00 business time (messages wait, never skip), at most **40 sends per run**, oldest due first, an event reminder more than 1 h late is skipped, a failed step is logged and consumed (never retried forever) (`processDue_`, `sendStep_`) | `src/engine/drip.js` |
| C8 | [ ] Delays `0h` / `24h` / `3d` / `event-24h` / `event+2h`; event-relative steps with no usable event are skipped (`parseDelay_`, `dueFor_`, `advance_`) | `src/engine/drip.js` |
| C9 | [ ] Channels `email` / `whatsapp` / `both`; WhatsApp modes `off` / `link` (team gets a one-tap wa.me link by email) / `api` (`sendStep_`) | `src/engine/drip.js` |
| C10 | [ ] Inbound reply stops the drip (`replied`), a STOP word opts out (`opted_out`), team alerted (`handleInbound_`) | `src/engine/inbound.js` |
| C11 | [ ] Team alerts: new lead (HOT first), unverified start, seat confirmed, came back | `src/engine/enrol.js` → `alerts` |
| C12 | [ ] Pause / resume everything (`pauseAll`, `resumeAll`) | settings flag `engine_paused` |
| C13 | [ ] WhatsApp number = dial code (from the cc column, else the country, else 91 for 10 digits) + number, leading zeros dropped, 10–15 digits (`waNumber_`, `DIAL`) | `src/lib/phone.js` |

## D. LeadsClean: leads_clean, people, call_queue, lead_dashboard

| # | Rule (original) | Where now |
|---|---|---|
| D1 | [ ] The raw log is never modified; the four tables are rebuilt every 15 min | job `leads-clean`, `src/clean/leadsClean.js` |
| D2 | [ ] Left out: blank (no email, no phone, bad date), team/test, junk email with no phone (`.con`, `@gnail.`, `@gmial.`, `@example.com`…, `abc@`); junk email kept as "other email" when a phone exists | `src/clean/leadsClean.js` |
| D3 | [ ] Action = tag without `-unverified` (+ course code for 1:1 bookings, + next webinar date for dated webinar series) with the original labels (`lcAction_`) | `src/clean/leadsClean.js` |
| D4 | [ ] Same action again within **14 days** = one row with first/last time and "times"; later = a new row; dated webinar sign-ups always merge per date | `src/clean/leadsClean.js` |
| D5 | [ ] Verified row exists for an action → its `-unverified` rows are hidden; only unverified → kept as "code not entered" | `src/clean/leadsClean.js` |
| D6 | [ ] People: union-find over email **or** last-10 phone (8+ digits) → one person; name = latest real name; phone = latest phone; other emails listed | `src/clean/leadsClean.js` |
| D7 | [ ] Stage, highest reached wins: 7 Bought · 6 Attended a webinar · 5 Booked a 1:1 call · 4 Registered for a webinar · 3 Engaged · 1 Started, code not entered | `src/clean/leadsClean.js` |
| D8 | [ ] Attended = email in an attendee list, or name match (2+ word names exactly / as prefix; single names only for people registered for a past webinar), minus a keep-out list; Bought = customer list or follow-up `converted_at` | `src/clean/leadsClean.js` |
| D9 | [ ] Do not contact: "said STOP" (stop list or follow-up status) else "unsubscribed / bounced" | `src/clean/leadsClean.js` |
| D10 | [ ] Call queue: not bought, not DNC, has a phone; P1 phone-only chatbot/WhatsApp lead; started but never entered the code within 30 days → P1 demo / P2 webinar / P3 other; P3 phone-only; sorted by priority then most recent | `src/clean/leadsClean.js` |
| D11 | [ ] Columns exactly as the tabs: leads_clean (15), people (20), call_queue (11) | migration `002_clean.sql` |
| D12 | [ ] lead_dashboard: people by stage (people, new 7 d, new 30 d, DNC) + total; people by action (verified, code-not-entered-only, active 7 d); data-quality block (raw rows, clean rows, people, unverified hidden/kept, repeats merged, merged by phone, phone-only, team/test, junk, blank, call queue) | page **Lead dashboard** |

## E. Suppression

| # | Rule (original) | Where now |
|---|---|---|
| E1 | [ ] **Bounced once = never emailed again**: hard bounce, soft bounce, invalid, blocked and spam events from the last 30 days are added to a permanent list; code only ever adds; swept every 30 min and refreshed before any sender uses it if older than 30 min; audiences marked send = no, reason "bounced" (`bgSweep`, `bgMaybeSweep_`, `bgMarkAudiences_`) | `src/suppression/bounces.js`, job `bounce-sweep` |
| E2 | [ ] Suppression is checked **at send time** by every email sender (drip, nurture, alerts excluded) (`nurtSuppressed_`) | `src/providers/mailer.js` → `sendTracked()` |
| E3 | [ ] Unsubscribe: signed link, shared "Unsubscribed" list | `GET/POST /u/:token`, `email_suppressions` reason `unsubscribed` |
| E4 | [ ] STOP requests, hourly: opt-out regex over WhatsApp replies; number (last 10) → emails via raw log + follow-ups; follow-ups → `stopped` (unless stopped/converted) with a note; audiences send = no; WhatsApp excluded list "Said STOP"; one log row per person the first time (`stopRequestsTick`) | `src/suppression/stopRequests.js`, job `stop-requests` |
| E5 | [ ] Letting one person back in = deleting their row by hand | admin-only `DELETE /api/suppressions/:email` (audited) |

## F. Nurture drip: scheduled emails

| # | Rule (original) | Where now |
|---|---|---|
| F1 | [ ] Emails grouped in sets (W webinar, C new batch, M missed); one send moment per **region** (India + every non-US lead 10:30 IST; US 10:00 New York on the same date) with fixed-moment overrides (`nurtTimes_`, `NURT_FIXED`) | `src/nurture/schedule.js` |
| F2 | [ ] Audience = follow-ups, one row per valid email; skipped with a reason: skip list, test inbox, status unverified / stopped / converted, `converted_at` set; rebuilt when older than 1 h (`nurtureBuildAudience`) | `src/nurture/audience.js` |
| F3 | [ ] Tick every 15 min: an email goes when its send moment passed **less than 24 h ago**; per region; never twice to the same address (`email_id|email`); suppressed skipped; webinar set skipped for people who already attended; the recap waits until the attendee list exists and skips people who joined live (`nurtureTick_`) | `src/nurture/tick.js` |
| F4 | [ ] Provider 5xx → `retry` and stop that email until the next tick; other errors → `failed`; every attempt logged with region (`nurture_sends`) | `src/nurture/tick.js` |
| F5 | [ ] Time budget per tick (270 s) and trickle delay between sends | `NURTURE_TICK_BUDGET_MS`, `NURTURE_TRICKLE_MS` |
| F6 | [ ] Per-lead personalisation: course from `course_code` (fallback = main course), `<!--IF:MAIN-->` blocks, `subject_other` for other courses, course tokens, first-name rules, unsubscribe link, plain-text part, `.ics` invite on pre-event webinar emails, sender name per set, reply-to, region tag (`nurtSendOne_`, `nurtPersonalize_`, `nurtFirstName_`, `nurtText_`, `nurtIcs_`, `nurtSender_`) | `src/nurture/render.js` |
| F7 | [ ] Nothing sends unless GO = yes and PAUSED is not yes (`NURT_GO`, `NURT_PAUSED`) | settings flags, page **Settings** |
| F8 | [ ] Test sends go to the test inbox only, subject `[TEST <id>]` (`nurtureSendTests`) | `POST /api/nurture/test-send` |
| F9 | [ ] Dashboard per region: #, set, send time (local), subject, status (scheduled / sending / sent / missed / paused / off), target, sent, delivered, opened, open %, clicked, click %, unsub, bounced/failed, spam + totals (`nurtDashboardFor_`) | page **Nurture** |
| F10 | [ ] Opens and clicks per mailbox provider for one email (`nurtureDomainReport`) | page **Nurture** → provider report |

## G. Nurture drip: WhatsApp

| # | Rule (original) | Where now |
|---|---|---|
| G1 | [ ] List: one row per number (11+ digits); segments `home` (home dial code), `us_registrant` (+1 and a webinar tag), `us_other`, `other`; skip list / status skips; "not a valid home mobile"; "+home code but form came from <country>"; same number twice keeps the best segment; attended flag; send stamps survive a rebuild (`nurtureWaBuildLists`) | `src/nurture/waAudience.js` |
| G2 | [ ] Templates per segment, webinar templates skipped for attendees, image header, body params, optional copy-code button (`NURT_WA_TEMPLATES`, `nurtWaPost_`) | `config/brand.json` → `waTemplates`, `src/nurture/waSend.js` |
| G3 | [ ] DRY RUN ("would send") unless WA GO = yes; one stamp per template per number; pacing between sends (`nurtWaSendTemplate_`) | `src/nurture/waSend.js` |
| G4 | [ ] Marketing templates never go to +1 numbers (utility only) | `src/nurture/waSend.js` |
| G5 | [ ] Template test goes to the test number only (`nurtureWaTemplateTest`) | `POST /api/whatsapp/test` |
| G6 | [ ] WhatsApp caps (`jrSend_`): at most **1 marketing message per person per 20 h**, only 09:30–21:00 business time, max 20 per tick, a queued message expires after its max age, never to STOP / paid numbers | `src/providers/whatsapp.js` → `sendWithCaps()` |

## H. Email tracking dashboard

| # | Rule (original) | Where now |
|---|---|---|
| H1 | [ ] email_plan: every journey email in order (key, journey, step, email, when it goes) with sent / delivered / opened / clicked / bounced (`ET_PLAN`) | page **Email tracker → Plan** |
| H2 | [ ] email_tracking: one row per email sent (key, journey, step, email, name, address, country, sent at, status Bounced > Clicked > Opened > Delivered > Sent, delivered, opened, clicked, bounced, first open, first click, opens, clicks); team/test addresses left out (`etRun_`) | page **Email tracker → Recipients** |
| H3 | [ ] Refreshed every 10 min (`etTick`) | live SQL views: always current |
| H4 | [ ] Per campaign and per day: sent, delivered, opened, clicked, bounced, unsubscribed, replies (the tracker dashboard built on these tabs) | page **Email tracker → By campaign / By day** |
| H5 | [ ] Opens and clicks recorded (the email provider did this for the original) | open pixel `/t/o/:id.gif`, signed click redirect `/t/c/:id` |

## I. Conversions to the ads platform (Meta CAPI)

| # | Rule (original) | Where now |
|---|---|---|
| I1 | [ ] Only raw-log rows since the start date, UTM source facebook/instagram/fb/ig, confirmed (not `-unverified`) webinar or book-demo tags, not instant-form leads, not `leadform_thanks`, not the home country (pixel already counts it), under 7 days old, valid email (`capiCollect_`) | `src/capi/capi.js` |
| I2 | [ ] `event_id` = prefix + sha256(email \| tag) (32 hex): one event per person per tag, logged so nothing is sent twice; max 50 per run; marked sent only on success (`capiRun_`) | `src/capi/capi.js`, `capi_sends` |
| I3 | [ ] SHA-256 hashed email, phone (with country code), first name, city, country ISO; IP sent as is; event source URL from the landing page; custom data; optional test event code; logs never contain personal data | `src/capi/capi.js` |
| I4 | [ ] On/off flag + campaign end date; preview counts by country · tag and skip reasons (`capiTick`, `capiPreview`) | settings flag `capi_go`, `GET /api/capi/preview` |

## J. Outbound CRM webhook

| # | Rule | Where now |
|---|---|---|
| J1 | [ ] Call-queue people are pushed to a CRM (the original's Sales CRM sync read the DB); signed body, retries with back-off, one push per person + reason | `src/crm/push.js`, job `crm-push` |

## K. Production platform (new, required by this rebuild)

| # | Item | Where |
|---|---|---|
| K1 | [ ] Env validated at startup (zod) | `src/config/env.js` |
| K2 | [ ] Users table, bcrypt, httpOnly session cookies, roles admin / manager / viewer, CSRF header | `src/http/auth.js` |
| K3 | [ ] Webhook signature verification (Meta `X-Hub-Signature-256`, HMAC for other sources) | `src/http/signature.js` |
| K4 | [ ] Input validation (zod), central error handler, pino logs with request ids, helmet, pagination | `src/http/` |
| K5 | [ ] `/healthz`, `/readyz`, graceful shutdown (server + worker) | `src/server.js`, `src/worker/index.js` |
| K6 | [ ] Idempotent ingestion (same event twice → stored once) | `inbound_submissions (source, external_id)` unique |
| K7 | [ ] Worker with Postgres job table (`FOR UPDATE SKIP LOCKED`) + cron schedules | `src/worker/` |
| K8 | [ ] Branding as a setting | `config/brand.json`, `config/assets/` |
| K9 | [ ] Docker (multi-stage, non-root), compose, CI, tests, load test | repo root |

## Not ported, and why

(filled in at the end of the port)

## How it was verified

(filled in at the end of the port)
