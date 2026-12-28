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
function formatPT(date) {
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
