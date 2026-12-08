// Pure sign-in rules shared by the website modal and the portal.
// Keep identical to ace-platform/src/auth/rules.ts.

const ALLOWED_HOSTS = [
  'admin.atlantacreativeexchange.com',
  'portal.atlantacreativeexchange.com',
];
const ADMIN_GROUPS = ['owner', 'manager', 'crew', 'performer', 'developer'];

export function safeNext(raw) {
  if (typeof raw !== 'string') return null;
  // Reject backslashes, whitespace and control characters outright.
  if (/[\\\s\u0000-\u001f\u007f]/.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.port !== '') return null;
  if (!ALLOWED_HOSTS.includes(url.hostname)) return null;
  return url.href;
}

export function normalizeGroups(claim) {
  let items;
  if (Array.isArray(claim)) {
    items = claim.filter((g) => typeof g === 'string');
  } else if (typeof claim === 'string') {
    items = claim.replace(/[[\]"']/g, ' ').split(/[,\s]+/);
  } else {
    return [];
  }
  return items.map((g) => g.trim()).filter((g) => g.length > 0);
}

export function destinationForGroups(claim) {
  const groups = normalizeGroups(claim);
  return groups.some((g) => ADMIN_GROUPS.includes(g)) ? 'admin' : 'portal';
}

export function destinationUrl(dest) {
  return dest === 'admin'
    ? 'https://admin.atlantacreativeexchange.com/'
    : 'https://portal.atlantacreativeexchange.com/';
}

export function shouldUseSharedCookies(hostname) {
  if (typeof hostname !== 'string') return false;
  const h = hostname.toLowerCase();
  return h === 'atlantacreativeexchange.com' || h.endsWith('.atlantacreativeexchange.com');
}

export function nextFocusIndex(current, count, shift) {
  if (!(count >= 1)) return 0;
  if (!Number.isInteger(current) || current < 0 || current >= count) {
    return shift ? count - 1 : 0;
  }
  return shift ? (current - 1 + count) % count : (current + 1) % count;
}

export function toggleState(visible) {
  return visible
    ? { type: 'text', label: 'Hide password', icon: 'eye-off' }
    : { type: 'password', label: 'Show password', icon: 'eye' };
}
