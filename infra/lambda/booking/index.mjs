// ACE-BookingHandler: call booking API (public slots + reserve, owner admin routes).
// Routes (HTTP API zuq0ae5dqf):
//   GET  /booking/slots            public: open slots, start/end only
//   POST /booking/reserve          public: book a slot; needs {token} from a personal booking link
//   POST /booking/link             public: {token} -> prefill (first/last name, email, phone) + booked call, if any
//   GET|PUT /booking/admin/config  owner: weekly template + settings
//   GET  /booking/admin/slots      owner: next 14 days with open/blocked/booked status
//   POST /booking/admin/block      owner: {start|date, blocked}
//   POST /booking/admin/extra      owner: {start, on}
//   GET  /booking/admin/bookings   owner: upcoming bookings
//   GET  /booking/admin/bookings?leadId=<id>  owner: all bookings (any date/status) linked to that lead
//   POST /booking/admin/cancel     owner: {start, id}
//   POST /booking/admin/link       owner: {bookingId, leadId} link/re-link a booking to a lead
//   POST /booking/admin/booking-link  owner: {leadId} -> {url} that lead's personal booking link (created or reused)
// Admin routes require a Cognito JWT (API Gateway JWT authorizer) in group owner or manager.
import { randomUUID, createHash } from 'node:crypto';
import { candidateSlots, openSlots, cellsFor, iso, CALL_MIN, DEFAULT_TEMPLATE, normalizeConfig, dateKey, etParts, TZ } from './slots.mjs';
import { createStore, loadSdk, SlotTakenError } from './store.mjs';
import { createMeeting, cancelMeeting } from './meeting.mjs';
import { createNotifier } from './notify.mjs';
import { createScheduler } from './reminder.mjs';
import { createLeadStore, linkBookingToLead, revertLeadStatus, leadName, CALL_STATUS } from './leads.mjs';
import { deriveToken, hashToken, isTokenShape, bookingUrl } from './token.mjs';

const ORIGINS = ['https://atlantacreativeexchange.com', 'https://www.atlantacreativeexchange.com', 'https://admin.atlantacreativeexchange.com'];
const RATE_LIMIT_PER_HOUR = 5;
const LINK_LOOKUPS_PER_HOUR = 30;
const ADMIN_DAYS = 14;
const MIN = 60000;

