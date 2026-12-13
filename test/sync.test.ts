import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { openDatabase } from '../src/schema.ts';
import { syncClaudeCode } from '../src/sync/claude-code.ts';
import {
  assistant,
  completedTurn,
  human,
  jsonl,
  rows,
  text,
  toolResult,
  toolUse,
} from './helpers.ts';

type Rec = Record<string, unknown>;

const file = (records: Rec[]) => jsonl(records).map((line) => `${line}\n`).join('');

/** A throwaway ~/.claude with one project directory. */
function claudeRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(root, { recursive: true }));
  const project = join(root, 'projects', '-work-demo');
  mkdirSync(project, { recursive: true });
  return { root, project };
}

/** Writes a transcript last modified at `age`: files are collected oldest first. */
function write(path: string, age: number, records: Rec[]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, file(records));
  utimesSync(path, age, age);
}

const subagentTurn = (id: string, seconds: number) => [
  human(`${id}-in`, seconds, `task ${id}`, {
    origin: undefined,
    promptSource: undefined,
    isSidechain: true,
  }),
  assistant(`${id}-a1`, seconds + 1, `${id}-m1`, [text(`done ${id}`)], 'end_turn', {
    isSidechain: true,
  }),
];

const history = (db: ReturnType<typeof openDatabase>, sessionId: string) =>
  rows(
    db,
    `SELECT st.turn_id, t.session_id AS owner
       FROM session_turns st JOIN turns t ON t.id = st.turn_id
      WHERE st.session_id = '${sessionId}' ORDER BY st.idx`,
  ).map((row) => `${row.turn_id} of ${row.owner}`);

test('collects sessions and their subagents, then skips files that did not change', (t) => {
  const { root, project } = claudeRoot(t);
  write(join(project, 'S1.jsonl'), 100, completedTurn('t1', 0, 'one'));
  const subagents = join(project, 'S1', 'subagents');
  write(join(subagents, 'agent-x1.jsonl'), 100, subagentTurn('p1', 1));
  writeFileSync(
    join(subagents, 'agent-x1.meta.json'),
    JSON.stringify({ description: 'Look around', agentType: 'Explore', toolUseId: 'tool-9', spawnDepth: 1 }),
  );

  const db = openDatabase(':memory:');
  const first = syncClaudeCode(db, { host: 'laptop', root, privacy: [] });
  assert.deepEqual(first, { scanned: 2, unchanged: 0, parsed: 2, ignored: 0, ownTurns: 2, failures: [] });
  assert.deepEqual(
    rows(db, 'SELECT id, host, kind, parent_id, title, cwd FROM sessions ORDER BY kind'),
    [
      { id: 'claude-code:S1', host: 'laptop', kind: 'main', parent_id: null, title: null, cwd: '/work/demo' },
      {
        id: 'claude-code:x1',
        host: 'laptop',
        kind: 'subagent',
        parent_id: 'claude-code:S1',
        title: 'Look around',
        cwd: '/work/demo',
      },
    ],
  );

  const second = syncClaudeCode(db, { host: 'laptop', root, privacy: [] });
  assert.deepEqual(second, { scanned: 2, unchanged: 2, parsed: 0, ignored: 0, ownTurns: 0, failures: [] });
});

test('a file that grew is parsed again, ignoring a line still being written', (t) => {
  const { root, project } = claudeRoot(t);
  const path = join(project, 'S1.jsonl');
  writeFileSync(path, file(completedTurn('t1', 0, 'one')));
  const db = openDatabase(':memory:');
  syncClaudeCode(db, { host: 'local', root, privacy: [] });

  appendFileSync(path, file(completedTurn('t2', 10, 'two')) + '{"type":"assistant","uuid":"half');
  const report = syncClaudeCode(db, { host: 'local', root, privacy: [] });

  assert.equal(report.parsed, 1);
  assert.deepEqual(report.failures, []);
  assert.deepEqual(rows(db, 'SELECT id, idx FROM turns ORDER BY idx'), [
    { id: 'claude-code:t1-in', idx: 0 },
    { id: 'claude-code:t2-in', idx: 1 },
  ]);
});

