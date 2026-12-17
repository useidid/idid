import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InputError } from '../src/errors.ts';
import { eachLocalHour, formatLocal, parseTime, utcOffset } from '../src/time.ts';

const HOUR = 3_600_000;
const utc = (text: string) => Date.parse(text);

test('the offset of a zone follows its daylight saving time', () => {
  assert.equal(utcOffset(utc('2026-01-15T12:00:00Z'), 'Asia/Shanghai'), 8 * HOUR);
  assert.equal(utcOffset(utc('2026-01-15T12:00:00Z'), 'America/New_York'), -5 * HOUR);
  assert.equal(utcOffset(utc('2026-07-15T12:00:00Z'), 'America/New_York'), -4 * HOUR);
  assert.equal(utcOffset(utc('2026-01-15T12:00:00Z'), 'Asia/Kolkata'), 5.5 * HOUR);
});

test('an instant is shown on the wall clock of the zone, with its offset', () => {
  assert.equal(formatLocal(utc('2026-01-15T20:30:05Z'), 'Asia/Shanghai'), '2026-01-16T04:30:05+08:00');
  assert.equal(formatLocal(utc('2026-01-15T03:00:00Z'), 'America/New_York'), '2026-01-14T22:00:00-05:00');
  assert.equal(formatLocal(utc('2026-01-15T00:00:00Z'), 'Asia/Kolkata'), '2026-01-15T05:30:00+05:30');
});

test('a date is the start of that day in the zone', () => {
  assert.equal(parseTime('2026-03-01', 'Asia/Shanghai'), utc('2026-02-28T16:00:00Z'));
  assert.equal(parseTime('2026-03-01', 'America/New_York'), utc('2026-03-01T05:00:00Z'));
  // The day after the clocks went forward in New York.
  assert.equal(parseTime('2026-03-09', 'America/New_York'), utc('2026-03-09T04:00:00Z'));
});

test('a date-time is on the wall clock of the zone unless it carries its own offset', () => {
  assert.equal(parseTime('2026-03-01T09:30', 'Asia/Shanghai'), utc('2026-03-01T01:30:00Z'));
  assert.equal(parseTime('2026-03-01T09:30:15', 'Asia/Shanghai'), utc('2026-03-01T01:30:15Z'));
  assert.equal(parseTime('2026-03-01T09:30:00Z', 'Asia/Shanghai'), utc('2026-03-01T09:30:00Z'));
  assert.equal(parseTime('2026-03-01T09:30:00-05:00', 'Asia/Shanghai'), utc('2026-03-01T14:30:00Z'));
});

test('what is not a time, and a zone that does not exist, are reported to the caller', () => {
  assert.throws(() => parseTime('last week', 'Asia/Shanghai'), InputError);
  assert.throws(() => parseTime('2026-03-01', 'Mars/Olympus'), /unknown time zone: Mars\/Olympus/);
});

test('a stretch of time is cut at every local hour and day', () => {
  const pieces: [string, number, number][] = [];
  // 23:40 on Jan 15 to 01:10 on Jan 16 in Shanghai.
  eachLocalHour(utc('2026-01-15T15:40:00Z'), utc('2026-01-15T17:10:00Z'), 'Asia/Shanghai', (date, hour, ms) =>
    pieces.push([date, hour, ms / 60_000]),
  );
  assert.deepEqual(pieces, [
    ['2026-01-15', 23, 20],
    ['2026-01-16', 0, 60],
    ['2026-01-16', 1, 10],
  ]);
});

test('hours are those of the zone even when it is half an hour off', () => {
  const pieces: [string, number, number][] = [];
  // 10:15 to 11:15 in Kolkata.
  eachLocalHour(utc('2026-01-15T04:45:00Z'), utc('2026-01-15T05:45:00Z'), 'Asia/Kolkata', (date, hour, ms) =>
    pieces.push([date, hour, ms / 60_000]),
  );
  assert.deepEqual(pieces, [
    ['2026-01-15', 10, 45],
    ['2026-01-15', 11, 15],
  ]);
});

test('utcOffset cache stays exact across DST transitions, 30/45-min zones, and throws on invalid zones', () => {
  // Warm and query repeatedly across America/New_York spring-forward (2026-03-08 07:00 UTC)
  // and fall-back (2026-11-01 06:00 UTC) boundaries.
  for (let pass = 0; pass < 2; pass += 1) {
    assert.equal(utcOffset(utc('2026-03-08T06:45:00Z'), 'America/New_York'), -5 * HOUR);
    assert.equal(utcOffset(utc('2026-03-08T06:59:59Z'), 'America/New_York'), -5 * HOUR);
    assert.equal(utcOffset(utc('2026-03-08T07:00:00Z'), 'America/New_York'), -4 * HOUR);
    assert.equal(utcOffset(utc('2026-03-08T07:14:59Z'), 'America/New_York'), -4 * HOUR);

    assert.equal(utcOffset(utc('2026-11-01T05:45:00Z'), 'America/New_York'), -4 * HOUR);
    assert.equal(utcOffset(utc('2026-11-01T05:59:59Z'), 'America/New_York'), -4 * HOUR);
    assert.equal(utcOffset(utc('2026-11-01T06:00:00Z'), 'America/New_York'), -5 * HOUR);
    assert.equal(utcOffset(utc('2026-11-01T06:14:59Z'), 'America/New_York'), -5 * HOUR);

    // 45-minute and 30-minute DST zones stay aligned with 15-minute buckets.
    assert.equal(utcOffset(utc('2026-01-15T12:00:00Z'), 'Asia/Kathmandu'), 5.75 * HOUR);
    // Lord Howe fall-back: 2026-04-05 02:00 LHDT (+11) -> 01:30 LHST (+10.5) at 2026-04-04T15:00:00Z
    assert.equal(utcOffset(utc('2026-04-04T14:59:59Z'), 'Australia/Lord_Howe'), 11 * HOUR);
    assert.equal(utcOffset(utc('2026-04-04T15:00:00Z'), 'Australia/Lord_Howe'), 10.5 * HOUR);
    // Lord Howe spring-forward: 2026-10-04 02:00 LHST (+10.5) -> 02:30 LHDT (+11) at 2026-10-03T15:30:00Z
    assert.equal(utcOffset(utc('2026-10-03T15:29:59Z'), 'Australia/Lord_Howe'), 10.5 * HOUR);
    assert.equal(utcOffset(utc('2026-10-03T15:30:00Z'), 'Australia/Lord_Howe'), 11 * HOUR);
  }

  assert.throws(() => utcOffset(utc('2026-01-15T12:00:00Z'), 'Invalid/Zone'), InputError);
  assert.throws(() => utcOffset(utc('2026-01-15T12:00:00Z'), 'Invalid/Zone'), /unknown time zone/);
});
