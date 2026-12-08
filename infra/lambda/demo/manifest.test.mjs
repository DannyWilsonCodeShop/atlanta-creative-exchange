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
  ask: { heading: 'The ask', text: 'Approve.', steps: ['One', 'Two'], outcome: 'A result.' },
  phases: [{ name: 'Phase 1', includes: 'Stuff', price: '$1' }],
  estimateNote: 'Estimates.',
  scopeNote: 'Scope.',
  paymentOptions: [{ phase: 'Phase 1', options: ['Option 1'], note: 'Note' }],
  ongoing: 'Ongoing.',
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
  bad((m) => (m.phases = []), 'phases');
  bad((m) => (m.phases[0].price = ''), 'phases');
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
