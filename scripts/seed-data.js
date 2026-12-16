// Reference data for the demo brand: courses (from config/brand.json), webinars, follow-up sequences and the nurture
// campaign. All copy is new, generic and written for the fictional brand; edit it in the database or here.
import { brand } from '../src/config/brand.js';
import { zonedTime, localParts } from '../src/lib/dates.js';

const DAY = 86400e3;

/** A local date-time `days` from `now` at hh:mm in the brand time zone. */
export function localAt(now, days, hh, mm = 0) {
  const tz = brand().timezone;
  const p = localParts(new Date(+now + days * DAY), tz);
  return zonedTime(p.year, p.month, p.day, hh, mm, 0, tz);
}

export function webinarsFor(now) {
  const site = brand().siteUrl.replace(/\/$/, '');
  return [
    { tag_match: 'webinar-ai', name: 'Build an AI app live', starts_at: localAt(now, -38, 19, 30), join_link: `${site}/live/ai-1`, recording_link: `${site}/recordings/ai-1` },
    { tag_match: 'webinar-data', name: 'Data careers in 2027', starts_at: localAt(now, -24, 19, 0), join_link: `${site}/live/data-1`, recording_link: `${site}/recordings/data-1` },
    { tag_match: 'webinar-ai', name: 'Build an AI app live', starts_at: localAt(now, -10, 19, 30), join_link: `${site}/live/ai-2`, recording_link: `${site}/recordings/ai-2` },
    { tag_match: 'webinar-cloud', name: 'Cloud and DevOps, from zero', starts_at: localAt(now, -5, 19, 0), join_link: `${site}/live/cloud-1`, recording_link: '' },
    { tag_match: 'webinar-ai', name: 'Build an AI app live', starts_at: localAt(now, 4, 19, 30), join_link: `${site}/live/ai-3`, recording_link: '' },
    { tag_match: 'webinar-data', name: 'Data careers in 2027', starts_at: localAt(now, 11, 19, 0), join_link: `${site}/live/data-2`, recording_link: '' },
  ];
}

// sequence, step, delay, channel, journey, wa_template, wa_category, wa_params, wa_text, email_subject, email_body
const S = (sequence, step, delay, channel, waTemplate, waParams, waText, subject, body, cat = 'UTILITY') =>
  ({ sequence, step, delay, channel, journey: sequence, wa_template: waTemplate, wa_category: cat, wa_params: waParams, wa_text: waText, email_subject: subject, email_body: body });

