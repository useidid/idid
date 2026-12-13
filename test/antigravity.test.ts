// Everything here is synthetic: steps are built field by field, never copied from real conversations.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../src/schema.ts';
import { parseAntigravityTranscript } from '../src/sources/antigravity.ts';
import { syncAntigravity } from '../src/sync/antigravity.ts';
import { at, ms, rows } from './helpers.ts';

type Rec = Record<string, unknown>;

const step = (index: number, seconds: number, type: string, over: Rec = {}): Rec => ({
  step_index: index,
  created_at: at(seconds),
  type,
  source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : type === 'SYSTEM_MESSAGE' ? 'SYSTEM' : 'MODEL',
  status: 'DONE',
  ...over,
});
const input = (index: number, seconds: number, content: string) => step(index, seconds, 'USER_INPUT', { content });
const planner = (index: number, seconds: number, over: Rec = {}) =>
  step(index, seconds, 'PLANNER_RESPONSE', {
    model: 'model-g',
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 900,
    ...over,
  });
const result = (index: number, seconds: number, over: Rec = {}) =>
  step(index, seconds, 'GENERIC', { content: 'output', ...over });
const tool = (name: string, args: Rec) => ({ name, args });

const lines = (steps: Rec[]) => steps.map((each) => JSON.stringify(each));
const parse = (steps: Rec[], subagent = false) =>
  parseAntigravityTranscript(lines(steps), { nativeId: 'conv', subagent });

test('a turn runs from one user input to the next, with the tools used and what was spent', () => {
  const session = parse([
    input(0, 10, 'why is the build red'),
    planner(1, 11, {
      content: 'let me look',
      thinking: 'hm',
      tool_calls: [
        tool('run_command', { CommandLine: 'npm test\necho done', WaitMsBeforeAsync: 500 }),
        tool('read_file', { Path: '/work/demo/a.ts' }),
        tool('call_mcp_tool', { ServerName: 'tracker', ToolName: 'find', Arguments: {} }),
      ],
    }),
    result(2, 12),
    result(3, 13, { status: 'ERROR', error: 'no such file', content: 'failed' }),
    result(4, 14, { status: 'RUNNING' }),
    step(5, 15, 'SYSTEM_MESSAGE', { content: 'a reminder' }),
    planner(6, 20, { tool_calls: [tool('edit_file', { Path: '/work/demo/a.ts', Target: 'a', Replacement: 'b' })] }),
    result(7, 21, { content: 'édité' }),
    step(8, 22, 'CHECKPOINT', { source: 'SYSTEM', content: 'summary', input_tokens: 5, output_tokens: 1, cache_read_tokens: 0 }),
    planner(9, 30, { content: 'a missing import; fixed' }),
    input(10, 100, 'thanks'),
  ]);

  assert.deepEqual([session.kind, session.extra, session.history], ['main', null, ['conv:0', 'conv:10']]);
  const [first, second] = session.turns;
  assert.deepEqual(
    { ...first, toolCalls: undefined },
    {
      nativeId: 'conv:0',
      startedAt: ms(10),
      endedAt: ms(30),
      initiator: 'human',
      initiatorRaw: 'USER_EXPLICIT',
      inputText: 'why is the build red',
      conclusionText: 'a missing import; fixed',
      commentaryText: 'let me look',
      status: 'completed',
      model: 'model-g',
      // Three planner responses and a checkpoint; cached input is counted apart from input.
      inputTokens: 305,
      outputTokens: 61,
      cacheReadTokens: 2700,
      cacheWriteTokens: null,
      extra: null,
      toolCalls: undefined,
    },
  );
  assert.deepEqual(
    first!.toolCalls.map((call) => [call.nativeId, call.name, call.category, call.target, call.ok, call.startedAt, call.outputBytes, call.errorText]),
    [
      ['conv:1:0', 'run_command', 'shell', 'npm test', true, ms(12), 6, null],
      ['conv:1:1', 'read_file', 'file_read', '/work/demo/a.ts', false, ms(13), 6, 'no such file'],
      // Still running when its step was logged.
      ['conv:1:2', 'mcp__tracker__find', 'mcp', null, null, ms(14), 6, null],
      ['conv:6:0', 'edit_file', 'file_edit', '/work/demo/a.ts', true, ms(21), 7, null],
    ],
  );
  // Nothing came back yet.
  assert.deepEqual([second!.status, second!.endedAt, second!.inputTokens], ['open', null, null]);
});

