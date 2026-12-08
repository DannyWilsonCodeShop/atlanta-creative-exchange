// ACE-AuthHandler: forgot-password for the website sign-in modal (public routes, protected by rate limits).
//   POST    /auth/forgot   {email}             always 200 {ok:true} (429 when rate limited, 400 on a bad body)
//   POST    /auth/reset    {token, password}   200 {ok:true} | 400 {error: invalid|expired|used|weak_password} | 429
//   OPTIONS /auth/{proxy+} CORS preflight for the website origin only
// Logs: route, outcome code and duration only. Never tokens, passwords or email addresses.
import { allowForgot, counterImpl } from './ratelimit.mjs';
import { createTokenStore, createDynamoDb } from './tokens.mjs';
import { buildResetEmail } from './mail.mjs';

const EMAIL_RE = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]{2,}$/;
export const strongPassword = (p) =>
  typeof p === 'string' && p.length >= 8 && p.length <= 256 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[^A-Za-z0-9]/.test(p);

export function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const e = raw.trim().toLowerCase();
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null;
}

export function createHandler(deps) {
  const { db, cognito, ses, now = () => Date.now(), log = (o) => console.log(JSON.stringify(o)) } = deps;
  const env = { fromEmail: 'info@atlantacreativeexchange.com', siteUrl: 'https://atlantacreativeexchange.com',
    logoUrl: 'https://atlantacreativeexchange.com/Resources/optimized/logo-email.png', allowedOrigin: 'https://atlantacreativeexchange.com',
    ...Object.fromEntries(Object.entries(deps.env || {}).filter(([, v]) => v)) };
  const tokens = createTokenStore(db, now);
  const json = (statusCode, body) => ({ statusCode, body: JSON.stringify(body), headers: {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': env.allowedOrigin, 'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' } });

  async function forgot(body, ip) {
    const email = normalizeEmail(body.email);
    if (!email) return ['bad_email', json(400, { error: 'invalid_input' })];
    if (!(await allowForgot(db, { email, ip, now: now() }))) return ['rate_limited', json(429, { error: 'rate_limited' })];
    let outcome = 'no_account';
    try {
      const user = await cognito.getUser(email);
      if (user && user.enabled) {
        const token = await tokens.issue({ email, username: user.username });
        try {
          const mail = buildResetEmail({ token, siteUrl: env.siteUrl, logoUrl: env.logoUrl, fromEmail: env.fromEmail });
          await ses.send({ from: `Atlanta Creative Exchange <${env.fromEmail}>`, to: email, ...mail });
          outcome = 'sent';
        } catch { outcome = 'ses_failed'; }
      } else if (user) outcome = 'disabled';
    } catch { outcome = 'backend_error'; }
    return [outcome, json(200, { ok: true })];
  }

  async function reset(body) {
    const { token, password } = body;
    const found = await tokens.lookup(token);
    if (found.state !== 'ok') return [found.state, json(400, { error: found.state })];
    const item = found.item;
    if (!(await tokens.countAttempt(item))) return ['too_many_attempts', json(429, { error: 'too_many_attempts' })];
    if (!strongPassword(password)) return ['weak_password', json(400, { error: 'weak_password' })];
    try { await cognito.setPassword(item.username, password); }
    catch (e) {
      if (e?.name === 'InvalidPasswordException') return ['weak_password', json(400, { error: 'weak_password' })];
      if (e?.name === 'UserNotFoundException') return ['invalid', json(400, { error: 'invalid' })];
      throw e;
    }
    if (!(await tokens.markUsed(item))) return ['used', json(400, { error: 'used' })];
    return ['ok', json(200, { ok: true })];
  }

  return async function handler(event) {
    const t0 = now();
    const method = (event.requestContext?.http?.method || event.httpMethod || 'GET').toUpperCase();
    const path = event.rawPath || event.path || '';
    if (method === 'OPTIONS') return json(204, {});
    let route = 'unknown', outcome = 'error', res;
    try {
      route = path.endsWith('/auth/forgot') ? 'forgot' : path.endsWith('/auth/reset') ? 'reset' : 'unknown';
      if (method !== 'POST' || route === 'unknown') { outcome = 'not_found'; res = json(404, { error: 'not_found' }); }
      else {
        let body;
        try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString() : event.body || ''); } catch { body = null; }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) { outcome = 'bad_json'; res = json(400, { error: 'bad_json' }); }
        else {
          const ip = event.requestContext?.http?.sourceIp || 'unknown';
          [outcome, res] = route === 'forgot' ? await forgot(body, ip) : await reset(body);
        }
      }
    } catch { outcome = 'server_error'; res = json(500, { error: 'server_error' }); }
    log({ route, outcome, ms: now() - t0 });
    return res;
  };
}

// ---- Real wiring (Lambda runtime). Built lazily so tests never touch the SDK. ----
let real;
async function wire() {
  const [{ DynamoDBClient }, lib, cip, sesm] = await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/lib-dynamodb'),
    import('@aws-sdk/client-cognito-identity-provider'), import('@aws-sdk/client-ses')]);
  const { DynamoDBDocumentClient, ...C } = lib;
  const region = process.env.AWS_REGION || 'us-east-1';
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const table = process.env.TABLE || 'ACE-Booking', UserPoolId = process.env.USER_POOL_ID || 'us-east-1_tWSqSwGLe';
  const cc = new cip.CognitoIdentityProviderClient({ region }), sc = new sesm.SESClient({ region });
  return createHandler({
    db: createDynamoDb({ client, C, table, counter: counterImpl({ client, C, table }) }),
    cognito: {
      async getUser(email) {
        try { const r = await cc.send(new cip.AdminGetUserCommand({ UserPoolId, Username: email })); return { username: r.Username, enabled: r.Enabled !== false }; }
        catch (e) { if (e?.name === 'UserNotFoundException') return null; throw e; }
      },
      async setPassword(Username, Password) { await cc.send(new cip.AdminSetUserPasswordCommand({ UserPoolId, Username, Password, Permanent: true })); },
    },
    ses: { async send({ from, to, subject, html, text }) {
      await sc.send(new sesm.SendEmailCommand({ Source: from, Destination: { ToAddresses: [to] }, Message: { Subject: { Data: subject, Charset: 'UTF-8' },
        Body: { Html: { Data: html, Charset: 'UTF-8' }, Text: { Data: text, Charset: 'UTF-8' } } } }));
    } },
    env: { fromEmail: process.env.FROM_EMAIL, siteUrl: process.env.SITE_URL, logoUrl: process.env.LOGO_URL, allowedOrigin: process.env.ALLOWED_ORIGIN },
  });
}
export const handler = async (event) => { real ||= await wire(); return real(event); };
