// Run: node --test infra/lambda/auth/auth.test.mjs   (no AWS, no network)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from './index.mjs';
import { buildResetEmail } from './mail.mjs';
import { hourKey } from './ratelimit.mjs';

const SITE = 'https://atlantacreativeexchange.com';
const PW = 'Newpass#123';

function fakeDb() {
  const items = new Map(), k = (pk, sk) => `${pk}|${sk}`;
  return { items,
    async incrementCounter(pk, limit, ttl) { const it = items.get(k(pk, 'COUNT')) || { pk, sk: 'COUNT', n: 0 }; if (it.n >= limit) return false; it.n++; it.ttl = ttl; items.set(k(pk, 'COUNT'), it); return true; },
    async put(item) { items.set(k(item.pk, item.sk), { ...item }); },
    async get(pk, sk) { const it = items.get(k(pk, sk)); return it ? { ...it } : null; },
    async addAttempt(pk, max) { const it = items.get(k(pk, 'TOKEN')); if (!it || it.attempts >= max) return false; it.attempts++; return true; },
    async markUsed(pk, hash) { const it = items.get(k(pk, 'TOKEN')); if (!it || it.used || it.tokenHash !== hash) return false; it.used = true; return true; } };
}

function setup({ users = { 'ann@example.com': { username: 'ann@example.com', enabled: true }, 'off@example.com': { username: 'off@example.com', enabled: false } }, sesFails = false, passwordRejects = false } = {}) {
  const db = fakeDb(), sent = [], logs = [], setCalls = [];
  let clock = Date.parse('2025-06-02T13:00:00Z');
  const cognito = {
    async getUser(e) { return users[e] || null; },
    async setPassword(u, p) { setCalls.push({ u, p, permanent: true }); if (passwordRejects) { const e = new Error('x'); e.name = 'InvalidPasswordException'; throw e; } } };
  const ses = { async send(m) { if (sesFails) throw new Error('ses down'); sent.push(m); } };
  const handler = createHandler({ db, cognito, ses, now: () => clock, log: (o) => logs.push(JSON.stringify(o)) });
  const call = (path, body, { ip = '1.1.1.1', method = 'POST', origin } = {}) => handler({
    rawPath: path, headers: origin ? { origin } : {}, body: typeof body === 'string' ? body : JSON.stringify(body),
    requestContext: { http: { method, sourceIp: ip } } });
  const tokenFrom = (m) => new URL(/href="([^"]+)"/.exec(m.html)[1].replace(/&amp;/g, '&')).searchParams.get('reset');
  const forgot = (email, opts) => call('/auth/forgot', { email }, opts);
  return { db, sent, logs, setCalls, call, forgot, tokenFrom, advance: (ms) => { clock += ms; } };
}
const parse = (r) => JSON.parse(r.body);

test('forgot returns the same 200 body for existing, missing and disabled accounts', async () => {
  const s = setup();
  const a = await s.forgot('ann@example.com'), b = await s.forgot('nobody@example.com'), c = await s.forgot('off@example.com');
  for (const r of [a, b, c]) { assert.equal(r.statusCode, 200); assert.deepEqual(parse(r), { ok: true }); }
  assert.equal(a.body, b.body); assert.equal(b.body, c.body);
});

test('forgot sends the email only for an enabled account, to the stored address', async () => {
  const s = setup();
  await s.forgot('nobody@example.com'); await s.forgot('off@example.com');
  assert.equal(s.sent.length, 0);
  await s.forgot('  Ann@Example.com ');
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].to, 'ann@example.com');
  assert.match(s.sent[0].from, /<info@atlantacreativeexchange\.com>$/);
  assert.match(s.sent[0].html, /Reset your password/);
  assert.match(s.sent[0].text, /expires in 60 minutes/);
});

test('forgot validates the body and email shape', async () => {
  const s = setup();
  assert.equal((await s.call('/auth/forgot', '{nope')).statusCode, 400);
  assert.equal((await s.call('/auth/forgot', {})).statusCode, 400);
  for (const e of ['a b@x.com', 'a@x.com,b@x.com', '<a@x.com>', 'plain', 5]) assert.equal((await s.forgot(e)).statusCode, 400, String(e));
});

