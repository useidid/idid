import assert from 'node:assert/strict';
import { test } from 'node:test';
import { humanInputs, overview, readSession } from '../src/core/read.ts';
import { setTopicLinks, upsertTopic, writeAnnotation } from '../src/core/write.ts';
import { InputError } from '../src/errors.ts';
import { openDatabase } from '../src/schema.ts';
import { call, ms, seed, turn } from './helpers.ts';

const continuation = { initiator: 'agent', initiatorRaw: 'continuation', inputText: null } as const;

/**
 * A: three turns. B: forked from A after a2, carries on and then takes one input.
 * C: forked from A after a1, with no input of its own. S: a subagent of A.
 * D: another project, machine and agent, with a notification before its one input.
 */
function fixture() {
  const db = openDatabase(':memory:');
  const a = seed(
    db,
    'A',
    [
      turn('a1', 0, 60, {
        commentaryText: 'looking around',
        toolCalls: [
          call('a1-sh', 'shell'),
          call('a1-rd', 'file_read', { ok: false, approvedBy: 'human' }),
        ],
      }),
      turn('a2', 100, 200),
      turn('a3', 300, 400),
    ],
    { repoUrl: 'https://example.com/acme/demo.git', title: 'Demo work' },
  );
  const b = seed(db, 'B', [turn('b1', 500, 520, continuation), turn('b2', 600, 700)], {
    history: ['a1', 'a2', 'b1', 'b2'],
  });
  const c = seed(db, 'C', [turn('c1', 800, 810, continuation)], { history: ['a1', 'c1'] });
  const s = seed(db, 'S', [turn('s1', 110, 150, { initiator: 'agent', inputText: 'subtask' })], {
    kind: 'subagent',
    parentId: a,
  });
  const d = seed(
    db,
    'D',
    [
      turn('d0', 990, 995, { initiator: 'system', inputText: 'a job finished', conclusionText: null }),
      turn('d1', 1000, 1100),
    ],
    { cwd: '/work/other', host: 'laptop', agent: 'codex' },
  );
  return { db, a, b, c, s, d };
}

const ids = (list: { id: string }[]) => list.map((each) => each.id);

test('overview lists main sessions, latest first, and counts for each only what it owns', () => {
  const { db, a, b, c, d } = fixture();
  const { total, sessions } = overview(db);

  assert.equal(total, 4);
  assert.deepEqual(ids(sessions), [d, c, b, a]);
  assert.deepEqual(sessions[3], {
    id: a,
    agent: 'claude-code',
    host: 'local',
    kind: 'main',
    parentId: null,
    title: 'Demo work',
    project: 'https://example.com/acme/demo.git',
    gitBranch: 'main',
    startedAt: ms(0),
    lastActiveAt: ms(400),
    ownTurns: 3,
    inheritedTurns: 0,
    humanTurns: 3,
    subagents: 1,
    agentTimeMs: 260_000,
    tokens: { input: 3, output: 30, cacheRead: 300, cacheWrite: 3000 },
    firstInput: 'ask a1',
    lastInput: 'ask a3',
    lastConclusion: 'answer a3',
    lastStatus: 'completed',
    fingerprint: `claude-code:a3|${ms(400)}|completed`,
    topics: [],
    summary: null,
    outcome: null,
  });
});

test('a fork shows the turns it inherited apart from its own, which alone carry its totals', () => {
  const { db, a } = fixture();
  const [, c, b] = overview(db).sessions;

  assert.deepEqual(
    [b!.parentId, b!.ownTurns, b!.inheritedTurns, b!.humanTurns, b!.tokens.output, b!.agentTimeMs],
    [a, 2, 2, 1, 20, 120_000],
  );
  assert.equal(b!.firstInput, 'ask b2');
  assert.equal(b!.firstInputInherited, undefined);
  // C typed nothing itself: the input that opens its history is shown, and marked.
  assert.deepEqual(
    [c!.ownTurns, c!.inheritedTurns, c!.humanTurns, c!.firstInput, c!.firstInputInherited, c!.lastInput],
    [1, 1, 0, 'ask a1', true, null],
  );
});

test('overview filters by period, project, agent, machine and kind, in pages', () => {
  const { db, a, b, c, s, d } = fixture();
  const found = (opts: Parameters<typeof overview>[1]) => ids(overview(db, opts).sessions);

  assert.deepEqual(found({ from: ms(450), to: ms(750) }), [b]);
  assert.deepEqual(found({ from: ms(400) }), [d, c, b, a]);
  assert.deepEqual(found({ to: ms(500) }), [a]);
  assert.deepEqual(found({ project: 'acme/demo' }), [a]);
  assert.deepEqual(found({ project: '/work/other' }), [d]);
  assert.deepEqual(found({ agent: 'codex' }), [d]);
  assert.deepEqual(found({ host: 'local' }), [c, b, a]);
  assert.deepEqual(found({ kind: 'subagent' }), [s]);

  assert.deepEqual(found({ limit: 2 }), [d, c]);
  assert.deepEqual(found({ limit: 2, offset: 2 }), [b, a]);
  assert.equal(overview(db, { limit: 2, offset: 2 }).total, 4);
  assert.equal(overview(db, { textLimit: 3 }).sessions[3]!.firstInput, 'ask… [+3 chars]');
});