const json = (statusCode, body, origin) => ({ statusCode, body: JSON.stringify(body), headers: {
  'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0], 'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS' } });

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const isStart = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s) && !Number.isNaN(Date.parse(s));

function adminClaims(event) {
  const c = event.requestContext?.authorizer?.jwt?.claims;
  if (!c) return null;
  const g = c['cognito:groups'];
  const groups = Array.isArray(g) ? g : String(g || '').replace(/[\[\]]/g, '').split(/[\s,]+/).filter(Boolean);
  return groups.some((x) => x === 'owner' || x === 'manager') ? c : false;
}

export function createHandler(deps) {
  const { store, notifier, now = () => Date.now(), meeting = { create: createMeeting, cancel: cancelMeeting }, scheduler = null,
    leads = null, leadStatus = CALL_STATUS, leadTimeoutMs = 1000, tokenSecret = null } = deps; // leadStatus null = link only, never touch lead status
  // Lead linking must never fail or hold up the booking: bounded wait, errors logged.
  async function withTimeout(p) {
    let timer; p.catch(() => {});
    try { return await Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), leadTimeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
  // tok: the personal-link record. Its lead is linked directly; email matching / lead creation is only the
  // fallback for bookings without a link lead (or when that lead no longer exists).
  async function linkNewBooking(booking, tok) {
    if (!leads) {
      if (!tok?.leadId) return;
      const f = { leadId: tok.leadId, leadName: leadName(tok), leadPrevStatus: null, leadStatusSet: false, leadCreated: false };
      Object.assign(booking, f);
      try { await store.updateBooking(booking.start, booking.id, f); } catch (e) { console.error('lead link failed:', e.message); }
      return;
    }
    try {
      const f = await withTimeout((async () => {
        const lead = (tok?.leadId && await leads.get(tok.leadId)) || await leads.findByEmail(booking.email);
        return linkBookingToLead({ leads, booking, lead, statusValue: leadStatus, newId: randomUUID(), nowIso: new Date(now()).toISOString() });
      })());
      Object.assign(booking, f);
      await store.updateBooking(booking.start, booking.id, f);
    } catch (e) { console.error('lead link failed:', e.message); }
  }
  async function allBookings() { return store.listBookings('0'); }
  const ipKey = (ip) => createHash('sha256').update(String(ip)).digest('hex').slice(0, 24);

  // Personal link -> { hash, tok, booking } (booking = its active booked call, or null); null when invalid.
  // A link whose booking was cancelled (or is gone) is freed again here.
  async function resolveLink(token) {
    if (!isTokenShape(token)) return null;
    const hash = hashToken(token);
    const tok = await store.getToken(hash);
    if (!tok?.leadId) return null;
    if (tok.bookingId) {
      const b = tok.bookingStart ? await store.getBooking(tok.bookingStart, tok.bookingId) : null;
      if (b && b.status !== 'cancelled') return { hash, tok, booking: b };
      await store.releaseToken(hash, tok.bookingId);
      delete tok.bookingId; delete tok.bookingStart;
    }
    return { hash, tok, booking: null };
  }

  async function lookupLink(body, ip, origin) {
    const hits = await store.hit('L' + ipKey(ip), new Date(now()).toISOString().slice(0, 13));
    if (hits > LINK_LOOKUPS_PER_HOUR) return json(429, { error: 'rate_limited' }, origin);
    const r = await resolveLink(body.token);
    if (!r) return json(404, { error: 'invalid_link' }, origin);
    const { tok, booking: b } = r;
    return json(200, { firstName: tok.firstName || '', lastName: tok.lastName || '', email: tok.email || '', phone: tok.phone || '',
      booking: b ? { start: b.start, end: b.end, timezone: TZ, meetLink: b.meetLink || null } : null }, origin);
  }

  async function config() { return normalizeConfig((await store.getConfig()) || DEFAULT_TEMPLATE); }

  async function slotsFor(cfg, days, t) {
    const [blocks, extras, cells] = await Promise.all([store.listBlocks(), store.listExtras(),
      store.lockedCells(iso(t - 40 * MIN), iso(t + (days + 2) * 86400000))]);
    return candidateSlots({ template: cfg, now: t, days, minNoticeMin: cfg.minNoticeMin, noticeMode: cfg.noticeMode, extras, blockedSlots: blocks.slots, blockedDays: blocks.days, lockedCells: cells });
  }

  async function reserve(body, ip, origin) {
    if (body.honeypot) return json(200, { success: true, booking: { start: body.start } }, origin); // silently drop bots
    const name = clean(body.name, 100), email = clean(body.email, 200).toLowerCase(), phone = clean(body.phone, 30), note = clean(body.note, 500);
    if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || phone.replace(/\D/g, '').length < 10 || phone.replace(/\D/g, '').length > 15 || !isStart(body.start))
      return json(400, { error: 'invalid_input' }, origin);
    const t = now();
    const hits = await store.hit(ipKey(ip), new Date(t).toISOString().slice(0, 13));
    if (hits > RATE_LIMIT_PER_HOUR) return json(429, { error: 'rate_limited' }, origin);
    // A personal booking link (from the info form) is required.
    const r = await resolveLink(body.token);
    if (!r) return json(403, { error: 'invalid_link' }, origin);
    if (r.booking) return json(409, { error: 'already_booked' }, origin);
    const { hash, tok } = r;
    const cfg = await config();
    const open = (await slotsFor(cfg, cfg.openDays, t)).filter((s) => s.status === 'open');
    if (!open.some((s) => s.start === body.start)) return json(409, { error: 'slot_taken' }, origin);
    const startMs = Date.parse(body.start);
    const booking = { id: randomUUID(), start: body.start, end: iso(startMs + CALL_MIN * MIN), name, email, phone, note, createdAt: new Date(t).toISOString(), provider: 'phone', tokenHash: hash };
    if (!(await store.claimToken(hash, booking.id, booking.start))) return json(409, { error: 'already_booked' }, origin);
    try { await store.reserve(booking, cellsFor(startMs)); }
    catch (e) {
      await store.releaseToken(hash, booking.id).catch((err) => console.error('token release failed:', err.message));
      if (e instanceof SlotTakenError) return json(409, { error: 'slot_taken' }, origin); throw e;
    }
    // Slot is ours. Create the meeting, record it, then notify; none of these may undo the booking.
    const m = await meeting.create(booking);
    if (m.provider === 'google') {
      Object.assign(booking, { provider: 'google', meetLink: m.meetLink, eventId: m.eventId, calendarId: m.calendarId });
      try { await store.updateBooking(booking.start, booking.id, { provider: 'google', meetLink: m.meetLink, eventId: m.eventId, calendarId: m.calendarId }); }
      catch (e) { console.error('updateBooking failed:', e.message); }
    }
    await linkNewBooking(booking, tok);
    if (scheduler) await scheduler.create(booking, t);
    await notifier.confirmed(booking);
    return json(200, { success: true, booking: { start: booking.start, end: booking.end, timezone: TZ, meetLink: booking.meetLink || null } }, origin);
  }

  // Fired by EventBridge Scheduler 1 hour before a call: { action: 'reminder', bookingId, start }.
  // Does nothing if the booking is gone, cancelled, or already started.
  async function sendReminder(event) {
    const b = event.start && event.bookingId ? await store.getBooking(event.start, event.bookingId) : null;
    if (!b || b.status === 'cancelled' || Date.parse(b.start) <= now()) return { skipped: true };
    await notifier.reminder(b);
    return { sent: true };
  }
  return async function handler(event) {
    if (event?.action === 'reminder') return sendReminder(event);
    const method = (event.requestContext?.http?.method || event.httpMethod || 'GET').toUpperCase();
    const path = event.rawPath || event.path || '';
    const origin = event.headers?.origin || event.headers?.Origin || '';
    if (method === 'OPTIONS') return json(204, {}, origin);
    let body = {};
    if (event.body) { try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body); } catch { return json(400, { error: 'bad_json' }, origin); } }
    const t = now();
    try {
      if (path.endsWith('/booking/slots') && method === 'GET') {
        const cfg = await config();
        const slots = (await slotsFor(cfg, cfg.openDays, t)).filter((s) => s.status === 'open').map(({ start, end }) => ({ start, end }));
        return json(200, { timezone: TZ, durationMin: CALL_MIN, days: cfg.openDays, slots }, origin);
      }
      if (path.endsWith('/booking/reserve') && method === 'POST') {
        const ip = event.requestContext?.http?.sourceIp || event.headers?.['x-forwarded-for']?.split(',')[0] || 'unknown';
        return await reserve(body, ip, origin);
      }
      if (path.endsWith('/booking/link') && method === 'POST') {
        const ip = event.requestContext?.http?.sourceIp || event.headers?.['x-forwarded-for']?.split(',')[0] || 'unknown';
        return await lookupLink(body, ip, origin);
      }
      if (path.includes('/booking/admin/')) {
        const claims = adminClaims(event);
        if (claims === null) return json(401, { error: 'unauthorized' }, origin);
        if (claims === false) return json(403, { error: 'forbidden' }, origin);
        const sub = path.split('/booking/admin/')[1];
        if (sub === 'config' && method === 'GET') return json(200, { config: await config() }, origin);
        if (sub === 'config' && method === 'PUT') {
          let cfg; try { cfg = normalizeConfig(body.config); } catch (e) { return json(400, { error: e.message }, origin); }
          await store.putConfig(cfg); return json(200, { config: cfg }, origin);
        }
        if (sub === 'slots' && method === 'GET') {
          const cfg = await config();
          return json(200, { timezone: TZ, slots: await slotsFor(cfg, ADMIN_DAYS, t) }, origin);
        }
        if (sub === 'block' && method === 'POST') {
          if (isStart(body.start)) await store.setBlock(`SLOT#${body.start}`, !!body.blocked);
          else if (/^\d{4}-\d{2}-\d{2}$/.test(body.date || '')) await store.setBlock(`DAY#${body.date}`, !!body.blocked);
          else return json(400, { error: 'invalid_input' }, origin);
          return json(200, { success: true }, origin);
        }
        if (sub === 'extra' && method === 'POST') {
          if (!isStart(body.start)) return json(400, { error: 'invalid_input' }, origin);
          if (body.on && Date.parse(body.start) < t) return json(400, { error: 'in_the_past' }, origin);
          await store.setExtra(body.start, !!body.on); return json(200, { success: true }, origin);
        }
        if (sub === 'bookings' && method === 'GET') {
          const leadId = event.queryStringParameters?.leadId;
          const items = leadId ? (await allBookings()).filter((b) => b.leadId === leadId) : await store.listBookings(iso(t - 60 * MIN));
          return json(200, { bookings: items.map(({ pk, sk, tokenHash, ...b }) => b) }, origin);
        }
        if (sub === 'cancel' && method === 'POST') {
          if (!isStart(body.start) || !body.id) return json(400, { error: 'invalid_input' }, origin);
          const b = await store.getBooking(body.start, body.id);
          if (!b) return json(404, { error: 'not_found' }, origin);
          const ok = await store.cancel(b.start, b.id, cellsFor(Date.parse(b.start)));
          if (!ok) return json(409, { error: 'already_cancelled' }, origin);
          if (b.tokenHash) { try { await store.releaseToken(b.tokenHash, b.id); } catch (e) { console.error('token release failed:', e.message); } }
          if (scheduler) await scheduler.remove(b);
          await meeting.cancel(b);
          await notifier.cancelled(b);
          if (b.leadId) {
            try { if (await withTimeout(revertLeadStatus({ leads, booking: b, statusValue: leadStatus }))) await store.updateBooking(b.start, b.id, { leadStatusSet: false }); }
            catch (e) { console.error('lead revert failed:', e.message); }
          }
          return json(200, { success: true }, origin);
        }
        if (sub === 'booking-link' && method === 'POST') {
          const leadId = clean(body.leadId, 100);
          if (!leadId) return json(400, { error: 'invalid_input' }, origin);
          if (!leads || !tokenSecret) return json(503, { error: 'links_unavailable' }, origin);
          const lead = await leads.get(leadId);
          if (!lead) return json(404, { error: 'lead_not_found' }, origin);
          const token = deriveToken(tokenSecret, leadId);
          const created = await store.putToken(hashToken(token), { leadId, firstName: lead.firstName || '', lastName: lead.lastName === '-' ? '' : (lead.lastName || ''),
            email: String(lead.email || '').trim().toLowerCase(), phone: lead.phone || '', createdAt: new Date(t).toISOString() });
          return json(200, { url: bookingUrl(token), created }, origin);
        }
        if (sub === 'link' && method === 'POST') {
          const bookingId = clean(body.bookingId, 100), leadId = clean(body.leadId, 100);
          if (!bookingId || !leadId) return json(400, { error: 'invalid_input' }, origin);
          if (!leads) return json(503, { error: 'leads_unavailable' }, origin);
          const b = (await allBookings()).find((x) => x.id === bookingId);
          if (!b) return json(404, { error: 'not_found' }, origin);
          const lead = await leads.get(leadId);
          if (!lead) return json(404, { error: 'lead_not_found' }, origin);
          if (b.leadId === leadId) return json(200, { success: true, unchanged: true, leadId, leadName: b.leadName || null }, origin);
          const active = b.status !== 'cancelled';
          if (b.leadId) { try { await revertLeadStatus({ leads, booking: b, statusValue: leadStatus }); } catch (e) { console.error('lead revert failed:', e.message); } }
          const f = active ? await linkBookingToLead({ leads, booking: b, lead, statusValue: leadStatus })
            : { leadId, leadName: leadName(lead), leadPrevStatus: null, leadStatusSet: false, leadCreated: false };
          await store.updateBooking(b.start, b.id, f);
          return json(200, { success: true, leadId, leadName: f.leadName, leadStatusSet: f.leadStatusSet }, origin);
        }
      }
      return json(404, { error: 'not_found' }, origin);
    } catch (e) {
      console.error('booking handler error:', e.message);
      return json(500, { error: 'server_error' }, origin);
    }
  };
}

