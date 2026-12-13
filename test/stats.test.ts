import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { overview } from '../src/core/read.ts';
import { stats } from '../src/core/stats.ts';
import type { StatsOptions } from '../src/core/stats.ts';
import { setTopicLinks, upsertTopic } from '../src/core/write.ts';
import { openDatabase } from '../src/schema.ts';
import { call, ms, seed, turn } from './helpers.ts';

const MIN = 60;
const minutes = (value: number) => value * 60_000;
/** Stats for the first day of the fixtures' clock, in UTC unless said otherwise. */
const day = (db: DatabaseSync, opts: Partial<StatsOptions> = {}) =>
  stats(db, { from: ms(0), to: ms(86_400), timezone: 'UTC', ...opts });

test('every turn is counted once, for the session that owns it', () => {
  const db = openDatabase(':memory:');
  const a = seed(db, 'A', [
    turn('a1', 0, 60, {
      toolCalls: [
        call('c1', 'shell'),
        call('c2', 'shell', { ok: false, approvedBy: 'human' }),
        call('c3', 'file_read'),
      ],
    }),
    turn('a2', 120, 180),
  ]);
  // B repeats A's two turns in its history. They stay A's.
  seed(db, 'B', [turn('b1', 300, 360)], { history: ['a1', 'a2', 'b1'] });
  seed(db, 'S', [turn('s1', 10, 40, { initiator: 'agent', toolCalls: [call('c4', 'search')] })], {
    kind: 'subagent',
    parentId: a,
  });

  const result = day(db);
  assert.deepEqual(result.sessions, { main: 2, subagent: 1, system: 0 });
  assert.equal(result.turns, 4);
  assert.deepEqual(result.turnsBySessionKind, { main: 3, subagent: 1, system: 0 });
  assert.equal(result.humanInputs, 3);
  assert.deepEqual(result.toolCalls, {
    total: 4,
    failed: 1,
    approvedByHuman: 1,
    byCategory: { shell: 2, file_read: 1, search: 1 },
  });
  const tokens = { input: 4, output: 40, cacheRead: 400, cacheWrite: 4000 };
  assert.deepEqual(result.tokens, tokens);
  assert.deepEqual(result.byAgent, [{ agent: 'claude-code', sessions: 3, turns: 4, tokens }]);
  // The subagent ran inside a1: its 30 seconds are not added on top.
  assert.equal(result.agent.timeMs, 180_000);
});

test('what a subagent did counts under the project of the session that sent it', () => {
  const db = openDatabase(':memory:');
  const a = seed(db, 'A', [turn('a1', 0, 60)], { cwd: '/work/a' });
  seed(db, 'S', [turn('s1', 10, 40, { initiator: 'agent' })], {
    kind: 'subagent',
    parentId: a,
    cwd: '/somewhere/else',
  });

  assert.deepEqual(
    day(db).byProject.map((each) => [each.project, each.sessions, each.turns, each.tokens.output]),
    [['/work/a', 2, 2, 20]],
  );
  assert.equal(day(db, { project: '/work/a' }).turns, 2);
  assert.equal(day(db, { project: '/somewhere' }).turns, 0);
});

test('time a turn spent waiting is cut from agent time, a long turn of many steps is not', () => {
  const db = openDatabase(':memory:');
  const at = (minute: number) => ms(minute * MIN);
  const shell = (id: string, from: number, until: number) =>
    call(id, 'shell', { startedAt: at(from), endedAt: at(until) });
  seed(db, 'A', [
    // Half an hour of work: a four-minute call every five minutes.
    turn('busy', 0, 30 * MIN, {
      toolCalls: [0, 5, 10, 15, 20, 25].map((minute, i) => shell(`b${i}`, minute, minute + 4)),
    }),
    // Two minutes of work, then three hours waiting for an answer.
    turn('waiting', 60 * MIN, 240 * MIN, { toolCalls: [shell('w1', 61, 62)] }),
    // One call that hung for two hours.
    turn('hung', 300 * MIN, 425 * MIN, { toolCalls: [shell('h1', 302, 422)] }),
  ]);

  const result = day(db);
  // busy: all 30. waiting: 1 + 1 + 10 of the 178 left. hung: 2 + 10 of the 120 + 3.
  assert.equal(result.agent.timeMs, minutes(30 + 12 + 15));
  assert.equal(result.agent.uncappedTimeMs, minutes(30 + 180 + 125));
  assert.equal(result.agent.maxIdleGapMinutes, 10);
  assert.equal(result.byDay[0]!.agentTimeMs, minutes(57));
  assert.equal(result.byProject[0]!.agentTimeMs, minutes(57));
  assert.equal(overview(db).sessions[0]!.agentTimeMs, minutes(57));

  assert.equal(
    day(db, { maxIdleGapMinutes: 60 }).agent.timeMs,
    minutes(30 + (1 + 1 + 60) + (2 + 60 + 3)),
  );
});