test('overview shows topics and notes, and finds sessions by topic or without one', () => {
  const { db, a, b, c, d } = fixture();
  const parent = upsertTopic(db, { name: 'Billing', source: 'user' });
  const child = upsertTopic(db, { name: 'Invoices', parentId: parent.id, source: 'model' });
  setTopicLinks(db, {
    sessions: [{ sessionId: a, links: [{ topicId: child.id }] }],
    source: 'model',
    engine: 'test',
  });
  setTopicLinks(db, {
    sessions: [{ sessionId: b, links: [{ topicId: parent.id }] }],
    source: 'user',
    engine: 'test',
  });
  const whole = { sessionId: a, startTurnId: null, endTurnId: null, engine: 'test' };
  writeAnnotation(db, { ...whole, kind: 'summary', value: { text: 'by the model' }, source: 'model' });
  writeAnnotation(db, { ...whole, kind: 'outcome', value: { state: 'done', note: 'merged' }, source: 'model' });
  writeAnnotation(db, {
    ...whole,
    startTurnId: 'claude-code:a1',
    endTurnId: 'claude-code:a1',
    kind: 'summary',
    value: { text: 'about the first turn only' },
    source: 'model',
  });

  const found = (opts: Parameters<typeof overview>[1]) => ids(overview(db, opts).sessions);
  assert.deepEqual(found({ topicId: parent.id }), [b, a]);
  assert.deepEqual(found({ topicId: child.id }), [a]);
  assert.deepEqual(found({ only: 'unlinked' }), [d, c]);
  assert.throws(() => overview(db, { topicId: 'nope' }), InputError);

  const session = overview(db, { topicId: child.id }).sessions[0]!;
  assert.deepEqual(session.topics, [{ id: child.id, name: 'Invoices' }]);
  assert.equal(session.summary, 'by the model');
  assert.deepEqual(session.outcome, { state: 'done', note: 'merged' });
});

test('human_only returns what the person typed over the whole history, marking what was inherited', () => {
  const { db, b } = fixture();
  const read = readSession(db, { sessionId: b, mode: 'human_only' });

  assert.deepEqual(read.session, {
    id: b,
    title: null,
    project: '/work/demo',
    gitBranch: 'main',
    ownTurns: 2,
    inheritedTurns: 2,
  });
  assert.deepEqual(read.turns, [
    { id: 'claude-code:a1', own: false, startedAt: ms(0), input: 'ask a1' },
    { id: 'claude-code:a2', own: false, startedAt: ms(100), input: 'ask a2' },
    { id: 'claude-code:b2', own: true, startedAt: ms(600), input: 'ask b2' },
  ]);
  assert.equal(read.nextTurnId, null);
  assert.deepEqual(ids(readSession(db, { sessionId: b, mode: 'human_only', ownOnly: true }).turns), [
    'claude-code:b2',
  ]);
});

test('dialogue returns inputs and closing replies, without the work in between', () => {
  const { db, a, b, d } = fixture();

  assert.deepEqual(readSession(db, { sessionId: a, mode: 'dialogue' }).turns[0], {
    id: 'claude-code:a1',
    own: true,
    startedAt: ms(0),
    initiator: 'human',
    status: 'completed',
    input: 'ask a1',
    conclusion: 'answer a1',
  });
  // A turn the agent started is kept for its reply; a notification that got none is left out.
  assert.deepEqual(
    readSession(db, { sessionId: b, mode: 'dialogue' }).turns.map((each) => [each.id, each.input]),
    [
      ['claude-code:a1', 'ask a1'],
      ['claude-code:a2', 'ask a2'],
      ['claude-code:b1', null],
      ['claude-code:b2', 'ask b2'],
    ],
  );
  assert.deepEqual(ids(readSession(db, { sessionId: d, mode: 'dialogue' }).turns), ['codex:d1']);
});

test('a span cuts a stretch out of the history, inherited turns included', () => {
  const { db, a, b } = fixture();
  const cut = (sessionId: string, startTurnId?: string, endTurnId?: string) =>
    ids(readSession(db, { sessionId, mode: 'dialogue', startTurnId, endTurnId }).turns);

  assert.deepEqual(cut(a, 'claude-code:a2', 'claude-code:a2'), ['claude-code:a2']);
  assert.deepEqual(cut(a, 'claude-code:a2'), ['claude-code:a2', 'claude-code:a3']);
  assert.deepEqual(cut(a, undefined, 'claude-code:a2'), ['claude-code:a1', 'claude-code:a2']);
  assert.deepEqual(cut(b, 'claude-code:a2', 'claude-code:b1'), ['claude-code:a2', 'claude-code:b1']);
});

