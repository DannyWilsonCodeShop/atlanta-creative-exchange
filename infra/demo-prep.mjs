// Usage: node demo-prep.mjs <folder> <outdir>
// Center-crops (cover) each image to 1000x1250 JPEG q82 using sips.
// Optional offsets.json: { "<name>": {dx,dy} } where name is "before" or a theme id.
// Optional brand.handleImages: <folder>/handles/*.png -> PNG with alpha, max height 200.
// Prints only counts and sizes.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';

const W = 1000, H = 1250;
const [folder, out] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
const offsets = existsSync(join(folder, 'offsets.json'))
  ? JSON.parse(readFileSync(join(folder, 'offsets.json'), 'utf8'))
  : {};
mkdirSync(join(out, 'themes'), { recursive: true });

const find = (base) => {
  for (const ext of ['png', 'jpg', 'jpeg']) if (existsSync(`${base}.${ext}`)) return `${base}.${ext}`;
  console.error('missing source image');
  process.exit(1);
};
const sips = (...a) => execFileSync('/usr/bin/sips', a, { encoding: 'utf8' });
const dims = (f) => {
  const o = sips('-g', 'pixelWidth', '-g', 'pixelHeight', f);
  return [+/pixelWidth: (\d+)/.exec(o)[1], +/pixelHeight: (\d+)/.exec(o)[1]];
};

function prep(src, dest, name) {
  const [w, h] = dims(src);
  const scale = Math.max(W / w, H / h);
  const sw = Math.max(W, Math.ceil(w * scale));
  const sh = Math.max(H, Math.ceil(h * scale));
  const off = offsets[name] || {};
  const clamp = (v, max) => Math.min(Math.max(v, 0), max);
  const x = clamp(Math.round((sw - W) / 2 + (off.dx || 0)), sw - W);
  const y = clamp(Math.round((sh - H) / 2 + (off.dy || 0)), sh - H);
  sips('-z', String(sh), String(sw), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', src, '--out', dest);
  sips('-c', String(H), String(W), '--cropOffset', String(y), String(x), dest);
  const [ow, oh] = dims(dest);
  if (ow !== W || oh !== H) {
    console.error('bad output size');
    process.exit(1);
  }
  return Math.round(statSync(dest).size / 1024);
}

// Slider handle images (optional): PNG with alpha, max height 200, aspect kept.
// Source: <folder>/handles/<name>.png; output at the manifest key (relative to demos/<demoId>/).
function prepHandles() {
  const hi = manifest.brand && manifest.brand.handleImages;
  if (!hi) return;
  const MAXH = 200;
  const prefix = `demos/${basename(resolve(folder))}/handles/`;
  const sizes = [];
  for (const img of Object.values(hi)) {
    const k = img && img.key;
    if (typeof k !== 'string' || !k.startsWith(prefix) || k.includes('..') || !k.endsWith('.png')) {
      console.error('bad handle key');
      process.exit(1);
    }
    const rel = k.slice(prefix.length);
    const src = join(folder, 'handles', rel);
    if (!existsSync(src)) {
      console.error('missing handle image');
      process.exit(1);
    }
    const to = join(out, 'handles', rel);
    mkdirSync(dirname(to), { recursive: true });
    const [w, h] = dims(src);
    if (h > MAXH) {
      sips('-z', String(MAXH), String(Math.max(1, Math.round((w * MAXH) / h))), '-s', 'format', 'png', src, '--out', to);
    } else {
      sips('-s', 'format', 'png', src, '--out', to);
    }
    const [ow, oh] = dims(to);
    if (oh > MAXH || ow < 1) {
      console.error('bad handle size');
      process.exit(1);
    }
    sizes.push(Math.round(statSync(to).size / 1024));
  }
  console.log(`prepared ${sizes.length} handle images; sizes KB: ${sizes.join(', ')}`);
}
prepHandles();

const SW = 400;
if (Array.isArray(manifest.scenes)) {
  prepScenes();
  process.exit(0);
}

const sizes = [prep(find(join(folder, 'before')), join(out, 'before.jpg'), 'before')];
for (const t of manifest.themes) {
  sizes.push(prep(find(join(folder, 'themes', t.id)), join(out, 'themes', `${t.id}.jpg`), t.id));
}
console.log(`prepared ${sizes.length} images; sizes KB: ${sizes.join(', ')}`);

// Swatches: only for themes whose manifest entry has `swatch`.
const swatchThemes = manifest.themes.filter((t) => t.swatch);
if (swatchThemes.length) {
  mkdirSync(join(out, 'swatches'), { recursive: true });
  const regions = existsSync(join(folder, 'swatches.json'))
    ? JSON.parse(readFileSync(join(folder, 'swatches.json'), 'utf8'))
    : {};
  const swSizes = [];
  for (const t of swatchThemes) {
    const dest = join(out, 'swatches', `${t.id}.jpg`);
    const supplied = ['png', 'jpg'].map((e) => join(folder, 'swatches', `${t.id}.${e}`)).find(existsSync);
    if (supplied) {
      const [w, h] = dims(supplied);
      const side = Math.min(w, h);
      sips('-s', 'format', 'jpeg', '-s', 'formatOptions', '82', supplied, '--out', dest);
      sips('-c', String(side), String(side), dest); // centered
      sips('-z', String(SW), String(SW), dest);
    } else {
      const src = join(out, 'themes', `${t.id}.jpg`);
      const r = regions[t.id] || {};
      const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== null ? Number(v) : d);
      const size = Math.min(Math.max(Math.round(num(r.size, 420)), 1), W);
      const x = Math.min(Math.max(Math.round(num(r.x, 290)), 0), W - size);
      const y = Math.min(Math.max(Math.round(num(r.y, 470)), 0), H - size);
      sips('-s', 'format', 'jpeg', '-s', 'formatOptions', '82', src, '--out', dest);
      sips('-c', String(size), String(size), '--cropOffset', String(y), String(x), dest);
      sips('-z', String(SW), String(SW), dest);
    }
    const [ow, oh] = dims(dest);
    if (ow !== SW || oh !== SW) {
      console.error('bad swatch size');
      process.exit(1);
    }
    swSizes.push(Math.round(statSync(dest).size / 1024));
  }
  console.log(`prepared ${swSizes.length} swatches; sizes KB: ${swSizes.join(', ')}`);
}