test('a turn waiting for a subagent that is busy counts as work, at any depth', () => {
  const db = openDatabase(':memory:');
  const at = (minute: number) => ms(minute * MIN);
  const shell = (id: string, from: number, until: number) =>
    call(id, 'shell', { startedAt: at(from), endedAt: at(until) });
  // One call hands the work to a subagent and waits 40 minutes for it.
  const main = seed(db, 'A', [
    turn('a1', 0, 45 * MIN, { toolCalls: [call('spawn', 'subagent', { startedAt: at(1), endedAt: at(41) })] }),
    // Here nobody was working: the review under this session ran during a1.
    turn('a2', 100 * MIN, 140 * MIN),
  ]);
  // The subagent works for 16 minutes, then hands on to one of its own, then both go quiet.
  const sub = seed(db, 'S', [turn('s1', 1 * MIN, 41 * MIN, { toolCalls: [0, 1, 2, 3].map((i) => shell(`s${i}`, 2 + i * 4, 5 + i * 4)) })], {
    kind: 'subagent',
    parentId: main,
  });
  seed(db, 'S2', [turn('d1', 17 * MIN, 25 * MIN, { toolCalls: [shell('d0', 18, 24)] })], { kind: 'subagent', parentId: sub });
  seed(db, 'R', [turn('r1', 3 * MIN, 4 * MIN)], { kind: 'system', parentId: main });

  const result = day(db);
  // a1: busy up to minute 25, 10 of the 16 quiet minutes after it, then 41 to 45. a2: its first 10.
  assert.equal(result.agent.timeMs, minutes(25 + 10 + 4 + 10));
  assert.equal(result.agent.uncappedTimeMs, minutes(45 + 40));
  assert.deepEqual(result.sessions, { main: 1, subagent: 2, system: 1 });
  assert.deepEqual(result.turnsBySessionKind, { main: 2, subagent: 2, system: 1 });
  assert.equal(overview(db).sessions[0]!.agentTimeMs, minutes(49));
});

test('a turn belongs to the period it started in', () => {
  const db = openDatabase(':memory:');
  seed(db, 'A', [turn('a1', 0, 60), turn('a2', 120, 180), turn('a3', 240, 300)]);

  const result = day(db, { from: ms(100), to: ms(240) });
  assert.equal(result.turns, 1);
  assert.equal(result.agent.timeMs, 60_000);
  assert.equal(result.focus.actions, 1);
});

/** A at minutes 0, 5 and 30; B, in another project, at minutes 8, 12 and 33. */
function twoSessionsAtOnce() {
  const db = openDatabase(':memory:');
  seed(db, 'A', [turn('a1', 0, 10), turn('a2', 5 * MIN, 5 * MIN + 10), turn('a3', 30 * MIN, 30 * MIN + 10)], {
    cwd: '/work/a',
  });
  seed(db, 'B', [turn('b1', 8 * MIN, 8 * MIN + 10), turn('b2', 12 * MIN, 12 * MIN + 10), turn('b3', 33 * MIN, 33 * MIN + 10)], {
    cwd: '/work/b',
  });
  return db;
}

test('focus time comes from one timeline of all sessions, not from each session added up', () => {
  const db = twoSessionsAtOnce();
  const result = day(db);

  // 0→5, 5→8, 8→12 and 30→33 count. The 18 minutes from 12 to 30 are longer than the gap allowed.
  assert.equal(result.focus.timeMs, minutes(15));
  assert.equal(result.focus.actions, 6);
  assert.equal(result.focus.presenceGapMinutes, 10);
  assert.equal(result.focus.estimated, true);
  // Each pause goes to the session of the action that ends it.
  assert.deepEqual(
    result.byProject.map((each) => [each.project, each.focusTimeMs, each.focusShare]),
    [
      ['/work/b', minutes(10), 66.7],
      ['/work/a', minutes(5), 33.3],
    ],
  );
});

test('the gap that still counts as being there can be set', () => {
  const db = twoSessionsAtOnce();
  assert.equal(day(db, { presenceGapMinutes: 20 }).focus.timeMs, minutes(33));
  assert.equal(day(db, { presenceGapMinutes: 3 }).focus.timeMs, minutes(6));
});

test('a filter narrows what is counted without changing the timeline', () => {
  const db = twoSessionsAtOnce();
  const result = day(db, { project: '/work/b' });

  // Still 5→8, 8→12 and 30→33: A's actions end the pauses before them even when A is filtered out.
  assert.equal(result.focus.timeMs, minutes(10));
  assert.equal(result.focus.actions, 3);
  assert.equal(result.turns, 3);
  assert.deepEqual(result.byProject.map((each) => each.project), ['/work/b']);
});

