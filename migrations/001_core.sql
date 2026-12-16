-- lead-engine core schema. One raw log fed by every source, the follow-up engine, messages and tracking.
-- Sheet/tab names of the original system are noted next to each table.

-- ------------------------------------------------------------------ auth and settings
create table users (
  id            bigserial primary key,
  email         text not null unique check (email = lower(email)),
  name          text not null,
  role          text not null check (role in ('admin', 'manager', 'viewer')),
  password_hash text not null,
  disabled      boolean not null default false,
  created_at    timestamptz not null default now(),
  last_login_at timestamptz
);

create table sessions (
  id          text primary key,                 -- sha256 of the cookie token; the token itself is never stored
  user_id     bigint not null references users (id) on delete cascade,
  csrf        text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  ip          text,
  user_agent  text
);
create index sessions_expires_idx on sessions (expires_at);

-- Script properties of the original (NURT_GO, NURT_PAUSED, CAPI_GO, paused …)
create table settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now(),
  updated_by text
);

create table audit_log (
  id     bigserial primary key,
  at     timestamptz not null default now(),
  actor  text not null,
  action text not null,
  detail jsonb not null default '{}'
);

-- ------------------------------------------------------------------ reference data
-- courses tab
create table courses (
  code       text primary key,
  name       text not null,
  short      text not null,
  tag_match  text not null default '',
  path       text not null default '/',
  next_batch text not null default '',
  both_certs boolean not null default false
);

-- events tab (webinar dates for event-relative steps)
create table webinars (
  id             bigserial primary key,
  tag_match      text not null,
  name           text not null,
  starts_at      timestamptz not null,
  join_link      text not null default '',
  recording_link text not null default ''
);
create index webinars_starts_idx on webinars (starts_at);

-- sequences tab: message copy and timing, editable without code
create table sequences (
  sequence      text not null,
  step          int not null check (step > 0),
  delay         text not null,
  channel       text not null check (channel in ('email', 'whatsapp', 'both')),
  journey       text not null default '',
  wa_template   text not null default '',
  wa_category   text not null default 'UTILITY' check (wa_category in ('UTILITY', 'MARKETING')),
  wa_params     text not null default 'first_name',   -- context keys for the template's {{1}}, {{2}} ...
  wa_text       text not null default '',
  email_subject text not null default '',
  email_body    text not null default '',
  enabled       boolean not null default true,
  primary key (sequence, step)
);

-- CRM Settings → "Exclude from CRM (email or phone)"
create table exclusions (
  id_key     text primary key,                  -- e:<email> or p:<last 10 digits>
  value      text not null,
  note       text not null default '',
  created_at timestamptz not null default now()
);

-- customers (W20_STUDENTS, class_reminders emails, follow-up converted_at)
create table customers (
  email        text primary key check (email = lower(email)),
  name         text not null default '',
  source       text not null default 'manual',
  purchased_at timestamptz not null default now()
);

-- zoom_attendees + attendee name lists
create table webinar_attendees (
  id         bigserial primary key,
  webinar_id bigint references webinars (id) on delete set null,
  email      text not null default '',
  name       text not null default '',
  joined_at  timestamptz not null default now()
);
create unique index webinar_attendees_uniq on webinar_attendees (coalesce(webinar_id, 0), email, name);

-- WI_KEEP: emails that must never be marked "attended" by a name match
create table attendance_keep_out (email text primary key);

-- ------------------------------------------------------------------ ingestion
-- side sheets (chatbot Leads / Conversations, Popup Leads), meta_form_leads tabs, CSV imports, pushes.
-- One row per (source, external id): the same event delivered twice is stored once.
create table inbound_submissions (
  id            bigserial primary key,
  source        text not null check (source in ('chatbot', 'chatbot_conversation', 'popup', 'meta_form', 'csv', 'push', 'whatsapp')),
  external_id   text not null,
  payload       jsonb not null,
  received_at   timestamptz not null default now(),
  status        text not null default 'pending' check (status in ('pending', 'added', 're-added', 'skipped', 'held', 'error')),
  result        text not null default '',
  processed_at  timestamptz,
  lead_event_id bigint,
  attempts      int not null default 0,
  unique (source, external_id)
);
create index inbound_open_idx on inbound_submissions (id) where status in ('pending', 'held');
create index inbound_source_idx on inbound_submissions (source, received_at desc);

-- Sheet1 of the final DB: the raw log. Append-only (see trigger below).
create table lead_events (
  id              bigserial primary key,
  ts              timestamptz not null,
  received_at     timestamptz not null default now(),
  name            text not null default '',
  email           text not null default '',
  phone           text not null default '',
  phone_cc        text not null default '',
  tag             text not null,
  ip              text not null default '',
  city            text not null default '',
  region          text not null default '',
  country         text not null default '',
  course          text not null default '',
  course_code     text not null default '',
  utm_source      text not null default '',
  utm_medium      text not null default '',
  utm_campaign    text not null default '',
  utm_content     text not null default '',
  utm_term        text not null default '',
  landing_page    text not null default '',
  referrer        text not null default '',
  page            text not null default '',
  placement       text not null default '',
  first_source    text not null default '',
  first_medium    text not null default '',
  first_campaign  text not null default '',
  first_landing   text not null default '',
  first_seen      text not null default '',
  pages_viewed    int,
  visits          int,
  device          text not null default '',
  quiz            text not null default '',
  score           int,
  grade           text not null default '',
  source          text not null,
  source_ref      text not null default '',
  idempotency_key text unique,
  email_norm      text generated always as (lower(btrim(email))) stored,
  phone10         text generated always as (right(regexp_replace(phone_cc || phone, '\D', '', 'g'), 10)) stored
);
create index lead_events_ts_idx on lead_events (ts desc);
create index lead_events_email_idx on lead_events (email_norm) where email_norm <> '';
create index lead_events_phone_idx on lead_events (phone10) where phone10 <> '';
create index lead_events_tag_idx on lead_events (tag, ts desc);

