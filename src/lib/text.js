// Small text helpers shared by the email senders (ported from nurtEsc_, nurtText_, nurtFirstName_, render_).

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** {{token}} replacement; unknown tokens become '' (render_). */
export function render(tpl, ctx, escape = false) {
  return String(tpl ?? '').replace(/\{\{\s*([a-z_0-9]+)\s*\}\}/gi, (_, k) => {
    const v = ctx[k.toLowerCase()];
    if (v === undefined || v === null) return '';
    return escape ? esc(v) : String(v);
  });
}

/** First name for a greeting: first word, letters only, never "test"/"probe", capitalised (nurtFirstName_). */
export function firstName(name) {
  const first = String(name ?? '').trim().split(/\s+/)[0] || '';
  if (!/[a-z]/i.test(first) || /test|probe/i.test(first)) return '';
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/** HTML → readable plain text, links kept as "label (url)" (nurtText_). */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (m, href, t) => {
      const label = t.replace(/<[^>]+>/g, '').trim();
      return /^mailto:|^tel:/.test(href) || !label ? label : `${label} (${href})`;
    })
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|h[1-6]|li|table)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&middot;/g, '·').replace(/&rarr;/g, '→')
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n))).replace(/&[a-z]+;/g, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}

/** Light markup → HTML paragraphs: blank-line paragraphs, "- " lists, **bold**, [text](url); a paragraph that is
 *  only a link becomes a button (bodyToHtml_). */
export function bodyToHtml(text, buttonColor = '#1f5eff') {
  const inline = (s) => esc(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => `<a href="${u}" style="color:${buttonColor}">${t}</a>`);
  return String(text ?? '').replace(/\r/g, '').split(/\n\s*\n/).map((p) => {
    const t = p.trim();
    if (!t) return '';
    const btn = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t);
    if (btn) {
      return `<p style="margin:20px 0"><a href="${btn[2]}" style="display:inline-block;background:${buttonColor};color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;font-weight:600">${esc(btn[1])}</a></p>`;
    }
    const lines = t.split('\n');
    if (lines.every((l) => /^\s*[-•]\s+/.test(l))) {
      return `<ul style="margin:0 0 16px;padding-left:20px">${lines.map((l) => `<li>${inline(l.replace(/^\s*[-•]\s+/, ''))}</li>`).join('')}</ul>`;
    }
    if (lines.every((l) => /^\s*\d+\.\s+/.test(l))) {
      return `<ol style="margin:0 0 16px;padding-left:20px">${lines.map((l) => `<li>${inline(l.replace(/^\s*\d+\.\s+/, ''))}</li>`).join('')}</ol>`;
    }
    return `<p style="margin:0 0 16px">${lines.map(inline).join('<br>')}</p>`;
  }).join('\n');
}
