// Usage: node demo-prep.mjs <folder> <outdir>
// Center-crops (cover) each image to 1000x1250 JPEG q82 using sips.
// Optional offsets.json: { "<name>": {dx,dy} } where name is "before" or a theme id.
// Prints only counts and sizes.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

const sizes = [prep(find(join(folder, 'before')), join(out, 'before.jpg'), 'before')];
for (const t of manifest.themes) {
  sizes.push(prep(find(join(folder, 'themes', t.id)), join(out, 'themes', `${t.id}.jpg`), t.id));
}
console.log(`prepared ${sizes.length} images; sizes KB: ${sizes.join(', ')}`);
