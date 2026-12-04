// Pure slot math for ACE call booking. No AWS calls. All schedule input is
// Eastern wall-clock time (America/New_York); all stored/returned instants are
// UTC ISO strings, so DST is handled by converting each slot individually.
export const TZ = 'America/New_York';
export const CALL_MIN = 30;
export const BUFFER_MIN = 5;
export const STEP_MIN = CALL_MIN + BUFFER_MIN; // spacing of generated slots
const MIN = 60000;

const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', weekday: 'short',
});
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Eastern wall-clock parts for a UTC instant (ms). */
export function etParts(ms) {
  const p = {};
  for (const x of fmt.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, wd: WEEKDAYS[p.weekday] };
}
function offsetMin(ms) { // ET minus UTC, in minutes (negative)
  const p = etParts(ms);
  return (Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) - Math.floor(ms / MIN) * MIN) / MIN;
}
/** Eastern wall-clock -> UTC ms, or null if that wall time does not exist (spring-forward gap). */
export function zonedToUtc(y, m, d, h, min) {
  const wall = Date.UTC(y, m - 1, d, h, min);
  const guess = wall - offsetMin(wall) * MIN;
  const utc = wall - offsetMin(guess) * MIN;
  const p = etParts(utc);
  return p.y === y && p.m === m && p.d === d && p.h === h && p.min === min ? utc : null;
}
export const dateKey = (p) => `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
export const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const hm = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };

/** The 5-minute cells a call occupies (call + trailing buffer). Used as lock keys. */
export function cellsFor(startMs) {
  const out = [];
  for (let t = startMs; t < startMs + STEP_MIN * MIN; t += 5 * MIN) out.push(iso(t));
  return out;
}

/**
 * Every candidate slot in the horizon with a status: open | blocked | booked.
 * template: { weekly: { "0".."6": [{start:"09:00", end:"12:00"}] } }  (0 = Sunday)
 * extras: UTC ISO starts the owner added by hand.
 * blockedSlots: Set of UTC ISO starts; blockedDays: Set of 'YYYY-MM-DD' (Eastern).
 * lockedCells: Set of ISO 5-minute cells already taken by bookings.
 */
export function candidateSlots({ template, now = Date.now(), days = 7, minNoticeMin = 120, noticeMode = 'hours',
  extras = [], blockedSlots = new Set(), blockedDays = new Set(), lockedCells = new Set() }) {
  const today = etParts(now);
  // 'nextDay': no same-day bookings; slots open at 00:00 Eastern tomorrow (calendar day, not +24h).
  // 'hours': now + minNoticeMin.
  const nextDay = noticeMode === 'nextDay';
  const first = nextDay ? 1 : 0;
  const dayStart = (n) => { // 00:00 Eastern, n calendar days after today (Date.UTC normalises month overflow)
    const dt = new Date(Date.UTC(today.y, today.m - 1, today.d + n));
    return zonedToUtc(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), 0, 0);
  };
  const cutoff = nextDay ? dayStart(1) : now + minNoticeMin * MIN;
  const byStart = new Map();
  const add = (ms, dayKey) => {
    const start = iso(ms);
    if (byStart.has(start) || ms < cutoff) return;
    let status = 'open';
    if (cellsFor(ms).some((c) => lockedCells.has(c))) status = 'booked';
    else if (blockedSlots.has(start) || blockedDays.has(dayKey)) status = 'blocked';
    byStart.set(start, { start, end: iso(ms + CALL_MIN * MIN), status });
  };
  for (let i = first; i < first + days; i++) {
    const dt = new Date(Date.UTC(today.y, today.m - 1, today.d + i));
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate(), wd = dt.getUTCDay();
    const key = dateKey({ y, m, d });
    for (const w of (template?.weekly?.[String(wd)] || [])) {
      const from = hm(w.start), to = hm(w.end);
      for (let t = from; t + CALL_MIN <= to; t += STEP_MIN) {
        const ms = zonedToUtc(y, m, d, Math.floor(t / 60), t % 60);
        if (ms !== null) add(ms, key);
      }
    }
  }
  const horizonEnd = dayStart(first + days) ?? now + (first + days) * 86400000;
  for (const s of extras) {
    const ms = Date.parse(s);
    if (!Number.isNaN(ms) && ms < horizonEnd) add(ms, dateKey(etParts(ms)));
  }
  return [...byStart.values()].sort((a, b) => a.start.localeCompare(b.start));
}
export const openSlots = (opts) => candidateSlots(opts).filter((s) => s.status === 'open');

export const DEFAULT_TEMPLATE = {
  weekly: {
    '1': [{ start: '10:00', end: '16:00' }], '2': [{ start: '10:00', end: '16:00' }],
    '3': [{ start: '10:00', end: '16:00' }], '4': [{ start: '10:00', end: '16:00' }],
    '5': [{ start: '10:00', end: '14:00' }],
  },
  openDays: 7,
  noticeMode: 'nextDay',
  minNoticeMin: 120, // used only when noticeMode is 'hours'
};

/** Validate and normalise an owner-supplied config. Throws Error(message) on bad input. */
export function normalizeConfig(c) {
  const weekly = {};
  for (let wd = 0; wd < 7; wd++) {
    const wins = (c?.weekly?.[String(wd)] || []);
    if (!Array.isArray(wins) || wins.length > 6) throw new Error('Too many windows for a day');
    const clean = wins.map((w) => {
      if (!/^\d{2}:\d{2}$/.test(w?.start) || !/^\d{2}:\d{2}$/.test(w?.end)) throw new Error('Times must be HH:MM');
      if (hm(w.start) >= hm(w.end) || hm(w.end) > 24 * 60 || hm(w.start) > 23 * 60 + 59) throw new Error('Window end must be after start');
      return { start: w.start, end: w.end };
    });
    if (clean.length) weekly[String(wd)] = clean;
  }
  const openDays = Number(c?.openDays) === 14 ? 14 : 7;
  // Backward compatible: a stored config without noticeMode keeps its numeric notice (minNoticeMin, or
  // legacy minNoticeHours) as 'hours'. Only a config with no notice value at all gets the 'nextDay' default.
  const legacy = c?.minNoticeMin ?? (c?.minNoticeHours != null ? Number(c.minNoticeHours) * 60 : undefined);
  const noticeMode = c?.noticeMode === 'hours' || c?.noticeMode === 'nextDay' ? c.noticeMode : legacy === undefined ? 'nextDay' : 'hours';
  const minNoticeMin = Math.min(Math.max(parseInt(legacy ?? 120, 10) || 0, 0), 7 * 24 * 60);
  return { weekly, openDays, noticeMode, minNoticeMin };
}

export function labelET(startIso) {
  return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(startIso));
}