-- LeadGuard: the raw log is never edited or shortened by accident. A deliberate admin correction sets
-- `set local leadengine.rawlog_edit = 'on'` inside its transaction.
create function lead_events_guard() returns trigger language plpgsql as $$
begin
  if coalesce(current_setting('leadengine.rawlog_edit', true), '') <> 'on' then
    raise exception 'lead_events is append-only (LeadGuard): % refused', tg_op using errcode = 'P0001';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger lead_events_no_edit before update or delete on lead_events
  for each row execute function lead_events_guard();
create trigger lead_events_no_truncate before truncate on lead_events
  for each statement execute function lead_events_guard();

-- lead_rescue: rows a writer could not save, moved in by the lead-guard job
create table lead_rescue (
  id            bigserial primary key,
  parked_at     timestamptz not null default now(),
  writer        text not null,
  row_data      jsonb not null,
  reason        text not null default '',
  status        text not null default '',
  handled_at    timestamptz,
  lead_event_id bigint
);

create table guard_log (
  id     bigserial primary key,
  at     timestamptz not null default now(),
  what   text not null,
  detail text not null default ''
);

create table alerts_sent (
  kind    text primary key,
  last_at timestamptz not null
);

-- OTP codes (CacheService in the original): hashed, with attempts, TTL and cooldown
create table otp_codes (
  tag            text not null,
  email          text not null,
  code_hash      text not null,
  attempts       int not null default 0,
  expires_at     timestamptz not null,
  cooldown_until timestamptz not null,
  primary key (tag, email)
);

-- short-lived "once per N minutes" keys (webinar-start 30 min window)
create table rate_keys (
  key   text primary key,
  until timestamptz not null
);

-- ------------------------------------------------------------------ follow-up engine
create table followups (
  lead_id       text primary key,
  created       timestamptz not null,
  enrolled      timestamptz not null,
  name          text not null default '',
  email         text not null default '',
  phone         text not null default '',
  cc            text not null default '',
  wa_number     text not null default '',
  tag           text not null,
  sequence      text not null default '',
  course_code   text not null default '',
  course        text not null default '',
  city          text not null default '',
  country       text not null default '',
  status        text not null check (status in ('active', 'unverified', 'done', 'replied', 'stopped', 'opted_out', 'converted', 'no_channel')),
  next_step     int,
  next_due      timestamptz,
  last_sent     timestamptz,
  steps_sent    int not null default 0,
  replied_at    timestamptz,
  converted_at  timestamptz,
  repeats       int not null default 1,
  wa_link       text not null default '',
  source        text not null default '',
  notes         text not null default '',
  score         int not null default 0,
  grade         text not null default '',
  attribution   text not null default '',
  lead_event_id bigint references lead_events (id),
  updated_at    timestamptz not null default now()
);
create index followups_due_idx on followups (next_due) where status = 'active';
create index followups_email_idx on followups (lower(email)) where email <> '';
create index followups_wa_idx on followups (wa_number) where wa_number <> '';
create index followups_wa10_idx on followups (right(wa_number, 10)) where wa_number <> '';
create index followups_enrolled_idx on followups (enrolled desc);

-- the engine's pointer (leads_last_row)
create table engine_state (
  key   text primary key,
  value bigint not null
);

-- messages tab: every message sent or attempted. message_uid is what open/click tracking points at.
create table messages (
  id                  bigserial primary key,
  message_uid         uuid not null unique default gen_random_uuid(),
  at                  timestamptz not null default now(),
  lead_id             text,
  name                text not null default '',
  channel             text not null check (channel in ('email', 'whatsapp', 'system')),
  step                text not null default '',
  template_key        text not null default '',
  journey             text not null default '',
  campaign            text not null default '',
  region              text not null default '',
  template_or_subject text not null default '',
  recipient           text not null default '',
  status              text not null,
  detail              text not null default '',
  provider_id         text not null default '',
  category            text not null default ''
);
create index messages_at_idx on messages (at desc);
create index messages_recipient_idx on messages (recipient, at desc);
create index messages_template_idx on messages (template_key, at);
create index messages_lead_idx on messages (lead_id);

-- delivery / engagement events (the email provider's transactional events in the original)
create table email_events (
  id                bigserial primary key,
  message_uid       uuid references messages (message_uid),
  email             text not null,
  event             text not null check (event in ('delivered', 'opened', 'clicked', 'bounced_hard', 'bounced_soft', 'invalid', 'blocked', 'spam', 'unsubscribed', 'replied', 'deferred')),
  at                timestamptz not null default now(),
  url               text not null default '',
  detail            text not null default '',
  provider_event_id text unique
);
create index email_events_msg_idx on email_events (message_uid, event);
create index email_events_event_idx on email_events (event, at desc);
create index email_events_email_idx on email_events (lower(email));

-- inbox tab: inbound WhatsApp / email replies
create table inbox (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  channel     text not null check (channel in ('whatsapp', 'email')),
  sender      text not null,
  name        text not null default '',
  body        text not null default '',
  lead_id     text,
  action      text not null default '',
  provider_id text unique
);
create index inbox_at_idx on inbox (at desc);
