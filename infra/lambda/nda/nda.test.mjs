// Run: node --test infra/lambda/nda/nda.test.mjs   (no AWS, no network, no node_modules)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, MAX_BYTES } from './index.mjs';
import { createStore, leadStatus } from './store.mjs';
import { buildNdaRaw } from './mail.mjs';

const TEMPLATE = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 250, 251, 252, 255]), Buffer.from('\n%%EOF')]);
const QUOTES = { 'lead-1': { id: 'lead-1', clientName: 'Ann Lee', email: 'ann@example.com' }, 'lead-2': { id: 'lead-2', clientName: 'No Mail', email: '' } };
const UUID = /^[0-9a-f-]{36}$/;

function fakeStore() {
  const rows = [];
  return { rows,
    async putRow(r) { rows.push({ ...r }); },
    async getRow(id) { return rows.find((r) => r.ndaId === id) || null; },
    async updateRow(r, f) { Object.assign(rows.find((x) => x.ndaId === r.ndaId), f); },
    async deleteRow(r) { rows.splice(rows.findIndex((x) => x.ndaId === r.ndaId), 1); },
    async listRows() { return rows.map((r) => ({ ...r })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); } };
}
function setup({ sesFails = false, objects = {} } = {}) {
  const store = fakeStore(), sent = [], presigned = [], removed = [], copies = [];
  const files = new Map(Object.entries({ 'nda/template/ACE_Mutual_NDA.pdf': TEMPLATE, ...objects }));
  let clock = Date.parse('2025-06-02T13:00:00Z');
  const s3 = {
    async getObject(k) { if (!files.has(k)) throw new Error('NoSuchKey'); return files.get(k); },
    async head(k) { if (!files.has(k)) throw new Error('NotFound'); return { size: files.get(k).length }; },
    async firstBytes(k, n) { return files.get(k).subarray(0, n); },
    async remove(k) { removed.push(k); files.delete(k); },
    async copy(from, to) { copies.push([from, to]); files.set(to, files.get(from)); } };
  const ses = { async send(m) { if (sesFails) throw new Error('ses down'); sent.push(m); } };
  const presign = async (o) => { presigned.push(o); return `https://s3.example/${o.key}?sig=1`; };
  const quotes = { async get(id) { return QUOTES[id] || null; } };
  const handler = createHandler({ store, s3, presign, ses, quotes, now: () => (clock += 1000) });
  return { handler, store, sent, presigned, removed, copies, files };
}
const ev = (method, sub, { body, query, groups = ['owner'], claims = true } = {}) => ({
  requestContext: { http: { method }, ...(claims ? { authorizer: { jwt: { claims: { username: 'danny', 'cognito:groups': groups } } } } : {}) },
  rawPath: `/nda/admin/${sub}`, queryStringParameters: query, body: body === undefined ? undefined : JSON.stringify(body), headers: { origin: 'https://admin.atlantacreativeexchange.com' } });
