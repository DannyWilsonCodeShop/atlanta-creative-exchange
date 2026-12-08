// ACE-DemoHandler: generic client-demo service. No client content lives in this code.
// Routes (HTTP API, JWT authorizer except OPTIONS):
//   GET /demo/client/mine            demo whose viewers include the caller's sub
//   GET /demo/admin/list             owner/manager: list demos
//   GET /demo/admin/get?demoId=      owner/manager: one demo
//   OPTIONS /demo/...                CORS preflight
import { isTeamMember } from './auth.mjs';
import { DEMO_ID_RE, MAX_EXPIRES, validateIndex, validateManifest, withSignedUrls } from './manifest.mjs';

const BUCKET = process.env.DEMO_BUCKET || 'ace-client-demos-463470937777';
const ORIGINS = (process.env.ALLOWED_ORIGINS ||
  'https://admin.atlantacreativeexchange.com,https://portal.atlantacreativeexchange.com')
  .split(',').map((s) => s.trim()).filter(Boolean);
const EXPIRES = MAX_EXPIRES;

class RuleError extends Error {
  constructor(rule) { super(rule); this.rule = rule; }
}

function respond(statusCode, body, origin) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization,content-type',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
  };
  if (origin && ORIGINS.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return { statusCode, headers, body: statusCode === 204 ? '' : JSON.stringify(body) };
}

export function makeHandler(deps) {
  const { getJson, presign } = deps;

  async function loadIndex() {
    const index = await getJson('demos/index.json');
    const v = validateIndex(index ?? []);
    if (!v.ok) throw new RuleError(v.rule);
    return index ?? [];
  }

  async function loadDemo(demoId) {
    const manifest = await getJson(`demos/${demoId}/manifest.json`);
    if (!manifest) return null;
    const v = validateManifest(manifest, demoId);
    if (!v.ok) throw new RuleError(v.rule);
    return withSignedUrls(manifest, presign, EXPIRES);
  }

  return async function handler(event) {
    const method = String(event.requestContext?.http?.method || event.httpMethod || 'GET').toUpperCase();
    const path = event.rawPath || event.path || '';
    const origin = event.headers?.origin || event.headers?.Origin || '';
    const m = /\/demo\/(client\/mine|admin\/list|admin\/get)\/?$/.exec(path);
    if (method === 'OPTIONS') {
      return /\/demo(\/|$)/.test(path) ? respond(204, null, origin) : respond(404, { error: 'not_found' }, origin);
    }
    if (method !== 'GET' || !m) return respond(404, { error: 'not_found' }, origin);
    const route = m[1];

    try {
      const claims = event.requestContext?.authorizer?.jwt?.claims;
      if (!claims || typeof claims !== 'object') return respond(401, { error: 'unauthorized' }, origin);

      if (route === 'client/mine') {
        const sub = claims.sub;
        const index = await loadIndex();
        const entry = typeof sub === 'string' && sub
          ? index.find((e) => e.viewers.includes(sub))
          : undefined;
        if (!entry) return respond(404, { error: 'no_demo' }, origin);
        const demo = await loadDemo(entry.demoId);
        if (!demo) return respond(404, { error: 'no_demo' }, origin);
        return respond(200, { demo, expiresIn: EXPIRES }, origin);
      }

      if (!isTeamMember(claims)) return respond(403, { error: 'forbidden' }, origin);

      if (route === 'admin/list') {
        const index = await loadIndex();
        const demos = index.map((e) => ({ demoId: e.demoId, title: e.title, viewerCount: e.viewers.length, leadId: e.leadId ?? null }));
        return respond(200, { demos }, origin);
      }

      // admin/get
      const demoId = event.queryStringParameters?.demoId;
      if (typeof demoId !== 'string' || !DEMO_ID_RE.test(demoId)) return respond(400, { error: 'invalid_demoId' }, origin);
      const index = await loadIndex();
      if (!index.some((e) => e.demoId === demoId)) return respond(404, { error: 'not_found' }, origin);
      const demo = await loadDemo(demoId);
      if (!demo) return respond(404, { error: 'not_found' }, origin);
      return respond(200, { demo, expiresIn: EXPIRES }, origin);
    } catch (e) {
      if (e instanceof RuleError) {
        console.error(JSON.stringify({ rule: e.rule }));
        return respond(500, { error: 'invalid_content' }, origin);
      }
      console.error(JSON.stringify({ error: e?.name || 'Error' }));
      return respond(500, { error: 'server_error' }, origin);
    }
  };
}

// ---- Real wiring (Lambda runtime), built lazily so tests never load the SDK. ----
let real;
async function wire() {
  const [s3m, presigner] = await Promise.all([
    import('@aws-sdk/client-s3'),
    import('@aws-sdk/s3-request-presigner'),
  ]);
  const s3 = new s3m.S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
  return makeHandler({
    async getJson(Key) {
      try {
        const r = await s3.send(new s3m.GetObjectCommand({ Bucket: BUCKET, Key }));
        return JSON.parse(await r.Body.transformToString());
      } catch (e) {
        if (e?.name === 'NoSuchKey') return null;
        throw e;
      }
    },
    presign: ({ key, expiresIn }) =>
      presigner.getSignedUrl(s3, new s3m.GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn }),
  });
}
export const handler = async (event) => { real ||= await wire(); return real(event); };
