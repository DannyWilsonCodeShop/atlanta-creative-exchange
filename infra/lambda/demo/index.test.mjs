import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from './index.mjs';

const ID = 'demo_abc123';
const manifest = {
  demoId: ID, title: 'Example Project', preparedFor: 'Example Client', date: 'January 2030',
  summary: 's',
  cover: {
    mark: 'm', headline: 'h', lede: 'l', note: 'n',
    tile: { label: 'L', title: 'T', description: 'D' },
    value: { eyebrow: 'e', heading: 'h', text: 't', source: 's', stats: [], steps: [] },
    investment: {
      eyebrow: 'e', heading: 'h', intro: 'i', lead: 'l',
      freeDemo: { label: 'f', price: '$0', text: 't' },
      cta: { label: 'c', subject: 's' },
      groups: [{ name: 'G', intro: 'i', tiers: [{ name: 'Package A', tagline: 't', price: '$1', priceNote: 'p', includes: ['x'], bestFor: 'b' }] }],
      ongoing: { title: 'o', text: 'o' },
      why: { heading: 'w', text: 'w', points: [{ title: 'p', text: 'q' }] },
      nextStep: { title: 'n', text: 'n' },
      terms: ['t'],
    },
  },
  contact: { email: 'x@example.com' },
  before: { key: `demos/${ID}/before.jpg`, alt: 'b' },
  themes: ['a', 'b', 'c', 'd', 'e'].map((t) => ({ id: t, name: t, alt: t, key: `demos/${ID}/themes/${t}.jpg` })),
  previewThemeId: 'a',
};
const store = {
  'demos/index.json': [{ demoId: ID, title: 'Example Project', viewers: ['sub-1'] }],
  [`demos/${ID}/manifest.json`]: manifest,
};
const handler = makeHandler({
  getJson: async (k) => store[k] ?? null,
  presign: async ({ key, expiresIn }) => `https://signed.example/${key}?e=${expiresIn}`,
});
const ev = (path, claims) => ({
  rawPath: path,
  requestContext: { http: { method: 'GET' }, authorizer: claims ? { jwt: { claims } } : undefined },
});

test('client/mine without claims is 401', async () => {
  assert.equal((await handler(ev('/demo/client/mine'))).statusCode, 401);
});

test('client/mine returns the granted demo with signed urls', async () => {
  const r = await handler(ev('/prod/demo/client/mine', { sub: 'sub-1' }));
  assert.equal(r.statusCode, 200);
  const body = JSON.parse(r.body);
  assert.equal(body.expiresIn, 900);
  assert.match(body.demo.before.url, /e=900$/);
});

test('client/mine is 404 for an ungranted user', async () => {
  assert.equal((await handler(ev('/demo/client/mine', { sub: 'other' }))).statusCode, 404);
});

test('admin/list includes the attached leadId (null when none)', async () => {
  const h = makeHandler({
    getJson: async (k) => k === 'demos/index.json'
      ? [{ demoId: ID, title: 'T', viewers: [], leadId: 'lead-1' }, { demoId: 'demo_other', title: 'U', viewers: [] }]
      : null,
    presign: async () => 'x',
  });
  const r = await h(ev('/demo/admin/list', { sub: 'a', 'cognito:groups': ['owner'] }));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(JSON.parse(r.body).demos.map((d) => d.leadId), ['lead-1', null]);
});
