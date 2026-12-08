import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateIndex, validateManifest, withSignedUrls, MAX_EXPIRES } from './manifest.mjs';

const ID = 'demo_abc123';
const P = `demos/${ID}/`;
const fixture = () => ({
  demoId: ID,
  title: 'Example Project',
  preparedFor: 'Example Client',
  date: 'January 2030',
  summary: 'A summary.',
  cover: {
    mark: 'Example Project',
    headline: 'A headline.',
    headlineAccent: 'An accent.',
    lede: 'A lede.',
    tile: { label: 'Demo 01', title: 'Tile', description: 'Tile description.' },
    note: 'A note.',
    investment: {
      eyebrow: 'Investment',
      heading: 'Heading',
      intro: 'Intro.',
      lead: 'Lead.',
      tiers: [
        { name: 'Tier A', tagline: 'T', price: '$1', priceNote: 'N', includes: ['x'], foot: 'F' },
        { name: 'Tier B', tagline: 'T', price: '$2', priceNote: 'N', includes: ['x', 'y'], foot: 'F', recommended: true },
      ],
      ongoing: { title: 'Ongoing', text: 'Ongoing text.' },
      why: { heading: 'Why', text: 'Because.', points: [{ title: 'P', text: 'Q' }] },
      nextStep: { title: 'Next', text: 'Do it.' },
      terms: ['Term one.'],
    },
  },
  contact: { name: 'A', company: 'B', email: 'a@example.com' },
  before: { key: `${P}before.jpg`, alt: 'Before' },
  themes: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id.toUpperCase(), key: `${P}themes/${id}.jpg`, alt: id })),
  previewThemeId: 'c',
});

test('validateManifest accepts fixture', () => {
  assert.deepEqual(validateManifest(fixture(), ID), { ok: true });
});

test('validateManifest rejects bad cases', () => {
  const bad = (mut, rule) => {
    const m = fixture();
    mut(m);
    const r = validateManifest(m, ID);
    assert.equal(r.ok, false);
    if (rule) assert.equal(r.rule, rule);
  };
  bad((m) => (m.title = ' '), 'title');
  bad((m) => (m.demoId = 'other_id1'), 'demoId-match');
  bad((m) => (m.themes = m.themes.slice(1)), 'themes-count');
  bad((m) => (m.themes[1].id = 'a'), 'theme-id-unique');
  bad((m) => (m.themes[0].key = 'demos/zzzzzz/x.jpg'), 'key-prefix');
  bad((m) => (m.before.key = `${P}../x.jpg`), 'key-prefix');
  bad((m) => (m.previewThemeId = 'zz'), 'previewThemeId');
  bad((m) => delete m.cover, 'cover');
  bad((m) => (m.before.alt = ''), 'before.alt');
});

test('validateIndex', () => {
  assert.deepEqual(validateIndex([{ demoId: ID, title: 'T', viewers: ['s1'] }]), { ok: true });
  assert.equal(validateIndex({}).ok, false);
  const a = { demoId: ID, title: 'T', viewers: ['s1'] };
  assert.equal(validateIndex([a, { ...a }]).rule, 'demoId-unique');
  assert.equal(validateIndex([a, { demoId: 'other_id2', title: 'T', viewers: ['s1'] }]).rule, 'viewer-unique');
  assert.equal(validateIndex([{ ...a, demoId: 'x' }]).rule, 'demoId-format');
  assert.equal(validateIndex([{ ...a, viewers: [''] }]).rule, 'viewers');
});

test('withSignedUrls clamps expiry, adds urls, does not mutate', async () => {
  const m = fixture();
  const snapshot = structuredClone(m);
  const calls = [];
  const out = await withSignedUrls(m, async ({ key, expiresIn }) => {
    calls.push({ key, expiresIn });
    return `https://s3.example/${key}?e=${expiresIn}`;
  }, 99999);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((c) => c.expiresIn === MAX_EXPIRES));
  assert.ok(out.before.url && out.themes.every((t) => t.url));
  assert.deepEqual(m, snapshot);
  const low = await withSignedUrls(m, async ({ expiresIn }) => String(expiresIn), -5);
  assert.equal(low.before.url, '1');
});

