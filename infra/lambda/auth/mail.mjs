// Branded password-reset email (HTML table layout with inline styles, plus a plain-text part).
export const SUBJECT = 'Reset your Atlanta Creative Exchange password';

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const resetLink = (siteUrl, token) => `${siteUrl}/?reset=${encodeURIComponent(token)}`;

export function buildResetEmail({ token, siteUrl, logoUrl, fromEmail }) {
  const link = resetLink(siteUrl, token);
  const L = esc(link), logo = esc(logoUrl), from = esc(fromEmail);
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(SUBJECT)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f6;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;background:#ffffff;border-radius:12px;">
<tr><td align="center" style="padding:32px 32px 8px 32px;"><img src="${logo}" alt="Atlanta Creative Exchange" width="120" style="display:block;border:0;width:120px;height:auto;"></td></tr>
<tr><td style="padding:16px 32px 0 32px;font-family:Arial,Helvetica,sans-serif;color:#111111;">
<h1 style="margin:0 0 12px 0;font-size:24px;line-height:30px;font-weight:700;color:#111111;">Reset your password</h1>
<p style="margin:0 0 24px 0;font-size:16px;line-height:24px;color:#333333;">We got a request to reset the password for your Atlanta Creative Exchange account. Use the button below to choose a new one.</p>
</td></tr>
<tr><td align="center" style="padding:0 32px 24px 32px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#111111" style="border-radius:999px;background:#111111;">
<a href="${L}" target="_blank" style="display:inline-block;padding:14px 32px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:20px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:999px;">Reset your password</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:0 32px 8px 32px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:22px;color:#333333;">
<p style="margin:0 0 8px 0;">This link expires in 60 minutes and can be used once.</p>
<p style="margin:0 0 8px 0;">If you didn't ask to reset your password, you can ignore this email.</p>
<p style="margin:0 0 8px 0;color:#666666;">Button not working? Paste this link into your browser:<br><a href="${L}" style="color:#666666;word-break:break-all;">${L}</a></p>
</td></tr>
<tr><td style="padding:16px 32px 28px 32px;border-top:1px solid #eeeeee;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#888888;">
Atlanta Creative Exchange &middot; <a href="mailto:${from}" style="color:#888888;">${from}</a>
</td></tr>
</table></td></tr></table>
</body></html>`;
  const text = `Reset your password

We got a request to reset the password for your Atlanta Creative Exchange account. Open this link to choose a new one:

${link}

This link expires in 60 minutes and can be used once.
If you didn't ask to reset your password, you can ignore this email.

Atlanta Creative Exchange
${fromEmail}
`;
  return { subject: SUBJECT, html, text };
}
