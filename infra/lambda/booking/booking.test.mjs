// Run: node --test infra/lambda/booking/   (no AWS, no network, no node_modules)
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { candidateSlots, openSlots, zonedToUtc, etParts, cellsFor, iso, normalizeConfig } from './slots.mjs';
import { createStore } from './store.mjs';
import { createHandler } from './index.mjs';
import { createNotifier, buildRaw, buildIcs } from './notify.mjs';
import { createMeeting, googleToken, eventBody } from './meeting.mjs';
import { createScheduler } from './reminder.mjs';
import { createLeadStore, leadItemFromBooking } from './leads.mjs';
import { deriveToken, hashToken, isTokenShape } from './token.mjs';

// ---------- in-memory DynamoDB emulating the commands the store uses ----------
class Cmd { constructor(i) { this.input = i; this.kind = new.target.name; } }
const C = Object.fromEntries(['GetCommand', 'PutCommand', 'DeleteCommand', 'UpdateCommand', 'QueryCommand', 'TransactWriteCommand']
  .map((n) => [n, { [n]: class extends Cmd {} }[n]]));
function fakeDb() {
  const rows = new Map(); const k = (pk, sk) => `${pk}\u0000${sk}`;
  const err = () => Object.assign(new Error('cancelled'), { name: 'TransactionCanceledException' });
  const put = (i, cond) => { if (cond?.includes('attribute_not_exists') && rows.has(k(i.pk, i.sk))) throw err(); rows.set(k(i.pk, i.sk), { ...i }); };
  const ccf = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
  const upd = (inp, tx = true) => {
    const key = k(inp.Key.pk, inp.Key.sk); const row = rows.get(key) || { ...inp.Key };
    const v = inp.ExpressionAttributeValues, n = inp.ExpressionAttributeNames || {};
    const fail = () => { throw tx ? err() : ccf(); };
    const cond = inp.ConditionExpression || '';
    if (cond.includes('#s = :ok') && row.status !== v[':ok']) fail();
    if (cond.includes('attribute_exists(pk)') && !rows.has(key)) fail();
    if (cond.includes('attribute_not_exists(#bid)') && row.bookingId) fail();
    if (cond === '#bid = :b' && row.bookingId !== v[':b']) fail();
    if (inp.UpdateExpression.startsWith('ADD hits')) { row.hits = (row.hits || 0) + 1; row.ttl = v[':ttl']; }
    else if (inp.UpdateExpression.includes('#s = :c')) { row.status = v[':c']; row.cancelledAt = v[':t']; }
    else if (inp.UpdateExpression.startsWith('REMOVE ')) { for (const a of inp.UpdateExpression.slice(7).split(', ')) delete row[n[a]]; }
    else for (const m of inp.UpdateExpression.slice(4).split(', ')) { const [a, b] = m.split(' = '); row[n[a]] = v[b]; }
    rows.set(key, row); return row;
  };
  return { rows, async send(c) {
    const i = c.input;
    switch (c.kind) {
      case 'GetCommand': return { Item: rows.get(k(i.Key.pk, i.Key.sk)) };
      case 'PutCommand': try { put(i.Item, i.ConditionExpression); } catch { throw ccf(); } return {};
      case 'DeleteCommand': rows.delete(k(i.Key.pk, i.Key.sk)); return {};
      case 'UpdateCommand': return { Attributes: { hits: upd(i, false).hits } };
      case 'QueryCommand': {
        // Real DynamoDB rejects names/values that the expression does not use.
        for (const n of [...Object.keys(i.ExpressionAttributeNames || {}), ...Object.keys(i.ExpressionAttributeValues || {})]) {
          if (!i.KeyConditionExpression.includes(n)) throw new Error(`${n} provided in ExpressionAttribute maps but unused in expressions`);
        }
        const v = i.ExpressionAttributeValues; let items = [...rows.values()].filter((r) => r.pk === v[':pk']);
        if (v[':f']) items = items.filter((r) => r.sk >= v[':f']);
        if (v[':a']) items = items.filter((r) => r.sk >= v[':a'] && r.sk <= v[':b']);
        return { Items: items.sort((a, b) => a.sk.localeCompare(b.sk)) };
      }
      case 'TransactWriteCommand': {
        const snap = new Map(rows);
        try { for (const t of i.TransactItems) { if (t.Put) put(t.Put.Item, t.Put.ConditionExpression); else if (t.Delete) rows.delete(k(t.Delete.Key.pk, t.Delete.Key.sk)); else upd(t.Update); } }
        catch (e) { rows.clear(); snap.forEach((val, key) => rows.set(key, val)); throw e; }
        return {};
      }
    }
  } };
}