test('interrupting the agent shows the person was there, being cut short by a new input does not', () => {
  const db = openDatabase(':memory:');
  seed(db, 'A', [
    turn('a1', 0, 4 * MIN, { status: 'interrupted' }),
    turn('a2', 20 * MIN, 26 * MIN, { status: 'interrupted', extra: { superseded: true } }),
    turn('a3', 26 * MIN, 27 * MIN),
  ]);

  const result = day(db);
  // Input at 0, interrupt at 4, inputs at 20 and 26. The pause 20→26 has no action at its end from a2.
  assert.equal(result.focus.actions, 4);
  assert.equal(result.focus.timeMs, minutes(4 + 6));
});

test('days and hours are those of the time zone asked for', () => {
  const db = openDatabase(':memory:');
  const clock = (hour: number, minute: number) => hour * 3600 + minute * 60;
  // 23:55 on January 1 in Shanghai, running 15 minutes with a tool call in the middle;
  // then 00:03 on January 2, running 1 minute.
  seed(db, 'A', [
    turn('a1', clock(15, 55), clock(16, 10), {
      toolCalls: [call('c1', 'shell', { startedAt: ms(clock(16, 2)), endedAt: ms(clock(16, 3)) })],
    }),
    turn('a2', clock(16, 3), clock(16, 4)),
  ]);

  const result = day(db, { timezone: 'Asia/Shanghai' });
  assert.deepEqual(result.byDay, [
    { date: '2026-01-01', focusTimeMs: minutes(5), agentTimeMs: minutes(5), humanInputs: 1, turns: 1 },
    { date: '2026-01-02', focusTimeMs: minutes(3), agentTimeMs: minutes(11), humanInputs: 1, turns: 1 },
  ]);
  assert.equal(result.byHour.length, 24);
  assert.deepEqual(result.byHour[23], { hour: 23, focusTimeMs: minutes(5), humanInputs: 1 });
  assert.deepEqual(result.byHour[0], { hour: 0, focusTimeMs: minutes(3), humanInputs: 1 });
  assert.deepEqual(result.byHour[12], { hour: 12, focusTimeMs: 0, humanInputs: 0 });

  assert.deepEqual(day(db).byDay.map((each) => each.date), ['2026-01-01']);
});

test('time is shared out by topic, over the turns each link covers', () => {
  const db = openDatabase(':memory:');
  const a = seed(db, 'A', [turn('a1', 0, 60), turn('a2', 120, 180), turn('a3', 240, 300)]);
  const b = seed(db, 'B', [turn('b1', 600, 660)], { history: ['a1', 'a2', 'b1'] });
  seed(db, 'C', [turn('c1', 900, 960)]);
  const topic = (name: string, parentId?: string) => upsertTopic(db, { name, parentId, source: 'user' }).id;
  const x = topic('X');
  const y = topic('Y', x);
  const p = topic('P');
  const z = topic('Z', p);
  setTopicLinks(db, {
    sessions: [
      {
        sessionId: a,
        links: [{ topicId: x }, { topicId: y, startTurnId: 'claude-code:a2', endTurnId: 'claude-code:a3' }],
      },
      // The link covers the whole of B, but only b1 is B's to count: a1 and a2 stay with A's topics.
      { sessionId: b, links: [{ topicId: z }] },
    ],
    source: 'user',
    engine: 'test',
  });

  const result = day(db);
  // Pauses: 120 s before a2 and before a3 (X and Y, half each), 360 s before b1 (Z), 300 s before c1.
  assert.deepEqual(result.byTopic, [
    { topicId: z, name: 'Z', focusTimeMs: 360_000, focusShare: 40, agentTimeMs: 60_000, turns: 1, humanInputs: 1 },
    { topicId: null, name: null, focusTimeMs: 300_000, focusShare: 33.3, agentTimeMs: 60_000, turns: 1, humanInputs: 1 },
    { topicId: x, name: 'X', focusTimeMs: 120_000, focusShare: 13.3, agentTimeMs: 120_000, turns: 3, humanInputs: 3 },
    { topicId: y, name: 'Y', focusTimeMs: 120_000, focusShare: 13.3, agentTimeMs: 60_000, turns: 2, humanInputs: 2 },
  ]);

  assert.equal(day(db, { topicId: y }).turns, 2);
  assert.equal(day(db, { topicId: x }).turns, 3);
  // A topic stands for its subtopics too.
  assert.equal(day(db, { topicId: p }).turns, 1);
  assert.equal(day(db, { topicId: p }).focus.timeMs, 360_000);
});

test('an empty period is all zeros', () => {
  const result = day(openDatabase(':memory:'));
  assert.deepEqual(
    [result.turns, result.agent.timeMs, result.focus.timeMs, result.byDay, result.byProject, result.byTopic],
    [0, 0, 0, [], [], []],
  );
});
