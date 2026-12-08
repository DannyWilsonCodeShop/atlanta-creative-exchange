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
    value: {
      eyebrow: 'Why',
      heading: 'Value heading',
      text: 'Value text.',
      stats: [{ value: '1', label: 'One' }],
      source: 'A source.',
      steps: [{ title: 'Step', text: 'Do.' }],
    },
    investment: {
      eyebrow: 'Investment',
      heading: 'Heading',
      intro: 'Intro.',
      lead: 'Lead.',
      freeDemo: { label: 'Free', price: '$0', text: 'Done.' },
      groups: [
        {
          name: 'Group 1',
          intro: 'Group intro.',
          tiers: [{ name: 'Package A', tagline: 'T', price: '$1', priceNote: 'N', includes: ['x'], bestFor: 'B' }],
        },
        {
          name: 'Group 2',
          intro: 'Group intro.',
          note: 'A note.',
          tiers: [
            { name: 'Package B', tagline: 'T', price: '$2', priceNote: 'N', includes: ['x', 'y'], bestFor: 'B', recommended: true },
            { name: 'Package C', tagline: 'T', price: '$3', priceNote: 'N', includes: ['x'], bestFor: 'B' },
          ],
        },
      ],
      cta: { label: 'Go', subject: 'Subject' },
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
  const b = { demoId: 'other_id2', title: 'T', viewers: ['s2'] };
  assert.deepEqual(validateIndex([{ ...a, leadId: 'lead-1' }, { ...b, leadId: 'lead-2' }]), { ok: true });
  assert.equal(validateIndex([{ ...a, leadId: 'lead-1' }, { ...b, leadId: 'lead-1' }]).rule, 'leadId-unique');
  assert.equal(validateIndex([{ ...a, leadId: 'bad id!' }]).rule, 'leadId-format');
  assert.equal(validateIndex([{ ...a, leadId: 5 }]).rule, 'leadId-format');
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
  const g = (c) => c.investment.groups;
  bad((c) => (c.investment.groups = []), 'cover-groups');
  bad((c) => (c.investment.groups = Array(4).fill(g(c)[0])), 'cover-groups');
  bad((c) => (g(c)[0].name = ''), 'cover-groups');
  bad((c) => (g(c)[0].intro = ''), 'cover-groups');
  bad((c) => (g(c)[0].note = ' '), 'cover-groups');
  bad((c) => (g(c)[0].tiers = []), 'cover-tiers');
  bad((c) => (g(c)[0].tiers = Array(5).fill(g(c)[0].tiers[0])), 'cover-tiers');
  bad((c) => (g(c)[0].tiers[0].price = ''), 'cover-tiers');
  bad((c) => (g(c)[0].tiers[0].bestFor = ''), 'cover-tiers');
  bad((c) => (g(c)[0].tiers[0].includes = []), 'cover-tiers');
  bad((c) => (g(c)[0].tiers[0].includes = ['']), 'cover-tiers');
  bad((c) => (g(c)[0].tiers[0].recommended = 'yes'), 'cover-tiers');
  bad((c) => (g(c)[0].tiers[0].recommended = true), 'cover-recommended');
  bad((c) => (g(c)[1].tiers[1].recommended = true), 'cover-recommended');
  bad((c) => delete c.value, 'cover-value');
  bad((c) => (c.value.source = ''), 'cover-value');
  bad((c) => (c.value.stats = Array(5).fill({ value: '1', label: 'a' })), 'cover-value-stats');
  bad((c) => (c.value.stats[0].label = ''), 'cover-value-stats');
  bad((c) => (c.value.steps = Array(5).fill({ title: 'a', text: 'b' })), 'cover-value-steps');
  bad((c) => (c.value.steps[0].text = ''), 'cover-value-steps');
  bad((c) => delete c.investment.freeDemo, 'cover-freeDemo');
  bad((c) => (c.investment.freeDemo.price = ''), 'cover-freeDemo');
  bad((c) => delete c.investment.cta, 'cover-cta');
  bad((c) => (c.investment.cta.subject = ''), 'cover-cta');
  bad((c) => (c.investment.why.points = []), 'cover-why-points');
  bad((c) => (c.investment.why.points = Array(7).fill({ title: 'a', text: 'b' })), 'cover-why-points');
  bad((c) => (c.investment.why.points[0].text = ''), 'cover-why-points');
  bad((c) => (c.investment.terms = [' ']), 'cover-terms');
  bad((c) => delete c.investment.terms, 'cover-terms');
  const m = fixture();
  m.cover.value.stats = [];
  m.cover.value.steps = [];
  m.cover.investment.terms = [];
  assert.deepEqual(validateManifest(m, ID), { ok: true });
});

