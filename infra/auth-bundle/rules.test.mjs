import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safeNext,
  normalizeGroups,
  destinationForGroups,
  destinationUrl,
  nextFocusIndex,
  toggleState,
  shouldUseSharedCookies,
} from './rules.mjs';
test('shouldUseSharedCookies matches exact and subdomains only', () => {
  for (const h of ['atlantacreativeexchange.com', 'admin.atlantacreativeexchange.com', 'Portal.AtlantaCreativeExchange.com']) {
    assert.equal(shouldUseSharedCookies(h), true, h);
  }
  for (const h of ['localhost', 'evilatlantacreativeexchange.com', 'atlantacreativeexchange.com.evil.com', '', undefined, null]) {
    assert.equal(shouldUseSharedCookies(h), false, String(h));
  }
});

test('safeNext accepts portal URLs', () => {
  assert.equal(
    safeNext('https://admin.atlantacreativeexchange.com/projects?x=1'),
    'https://admin.atlantacreativeexchange.com/projects?x=1',
  );
  assert.equal(
    safeNext('https://PORTAL.atlantacreativeexchange.com/demo'),
    'https://portal.atlantacreativeexchange.com/demo',
  );
});

test('safeNext rejects unsafe values', () => {
  const bad = [
    undefined,
    null,
    42,
    '',
    '/projects',
    '//admin.atlantacreativeexchange.com/',
    'javascript:alert(1)',
    'http://admin.atlantacreativeexchange.com/',
    'https://admin.atlantacreativeexchange.com.evil.com/',
    'https://evilatlantacreativeexchange.com/',
    'https://atlantacreativeexchange.com/',
    'https://evil.com/admin.atlantacreativeexchange.com',
    'https://user:pw@admin.atlantacreativeexchange.com/',
    'https://admin.atlantacreativeexchange.com@evil.com/',
    'https://admin.atlantacreativeexchange.com:8443/',
    'https://admin.atlantacreativeexchange.com\\@evil.com/',
    'https:\\\\admin.atlantacreativeexchange.com/',
    ' https://admin.atlantacreativeexchange.com/',
  ];
  for (const b of bad) assert.equal(safeNext(b), null, String(b));
});

test('normalizeGroups handles each shape', () => {
  assert.deepEqual(normalizeGroups(['owner', 'crew']), ['owner', 'crew']);
  assert.deepEqual(normalizeGroups('[owner, crew]'), ['owner', 'crew']);
  assert.deepEqual(normalizeGroups('owner,crew'), ['owner', 'crew']);
  assert.deepEqual(normalizeGroups('owner crew'), ['owner', 'crew']);
  assert.deepEqual(normalizeGroups(''), []);
  assert.deepEqual(normalizeGroups(undefined), []);
});

test('destinationForGroups', () => {
  for (const g of ['owner', 'manager', 'crew', 'performer', 'developer']) {
    assert.equal(destinationForGroups([g]), 'admin');
    assert.equal(destinationForGroups(`[customer ${g}]`), 'admin');
  }
  assert.equal(destinationForGroups(['customer']), 'portal');
  assert.equal(destinationForGroups([]), 'portal');
  assert.equal(destinationForGroups(undefined), 'portal');
  assert.equal(destinationForGroups('owners'), 'portal');
});

test('destinationUrl', () => {
  assert.equal(destinationUrl('admin'), 'https://admin.atlantacreativeexchange.com/');
  assert.equal(destinationUrl('portal'), 'https://portal.atlantacreativeexchange.com/');
});

test('nextFocusIndex cycles and recovers', () => {
  assert.equal(nextFocusIndex(0, 3, false), 1);
  assert.equal(nextFocusIndex(2, 3, false), 0);
  assert.equal(nextFocusIndex(0, 3, true), 2);
  assert.equal(nextFocusIndex(1, 3, true), 0);
  assert.equal(nextFocusIndex(-1, 3, false), 0);
  assert.equal(nextFocusIndex(9, 3, true), 2);
  assert.equal(nextFocusIndex(0, 1, false), 0);
});

test('toggleState', () => {
  assert.deepEqual(toggleState(false), { type: 'password', label: 'Show password', icon: 'eye' });
  assert.deepEqual(toggleState(true), { type: 'text', label: 'Hide password', icon: 'eye-off' });
});
