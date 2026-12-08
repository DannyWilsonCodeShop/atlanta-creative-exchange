export const DEMO_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
export const LEAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_EXPIRES = 900;

const SLUG_RE = /^[a-z0-9-]+$/;

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const HANDLES = ['elf', 'pumpkin', 'default'];
const SCENE_ASPECTS = ['4:5', '4:3'];
const BRAND_FONTS = ['script', 'default'];
const BRAND_COLOR_KEYS = ['background', 'surface', 'text', 'muted', 'primary', 'primaryText', 'accent', 'gold'];

const ok = () => ({ ok: true });
const fail = (rule) => ({ ok: false, rule });
const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validateIndex(index) {
  if (!Array.isArray(index)) return fail('index-array');
  const ids = new Set();
  const subs = new Set();
  const leads = new Set();
  for (const entry of index) {
    if (!isObj(entry)) return fail('entry-object');
    if (typeof entry.demoId !== 'string' || !DEMO_ID_RE.test(entry.demoId)) return fail('demoId-format');
    if (!isStr(entry.title)) return fail('title');
    if (!Array.isArray(entry.viewers) || !entry.viewers.every(isStr)) return fail('viewers');
    if (ids.has(entry.demoId)) return fail('demoId-unique');
    ids.add(entry.demoId);
    if (entry.leadId !== undefined) {
      if (typeof entry.leadId !== 'string' || !LEAD_ID_RE.test(entry.leadId)) return fail('leadId-format');
      if (leads.has(entry.leadId)) return fail('leadId-unique');
      leads.add(entry.leadId);
    }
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

// Returns a rule name on failure, or null when the cover is valid.
function validateCover(c) {
  if (!isObj(c)) return 'cover';
  if (!isStr(c.mark) || !isStr(c.headline) || !isStr(c.lede) || !isStr(c.note)) return 'cover';
  if (!isObj(c.tile) || !isStr(c.tile.label) || !isStr(c.tile.title) || !isStr(c.tile.description)) return 'cover-tile';
  const inv = c.investment;
  if (!isObj(inv)) return 'cover';
  for (const f of ['eyebrow', 'heading', 'intro', 'lead']) if (!isStr(inv[f])) return 'cover';
  const v = c.value;
  if (!isObj(v)) return 'cover-value';
  for (const f of ['eyebrow', 'heading', 'text', 'source']) if (!isStr(v[f])) return 'cover-value';
  if (!Array.isArray(v.stats) || v.stats.length > 4) return 'cover-value-stats';
  for (const s of v.stats) if (!isObj(s) || !isStr(s.value) || !isStr(s.label)) return 'cover-value-stats';
  if (!Array.isArray(v.steps) || v.steps.length > 4) return 'cover-value-steps';
  for (const s of v.steps) if (!isObj(s) || !isStr(s.title) || !isStr(s.text)) return 'cover-value-steps';
  const fd = inv.freeDemo;
  if (!isObj(fd) || !isStr(fd.label) || !isStr(fd.price) || !isStr(fd.text)) return 'cover-freeDemo';
  if (!isObj(inv.cta) || !isStr(inv.cta.label) || !isStr(inv.cta.subject)) return 'cover-cta';
  if (!Array.isArray(inv.groups) || inv.groups.length < 1 || inv.groups.length > 3) return 'cover-groups';
  let recommended = 0;
  for (const g of inv.groups) {
    if (!isObj(g) || !isStr(g.name) || !isStr(g.intro)) return 'cover-groups';
    if (g.note !== undefined && !isStr(g.note)) return 'cover-groups';
    if (!Array.isArray(g.tiers) || g.tiers.length < 1 || g.tiers.length > 4) return 'cover-tiers';
    for (const t of g.tiers) {
      if (!isObj(t)) return 'cover-tiers';
      for (const f of ['name', 'tagline', 'price', 'priceNote', 'bestFor']) if (!isStr(t[f])) return 'cover-tiers';
      if (!Array.isArray(t.includes) || t.includes.length < 1 || !t.includes.every(isStr)) return 'cover-tiers';
      if (t.recommended !== undefined && typeof t.recommended !== 'boolean') return 'cover-tiers';
      if (t.recommended === true) recommended++;
    }
  }
  if (recommended > 1) return 'cover-recommended';
  if (!isObj(inv.ongoing) || !isStr(inv.ongoing.text)) return 'cover-ongoing';
  const op = inv.ongoing.points;
  if (op !== undefined && (!Array.isArray(op) || op.length > 8 || !op.every(isStr))) return 'cover-ongoing-points';
  const ow = inv.ownership;
  if (ow !== undefined) {
    if (!isObj(ow) || !isStr(ow.heading) || !isStr(ow.intro)) return 'cover-ownership';
    if (!Array.isArray(ow.items) || ow.items.length < 1 || ow.items.length > 6) return 'cover-ownership';
    for (const i of ow.items) if (!isObj(i) || !isStr(i.title) || !isStr(i.text)) return 'cover-ownership';
  }
  const co = inv.costs;
  if (co !== undefined) {
    if (!isObj(co) || !isStr(co.heading) || !isStr(co.intro) || !isStr(co.note)) return 'cover-costs';
    if (!Array.isArray(co.rows) || co.rows.length < 1 || co.rows.length > 12) return 'cover-costs';
    for (const r of co.rows) {
      if (!isObj(r) || !isStr(r.item) || !isStr(r.estimate)) return 'cover-costs';
      if (r.note !== undefined && !isStr(r.note)) return 'cover-costs';
    }
  }
  if (!isObj(inv.why) || !isStr(inv.why.heading) || !isStr(inv.why.text)) return 'cover-why';
  const pts = inv.why.points;
  if (!Array.isArray(pts) || pts.length < 1 || pts.length > 6) return 'cover-why-points';
  for (const p of pts) if (!isObj(p) || !isStr(p.title) || !isStr(p.text)) return 'cover-why-points';
  if (!isObj(inv.nextStep) || !isStr(inv.nextStep.text)) return 'cover-nextStep';
  if (!Array.isArray(inv.terms) || !inv.terms.every(isStr)) return 'cover-terms';
  const tl = inv.timeline;
  if (tl !== undefined) {
    if (!isObj(tl)) return 'cover-timeline';
    for (const f of ['heading', 'intro', 'startNote', 'note']) if (!isStr(tl[f])) return 'cover-timeline';
    if (!Array.isArray(tl.path) || tl.path.length < 1 || tl.path.length > 10) return 'cover-timeline-path';
    for (const s of tl.path) {
      if (!isObj(s) || !isStr(s.when) || !isStr(s.what) || !isStr(s.due)) return 'cover-timeline-path';
    }
    if (!Array.isArray(tl.durations) || tl.durations.length > 8) return 'cover-timeline-durations';
    for (const d of tl.durations) {
      if (!isObj(d) || !isStr(d.name) || !isStr(d.duration) || !isStr(d.payments)) return 'cover-timeline-durations';
    }
  }
  return null;
}

export function validateManifest(obj, demoId) {
  if (typeof demoId !== 'string' || !DEMO_ID_RE.test(demoId)) return fail('demoId-format');
  if (!isObj(obj)) return fail('manifest-object');
  if (obj.demoId !== demoId) return fail('demoId-match');
  const prefix = `demos/${demoId}/`;
  const swatchPrefix = `${prefix}swatches/`;

  for (const f of ['title', 'preparedFor', 'date', 'summary']) {
    if (!isStr(obj[f])) return fail(f);
  }
  if (!isObj(obj.contact) || !isStr(obj.contact.email)) return fail('contact.email');

  const coverRule = validateCover(obj.cover);
  if (coverRule) return fail(coverRule);

  // Legacy fields: optional, shape-checked only when present.
  for (const f of ['estimateNote', 'scopeNote', 'ongoing']) {
    if (obj[f] !== undefined && !isStr(obj[f])) return fail(f);
  }
  if (obj.ask !== undefined) {
    if (!isObj(obj.ask)) return fail('ask');
    if (!isStr(obj.ask.text)) return fail('ask.text');
    if (!isStr(obj.ask.outcome)) return fail('ask.outcome');
    if (!Array.isArray(obj.ask.steps) || !obj.ask.steps.every((s) => typeof s === 'string')) return fail('ask.steps');
  }
  if (obj.phases !== undefined) {
    if (!Array.isArray(obj.phases) || obj.phases.length < 1) return fail('phases');
    for (const p of obj.phases) {
      if (!isObj(p) || !isStr(p.name) || !isStr(p.includes) || !isStr(p.price)) return fail('phases');
    }
  }
  if (obj.paymentOptions !== undefined) {
    if (!Array.isArray(obj.paymentOptions)) return fail('paymentOptions');
    for (const po of obj.paymentOptions) {
      if (!isObj(po) || !isStr(po.phase) || !Array.isArray(po.options) || !po.options.every(isStr)) {
        return fail('paymentOptions');
      }
      if (po.note !== undefined && typeof po.note !== 'string') return fail('paymentOptions');
    }
  }

  if (obj.brand !== undefined) {
    const b = obj.brand;
    if (!isObj(b) || !isStr(b.wordmark) || !isStr(b.tagline) || !isStr(b.howItWorks)) return fail('brand');
    if (b.subTagline !== undefined && typeof b.subTagline !== 'string') return fail('brand');
    if (typeof b.stripes !== 'boolean') return fail('brand');
    if (!isObj(b.colors)) return fail('brand-colors');
    for (const k of BRAND_COLOR_KEYS) {
      if (typeof b.colors[k] !== 'string' || !HEX_RE.test(b.colors[k])) return fail('brand-colors');
    }
    for (const v of Object.values(b.colors)) if (typeof v !== 'string' || !HEX_RE.test(v)) return fail('brand-colors');
    if (!BRAND_FONTS.includes(b.font)) return fail('brand-font');
    if (b.sliderHandle !== undefined && !HANDLES.includes(b.sliderHandle)) return fail('brand-sliderHandle');
    if (b.handleImages !== undefined) {
      if (!isObj(b.handleImages)) return fail('brand-handleImages');
      const hp = `${prefix}handles/`;
      for (const [name, img] of Object.entries(b.handleImages)) {
        if (name !== 'elf' && name !== 'pumpkin') return fail('brand-handleImages');
        if (!isObj(img) || !isStr(img.alt)) return fail('brand-handleImages');
        if (!isStr(img.key) || !keyOk(img.key, hp) || !img.key.endsWith('.png')) return fail('brand-handleImages');
      }
    }
  }

  const hasScenes = obj.scenes !== undefined;
  if (hasScenes) {
    const r = validateScenes(obj.scenes, prefix);
    if (r) return fail(r);
  }

  if (!hasScenes || obj.before !== undefined) {
    if (!isObj(obj.before) || !isStr(obj.before.alt)) return fail('before.alt');
    if (!isStr(obj.before.key)) return fail('before.key');
    if (!keyOk(obj.before.key, prefix)) return fail('key-prefix');
  }

  if (!hasScenes || obj.themes !== undefined) {
    if (!Array.isArray(obj.themes) || (!hasScenes && obj.themes.length !== 5)) return fail('themes-count');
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
      if (t.swatch !== undefined) {
        if (!isObj(t.swatch)) return fail('swatch-key');
        if (!isStr(t.swatch.key) || !keyOk(t.swatch.key, swatchPrefix)) return fail('swatch-key');
        if (!isStr(t.swatch.alt)) return fail('swatch-alt');
      }
    }
    if (!hasScenes || obj.previewThemeId !== undefined) {
      if (typeof obj.previewThemeId !== 'string' || !ids.has(obj.previewThemeId)) return fail('previewThemeId');
    }
  } else if (obj.previewThemeId !== undefined && !isStr(obj.previewThemeId)) {
    return fail('previewThemeId');
  }
  return ok();
}

// Returns a rule name on failure, or null when scenes are valid.
function validateScenes(scenes, prefix) {
  if (!Array.isArray(scenes) || scenes.length < 1 || scenes.length > 4) return 'scenes';
  const sceneIds = new Set();
  for (const s of scenes) {
    if (!isObj(s)) return 'scenes';
    if (typeof s.id !== 'string' || !SLUG_RE.test(s.id) || sceneIds.has(s.id)) return 'scene-id';
    sceneIds.add(s.id);
    if (!isStr(s.name)) return 'scenes';
    if (!SCENE_ASPECTS.includes(s.aspect)) return 'scene-aspect';
    if (!isObj(s.before) || !isStr(s.before.alt)) return 'scenes';
    if (!keyOk(s.before.key, prefix)) return 'scene-key';
    if (!Array.isArray(s.themes) || s.themes.length < 1 || s.themes.length > 10) return 'scene-themes';
    const ids = new Set();
    for (const t of s.themes) {
      if (!isObj(t)) return 'scene-themes';
      if (typeof t.id !== 'string' || !SLUG_RE.test(t.id) || ids.has(t.id)) return 'scene-themes';
      ids.add(t.id);
      if (!isStr(t.name) || !isStr(t.alt)) return 'scene-themes';
      if (!keyOk(t.key, prefix)) return 'scene-key';
      if (t.sliderHandle !== undefined && !HANDLES.includes(t.sliderHandle)) return 'scene-sliderHandle';
      if (t.swatch !== undefined) {
        if (!isObj(t.swatch) || !isStr(t.swatch.alt)) return 'scene-themes';
        if (!keyOk(t.swatch.key, prefix)) return 'scene-key';
      }
    }
    if (s.previewThemeId !== undefined && (typeof s.previewThemeId !== 'string' || !ids.has(s.previewThemeId))) {
      return 'scene-themes';
    }
  }
  return null;
}

export async function withSignedUrls(manifest, presign, expiresIn) {
  const n = Number(expiresIn);
  const exp = Math.min(MAX_EXPIRES, Math.max(1, Number.isFinite(n) ? Math.floor(n) : MAX_EXPIRES));
  const prefix = `demos/${manifest.demoId}/`;
  const copy = structuredClone(manifest);
  const images = [];
  if (copy.before) images.push(copy.before);
  for (const t of copy.themes || []) {
    images.push(t);
    if (t.swatch) images.push(t.swatch);
  }
  for (const s of copy.scenes || []) {
    images.push(s.before);
    for (const t of s.themes) {
      images.push(t);
      if (t.swatch) images.push(t.swatch);
    }
  }
  const hi = copy.brand && copy.brand.handleImages;
  if (hi) for (const img of Object.values(hi)) images.push(img);
  for (const img of images) {
    if (!keyOk(img.key, prefix)) throw new Error('key outside demo prefix');
  }
  for (const img of images) {
    img.url = await presign({ key: img.key, expiresIn: exp });
  }
  return copy;
}