test('forgot still answers 200 when SES fails', async () => {
  const s = setup({ sesFails: true });
  const r = await s.forgot('ann@example.com');
  assert.equal(r.statusCode, 200); assert.deepEqual(parse(r), { ok: true });
});

test('token is stored only as a hash; the raw token appears in no stored item', async () => {
  const s = setup();
  await s.forgot('ann@example.com');
  const token = s.tokenFrom(s.sent[0]);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const dump = JSON.stringify([...s.db.items.values()]);
  assert.ok(!dump.includes(token));
  assert.ok([...s.db.items.keys()].some((x) => x.startsWith('RESETTOKEN#')));
});

test('reset sets a permanent password, marks the link used, and reuse reports used', async () => {
  const s = setup();
  await s.forgot('ann@example.com');
  const token = s.tokenFrom(s.sent[0]);
  const r = await s.call('/auth/reset', { token, password: PW });
  assert.equal(r.statusCode, 200); assert.deepEqual(parse(r), { ok: true });
  assert.deepEqual(s.setCalls, [{ u: 'ann@example.com', p: PW, permanent: true }]);
  const again = await s.call('/auth/reset', { token, password: PW });
  assert.equal(again.statusCode, 400); assert.equal(parse(again).error, 'used');
  assert.equal(s.setCalls.length, 1);
});

test('a newer link supersedes the older one', async () => {
  const s = setup();
  await s.forgot('ann@example.com'); await s.forgot('ann@example.com');
  const [t1, t2] = s.sent.map(s.tokenFrom);
  const old = await s.call('/auth/reset', { token: t1, password: PW });
  assert.equal(old.statusCode, 400); assert.equal(parse(old).error, 'invalid');
  assert.equal((await s.call('/auth/reset', { token: t2, password: PW })).statusCode, 200);
});

test('malformed or unknown tokens are invalid', async () => {
  const s = setup();
  for (const token of [undefined, 'short', 'x'.repeat(43), 12]) {
    const r = await s.call('/auth/reset', { token, password: PW });
    assert.equal(r.statusCode, 400); assert.equal(parse(r).error, 'invalid');
  }
});

test('an expired link reports expired', async () => {
  const s = setup();
  await s.forgot('ann@example.com');
  const token = s.tokenFrom(s.sent[0]);
  s.advance(3600 * 1000);
  const r = await s.call('/auth/reset', { token, password: PW });
  assert.equal(r.statusCode, 400); assert.equal(parse(r).error, 'expired');
  assert.equal(s.setCalls.length, 0);
});

test('a weak password is rejected without calling Cognito, and the link stays usable', async () => {
  const s = setup();
  await s.forgot('ann@example.com');
  const token = s.tokenFrom(s.sent[0]);
  for (const password of ['Sh1!aaa', 'alllowercase1!', 'ALLUPPERCASE1!', 'NoSymbol123']) {
    const r = await s.call('/auth/reset', { token, password });
    assert.equal(r.statusCode, 400, String(password)); assert.equal(parse(r).error, 'weak_password');
  }
  assert.equal(s.setCalls.length, 0);
});

test('Cognito InvalidPasswordException maps to weak_password and does not burn the link', async () => {
  const s = setup({ passwordRejects: true });
  await s.forgot('ann@example.com');
  const token = s.tokenFrom(s.sent[0]);
  const r = await s.call('/auth/reset', { token, password: PW });
  assert.equal(parse(r).error, 'weak_password');
  const stored = [...s.db.items.values()].find((i) => i.pk.startsWith('RESET#'));
  assert.equal(stored.used, false);
});

test('each link accepts at most 5 password attempts', async () => {
  const s = setup();
  await s.forgot('ann@example.com');
  const token = s.tokenFrom(s.sent[0]);
  for (let i = 0; i < 5; i++) assert.equal((await s.call('/auth/reset', { token, password: 'weak' })).statusCode, 400);
  const r = await s.call('/auth/reset', { token, password: PW });
  assert.equal(r.statusCode, 429); assert.equal(parse(r).error, 'too_many_attempts');
  assert.equal(s.setCalls.length, 0);
});

