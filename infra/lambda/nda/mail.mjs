// NDA email: branded HTML body plus the NDA PDF attached. Pure, no AWS.
export const FROM = () => process.env.FROM_EMAIL || 'info@atlantacreativeexchange.com';
export const LOGO_URL = 'https://atlantacreativeexchange.com/Resources/optimized/logo-email.png';
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hdr = (s) => String(s).replace(/[\r\n]+/g, ' ');
const fold = (buf) => Buffer.from(buf).toString('base64').replace(/(.{76})/g, '$1\r\n');
const shell = (inner) => `<div style="font-family:-apple-system,Segoe UI,sans-serif;background:#f8f8f8;padding:24px"><div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;color:#222"><img src="${LOGO_URL}" alt="Atlanta Creative Exchange" width="120" height="98" style="display:block;width:120px;height:98px;margin:0 0 20px;border:0">${inner}<p style="color:#888;font-size:12px;margin-top:24px">Atlanta Creative Exchange</p></div></div>`;
export const NDA_SUBJECT = 'Mutual NDA from Atlanta Creative Exchange';
export function ndaHtml(name) {
  const who = String(name ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return shell(`<h2 style="margin-top:0">${who ? `Hi ${esc(who)},` : 'Hi,'}</h2><p>Attached is our mutual NDA. Please fill it in, sign it, and send it back by replying to this email.</p><p>If you would rather use your own NDA, send it over and we will gladly sign it.</p><p>Thank you,<br>Atlanta Creative Exchange</p>`);
}
export function buildNdaRaw({ to, name, pdf, subject = NDA_SUBJECT }) {
  const bd = `ace_${Math.random().toString(36).slice(2)}`;
  return [`From: Atlanta Creative Exchange <${FROM()}>`, `To: ${hdr(to)}`, 'Reply-To: info@atlantacreativeexchange.com',
    `Subject: =?UTF-8?B?${Buffer.from(hdr(subject)).toString('base64')}?=`, 'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${bd}"`, '',
    `--${bd}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', fold(ndaHtml(name)), '',
    `--${bd}`, 'Content-Type: application/pdf; name="ACE_Mutual_NDA.pdf"', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="ACE_Mutual_NDA.pdf"', '', fold(pdf), '',
    `--${bd}--`, ''].join('\r\n');
}