test('withSignedUrls throws on out-of-prefix key', async () => {
  const m = fixture();
  m.themes[2].key = 'demos/other/x.jpg';
  let called = 0;
  await assert.rejects(withSignedUrls(m, async () => (called++, 'u'), 900));
  assert.equal(called, 0);
});

test('optional swatches validate', () => {
  const withSw = () => {
    const m = fixture();
    m.themes.forEach((t) => {
      t.swatch = { key: `${P}swatches/${t.id}.jpg`, alt: 'Close-up of ornaments' };
    });
    return m;
  };
  assert.deepEqual(validateManifest(withSw(), ID), { ok: true });
  const bad = (mut, rule) => {
    const m = withSw();
    mut(m);
    assert.deepEqual(validateManifest(m, ID), { ok: false, rule });
  };
  bad((m) => { m.themes[0].swatch.key = `${P}themes/x.jpg`; }, 'swatch-key');
  bad((m) => { m.themes[0].swatch.key = `${P}swatches/../x.jpg`; }, 'swatch-key');
  bad((m) => { m.themes[0].swatch.key = ''; }, 'swatch-key');
  bad((m) => { m.themes[0].swatch.alt = ' '; }, 'swatch-alt');
});

test('withSignedUrls signs swatches with capped expiry and prefix check', async () => {
  const m = fixture();
  m.themes[0].swatch = { key: `${P}swatches/${m.themes[0].id}.jpg`, alt: 'a' };
  const calls = [];
  const out = await withSignedUrls(m, async ({ key, expiresIn }) => {
    calls.push({ key, expiresIn });
    return `https://x/${key}`;
  }, 99999);
  assert.equal(calls.length, 7);
  assert.ok(calls.every((c) => c.expiresIn === MAX_EXPIRES));
  assert.equal(out.themes[0].swatch.url, `https://x/${m.themes[0].swatch.key}`);
  m.themes[0].swatch.key = 'demos/other/swatches/x.jpg';
  await assert.rejects(withSignedUrls(m, async () => 'u', 900));
});

test('legacy fields are optional but shape-checked when present', () => {
  const m = fixture();
  m.phases = [{ name: 'Phase 1', includes: 'Stuff', price: '$1' }];
  m.ask = { text: 't', outcome: 'o', steps: ['a'] };
  m.paymentOptions = [{ phase: 'P', options: ['o'] }];
  m.ongoing = 'x';
  assert.deepEqual(validateManifest(m, ID), { ok: true });
  m.phases[0].price = '';
  assert.deepEqual(validateManifest(m, ID), { ok: false, rule: 'phases' });
});

test('cover rules', () => {
  const bad = (mut, rule) => {
    const m = fixture();
    mut(m.cover);
    assert.deepEqual(validateManifest(m, ID), { ok: false, rule });
  };
  bad((c) => (c.headline = ''), 'cover');
  bad((c) => delete c.investment.lead, 'cover');
  bad((c) => (c.tile.title = ' '), 'cover-tile');
  bad((c) => (c.investment.tiers = []), 'cover-tiers');
  bad((c) => (c.investment.tiers = Array(5).fill(c.investment.tiers[0])), 'cover-tiers');
  bad((c) => (c.investment.tiers[0].price = ''), 'cover-tiers');
  bad((c) => (c.investment.tiers[0].includes = []), 'cover-tiers');
  bad((c) => (c.investment.tiers[0].includes = ['']), 'cover-tiers');
  bad((c) => (c.investment.tiers[0].recommended = 'yes'), 'cover-tiers');
  bad((c) => (c.investment.tiers[0].recommended = true), 'cover-recommended');
  bad((c) => (c.investment.why.points = []), 'cover-why-points');
  bad((c) => (c.investment.why.points = Array(7).fill({ title: 'a', text: 'b' })), 'cover-why-points');
  bad((c) => (c.investment.why.points[0].text = ''), 'cover-why-points');
  bad((c) => (c.investment.terms = [' ']), 'cover-terms');
  bad((c) => delete c.investment.terms, 'cover-terms');
  const m = fixture();
  m.cover.investment.terms = [];
  assert.deepEqual(validateManifest(m, ID), { ok: true });
});