test('full_progress returns every turn with its replies and a summary of its tool calls', () => {
  const { db, a, d } = fixture();
  const [first, second] = readSession(db, { sessionId: a, mode: 'full_progress' }).turns;

  assert.deepEqual(first, {
    id: 'claude-code:a1',
    own: true,
    startedAt: ms(0),
    endedAt: ms(60),
    initiator: 'human',
    status: 'completed',
    input: 'ask a1',
    conclusion: 'answer a1',
    commentary: 'looking around',
    tools: {
      total: 2,
      failed: 1,
      approvedByHuman: 1,
      byCategory: { file_read: 1, shell: 1 },
      calls: [
        { name: 'file_read', target: 'target of a1-rd', ok: false },
        { name: 'shell', target: 'target of a1-sh', ok: true },
      ],
    },
  });
  assert.deepEqual(second!.tools, { total: 0, failed: 0, approvedByHuman: 0, byCategory: {}, calls: [] });
  assert.deepEqual(ids(readSession(db, { sessionId: d, mode: 'full_progress' }).turns), [
    'codex:d0',
    'codex:d1',
  ]);

  const short = readSession(db, { sessionId: a, mode: 'full_progress', toolLimit: 1, textLimit: 5 }).turns[0]!;
  assert.deepEqual(short.tools!.calls, [{ name: 'file_read', target: 'target of a1-rd', ok: false }]);
  assert.equal(short.tools!.notListed, 1);
  assert.equal(short.commentary, 'looki… [+9 chars]');
});

test('a read stops at its budget and says where to go on', () => {
  const { db, a } = fixture();
  // The budget is in characters of JSON. The three turns of A take the same number each: room for two.
  const all = readSession(db, { sessionId: a, mode: 'dialogue' }).turns;
  const budget = 2 * JSON.stringify(all[0]).length;
  const first = readSession(db, { sessionId: a, mode: 'dialogue', budget });
  assert.deepEqual(ids(first.turns), ['claude-code:a1', 'claude-code:a2']);
  assert.equal(first.nextTurnId, 'claude-code:a3');

  const rest = readSession(db, { sessionId: a, mode: 'dialogue', budget, startTurnId: first.nextTurnId });
  assert.deepEqual(ids(rest.turns), ['claude-code:a3']);
  assert.equal(rest.nextTurnId, null);

  // A turn larger than the budget is still returned.
  const tight = readSession(db, { sessionId: a, mode: 'dialogue', budget: 1 });
  assert.deepEqual([ids(tight.turns), tight.nextTurnId], [['claude-code:a1'], 'claude-code:a2']);
});

test('a span that does not fit its session is refused', () => {
  const { db, b } = fixture();
  const read = (sessionId: string, startTurnId?: string, endTurnId?: string) => () =>
    readSession(db, { sessionId, mode: 'dialogue', startTurnId, endTurnId });

  assert.throws(read('claude-code:nope'), new InputError('session not found: claude-code:nope'));
  // a3 came after B was forked: it is no part of B.
  assert.throws(
    read(b, 'claude-code:a3'),
    new InputError(`turn claude-code:a3 is not part of session ${b}`),
  );
  assert.throws(read(b, 'claude-code:b1', 'claude-code:a1'), /ends \(claude-code:a1\) before it starts/);
});

test('inputs across sessions are listed once each, however many forks share them', () => {
  const { db, a, b, d } = fixture();
  const all = humanInputs(db);

  assert.equal(all.total, 5);
  assert.deepEqual(
    all.inputs.map((each) => [each.sessionId, each.input]),
    [
      [a, 'ask a1'],
      [a, 'ask a2'],
      [a, 'ask a3'],
      [b, 'ask b2'],
      [d, 'ask d1'],
    ],
  );
  assert.deepEqual(all.inputs[0], {
    turnId: 'claude-code:a1',
    sessionId: a,
    title: 'Demo work',
    project: 'https://example.com/acme/demo.git',
    startedAt: ms(0),
    input: 'ask a1',
  });

  const inputs = (opts: Parameters<typeof humanInputs>[1]) =>
    humanInputs(db, opts).inputs.map((each) => each.input);
  assert.deepEqual(inputs({ from: ms(100), to: ms(600) }), ['ask a2', 'ask a3']);
  assert.deepEqual(inputs({ project: '/work/other' }), ['ask d1']);
  assert.deepEqual(inputs({ limit: 2, offset: 3 }), ['ask b2', 'ask d1']);
  assert.deepEqual(inputs({ textLimit: 3, limit: 1 }), ['ask… [+3 chars]']);
  // A budget ends the page early: the caller goes on from the number of inputs it got.
  const budget = 2 * JSON.stringify(all.inputs[0]).length;
  assert.deepEqual(inputs({ budget }), ['ask a1', 'ask a2']);
  assert.deepEqual(inputs({ budget: 1 }), ['ask a1']);
  assert.deepEqual(inputs({ budget, offset: 2 }), ['ask a3', 'ask b2']);
});