test('forgot is limited to 3 per email per hour, then resets next hour', async () => {
  const s = setup();
  for (let i = 0; i < 3; i++) assert.equal((await s.forgot('ann@example.com')).statusCode, 200);
  const r = await s.forgot('ann@example.com');
  assert.equal(r.statusCode, 429); assert.deepEqual(parse(r), { error: 'rate_limited' });
  assert.equal(s.sent.length, 3);
  assert.equal((await s.forgot('other@example.com')).statusCode, 200);
  s.advance(3600 * 1000);
  assert.equal((await s.forgot('ann@example.com')).statusCode, 200);
});

test('forgot is limited to 10 per IP per hour', async () => {
  const s = setup();
  for (let i = 0; i < 10; i++) assert.equal((await s.forgot(`u${i}@example.com`, { ip: '9.9.9.9' })).statusCode, 200);
  assert.equal((await s.forgot('u11@example.com', { ip: '9.9.9.9' })).statusCode, 429);
  assert.equal((await s.forgot('u11@example.com', { ip: '8.8.8.8' })).statusCode, 200);
  const keys = [...s.db.items.keys()].filter((x) => x.startsWith('RL#forgot#ip#'));
  assert.ok(keys.every((x) => x.includes(`#${hourKey(Date.parse('2025-06-02T13:00:00Z'))}|COUNT`)));
  assert.ok(!keys.join().includes('9.9.9.9'));
});

test('CORS allows only the website origin', async () => {
  const s = setup();
  const pre = await s.call('/auth/forgot', '', { method: 'OPTIONS', origin: 'https://evil.example' });
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers['Access-Control-Allow-Origin'], SITE);
  assert.equal(pre.headers['Access-Control-Allow-Methods'], 'POST,OPTIONS');
  assert.equal(pre.headers['Access-Control-Allow-Headers'], 'content-type');
  const r = await s.forgot('ann@example.com', { origin: SITE });
  assert.equal(r.headers['Access-Control-Allow-Origin'], SITE);
});

test('unknown routes and methods return 404', async () => {
  const s = setup();
  assert.equal((await s.call('/auth/other', {})).statusCode, 404);
  assert.equal((await s.call('/auth/forgot', {}, { method: 'GET' })).statusCode, 404);
});

test('no token, email or password appears in any log line, including console output', async () => {
  const captured = [], orig = { log: console.log, error: console.error, warn: console.warn };
  for (const m of Object.keys(orig)) console[m] = (...a) => captured.push(a.join(' '));
  const s = setup({ sesFails: true });
  try {
    await s.forgot('ann@example.com'); await s.forgot('nobody@example.com');
    const s2 = setup();
    await s2.forgot('ann@example.com');
    const token = s2.tokenFrom(s2.sent[0]);
    await s2.call('/auth/reset', { token, password: PW });
    await s2.call('/auth/reset', { token, password: PW });
    await s2.call('/auth/forgot', '{bad');
    s.logs.push(...s2.logs);
    const all = [...s.logs, ...captured].join('\n');
    for (const secret of [token, 'ann@example.com', 'nobody@example.com', PW]) assert.ok(!all.includes(secret), `leaked ${secret}`);
    assert.ok(s.logs.length > 0);
    for (const line of s.logs) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['ms', 'outcome', 'route']);
  } finally { Object.assign(console, orig); }
});

test('reset email is branded, escapes values, and has a text part with the same link', () => {
  const m = buildResetEmail({ token: 'abc_DEF-123', siteUrl: SITE, logoUrl: 'https://x.test/l.png?a=1&b="2"', fromEmail: 'info@atlantacreativeexchange.com' });
  assert.equal(m.subject, 'Reset your Atlanta Creative Exchange password');
  assert.match(m.html, /alt="Atlanta Creative Exchange" width="120"/);
  assert.ok(m.html.includes('src="https://x.test/l.png?a=1&amp;b=&quot;2&quot;"'));
  assert.ok(m.html.includes(`href="${SITE}/?reset=abc_DEF-123"`));
  assert.match(m.html, /This link expires in 60 minutes and can be used once\./);
  assert.match(m.html, /If you didn't ask to reset your password, you can ignore this email\./);
  assert.ok(m.text.includes(`${SITE}/?reset=abc_DEF-123`));
});
