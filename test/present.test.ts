import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stats } from '../src/core/stats.ts';
import { formatDuration, present, statsText } from '../src/present.ts';
import { openDatabase } from '../src/schema.ts';
import { call, ms, seed, turn } from './helpers.ts';

test('durations read as hours and minutes', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(90_000), '2m');
  assert.equal(formatDuration(59 * 60_000), '59m');
  assert.equal(formatDuration(3 * 3_600_000 + 5 * 60_000), '3h 05m');
  assert.equal(formatDuration(100 * 3_600_000), '100h 00m');
});

test('a result is shaped for a reader: local times, plain durations, no empty fields', () => {
  const shaped = present(
    {
      from: ms(0),
      startedAt: ms(3600),
      endedAt: null,
      agentTimeMs: 5_400_000,
      focus: { timeMs: 600_000, presenceGapMinutes: 10 },
      sessions: [{ id: 's', lastActiveAt: ms(60), title: null, tokens: { input: 0 }, format: 'x' }],
      to: 'kept as text',
    },
    'Asia/Shanghai',
  );
  assert.deepEqual(shaped, {
    from: '2026-01-01T08:00:00+08:00',
    startedAt: '2026-01-01T09:00:00+08:00',
    agentTime: '1h 30m',
    focus: { time: '10m', presenceGapMinutes: 10 },
    sessions: [{ id: 's', lastActiveAt: '2026-01-01T08:01:00+08:00', tokens: { input: 0 }, format: 'x' }],
    to: 'kept as text',
  });
});

test('stats print as a page of plain text', () => {
  const db = openDatabase(':memory:');
  const work = call('c1', 'shell', { startedAt: ms(1500), endedAt: ms(1800) });
  seed(db, 'A', [turn('a1', 0, 3600, { toolCalls: [work] }), turn('a2', 300, 360)], {
    repoUrl: 'https://example.com/acme/demo.git',
  });
  const page = statsText(stats(db, { from: ms(0), to: ms(86_400), timezone: 'UTC' }));

  assert.match(page, /^2026-01-01 00:00 to 2026-01-02 00:00 \(UTC\)$/m);
  assert.match(page, /^sessions      1 main, 0 subagent, 0 automatic review$/m);
  assert.match(page, /^turns         2 in main sessions, of which 2 started by you \(and 0 of subagents and reviews\)$/m);
  assert.match(page, /^tool calls    1, of which 0 failed and 0 approved by you$/m);
  // The hour-long turn counts 10 minutes up to the call, its 5 minutes, and 10 of the 30 after it.
  assert.match(page, /^agent time    26m  \(turns of main sessions; stretches of more than 10 min with nothing happening are cut: 1h 01m without the cut\)$/m);
  assert.match(page, /^focus time    5m  \(estimate: pauses of at most 10 min between your 2 inputs and interrupts\)$/m);
  assert.match(page, /^ +5m +100% +26m +1 +2 +2 +20 +https:\/\/example\.com\/acme\/demo\.git$/m);
  assert.match(page, /^ +5m +100% +26m +2 +2 +\(no topic\)$/m);
  assert.match(page, /^  2026-01-01 +5m +26m +2 +2 +█+$/m);
  assert.match(page, /^    00 +5m +2 +█+$/m);
});
