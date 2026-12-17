import { InputError } from './errors.ts';
import type { Ms } from './types.ts';

const HOUR = 3_600_000;
const OFFSET_BUCKET_MS = 15 * 60_000;
const MAX_OFFSET_CACHE_PER_TZ = 16_384;
const formats = new Map<string, Intl.DateTimeFormat>();
const offsetCaches = new Map<string, Map<number, number>>();

function formatFor(timezone: string): Intl.DateTimeFormat {
  let format = formats.get(timezone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch (cause) {
      throw new InputError(`unknown time zone: ${timezone}`, { cause });
    }
    formats.set(timezone, format);
  }
  return format;
}

/** How far the wall clock in `timezone` is ahead of UTC at the given instant. */
export function utcOffset(at: Ms, timezone: string): number {
  // Always validate timezone first so invalid zones throw InputError consistently.
  const format = formatFor(timezone);
  const bucket = Math.floor(at / OFFSET_BUCKET_MS);
  let tzCache = offsetCaches.get(timezone);
  if (tzCache) {
    const cached = tzCache.get(bucket);
    if (cached !== undefined) return cached;
  }
  const part: Record<string, number> = {};
  for (const { type, value } of format.formatToParts(at)) part[type] = Number(value);
  const wallClock = Date.UTC(
    part.year!,
    part.month! - 1,
    part.day!,
    part.hour!,
    part.minute!,
    part.second!,
  );
  const offset = wallClock - Math.floor(at / 1000) * 1000;
  if (!tzCache) {
    tzCache = new Map<number, number>();
    offsetCaches.set(timezone, tzCache);
  } else if (tzCache.size >= MAX_OFFSET_CACHE_PER_TZ) {
    tzCache.clear();
  }
  tzCache.set(bucket, offset);
  return offset;
}

/** 'YYYY-MM-DDTHH:mm:ss+08:00' as the wall clock in `timezone` shows it. */
export function formatLocal(at: Ms, timezone: string): string {
  const offset = utcOffset(at, timezone);
  const minutes = Math.abs(offset) / 60_000;
  const two = (n: number) => String(Math.floor(n)).padStart(2, '0');
  const wallClock = new Date(at + offset).toISOString().slice(0, 19);
  return `${wallClock}${offset < 0 ? '-' : '+'}${two(minutes / 60)}:${two(minutes % 60)}`;
}

/**
 * Reads a point in time. A date ('2026-03-01') is the start of that day in
 * `timezone`, a date-time without an offset is on that zone's wall clock, and
 * one with an offset or 'Z' is taken as written.
 */
export function parseTime(text: string, timezone: string): Ms {
  const wallClock = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$/.test(text);
  const at = Date.parse(wallClock ? `${text.length === 10 ? `${text}T00:00` : text}Z` : text);
  if (Number.isNaN(at)) throw new InputError(`not a date or a date-time: ${text}`);
  if (!wallClock) return at;
  // `at` is the wall-clock reading taken as if it were UTC: move it by the zone's offset.
  return at - utcOffset(at - utcOffset(at, timezone), timezone);
}

/** Walks [start, end) in pieces that each stay within one hour of the local day. */
export function eachLocalHour(
  start: Ms,
  end: Ms,
  timezone: string,
  visit: (date: string, hour: number, ms: number) => void,
): void {
  let at = start;
  while (at < end) {
    const offset = utcOffset(at, timezone);
    const wallClock = new Date(at + offset);
    const nextHour = (Math.floor((at + offset) / HOUR) + 1) * HOUR - offset;
    const until = Math.min(end, nextHour);
    visit(wallClock.toISOString().slice(0, 10), wallClock.getUTCHours(), until - at);
    at = until;
  }
}
