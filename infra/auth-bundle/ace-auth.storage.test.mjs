import test from 'node:test';
import assert from 'node:assert/strict';

// Stub browser globals before the bundle's module-level init runs.
const jar = new Map();
const store = new Map([
  ['CognitoIdentityServiceProvider.abc.LastAuthUser', 'old@example.com'],
  ['CognitoIdentityServiceProvider.abc.old@example.com.idToken', 'stale'],
  ['unrelated', 'keep'],
]);
globalThis.location = { hostname: 'atlantacreativeexchange.com', protocol: 'https:' };
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.localStorage = {
  get length() {
    return store.size;
  },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  visibilityState: 'visible',
  get cookie() {
    return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  },
  set cookie(str) {
    const [pair, ...attrs] = str.split(';').map((s) => s.trim());
    const i = pair.indexOf('=');
    const name = pair.slice(0, i);
    const value = pair.slice(i + 1);
    const a = attrs.join(';').toLowerCase();
    if (a.includes('max-age=0') || a.includes('expires=thu, 01 jan 1970')) jar.delete(name);
    else jar.set(name, value);
    lastAttrs.set(name, attrs.join('; '));
  },
};
const lastAttrs = new Map();

const { CookieStorage } = await import('aws-amplify/utils');
const { cognitoUserPoolsTokenProvider } = await import('aws-amplify/auth/cognito');
const calls = [];
const origSet = CookieStorage.prototype.setItem;
CookieStorage.prototype.setItem = function (k, v) {
  calls.push(k);
  return origSet.call(this, k, v);
};

await import('./ace-auth.mjs');

test('stale CognitoIdentityServiceProvider localStorage keys are removed', () => {
  assert.equal(store.has('CognitoIdentityServiceProvider.abc.LastAuthUser'), false);
  assert.equal(store.has('CognitoIdentityServiceProvider.abc.old@example.com.idToken'), false);
  assert.equal(store.get('unrelated'), 'keep');
});

test('token provider storage is CookieStorage after Amplify.configure', () => {
  const ks = cognitoUserPoolsTokenProvider.authTokenStore.getKeyValueStorage();
  assert.ok(ks instanceof CookieStorage);
  assert.equal(ks.domain, '.atlantacreativeexchange.com');
});

test('token writes land in the cookie jar, not localStorage', async () => {
  const ks = cognitoUserPoolsTokenProvider.authTokenStore.getKeyValueStorage();
  await ks.setItem('CognitoIdentityServiceProvider.cid.user.refreshToken', 'r1');
  assert.ok(calls.includes('CognitoIdentityServiceProvider.cid.user.refreshToken'));
  const cookieNames = [...jar.keys()].join(' ');
  assert.match(cookieNames, /refreshToken/);
  assert.match(lastAttrs.get(encodeURIComponent('CognitoIdentityServiceProvider.cid.user.refreshToken')) ?? lastAttrs.values().next().value, /domain=\.atlantacreativeexchange\.com/i);
  assert.equal([...store.keys()].some((k) => k.includes('refreshToken')), false);
});
