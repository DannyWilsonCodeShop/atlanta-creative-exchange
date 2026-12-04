// POST /quote intake suite: new app/website payload, old event payload, old
// digital payload, honeypot, HTML escaping, Bedrock prompt without prices.
// AWS calls are captured through the stub's globalThis.__awsResponder hook.
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadHandler } from './_testlib/setup.mjs';

const { handler } = await loadHandler();

function evt(bodyObj) {
    return {
        rawPath: '/quote',
        requestContext: { http: { method: 'POST', path: '/quote' } },
        httpMethod: 'POST',
        body: JSON.stringify(bodyObj),
        headers: {},
    };
}

// Classify a recorded stub command by its input shape.
function classify(cmd) {
    const i = cmd.input || {};
    if (i.modelId) return 'bedrock';
    if (i.Destination) return 'ses';
    if (i.MessageBody) return 'sms';
    if (i.Item && i.Item.quoteId) return 'legacy';
    if (i.Item && i.Item.id) return 'amplify';
    return 'other';
}
const sent = (kind) => (globalThis.__awsSent || []).filter((c) => classify(c) === kind).map((c) => c.input);

const BEDROCK_TEXT = 'Recommended approach: a growth-style web app. Next step: discovery call.';

beforeEach(() => {
    globalThis.__awsSent = [];
    globalThis.__awsResponder = (cmd) => {
        if (classify(cmd) === 'bedrock') {
            return { body: new TextEncoder().encode(JSON.stringify({ content: [{ text: BEDROCK_TEXT }] })) };
        }
        return {};
    };
});
after(() => {
    delete globalThis.__awsResponder;
    delete globalThis.__awsSent;
});

const newPayload = () => ({
    serviceType: 'digital',
    firstName: 'Jordan',
    lastName: 'Rivera',
    email: 'jordan@example.com',
    phone: '404-555-0100',
    organization: 'Rivera Studio',
    currentWebsite: 'https://rivera.example.com',
    digitalServices: ['Web app'],
    businessOffer: 'Custom prints and commissions',
    targetCustomers: 'Local galleries and collectors',
    projectDescription: 'Clients cannot book or pay online',
    features: ['Payments', 'Bookings / quotes'],
    hasExisting: 'Yes',
    existingUrl: 'https://old.example.com',
    timeline: '1-3 months',
    digitalBudget: 'Not sure yet, show me packages',
    howHeard: 'Referral',
    preferredContact: 'Phone call',
    bestCallTime: 'Weekdays after 3pm',
    digitalNotes: 'Call me first',
    submittedAt: '2026-01-01T00:00:00.000Z',
    source: 'website',
});

test('new-format payload saves all new fields to both tables and reaches prompt, emails and SMS', async () => {
    const res = await handler(evt(newPayload()));
    assert.equal(res.statusCode, 200);
    assert.notEqual(JSON.parse(res.body).quoteId, 'filtered');

    const [legacy] = sent('legacy');
    assert.equal(legacy.Item.currentWebsite.S, 'https://rivera.example.com');
    assert.equal(legacy.Item.businessOffer.S, 'Custom prints and commissions');
    assert.equal(legacy.Item.targetCustomers.S, 'Local galleries and collectors');
    assert.equal(legacy.Item.preferredContact.S, 'Phone call');
    assert.equal(legacy.Item.bestCallTime.S, 'Weekdays after 3pm');

    const [amp] = sent('amplify');
    assert.equal(amp.Item.currentWebsite, 'https://rivera.example.com');
    assert.equal(amp.Item.businessOffer, 'Custom prints and commissions');
    assert.equal(amp.Item.targetCustomers, 'Local galleries and collectors');
    assert.equal(amp.Item.preferredContact, 'Phone call');
    assert.equal(amp.Item.bestCallTime, 'Weekdays after 3pm');
    assert.equal(amp.Item.aiAnalysis, BEDROCK_TEXT);

    const [bedrock] = sent('bedrock');
    const prompt = JSON.parse(bedrock.body).messages[0].content;
    for (const s of ['https://rivera.example.com', 'Custom prints and commissions', 'Local galleries and collectors', 'Phone call', 'Weekdays after 3pm']) {
        assert.ok(prompt.includes(s), `prompt contains ${s}`);
    }

    const [owner, customer] = sent('ses');
    assert.equal(owner.Message.Subject.Data, '[ACE Project] Web app — Jordan Rivera');
    const ownerHtml = owner.Message.Body.Html.Data;
    for (const s of ['Custom prints and commissions', 'Local galleries and collectors', 'Phone call', 'Weekdays after 3pm', 'https://rivera.example.com']) {
        assert.ok(ownerHtml.includes(s), `owner email contains ${s}`);
    }
    assert.deepEqual(customer.Destination.ToAddresses, ['jordan@example.com']);
    const custHtml = customer.Message.Body.Html.Data;
    assert.ok(custHtml.includes('Custom prints and commissions'));
    assert.ok(custHtml.includes('Local galleries and collectors'));

    const [text] = sent('sms');
    assert.equal(text.MessageBody,
        'New ACE project request! Jordan Rivera - Web app. Budget: Not sure yet, show me packages. Check admin portal.');
});

