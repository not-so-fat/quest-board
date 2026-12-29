import { formatPT, ptDateOfTimestamp } from './clock.mjs';
import { validDateTime } from './validation.mjs';

export function normalizeAskedAt(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (validDateTime(text)) return text;
  if (!ptDateOfTimestamp(text)) return null;

  // Resolve PT wall time without relying on the server's local time zone.
  // Round-trip through LA to reject spring gaps and prefer the first fall hour.
  const wall = /^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d)(:\d\d)?)?(?: PT)?$/.exec(text);
  if (wall) {
    const local = wall[1] + 'T' + (wall[2] ?? '00:00') + (wall[3] ?? ':00');
    for (const offset of ['-07:00', '-08:00']) {
      const candidate = local + offset;
      if (formatPT(new Date(candidate)) === candidate) return candidate;
    }
    return null;
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return validDateTime(iso) ? iso : null;
}

const warned = new Set();

// Apply at both repository boundaries, including imports and old SQLite rows.
// Never mutate the caller's record or write back during a read.
export function cleanAskedAt(record) {
  if (record?.asked_at == null) return record;
  const asked_at = normalizeAskedAt(record.asked_at);
  if (asked_at === record.asked_at) return record;
  if (asked_at === null && !warned.has(record.id)) {
    warned.add(record.id);
    console.warn('Invalid asked_at on objective %s, using null', record.id);
  }
  return { ...record, asked_at };
}
