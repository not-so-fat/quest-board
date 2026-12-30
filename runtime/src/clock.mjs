// Injectable Pacific Time clock. All service dates are PT calendar
// dates. Port of src/quest_service/clock.py (ZoneInfo -> Intl).

export const PT_ZONE = 'America/Los_Angeles';

const ptFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: PT_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

// Offset of America/Los_Angeles at an instant, formatted like
// Python's isoformat() for an aware datetime: 2026-01-15T12:00:00-08:00
export function formatPT(date) {
  const parts = {};
  for (const p of ptFormatter.formatToParts(date)) parts[p.type] = p.value;
  const localAsUTC = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second),
  );
  const offsetMs = localAsUTC - Math.floor(date.getTime() / 1000) * 1000;
  const sign = offsetMs < 0 ? '-' : '+';
  const abs = Math.abs(offsetMs);
  const hh = String(Math.floor(abs / 3600000)).padStart(2, '0');
  const mm = String(Math.floor((abs % 3600000) / 60000)).padStart(2, '0');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${hh}:${mm}`;
}

function todayPT(date) {
  return formatPT(date).slice(0, 10);
}

// Epoch ms of the next Pacific-Time midnight strictly after the given
// instant (DST transitions happen at 02:00 local, so one offset
// refinement after the first guess lands on the right midnight).
// Read projections whose content depends on the PT calendar date
// (the board's check_due codes) expire at this instant.
export function nextPtMidnightMs(instant = new Date()) {
  const ms = instant instanceof Date ? instant.getTime() : Number(instant);
  const partsAt = (t) => {
    const parts = {};
    for (const p of ptFormatter.formatToParts(new Date(t))) parts[p.type] = p.value;
    return parts;
  };
  const offsetAt = (t) => {
    const p = partsAt(t);
    const wallAsUTC = Date.UTC(
      Number(p.year), Number(p.month) - 1, Number(p.day),
      Number(p.hour), Number(p.minute), Number(p.second),
    );
    return wallAsUTC - Math.floor(t / 1000) * 1000;
  };
  const here = partsAt(ms);
  const nextWallMidnight = Date.UTC(Number(here.year), Number(here.month) - 1, Number(here.day) + 1, 0, 0, 0);
  let midnight = nextWallMidnight - offsetAt(ms);
  midnight = nextWallMidnight - offsetAt(midnight);
  return midnight;
}

export class PTClock {
  now() { return new Date(); }
  nowIso() { return formatPT(this.now()); }
  todayIso() { return todayPT(this.now()); }
}

// Deterministic clock for tests: constructed from an ISO datetime.
export class FixedClock {
  constructor(iso) {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) throw new Error(`FixedClock: invalid ISO datetime ${iso}`);
    this._ms = ms;
  }
  now() { return new Date(this._ms); }
  nowIso() { return formatPT(this.now()); }
  todayIso() { return todayPT(this.now()); }
}

export function systemClock() { return new PTClock(); }

// PT calendar date (YYYY-MM-DD) of a stored timestamp, or null when
// the value carries no usable date. A date-only string is already a
// calendar date; a naive datetime is read as PT wall time; an
// offset/Z datetime is converted to PT first. Numeric values are
// epoch seconds (the parseDt convention in work.mjs).
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
// A naive datetime must be a complete, well-formed time after the
// date: YYYY-MM-DD[T ]HH:MM[:SS[.fraction]]. Anything else trailing
// the date (e.g. "2026-12-01-not-a-timestamp") is unparseable and
// yields no date, so callers treat the update as unknown.
const NAIVE_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
// Leading calendar date (and time, when present) of a zoned
// timestamp. Date.parse normalizes an impossible calendar date
// (2026-02-30 -> March 2, 2026-04-31 -> May 1) instead of failing,
// so the date components must be validated before the parse.
const ZONED_PREFIX_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:T(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/i;

function isValidCalendarDate(year, month, day) {
  // setUTCFullYear (not Date.UTC) so years 0-99 are taken literally.
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year
    && d.getUTCMonth() === month - 1
    && d.getUTCDate() === day;
}

export function ptDateOfTimestamp(value) {
  if (value == null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value * 1000);
    return Number.isNaN(d.getTime()) ? null : todayPT(d);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : todayPT(value);
  }
  let text = String(value).trim();
  if (text.endsWith(' PT')) text = text.slice(0, -3).trim();
  const dateOnly = DATE_ONLY_RE.exec(text);
  if (dateOnly) {
    const valid = isValidCalendarDate(
      Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
    return valid ? text : null;
  }
  const zoned = text.replace(/^(\d{4}-\d{2}-\d{2})[ ]/, '$1T');
  if (!TZ_SUFFIX_RE.test(zoned)) {
    // Naive datetime: its date part is the PT wall-clock date, but
    // only when the remainder is a valid time. A malformed remainder
    // must not fall back to the leading date alone.
    const naive = NAIVE_DATETIME_RE.exec(zoned);
    if (!naive) return null;
    const hour = Number(naive[4]);
    const minute = Number(naive[5]);
    const second = naive[6] === undefined ? 0 : Number(naive[6]);
    if (hour > 23 || minute > 59 || second > 59) return null;
    return ptDateOfTimestamp(zoned.slice(0, 10));
  }
  const zonedPrefix = ZONED_PREFIX_RE.exec(zoned);
  if (zonedPrefix) {
    if (!isValidCalendarDate(
      Number(zonedPrefix[1]), Number(zonedPrefix[2]), Number(zonedPrefix[3]))) {
      return null;
    }
    if (zonedPrefix[4] !== undefined) {
      const hour = Number(zonedPrefix[4]);
      const minute = Number(zonedPrefix[5]);
      const second = zonedPrefix[6] === undefined ? 0 : Number(zonedPrefix[6]);
      if (hour > 23 || minute > 59 || second > 59) return null;
    }
  }
  const ms = Date.parse(zoned);
  return Number.isNaN(ms) ? null : todayPT(new Date(ms));
}