test('step numbers used again after going back still give every turn and call an id of its own', () => {
  const session = parse([
    input(0, 10, 'first try'),
    planner(1, 11, { tool_calls: [tool('search_web', { query: 'x' })] }),
    result(2, 12),
    // Back to the start: the same step numbers come again.
    input(0, 20, 'second try'),
    planner(1, 21, { tool_calls: [tool('search_web', { query: 'y' })] }),
    result(2, 22),
    planner(3, 23, { status: 'CANCELED' }),
    input(4, 30, 'third try'),
    step(5, 31, 'ERROR_MESSAGE', { source: 'SYSTEM', error: 'quota' }),
  ]);

  assert.deepEqual(
    session.turns.map((turn) => [turn.nativeId, turn.status, turn.toolCalls.map((call) => call.nativeId)]),
    [
      // The planner was still using tools when the next input came.
      ['conv:0', 'interrupted', ['conv:1:0']],
      ['conv:0#2', 'interrupted', ['conv:1:0#2']],
      ['conv:4', 'failed', []],
    ],
  );
});

test('a subagent is given its task without a user input; a branch starts past step 0', () => {
  const subagent = parse(
    [
      step(0, 10, 'SYSTEM_MESSAGE', { content: 'find every caller of parse()' }),
      planner(1, 11, { tool_calls: [tool('invoke_subagent', { TypeName: 'explorer', Prompt: 'deeper' })] }),
      result(2, 12),
      planner(3, 20, { content: 'three callers' }),
    ],
    true,
  );
  assert.equal(subagent.kind, 'subagent');
  assert.deepEqual(
    subagent.turns.map((turn) => [turn.nativeId, turn.initiator, turn.initiatorRaw, turn.inputText, turn.conclusionText, turn.status]),
    [['conv:0', 'agent', 'SYSTEM', 'find every caller of parse()', 'three callers', 'completed']],
  );
  assert.deepEqual(
    subagent.turns[0]!.toolCalls.map((call) => [call.category, call.target]),
    [['subagent', 'explorer']],
  );

  const branch = parse([input(466, 10, 'and on a tangent'), planner(467, 11, { content: 'sure' })]);
  assert.deepEqual(branch.extra, { firstStepIndex: 466 });
  assert.deepEqual(branch.history, ['conv:466']);
});

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/** A throwaway ~/.gemini/antigravity. */
function antigravityRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, 'brain'));
  return root;
}

function write(root: string, conversation: string, name: string, steps: Rec[], tail = '') {
  const dir = join(root, 'brain', conversation, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), lines(steps).map((line) => `${line}\n`).join('') + tail);
}

