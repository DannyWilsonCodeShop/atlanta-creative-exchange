// ACE-NDAHandler: send the mutual NDA to a lead, keep signed copies, show history.
// Routes (HTTP API zuq0ae5dqf), all under /nda/admin, JWT authorizer plus owner/manager check here:
//   POST /nda/admin/send                  {leadId, dryRun?}        email the NDA to the stored Quote email
//   POST /nda/admin/upload-url            {leadId, kind, size}     presigned PUT for a signed/client PDF
//   POST /nda/admin/confirm               {ndaId}                  verify the upload is a PDF and record it
//   GET  /nda/admin/list?leadId=          history (+ status when leadId given)
//   GET  /nda/admin/download-url?ndaId=   presigned GET for a stored PDF
//   POST /nda/admin/template-upload-url   {size}                   presigned PUT for a new template
//   POST /nda/admin/template-confirm      {uploadId}               verify and replace the template
// OPTIONS /nda/{proxy+} is unauthenticated (CORS preflight).
import { randomUUID } from 'node:crypto';
import { createStore, loadSdk, leadStatus, pickSentRow } from './store.mjs';
import { buildNdaRaw, NDA_SUBJECT, FROM } from './mail.mjs';
const ORIGINS = ['https://atlantacreativeexchange.com', 'https://www.atlantacreativeexchange.com', 'https://admin.atlantacreativeexchange.com', 'http://localhost:5173'];
export const MAX_BYTES = 10485760;
const EXPIRES = 300;
const TEMPLATE_KEY_DEFAULT = 'nda/template/ACE_Mutual_NDA.pdf';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (statusCode, body, origin) => ({ statusCode, body: JSON.stringify(body), headers: {
  'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0], 'Vary': 'Origin',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS' } });
function adminClaims(event) {
  const c = event.requestContext?.authorizer?.jwt?.claims;
  if (!c) return null;
  const g = c['cognito:groups'];
  const groups = Array.isArray(g) ? g : String(g || '').replace(/[\[\]]/g, '').split(/[\s,]+/).filter(Boolean);
  return groups.some((x) => x === 'owner' || x === 'manager') ? c : false;
}
const publicRow = ({ pk, sk, fileKey, ...r }) => ({ ...r, hasFile: !!fileKey });
const validSize = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_BYTES;

