// Source normalisers: one inbound payload → one candidate lead ("L" in LeadsToFinalDb / MetaFormToFinalDb),
// or a { skip } reason. Ported field by field from ltdbChatbotLeads_, ltdbConversationLeads_, ltdbPopupLeads_
// and the row builder of mftdRun_.
import { brand } from '../config/brand.js';
import { parsePhone, countryFor, CC_COUNTRY } from '../lib/phone.js';
import { isTestLead, isAdFormTest, normEmail } from '../lib/identity.js';
import { courseCode, pathOf, utmOf } from '../lib/course.js';
import { parseSheetDate } from '../lib/dates.js';

const s = (v) => String(v ?? '').trim();

export function chatbotLead(r, now = new Date()) {
  const type = s(r.type);
  if (/student support/i.test(type)) return { skip: 'skipped: student support chat (existing student, not a sales lead)' };
  const name = s(r.name);
  const email = normEmail(r.email);
  const ph = parsePhone(r['whatsapp_/_phone'] || r.whatsapp_phone || r.phone);
  if (isTestLead(name, email)) return { skip: 'skipped: test/team' };
  const notes = String(r.notes_from_the_chat ?? r.notes ?? '');
  const geo = /IP\s+([0-9a-f.:]+)\s*\(([^,()]*),\s*([A-Z]{2})\)/i.exec(notes) || [];
  const page = String(r.page ?? '');
  const interest = String(r.interested_in ?? '');
  const code = courseCode(interest) || courseCode(pathOf(page));
  const tag = /callback/i.test(type) ? 'chatbot-callback' : /chat lead/i.test(type) ? 'chatbot-lead' : 'chatbot-contact';
  const best = s(r.best_time_to_call);
  return {
    family: 'chatbot', source: 'chatbot', tag,
    ts: parseSheetDate(r['received_(ist)'] ?? r.received, 'dmy', brand().timezone, now),
    name, email, cc: ph.cc, phone: ph.num,
    ip: geo[1] || '', city: s(geo[2]), region: '', country: countryFor(geo[3], ph.cc),
    course: interest, courseCode: code,
    utm: utmOf(page), landing: pathOf(page), referrer: '', page: pathOf(page),
    placement: `chatbot · ${type || 'chat'}${best ? ` · call ${best}` : ''}`,
  };
}

/** A returning visitor whose contact is saved in the browser chats again: only a Conversations row exists. */
export function conversationLead(r, now = new Date()) {
  const name = s(r.name);
  const ph = parsePhone(r['whatsapp_/_phone'] || r.whatsapp_phone || r.phone);
  if (!ph.num) return { skip: 'skipped: conversation without a phone' };
  if (isTestLead(name, '')) return { skip: 'skipped: test/team' };
  return {
    family: 'chatbot', source: 'chatbot', tag: 'chatbot-chat',
    ts: parseSheetDate(r['started_(ist)'] ?? r.started, 'dmy', brand().timezone, now),
    name, email: '', cc: ph.cc, phone: ph.num, ip: '', city: '', region: '', country: countryFor('', ph.cc),
    course: '', courseCode: '', utm: {}, landing: '', referrer: '', page: '',
    placement: `chatbot · returning chat (${r.messages || '?'} messages)`,
  };
}

export function popupLead(r, now = new Date()) {
  const name = s(r.name);
  const email = normEmail(r.email);
  const ph = parsePhone(r.phone);
  if (isTestLead(name, email)) return { skip: 'skipped: test/team' };
  const ptype = s(r.page_type).toLowerCase();
  const tag = `popup-${ptype === 'guide' || ptype === 'blog' || ptype === 'article' ? 'blog' : (ptype || 'site').replace(/[^a-z0-9]+/g, '-')}`;
  const url = String(r.page_url ?? '');
  const course = s(r.course);
  const code = courseCode(course) || courseCode(pathOf(url));
  return {
    family: 'popup', source: 'popup', tag,
    ts: parseSheetDate(r['timestamp_(ist)'] ?? r.timestamp, 'mdy', brand().timezone, now),
    name, email, cc: ph.cc, phone: ph.num,
    ip: r.ip || '', city: r.city || '', region: r.region || '', country: r.country || countryFor('', ph.cc),
    course, courseCode: code,
    utm: { source: r.utm_source || '', medium: r.utm_medium || '', campaign: r.utm_campaign || '', content: r.utm_content || '', term: r.utm_term || '' },
    landing: r.landing_page || '', referrer: r.referrer || '', page: pathOf(url),
    placement: `popup · ${r.hook || ptype || 'site'}`,
    first: { source: r.first_source || '', medium: r.first_medium || '', campaign: r.first_campaign || '', landing: r.first_landing || '', seen: r.first_seen || '' },
    pagesViewed: r.pages_viewed ?? '', visits: r.visits ?? '', device: r.device || '',
  };
}