test('collects conversations, with subagents under the conversation that started them', (t) => {
  const root = antigravityRoot(t);
  // The short log cuts long texts; the full one is read where there is one.
  write(root, 'main-1', 'transcript.jsonl', [input(0, 10, 'a long ques…'), planner(1, 11, { content: 'yes' })]);
  write(root, 'main-1', 'transcript_full.jsonl', [input(0, 10, 'a long question'), planner(1, 11, { content: 'yes' })]);
  write(root, 'sub-1', 'transcript.jsonl', [step(0, 20, 'SYSTEM_MESSAGE', { content: 'dig' }), planner(1, 21, { content: 'dug' })], '{"step_index":2,"cre');
  write(root, 'branch-1', 'transcript.jsonl', [input(40, 30, 'another way'), planner(41, 31, { content: 'ok' })]);
  mkdirSync(join(root, 'brain', 'no-log-yet'));
  mkdirSync(join(root, 'brain', 'main-1', '.system_generated', 'subagents'));
  writeFileSync(
    join(root, 'brain', 'main-1', '.system_generated', 'subagents', 'x.json'),
    JSON.stringify({ conversationId: 'sub-1', spawnStepIndex: 1, state: 'DONE', subagentDescriptor: {} }),
  );
  writeFileSync(join(root, 'brain', 'main-1', '.system_generated', 'subagents', '._x.json'), 'not json');

  const db = openDatabase(':memory:');
  assert.deepEqual(syncAntigravity(db, { host: 'laptop', root, privacy: [] }), { scanned: 3, unchanged: 0, parsed: 3, ignored: 0, ownTurns: 3, failures: [] });
  assert.deepEqual(rows(db, 'SELECT id, host, kind, parent_id, title, cwd, extra FROM sessions ORDER BY id'), [
    { id: 'antigravity:branch-1', host: 'laptop', kind: 'main', parent_id: null, title: null, cwd: null, extra: '{"firstStepIndex":40}' },
    { id: 'antigravity:main-1', host: 'laptop', kind: 'main', parent_id: null, title: null, cwd: null, extra: null },
    { id: 'antigravity:sub-1', host: 'laptop', kind: 'subagent', parent_id: 'antigravity:main-1', title: null, cwd: null, extra: null },
  ]);
  assert.deepEqual(rows(db, 'SELECT id, initiator, input_text, conclusion_text FROM turns ORDER BY id'), [
    { id: 'antigravity:branch-1:40', initiator: 'human', input_text: 'another way', conclusion_text: 'ok' },
    { id: 'antigravity:main-1:0', initiator: 'human', input_text: 'a long question', conclusion_text: 'yes' },
    { id: 'antigravity:sub-1:0', initiator: 'agent', input_text: 'dig', conclusion_text: 'dug' },
  ]);

  assert.deepEqual(syncAntigravity(db, { host: 'laptop', root, privacy: [] }), { scanned: 3, unchanged: 3, parsed: 0, ignored: 0, ownTurns: 0, failures: [] });
});

test('a branch that copied the history before it does not store those turns again', (t) => {
  const root = antigravityRoot(t);
  const db = openDatabase(':memory:');
  // Both logs start at step 40 with the same two turns, then each goes its own way.
  const shared = [
    input(40, 10, 'first question'),
    planner(41, 11, { content: 'first answer' }),
    input(42, 20, 'second question'),
    planner(43, 21, { content: 'second answer' }),
  ];
  write(root, 'conv-a', 'transcript.jsonl', [...shared, input(45, 100, 'go on here'), planner(46, 101, { content: 'done' })]);
  write(root, 'conv-b', 'transcript.jsonl', [...shared, input(44, 90, 'try another way'), planner(45, 91, { content: 'ok' })]);
  // Same step and second as conv-a's own turn, but something else was typed: not a copy.
  write(root, 'conv-c', 'transcript.jsonl', [input(45, 100, 'unrelated'), planner(46, 101, { content: 'fine' })]);

  const report = syncAntigravity(db, { host: 'mac', root, privacy: [] });
  assert.deepEqual([report.parsed, report.ownTurns, report.failures.length], [3, 5, 0]);
  const stored = () =>
    rows(db, 'SELECT id, session_id, input_tokens FROM turns ORDER BY started_at, id').map((each) => Object.values(each).join(' '));
  assert.deepEqual(stored(), [
    'antigravity:conv-a:40 antigravity:conv-a 100',
    'antigravity:conv-a:42 antigravity:conv-a 100',
    'antigravity:conv-b:44 antigravity:conv-b 100',
    'antigravity:conv-a:45 antigravity:conv-a 100',
    'antigravity:conv-c:45 antigravity:conv-c 100',
  ]);
  const history = (id: string) =>
    rows(db, `SELECT turn_id FROM session_turns WHERE session_id = 'antigravity:${id}' ORDER BY idx`).map((each) => each.turn_id);
  assert.deepEqual(history('conv-b'), ['antigravity:conv-a:40', 'antigravity:conv-a:42', 'antigravity:conv-b:44']);
  assert.deepEqual(history('conv-a'), ['antigravity:conv-a:40', 'antigravity:conv-a:42', 'antigravity:conv-a:45']);
  assert.deepEqual(
    rows(db, 'SELECT id, parent_id FROM sessions ORDER BY id').map((each) => [each.id, each.parent_id]),
    [['antigravity:conv-a', null], ['antigravity:conv-b', 'antigravity:conv-a'], ['antigravity:conv-c', null]],
  );

  // Either log growing changes nothing about who holds the shared turns.
  write(root, 'conv-a', 'transcript.jsonl', [...shared, input(45, 100, 'go on here'), planner(46, 101, { content: 'done' }), input(47, 200, 'more'), planner(48, 201, { content: 'more done' })]);
  write(root, 'conv-b', 'transcript.jsonl', [...shared, input(44, 90, 'try another way'), planner(45, 91, { content: 'ok' }), input(46, 300, 'and more'), planner(47, 301, { content: 'ok again' })]);
  const again = syncAntigravity(db, { host: 'mac', root, privacy: [] });
  assert.deepEqual([again.parsed, again.unchanged, again.failures.length], [2, 1, 0]);
  assert.equal(stored().length, 7);
  assert.deepEqual(history('conv-b'), ['antigravity:conv-a:40', 'antigravity:conv-a:42', 'antigravity:conv-b:44', 'antigravity:conv-b:46']);
  assert.equal(rows(db, "SELECT COUNT(*) AS n FROM turns WHERE session_id = 'antigravity:conv-b'")[0]!.n, 2);
});