test('optional cover ownership, costs and ongoing points validate', () => {
  const build = () => {
    const m = fixture();
    m.cover.investment.ongoing.points = ['One', 'Two'];
    m.cover.investment.ownership = { heading: 'Own', intro: 'Intro.', items: [{ title: 'A', text: 'B' }] };
    m.cover.investment.costs = {
      heading: 'Costs',
      intro: 'Intro.',
      note: 'Note.',
      rows: [{ item: 'Item', estimate: 'Est' }, { item: 'Item2', estimate: 'Est2', note: 'N' }],
    };
    return m;
  };
  assert.deepEqual(validateManifest(build(), ID), { ok: true });
  const bad = (mut, rule) => {
    const m = build();
    mut(m.cover.investment);
    assert.deepEqual(validateManifest(m, ID), { ok: false, rule });
  };
  bad((i) => (i.ongoing.points = Array(9).fill('x')), 'cover-ongoing-points');
  bad((i) => (i.ongoing.points = ['']), 'cover-ongoing-points');
  bad((i) => (i.ownership.heading = ''), 'cover-ownership');
  bad((i) => (i.ownership.items = []), 'cover-ownership');
  bad((i) => (i.ownership.items = Array(7).fill({ title: 'a', text: 'b' })), 'cover-ownership');
  bad((i) => (i.ownership.items[0].text = ' '), 'cover-ownership');
  bad((i) => delete i.costs.note, 'cover-costs');
  bad((i) => (i.costs.rows = []), 'cover-costs');
  bad((i) => (i.costs.rows = Array(13).fill({ item: 'a', estimate: 'b' })), 'cover-costs');
  bad((i) => (i.costs.rows[0].estimate = ''), 'cover-costs');
  bad((i) => (i.costs.rows[1].note = ''), 'cover-costs');
  const m = build();
  m.cover.investment.ongoing.points = [];
  m.cover.investment.ownership.items = Array(6).fill({ title: 'a', text: 'b' });
  m.cover.investment.costs.rows = Array(12).fill({ item: 'a', estimate: 'b' });
  assert.deepEqual(validateManifest(m, ID), { ok: true });
});

test('optional cover timeline validates', () => {
  const withTl = () => {
    const m = fixture();
    m.cover.investment.timeline = {
      heading: 'Timeline',
      intro: 'Intro.',
      startNote: 'Start note.',
      path: [{ when: 'Step A', what: 'Do A.', due: '$X' }],
      durations: [{ name: 'Plan A', duration: 'N weeks', payments: 'Split' }],
      note: 'Note.',
    };
    return m;
  };
  assert.deepEqual(validateManifest(withTl(), ID), { ok: true });
  const bad = (mut, rule) => {
    const m = withTl();
    mut(m.cover.investment.timeline);
    assert.deepEqual(validateManifest(m, ID), { ok: false, rule });
  };
  bad((t) => (t.heading = ''), 'cover-timeline');
  bad((t) => (t.intro = ' '), 'cover-timeline');
  bad((t) => delete t.startNote, 'cover-timeline');
  bad((t) => (t.note = ''), 'cover-timeline');
  bad((t) => (t.path = []), 'cover-timeline-path');
  bad((t) => (t.path = Array(11).fill({ when: 'a', what: 'b', due: 'c' })), 'cover-timeline-path');
  bad((t) => (t.path[0].due = ''), 'cover-timeline-path');
  bad((t) => (t.path[0].when = ''), 'cover-timeline-path');
  bad((t) => (t.durations = Array(9).fill({ name: 'a', duration: 'b', payments: 'c' })), 'cover-timeline-durations');
  bad((t) => (t.durations[0].payments = ''), 'cover-timeline-durations');
  const m = withTl();
  m.cover.investment.timeline.durations = [];
  m.cover.investment.timeline.path = Array(10).fill({ when: 'a', what: 'b', due: 'c' });
  assert.deepEqual(validateManifest(m, ID), { ok: true });
});

