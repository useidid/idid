import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseClaudeCodeTranscript } from '../src/sources/claude-code.ts';
import {
  assistant,
  at,
  completedTurn,
  human,
  jsonl,
  ms,
  nothingInherited,
  text,
  toolResult,
  toolUse,
} from './helpers.ts';

type Rec = Record<string, unknown>;

const parse = (records: Rec[], subagent = false) =>
  parseClaudeCodeTranscript(jsonl(records), {
    nativeId: 's1',
    subagent,
    inheritedTurnOf: nothingInherited,
  });

test('a turn runs from a typed input to the closing reply', () => {
  const session = parse([
    human('u1', 0, 'fix the bug'),
    // One API reply split over two records that repeat the same usage.
    assistant('a1', 1, 'm1', [text('looking')], 'tool_use'),
    assistant('a2', 1, 'm1', [toolUse('t1', 'Bash', { command: 'npm test\nsecond line' })], 'tool_use'),
    toolResult('r1', 5, 't1'),
    assistant('a3', 6, 'm2', [text('fixed')], 'end_turn'),
  ]);

  assert.equal(session.turns.length, 1);
  const { toolCalls, ...turn } = session.turns[0]!;
  assert.deepEqual(turn, {
    nativeId: 'u1',
    startedAt: ms(0),
    endedAt: ms(6),
    initiator: 'human',
    initiatorRaw: 'typed',
    inputText: 'fix the bug',
    conclusionText: 'fixed',
    commentaryText: 'looking',
    status: 'completed',
    model: 'model-x',
    inputTokens: 20,
    outputTokens: 40,
    cacheReadTokens: 600,
    cacheWriteTokens: 8,
    extra: null,
  });
  assert.deepEqual(toolCalls, [
    {
      nativeId: 't1',
      name: 'Bash',
      category: 'shell',
      target: 'npm test',
      ok: true,
      startedAt: ms(1),
      endedAt: ms(5),
      approvedBy: 'auto',
      outputBytes: 2,
      errorText: null,
    },
  ]);
  assert.deepEqual(session.history, ['u1']);
  assert.deepEqual(session.records, [
    ['u1', 'u1'],
    ['a1', 'u1'],
    ['a2', 'u1'],
    ['r1', 'u1'],
    ['a3', 'u1'],
  ]);
});

test('only what the person typed starts a human turn', () => {
  const session = parse([
    human('u1', 0, 'first'),
    assistant('a1', 1, 'm1', [text('ok')], 'end_turn'),
    human('meta', 2, 'injected reminder', { isMeta: true }),
    human('summary', 3, 'summary of earlier work', { isCompactSummary: true }),
    human('tagged', 4, '<system-reminder>context</system-reminder>', { origin: undefined }),
    human('notice', 5, 'background task finished', {
      origin: { kind: 'task-notification' },
      promptSource: 'system',
    }),
    assistant('a2', 6, 'm2', [text('noted')], 'end_turn'),
    human('legacy', 7, 'typed before origin was recorded', { origin: undefined, promptSource: undefined }),
  ]);

  assert.deepEqual(
    session.turns.map((turn) => [turn.nativeId, turn.initiator, turn.initiatorRaw]),
    [
      ['u1', 'human', 'typed'],
      ['notice', 'system', 'task-notification'],
      ['legacy', 'human', null],
    ],
  );
});

test('turn status follows how the turn ended', () => {
  const session = parse([
    human('u1', 0, 'interrupted by the person'),
    assistant('a1', 1, 'm1', [toolUse('t1', 'Read', { file_path: '/work/demo/a.ts' })], 'tool_use'),
    human('stop', 2, '[Request interrupted by user for tool use]', { origin: undefined }),

    human('u2', 10, 'fails on the API'),
    assistant('a2', 11, 'm2', [text('API Error: overloaded')], 'stop_sequence', { isApiErrorMessage: true }),

    human('u3', 20, 'cut short by the next input'),
    assistant('a3', 21, 'm3', [toolUse('t3', 'Read', { file_path: '/work/demo/b.ts' })], 'tool_use'),

    human('u4', 30, 'still running when the file ends'),
    assistant('a4', 31, 'm4', [toolUse('t4', 'Read', { file_path: '/work/demo/c.ts' })], 'tool_use'),
  ]);

  assert.deepEqual(
    session.turns.map((turn) => [turn.status, turn.endedAt, turn.extra]),
    [
      ['interrupted', ms(2), null],
      ['failed', ms(11), null],
      ['interrupted', ms(21), { superseded: true }],
      ['open', ms(31), null],
    ],
  );
});

test('a failed tool call keeps an excerpt, and a manual approval is recorded', () => {
  const session = parse([
    human('u1', 0, 'run it'),
    assistant('a1', 1, 'm1', [toolUse('t1', 'Bash', { command: 'make' })], 'tool_use'),
    toolResult('r1', 2, 't1', { error: true, output: 'make: *** no rule', source: 'user_temporary' }),
    assistant('a2', 3, 'm2', [toolUse('t2', 'mcp__docs__search', { q: 'x' })], 'tool_use'),
  ]);

  const [failed, unanswered] = session.turns[0]!.toolCalls;
  assert.equal(failed!.ok, false);
  assert.equal(failed!.errorText, 'make: *** no rule');
  assert.equal(failed!.approvedBy, 'human');
  assert.deepEqual(
    [unanswered!.category, unanswered!.ok, unanswered!.endedAt],
    ['mcp', null, null],
  );
});

