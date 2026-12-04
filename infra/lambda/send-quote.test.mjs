// /send-quote route + owner email admin link. AWS calls are captured through
// the stub's globalThis.__awsResponder hook (no real AWS, no real email).
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadHandler } from './_testlib/setup.mjs';

const { handler } = await loadHandler();

const evt = (path, bodyObj) => ({
    rawPath: path,
    requestContext: { http: { method: 'POST', path } },
    httpMethod: 'POST',
    body: JSON.stringify(bodyObj),
    headers: {},
});

const isGet = (cmd) => cmd.input && cmd.input.Key && !cmd.input.Item;
const sentEmails = () => (globalThis.__awsSent || []).filter((c) => c.input && c.input.Destination).map((c) => c.input);

let stored;
let sesFails;
beforeEach(() => {
    globalThis.__awsSent = [];
    sesFails = false;
    stored = undefined;
    globalThis.__awsResponder = (cmd) => {
        if (isGet(cmd)) return { Item: stored };
        if (cmd.input && cmd.input.Destination && sesFails) throw new Error('SES down');
        if (cmd.input && cmd.input.modelId) {
            return { body: new TextEncoder().encode(JSON.stringify({ content: [{ text: 'ok' }] })) };
        }
        return {};
    };
});
after(() => {
    delete globalThis.__awsResponder;
    delete globalThis.__awsSent;
});

const digitalQuote = () => ({
    id: 'q-123',
    serviceType: 'digital',
    firstName: 'Jordan',
    lastName: 'Rivera',
    email: 'jordan@example.com',
    organization: 'Rivera <Studio>',
    digitalServices: ['Web app'],
    projectDescription: 'Clients cannot book online',
    features: ['Payments', 'Bookings'],
    timeline: '2 months',
});
const sendBody = (extra = {}) => ({
    quoteId: 'q-123',
    scopeSummary: 'A booking site <script>alert(1)</script>',
    recommendation: 'Start with the Growth package',
    notes: 'Happy to talk it over',
    ...extra,
});

test('owner notification links to the real admin URL, never localhost (event and digital)', async () => {
    for (const body of [
        { firstName: 'Jordan', lastName: 'Rivera', email: 'j@example.com', phone: '1', eventType: 'Party' },
        { serviceType: 'digital', firstName: 'Jordan', lastName: 'Rivera', email: 'j@example.com', phone: '1' },
    ]) {
        globalThis.__awsSent = [];
        const res = await handler(evt('/quote', body));
        assert.equal(res.statusCode, 200);
        const owner = sentEmails().find((m) => m.Destination.ToAddresses.includes('wilson.danny@me.com'));
        const html = owner.Message.Body.Html.Data;
        assert.match(html, /https:\/\/admin\.atlantacreativeexchange\.com\/quotes\/[0-9a-f-]{36}/);
        assert.ok(!html.includes('localhost'));
        const quoteId = JSON.parse(res.body).quoteId;
        assert.ok(html.includes(`https://admin.atlantacreativeexchange.com/quotes/${quoteId}`));
    }
});

test('/send-quote without name fields reaches the handler and sends (digital)', async () => {
    stored = digitalQuote();
    const res = await handler(evt('/send-quote', sendBody({ clientEmail: 'attacker@evil.test' })));
    assert.equal(res.statusCode, 200);
    const out = JSON.parse(res.body);
    assert.equal(out.success, true);
    assert.equal(out.sent, true);
    const mails = sentEmails();
    const client = mails.find((m) => m.Destination.ToAddresses.includes('jordan@example.com'));
    assert.ok(client, 'client email sent to the stored address');
    assert.ok(!mails.some((m) => m.Destination.ToAddresses.includes('attacker@evil.test')));
});