test('optional brand block validates', () => {
  const withBrand = () => {
    const m = fixture();
    m.brand = {
      wordmark: 'Example Brand',
      tagline: 'Example tagline.',
      subTagline: 'Example sub-tagline.',
      howItWorks: 'Example how it works.',
      colors: Object.fromEntries(
        ['background', 'surface', 'text', 'muted', 'primary', 'primaryText', 'accent', 'gold'].map((k) => [k, '#112233']),
      ),
      font: 'script',
      stripes: true,
    };
    return m;
  };
  assert.deepEqual(validateManifest(withBrand(), ID), { ok: true });
  const bad = (mut, rule) => {
    const m = withBrand();
    mut(m);
    assert.deepEqual(validateManifest(m, ID), { ok: false, rule });
  };
  const noSub = withBrand();
  delete noSub.brand.subTagline;
  assert.deepEqual(validateManifest(noSub, ID), { ok: true });
  bad((m) => { m.brand = 'x'; }, 'brand');
  bad((m) => { m.brand.wordmark = ' '; }, 'brand');
  bad((m) => { m.brand.tagline = ''; }, 'brand');
  bad((m) => { delete m.brand.howItWorks; }, 'brand');
  bad((m) => { m.brand.subTagline = 5; }, 'brand');
  bad((m) => { m.brand.stripes = 'yes'; }, 'brand');
  bad((m) => { m.brand.colors.primary = 'red'; }, 'brand-colors');
  bad((m) => { m.brand.colors.gold = '#12345'; }, 'brand-colors');
  bad((m) => { delete m.brand.colors.accent; }, 'brand-colors');
  bad((m) => { m.brand.colors.extra = 'url(x)'; }, 'brand-colors');
  bad((m) => { m.brand.colors = null; }, 'brand-colors');
  bad((m) => { m.brand.font = 'comic'; }, 'brand-font');
  for (const v of ['elf', 'pumpkin', 'default']) {
    const m = withBrand();
    m.brand.sliderHandle = v;
    assert.deepEqual(validateManifest(m, ID), { ok: true });
  }
  bad((m) => { m.brand.sliderHandle = 'unicorn'; }, 'brand-sliderHandle');

  const hi = () => ({
    elf: { key: `${P}handles/elf.png`, alt: 'Elf handle' },
    pumpkin: { key: `${P}handles/pumpkin.png`, alt: 'Pumpkin handle' },
  });
  const okM = withBrand();
  okM.brand.handleImages = hi();
  assert.deepEqual(validateManifest(okM, ID), { ok: true });
  const partial = withBrand();
  partial.brand.handleImages = { elf: hi().elf };
  assert.deepEqual(validateManifest(partial, ID), { ok: true });
  bad((m) => { m.brand.handleImages = 'x'; }, 'brand-handleImages');
  bad((m) => { m.brand.handleImages = { ...hi(), default: hi().elf }; }, 'brand-handleImages');
  bad((m) => { m.brand.handleImages = hi(); m.brand.handleImages.elf.alt = ' '; }, 'brand-handleImages');
  bad((m) => { m.brand.handleImages = hi(); m.brand.handleImages.elf.key = `${P}handles/elf.jpg`; }, 'brand-handleImages');
  bad((m) => { m.brand.handleImages = hi(); m.brand.handleImages.elf.key = `${P}themes/elf.png`; }, 'brand-handleImages');
  bad((m) => { m.brand.handleImages = hi(); m.brand.handleImages.elf.key = `${P}handles/../x.png`; }, 'brand-handleImages');
  bad((m) => { m.brand.handleImages = hi(); m.brand.handleImages.pumpkin.key = 'demos/other/handles/p.png'; }, 'brand-handleImages');

});