// ---------------------------------- slot generation ----------------------------------
const WED = { weekly: { 3: [{ start: '10:00', end: '12:00' }] } };
test('slots are 30 min with a 5 min buffer (35 min step) and end inside the window', () => {
  // Wed 2025-06-04 10:00 EDT; now = Mon 9am EDT
  const now = Date.parse('2025-06-02T13:00:00Z');
  const s = openSlots({ template: WED, now, days: 7 });
  const starts = s.map((x) => etParts(Date.parse(x.start))).map((p) => `${p.h}:${String(p.min).padStart(2, '0')}`);
  assert.deepEqual(starts, ['10:00', '10:35', '11:10']); // 11:45 would end 12:15 > window
  assert.equal(Date.parse(s[0].end) - Date.parse(s[0].start), 30 * 60000);
  assert.equal(Date.parse(s[1].start) - Date.parse(s[0].end), 5 * 60000);
  assert.equal(s[0].start, '2025-06-04T14:00:00Z'); // EDT = UTC-4
});
test('Eastern time is correct either side of DST (spring forward 2025-03-09, fall back 2025-11-02)', () => {
  const hours = (now, template, days) => openSlots({ template, now, days }).map((x) => x.start);
  const SUN_MON = { weekly: { 0: [{ start: '10:00', end: '10:30' }], 1: [{ start: '10:00', end: '10:30' }] } };
  assert.deepEqual(hours(Date.parse('2025-03-08T12:00:00Z'), SUN_MON, 3), ['2025-03-09T14:00:00Z', '2025-03-10T14:00:00Z']); // Sun 10:00 EDT; Sat is not in template
  const sat = Date.parse('2025-03-07T12:00:00Z'); // Fri: before the change, Sat/Sun/Mon
  const all = openSlots({ template: { weekly: { 6: [{ start: '10:00', end: '10:30' }], 0: [{ start: '10:00', end: '10:30' }] } }, now: sat, days: 4 }).map((x) => x.start);
  assert.deepEqual(all, ['2025-03-08T15:00:00Z', '2025-03-09T14:00:00Z']); // EST -5 then EDT -4
  const fall = openSlots({ template: { weekly: { 6: [{ start: '10:00', end: '10:30' }], 0: [{ start: '10:00', end: '10:30' }] } }, now: Date.parse('2025-11-01T00:00:00Z'), days: 3 }).map((x) => x.start);
  assert.deepEqual(fall, ['2025-11-01T14:00:00Z', '2025-11-02T15:00:00Z']); // EDT -4 then EST -5
});
test('a wall time inside the spring-forward gap is skipped', () => {
  assert.equal(zonedToUtc(2025, 3, 9, 2, 30), null);
  assert.equal(zonedToUtc(2025, 3, 9, 3, 0), Date.parse('2025-03-09T07:00:00Z'));
});
test('past slots and slots inside the minimum notice are excluded', () => {
  const now = Date.parse('2025-06-04T14:30:00Z'); // 10:30 EDT Wed
  assert.deepEqual(openSlots({ template: WED, now, days: 1, minNoticeMin: 0 }).map((s) => s.start), ['2025-06-04T14:35:00Z', '2025-06-04T15:10:00Z']);
  assert.deepEqual(openSlots({ template: WED, now, days: 1, minNoticeMin: 120 }), []);
});
test('blocked slots, blocked days and booked cells change status; extras add slots', () => {
  const now = Date.parse('2025-06-02T13:00:00Z');
  const base = { template: WED, now, days: 7, minNoticeMin: 0 };
  assert.equal(candidateSlots({ ...base, blockedSlots: new Set(['2025-06-04T14:00:00Z']) })[0].status, 'blocked');
  assert.ok(candidateSlots({ ...base, blockedDays: new Set(['2025-06-04']) }).every((s) => s.status === 'blocked'));
  assert.equal(candidateSlots({ ...base, lockedCells: new Set(cellsFor(Date.parse('2025-06-04T14:35:00Z'))) })[1].status, 'booked');
  const ex = openSlots({ ...base, extras: ['2025-06-05T20:00:00Z', '2025-07-30T20:00:00Z'] }).map((s) => s.start);
  assert.ok(ex.includes('2025-06-05T20:00:00Z') && !ex.includes('2025-07-30T20:00:00Z'));
});
test('normalizeConfig rejects bad windows and clamps openDays', () => {
  assert.throws(() => normalizeConfig({ weekly: { 1: [{ start: '12:00', end: '09:00' }] } }));
  assert.equal(normalizeConfig({ weekly: {}, openDays: 99 }).openDays, 7);
  assert.equal(normalizeConfig({ weekly: {}, openDays: 14 }).openDays, 14);
});

const ALLDAYS = { weekly: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, [{ start: '09:00', end: '10:00' }]])) };
const firstNextDay = (iso8601) => openSlots({ template: ALLDAYS, now: Date.parse(iso8601), days: 7, noticeMode: 'nextDay' });
test('nextDay notice: Monday 11pm and Monday 8am both exclude Monday and include Tuesday', () => {
  for (const now of ['2025-06-03T03:00:00Z' /* Mon 23:00 EDT */, '2025-06-02T12:00:00Z' /* Mon 08:00 EDT */]) {
    const s = firstNextDay(now).map((x) => x.start);
    assert.equal(s[0], '2025-06-03T13:00:00Z'); // Tue 09:00 EDT
    assert.ok(s.every((x) => etParts(Date.parse(x)).d !== 2));
    assert.equal(s.length, 7); // Tue..Mon
  }
});
test('nextDay notice uses Eastern calendar days across DST changes and month ends', () => {
  // Sat 03-08 23:30 EST: next day is the 23-hour day Sun 03-09 (09:00 EDT = 13:00Z)
  assert.equal(firstNextDay('2025-03-09T04:30:00Z')[0].start, '2025-03-09T13:00:00Z');
  // Sun 03-09 00:30 EST: the day itself is excluded, first is Mon 03-10 09:00 EDT
  assert.equal(firstNextDay('2025-03-09T05:30:00Z')[0].start, '2025-03-10T13:00:00Z');
  // Sat 11-01 23:30 EDT: next day is the 25-hour day Sun 11-02 (09:00 EST = 14:00Z)
  assert.equal(firstNextDay('2025-11-02T03:30:00Z')[0].start, '2025-11-02T14:00:00Z');
  // Sun 11-02 23:30 EST: first is Mon 11-03 09:00 EST
  assert.equal(firstNextDay('2025-11-03T04:30:00Z')[0].start, '2025-11-03T14:00:00Z');
  // Mon 06-30 10:00 EDT -> Tue 07-01
  assert.equal(firstNextDay('2025-06-30T14:00:00Z')[0].start, '2025-07-01T13:00:00Z');
});
test('normalizeConfig: unset -> nextDay; stored numeric notice (minNoticeMin or legacy minNoticeHours) stays hours', () => {
  assert.equal(normalizeConfig({ weekly: {} }).noticeMode, 'nextDay');
  assert.deepEqual(normalizeConfig({ weekly: {}, minNoticeMin: 180 }), { weekly: {}, openDays: 7, noticeMode: 'hours', minNoticeMin: 180 });
  assert.deepEqual(normalizeConfig({ weekly: {}, minNoticeHours: 4 }), { weekly: {}, openDays: 7, noticeMode: 'hours', minNoticeMin: 240 });
  assert.equal(normalizeConfig({ weekly: {}, noticeMode: 'nextDay', minNoticeMin: 180 }).noticeMode, 'nextDay');
});
test('public slots: default config hides today; legacy hours config still offers same-day slots', async () => {
  const run = async (cfg) => {
    const store = createStore({ client: fakeDb(), C, table: 'T' });
    if (cfg) await store.putConfig(cfg);
    const h = createHandler({ store, notifier: {}, now: () => Date.parse('2025-06-04T14:00:00Z') /* Wed 10:00 EDT */ });
    const r = await h({ rawPath: '/booking/slots', requestContext: { http: { method: 'GET' } } });
    return JSON.parse(r.body).slots.map((s) => s.start);
  };
  const wed = { weekly: { 3: [{ start: '12:00', end: '13:00' }], 4: [{ start: '12:00', end: '13:00' }] }, openDays: 7 };
  assert.deepEqual(await run(wed), ['2025-06-05T16:00:00Z', '2025-06-11T16:00:00Z']); // Thu, then next Wed; today excluded
  assert.deepEqual((await run({ ...wed, minNoticeMin: 60 }))[0], '2025-06-04T16:00:00Z'); // legacy: Wed same-day kept
});
// ---------------------------------- store: double booking ----------------------------------
const mk = (start, id) => ({ id, start, end: iso(Date.parse(start) + 1800000), name: 'A', email: 'a@b.co', phone: '4045551212', note: '' });
test('store.reserve: a second booking of the same slot or an overlapping one is rejected, a 35-minute-later one is allowed', async () => {
  const db = fakeDb(); const store = createStore({ client: db, C, table: 'T' });
  const t0 = Date.parse('2025-06-04T14:00:00Z');
  await store.reserve(mk(iso(t0), '1'), cellsFor(t0));
  await assert.rejects(store.reserve(mk(iso(t0), '2'), cellsFor(t0)), { name: 'SlotTakenError' });
  const t30 = t0 + 30 * 60000; // starts inside the previous call's buffer
  await assert.rejects(store.reserve(mk(iso(t30), '3'), cellsFor(t30)), { name: 'SlotTakenError' });
  const t35 = t0 + 35 * 60000;
  await store.reserve(mk(iso(t35), '4'), cellsFor(t35));
  assert.equal([...db.rows.values()].filter((r) => r.pk === 'BOOKING').length, 2); // failed attempts left nothing behind
});
test('store.reserve: parallel attempts produce exactly one winner', async () => {
  const db = fakeDb(); const store = createStore({ client: db, C, table: 'T' });
  const t0 = Date.parse('2025-06-04T14:00:00Z');
  const r = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => store.reserve(mk(iso(t0), String(i)), cellsFor(t0))));
  assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
});