export function createHandler(deps) {
  const { store, s3, presign, ses, quotes, now = () => Date.now(), templateKey = TEMPLATE_KEY_DEFAULT } = deps;
  const iso = () => new Date(now()).toISOString();

  async function send(body, origin) {
    const leadId = body.leadId;
    if (typeof leadId !== 'string' || !ID_RE.test(leadId)) return json(400, { error: 'invalid_input' }, origin);
    const quote = await quotes.get(leadId);
    if (!quote) return json(404, { error: 'lead_not_found' }, origin);
    const to = String(quote.email || '').trim(); // recipient is ONLY the stored email; body.email / body.to are ignored
    if (!EMAIL_RE.test(to)) return json(422, { error: 'no_valid_email' }, origin);
    const pdf = await s3.getObject(templateKey);
    const raw = buildNdaRaw({ to, name: quote.clientName || quote.name, pdf, subject: NDA_SUBJECT });
    if (body.dryRun === true) return json(200, { dryRun: true, to, subject: NDA_SUBJECT, attachmentBytes: pdf.length }, origin);
    try { await ses.send({ from: FROM(), to, raw }); }
    catch (e) { console.error('SES send failed:', e.message); return json(502, { error: 'send_failed' }, origin); }
    const t = iso();
    const row = { ndaId: randomUUID(), leadId, clientName: String(quote.clientName || quote.name || '').slice(0, 200), kind: 'sent', status: 'sent', sentAt: t, createdAt: t };
    await store.putRow(row);
    return json(200, { success: true, ndaId: row.ndaId, to, sentAt: t }, origin);
  }

  async function uploadUrl(body, claims, origin) {
    const { leadId, kind, size } = body;
    if (typeof leadId !== 'string' || !ID_RE.test(leadId) || !['signed', 'client'].includes(kind) || !validSize(size)) return json(400, { error: 'invalid_input' }, origin);
    const quote = await quotes.get(leadId);
    if (!quote) return json(404, { error: 'lead_not_found' }, origin);
    const ndaId = randomUUID(), key = `nda/signed/${leadId}/${ndaId}.pdf`, t = iso();
    await store.putRow({ ndaId, leadId, clientName: String(quote.clientName || quote.name || '').slice(0, 200), kind, status: 'pending', fileKey: key, size, uploadedBy: who(claims), createdAt: t });
    const url = await presign({ method: 'PUT', key, contentType: 'application/pdf', contentLength: size, expiresIn: EXPIRES });
    return json(200, { ndaId, uploadUrl: url, headers: { 'Content-Type': 'application/pdf' }, expiresIn: EXPIRES }, origin);
  }

  /** HeadObject size + first 5 bytes. Returns null when fine, else an error code (the object is deleted by the caller). */
  async function checkPdf(key) {
    let head;
    try { head = await s3.head(key); } catch { return 'file_missing'; }
    if (!head || !(head.size >= 5) || head.size > MAX_BYTES) return 'not_a_pdf';
    const first = await s3.firstBytes(key, 5);
    return Buffer.from(first).toString('latin1') === '%PDF-' ? null : 'not_a_pdf';
  }

  async function confirm(body, claims, origin) {
    if (typeof body.ndaId !== 'string' || !UUID_RE.test(body.ndaId)) return json(400, { error: 'invalid_input' }, origin);
    const row = await store.getRow(body.ndaId);
    if (!row) return json(404, { error: 'not_found' }, origin);
    if (row.status !== 'pending') return json(409, { error: 'not_pending' }, origin);
    const bad = await checkPdf(row.fileKey);
    if (bad === 'file_missing') return json(400, { error: bad }, origin);
    if (bad) {
      try { await s3.remove(row.fileKey); } catch (e) { console.error('delete failed:', e.message); }
      await store.updateRow(row, { status: 'rejected' });
      return json(400, { error: bad }, origin);
    }
    const t = iso(), by = who(claims), rows = await store.listRows();
    const target = row.kind === 'signed' ? pickSentRow(rows, row.leadId) : null;
    let result;
    if (target) { // attach to the lead's latest sent row; the pending placeholder is dropped
      await store.updateRow(target, { status: 'signed', signedAt: t, fileKey: row.fileKey, uploadedBy: by });
      await store.deleteRow(row);
      result = { ...target, status: 'signed', signedAt: t, fileKey: row.fileKey, uploadedBy: by };
    } else {
      const fields = { status: 'signed', signedAt: t, uploadedBy: by, source: row.kind === 'client' ? 'client' : 'admin' };
      await store.updateRow(row, fields);
      result = { ...row, ...fields };
    }
    const after = (await store.listRows()).filter((r) => r.leadId === row.leadId && ['sent', 'signed'].includes(r.status));
    return json(200, { success: true, ndaId: result.ndaId, nda: publicRow(result), leadStatus: leadStatus(after) }, origin);
  }

  async function list(query, origin) {
    const leadId = query.leadId;
    if (leadId !== undefined && (typeof leadId !== 'string' || !ID_RE.test(leadId))) return json(400, { error: 'invalid_input' }, origin);
    const rows = (await store.listRows()).filter((r) => ['sent', 'signed'].includes(r.status) && (!leadId || r.leadId === leadId));
    const out = { items: rows.map(publicRow) };
    if (leadId) out.leadStatus = leadStatus(rows);
    return json(200, out, origin);
  }

  async function downloadUrl(query, origin) {
    if (typeof query.ndaId !== 'string' || !UUID_RE.test(query.ndaId)) return json(400, { error: 'invalid_input' }, origin);
    const row = await store.getRow(query.ndaId);
    if (!row || !['sent', 'signed'].includes(row.status)) return json(404, { error: 'not_found' }, origin);
    if (!row.fileKey) return json(404, { error: 'no_file' }, origin);
    const url = await presign({ method: 'GET', key: row.fileKey, expiresIn: EXPIRES, disposition: `attachment; filename="ACE_NDA_${row.leadId}.pdf"` });
    return json(200, { url, expiresIn: EXPIRES }, origin);
  }

  async function templateUploadUrl(body, origin) {
    if (!validSize(body.size)) return json(400, { error: 'invalid_input' }, origin);
    const uploadId = randomUUID();
    const url = await presign({ method: 'PUT', key: `nda/template-upload/${uploadId}.pdf`, contentType: 'application/pdf', contentLength: body.size, expiresIn: EXPIRES });
    return json(200, { uploadId, uploadUrl: url, headers: { 'Content-Type': 'application/pdf' }, expiresIn: EXPIRES }, origin);
  }

  async function templateConfirm(body, origin) {
    if (typeof body.uploadId !== 'string' || !UUID_RE.test(body.uploadId)) return json(400, { error: 'invalid_input' }, origin);
    const key = `nda/template-upload/${body.uploadId}.pdf`;
    const bad = await checkPdf(key);
    if (bad === 'file_missing') return json(400, { error: bad }, origin);
    if (bad) { try { await s3.remove(key); } catch (e) { console.error('delete failed:', e.message); } return json(400, { error: bad }, origin); }
    await s3.copy(key, templateKey);
    try { await s3.remove(key); } catch (e) { console.error('delete failed:', e.message); }
    return json(200, { success: true }, origin);
  }

  const who = (c) => String(c?.email || c?.['cognito:username'] || c?.username || c?.sub || 'unknown');

  return async function handler(event) {
    const method = (event.requestContext?.http?.method || event.httpMethod || 'GET').toUpperCase();
    const path = event.rawPath || event.path || '';
    const origin = event.headers?.origin || event.headers?.Origin || '';
    if (method === 'OPTIONS') return json(204, {}, origin);
    try {
      if (!path.includes('/nda/admin/')) return json(404, { error: 'not_found' }, origin);
      const claims = adminClaims(event);
      if (claims === null) return json(401, { error: 'unauthorized' }, origin);
      if (claims === false) return json(403, { error: 'forbidden' }, origin);
      let body = {};
      if (event.body) { try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body); } catch { return json(400, { error: 'bad_json' }, origin); } }
      if (body === null || typeof body !== 'object') body = {};
      const query = event.queryStringParameters || {};
      const sub = path.split('/nda/admin/')[1];
      if (sub === 'send' && method === 'POST') return await send(body, origin);
      if (sub === 'upload-url' && method === 'POST') return await uploadUrl(body, claims, origin);
      if (sub === 'confirm' && method === 'POST') return await confirm(body, claims, origin);
      if (sub === 'list' && method === 'GET') return await list(query, origin);
      if (sub === 'download-url' && method === 'GET') return await downloadUrl(query, origin);
      if (sub === 'template-upload-url' && method === 'POST') return await templateUploadUrl(body, origin);
      if (sub === 'template-confirm' && method === 'POST') return await templateConfirm(body, origin);
      return json(404, { error: 'not_found' }, origin);
    } catch (e) {
      console.error('nda handler error:', e.message);
      return json(500, { error: 'server_error' }, origin);
    }
  };
}