test('a corrupt file is reported and retried without blocking the others', (t) => {
  const { root, project } = claudeRoot(t);
  writeFileSync(join(project, 'good.jsonl'), file(completedTurn('t1', 0, 'one')));
  writeFileSync(join(project, 'bad.jsonl'), '{"type":"user"\n' + file(completedTurn('t2', 10, 'two')));
  const db = openDatabase(':memory:');

  const first = syncClaudeCode(db, { host: 'local', root, privacy: [] });
  assert.equal(first.parsed, 1);
  assert.deepEqual(first.failures.map((failure) => failure.path), [join(project, 'bad.jsonl')]);
  assert.match(String(first.failures[0]!.error), /line 1: invalid JSON/);

  const second = syncClaudeCode(db, { host: 'local', root, privacy: [] });
  assert.deepEqual([second.unchanged, second.failures.length], [1, 1]);
});

// A is the original conversation. B copies its first two turns and then goes its own way.
const shared = [...completedTurn('t1', 0, 'one'), ...completedTurn('t2', 10, 'two')];
const sessionA = [...shared, ...completedTurn('t3', 20, 'three, only in A')];
const sessionB = [...shared, ...completedTurn('t4', 30, 'four, only in B')];

test('a fork stores only what it adds, and still knows its whole history', (t) => {
  const { root, project } = claudeRoot(t);
  write(join(project, 'A.jsonl'), 100, sessionA);
  write(join(project, 'B.jsonl'), 200, sessionB);
  const db = openDatabase(':memory:');
  syncClaudeCode(db, { host: 'local', root, privacy: [] });

  assert.deepEqual(rows(db, 'SELECT id, session_id, idx FROM turns ORDER BY started_at'), [
    { id: 'claude-code:t1-in', session_id: 'claude-code:A', idx: 0 },
    { id: 'claude-code:t2-in', session_id: 'claude-code:A', idx: 1 },
    { id: 'claude-code:t3-in', session_id: 'claude-code:A', idx: 2 },
    { id: 'claude-code:t4-in', session_id: 'claude-code:B', idx: 0 },
  ]);
  assert.deepEqual(rows(db, 'SELECT id, parent_id FROM sessions ORDER BY id'), [
    { id: 'claude-code:A', parent_id: null },
    { id: 'claude-code:B', parent_id: 'claude-code:A' },
  ]);
  assert.deepEqual(history(db, 'claude-code:B'), [
    'claude-code:t1-in of claude-code:A',
    'claude-code:t2-in of claude-code:A',
    'claude-code:t4-in of claude-code:B',
  ]);
  assert.equal(rows(db, 'SELECT id FROM tool_calls').length, 4);
  // Every reply is counted once: four turns of two replies, 20 output tokens each.
  assert.deepEqual(rows(db, 'SELECT SUM(output_tokens) AS total FROM turns'), [{ total: 160 }]);
});

