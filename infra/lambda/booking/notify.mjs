// Emails (SES raw, with .ics attached) and owner SMS (Pinpoint SMS V2) for call booking.
// All sends are best effort and never throw: a booking that is saved must not fail on a notification.
import { labelET } from './slots.mjs';

export const FROM = () => process.env.FROM_EMAIL || 'info@atlantacreativeexchange.com';
export const OWNER_EMAIL = () => process.env.OWNER_EMAIL || 'wilson.danny@me.com';
export const OWNER_PHONE = () => process.env.OWNER_PHONE || '+14048037330';
export const ORIGINATION = () => process.env.SMS_ORIGINATION || '+18552432682';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stamp = (s) => new Date(s).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const fold = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const hdr = (s) => String(s).replace(/[\r\n]+/g, ' ');

export function whereText(b) {
  return b.meetLink ? `Google Meet: ${b.meetLink}` : `Phone call: Danny will call you at ${b.phone}`;
}

export function buildIcs(b, method = 'REQUEST') {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Atlanta Creative Exchange//Booking//EN', `METHOD:${method}`, 'BEGIN:VEVENT',
    `UID:${b.id}@atlantacreativeexchange.com`, `DTSTAMP:${stamp(new Date())}`, `DTSTART:${stamp(b.start)}`, `DTEND:${stamp(b.end)}`,
    `SEQUENCE:${method === 'CANCEL' ? 1 : 0}`, `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${fold('Call with Atlanta Creative Exchange')}`, `DESCRIPTION:${fold(whereText(b))}`,
    `LOCATION:${fold(b.meetLink || `Phone: ${b.phone}`)}`,
    'ORGANIZER;CN=Atlanta Creative Exchange:mailto:info@atlantacreativeexchange.com',
    `ATTENDEE;CN=${fold(hdr(b.name)).replace(/:/g, ' ')};RSVP=FALSE:mailto:${hdr(b.email)}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

export function buildRaw({ to, subject, html, ics, method = 'REQUEST', replyTo }) {
  const bd = `ace_${Math.random().toString(36).slice(2)}`;
  const lines = [`From: Atlanta Creative Exchange <${FROM()}>`, `To: ${hdr(to)}`, replyTo ? `Reply-To: ${hdr(replyTo)}` : null,
    `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`, 'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${bd}"`, '',
    `--${bd}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(html).toString('base64').replace(/(.{76})/g, '$1\r\n'), ''].filter((l) => l !== null);
  if (ics) lines.push(`--${bd}`, `Content-Type: text/calendar; charset=UTF-8; method=${method}; name="invite.ics"`,
    'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="invite.ics"', '',
    Buffer.from(ics).toString('base64').replace(/(.{76})/g, '$1\r\n'), '');
  lines.push(`--${bd}--`, '');
  return lines.join('\r\n');
}

export const LOGO_URL = 'https://atlantacreativeexchange.com/Resources/optimized/logo-email.png';
const shell = (inner) => `<div style="font-family:-apple-system,Segoe UI,sans-serif;background:#f8f8f8;padding:24px"><div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;color:#222"><img src="${LOGO_URL}" alt="Atlanta Creative Exchange" width="120" height="98" style="display:block;width:120px;height:98px;margin:0 0 20px;border:0">${inner}<p style="color:#888;font-size:12px;margin-top:24px">Atlanta Creative Exchange &middot; All times Eastern Time</p></div></div>`;

export function createNotifier({ ses, sms, SendRawEmailCommand, SendTextMessageCommand }) {
  const raw = async (msg) => {
    try { await ses.send(new SendRawEmailCommand({ Source: FROM(), Destinations: [msg.to], RawMessage: { Data: Buffer.from(buildRaw(msg)) } })); return true; }
    catch (e) { console.error('SES send failed:', e.message); return false; }
  };
  return {
    async confirmed(b) {
      const when = labelET(b.start);
      const prospect = await raw({ to: b.email, replyTo: 'info@atlantacreativeexchange.com', subject: `Your call with Atlanta Creative Exchange: ${when}`, ics: b.meetLink ? null : buildIcs(b),
        html: shell(`<h2 style="margin-top:0">You're booked, ${esc(b.name)}</h2><p><b>${esc(when)}</b> (Eastern Time), 30 minutes.</p><p>${b.meetLink ? `Join on Google Meet: <a href="${esc(b.meetLink)}">${esc(b.meetLink)}</a>` : `Danny will call you at ${esc(b.phone)}.`}</p><p>${b.meetLink ? 'Google is sending you a calendar invite.' : 'A calendar invite is attached.'} To cancel or reschedule, reply to this email or write info@atlantacreativeexchange.com.</p>`) });
      // Owner copy carries the .ics only when no Google event exists, so it can be added to the calendar by hand.
      const owner = await raw({ to: OWNER_EMAIL(), subject: `[ACE Call] ${b.name}: ${when}`, ics: b.meetLink ? null : buildIcs(b),
        html: shell(`<h2 style="margin-top:0">New call booked</h2><p><b>${esc(when)}</b></p><p>${esc(b.name)}<br>${esc(b.email)}<br>${esc(b.phone)}</p><p><b>What they want to build:</b><br>${esc(b.note || '(none)')}</p><p>${esc(whereText(b))}</p>`) });
      let smsOk = false;
      try { await sms.send(new SendTextMessageCommand({ DestinationPhoneNumber: OWNER_PHONE(), OriginationIdentity: ORIGINATION(),
        MessageBody: `New ACE call booked: ${b.name}, ${when}. ${b.meetLink ? 'Meet link in email.' : 'Phone call, no Meet link.'}` })); smsOk = true; }
      catch (e) { console.error('SMS failed:', e.message); }
      return { prospect, owner, sms: smsOk };
    },
    /** Sent by the scheduler 1 hour before the call: branded email to the prospect, short SMS to the owner. */
    async reminder(b) {
      const when = labelET(b.start);
      const prospect = await raw({ to: b.email, replyTo: 'info@atlantacreativeexchange.com', subject: 'Reminder: your call with Atlanta Creative Exchange is in 1 hour',
        html: shell(`<h2 style="margin-top:0">Your call is in 1 hour, ${esc(b.name)}</h2><p><b>${esc(when)}</b> (Eastern Time), 30 minutes.</p><p>${b.meetLink ? `Join on Google Meet: <a href="${esc(b.meetLink)}">${esc(b.meetLink)}</a>` : `Danny will call you at ${esc(b.phone)}.`}</p><p>Need a different time? Reply to this email or write info@atlantacreativeexchange.com to reschedule.</p>`) });
      let smsOk = false;
      try { await sms.send(new SendTextMessageCommand({ DestinationPhoneNumber: OWNER_PHONE(), OriginationIdentity: ORIGINATION(),
        MessageBody: `ACE call in 1 hour: ${b.name}, ${when}. ${b.meetLink ? 'Meet link in your calendar.' : `Phone ${b.phone}.`}` })); smsOk = true; }
      catch (e) { console.error('SMS failed:', e.message); }
      return { prospect, sms: smsOk };
    },
    async cancelled(b) {
      const when = labelET(b.start);
      return raw({ to: b.email, replyTo: 'info@atlantacreativeexchange.com', subject: `Your call on ${when} was cancelled`, ics: b.provider === 'google' ? null : buildIcs(b, 'CANCEL'), method: 'CANCEL',
        html: shell(`<h2 style="margin-top:0">Call cancelled</h2><p>Hi ${esc(b.name)}, your call scheduled for <b>${esc(when)}</b> (Eastern Time) has been cancelled. Reply to this email and we will find another time.</p>`) });
    },
  };
}
