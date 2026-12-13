import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ingestSession } from '../src/ingest.ts';
import { openDatabase } from '../src/schema.ts';
import { parseClaudeCodeTranscript } from '../src/sources/claude-code.ts';
import {
  assistant,
  completedTurn,
  human,
  jsonl,
  ms,
  nothingInherited,
  rows,
  text,
  toolResult,
  toolUse,
} from './helpers.ts';

type Rec = Record<string, unknown>;

function ingest(
  db: DatabaseSync,
  nativeId: string,
  records: Rec[],
  opts: { parentId?: string; inheritedTurnOf?: (uuid: string) => string | null } = {},
) {
  const session = parseClaudeCodeTranscript(jsonl(records), {
    nativeId,
    subagent: opts.parentId !== undefined,
    inheritedTurnOf: opts.inheritedTurnOf ?? nothingInherited,
  });
  return ingestSession(db, { host: 'local', session, parentId: opts.parentId ?? null, repoUrl: null, statsOnly: false });
}

test('stores a session, the turns it owns and its history', () => {
  const db = openDatabase(':memory:');
  const result = ingest(db, 'A', [...completedTurn('t1', 0, 'one'), ...completedTurn('t2', 10, 'two')]);

  assert.deepEqual(result, { sessionId: 'claude-code:A', ownTurns: 2, inheritedTurns: 0 });
  assert.deepEqual(rows(db, 'SELECT id, kind, parent_id, cwd FROM sessions'), [
    { id: 'claude-code:A', kind: 'main', parent_id: null, cwd: '/work/demo' },
  ]);
  assert.deepEqual(rows(db, 'SELECT id, session_id, idx, input_text FROM turns ORDER BY idx'), [
    { id: 'claude-code:t1-in', session_id: 'claude-code:A', idx: 0, input_text: 'one' },
    { id: 'claude-code:t2-in', session_id: 'claude-code:A', idx: 1, input_text: 'two' },
  ]);
  assert.deepEqual(rows(db, 'SELECT session_id, idx, turn_id FROM session_turns'), [
    { session_id: 'claude-code:A', idx: 0, turn_id: 'claude-code:t1-in' },
    { session_id: 'claude-code:A', idx: 1, turn_id: 'claude-code:t2-in' },
  ]);
  assert.deepEqual(rows(db, 'SELECT id, turn_id, target, ok FROM tool_calls ORDER BY id'), [
    { id: 'claude-code:t1-tool', turn_id: 'claude-code:t1-in', target: '/work/demo/a.ts', ok: 1 },
    { id: 'claude-code:t2-tool', turn_id: 'claude-code:t2-in', target: '/work/demo/a.ts', ok: 1 },
  ]);
});

test('a session forked from another lists the inherited turns without owning them', () => {
  const db = openDatabase(':memory:');
  ingest(db, 'A', [...completedTurn('t1', 0, 'one'), ...completedTurn('t2', 10, 'two')]);

  // B's file starts with a copy of A's first turn.
  const copyOfA = (uuid: string) => (uuid.startsWith('t1-') ? 't1-in' : null);
  const onlyTheCopy = ingest(db, 'B', completedTurn('t1', 0, 'one'), { inheritedTurnOf: copyOfA });
  assert.deepEqual(onlyTheCopy, { sessionId: 'claude-code:B', ownTurns: 0, inheritedTurns: 1 });
  assert.deepEqual(rows(db, 'SELECT id FROM sessions'), [{ id: 'claude-code:A' }]);

  const grown = ingest(
    db,
    'B',
    [...completedTurn('t1', 0, 'one'), ...completedTurn('t3', 20, 'three')],
    { inheritedTurnOf: copyOfA },
  );
  assert.deepEqual(grown, { sessionId: 'claude-code:B', ownTurns: 1, inheritedTurns: 1 });
  assert.deepEqual(rows(db, "SELECT parent_id FROM sessions WHERE id = 'claude-code:B'"), [
    { parent_id: 'claude-code:A' },
  ]);
  assert.deepEqual(
    rows(
      db,
      `SELECT st.idx, st.turn_id, t.session_id AS owner
         FROM session_turns st JOIN turns t ON t.id = st.turn_id
        WHERE st.session_id = 'claude-code:B' ORDER BY st.idx`,
    ),
    [
      { idx: 0, turn_id: 'claude-code:t1-in', owner: 'claude-code:A' },
      { idx: 1, turn_id: 'claude-code:t3-in', owner: 'claude-code:B' },
    ],
  );
  assert.equal(rows(db, 'SELECT id FROM turns').length, 3);
});

