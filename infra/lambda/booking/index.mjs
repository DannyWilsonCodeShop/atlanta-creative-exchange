// ACE-BookingHandler: call booking API (public slots + reserve, owner admin routes).
// Routes (HTTP API zuq0ae5dqf):
//   GET  /booking/slots            public: open slots, start/end only
//   POST /booking/reserve          public: book a slot
//   GET|PUT /booking/admin/config  owner: weekly template + settings
//   GET  /booking/admin/slots      owner: next 14 days with open/blocked/booked status
//   POST /booking/admin/block      owner: {start|date, blocked}
//   POST /booking/admin/extra      owner: {start, on}
//   GET  /booking/admin/bookings   owner: upcoming bookings
//   POST /booking/admin/cancel     owner: {start, id}
// Admin routes require a Cognito JWT (API Gateway JWT authorizer) in group owner or manager.
import { randomUUID, createHash } from 'node:crypto';
import { candidateSlots, openSlots, cellsFor, iso, CALL_MIN, DEFAULT_TEMPLATE, normalizeConfig, dateKey, etParts, TZ } from './slots.mjs';
import { createStore, loadSdk, SlotTakenError } from './store.mjs';
import { createMeeting, cancelMeeting } from './meeting.mjs';
import { createNotifier } from './notify.mjs';
import { createScheduler } from './reminder.mjs';

const ORIGINS = ['https://atlantacreativeexchange.com', 'https://www.atlantacreativeexchange.com', 'https://admin.atlantacreativeexchange.com'];
const RATE_LIMIT_PER_HOUR = 5;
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
  const { store, notifier, now = () => Date.now(), meeting = { create: createMeeting, cancel: cancelMeeting }, scheduler = null } = deps;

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
    const hits = await store.hit(createHash('sha256').update(String(ip)).digest('hex').slice(0, 24), new Date(t).toISOString().slice(0, 13));
    if (hits > RATE_LIMIT_PER_HOUR) return json(429, { error: 'rate_limited' }, origin);
    const cfg = await config();
    const open = (await slotsFor(cfg, cfg.openDays, t)).filter((s) => s.status === 'open');
    if (!open.some((s) => s.start === body.start)) return json(409, { error: 'slot_taken' }, origin);
    const startMs = Date.parse(body.start);
    const booking = { id: randomUUID(), start: body.start, end: iso(startMs + CALL_MIN * MIN), name, email, phone, note, createdAt: new Date(t).toISOString(), provider: 'phone' };
    try { await store.reserve(booking, cellsFor(startMs)); }
    catch (e) { if (e instanceof SlotTakenError) return json(409, { error: 'slot_taken' }, origin); throw e; }
    // Slot is ours. Create the meeting, record it, then notify; none of these may undo the booking.
    const m = await meeting.create(booking);
    if (m.provider === 'google') {
      Object.assign(booking, { provider: 'google', meetLink: m.meetLink, eventId: m.eventId, calendarId: m.calendarId });
      try { await store.updateBooking(booking.start, booking.id, { provider: 'google', meetLink: m.meetLink, eventId: m.eventId, calendarId: m.calendarId }); }
      catch (e) { console.error('updateBooking failed:', e.message); }
    }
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
          const items = await store.listBookings(iso(t - 60 * MIN));
          return json(200, { bookings: items.map(({ pk, sk, ...b }) => b) }, origin);
        }
        if (sub === 'cancel' && method === 'POST') {
          if (!isStart(body.start) || !body.id) return json(400, { error: 'invalid_input' }, origin);
          const b = await store.getBooking(body.start, body.id);
          if (!b) return json(404, { error: 'not_found' }, origin);
          const ok = await store.cancel(b.start, b.id, cellsFor(Date.parse(b.start)));
          if (!ok) return json(409, { error: 'already_cancelled' }, origin);
          if (scheduler) await scheduler.remove(b);
          await meeting.cancel(b);
          await notifier.cancelled(b);
          return json(200, { success: true }, origin);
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
    real = createHandler({
      store: createStore({ client, C, table: process.env.BOOKING_TABLE || 'ACE-Booking' }),
      scheduler: createScheduler({ client: new SchedulerClient({ region }), CreateScheduleCommand, DeleteScheduleCommand }),
      notifier: createNotifier({ ses: new SESClient({ region }), sms: new PinpointSMSVoiceV2Client({ region }), SendRawEmailCommand, SendTextMessageCommand }),
    });
  }
  return real(event);
}