test('the older file owns what two files share, and collecting again changes nothing', (t) => {
  const { root, project } = claudeRoot(t);
  write(join(project, 'A.jsonl'), 200, sessionA);
  write(join(project, 'B.jsonl'), 100, sessionB);
  const db = openDatabase(':memory:');
  syncClaudeCode(db, { host: 'local', root, privacy: [] });

  assert.deepEqual(rows(db, 'SELECT session_id, COUNT(*) AS turns FROM turns GROUP BY session_id'), [
    { session_id: 'claude-code:A', turns: 1 },
    { session_id: 'claude-code:B', turns: 3 },
  ]);
  assert.deepEqual(rows(db, 'SELECT id, parent_id FROM sessions ORDER BY id'), [
    { id: 'claude-code:A', parent_id: 'claude-code:B' },
    { id: 'claude-code:B', parent_id: null },
  ]);

  // Both files grow, and this time A is the older of the two.
  const everything = () => ({
    sessions: rows(db, 'SELECT * FROM sessions ORDER BY id'),
    turns: rows(db, 'SELECT id, session_id, idx FROM turns ORDER BY id'),
    history: rows(db, 'SELECT * FROM session_turns ORDER BY session_id, idx'),
  });
  const before = everything();
  write(join(project, 'A.jsonl'), 300, [...sessionA, { type: 'ai-title', aiTitle: 'A' }]);
  write(join(project, 'B.jsonl'), 400, [...sessionB, { type: 'ai-title', aiTitle: 'B' }]);
  assert.equal(syncClaudeCode(db, { host: 'local', root, privacy: [] }).parsed, 2);
  const after = everything();
  assert.deepEqual(after.turns, before.turns);
  assert.deepEqual(after.history, before.history);
  assert.deepEqual(
    after.sessions.map((session) => [session.id, session.parent_id, session.title]),
    [
      ['claude-code:A', 'claude-code:B', 'A'],
      ['claude-code:B', null, 'B'],
    ],
  );
});

test('a fork that carries on inside an inherited turn gets a turn of its own for that work', (t) => {
  const { root, project } = claudeRoot(t);
  const untilTheFork = [
    ...completedTurn('t1', 0, 'one'),
    human('t2-in', 10, 'build it'),
    assistant('t2-a1', 11, 't2-m1', [toolUse('tool-a', 'Bash', { command: 'make' })], 'tool_use'),
  ];
  write(join(project, 'A.jsonl'), 100, [
    ...untilTheFork,
    toolResult('t2-r1', 12, 'tool-a'),
    assistant('t2-a2', 13, 't2-m2', [text('built')], 'end_turn'),
  ]);
  write(join(project, 'B.jsonl'), 200, [
    ...untilTheFork,
    toolResult('b-r1', 20, 'tool-a'),
    assistant('b-a1', 21, 'b-m1', [toolUse('tool-b', 'Bash', { command: 'make test' })], 'tool_use'),
    toolResult('b-r2', 22, 'tool-b'),
    assistant('b-a2', 23, 'b-m2', [text('tested')], 'end_turn'),
  ]);
  const db = openDatabase(':memory:');
  syncClaudeCode(db, { host: 'local', root, privacy: [] });

  assert.deepEqual(
    rows(
      db,
      `SELECT id, session_id, initiator, initiator_raw, input_text, conclusion_text, status
         FROM turns ORDER BY started_at`,
    ).slice(1),
    [
      {
        id: 'claude-code:t2-in',
        session_id: 'claude-code:A',
        initiator: 'human',
        initiator_raw: 'typed',
        input_text: 'build it',
        conclusion_text: 'built',
        status: 'completed',
      },
      {
        id: 'claude-code:b-a1',
        session_id: 'claude-code:B',
        initiator: 'agent',
        initiator_raw: 'continuation',
        input_text: null,
        conclusion_text: 'tested',
        status: 'completed',
      },
    ],
  );
  assert.deepEqual(rows(db, 'SELECT id, turn_id, ok FROM tool_calls ORDER BY started_at').slice(1), [
    { id: 'claude-code:tool-a', turn_id: 'claude-code:t2-in', ok: 1 },
    { id: 'claude-code:tool-b', turn_id: 'claude-code:b-a1', ok: 1 },
  ]);
  assert.deepEqual(history(db, 'claude-code:B'), [
    'claude-code:t1-in of claude-code:A',
    'claude-code:t2-in of claude-code:A',
    'claude-code:b-a1 of claude-code:B',
  ]);
  assert.deepEqual(rows(db, "SELECT parent_id FROM sessions WHERE id = 'claude-code:B'"), [
    { parent_id: 'claude-code:A' },
  ]);
  // The person typed nothing in B, and no reply is counted twice.
  assert.deepEqual(
    rows(db, "SELECT human_turn_count FROM session_overview WHERE session_id = 'claude-code:B'"),
    [{ human_turn_count: 0 }],
  );
  assert.deepEqual(rows(db, 'SELECT session_id FROM human_actions ORDER BY ts'), [
    { session_id: 'claude-code:A' },
    { session_id: 'claude-code:A' },
  ]);
  assert.deepEqual(rows(db, 'SELECT SUM(output_tokens) AS total FROM turns'), [{ total: 120 }]);
});