export const SEQUENCES = [
  // 1:1 call / demo requests
  S('demo', 1, '0h', 'both', 'le_demo_ack', 'first_name', 'Hi {{first_name}}, thanks for booking a call with {{brand}}. A counsellor will message you shortly to pick a time.',
    'Your call with {{short_brand}} is booked', 'Hi {{first_name}},\n\nThanks for asking for a 1:1 call. A counsellor will reach out within one working day to pick a time that suits you.\n\nWhile you wait, have a look at the programme page:\n\n{{course_url}}\n\nTeam {{short_brand}}'),
  S('demo', 2, '24h', 'whatsapp', 'le_demo_nudge', 'first_name', 'Hi {{first_name}}, did you find a time for your call? Reply with a day and time and we will set it up.', '', '', 'MARKETING'),
  S('demo', 3, '72h', 'both', 'le_demo_nudge2', 'first_name', 'Hi {{first_name}}, still keen on a quick call about your career plan? Reply YES and we will call you.',
    'Still want that call, {{first_name}}?', 'Hi {{first_name}},\n\nWe have not managed to speak yet. If you still want a short call about your goals and our next batch ({{next_batch}}), just reply to this email.\n\nTeam {{short_brand}}', 'MARKETING'),
  S('demo', 4, '168h', 'both', 'le_last_check', 'first_name', 'Hi {{first_name}}, this is our last check-in. If you want help choosing a course later, just message us here.',
    'Should we close your request?', 'Hi {{first_name}},\n\nWe will stop following up after this email. If you want to talk later, reply any time and a counsellor will pick it up.\n\nTeam {{short_brand}}', 'MARKETING'),
  // syllabus downloads
  S('syllabus', 1, '0h', 'both', 'le_syllabus_ack', 'first_name,course', 'Hi {{first_name}}, here is the syllabus for {{course}} as promised. Questions? Reply here.',
    'Your {{course}} syllabus', 'Hi {{first_name}},\n\nHere is the full syllabus for **{{course}}**:\n\n{{syllabus_url}}\n\nThe next batch starts {{next_batch}}. Reply with any question about the curriculum.\n\nTeam {{short_brand}}'),
  S('syllabus', 2, '24h', 'whatsapp', 'le_syllabus_nudge', 'first_name,course', 'Hi {{first_name}}, did you get a chance to look at the {{course}} syllabus? Happy to walk you through it.', '', '', 'MARKETING'),
  S('syllabus', 3, '72h', 'both', 'le_syllabus_nudge2', 'first_name,course', 'Hi {{first_name}}, want a 15 minute walkthrough of the {{course}} projects? Reply YES.',
    'The projects you build in {{course}}', 'Hi {{first_name}},\n\nMost people choose a course for the projects. Here is what you build in **{{course}}**, week by week:\n\n{{course_url}}\n\nWant a walkthrough? Reply to this email.\n\nTeam {{short_brand}}', 'MARKETING'),
  S('syllabus', 4, '168h', 'both', 'le_last_check', 'first_name', 'Hi {{first_name}}, this is our last check-in. If you want help choosing a course later, just message us here.',
    'Last note from us', 'Hi {{first_name}},\n\nThis is our last follow-up. The {{course}} page stays open whenever you are ready:\n\n{{course_url}}\n\nTeam {{short_brand}}', 'MARKETING'),
  // webinar registrations
  S('webinar', 1, '0h', 'both', 'le_webinar_confirm', 'first_name,event_name,event_date', 'Hi {{first_name}}, your seat for {{event_name}} on {{event_date}} is confirmed. We will send the link before it starts.',
    'You are registered: {{event_name}}', 'Hi {{first_name}},\n\nYour seat for **{{event_name}}** is confirmed.\n\nWhen: {{event_when}}\n\nWe will email the joining link 2 hours before the start.\n\nTeam {{short_brand}}'),
  S('webinar', 2, 'event-7d', 'both', 'le_webinar_7d', 'first_name,event_name,event_day,event_time', 'Hi {{first_name}}, one week to go until {{event_name}} ({{event_day}}, {{event_time}}).',
    'One week to go: {{event_name}}', 'Hi {{first_name}},\n\n{{event_name}} is one week away ({{event_when}}). Bring one question you want answered live.\n\nTeam {{short_brand}}'),
  S('webinar', 3, 'event-3d', 'both', 'le_webinar_3d', 'first_name,event_name,event_day,event_time', 'Hi {{first_name}}, {{event_name}} is in 3 days ({{event_day}}, {{event_time}}). See you there!',
    '3 days to go', 'Hi {{first_name}},\n\nThree days until **{{event_name}}** ({{event_when}}). Add it to your calendar so you do not miss it.\n\nTeam {{short_brand}}'),
  S('webinar', 4, 'event-24h', 'whatsapp', 'le_webinar_tomorrow', 'first_name,event_name,event_date', 'Hi {{first_name}}, {{event_name}} is tomorrow ({{event_date}}). See you there!', '', ''),
  S('webinar', 5, 'event-2h', 'both', 'le_webinar_today', 'first_name,event_name,event_time,join_link', 'Hi {{first_name}}, {{event_name}} starts at {{event_time}}. Join here: {{join_link}}',
    'Today: your joining link', 'Hi {{first_name}},\n\n**{{event_name}}** starts at {{event_time}}. Here is your link:\n\n{{join_link}}\n\nJoin 5 minutes early to check your audio.\n\nTeam {{short_brand}}'),
  S('webinar', 6, 'event-1h', 'whatsapp', 'le_webinar_starting', 'first_name,event_name', 'Hi {{first_name}}, {{event_name}} starts in 1 hour. See you soon!', '', ''),
  S('webinar', 7, 'event+3h', 'both', 'le_webinar_thanks', 'first_name,event_name', 'Thanks for registering for {{event_name}}, {{first_name}}! The recording is on its way.',
    'Thanks for joining {{event_name}}', 'Hi {{first_name}},\n\nThank you for registering for **{{event_name}}**. Here is the recording:\n\n{{recording_link}}\n\nWant to talk about the next batch ({{next_batch}})? Reply to this email.\n\nTeam {{short_brand}}'),
  S('webinar', 8, 'event+72h', 'whatsapp', 'le_webinar_nudge', 'first_name,event_name', 'Hi {{first_name}}, any questions after {{event_name}}? Reply here and a counsellor will help.', '', '', 'MARKETING'),
  // course finder quiz
  S('quiz', 1, '0h', 'both', 'le_quiz_result', 'first_name,course', 'Hi {{first_name}}, your quiz result: {{course}} looks like the best fit. Want details? Reply YES.',
    'Your course match: {{course}}', 'Hi {{first_name}},\n\nBased on your answers, **{{course}}** is the best match for you.\n\n{{course_url}}\n\nReply if you want a counsellor to explain why.\n\nTeam {{short_brand}}'),
  S('quiz', 2, '48h', 'whatsapp', 'le_quiz_nudge', 'first_name,course', 'Hi {{first_name}}, any questions about {{course}}? We are happy to help.', '', '', 'MARKETING'),
  S('quiz', 3, '120h', 'both', 'le_quiz_nudge2', 'first_name,course', 'Hi {{first_name}}, the next {{course}} batch starts {{next_batch}}. Want to reserve a seat?',
    '{{course}}: next batch {{next_batch}}', 'Hi {{first_name}},\n\nThe next **{{course}}** batch starts {{next_batch}}. Seats are limited so every learner gets feedback.\n\n{{course_url}}\n\nTeam {{short_brand}}', 'MARKETING'),
  S('quiz', 4, '240h', 'whatsapp', 'le_last_check', 'first_name', 'Hi {{first_name}}, this is our last check-in. If you want help choosing a course later, just message us here.', '', '', 'MARKETING'),
  // everything else (enquiries, chatbot, popups, WhatsApp, imports)
  S('default', 1, '0h', 'both', 'le_enquiry_ack', 'first_name', 'Hi {{first_name}}, thanks for getting in touch with {{brand}}. A counsellor will reply shortly.',
    'Thanks for contacting {{short_brand}}', 'Hi {{first_name}},\n\nThanks for your message. A counsellor will get back to you within one working day.\n\nIn the meantime, here are our programmes:\n\n{{site}}\n\nTeam {{short_brand}}'),
  S('default', 2, '48h', 'whatsapp', 'le_demo_nudge', 'first_name', 'Hi {{first_name}}, did you find a time for your call? Reply with a day and time and we will set it up.', '', '', 'MARKETING'),
  S('default', 3, '168h', 'whatsapp', 'le_last_check', 'first_name', 'Hi {{first_name}}, this is our last check-in. If you want help choosing a course later, just message us here.', '', '', 'MARKETING'),
];