/** Per-form routing (mftdProfile_): first profile whose match + also + not regexes fit the form/campaign/ad names. */
export function adFormProfile(r) {
  const hay = [r.form_name, r.campaign_name, r.adset_name, r.ad_name].join(' ');
  for (const p of brand().adFormProfilesCompiled) {
    if (p.matchRe.test(hay) && (!p.alsoRe || p.alsoRe.test(hay)) && (!p.notRe || !p.notRe.test(hay))) return p;
  }
  const d = brand().adFormDefault;
  return { tag: d.tag, course: '', code: '', campaign: d.campaign, content: d.content, label: '' };
}

/** One ad lead-form row (as the Meta connector / Graph lead retrieval gives it) → candidate. */
export function adFormLead(r) {
  const leadId = s(r.id);
  const name = s(r.full_name);
  const email = normEmail(r.email);
  const ph = parsePhone(r.phone_number);
  if (isAdFormTest(name, email)) return { skip: 'skipped: test/team', leadId };
  const prof = adFormProfile(r);
  const platform = s(r.platform).toLowerCase();
  // every question field Meta writes ends in "?"
  const answers = Object.keys(r).filter((k) => /\?$/.test(k)).map((k) => String(r[k] ?? '').replace(/_/g, ' ').trim()).filter(Boolean);
  const organic = String(r.is_organic).toLowerCase() === 'true';
  const t = new Date(String(r.created_time ?? ''));
  return {
    family: 'meta_form', source: 'meta_form', leadId, prof,
    ts: Number.isNaN(t.getTime()) ? new Date() : t,
    name, email, cc: ph.cc, phone: ph.num, country: CC_COUNTRY[ph.cc] || '',
    tag: prof.tag, course: prof.course || '', courseCode: prof.code || '',
    utm: { source: organic ? 'instagram' : 'facebook', medium: organic ? 'organic' : 'paid', campaign: prof.campaign, content: prof.content, term: s(r.ad_name) },
    landing: 'meta-instant-form', page: 'meta-instant-form',
    placement: `instant form · ${prof.label ? `${prof.label} · ` : ''}${platform || 'meta'}${answers.length ? ` · ${answers.join(' / ')}` : ''}`,
    sourceRef: leadId,
  };
}

/** Generic lead (push from another tool, CSV row, WhatsApp opt-in). Field names: snake_case or the raw-log
 *  column titles ("Phone Country Code", "UTM Source" …). */
export function genericLead(r, source, now = new Date()) {
  const k = {};
  for (const [key, v] of Object.entries(r || {})) k[String(key).trim().toLowerCase().replace(/\s+/g, '_')] = v;
  const name = s(k.name || [k.first_name, k.last_name].filter(Boolean).join(' '));
  const email = normEmail(k.email);
  const rawPhone = s(k.phone || k.mobile || k.whatsapp);
  const cc0 = s(k.phone_country_code || k.country_code).replace(/\D/g, '');
  const ph = cc0 ? { cc: cc0, num: rawPhone.replace(/\D/g, '') } : parsePhone(rawPhone);
  if (isTestLead(name, email)) return { skip: 'skipped: test/team' };
  const ts = k.timestamp ? parseSheetDate(k.timestamp, 'dmy', brand().timezone, now) : now;
  const tag = s(k.tag).toLowerCase() || (source === 'whatsapp' ? 'whatsapp-direct' : 'enquiry');
  return {
    family: source, source, tag, ts, name, email, cc: ph.cc, phone: ph.num,
    ip: s(k.ip_address || k.ip), city: s(k.city), region: s(k.region), country: s(k.country) || countryFor('', ph.cc),
    course: s(k.course), courseCode: s(k.course_code) || courseCode(k.course),
    utm: { source: s(k.utm_source), medium: s(k.utm_medium), campaign: s(k.utm_campaign), content: s(k.utm_content), term: s(k.utm_term) },
    landing: s(k.landing_page), referrer: s(k.referrer), page: s(k.page), placement: s(k.placement) || `${source} · ${tag}`,
  };
}