test('a fork with nothing of its own is not a session until it grows', (t) => {
  const { root, project } = claudeRoot(t);
  write(join(project, 'A.jsonl'), 100, sessionA);
  write(join(project, 'B.jsonl'), 200, shared);
  const db = openDatabase(':memory:');

  const first = syncClaudeCode(db, { host: 'local', root, privacy: [] });
  assert.deepEqual([first.parsed, first.ownTurns], [2, 3]);
  assert.deepEqual(rows(db, 'SELECT id FROM sessions'), [{ id: 'claude-code:A' }]);

  write(join(project, 'B.jsonl'), 300, sessionB);
  const second = syncClaudeCode(db, { host: 'local', root, privacy: [] });
  assert.deepEqual([second.unchanged, second.parsed, second.ownTurns], [1, 1, 1]);
  assert.deepEqual(rows(db, "SELECT parent_id FROM sessions WHERE id = 'claude-code:B'"), [
    { parent_id: 'claude-code:A' },
  ]);
  assert.equal(history(db, 'claude-code:B').length, 3);
});

test('a subagent transcript copied into a forked session stays one session', (t) => {
  const { root, project } = claudeRoot(t);
  write(join(project, 'S1.jsonl'), 100, completedTurn('t1', 0, 'one'));
  write(join(project, 'S1', 'subagents', 'agent-x1.jsonl'), 100, [
    ...subagentTurn('p1', 1),
    ...subagentTurn('p2', 5),
  ]);
  // The fork took its copy when the subagent had only done its first task.
  write(join(project, 'S2', 'subagents', 'agent-x1.jsonl'), 200, subagentTurn('p1', 1));
  const db = openDatabase(':memory:');
  syncClaudeCode(db, { host: 'local', root, privacy: [] });

  assert.deepEqual(rows(db, "SELECT id, parent_id FROM sessions WHERE kind = 'subagent'"), [
    { id: 'claude-code:x1', parent_id: 'claude-code:S1' },
  ]);
  assert.deepEqual(history(db, 'claude-code:x1'), [
    'claude-code:p1-in of claude-code:x1',
    'claude-code:p2-in of claude-code:x1',
  ]);
});