// ---------------------------------- handler ----------------------------------
function setup({ now = Date.parse('2025-06-02T13:00:00Z'), meeting, scheduler } = {}) {
  const db = fakeDb(); const store = createStore({ client: db, C, table: 'T' });
  const sent = { emails: [], sms: [] };
  class Raw { constructor(i) { this.i = i; } } class Txt { constructor(i) { this.i = i; } }
  const notifier = createNotifier({ ses: { send: async (c) => { sent.emails.push(c.i); } }, sms: { send: async (c) => { sent.sms.push(c.i); } }, SendRawEmailCommand: Raw, SendTextMessageCommand: Txt });
  const h = createHandler({ store, notifier, scheduler, now: () => now, tokenSecret: SECRET, meeting: meeting || { create: async () => ({ provider: 'phone' }), cancel: async () => false } });
  const call = async (method, path, body, extra = {}) => { body = await withToken(store, body); const r = await h({ rawPath: path, requestContext: { http: { method, sourceIp: extra.ip || '1.1.1.1' }, ...(extra.rc || {}) }, body: body && JSON.stringify(body), headers: { origin: 'https://atlantacreativeexchange.com' } }); return { ...r, json: JSON.parse(r.body) }; };
  return { db, store, sent, call };
}
// token: 'auto' in a request body = a fresh personal link (as created by the info form) for lead `auto-N`, which is not in the Quote table.
const SECRET = 'test-secret';
let autoN = 0;
async function seedLink(store, leadId, extra = {}) {
  const token = deriveToken(SECRET, leadId);
  await store.putToken(hashToken(token), { leadId, firstName: 'Pat', lastName: 'Prospect', email: 'pat@example.com', phone: '(404) 555-1212', ...extra });
  return token;
}
async function withToken(store, body) { return body?.token === 'auto' ? { ...body, token: await seedLink(store, `auto-${++autoN}`) } : body; }
const WED_CFG = { config: { weekly: { 3: [{ start: '10:00', end: '12:00' }] }, openDays: 7, minNoticeMin: 0 } };
const OWNER = { authorizer: { jwt: { claims: { 'cognito:groups': '[owner]' } } } };
const good = (start) => ({ start, name: 'Pat Prospect', email: 'Pat@Example.com', phone: '(404) 555-1212', note: 'A booking app', token: 'auto' });

test('public slots list only start/end; booked slot disappears immediately', async () => {
  const s = setup();
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  let r = await s.call('GET', '/booking/slots');
  assert.deepEqual(r.json.slots.map((x) => x.start), ['2025-06-04T14:00:00Z', '2025-06-04T14:35:00Z', '2025-06-04T15:10:00Z']);
  assert.deepEqual(Object.keys(r.json.slots[0]).sort(), ['end', 'start']);
  assert.equal(r.json.timezone, 'America/New_York');
  r = await s.call('POST', '/booking/reserve', good('2025-06-04T14:35:00Z'));
  assert.equal(r.statusCode, 200);
  r = await s.call('GET', '/booking/slots');
  assert.deepEqual(r.json.slots.map((x) => x.start), ['2025-06-04T14:00:00Z', '2025-06-04T15:10:00Z']);
  assert.ok(!JSON.stringify(r.json).includes('Pat'));
});
test('reserve: second booking of the same slot gets 409; confirmation email, owner email and SMS are sent', async () => {
  const s = setup();
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  assert.equal((await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'))).statusCode, 200);
  assert.equal((await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), email: 'x@y.co' })).statusCode, 409);
  assert.equal(s.sent.emails.length, 2); // prospect + owner, once
  assert.deepEqual(s.sent.emails.map((e) => e.Destinations[0]).sort(), ['pat@example.com', 'wilson.danny@me.com']);
  assert.equal(s.sent.sms.length, 1);
  assert.equal(s.sent.sms[0].DestinationPhoneNumber, '+14048037330');
  assert.match(Buffer.from(s.sent.emails[0].RawMessage.Data).toString(), /text\/calendar/);
});
test('reserve: validation, honeypot, non-offered slot, rate limit', async () => {
  const s = setup();
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  assert.equal((await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), email: 'nope' })).statusCode, 400);
  assert.equal((await s.call('POST', '/booking/reserve', good('2025-06-04T14:07:00Z'))).statusCode, 409); // not an offered slot
  const bot = await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), honeypot: 'x' });
  assert.equal(bot.statusCode, 200); assert.equal(s.sent.emails.length, 0);
  assert.equal((await s.call('GET', '/booking/slots')).json.slots.length, 3); // bot did not take the slot
  const codes = []; for (let i = 0; i < 7; i++) codes.push((await s.call('POST', '/booking/reserve', good('2025-06-04T14:07:00Z'), { ip: '9.9.9.9' })).statusCode);
  assert.deepEqual(codes.slice(-2), [429, 429]);
});
test('admin routes: 401 without JWT claims, 403 for non-owner groups', async () => {
  const s = setup();
  assert.equal((await s.call('GET', '/booking/admin/config')).statusCode, 401);
  assert.equal((await s.call('GET', '/booking/admin/config', null, { rc: { authorizer: { jwt: { claims: { 'cognito:groups': '[customer]' } } } } })).statusCode, 403);
  assert.equal((await s.call('GET', '/booking/admin/config', null, { rc: OWNER })).statusCode, 200);
});
test('admin: block slot and day hide slots; extra adds one; cancel frees the slot and emails the prospect', async () => {
  const s = setup();
  const a = (m, p, b) => s.call(m, p, b, { rc: OWNER });
  await a('PUT', '/booking/admin/config', WED_CFG);
  await a('POST', '/booking/admin/block', { start: '2025-06-04T14:00:00Z', blocked: true });
  assert.equal((await s.call('GET', '/booking/slots')).json.slots.length, 2);
  await a('POST', '/booking/admin/block', { date: '2025-06-04', blocked: true });
  assert.equal((await s.call('GET', '/booking/slots')).json.slots.length, 0);
  await a('POST', '/booking/admin/block', { date: '2025-06-04', blocked: false });
  await a('POST', '/booking/admin/block', { start: '2025-06-04T14:00:00Z', blocked: false });
  await a('POST', '/booking/admin/extra', { start: '2025-06-05T20:00:00Z', on: true });
  assert.ok((await s.call('GET', '/booking/slots')).json.slots.some((x) => x.start === '2025-06-05T20:00:00Z'));
  await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  const list = (await a('GET', '/booking/admin/bookings')).json.bookings;
  assert.equal(list.length, 1); assert.equal(list[0].name, 'Pat Prospect');
  const before = s.sent.emails.length;
  assert.equal((await a('POST', '/booking/admin/cancel', { start: list[0].start, id: list[0].id })).statusCode, 200);
  assert.equal((await a('POST', '/booking/admin/cancel', { start: list[0].start, id: list[0].id })).statusCode, 409);
  assert.equal(s.sent.emails.length, before + 1);
  assert.match(Buffer.from(s.sent.emails.at(-1).RawMessage.Data).toString(), /method=CANCEL/);
  assert.ok((await s.call('GET', '/booking/slots')).json.slots.some((x) => x.start === '2025-06-04T14:00:00Z')); // freed
});
test('Google meeting: link stored on the booking and put in the email; failure falls back to phone', async () => {
  const meeting = { create: async () => ({ provider: 'google', meetLink: 'https://meet.google.com/abc-defg-hij', eventId: 'ev1', calendarId: 'primary' }), cancel: async () => true };
  const s = setup({ meeting });
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  const r = await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  assert.equal(r.json.booking.meetLink, 'https://meet.google.com/abc-defg-hij');
  const b = (await s.call('GET', '/booking/admin/bookings', null, { rc: OWNER })).json.bookings[0];
  assert.equal(b.eventId, 'ev1');
  for (const e of s.sent.emails.slice(0, 2)) assert.ok(!/text\/calendar/.test(Buffer.from(e.RawMessage.Data).toString())); // Google sends the invite; no duplicate .ics
});