test('a privacy rule on a workspace applies to the conversations the index places there', (t) => {
  const root = antigravityRoot(t);
  write(root, 'main-1', 'transcript.jsonl', [input(0, 10, 'secret question'), planner(1, 11, { content: 'a' })]);
  write(root, 'main-2', 'transcript.jsonl', [input(0, 20, 'client question'), planner(1, 21, { content: 'a' })]);
  write(root, 'main-3', 'transcript.jsonl', [input(0, 30, 'open question'), planner(1, 31, { content: 'a' })]);
  const index = new DatabaseSync(join(root, 'conversation_summaries.db'));
  index.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT);
    INSERT INTO conversation_summaries VALUES
      ('main-1', 'Vault', '["file:///work/vault/app"]'),
      ('main-2', 'Client', '["file:///work/client"]'),
      ('main-3', 'Open', '["file:///work/open"]')`);
  index.close();

  const db = openDatabase(':memory:');
  const privacy = [
    { level: 'ignore' as const, cwd: '/work/vault' },
    { level: 'stats_only' as const, cwd: '/work/client' },
  ];
  const report = syncAntigravity(db, { host: 'mac', root, privacy });
  assert.deepEqual([report.parsed, report.ignored, report.ownTurns], [3, 1, 2]);
  assert.deepEqual(
    rows(db, 'SELECT s.native_id, s.title, s.cwd, t.input_text, t.input_tokens FROM sessions s JOIN turns t ON t.session_id = s.id ORDER BY s.id'),
    [
      { native_id: 'main-2', title: null, cwd: '/work/client', input_text: null, input_tokens: 100 },
      { native_id: 'main-3', title: 'Open', cwd: '/work/open', input_text: 'open question', input_tokens: 100 },
    ],
  );
  assert.equal(syncAntigravity(db, { host: 'mac', root, privacy }).unchanged, 3);
});
test("titles and workspaces come from the app's own index, for the conversations it lists", (t) => {
  const root = antigravityRoot(t);
  write(root, 'main-1', 'transcript.jsonl', [input(0, 10, 'q'), planner(1, 11, { content: 'a' })]);
  write(root, 'main-2', 'transcript.jsonl', [input(0, 20, 'q'), planner(1, 21, { content: 'a' })]);
  write(root, 'main-3', 'transcript.jsonl', [input(0, 30, 'q'), planner(1, 31, { content: 'a' })]);
  const workspace = join(root, 'not-a-repository');
  const index = new DatabaseSync(join(root, 'conversation_summaries.db'));
  index.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT);
    INSERT INTO conversation_summaries VALUES
      ('main-1', 'Red build', '${JSON.stringify([pathToFileURL(workspace).href])}'),
      ('main-3', 'No workspace', ''),
      ('listed-but-not-collected', 'Elsewhere', '[]')`);
  index.close();

  const db = openDatabase(':memory:');
  syncAntigravity(db, { host: 'local', root, privacy: [] });

  assert.deepEqual(rows(db, 'SELECT id, title, cwd, repo_url FROM sessions ORDER BY id'), [
    { id: 'antigravity:main-1', title: 'Red build', cwd: workspace, repo_url: null },
    { id: 'antigravity:main-2', title: null, cwd: null, repo_url: null },
    { id: 'antigravity:main-3', title: 'No workspace', cwd: null, repo_url: null },
  ]);
});