// --- Lambda entry: wires real AWS clients lazily on first invoke ---
let real;
export async function handler(event) {
  if (!real) {
    const { client, C } = await loadSdk();
    const { SESClient, SendRawEmailCommand } = await import('@aws-sdk/client-ses');
    const { PinpointSMSVoiceV2Client, SendTextMessageCommand } = await import('@aws-sdk/client-pinpoint-sms-voice-v2');
    // @aws-sdk/client-scheduler is bundled in the nodejs20.x Lambda runtime; no packaging needed.
    const { SchedulerClient, CreateScheduleCommand, DeleteScheduleCommand } = await import('@aws-sdk/client-scheduler');
    const region = process.env.AWS_REGION || 'us-east-1';
    // Lead linking needs QUOTE_TABLE; LEAD_CALL_STATUS=on also enables the call_scheduled status (needs the Quote enum deployed).
    const leads = process.env.QUOTE_TABLE ? createLeadStore({ client, C, table: process.env.QUOTE_TABLE }) : null;
    real = createHandler({
      leads, leadStatus: process.env.LEAD_CALL_STATUS === 'on' ? CALL_STATUS : null,
      tokenSecret: process.env.BOOKING_TOKEN_SECRET || null, // same value as on ACE-QuoteHandler
      store: createStore({ client, C, table: process.env.BOOKING_TABLE || 'ACE-Booking' }),
      scheduler: createScheduler({ client: new SchedulerClient({ region }), CreateScheduleCommand, DeleteScheduleCommand }),
      notifier: createNotifier({ ses: new SESClient({ region }), sms: new PinpointSMSVoiceV2Client({ region }), SendRawEmailCommand, SendTextMessageCommand }),
    });
  }
  return real(event);
}