test('a subagent belongs to the session whose tool call started it, wherever its file was copied to', (t) => {
  const { root, project } = claudeRoot(t);
  const spawning = [
    human('t1-in', 0, 'look into it'),
    assistant('t1-a1', 1, 't1-m1', [toolUse('spawn-1', 'Task', { description: 'Look around', prompt: 'go' })], 'tool_use'),
    toolResult('t1-r1', 8, 'spawn-1'),
    assistant('t1-a2', 9, 't1-m2', [text('found it')], 'end_turn'),
  ];
  write(join(project, 'S1.jsonl'), 100, spawning);
  // S2 repeats S1 and adds nothing: it is not a session. S3 is a fork with a turn of its own.
  write(join(project, 'S2.jsonl'), 200, spawning);
  write(join(project, 'S3.jsonl'), 300, [...spawning, ...completedTurn('t2', 20, 'two')]);
  // Each got a copy of the subagent's transcript. The copy collected first sits under S2.
  write(join(project, 'S2', 'subagents', 'agent-x1.jsonl'), 100, subagentTurn('p1', 2));
  write(join(project, 'S1', 'subagents', 'agent-x1.jsonl'), 200, subagentTurn('p1', 2));
  write(join(project, 'S3', 'subagents', 'agent-x1.jsonl'), 300, subagentTurn('p1', 2));
  const meta = JSON.stringify({ description: 'Look around', agentType: 'Explore', toolUseId: 'spawn-1', spawnDepth: 1 });
  writeFileSync(join(project, 'S2', 'subagents', 'agent-x1.meta.json'), meta);
  // A subagent whose meta file names no tool call keeps the session of its directory.
  write(join(project, 'S3', 'subagents', 'agent-x2.jsonl'), 300, subagentTurn('p2', 22));
  writeFileSync(join(project, 'S3', 'subagents', 'agent-x2.meta.json'), JSON.stringify({ description: 'Fork', isFork: true }));

  const db = openDatabase(':memory:');
  const report = syncClaudeCode(db, { host: 'local', root, privacy: [] });

  assert.deepEqual(report.failures, []);
  assert.deepEqual(rows(db, 'SELECT id, kind, parent_id FROM sessions ORDER BY id'), [
    { id: 'claude-code:S1', kind: 'main', parent_id: null },
    { id: 'claude-code:S3', kind: 'main', parent_id: 'claude-code:S1' },
    { id: 'claude-code:x1', kind: 'subagent', parent_id: 'claude-code:S1' },
    { id: 'claude-code:x2', kind: 'subagent', parent_id: 'claude-code:S3' },
  ]);
  assert.deepEqual(
    rows(db, 'SELECT COUNT(*) AS n FROM sessions s WHERE parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = s.parent_id)'),
    [{ n: 0 }],
  );
});

test('a privacy rule keeps a session out, or keeps only its numbers', (t) => {
  const { root, project } = claudeRoot(t);
  write(join(project, 'S1.jsonl'), 100, completedTurn('t1', 0, 'one'));
  const subagents = join(project, 'S1', 'subagents');
  write(join(subagents, 'agent-x1.jsonl'), 100, subagentTurn('p1', 1));
  writeFileSync(join(subagents, 'agent-x1.meta.json'), JSON.stringify({ description: 'Look around', toolUseId: 't1-tool' }));

  // The records carry cwd /work/demo.
  const ignored = openDatabase(':memory:');
  const rule = [{ level: 'ignore' as const, cwd: '/work' }];
  assert.deepEqual(syncClaudeCode(ignored, { host: 'local', root, privacy: rule }), {
    scanned: 2, unchanged: 0, parsed: 2, ignored: 2, ownTurns: 0, failures: [],
  });
  assert.deepEqual(rows(ignored, 'SELECT (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM turns) + (SELECT COUNT(*) FROM claude_code_records) AS n'), [{ n: 0 }]);
  // The files are not read again for nothing.
  assert.equal(syncClaudeCode(ignored, { host: 'local', root, privacy: rule }).unchanged, 2);

  const numbers = openDatabase(':memory:');
  const report = syncClaudeCode(numbers, { host: 'local', root, privacy: [{ level: 'stats_only', cwd: '/work/demo' }] });
  assert.deepEqual([report.parsed, report.ignored, report.ownTurns], [2, 0, 2]);
  assert.deepEqual(rows(numbers, 'SELECT title, cwd FROM sessions ORDER BY kind'), [
    { title: null, cwd: '/work/demo' },
    { title: null, cwd: '/work/demo' },
  ]);
  assert.deepEqual(
    rows(numbers, "SELECT input_text, conclusion_text, commentary_text, output_tokens FROM turns WHERE session_id = 'claude-code:S1'"),
    [{ input_text: null, conclusion_text: null, commentary_text: null, output_tokens: 40 }],
  );
  assert.deepEqual(rows(numbers, 'SELECT name, category, target, ok FROM tool_calls'), [
    { name: 'Read', category: 'file_read', target: null, ok: 1 },
  ]);
});