const call = async (h, ...a) => { const r = await h(ev(...a)); return { status: r.statusCode, body: JSON.parse(r.body || '{}') }; };
// Decode the MIME parts of a raw message.
function parts(raw) {
  const [head, ...rest] = raw.split('\r\n\r\n');
  const b = rest.join('\r\n\r\n');
  const html = Buffer.from(b.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n\r\n')[0].replace(/\r\n/g, ''), 'base64').toString();
  const pdfPart = b.split('filename="ACE_Mutual_NDA.pdf"\r\n\r\n')[1];
  const b64 = pdfPart.split('\r\n\r\n')[0];
  return { head, html, b64, pdf: Buffer.from(b64.replace(/\r\n/g, ''), 'base64') };
}

test('send goes to the stored quote email even when the body names another address', async () => {
  const { handler, sent, store } = setup();
  const r = await call(handler, 'POST', 'send', { body: { leadId: 'lead-1', email: 'evil@x.com', to: 'evil2@x.com' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.to, 'ann@example.com');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'ann@example.com');
  assert.ok(!sent[0].raw.includes('evil'));
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0].status, 'sent');
  assert.ok(!JSON.stringify(store.rows).includes('ann@example.com'), 'email is not stored');
});
test('send attaches the template PDF, folded at 76 chars, with From and Reply-To set', async () => {
  const { handler, sent } = setup();
  await call(handler, 'POST', 'send', { body: { leadId: 'lead-1' } });
  const p = parts(sent[0].raw);
  assert.deepEqual(p.pdf, TEMPLATE);
  assert.ok(p.b64.split('\r\n').every((l) => l.length <= 76));
  assert.match(p.head, /^From: Atlanta Creative Exchange <info@atlantacreativeexchange.com>/m);
  assert.match(p.head, /^Reply-To: info@atlantacreativeexchange.com$/m);
  assert.match(sent[0].raw, /Content-Type: application\/pdf; name="ACE_Mutual_NDA.pdf"/);
});
test('send: unknown lead 404, lead without email 422, missing leadId 400', async () => {
  const { handler, sent } = setup();
  assert.equal((await call(handler, 'POST', 'send', { body: { leadId: 'nope' } })).status, 404);
  assert.equal((await call(handler, 'POST', 'send', { body: { leadId: 'lead-2' } })).status, 422);
  assert.equal((await call(handler, 'POST', 'send', { body: {} })).status, 400);
  assert.equal(sent.length, 0);
});
test('a name with <script> and quotes is escaped in the HTML', () => {
  const raw = buildNdaRaw({ to: 'a@b.co', name: `<script>alert("x")</script> O'Neil`, pdf: TEMPLATE });
  const { html } = parts(raw);
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; O&#39;Neil'));
});
test('CR/LF in the name or recipient cannot inject headers', () => {
  const raw = buildNdaRaw({ to: 'a@b.co\r\nBcc: x@y.co', name: 'Ann\r\nBcc: z@y.co', pdf: TEMPLATE, subject: 'Hi\r\nBcc: q@y.co' });
  const { head } = parts(raw);
  assert.ok(!/^Bcc:/mi.test(head));
  assert.ok(!/^Bcc:/mi.test(raw));
});
test('dryRun sends nothing and records nothing', async () => {
  const { handler, sent, store } = setup();
  const r = await call(handler, 'POST', 'send', { body: { leadId: 'lead-1', dryRun: true } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { dryRun: true, to: 'ann@example.com', subject: 'Mutual NDA from Atlanta Creative Exchange', attachmentBytes: TEMPLATE.length });
  assert.equal(sent.length, 0);
  assert.equal(store.rows.length, 0);
});
test('SES failure returns 502 and records no row', async () => {
  const { handler, store } = setup({ sesFails: true });
  const r = await call(handler, 'POST', 'send', { body: { leadId: 'lead-1' } });
  assert.equal(r.status, 502);
  assert.equal(store.rows.length, 0);
});

const ROUTES = [['POST', 'send', { leadId: 'lead-1' }], ['POST', 'upload-url', { leadId: 'lead-1', kind: 'signed', size: 10 }], ['POST', 'confirm', { ndaId: 'x' }],
  ['GET', 'list'], ['GET', 'download-url'], ['POST', 'template-upload-url', { size: 10 }], ['POST', 'template-confirm', { uploadId: 'x' }]];
test('every route is 401 without claims and 403 for crew/customer', async () => {
  const { handler, sent, store } = setup();
  for (const [m, sub, body] of ROUTES) {
    assert.equal((await call(handler, m, sub, { body, claims: false })).status, 401, `${sub} no claims`);
    for (const g of [['crew'], ['customer'], []]) assert.equal((await call(handler, m, sub, { body, groups: g })).status, 403, `${sub} ${g}`);
    assert.equal((await call(handler, m, sub, { body, groups: ['manager'] })).status !== 403, true, `${sub} manager allowed`);
  }
  assert.equal(sent.length, 1, 'only the allowed manager call sent mail');
  assert.equal(store.rows.filter((r) => r.status === 'sent').length, 1);
});
test('OPTIONS is 204 without auth', async () => {
  const { handler } = setup();
  const r = await handler({ requestContext: { http: { method: 'OPTIONS' } }, rawPath: '/nda/admin/send', headers: { origin: 'https://admin.atlantacreativeexchange.com' } });
  assert.equal(r.statusCode, 204);
  assert.equal(r.headers['Access-Control-Allow-Origin'], 'https://admin.atlantacreativeexchange.com');
});

test('upload-url rejects size 0, over 10 MB, non-integers, bad kind, unknown lead', async () => {
  const { handler, store } = setup();
  const bad = async (b) => (await call(handler, 'POST', 'upload-url', { body: b })).status;
  assert.equal(await bad({ leadId: 'lead-1', kind: 'signed', size: 0 }), 400);
  assert.equal(await bad({ leadId: 'lead-1', kind: 'signed', size: MAX_BYTES + 1 }), 400);
  assert.equal(await bad({ leadId: 'lead-1', kind: 'signed', size: 1.5 }), 400);
  assert.equal(await bad({ leadId: 'lead-1', kind: 'other', size: 5 }), 400);
  assert.equal(await bad({ leadId: '../x', kind: 'signed', size: 5 }), 400);
  assert.equal(await bad({ leadId: 'ghost', kind: 'signed', size: 5 }), 404);
  assert.equal(store.rows.length, 0);
});
test('upload-url returns a 300 s PUT signed with content type and length', async () => {
  const { handler, presigned, store } = setup();
  const r = await call(handler, 'POST', 'upload-url', { body: { leadId: 'lead-1', kind: 'signed', size: MAX_BYTES } });
  assert.equal(r.status, 200);
  assert.match(r.body.ndaId, UUID);
  assert.equal(r.body.expiresIn, 300);
  assert.equal(presigned[0].method, 'PUT');
  assert.equal(presigned[0].contentType, 'application/pdf');
  assert.equal(presigned[0].contentLength, MAX_BYTES);
  assert.equal(presigned[0].expiresIn, 300);
  assert.equal(presigned[0].key, `nda/signed/lead-1/${r.body.ndaId}.pdf`);
  assert.equal(store.rows[0].status, 'pending');
});

async function upload(t, kind, bytes) {
  const r = await call(t.handler, 'POST', 'upload-url', { body: { leadId: 'lead-1', kind, size: bytes.length } });
  t.files.set(`nda/signed/lead-1/${r.body.ndaId}.pdf`, bytes);
  return r.body.ndaId;
}
const PDF = Buffer.from('%PDF-1.7 signed');
test('confirm rejects non-PDF bytes: object deleted, row rejected, not listed', async () => {
  const t = setup();
  const id = await upload(t, 'signed', Buffer.from('<html>not a pdf</html>'));
  const r = await call(t.handler, 'POST', 'confirm', { body: { ndaId: id } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'not_a_pdf');
  assert.deepEqual(t.removed, [`nda/signed/lead-1/${id}.pdf`]);
  assert.equal(t.store.rows[0].status, 'rejected');
  assert.deepEqual((await call(t.handler, 'GET', 'list', { query: { leadId: 'lead-1' } })).body.items, []);
});
test('confirm with no uploaded file is 400 file_missing; unknown id 404; twice 409', async () => {
  const t = setup();
  const r = await call(t.handler, 'POST', 'upload-url', { body: { leadId: 'lead-1', kind: 'signed', size: 5 } });
  assert.equal((await call(t.handler, 'POST', 'confirm', { body: { ndaId: r.body.ndaId } })).body.error, 'file_missing');
  assert.equal((await call(t.handler, 'POST', 'confirm', { body: { ndaId: '11111111-1111-1111-1111-111111111111' } })).status, 404);
  t.files.set(`nda/signed/lead-1/${r.body.ndaId}.pdf`, PDF);
  assert.equal((await call(t.handler, 'POST', 'confirm', { body: { ndaId: r.body.ndaId } })).status, 200);
  assert.equal((await call(t.handler, 'POST', 'confirm', { body: { ndaId: r.body.ndaId } })).status, 409);
});
test('status goes Not sent, Sent, Signed and a send after Signed stays Signed', async () => {
  const t = setup();
  const status = async () => (await call(t.handler, 'GET', 'list', { query: { leadId: 'lead-1' } })).body.leadStatus;
  assert.equal((await status()).status, 'not_sent');
  await call(t.handler, 'POST', 'send', { body: { leadId: 'lead-1' } });
  const sent = await status();
  assert.equal(sent.status, 'sent');
  assert.ok(sent.sentAt);
  const id = await upload(t, 'signed', PDF);
  const c = await call(t.handler, 'POST', 'confirm', { body: { ndaId: id } });
  assert.equal(c.status, 200);
  assert.equal(c.body.leadStatus.status, 'signed');
  assert.equal(t.store.rows.length, 1, 'signed copy attached to the sent row, placeholder removed');
  assert.equal(t.store.rows[0].uploadedBy, 'danny');
  await call(t.handler, 'POST', 'send', { body: { leadId: 'lead-1' } });
  const after = await status();
  assert.equal(after.status, 'signed');
  assert.ok(after.signedAt);
  assert.equal((await call(t.handler, 'GET', 'list', { query: { leadId: 'lead-1' } })).body.items.length, 2);
});
test('a signed upload with no sent row is recorded as a standalone signed row', async () => {
  const t = setup();
  const id = await upload(t, 'signed', PDF);
  const c = await call(t.handler, 'POST', 'confirm', { body: { ndaId: id } });
  assert.equal(c.body.leadStatus.status, 'signed');
  assert.equal(t.store.rows[0].source, 'admin');
});
test('client-supplied NDA is recorded signed with uploadedBy and source client', async () => {
  const t = setup();
  await call(t.handler, 'POST', 'send', { body: { leadId: 'lead-1' } });
  const id = await upload(t, 'client', PDF);
  const c = await call(t.handler, 'POST', 'confirm', { body: { ndaId: id } });
  assert.equal(c.status, 200);
  const row = t.store.rows.find((r) => r.ndaId === id);
  assert.equal(row.status, 'signed');
  assert.equal(row.source, 'client');
  assert.equal(row.uploadedBy, 'danny');
  assert.equal(t.store.rows.find((r) => r.status === 'sent').status, 'sent', 'client NDA does not consume the sent row');
});
test('download-url is a 300 s attachment GET; rows without a file are 404; list hides fileKey', async () => {
  const t = setup();
  await call(t.handler, 'POST', 'send', { body: { leadId: 'lead-1' } });
  const sentId = t.store.rows[0].ndaId;
  assert.equal((await call(t.handler, 'GET', 'download-url', { query: { ndaId: sentId } })).body.error, 'no_file');
  const id = await upload(t, 'client', PDF);
  await call(t.handler, 'POST', 'confirm', { body: { ndaId: id } });
  const r = await call(t.handler, 'GET', 'download-url', { query: { ndaId: id } });
  assert.equal(r.status, 200);
  const g = t.presigned.at(-1);
  assert.equal(g.method, 'GET'); assert.equal(g.expiresIn, 300); assert.match(g.disposition, /^attachment/);
  const items = (await call(t.handler, 'GET', 'list')).body.items;
  assert.ok(items.every((i) => !('fileKey' in i) && !('pk' in i)));
  assert.equal(items.find((i) => i.ndaId === id).hasFile, true);
});
test('template replace: size checked, non-PDF rejected and deleted, PDF copied over the template', async () => {
  const t = setup();
  assert.equal((await call(t.handler, 'POST', 'template-upload-url', { body: { size: 0 } })).status, 400);
  const u = await call(t.handler, 'POST', 'template-upload-url', { body: { size: 20 } });
  const key = `nda/template-upload/${u.body.uploadId}.pdf`;
  t.files.set(key, Buffer.from('nope nope nope'));
  assert.equal((await call(t.handler, 'POST', 'template-confirm', { body: { uploadId: u.body.uploadId } })).status, 400);
  assert.deepEqual(t.files.get('nda/template/ACE_Mutual_NDA.pdf'), TEMPLATE);
  t.files.set(key, PDF);
  assert.equal((await call(t.handler, 'POST', 'template-confirm', { body: { uploadId: u.body.uploadId } })).status, 200);
  assert.deepEqual(t.files.get('nda/template/ACE_Mutual_NDA.pdf'), PDF);
  assert.equal(t.files.has(key), false);
});

test('leadStatus: pure transitions', () => {
  assert.equal(leadStatus([]).status, 'not_sent');
  assert.equal(leadStatus([{ status: 'sent', sentAt: '2025-01-01' }, { status: 'sent', sentAt: '2025-02-01' }]).sentAt, '2025-02-01');
  const s = leadStatus([{ status: 'sent', sentAt: '2025-03-01' }, { status: 'signed', signedAt: '2025-02-01', sentAt: '2025-01-01' }]);
  assert.equal(s.status, 'signed');
  assert.equal(s.signedAt, '2025-02-01');
});
test('createStore writes pk NDA with sk createdAt#ndaId and queries by pk', async () => {
  const calls = [];
  class Cmd { constructor(i) { this.input = i; } }
  const C = { PutCommand: class extends Cmd {}, QueryCommand: class extends Cmd {}, UpdateCommand: class extends Cmd {}, DeleteCommand: class extends Cmd {}, GetCommand: class extends Cmd {} };
  const client = { async send(c) { calls.push(c); return c instanceof C.QueryCommand ? { Items: [{ ndaId: 'a', createdAt: '1' }, { ndaId: 'b', createdAt: '2' }] } : {}; } };
  const s = createStore({ client, C, table: 'ACE-NDA' });
  await s.putRow({ ndaId: 'a', createdAt: '2025-01-01T00:00:00.000Z' });
  assert.equal(calls[0].input.Item.pk, 'NDA');
  assert.equal(calls[0].input.Item.sk, '2025-01-01T00:00:00.000Z#a');
  assert.equal((await s.getRow('b')).ndaId, 'b');
  assert.deepEqual((await s.listRows()).map((r) => r.ndaId), ['b', 'a']);
  await s.updateRow({ ndaId: 'a', createdAt: '1' }, { status: 'signed' });
  assert.equal(calls.at(-1).input.UpdateExpression, 'SET #f0 = :v0');
});