/** The nurture campaign (scheduled emails to everyone in the follow-ups), dated around `now`. */
export function nurtureEmails(now, webinars) {
  const day = (d) => new Date(+now + d * DAY).toISOString().slice(0, 10);
  const past = webinars.filter((w) => w.tag_match === 'webinar-ai' && +w.starts_at < +now).sort((a, b) => b.starts_at - a.starts_at)[0];
  const hourBefore = new Date(+past.starts_at - 3600e3).toISOString();
  const N = (id, setCode, position, d, subject, subjectOther, preheader, body, extra = {}) =>
    ({ id, campaign: 'winter_intake', set_code: setCode, position, send_date: day(d), fixed: {}, subject, subject_other: subjectOther, preheader, body, attach_ics: false, waits_for_attendance: false, ...extra });
  return [
    N('W1', 'W', 1, -16, 'Free live session: build an AI app in 90 minutes', '', 'Live, free, with Q&A',
      'Hi {{first_name}},\n\nJoin our free live session and watch a small AI app being built from an empty file, step by step.\n\n- live coding, no slides\n- your questions answered at the end\n\n{{course_url}}\n\nTeam Brightpath'),
    N('W2', 'W', 2, -12, 'Your seat is waiting (calendar invite inside)', '', 'Add it to your calendar',
      'Hi {{first_name}},\n\nThe live session is this week. The invite is attached so it lands in your calendar.\n\n{{course_url}}\n\nTeam Brightpath', { attach_ics: true }),
    N('W3', 'W', 3, -10, 'Starting in 1 hour', '', 'Grab a coffee and join',
      'Hi {{first_name}},\n\nWe go live in one hour. Join a few minutes early.\n\n{{course_url}}\n\nTeam Brightpath', { fixed: { IN: hourBefore, US: hourBefore } }),
    N('W4', 'W', 4, -9, 'Missed it? Here is the recording', '', 'Watch at your own pace',
      'Hi {{first_name}},\n\nSorry we missed you yesterday. The recording is ready:\n\n{{course_url}}\n\nTeam Brightpath', { waits_for_attendance: true }),
    N('C1', 'C', 1, -6, 'New batch: {{course_name}} starts {{next_batch}}', 'New batches open: {{course_short}} and AI Engineering', 'Seats are limited',
      'Hi {{first_name}},\n\n<!--IF:MAIN-->The next **{{course_name}}** batch starts {{next_batch}}.<!--/IF:MAIN--><!--IF:OTHER-->The next **{{course_name}}** batch starts {{next_batch}}, and our AI Engineering track opens the same week.<!--/IF:OTHER-->\n\n{{course_url}}\n\nTeam Brightpath'),
    N('C2', 'C', 2, -2, 'What you will build in {{course_short}}', '', 'Projects, week by week',
      'Hi {{first_name}},\n\nEvery week of **{{course_name}}** ends with something you built and can show. See the full project list:\n\n{{course_url}}\n\nTeam Brightpath'),
    N('C3', 'C', 3, 2, 'A week to go: {{course_short}} batch', '', 'Last week to join',
      'Hi {{first_name}},\n\nThe {{course_short}} batch starts {{next_batch}}. If you want a seat, now is the time.\n\n{{course_url}}\n\nTeam Brightpath'),
    N('M1', 'M', 1, 6, 'Not sure yet? Talk to a counsellor', '', '15 minutes, no pressure',
      'Hi {{first_name}},\n\nChoosing a course is a big decision. Book 15 minutes with a counsellor and get a straight answer about fit, effort and outcomes.\n\n{{course_url}}\n\nTeam Brightpath'),
  ];
}