test('a turn that was still running is completed by a later ingest', () => {
  const db = openDatabase(':memory:');
  const running = [
    ...completedTurn('t1', 0, 'first'),
    human('u2', 10, 'build it'),
    assistant('a1', 11, 'm1', [toolUse('tool-1', 'Bash', { command: 'make' })], 'tool_use'),
  ];
  ingest(db, 'A', running);
  assert.deepEqual(rows(db, 'SELECT status, ended_at, conclusion_text FROM turns WHERE idx = 1'), [
    { status: 'open', ended_at: ms(11), conclusion_text: null },
  ]);
  assert.deepEqual(rows(db, "SELECT ok, ended_at FROM tool_calls WHERE id = 'claude-code:tool-1'"), [
    { ok: null, ended_at: null },
  ]);

  const everything = () => ({
    turns: rows(db, 'SELECT * FROM turns ORDER BY idx'),
    calls: rows(db, 'SELECT * FROM tool_calls ORDER BY id'),
    history: rows(db, 'SELECT * FROM session_turns ORDER BY idx'),
  });
  ingest(db, 'A', [
    ...running,
    toolResult('r1', 15, 'tool-1'),
    assistant('a2', 16, 'm2', [text('built')], 'end_turn'),
    ...completedTurn('t3', 20, 'third'),
  ]);
  const complete = everything();
  assert.deepEqual(
    complete.turns.map((turn) => [turn.status, turn.ended_at, turn.conclusion_text]),
    [
      ['completed', ms(3), 'done t1'],
      ['completed', ms(16), 'built'],
      ['completed', ms(23), 'done t3'],
    ],
  );
  assert.deepEqual(
    complete.calls.map((call) => [call.id, call.ok]),
    [
      ['claude-code:t1-tool', 1],
      ['claude-code:t3-tool', 1],
      ['claude-code:tool-1', 1],
    ],
  );
  assert.equal(complete.history.length, 3);

  // An older, shorter copy of the same transcript arrives afterwards: nothing goes backwards.
  ingest(db, 'A', running);
  assert.deepEqual(everything(), complete);
});

test('a subagent session keeps the parent it was first found under', () => {
  const db = openDatabase(':memory:');
  const transcript = [
    human('p1', 0, 'look around', { origin: undefined, promptSource: undefined, isSidechain: true }),
    assistant('a1', 1, 'm1', [text('nothing unusual')], 'end_turn', { isSidechain: true }),
  ];
  ingest(db, 'agent-1', transcript, { parentId: 'claude-code:A' });
  // The same transcript, copied into a forked session's directory.
  ingest(db, 'agent-1', transcript, { parentId: 'claude-code:B' });

  assert.deepEqual(rows(db, 'SELECT id, kind, parent_id FROM sessions'), [
    { id: 'claude-code:agent-1', kind: 'subagent', parent_id: 'claude-code:A' },
  ]);
  assert.equal(rows(db, 'SELECT id FROM turns').length, 1);
});

