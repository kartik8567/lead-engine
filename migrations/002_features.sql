-- Suppression, nurture, WhatsApp, conversions, LeadsClean outputs, CRM push, jobs and schedules.

-- ------------------------------------------------------------------ suppression
-- email_bounced + the shared Unsubscribed tab. Code only ever adds; an admin may let one person back in (audited).
create table email_suppressions (
  email    text primary key check (email = lower(email)),
  reason   text not null check (reason in ('bounced', 'unsubscribed', 'complaint', 'blocked', 'manual')),
  event    text not null default '',
  first_at timestamptz not null default now(),
  detail   text not null default '',
  subject  text not null default '',
  added_by text not null default ''
);

-- stop_requests tab: one row per person, the first time they are stopped
create table stop_requests (
  phone10    text primary key,
  wa_number  text not null,
  name       text not null default '',
  message    text not null default '',
  asked_at   timestamptz,
  checked_at timestamptz not null default now(),
  emails     text not null default '',
  actions    text not null default ''
);

-- WhatsApp "6 · Leads · Excluded"
create table wa_excluded (
  wa_number text primary key,
  reason    text not null,
  name      text not null default '',
  emails    text not null default '',
  note      text not null default '',
  added_at  timestamptz not null default now()
);

-- ------------------------------------------------------------------ nurture (scheduled campaign emails)
create table nurture_emails (
  id                   text primary key,
  campaign             text not null,
  set_code             text not null,                 -- W webinar · C new batch · M missed / talk to us
  position             int not null,
  send_date            date not null,                 -- regional send time is applied to this date
  fixed                jsonb not null default '{}',   -- {"IN": "2026-…+05:30", "US": "…"} fixed moments (NURT_FIXED)
  subject              text not null,
  subject_other        text not null default '',      -- subject for leads of another course
  preheader            text not null default '',
  body                 text not null,
  attach_ics           boolean not null default false,
  waits_for_attendance boolean not null default false,
  enabled              boolean not null default true
);

create table nurture_audience (
  email          text primary key,
  first_name     text not null default '',
  country        text not null default '',
  region         text not null,
  tag            text not null default '',
  send           boolean not null,
  skip_reason    text not null default '',
  attended       text not null default '',
  course_code    text not null default '',
  emails_promote text not null default '',
  built_at       timestamptz not null default now()
);

create table nurture_sends (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  email_id    text not null references nurture_emails (id),
  recipient   text not null,
  first_name  text not null default '',
  status      text not null check (status in ('sent', 'retry', 'failed')),
  message_uid uuid,
  detail      text not null default '',
  region      text not null
);
-- "never twice to the same address": enforced by the database, not only by the code
create unique index nurture_sends_once on nurture_sends (email_id, lower(recipient)) where status = 'sent';

-- wa_nov26 tab: one row per WhatsApp number with its segment and per-template send stamps
create table wa_audience (
  wa_number  text primary key,
  first_name text not null default '',
  email      text not null default '',
  cc         text not null default '',
  country    text not null default '',
  tag        text not null default '',
  segment    text not null,
  skip       text not null default '',
  attended   text not null default '',
  stamps     jsonb not null default '{}',
  built_at   timestamptz not null default now()
);

-- ------------------------------------------------------------------ conversions API
create table capi_sends (
  event_id    text primary key,
  sent_at     timestamptz not null default now(),
  tag         text not null,
  country     text not null default '',
  utm_content text not null default '',
  status      text not null,
  response    text not null default ''
);

-- ------------------------------------------------------------------ LeadsClean outputs (rebuilt every 15 min)
create table leads_clean (
  person_id   text not null,
  name        text not null default '',
  email       text not null default '',
  phone       text not null default '',
  country     text not null default '',
  action      text not null,
  status      text not null,
  first_at    timestamptz,
  last_at     timestamptz,
  times       int not null,
  course_code text not null default '',
  course      text not null default '',
  city        text not null default '',
  source      text not null default '',
  campaign    text not null default ''
);
create index leads_clean_last_idx on leads_clean (last_at desc);

create table people (
  person_id       text primary key,
  name            text not null default '',
  email           text not null default '',
  other_emails    text not null default '',
  phone           text not null default '',
  whatsapp        text not null default '',
  city            text not null default '',
  country         text not null default '',
  stage           text not null,
  stage_rank      int not null,
  actions         text not null default '',
  action_count    int not null,
  first_seen      timestamptz,
  last_seen       timestamptz,
  submissions     int not null,
  verified        text not null,
  course_codes    text not null default '',
  do_not_contact  text not null default '',
  followup_status text not null default '',
  call_reason     text not null default '',
  identity_keys   text[] not null default '{}'
);
create index people_last_idx on people (last_seen desc);

create table call_queue (
  priority  int not null,
  reason    text not null,
  name      text not null default '',
  phone     text not null default '',
  whatsapp  text not null default '',
  email     text not null default '',
  stage     text not null,
  actions   text not null default '',
  last_seen timestamptz,
  country   text not null default '',
  person_id text not null
);

create table clean_runs (
  id          bigserial primary key,
  ran_at      timestamptz not null default now(),
  took_ms     int not null,
  dashboard   jsonb not null,
  quality     jsonb not null
);

-- ------------------------------------------------------------------ CRM push (outbound webhook)
create table crm_pushes (
  person_id  text not null,
  reason     text not null,
  pushed_at  timestamptz,
  status     text not null default 'queued',
  attempts   int not null default 0,
  response   text not null default '',
  payload    jsonb not null,
  primary key (person_id, reason)
);

-- ------------------------------------------------------------------ jobs (replaces Apps Script time triggers)
create table jobs (
  id           bigserial primary key,
  kind         text not null,
  payload      jsonb not null default '{}',
  run_at       timestamptz not null default now(),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'dead')),
  attempts     int not null default 0,
  max_attempts int not null default 5,
  locked_at    timestamptz,
  locked_by    text,
  last_error   text,
  dedupe_key   text,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz,
  result       jsonb
);
create index jobs_queue_idx on jobs (run_at) where status = 'queued';
create index jobs_kind_idx on jobs (kind, created_at desc);
-- one queued job per dedupe key: bursts of "something new arrived" coalesce into a single run
create unique index jobs_dedupe_queued on jobs (dedupe_key) where status = 'queued' and dedupe_key is not null;

create table schedules (
  name        text primary key,
  cron        text not null,
  job_kind    text not null,
  payload     jsonb not null default '{}',
  enabled     boolean not null default true,
  next_run_at timestamptz not null default now(),
  last_run_at timestamptz
);
