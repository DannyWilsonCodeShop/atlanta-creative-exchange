// POST /quote personal booking link: returned in the response, put in the prospect's email, only the hash stored.
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { loadHandler } from './_testlib/setup.mjs';
import { deriveToken, hashToken, bookingUrl } from './booking/token.mjs';
const { handler } = await loadHandler();
const evt = (b) => ({ rawPath: '/quote', requestContext: { http: { method: 'POST', path: '/quote' } }, httpMethod: 'POST', body: JSON.stringify(b), headers: {} });
const payload = (o = {}) => ({ serviceType: 'digital', firstName: 'Jordan', lastName: 'Rivera', email: ' Jordan@Example.com ', phone: '404-555-0100',
    digitalServices: ['Web app'], projectDescription: 'Clients cannot book online', source: 'website', ...o });
let put; const sent = () => globalThis.__awsSent || [];
const tokenPuts = () => sent().filter((c) => c.input?.Item?.pk?.startsWith?.('TOKEN#')).map((c) => c.input);
const sesTo = (addr) => sent().filter((c) => c.input?.Destination?.ToAddresses?.includes(addr)).map((c) => c.input.Message.Body.Html.Data);
beforeEach(() => {
    process.env.BOOKING_TOKEN_SECRET = 'quote-test-secret';
    globalThis.__awsSent = []; put = null;
    globalThis.__awsResponder = (cmd) => {
        if (cmd.input?.modelId) return { body: new TextEncoder().encode(JSON.stringify({ content: [{ text: 'ok' }] })) };
        if (put && cmd.input?.Item?.pk?.startsWith?.('TOKEN#')) return put(cmd);
        return {};
    };
});
after(() => { delete globalThis.__awsResponder; delete globalThis.__awsSent; delete process.env.BOOKING_TOKEN_SECRET; });

test('quote success returns bookingUrl next to the existing fields; link is in the prospect email; only the hash is stored', async () => {
    const res = await handler(evt(payload()));
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.success, true); assert.match(body.quoteId, /^[0-9a-f-]{36}$/);
    const token = deriveToken('quote-test-secret', body.quoteId);
    assert.equal(body.bookingUrl, bookingUrl(token)); // same derivation as the booking Lambda
    assert.equal(body.bookingUrl, `https://atlantacreativeexchange.com/book.html#t=${createHmac('sha256', 'quote-test-secret').update('ace-booking-link:' + body.quoteId).digest('base64url')}`);
    const [p] = tokenPuts();
    assert.equal(p.TableName, 'ACE-Booking'); assert.equal(p.ConditionExpression, 'attribute_not_exists(pk)');
    assert.equal(p.Item.pk, `TOKEN#${hashToken(token)}`); assert.equal(p.Item.pk, `TOKEN#${createHash('sha256').update(token).digest('hex')}`);
    assert.deepEqual([p.Item.sk, p.Item.leadId, p.Item.firstName, p.Item.lastName, p.Item.email, p.Item.phone], ['lead', body.quoteId, 'Jordan', 'Rivera', 'jordan@example.com', '404-555-0100']);
    assert.ok(!JSON.stringify(p.Item).includes(token));
    const [html] = sesTo(' Jordan@Example.com ');
    assert.ok(html.includes(`Pick a time for your call: <a href="${body.bookingUrl}"`));
    // the owner's email does not carry the prospect's link
    assert.ok(!sent().filter((c) => c.input?.Destination && !c.input.Destination.ToAddresses.includes(' Jordan@Example.com ')).some((c) => c.input.Message.Body.Html.Data.includes(token)));
});
test('event quote email carries the link too', async () => {
    const res = await handler(evt(payload({ serviceType: 'event', eventType: 'Wedding' })));
    const url = JSON.parse(res.body).bookingUrl;
    assert.ok(url); assert.ok(sesTo(' Jordan@Example.com ')[0].includes(`Pick a time for your call: <a href="${url}"`));
});
test('honeypot and spam filter responses are unchanged and create no link', async () => {
    for (const p of [payload({ honeypot: 'x' }), payload({ firstName: 'Xzqwrt', lastName: 'Bcdfgh' })]) {
        globalThis.__awsSent = [];
        const res = await handler(evt(p));
        assert.deepEqual(JSON.parse(res.body), { success: true, quoteId: 'filtered' });
        assert.equal(tokenPuts().length, 0); assert.equal(sesTo(' Jordan@Example.com ').length, 0);
    }
});
test('no secret or a storage failure: quote still succeeds without a link and the email has no link line', async () => {
    delete process.env.BOOKING_TOKEN_SECRET;
    let res = await handler(evt(payload()));
    assert.equal(res.statusCode, 200); assert.equal(JSON.parse(res.body).bookingUrl, null);
    assert.ok(!sesTo(' Jordan@Example.com ')[0].includes('Pick a time'));
    process.env.BOOKING_TOKEN_SECRET = 'quote-test-secret'; globalThis.__awsSent = [];
    const errors = []; const orig = console.error; console.error = (...a) => errors.push(a.map(String).join(' '));
    put = () => { throw Object.assign(new Error('AccessDenied'), { name: 'AccessDeniedException' }); };
    try { res = await handler(evt(payload())); } finally { console.error = orig; }
    const body = JSON.parse(res.body);
    assert.equal(res.statusCode, 200); assert.equal(body.success, true); assert.equal(body.bookingUrl, null);
    assert.ok(!sesTo(' Jordan@Example.com ')[0].includes('Pick a time'));
    const token = deriveToken('quote-test-secret', body.quoteId);
    assert.ok(!errors.some((l) => l.includes(token)), 'token not logged');
});
test('an existing link for the same lead is reused (conditional put fails) and still returned', async () => {
    put = () => { throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }); };
    const body = JSON.parse((await handler(evt(payload()))).body);
    assert.equal(body.bookingUrl, bookingUrl(deriveToken('quote-test-secret', body.quoteId)));
});
test('the link in the email is HTML-escaped and user input around it stays escaped', async () => {
    await handler(evt(payload({ firstName: 'Jo <b>x</b>', projectDescription: '<script>alert(1)</script>' })));
    const html = sesTo(' Jordan@Example.com ')[0];
    assert.ok(!html.includes('<script>alert(1)</script>')); assert.ok(!html.includes('<b>x</b>'));
    assert.match(html, /Pick a time for your call: <a href="https:\/\/atlantacreativeexchange\.com\/book\.html#t=[A-Za-z0-9_-]{43}"/);
});