test('a subagent transcript is made of turns started by an agent', () => {
  const records = [
    human('p1', 0, 'search the repo for usages', { origin: undefined, promptSource: undefined, isSidechain: true }),
    assistant('a1', 1, 'm1', [text('found three')], 'end_turn', { isSidechain: true }),
  ];

  const subagent = parse(records, true);
  assert.equal(subagent.kind, 'subagent');
  assert.deepEqual(
    subagent.turns.map((turn) => [turn.initiator, turn.conclusionText]),
    [['agent', 'found three']],
  );
  // The same records inside a main session file are left to the subagent's own file.
  assert.deepEqual(parse(records).turns, []);
});

test('session fields come from the records around the turns', () => {
  const session = parse([
    { type: 'ai-title', aiTitle: 'Fix the flaky test' },
    { type: 'derived-from', sessions: [{ id: 's1', via: 'compact' }, { id: 's0', via: 'fork' }] },
    human('u1', 0, 'go', { version: '2.1.0', entrypoint: 'cli', permissionMode: 'plan' }),
    assistant('a1', 1, 'm1', [text('done')], 'end_turn'),
    { type: 'system', subtype: 'turn_duration', durationMs: 1200, timestamp: at(2) },
  ]);

  assert.equal(session.title, 'Fix the flaky test');
  assert.equal(session.cwd, '/work/demo');
  assert.equal(session.gitBranch, 'main');
  assert.deepEqual(session.extra, {
    version: '2.1.0',
    entrypoint: 'cli',
    derivedFrom: [{ id: 's0', via: 'fork' }],
  });
  assert.deepEqual(session.turns[0]!.extra, { permissionMode: 'plan', turnDurationMs: 1200 });
});

test('context the client wraps around an input is not part of the input', () => {
  const reminder = '<system-reminder>\nToday is Monday.\n</system-reminder>';
  const session = parse([
    human('u1', 0, `${reminder}\nrename the module\n${reminder}`),
    human('u2', 10, '', {
      message: {
        role: 'user',
        content: [
          { type: 'text', text: reminder },
          { type: 'text', text: 'and update the docs' },
        ],
      },
    }),
    // Nothing but injected context, on a record that does not say who wrote it.
    human('u3', 20, reminder, { origin: undefined, promptSource: undefined }),
    human('u4', 30, 'keep <b>this</b> as typed'),
  ]);

  assert.deepEqual(
    session.turns.map((turn) => [turn.nativeId, turn.inputText]),
    [
      ['u1', 'rename the module'],
      ['u2', 'and update the docs'],
      ['u4', 'keep <b>this</b> as typed'],
    ],
  );
});

test('records another session already stored only add to the history', () => {
  // The first two turns were copied from another file, the second one while still running.
  const copied = [
    ...completedTurn('t1', 0, 'one'),
    human('t2-in', 10, 'two'),
    assistant('t2-a1', 11, 'm1', [toolUse('tool-a', 'Bash', { command: 'make' })], 'tool_use'),
  ];
  const storedTurnOf = (uuid: string) =>
    uuid.startsWith('t1-') ? 't1-in' : uuid.startsWith('t2-') ? 't2-in' : null;

  const session = parseClaudeCodeTranscript(
    jsonl([
      ...copied,
      // This file carries on inside the copied turn, then takes a new input.
      toolResult('own-r1', 12, 'tool-a'),
      assistant('own-a1', 13, 'm2', [toolUse('tool-b', 'Bash', { command: 'make test' })], 'tool_use'),
      toolResult('own-r2', 14, 'tool-b'),
      assistant('own-a2', 15, 'm3', [text('built and tested')], 'end_turn'),
      ...completedTurn('t3', 20, 'three'),
    ]),
    { nativeId: 's2', subagent: false, inheritedTurnOf: storedTurnOf },
  );

  assert.deepEqual(session.history, ['t1-in', 't2-in', 'own-a1', 't3-in']);
  assert.deepEqual(
    session.turns.map((turn) => [
      turn.nativeId,
      turn.initiator,
      turn.initiatorRaw,
      turn.inputText,
      turn.conclusionText,
      turn.status,
      turn.toolCalls.map((call) => call.nativeId),
    ]),
    [
      ['own-a1', 'agent', 'continuation', null, 'built and tested', 'completed', ['tool-b']],
      ['t3-in', 'human', 'typed', 'three', 'done t3', 'completed', ['t3-tool']],
    ],
  );
  // The copied reply m1 is not counted again: only m2 and m3 are.
  assert.equal(session.turns[0]!.outputTokens, 40);
  assert.deepEqual(
    session.records.map(([uuid]) => uuid),
    ['own-a1', 'own-r2', 'own-a2', 't3-in', 't3-a1', 't3-r1', 't3-a2'],
  );
});

test('a corrupt line is reported with its line number', () => {
  const lines = [...jsonl([human('u1', 0, 'go')]), '{"type":"assist'];
  assert.throws(
    () =>
      parseClaudeCodeTranscript(lines, {
        nativeId: 's1',
        subagent: false,
        inheritedTurnOf: nothingInherited,
      }),
    /line 2: invalid JSON/,
  );
});