// ---- Multi-scene path (manifest.scenes present) ----
// Each scene has its own canvas (4:5 -> 1000x1250, 4:3 -> 1200x900). Output files are written
// exactly at the manifest keys (relative to demos/<demoId>/).
function prepScenes() {
  const CANVAS = { '4:5': [1000, 1250], '4:3': [1200, 900] };
  const EXTS = ['png', 'jpg', 'jpeg', 'webp'];
  const demoId = basename(resolve(folder));
  const prefix = `demos/${demoId}/`;
  const tryFind = (base) => EXTS.map((e) => `${base}.${e}`).find(existsSync) || null;
  const readJson = (n) => (existsSync(join(folder, n)) ? JSON.parse(readFileSync(join(folder, n), 'utf8')) : {});
  const regions = readJson('swatches.json');
  const num = (v, d) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : d);
  const dest = (key) => {
    if (typeof key !== 'string' || !key.startsWith(prefix) || key.includes('..') || !key.endsWith('.jpg')) {
      console.error('bad manifest key');
      process.exit(1);
    }
    const p = join(out, key.slice(prefix.length));
    mkdirSync(dirname(p), { recursive: true });
    return p;
  };
  const toJpeg = (src, to) => sips('-s', 'format', 'jpeg', '-s', 'formatOptions', '82', src, '--out', to);

  // Crop in SOURCE pixels first (optional), then cover-scale + center-crop to the canvas.
  function render(src, to, W, H, spec = {}) {
    let from = src;
    let [w, h] = dims(src);
    if (spec.crop) {
      const c = spec.crop;
      const cx = Math.min(Math.max(Math.round(num(c.x, 0)), 0), w - 1);
      const cy = Math.min(Math.max(Math.round(num(c.y, 0)), 0), h - 1);
      const cw = Math.min(Math.max(Math.round(num(c.w, w)), 1), w - cx);
      const ch = Math.min(Math.max(Math.round(num(c.h, h)), 1), h - cy);
      from = `${to}.crop.tmp.png`;
      sips('-s', 'format', 'png', src, '--out', from);
      sips('-c', String(ch), String(cw), '--cropOffset', String(cy), String(cx), from);
      [w, h] = dims(from);
    }
    const scale = Math.max(W / w, H / h);
    const sw = Math.max(W, Math.ceil(w * scale));
    const sh = Math.max(H, Math.ceil(h * scale));
    const x = Math.min(Math.max(Math.round((sw - W) / 2), 0), sw - W);
    const y = Math.min(Math.max(Math.round((sh - H) / 2), 0), sh - H);
    sips('-z', String(sh), String(sw), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', from, '--out', to);
    sips('-c', String(H), String(W), '--cropOffset', String(y), String(x), to);
    if (from !== src) unlinkSync(from);
    const [ow, oh] = dims(to);
    if (ow !== W || oh !== H) {
      console.error('bad output size');
      process.exit(1);
    }
    return Math.round(statSync(to).size / 1024);
  }

  const done = new Set();
  const sizes = [];
  const swSizes = [];
  const top = {
    before: manifest.before,
    themes: Array.isArray(manifest.themes) ? manifest.themes : [],
  };

  for (const s of manifest.scenes) {
    const [W, H] = CANVAS[s.aspect] || [0, 0];
    if (!W) {
      console.error('bad scene aspect');
      process.exit(1);
    }
    const so = offsets[s.id] || {};
    const jobs = [{ img: s.before, name: 'before', srcBase: join(folder, 'scenes', s.id, 'before'),
      fallbackBase: top.before && top.before.key === s.before.key ? join(folder, 'before') : null }];
    for (const t of s.themes) {
      const tt = top.themes.find((x) => x.key === t.key);
      jobs.push({ img: t, name: t.id, srcBase: join(folder, 'scenes', s.id, 'themes', t.id),
        fallbackBase: tt ? join(folder, 'themes', tt.id) : null });
    }
    for (const j of jobs) {
      const to = dest(j.img.key);
      const src = tryFind(j.srcBase) || (j.fallbackBase && tryFind(j.fallbackBase));
      if (!src) {
        console.error('missing source image');
        process.exit(1);
      }
      sizes.push(render(src, to, W, H, so[j.name] || {}));
      done.add(to);
    }
    for (const t of s.themes) {
      if (!t.swatch) continue;
      const to = dest(t.swatch.key);
      const tt = top.themes.find((x) => x.swatch && x.swatch.key === t.swatch.key);
      const supplied = tryFind(join(folder, 'scenes', s.id, 'swatches', t.id)) ||
        (tt ? tryFind(join(folder, 'swatches', tt.id)) : null);
      if (supplied) {
        const [w, h] = dims(supplied);
        const side = Math.min(w, h);
        toJpeg(supplied, to);
        sips('-c', String(side), String(side), to);
      } else {
        const r = (regions[s.id] && regions[s.id][t.id]) || (tt && regions[tt.id]) || {};
        const dflt = W === 1000 && H === 1250
          ? { size: 420, x: 290, y: 470 }
          : (() => { const z = Math.round(Math.min(W, H) * 0.42); return { size: z, x: Math.round((W - z) / 2), y: Math.round((H - z) / 2) }; })();
        const size = Math.min(Math.max(Math.round(num(r.size, dflt.size)), 1), Math.min(W, H));
        const x = Math.min(Math.max(Math.round(num(r.x, dflt.x)), 0), W - size);
        const y = Math.min(Math.max(Math.round(num(r.y, dflt.y)), 0), H - size);
        toJpeg(dest(t.key), to);
        sips('-c', String(size), String(size), '--cropOffset', String(y), String(x), to);
      }
      sips('-z', String(SW), String(SW), to);
      const [ow, oh] = dims(to);
      if (ow !== SW || oh !== SW) {
        console.error('bad swatch size');
        process.exit(1);
      }
      swSizes.push(Math.round(statSync(to).size / 1024));
    }
  }

  // Top-level media not already produced by a scene (legacy fields kept alongside scenes).
  const legacy = [];
  if (top.before) legacy.push([top.before.key, join(folder, 'before'), 'before']);
  for (const t of top.themes) legacy.push([t.key, join(folder, 'themes', t.id), t.id]);
  for (const [key, base, name] of legacy) {
    const to = dest(key);
    if (done.has(to)) continue;
    const src = tryFind(base);
    if (!src) {
      console.error('missing source image');
      process.exit(1);
    }
    sizes.push(render(src, to, 1000, 1250, { crop: (offsets[name] || {}).crop }));
  }
  console.log(`prepared ${sizes.length} images; sizes KB: ${sizes.join(', ')}`);
  if (swSizes.length) console.log(`prepared ${swSizes.length} swatches; sizes KB: ${swSizes.join(', ')}`);
}
