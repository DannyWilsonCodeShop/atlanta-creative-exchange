export const DEMO_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
export const MAX_EXPIRES = 900;

const SLUG_RE = /^[a-z0-9-]+$/;

const ok = () => ({ ok: true });
const fail = (rule) => ({ ok: false, rule });
const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateIndex(index) {
  if (!Array.isArray(index)) return fail('index-array');
  const ids = new Set();
  const subs = new Set();
  for (const entry of index) {
    if (!isObj(entry)) return fail('entry-object');
    if (typeof entry.demoId !== 'string' || !DEMO_ID_RE.test(entry.demoId)) return fail('demoId-format');
    if (!isStr(entry.title)) return fail('title');
    if (!Array.isArray(entry.viewers) || !entry.viewers.every(isStr)) return fail('viewers');
    if (ids.has(entry.demoId)) return fail('demoId-unique');
    ids.add(entry.demoId);
    for (const sub of new Set(entry.viewers)) {
      if (subs.has(sub)) return fail('viewer-unique');
      subs.add(sub);
    }
  }
  return ok();
}

function keyOk(key, prefix) {
  return typeof key === 'string' && key.startsWith(prefix) && key.length > prefix.length && !key.includes('..');
}

export function validateManifest(obj, demoId) {
  if (typeof demoId !== 'string' || !DEMO_ID_RE.test(demoId)) return fail('demoId-format');
  if (!isObj(obj)) return fail('manifest-object');
  if (obj.demoId !== demoId) return fail('demoId-match');
  const prefix = `demos/${demoId}/`;

  for (const f of ['title', 'preparedFor', 'date', 'summary', 'estimateNote', 'scopeNote', 'ongoing']) {
    if (!isStr(obj[f])) return fail(f);
  }
  if (!isObj(obj.ask)) return fail('ask');
  if (!isStr(obj.ask.text)) return fail('ask.text');
  if (!isStr(obj.ask.outcome)) return fail('ask.outcome');
  if (!Array.isArray(obj.ask.steps) || !obj.ask.steps.every((s) => typeof s === 'string')) return fail('ask.steps');
  if (!isObj(obj.contact) || !isStr(obj.contact.email)) return fail('contact.email');

  if (!Array.isArray(obj.phases) || obj.phases.length < 1) return fail('phases');
  for (const p of obj.phases) {
    if (!isObj(p) || !isStr(p.name) || !isStr(p.includes) || !isStr(p.price)) return fail('phases');
  }

  if (!Array.isArray(obj.paymentOptions)) return fail('paymentOptions');
  for (const po of obj.paymentOptions) {
    if (!isObj(po) || !isStr(po.phase) || !Array.isArray(po.options) || !po.options.every(isStr)) {
      return fail('paymentOptions');
    }
    if (po.note !== undefined && typeof po.note !== 'string') return fail('paymentOptions');
  }

  if (!isObj(obj.before) || !isStr(obj.before.alt)) return fail('before.alt');
  if (!isStr(obj.before.key)) return fail('before.key');
  if (!keyOk(obj.before.key, prefix)) return fail('key-prefix');

  if (!Array.isArray(obj.themes) || obj.themes.length !== 5) return fail('themes-count');
  const ids = new Set();
  for (const t of obj.themes) {
    if (!isObj(t)) return fail('themes');
    if (typeof t.id !== 'string' || !SLUG_RE.test(t.id)) return fail('theme-id');
    if (ids.has(t.id)) return fail('theme-id-unique');
    ids.add(t.id);
    if (!isStr(t.name)) return fail('theme-name');
    if (!isStr(t.alt)) return fail('theme-alt');
    if (!isStr(t.key)) return fail('theme-key');
    if (!keyOk(t.key, prefix)) return fail('key-prefix');
  }
  if (typeof obj.previewThemeId !== 'string' || !ids.has(obj.previewThemeId)) return fail('previewThemeId');
  return ok();
}

export async function withSignedUrls(manifest, presign, expiresIn) {
  const n = Number(expiresIn);
  const exp = Math.min(MAX_EXPIRES, Math.max(1, Number.isFinite(n) ? Math.floor(n) : MAX_EXPIRES));
  const prefix = `demos/${manifest.demoId}/`;
  const copy = structuredClone(manifest);
  const images = [copy.before, ...copy.themes];
  for (const img of images) {
    if (!keyOk(img.key, prefix)) throw new Error('key outside demo prefix');
  }
  for (const img of images) {
    img.url = await presign({ key: img.key, expiresIn: exp });
  }
  return copy;
}
