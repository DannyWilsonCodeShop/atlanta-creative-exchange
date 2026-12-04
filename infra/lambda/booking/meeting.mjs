// The createMeeting seam. Primary path: Google Calendar event with a Google Meet
// link on info@atlantacreativeexchange.com (service account + domain-wide
// delegation, credentials in AWS Secrets Manager). Fallback when the secret is not
// configured or Google fails: no event, the call is a phone call, and notify.mjs
// attaches a standard .ics invite. Secrets are never logged.
import { createSign } from 'node:crypto';

export const GOOGLE_SECRET_ID = () => process.env.GOOGLE_SECRET_ID || ''; // e.g. ace/google-calendar
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const b64u = (b) => Buffer.from(b).toString('base64url');

let secretCache; // { value, at }
export async function defaultGetSecret(id) {
  if (secretCache && Date.now() - secretCache.at < 300000) return secretCache.value;
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const r = await new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' }).send(new GetSecretValueCommand({ SecretId: id }));
  const value = JSON.parse(r.SecretString);
  secretCache = { value, at: Date.now() };
  return value;
}

/** Access token for the calendar scope. Service account JSON {client_email, private_key, impersonate} or OAuth {client_id, client_secret, refresh_token}. */
export async function googleToken(secret, fetchFn = fetch, nowSec = Math.floor(Date.now() / 1000)) {
  let params;
  if (secret.private_key) {
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64u(JSON.stringify({ iss: secret.client_email, sub: secret.impersonate || 'info@atlantacreativeexchange.com',
      scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: nowSec, exp: nowSec + 3600 }));
    const sig = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(secret.private_key).toString('base64url');
    params = { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` };
  } else if (secret.refresh_token) {
    params = { grant_type: 'refresh_token', client_id: secret.client_id, client_secret: secret.client_secret, refresh_token: secret.refresh_token };
  } else throw new Error('Google secret has neither private_key nor refresh_token');
  const r = await fetchFn('https://oauth2.googleapis.com/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error(`Google token request failed (${r.status} ${j.error || ''})`);
  return j.access_token;
}

export function eventBody(b) {
  return {
    summary: 'Atlanta Creative Exchange: App Planning Call',
    description: `A 30-minute call with Atlanta Creative Exchange to talk through the app you want to build.\n\nJoin on Google Meet: the link is on this invite.\nSite: https://atlantacreativeexchange.com\n\nGuest: ${b.name} (${b.email}, ${b.phone})\nWhat they want to build: ${b.note || '(none given)'}`,
    start: { dateTime: b.start, timeZone: 'America/New_York' },
    end: { dateTime: b.end, timeZone: 'America/New_York' },
    attendees: [{ email: b.email, displayName: b.name }],
    conferenceData: { createRequest: { requestId: `ace-${b.id}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    // Owner is reminded 1 hour before; Google does not let the organizer set guests' reminders.
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }, { method: 'email', minutes: 60 }] },
  };
}

/**
 * createMeeting(booking, deps) -> { provider: 'google'|'phone', meetLink?, eventId? }
 * deps: { getSecret(id), fetch }. Never throws; falls back to 'phone'.
 */
export async function createMeeting(booking, deps = {}) {
  const id = GOOGLE_SECRET_ID();
  if (!id) return { provider: 'phone', reason: 'not_configured' };
  const fetchFn = deps.fetch || fetch;
  try {
    const secret = await (deps.getSecret || defaultGetSecret)(id);
    const token = await googleToken(secret, fetchFn);
    const cal = encodeURIComponent(secret.calendarId || 'primary');
    // sendUpdates=all: Google emails the prospect a real invite (Accept/Decline + Meet link).
    const r = await fetchFn(`https://www.googleapis.com/calendar/v3/calendars/${cal}/events?conferenceDataVersion=1&sendUpdates=all`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(eventBody(booking)) });
    const ev = await r.json();
    if (!r.ok) throw new Error(`Calendar insert failed (${r.status} ${ev?.error?.message || ''})`);
    const meetLink = ev.hangoutLink || ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri;
    if (!meetLink) throw new Error('Calendar event created without a Meet link');
    return { provider: 'google', meetLink, eventId: ev.id, calendarId: secret.calendarId || 'primary' };
  } catch (e) {
    console.error('createMeeting fell back to phone:', e.message);
    return { provider: 'phone', reason: 'google_error' };
  }
}

/** Remove the Google event for a cancelled booking. Never throws. */
export async function cancelMeeting(booking, deps = {}) {
  if (booking.provider !== 'google' || !booking.eventId) return false;
  const fetchFn = deps.fetch || fetch;
  try {
    const secret = await (deps.getSecret || defaultGetSecret)(GOOGLE_SECRET_ID());
    const token = await googleToken(secret, fetchFn);
    const cal = encodeURIComponent(booking.calendarId || secret.calendarId || 'primary');
    const r = await fetchFn(`https://www.googleapis.com/calendar/v3/calendars/${cal}/events/${encodeURIComponent(booking.eventId)}?sendUpdates=all`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    return r.ok || r.status === 410 || r.status === 404;
  } catch (e) { console.error('cancelMeeting failed:', e.message); return false; }
}