test('digital quote email: branded, project-shaped, escaped, no prices without amount', async () => {
    stored = digitalQuote();
    await handler(evt('/send-quote', sendBody()));
    const html = sentEmails().find((m) => m.Destination.ToAddresses.includes('jordan@example.com')).Message.Body.Html.Data;
    assert.ok(html.includes('src="https://atlantacreativeexchange.com/Resources/optimized/logo-email.png"'));
    assert.ok(html.includes('https://atlantacreativeexchange.com/book.html'));
    assert.ok(html.includes('30 minute call'));
    assert.ok(html.includes('Web app') && html.includes('Payments, Bookings') && html.includes('2 months'));
    assert.ok(html.includes('Start with the Growth package'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('Rivera &lt;Studio&gt;'));
    assert.ok(!html.includes('$'), 'no prices unless the owner entered an amount');
    for (const word of ['Event Type', 'Venue', 'deposit', 'Deposit', 'casting', 'Casting']) {
        assert.ok(!html.includes(word), `no event/casting wording: ${word}`);
    }
});

test('digital quote email shows amount and owner payment terms only when entered', async () => {
    stored = digitalQuote();
    await handler(evt('/send-quote', sendBody({ amount: 4500, paymentTerms: 'Half to start <b>now</b>' })));
    const html = sentEmails().find((m) => m.Destination.ToAddresses.includes('jordan@example.com')).Message.Body.Html.Data;
    assert.ok(html.includes('$4,500'));
    assert.ok(html.includes('Half to start &lt;b&gt;now&lt;/b&gt;'));
});

test('event quote still uses the event template, sent to the stored email', async () => {
    stored = { id: 'q-123', serviceType: 'event', email: 'host@example.com', firstName: 'Host' };
    const res = await handler(evt('/send-quote', {
        quoteId: 'q-123', clientName: 'Host Person', clientEmail: 'other@example.com',
        eventType: 'Wedding', eventDates: [{ date: '2026-06-01', startTime: '5pm', endTime: '9pm' }],
        services: ['DJ'], venueName: 'Grand Hall', roomSize: 'Medium',
        lineItems: [{ description: 'DJ', quantity: 1, unitPrice: 1000, total: 1000 }],
        subtotal: 1000, discount: 0, total: 1000, depositRequired: 500, notes: '', validUntil: 'June 1, 2026',
    }));
    assert.equal(res.statusCode, 200);
    const mails = sentEmails();
    const client = mails.find((m) => m.Destination.ToAddresses.includes('host@example.com'));
    assert.ok(client);
    assert.ok(!mails.some((m) => m.Destination.ToAddresses.includes('other@example.com')));
    const html = client.Message.Body.Html.Data;
    assert.ok(html.includes('Event Type') && html.includes('Wedding') && html.includes('Grand Hall'));
    assert.ok(html.includes('Deposit to secure date') && html.includes('A deposit is required to secure your date'));
});

test('unknown quote id: 404, nothing sent', async () => {
    stored = undefined;
    const res = await handler(evt('/send-quote', sendBody({ quoteId: 'nope' })));
    assert.equal(res.statusCode, 404);
    assert.equal(JSON.parse(res.body).success, false);
    assert.equal(sentEmails().length, 0);
});

test('missing quote id: 400, nothing sent', async () => {
    const res = await handler(evt('/send-quote', { clientEmail: 'a@b.test', scopeSummary: 'x' }));
    assert.equal(res.statusCode, 400);
    assert.equal(sentEmails().length, 0);
});

test('digital quote with nothing to say: 400, nothing sent', async () => {
    stored = digitalQuote();
    const res = await handler(evt('/send-quote', { quoteId: 'q-123' }));
    assert.equal(res.statusCode, 400);
    assert.equal(sentEmails().length, 0);
});

test('SES failure returns an error status, never success (digital and event)', async () => {
    for (const [q, body] of [
        [digitalQuote(), sendBody()],
        [{ id: 'q-123', serviceType: 'event', email: 'host@example.com' }, {
            quoteId: 'q-123', clientName: 'H', lineItems: [{ description: 'DJ', quantity: 1, unitPrice: 1, total: 1 }], total: 1,
        }],
    ]) {
        stored = q;
        sesFails = true;
        const res = await handler(evt('/send-quote', body));
        assert.equal(res.statusCode, 502);
        const out = JSON.parse(res.body);
        assert.equal(out.success, false);
        assert.equal(out.sent, false);
        assert.ok(out.error);
    }
});