test('withSignedUrls signs handle images with capped expiry and prefix check', async () => {
  const okM = fixture();
  okM.brand = {
    handleImages: {
      elf: { key: `${P}handles/elf.png`, alt: 'Elf handle' },
      pumpkin: { key: `${P}handles/pumpkin.png`, alt: 'Pumpkin handle' },
    },
  };
  const calls = [];
  const out = await withSignedUrls(okM, async ({ key, expiresIn }) => {
    calls.push({ key, expiresIn });
    return `https://x/${key}`;
  }, 99999);
  assert.ok(out.brand.handleImages.elf.url && out.brand.handleImages.pumpkin.url);
  assert.ok(calls.every((c) => c.expiresIn === MAX_EXPIRES));
  assert.equal(okM.brand.handleImages.elf.url, undefined);
  const evil = structuredClone(okM);
  evil.brand.handleImages.elf.key = 'demos/other/handles/e.png';
  let n = 0;
  await assert.rejects(withSignedUrls(evil, async () => { n++; return 'u'; }, 900));
  assert.equal(n, 0);
});

const sceneFixture = (id, aspect = '4:5') => ({
  id,
  name: `Scene ${id}`,
  aspect,
  before: { key: `${P}scenes/${id}/before.jpg`, alt: 'before' },
  themes: [
    {
      id: 'one',
      name: 'One',
      key: `${P}scenes/${id}/themes/one.jpg`,
      alt: 'one',
      sliderHandle: 'pumpkin',
      swatch: { key: `${P}scenes/${id}/swatches/one.jpg`, alt: 's' },
    },
    { id: 'two', name: 'Two', key: `${P}scenes/${id}/themes/two.jpg`, alt: 'two' },
  ],
  previewThemeId: 'two',
});
const withScenes = () => {
  const m = fixture();
  m.scenes = [sceneFixture('a'), sceneFixture('b', '4:3')];
  return m;
};

test('scenes validate, and top-level media becomes optional', () => {
  assert.deepEqual(validateManifest(withScenes(), ID), { ok: true });
  const m = withScenes();
  delete m.before;
  delete m.themes;
  delete m.previewThemeId;
  assert.deepEqual(validateManifest(m, ID), { ok: true });
  const bad = (mut, rule) => {
    const x = withScenes();
    mut(x);
    assert.deepEqual(validateManifest(x, ID), { ok: false, rule });
  };
  bad((x) => { x.scenes = []; }, 'scenes');
  bad((x) => { x.scenes = ['a', 'b', 'c', 'd', 'e'].map((i) => sceneFixture(i)); }, 'scenes');
  bad((x) => { x.scenes[1].id = 'a'; }, 'scene-id');
  bad((x) => { x.scenes[0].id = 'Bad Id'; }, 'scene-id');
  bad((x) => { x.scenes[0].aspect = '1:1'; }, 'scene-aspect');
  bad((x) => { x.scenes[0].themes = []; }, 'scene-themes');
  bad((x) => { x.scenes[0].themes[1].id = 'one'; }, 'scene-themes');
  bad((x) => { x.scenes[0].previewThemeId = 'nope'; }, 'scene-themes');
  bad((x) => { x.scenes[0].before.key = 'demos/other/b.jpg'; }, 'scene-key');
  bad((x) => { x.scenes[0].themes[0].key = `${P}../x.jpg`; }, 'scene-key');
  bad((x) => { x.scenes[0].themes[0].swatch.key = 'x.jpg'; }, 'scene-key');
  bad((x) => { x.scenes[0].themes[0].sliderHandle = 'unicorn'; }, 'scene-sliderHandle');
  bad((x) => { x.themes = x.themes.slice(0, 2); delete x.previewThemeId; x.themes[0].key = 'bad'; }, 'key-prefix');
});

test('scenes absent: top-level rules unchanged', () => {
  const m = fixture();
  delete m.before;
  assert.equal(validateManifest(m, ID).ok, false);
});

test('withSignedUrls signs scene images and rejects out-of-prefix scene keys', async () => {
  const m = withScenes();
  const snapshot = structuredClone(m);
  const calls = [];
  const out = await withSignedUrls(m, async ({ key, expiresIn }) => {
    calls.push({ key, expiresIn });
    return `https://x/${key}`;
  }, 99999);
  assert.deepEqual(m, snapshot);
  assert.ok(calls.every((c) => c.expiresIn === MAX_EXPIRES));
  assert.ok(out.scenes[0].before.url && out.scenes[1].themes[0].swatch.url && out.scenes[1].themes[1].url);
  m.scenes[1].themes[1].key = 'demos/other/x.jpg';
  let n = 0;
  await assert.rejects(withSignedUrls(m, async () => { n++; return 'u'; }, 900));
  assert.equal(n, 0);
});