test('secrets are redacted from every text before it is stored', () => {
  // All credentials here are made up.
  const secrets = {
    github: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    bearer: 'abc123def456ghi789',
    urlPassword: 'hunter2pass',
    flag: 's3cr3t-p4ssw0rd-value',
    privateKey: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
    apiKey: 'sk-ant-api03-abcdefghijklmnopqrstuv',
  };
  const longPath = `/work/demo/${'nested/'.repeat(40)}file.ts`;
  const db = openDatabase(':memory:');
  ingest(db, 'A', [
    { type: 'ai-title', aiTitle: `Rotate ${secrets.apiKey}` },
    human('u1', 0, `deploy with ${secrets.github}`),
    assistant('a1', 1, 'm1', [text(`calling with Authorization: Bearer ${secrets.bearer}`)], 'tool_use'),
    assistant(
      'a2',
      2,
      'm2',
      [
        // The secret starts before the point where a command is cut, and ends after it.
        toolUse('tool-1', 'Bash', { command: `deploy ${'x'.repeat(170)} --password ${secrets.flag}` }),
        toolUse('tool-2', 'Read', { file_path: longPath }),
      ],
      'tool_use',
    ),
    toolResult('r1', 3, 'tool-1', {
      error: true,
      output: `refused\n-----BEGIN PRIVATE KEY-----\n${secrets.privateKey}\n-----END PRIVATE KEY-----`,
    }),
    toolResult('r2', 4, 'tool-2'),
    assistant(
      'a3',
      5,
      'm3',
      [text(`connected to postgres://admin:${secrets.urlPassword}@db.example.com/app`)],
      'end_turn',
    ),
  ]);

  const stored = JSON.stringify([
    rows(db, 'SELECT * FROM sessions'),
    rows(db, 'SELECT * FROM turns'),
    rows(db, 'SELECT * FROM tool_calls'),
  ]);
  for (const [name, secret] of Object.entries(secrets)) {
    assert.ok(!stored.includes(secret), `the ${name} secret was stored`);
  }
  // A cut made before redaction would have left the start of the password behind.
  assert.ok(!stored.includes('s3cr3t'));

  assert.deepEqual(rows(db, 'SELECT title FROM sessions'), [{ title: 'Rotate [REDACTED:api-key]' }]);
  assert.deepEqual(rows(db, 'SELECT input_text, conclusion_text, commentary_text FROM turns'), [
    {
      input_text: 'deploy with [REDACTED:api-key]',
      conclusion_text: 'connected to postgres://admin:[REDACTED:password]@db.example.com/app',
      commentary_text: 'calling with Authorization: Bearer [REDACTED:token]',
    },
  ]);
  assert.deepEqual(rows(db, 'SELECT target, error_excerpt FROM tool_calls ORDER BY id'), [
    {
      target: `deploy ${'x'.repeat(170)} --password [REDACTED:secret]`.slice(0, 200),
      error_excerpt: 'refused\n[REDACTED:private-key]',
    },
    { target: longPath, error_excerpt: null },
  ]);
});

test('the views summarise a session and list moments the person was present', () => {
  const db = openDatabase(':memory:');
  ingest(db, 'A', [
    ...completedTurn('t1', 0, 'one'),
    human('u2', 10, 'two'),
    assistant('a2', 11, 'm2', [toolUse('tool-2', 'Read', { file_path: '/work/demo/a.ts' })], 'tool_use'),
    human('stop', 12, '[Request interrupted by user]', { origin: undefined }),
    // Cut short by the next input, which already counts as an action of its own.
    human('u3', 20, 'three'),
    assistant('a3', 21, 'm3', [toolUse('tool-3', 'Read', { file_path: '/work/demo/b.ts' })], 'tool_use'),
    human('u4', 30, 'four'),
    assistant('a4', 31, 'm4', [text('done four')], 'end_turn'),
  ]);

  assert.deepEqual(rows(db, 'SELECT * FROM session_overview'), [
    {
      session_id: 'claude-code:A',
      started_at: ms(0),
      last_active_at: ms(31),
      turn_count: 4,
      human_turn_count: 4,
      input_tokens: 50,
      output_tokens: 100,
      cache_read_tokens: 1500,
      cache_write_tokens: 20,
      first_input: 'one',
      last_input: 'four',
      last_conclusion: 'done four',
      last_status: 'completed',
      fingerprint: `claude-code:u4|${ms(31)}|completed`,
    },
  ]);
  assert.deepEqual(rows(db, 'SELECT ts, kind FROM human_actions ORDER BY ts'), [
    { ts: ms(0), kind: 'input' },
    { ts: ms(10), kind: 'input' },
    { ts: ms(12), kind: 'interrupt' },
    { ts: ms(20), kind: 'input' },
    { ts: ms(30), kind: 'input' },
  ]);
});