// ---------------------------------- meeting seam ----------------------------------
test('createMeeting: no secret configured -> phone fallback, no network', async () => {
  delete process.env.GOOGLE_SECRET_ID;
  const m = await createMeeting(mk('2025-06-04T14:00:00Z', '1'), { fetch: () => { throw new Error('no network'); } });
  assert.equal(m.provider, 'phone');
});
test('createMeeting: service-account flow builds a signed JWT, requests Meet via conferenceData, returns the link', async () => {
  process.env.GOOGLE_SECRET_ID = 'ace/google-calendar';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const calls = [];
  const fetchFn = async (url, o) => { calls.push({ url, o });
    if (url.includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
    return { ok: true, status: 200, json: async () => ({ id: 'ev9', hangoutLink: 'https://meet.google.com/xyz' }) }; };
  const m = await createMeeting(mk('2025-06-04T14:00:00Z', '1'), { fetch: fetchFn, getSecret: async () => ({ client_email: 'svc@p.iam.gserviceaccount.com', private_key: privateKey, impersonate: 'info@atlantacreativeexchange.com' }) });
  assert.deepEqual([m.provider, m.meetLink, m.eventId], ['google', 'https://meet.google.com/xyz', 'ev9']);
  const claim = JSON.parse(Buffer.from(new URLSearchParams(calls[0].o.body).get('assertion').split('.')[1], 'base64url'));
  assert.equal(claim.sub, 'info@atlantacreativeexchange.com');
  assert.equal(calls[1].o.headers.Authorization, 'Bearer tok');
  assert.match(calls[1].url, /conferenceDataVersion=1&sendUpdates=all/);
  assert.equal(JSON.parse(calls[1].o.body).attendees[0].email, 'a@b.co');
  assert.equal(JSON.parse(calls[1].o.body).conferenceData.createRequest.conferenceSolutionKey.type, 'hangoutsMeet');
  // Google failure -> fallback, and the error text carries no secret
  const bad = await createMeeting(mk('2025-06-04T14:00:00Z', '1'), { fetch: async () => ({ ok: false, status: 403, json: async () => ({ error: 'unauthorized_client' }) }), getSecret: async () => ({ client_email: 'x', private_key: privateKey }) });
  assert.equal(bad.provider, 'phone');
  delete process.env.GOOGLE_SECRET_ID;
});
test('emails carry the ACE logo as an absolute https PNG', async () => {
  const s = setup();
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  for (const e of s.sent.emails) assert.ok(Buffer.from(/Content-Transfer-Encoding: base64\r\n\r\n([^-]+)/.exec(Buffer.from(e.RawMessage.Data).toString())[1].replace(/\s/g, ''), 'base64').toString().includes('https://atlantacreativeexchange.com/Resources/optimized/logo-email.png'));
});
test('ics and raw email are well formed', () => {
  const ics = buildIcs({ ...mk('2025-06-04T14:00:00Z', 'abc'), meetLink: null });
  assert.match(ics, /DTSTART:20250604T140000Z/); assert.match(ics, /DTEND:20250604T143000Z/); assert.match(ics, /METHOD:REQUEST/);
  const raw = buildRaw({ to: 'a@b.co', subject: 'Hi', html: '<p>x</p>', ics });
  assert.match(raw, /^From: Atlanta Creative Exchange <info@atlantacreativeexchange.com>/);
});

test('regression: GET /booking/slots on an empty table returns 200 (Query without a sort-key condition must not send unused #sk)', async () => {
  const s = setup();
  const r = await s.call('GET', '/booking/slots');
  assert.equal(r.statusCode, 200);
  assert.ok(r.json.timezone && r.json.durationMin && Array.isArray(r.json.slots));
});
// ---------------------------------- 1-hour reminder ----------------------------------
function fakeScheduler(env = { REMINDER_SCHEDULER_ROLE_ARN: 'arn:aws:iam::1:role/ACE-BookingReminderSchedulerRole' }) {
  const calls = [];
  class Create { constructor(i) { this.i = i; this.kind = 'create'; } } class Del { constructor(i) { this.i = i; this.kind = 'delete'; } }
  const scheduler = createScheduler({ client: { send: async (c) => { calls.push(c); } }, CreateScheduleCommand: Create, DeleteScheduleCommand: Del, env });
  return { scheduler, calls };
}
const fakeNotifier = (sent) => createNotifier({ ses: { send: async (c) => { sent.emails.push(c.i); } }, sms: { send: async (c) => { sent.sms.push(c.i); } },
  SendRawEmailCommand: class { constructor(i) { this.i = i; } }, SendTextMessageCommand: class { constructor(i) { this.i = i; } } });
test('event reminders: owner gets 60-minute popup and email, defaults off', () => {
  const r = eventBody(mk('2025-06-04T14:00:00Z', '1')).reminders;
  assert.equal(r.useDefault, false);
  assert.deepEqual(r.overrides, [{ method: 'popup', minutes: 60 }, { method: 'email', minutes: 60 }]);
});
test('book creates a one-time schedule 1 hour before the call; cancel deletes it', async () => {
  const { scheduler, calls } = fakeScheduler();
  const s = setup({ scheduler });
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  assert.equal(calls.length, 1);
  const i = calls[0].i;
  assert.equal(calls[0].kind, 'create');
  assert.equal(i.GroupName, 'ace-booking-reminders');
  assert.equal(i.ScheduleExpression, 'at(2025-06-04T13:00:00)');
  assert.equal(i.ScheduleExpressionTimezone, 'UTC');
  assert.equal(i.ActionAfterCompletion, 'DELETE');
  assert.equal(i.Target.Arn, 'arn:aws:lambda:us-east-1:463470937777:function:ACE-BookingHandler');
  assert.equal(i.Target.RoleArn, 'arn:aws:iam::1:role/ACE-BookingReminderSchedulerRole');
  const b = (await s.call('GET', '/booking/admin/bookings', null, { rc: OWNER })).json.bookings[0];
  assert.deepEqual(JSON.parse(i.Target.Input), { action: 'reminder', bookingId: b.id, start: b.start });
  await s.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].kind, 'delete');
  assert.deepEqual(calls[1].i, { Name: i.Name, GroupName: 'ace-booking-reminders' });
});
test('no schedule when the call starts less than 1 hour from now; exactly 1 hour is scheduled', async () => {
  const { scheduler, calls } = fakeScheduler();
  const s = setup({ scheduler, now: Date.parse('2025-06-04T13:40:00Z') });
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  assert.equal((await s.call('POST', '/booking/reserve', good('2025-06-04T14:35:00Z'))).statusCode, 200);
  assert.equal(calls.length, 0);
  const s2 = setup({ scheduler, now: Date.parse('2025-06-04T13:00:00Z') });
  await s2.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  await s2.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  assert.equal(calls.length, 1);
});
test('schedule failure does not fail the booking', async () => {
  const scheduler = createScheduler({ client: { send: async () => { throw new Error('denied'); } }, CreateScheduleCommand: class { }, DeleteScheduleCommand: class { }, env: { REMINDER_SCHEDULER_ROLE_ARN: 'r' } });
  const s = setup({ scheduler });
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  assert.equal((await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'))).statusCode, 200);
  assert.equal(s.sent.emails.length, 2);
});
test('reminder handler: sends prospect email and owner SMS; skips cancelled and missing bookings', async () => {
  const s = setup();
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  const b = (await s.call('GET', '/booking/admin/bookings', null, { rc: OWNER })).json.bookings[0];
  const sent = { emails: [], sms: [] };
  const h = createHandler({ store: s.store, notifier: fakeNotifier(sent), now: () => Date.parse('2025-06-04T13:00:00Z') });
  assert.deepEqual(await h({ action: 'reminder', bookingId: b.id, start: b.start }), { sent: true });
  assert.equal(sent.emails.length, 1); assert.equal(sent.emails[0].Destinations[0], 'pat@example.com');
  assert.equal(sent.sms.length, 1); assert.equal(sent.sms[0].DestinationPhoneNumber, '+14048037330');
  await s.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER });
  assert.deepEqual(await h({ action: 'reminder', bookingId: b.id, start: b.start }), { skipped: true });
  assert.deepEqual(await h({ action: 'reminder', bookingId: 'nope', start: b.start }), { skipped: true });
  assert.equal(sent.emails.length, 1); assert.equal(sent.sms.length, 1);
});
test('reminder email: escapes guest input, shows Eastern time, Meet link or phone note, reschedule line, logo', async () => {
  const sent = { emails: [], sms: [] };
  const n = fakeNotifier(sent);
  const body = (i) => Buffer.from(/Content-Transfer-Encoding: base64\r\n\r\n([^-]+)/.exec(Buffer.from(i.RawMessage.Data).toString())[1].replace(/\s/g, ''), 'base64').toString();
  const b = { ...mk('2025-06-04T14:00:00Z', 'r1'), name: '<script>x</script>', phone: '404-555-1212' };
  await n.reminder({ ...b, meetLink: 'https://meet.google.com/abc-defg-hij' });
  await n.reminder(b);
  const [meet, phone] = sent.emails.map(body);
  for (const h of [meet, phone]) {
    assert.ok(!h.includes('<script>')); assert.ok(h.includes('&lt;script&gt;'));
    assert.ok(h.includes('Eastern Time')); assert.ok(h.includes('10:00'));
    assert.ok(h.includes('info@atlantacreativeexchange.com')); assert.ok(h.includes('logo-email.png'));
  }
  assert.ok(meet.includes('https://meet.google.com/abc-defg-hij'));
  assert.ok(phone.includes('will call you at 404-555-1212'));
  assert.ok(!sent.emails.some((i) => /text\/calendar/.test(Buffer.from(i.RawMessage.Data).toString())));
  assert.equal(sent.sms.length, 2);
});
// ---------------------------------- lead linking ----------------------------------
function fakeQuotes(seed = [], pageSize = 2) {
  const rows = new Map(seed.map((r) => [r.id, { ...r }])); const calls = { scans: 0 };
  const Q = Object.fromEntries(['GetCommand', 'PutCommand', 'UpdateCommand', 'ScanCommand'].map((n) => [n, { [n]: class extends Cmd {} }[n]]));
  const client = { rows, calls, async send(c) {
    const i = c.input;
    if (c.kind === 'ScanCommand') { calls.scans++; const all = [...rows.values()]; const from = i.ExclusiveStartKey ? Number(i.ExclusiveStartKey.n) : 0;
      const page = all.slice(from, from + pageSize); return { Items: page.map((r) => ({ ...r })), LastEvaluatedKey: from + pageSize < all.length ? { n: from + pageSize } : undefined }; }
    if (c.kind === 'GetCommand') return { Item: rows.get(i.Key.id) && { ...rows.get(i.Key.id) } };
    if (c.kind === 'PutCommand') { if (rows.has(i.Item.id)) throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }); rows.set(i.Item.id, { ...i.Item }); return {}; }
    if (c.kind === 'UpdateCommand') { const r = rows.get(i.Key.id);
      if (!r || r.status !== i.ExpressionAttributeValues[':from']) throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
      r.status = i.ExpressionAttributeValues[':to']; r.updatedAt = i.ExpressionAttributeValues[':u']; return {}; }
  } };
  return { client, C: Q, rows, calls, store: createLeadStore({ client, C: Q, table: 'Q' }) };
}
const lead = (id, email, status, createdAt, first = 'Pat', last = 'P') => ({ id, email, status, createdAt, firstName: first, lastName: last });
function lsetup(seed, opts = {}) {
  const q = fakeQuotes(seed); const s = setup();
  const h = createHandler({ store: s.store, notifier: { confirmed: async () => {}, cancelled: async () => {}, reminder: async () => {} }, now: () => Date.parse('2025-06-02T13:00:00Z'),
    meeting: { create: async () => ({ provider: 'phone' }), cancel: async () => false }, leads: opts.noLeads ? null : (opts.leads || q.store), leadStatus: 'leadStatus' in opts ? opts.leadStatus : 'call_scheduled', leadTimeoutMs: opts.timeout || 1000,
    tokenSecret: 'noSecret' in opts ? null : SECRET });
  const call = async (method, path, body, extra = {}) => { body = await withToken(s.store, body); const r = await h({ rawPath: path, queryStringParameters: extra.qs, requestContext: { http: { method, sourceIp: '1.1.1.1' }, ...(extra.rc || {}) }, body: body && JSON.stringify(body), headers: { origin: 'https://atlantacreativeexchange.com' } }); return { ...r, json: JSON.parse(r.body) }; };
  return { ...s, q, call };
}
const book = async (s, who = {}) => { await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER }); return s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), ...who }); };
const bookingsOf = (s, leadId) => s.call('GET', '/booking/admin/bookings', null, { rc: OWNER, qs: leadId ? { leadId } : undefined }).then((r) => r.json.bookings);
test('lead match: case/whitespace-insensitive email, most recent lead wins, across scan pages; status moves to call_scheduled', async () => {
  const seed = [lead('a', 'x@y.co', 'new', '2025-01-01'), lead('old', ' PAT@example.COM ', 'new', '2025-02-01'), lead('b', 'z@y.co', 'new', '2025-03-01'), lead('newer', 'pat@Example.com', 'reviewed', '2025-05-01'), lead('c', 'q@y.co', 'new', '2025-05-02')];
  const s = lsetup(seed); assert.equal((await book(s)).statusCode, 200);
  const [b] = await bookingsOf(s);
  assert.equal(b.leadId, 'newer'); assert.equal(b.leadPrevStatus, 'reviewed'); assert.equal(b.leadStatusSet, true); assert.equal(b.leadCreated, false);
  assert.equal(s.q.rows.get('newer').status, 'call_scheduled'); assert.equal(s.q.rows.get('old').status, 'new'); assert.equal(s.q.rows.size, 5);
  assert.ok(s.q.calls.scans >= 3); // paginated
});
test('status never moves backward: quoted/accepted leads are linked but keep their status', async () => {
  for (const st of ['quoted', 'accepted', 'declined', 'expired']) {
    const s = lsetup([lead('L', 'pat@example.com', st, '2025-05-01')]); await book(s);
    const [b] = await bookingsOf(s); assert.equal(b.leadId, 'L'); assert.equal(b.leadStatusSet, false); assert.equal(s.q.rows.get('L').status, st);
  }
});
test('no match: lead created with the quote Lambda Amplify item shape, source booking', async () => {
  const s = lsetup([lead('o', 'other@y.co', 'new', '2025-05-01')]); await book(s, { name: 'Pat Q Prospect' });
  const [b] = await bookingsOf(s); assert.equal(s.q.rows.size, 2); assert.equal(b.leadCreated, true);
  const item = s.q.rows.get(b.leadId);
  assert.equal(item.__typename, 'Quote'); assert.equal(item.source, 'booking'); assert.equal(item.status, 'call_scheduled');
  assert.deepEqual([item.firstName, item.lastName, item.email, item.phone, item.digitalNotes], ['Pat', 'Q Prospect', 'pat@example.com', '(404) 555-1212', 'A booking app']);
  assert.match(item.createdAt, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/); assert.equal(item.createdAt, item.updatedAt);
  // key set must match quoteHandler.mjs saveToAmplifyTable (digital branch)
  const fs = await import('node:fs'); const src = fs.readFileSync(new URL('../quoteHandler.mjs', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('async function saveToAmplifyTable'));
  const body = fn.slice(0, fn.indexOf('try {'));
  const base = [...body.slice(0, body.indexOf("if (data.serviceType === 'digital')")).matchAll(/^\s{8}(\w+):/gm)].map((m) => m[1]);
  const dig = body.slice(body.indexOf("'digital') {"), body.indexOf('} else {'));
  const digital = [...dig.matchAll(/item\.(\w+) =/g)].map((m) => m[1]);
  assert.deepEqual(Object.keys(item).sort(), [...base, ...digital].sort());
});
test('lead status disabled (leadStatus null): booking linked, status untouched, new lead created as new', async () => {
  const s = lsetup([lead('L', 'pat@example.com', 'new', '2025-05-01')], { leadStatus: null }); await book(s);
  assert.equal(s.q.rows.get('L').status, 'new'); assert.equal((await bookingsOf(s))[0].leadId, 'L');
  const s2 = lsetup([], { leadStatus: null }); await book(s2); assert.equal([...s2.q.rows.values()][0].status, 'new');
});
test('cancel: reverts status only if still call_scheduled; otherwise leaves it; booking keeps leadId and is cancelled', async () => {
  const s = lsetup([lead('L', 'pat@example.com', 'reviewed', '2025-05-01')]); await book(s);
  let [b] = await bookingsOf(s);
  await s.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER });
  assert.equal(s.q.rows.get('L').status, 'reviewed');
  [b] = await bookingsOf(s, 'L'); assert.equal(b.status, 'cancelled'); assert.equal(b.leadId, 'L');
  const s2 = lsetup([lead('L', 'pat@example.com', 'new', '2025-05-01')]); await book(s2);
  s2.q.rows.get('L').status = 'quoted'; // owner moved it on
  [b] = await bookingsOf(s2); await s2.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER });
  assert.equal(s2.q.rows.get('L').status, 'quoted');
  const s3 = lsetup([lead('L', 'pat@example.com', 'quoted', '2025-05-01')]); await book(s3); [b] = await bookingsOf(s3);
  await s3.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER }); assert.equal(s3.q.rows.get('L').status, 'quoted');
});
test('cancel of a booking that created its lead reverts the lead to new', async () => {
  const s = lsetup([]); await book(s); const [b] = await bookingsOf(s); const id = b.leadId;
  assert.equal(s.q.rows.get(id).status, 'call_scheduled');
  await s.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER }); assert.equal(s.q.rows.get(id).status, 'new');
});
test('manual re-link: updates both sides, reverts old lead, applies status rules to new lead; GET ?leadId= follows', async () => {
  const s = lsetup([lead('A', 'pat@example.com', 'new', '2025-05-01'), lead('B', 'b@y.co', 'reviewed', '2025-05-01', 'Bea', 'Lee'), lead('Q', 'q@y.co', 'quoted', '2025-05-01')]); await book(s);
  const [b] = await bookingsOf(s); assert.equal(b.leadId, 'A');
  let r = await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'B' }, { rc: OWNER });
  assert.equal(r.statusCode, 200); assert.equal(r.json.leadName, 'Bea Lee');
  assert.equal(s.q.rows.get('A').status, 'new'); assert.equal(s.q.rows.get('B').status, 'call_scheduled');
  assert.equal((await bookingsOf(s, 'A')).length, 0); const [nb] = await bookingsOf(s, 'B');
  assert.deepEqual([nb.leadId, nb.leadName, nb.leadPrevStatus, nb.leadStatusSet], ['B', 'Bea Lee', 'reviewed', true]);
  await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'Q' }, { rc: OWNER });
  assert.equal(s.q.rows.get('B').status, 'reviewed'); assert.equal(s.q.rows.get('Q').status, 'quoted');
  const [qb] = await bookingsOf(s, 'Q'); assert.equal(qb.leadStatusSet, false);
  r = await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'Q' }, { rc: OWNER }); assert.equal(r.json.unchanged, true);
  assert.equal((await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'nope' }, { rc: OWNER })).statusCode, 404);
  assert.equal((await s.call('POST', '/booking/admin/link', { bookingId: 'nope', leadId: 'A' }, { rc: OWNER })).statusCode, 404);
  assert.equal((await s.call('POST', '/booking/admin/link', { leadId: 'A' }, { rc: OWNER })).statusCode, 400);
});
test('new admin routes: link needs JWT (401) and owner/manager (403); ?leadId list too', async () => {
  const s = lsetup([lead('A', 'pat@example.com', 'new', '2025-05-01')]); await book(s); const [b] = await bookingsOf(s);
  const CUST = { authorizer: { jwt: { claims: { 'cognito:groups': '[customer]' } } } };
  assert.equal((await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'A' })).statusCode, 401);
  assert.equal((await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'A' }, { rc: CUST })).statusCode, 403);
  assert.equal((await s.call('GET', '/booking/admin/bookings', null, { qs: { leadId: 'A' } })).statusCode, 401);
  assert.equal((await s.call('GET', '/booking/admin/bookings', null, { rc: CUST, qs: { leadId: 'A' } })).statusCode, 403);
  assert.equal((await s.call('POST', '/booking/admin/link', { bookingId: b.id, leadId: 'A' }, { rc: { authorizer: { jwt: { claims: { 'cognito:groups': '[manager]' } } } } })).statusCode, 200);
});
test('lead failures and slowness never break the booking', async () => {
  const boom = { findByEmail: async () => { throw new Error('ddb down'); }, create: async () => { throw new Error('x'); }, get: async () => null, setStatus: async () => false };
  const s = lsetup([], { leads: boom }); const r = await book(s);
  assert.equal(r.statusCode, 200); assert.equal((await bookingsOf(s))[0].leadId, undefined);
  const slow = { ...boom, findByEmail: () => new Promise(() => {}) };
  const s2 = lsetup([], { leads: slow, timeout: 30 }); const t0 = Date.now(); assert.equal((await book(s2)).statusCode, 200); assert.ok(Date.now() - t0 < 500);
  const s3 = lsetup([], { noLeads: true }); assert.equal((await book(s3)).statusCode, 200);
  assert.equal((await s3.call('POST', '/booking/admin/link', { bookingId: 'x', leadId: 'y' }, { rc: OWNER })).statusCode, 503);
  const s4 = lsetup([lead('L', 'pat@example.com', 'new', '2025-05-01')]); await book(s4); const [b] = await bookingsOf(s4);
  s4.q.client.send = async () => { throw new Error('down'); };
  assert.equal((await s4.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER })).statusCode, 200);
});
// ---------------------------------- personal booking links ----------------------------------
const ADMIN_LINK = '/booking/admin/booking-link';
const lookup = (s, token, ip) => s.call('POST', '/booking/link', { token }, { ip });
test('token: 256-bit base64url, derived per lead, only its sha256 is stored', async () => {
  const t1 = deriveToken(SECRET, 'lead-1'), t2 = deriveToken(SECRET, 'lead-2');
  assert.ok(isTokenShape(t1)); assert.equal(Buffer.from(t1, 'base64url').length, 32);
  assert.notEqual(t1, t2); assert.equal(t1, deriveToken(SECRET, 'lead-1')); assert.notEqual(t1, deriveToken('other', 'lead-1'));
  const s = setup(); await seedLink(s.store, 'lead-1');
  const rows = [...s.db.rows.values()].filter((r) => r.pk.startsWith('TOKEN#'));
  assert.equal(rows.length, 1); assert.equal(rows[0].pk, `TOKEN#${hashToken(t1)}`); assert.equal(rows[0].leadId, 'lead-1');
  assert.ok(!JSON.stringify([...s.db.rows.values()]).includes(t1), 'raw token never stored');
});
test('link lookup: returns only prefill fields; bad/unknown tokens 404; rate limited', async () => {
  const s = setup(); const token = await seedLink(s.store, 'lead-1', { organization: 'secret org', note: 'x' });
  const r = await lookup(s, token);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json, { firstName: 'Pat', lastName: 'Prospect', email: 'pat@example.com', phone: '(404) 555-1212', booking: null });
  assert.equal((await lookup(s, 'short')).statusCode, 404);
  assert.equal((await lookup(s, deriveToken(SECRET, 'unknown'))).statusCode, 404);
  assert.equal((await lookup(s, undefined)).statusCode, 404);
  const codes = []; for (let i = 0; i < 32; i++) codes.push((await lookup(s, token, '8.8.8.8')).statusCode);
  assert.deepEqual(codes.slice(-2), [429, 429]); assert.equal(codes[0], 200);
});
test('reserve: rejected without a token or with a bad/unknown token; nothing is booked', async () => {
  const s = setup(); await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  for (const token of [undefined, '', 'abc', 'x'.repeat(43) + '!', deriveToken('wrong-secret', 'lead-1')]) {
    const r = await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), token });
    assert.equal(r.statusCode, 403); assert.equal(r.json.error, 'invalid_link');
  }
  assert.equal((await s.call('GET', '/booking/slots')).json.slots.length, 3);
  assert.equal(s.sent.emails.length, 0);
});
test('reserve with a token links to that lead directly (not the newest email match) and records no token', async () => {
  const s = lsetup([lead('mine', 'old@y.co', 'new', '2025-01-01', 'Jo', 'Form'), lead('other', 'pat@example.com', 'new', '2025-05-01')]);
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  const token = await seedLink(s.store, 'mine');
  const r = await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), token });
  assert.equal(r.statusCode, 200);
  const [b] = await bookingsOf(s, 'mine');
  assert.deepEqual([b.leadId, b.leadName, b.leadCreated, b.leadStatusSet, b.leadPrevStatus], ['mine', 'Jo Form', false, true, 'new']);
  assert.equal(b.tokenHash, undefined); // not returned to admin
  assert.equal(s.q.rows.get('mine').status, 'call_scheduled'); assert.equal(s.q.rows.get('other').status, 'new'); assert.equal(s.q.rows.size, 2);
  assert.ok(!JSON.stringify([...s.db.rows.values()]).includes(token));
});
test('token lead with an advanced status keeps it (never moves backward)', async () => {
  const s = lsetup([lead('mine', 'pat@example.com', 'quoted', '2025-01-01')]);
  await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), token: await seedLink(s.store, 'mine') });
  assert.equal(s.q.rows.get('mine').status, 'quoted'); assert.equal((await bookingsOf(s, 'mine')).length, 1);
});
test('after booking the link shows the booked call and cannot book again; after cancel it works again', async () => {
  const s = setup(); await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  const token = await seedLink(s.store, 'lead-1');
  assert.equal((await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), token })).statusCode, 200);
  let r = await lookup(s, token);
  assert.deepEqual(r.json.booking, { start: '2025-06-04T14:00:00Z', end: '2025-06-04T14:30:00Z', timezone: 'America/New_York', meetLink: null });
  r = await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:35:00Z'), token });
  assert.equal(r.statusCode, 409); assert.equal(r.json.error, 'already_booked');
  const [b] = (await s.call('GET', '/booking/admin/bookings', null, { rc: OWNER })).json.bookings;
  await s.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER });
  assert.equal((await lookup(s, token)).json.booking, null);
  assert.equal((await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:35:00Z'), token })).statusCode, 200);
  assert.equal((await lookup(s, token)).json.booking.start, '2025-06-04T14:35:00Z');
});
test('a link is not used up when the slot was taken, and a stale booking reference is freed', async () => {
  const s = setup(); await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
  await s.call('POST', '/booking/reserve', good('2025-06-04T14:00:00Z'));
  const token = await seedLink(s.store, 'lead-1');
  // Race: the slot is offered but the cell write fails; the claim is released.
  const orig = s.store.reserve; s.store.reserve = async () => { const { SlotTakenError } = await import('./store.mjs'); throw new SlotTakenError(); };
  assert.equal((await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:35:00Z'), token })).json.error, 'slot_taken');
  s.store.reserve = orig;
  assert.equal((await lookup(s, token)).json.booking, null);
  assert.equal((await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:35:00Z'), token })).statusCode, 200);
  // booking record deleted out from under the link -> link works again
  const tok = await s.store.getToken(hashToken(token));
  s.db.rows.delete(`BOOKING\u0000${tok.bookingStart}#${tok.bookingId}`);
  assert.equal((await lookup(s, token)).json.booking, null);
});
test('Copy booking link: creates once, then reuses the same link; prefill from the lead; old leads without a token work', async () => {
  const s = lsetup([lead('L1', ' Pat@Example.com ', 'new', '2025-05-01', 'Pat', '-')]);
  const r1 = await s.call('POST', ADMIN_LINK, { leadId: 'L1' }, { rc: OWNER });
  assert.equal(r1.statusCode, 200); assert.equal(r1.json.created, true);
  assert.equal(r1.json.url, 'https://atlantacreativeexchange.com/book.html#t=' + deriveToken(SECRET, 'L1'));
  const r2 = await s.call('POST', ADMIN_LINK, { leadId: 'L1' }, { rc: OWNER });
  assert.equal(r2.json.url, r1.json.url); assert.equal(r2.json.created, false);
  assert.equal([...s.db.rows.values()].filter((r) => r.pk.startsWith('TOKEN#')).length, 1);
  const token = r1.json.url.split('#t=')[1];
  assert.deepEqual((await lookup(s, token)).json, { firstName: 'Pat', lastName: '', email: 'pat@example.com', phone: '', booking: null });
  // a link the info form already created (same derivation) is reused, prefill kept
  const formToken = await seedLink(s.store, 'L2', { firstName: 'Form' });
  s.q.rows.set('L2', lead('L2', 'f@y.co', 'new', '2025-05-02', 'Changed'));
  const r3 = await s.call('POST', ADMIN_LINK, { leadId: 'L2' }, { rc: OWNER });
  assert.equal(r3.json.url.split('#t=')[1], formToken); assert.equal(r3.json.created, false);
  assert.equal((await lookup(s, formToken)).json.firstName, 'Form');
  assert.equal((await s.call('POST', ADMIN_LINK, { leadId: 'nope' }, { rc: OWNER })).statusCode, 404);
  assert.equal((await s.call('POST', ADMIN_LINK, {}, { rc: OWNER })).statusCode, 400);
  assert.equal((await lsetup([lead('L1', 'a@b.co', 'new', '2025-05-01')], { noSecret: true }).call('POST', ADMIN_LINK, { leadId: 'L1' }, { rc: OWNER })).statusCode, 503);
});
test('Copy booking link route: 401 without JWT, 403 for other groups, 200 for manager', async () => {
  const s = lsetup([lead('L1', 'a@b.co', 'new', '2025-05-01')]);
  assert.equal((await s.call('POST', ADMIN_LINK, { leadId: 'L1' })).statusCode, 401);
  assert.equal((await s.call('POST', ADMIN_LINK, { leadId: 'L1' }, { rc: { authorizer: { jwt: { claims: { 'cognito:groups': '[customer]' } } } } })).statusCode, 403);
  assert.equal((await s.call('POST', ADMIN_LINK, { leadId: 'L1' }, { rc: { authorizer: { jwt: { claims: { 'cognito:groups': '[manager]' } } } } })).statusCode, 200);
  assert.equal([...s.db.rows.values()].filter((r) => r.pk.startsWith('TOKEN#')).length, 1);
});
test('the token never appears in logs', async () => {
  const logs = []; const orig = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a) => logs.push(a.map(String).join(' '));
  try {
    const boom = { findByEmail: async () => { throw new Error('ddb down'); }, create: async () => { throw new Error('x'); }, get: async () => { throw new Error('get failed'); }, setStatus: async () => false };
    const s = lsetup([], { leads: boom }); await s.call('PUT', '/booking/admin/config', WED_CFG, { rc: OWNER });
    const token = await seedLink(s.store, 'L1');
    await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:00:00Z'), token });
    await lookup(s, token); await s.call('POST', '/booking/reserve', { ...good('2025-06-04T14:35:00Z'), token });
    const [b] = await bookingsOf(s); await s.call('POST', '/booking/admin/cancel', { start: b.start, id: b.id }, { rc: OWNER });
    assert.ok(logs.length > 0);
    assert.ok(!logs.some((l) => l.includes(token)));
  } finally { [console.log, console.error, console.warn] = orig; }
});
