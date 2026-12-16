// The sample site: calls only the public endpoints, exactly as a real marketing site would.
const $ = (id) => document.getElementById(id);
const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const utm = Object.fromEntries(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].map((k) => [k, new URLSearchParams(location.search).get(k) || '']));
const attribution = { utmSource: utm.utm_source, utmMedium: utm.utm_medium, utmCampaign: utm.utm_campaign, utmContent: utm.utm_content, landingPage: location.pathname, page: location.pathname, device: /Mobi/.test(navigator.userAgent) ? 'mobile' : 'desktop' };

fetch('/api/public/brand').then((r) => r.json()).then((b) => {
  $('brandName').textContent = b.name; $('tagline').textContent = b.tagline; document.title = `${b.name} · demo website`;
  for (const t of b.allowedFormTags) $('tagSel').append(new Option(t, t, t.startsWith('webinar-'), t.startsWith('webinar-')));
});

const f = $('webinar');
f.addEventListener('submit', async (e) => {
  e.preventDefault();
  const d = Object.fromEntries(new FormData(f));
  $('msg').textContent = '';
  if (d.tag.startsWith('webinar-')) await post('/api/public/webinar-start', { name: d.name, email: d.email, phone: d.phone, tag: d.tag, ...attribution });
  const r = await post('/api/public/otp/send', { email: d.email, tag: d.tag });
  if (r.status !== 'sent') { $('msg').textContent = r.message || 'Could not send the code'; return; }
  $('codeBox').hidden = false; $('msg').style.color = 'var(--ok)'; $('msg').textContent = 'Code sent. Check Mailpit (localhost:8225).';
});
$('verify').addEventListener('click', async () => {
  const d = Object.fromEntries(new FormData(f));
  const r = await post('/api/public/otp/verify', { ...d, ...attribution });
  $('msg').style.color = r.status === 'verified' ? 'var(--ok)' : 'var(--bad)';
  $('msg').textContent = r.status === 'verified' ? 'You are registered. The confirmation email arrives within a minute.' : r.message;
});

setTimeout(() => { $('popup').hidden = false; }, 1500);
$('px').addEventListener('click', () => { $('popup').hidden = true; });
$('pf').addEventListener('submit', async (e) => {
  e.preventDefault();
  const d = Object.fromEntries(new FormData(e.target));
  const r = await post('/api/public/popup', { ...d, page_type: 'guide', page_url: location.href, hook: 'free career guide', ...utm, landing_page: location.pathname });
  $('pmsg').style.color = r.status === 'saved' ? 'var(--ok)' : 'var(--bad)';
  $('pmsg').textContent = r.status === 'saved' ? 'Thanks! It is on its way.' : (r.message || r.error || 'Error');
});
