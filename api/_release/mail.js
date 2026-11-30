// ERA Music mails (design system « ERA Music », light theme: #e1e1e1 ground, black ink).
// One spec gives both versions of a mail: the HTML (what Gmail shows) and the plain text (what
// a client without HTML shows, and what search indexes). Tables and inline styles only, the way
// mail clients read HTML.
// Type: N27 Bold for the title only (web font: Apple Mail and iOS load it, Gmail falls back to
// Helvetica/Arial). Every small text (body, lists, labels, button, footer) is in Arial, at 400 or 700:
// N27 Light reads too thin at mail sizes (Antoine, 30/11/2026).

const LOGO = 'https://release.eramusic.io/royalties/brand/era-logo-mail.png';  // 320 × 81, shown at 96 px
const INK = '#000000';
const MUTED = '#5c5c5c';
const GROUND = '#e1e1e1';
const SURFACE = '#ebebeb';
const LINE = '#c4c4c4';
const TITLE_FONT = `'N27', 'Helvetica Neue', Helvetica, Arial, sans-serif`;
const FONT = `Arial, 'Helvetica Neue', Helvetica, sans-serif`;
const FONT_FACE = `@font-face{font-family:'N27';src:url('https://release.eramusic.io/royalties/fonts/N27-Bold.woff') format('woff');font-weight:700;font-style:normal}`;

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Text with bare URLs turned into links (the URL is escaped first, then wrapped).
const linkify = (v) => esc(v).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:${INK};text-decoration:underline;word-break:break-all">${u}</a>`);

// spec = {
//   eyebrow: 'RELEASE FORM · RECEIVED',      small uppercase label above the title
//   title: 'Believe',                         the release (bold, uppercase)
//   subtitle: 'Ryu Junior',                   optional line under the title
//   greeting: 'Hi all,',
//   paragraphs: ['…'],                        intro, one idea each
//   note: '…',                                optional block in a framed panel (e.g. ERA's correction note)
//   sections: [{ label: 'RELEASE', items: ['Title: …'], ordered: false }],
//   action: { label: 'Open the form', url },  one primary action, at most
//   closing: ['Reply to this email …'],
//   signature: 'ERA Music',
//   footer: 'Becoming has a sound.',          signature line, as written
// }
export function renderMail(spec) {
  return { text: mailText(spec), html: mailHtml(spec) };
}

export function mailText(s) {
  const out = [];
  if (s.greeting) out.push(s.greeting, '');
  for (const p of s.paragraphs || []) out.push(p, '');
  if (s.note) out.push(s.note, '');
  for (const sec of s.sections || []) {
    const items = (sec.items || []).filter(x => x !== null && x !== undefined && x !== '');
    if (!items.length) continue;
    out.push(sec.label.toUpperCase());
    items.forEach((x, i) => out.push(sec.ordered ? `${i + 1}. ${x}` : `• ${x}`));
    out.push('');
  }
  if (s.action?.url) out.push(`${s.action.label}: ${s.action.url}`, '');
  for (const p of s.closing || []) out.push(p, '');
  out.push(s.signature || 'ERA Music');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function mailHtml(s) {
  const p = (t, extra = '') => `<p style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:1.6;font-weight:400;color:${INK};${extra}">${linkify(t)}</p>`;
  const label = (t) => `<p style="margin:0 0 10px;font-family:${FONT};font-size:11px;line-height:1.4;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:${MUTED}">${esc(t)}</p>`;

  const sections = (s.sections || []).map(sec => {
    const items = (sec.items || []).filter(x => x !== null && x !== undefined && x !== '');
    if (!items.length) return '';
    const rows = items.map((x, i) => {
      const mark = sec.ordered ? `${i + 1}` : '—';
      return `<tr>
<td valign="top" style="width:22px;padding:0 0 8px;font-family:${FONT};font-size:14px;line-height:1.55;font-weight:700;color:${MUTED}">${mark}</td>
<td valign="top" style="padding:0 0 8px;font-family:${FONT};font-size:14px;line-height:1.55;font-weight:400;color:${INK}">${linkify(x)}</td>
</tr>`;
    }).join('');
    return `<tr><td style="padding:20px 0 4px;border-top:1px solid ${LINE}">
${label(sec.label)}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>
</td></tr>`;
  }).join('');

  const note = s.note ? `<tr><td style="padding:4px 0 20px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${SURFACE};border:1px solid ${LINE};border-radius:12px;padding:16px 18px;font-family:${FONT};font-size:15px;line-height:1.6;font-weight:400;color:${INK}">${linkify(s.note).replace(/\n/g, '<br>')}</td></tr></table>
</td></tr>` : '';

  const action = s.action?.url ? `<tr><td style="padding:8px 0 24px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:${INK};border-radius:14px">
<a href="${esc(s.action.url)}" style="display:inline-block;padding:15px 26px;font-family:${FONT};font-size:13px;line-height:1;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${GROUND};text-decoration:none">${esc(s.action.label)}</a>
</td></tr></table>
</td></tr>` : '';

  const preheader = esc(s.preheader || (s.paragraphs || [])[0] || '');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">
<title>${esc(s.title || 'ERA Music')}</title>
<style>${FONT_FACE}@media (max-width:620px){.era-pad{padding:28px 20px !important}.era-title{font-size:26px !important}}</style>
</head>
<body style="margin:0;padding:0;background:${GROUND};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${GROUND}"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">
<tr><td class="era-pad" style="padding:36px 40px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:0 0 40px"><img src="${LOGO}" width="96" height="24" alt="ERA Music" style="display:block;width:96px;height:auto;border:0"></td></tr>
${s.eyebrow ? `<tr><td>${label(s.eyebrow)}</td></tr>` : ''}
${s.title ? `<tr><td class="era-title" style="padding:0 0 ${s.subtitle ? '6' : '24'}px;font-family:${TITLE_FONT};font-size:32px;line-height:1.05;font-weight:700;text-transform:uppercase;letter-spacing:-.01em;color:${INK}">${esc(s.title)}</td></tr>` : ''}
${s.subtitle ? `<tr><td style="padding:0 0 24px;font-family:${FONT};font-size:12px;line-height:1.5;font-weight:700;letter-spacing:.16em;text-transform:uppercase;color:${MUTED}">${esc(s.subtitle)}</td></tr>` : ''}
<tr><td>${s.greeting ? p(s.greeting) : ''}${(s.paragraphs || []).map(x => p(x)).join('')}</td></tr>
${note}
${sections}
${action}
<tr><td style="padding:8px 0 0">${(s.closing || []).map(x => p(x, `color:${MUTED}`)).join('')}${p(s.signature || 'ERA Music', 'font-weight:700;margin-bottom:0')}</td></tr>
<tr><td style="padding:40px 0 0;border-bottom:0">
<p style="margin:0;padding-top:18px;border-top:1px solid ${LINE};font-family:${FONT};font-size:11px;line-height:1.5;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:${MUTED}">${esc(s.footer || 'Becoming has a sound.')}</p>
</td></tr>
</table>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}