// ---- Real wiring (Lambda runtime). Built lazily on first call so tests never touch the SDK. ----
let real;
async function wire() {
  const [s3m, presigner, sesm] = await Promise.all([import('@aws-sdk/client-s3'), import('@aws-sdk/s3-request-presigner'), import('@aws-sdk/client-ses')]);
  const { client, C } = await loadSdk();
  const Bucket = process.env.NDA_BUCKET, region = process.env.AWS_REGION || 'us-east-1';
  const s3c = new s3m.S3Client({ region }), sesc = new sesm.SESClient({ region });
  const bytes = async (r) => Buffer.from(await r.Body.transformToByteArray());
  return createHandler({
    store: createStore({ client, C, table: process.env.NDA_TABLE || 'ACE-NDA' }),
    templateKey: process.env.TEMPLATE_KEY || TEMPLATE_KEY_DEFAULT,
    quotes: { async get(id) { return (await client.send(new C.GetCommand({ TableName: process.env.QUOTE_TABLE, Key: { id } }))).Item || null; } },
    ses: { async send({ from, to, raw }) { await sesc.send(new sesm.SendRawEmailCommand({ Source: from, Destinations: [to], RawMessage: { Data: Buffer.from(raw) } })); } },
    s3: {
      async getObject(Key) { return bytes(await s3c.send(new s3m.GetObjectCommand({ Bucket, Key }))); },
      async head(Key) { const r = await s3c.send(new s3m.HeadObjectCommand({ Bucket, Key })); return { size: r.ContentLength }; },
      async firstBytes(Key, n) { return bytes(await s3c.send(new s3m.GetObjectCommand({ Bucket, Key, Range: `bytes=0-${n - 1}` }))); },
      async remove(Key) { await s3c.send(new s3m.DeleteObjectCommand({ Bucket, Key })); },
      async copy(from, Key) { await s3c.send(new s3m.CopyObjectCommand({ Bucket, Key, CopySource: `${Bucket}/${from}`, ContentType: 'application/pdf', MetadataDirective: 'REPLACE' })); },
    },
    presign: ({ method, key, contentType, contentLength, disposition, expiresIn }) => method === 'PUT'
      ? presigner.getSignedUrl(s3c, new s3m.PutObjectCommand({ Bucket, Key: key, ContentType: contentType, ContentLength: contentLength }), { expiresIn, signableHeaders: new Set(['content-type', 'content-length']) })
      : presigner.getSignedUrl(s3c, new s3m.GetObjectCommand({ Bucket, Key: key, ResponseContentDisposition: disposition }), { expiresIn }),
  });
}
export const handler = async (event) => { real ||= await wire(); return real(event); };