test('Bedrock prompt for app projects has no dollar prices and no pricing guide', async () => {
    await handler(evt(newPayload()));
    const [bedrock] = sent('bedrock');
    const prompt = JSON.parse(bedrock.body).messages[0].content;
    assert.ok(!prompt.includes('$'), 'no dollar sign in prompt');
    assert.ok(!prompt.includes('PRICING GUIDE'));
    assert.ok(prompt.includes('under 300 words'));
});

test('customer confirmation has no payment-terms or event wording', async () => {
    await handler(evt(newPayload()));
    const custHtml = sent('ses')[1].Message.Body.Html.Data;
    assert.ok(!/payment terms|deposit|balance|event|24 hours/i.test(custHtml));
});

test('HTML in user text is escaped in the customer and owner emails', async () => {
    const p = newPayload();
    p.firstName = 'Jo <script>alert(1)</script>';
    p.businessOffer = '<img src=x onerror=alert(1)>';
    p.projectDescription = 'Tom & "Jerry" <b>bold</b>';
    await handler(evt(p));
    for (const msg of sent('ses')) {
        const html = msg.Message.Body.Html.Data;
        assert.ok(!html.includes('<script>alert(1)</script>'));
        assert.ok(!html.includes('<img src=x'));
        assert.ok(!html.includes('<b>bold</b>'));
    }
    const custHtml = sent('ses')[1].Message.Body.Html.Data;
    assert.ok(custHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(custHtml.includes('Tom &amp; &quot;Jerry&quot; &lt;b&gt;bold&lt;/b&gt;'));
});

test('old event payload still saves event fields and keeps the event subject', async () => {
    const res = await handler(evt({
        serviceType: 'event',
        firstName: 'Casey', lastName: 'Lee', email: 'casey@example.com', phone: '404-555-0101',
        eventType: 'Wedding',
        eventDates: [{ date: '2026-06-01', startTime: '18:00', endTime: '22:00' }],
        services: ['DJ'], venueName: 'The Hall', roomSize: 'Medium', budget: '$2000',
    }));
    assert.equal(res.statusCode, 200);
    const [legacy] = sent('legacy');
    assert.equal(legacy.Item.eventType.S, 'Wedding');
    assert.equal(legacy.Item.venueName.S, 'The Hall');
    assert.equal(legacy.Item.businessOffer, undefined);
    const [amp] = sent('amplify');
    assert.equal(amp.Item.eventType, 'Wedding');
    assert.equal(amp.Item.venueName, 'The Hall');
    const [owner, customer] = sent('ses');
    assert.equal(owner.Message.Subject.Data, '[ACE Quote] Wedding — Casey Lee');
    assert.ok(customer.Message.Body.Html.Data.includes('Payment Terms'));
    const prompt = JSON.parse(sent('bedrock')[0].body).messages[0].content;
    assert.ok(prompt.includes('PRICING GUIDE'));
    assert.match(sent('sms')[0].MessageBody, /^New ACE Quote! Casey Lee - Event: Wedding\./);
});

test('old digital payload without the new fields does not throw and stores blanks', async () => {
    const res = await handler(evt({
        serviceType: 'digital',
        firstName: 'Sam', lastName: 'Ortiz', email: 'sam@example.com', phone: '404-555-0102',
        digitalServices: ['Website'], projectDescription: 'Need a site',
        pageCount: '5', designDirection: 'Clean', referenceSites: 'a.com', ongoingSupport: 'Yes',
        digitalBudget: '$1,500-$5,000',
    }));
    assert.equal(res.statusCode, 200);
    const [legacy] = sent('legacy');
    assert.equal(legacy.Item.currentWebsite.S, '');
    assert.equal(legacy.Item.preferredContact.S, '');
    assert.equal(legacy.Item.pageCount.S, '5');
    const [amp] = sent('amplify');
    assert.equal(amp.Item.currentWebsite, null);
    assert.equal(amp.Item.bestCallTime, null);
    assert.equal(amp.Item.pageCount, '5');
    assert.equal(sent('ses').length, 2);
    assert.equal(sent('sms').length, 1);
});

test('honeypot payload sends and saves nothing', async () => {
    const p = newPayload();
    p.honeypot = 'bot';
    const res = await handler(evt(p));
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).quoteId, 'filtered');
    assert.equal((globalThis.__awsSent || []).length, 0);
});
