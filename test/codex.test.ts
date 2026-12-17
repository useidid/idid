// Everything here is synthetic: records are built field by field, never copied from real sessions.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { openDatabase } from '../src/schema.ts';
import { parseCodexRollout } from '../src/sources/codex.ts';
import { syncCodex } from '../src/sync/codex.ts';
import { at, ms, rows } from './helpers.ts';

type Rec = Record<string, unknown>;

const P = '11111111-1111-4111-8111-111111111111';
const F = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const S = '44444444-4444-4444-8444-444444444444';
const SEGMENT = '55555555-5555-4555-8555-555555555555';

const epoch = (seconds: number) => ms(seconds) / 1000;
/** A record written `seconds` in; `rollout` numbers them. */
const record = (seconds: number, type: string, payload: Rec): Rec => ({ timestamp: at(seconds), type, payload });
const event = (seconds: number, type: string, payload: Rec) => record(seconds, 'event_msg', { type, ...payload });
const response = (seconds: number, type: string, payload: Rec) => record(seconds, 'response_item', { type, ...payload });

const meta = (id: string, over: Rec = {}) =>
  record(0, 'session_meta', {
    id,
    session_id: id,
    cwd: '/work/demo',
    originator: 'codex-tui',
    cli_version: '1.2.3',
    source: 'cli',
    thread_source: 'user',
    git: { branch: 'main', repository_url: 'https://someone@example.com/acme/demo.git' },
    ...over,
  });
const started = (turn: string, seconds: number, over: Rec = {}) =>
  event(seconds, 'task_started', { turn_id: turn, started_at: epoch(seconds), collaboration_mode_kind: 'default', ...over });
const completed = (turn: string, seconds: number, last: string | null, over: Rec = {}) =>
  event(seconds, 'task_complete', { turn_id: turn, completed_at: epoch(seconds), last_agent_message: last, ...over });
const item = (turn: string, seconds: number, body: Rec) => event(seconds, 'item_completed', { turn_id: turn, item: body });
const typed = (turn: string, seconds: number, text: string) =>
  item(turn, seconds, { type: 'UserMessage', id: `${turn}-u${seconds}`, content: [{ type: 'text', text, text_elements: [] }] });
const said = (turn: string, seconds: number, text: string, phase?: string) =>
  item(turn, seconds, { type: 'AgentMessage', id: `${turn}-a${seconds}`, content: [{ type: 'Text', text }], phase });
const usage = (turn: string, seconds: number, input: number, cached: number, cacheWrite: number, output: number) =>
  record(seconds, 'token_usage_record', {
    turn_id: turn,
    model: 'model-c',
    turn_token_usage: {
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: cacheWrite,
      output_tokens: output,
      reasoning_output_tokens: 1,
      total_tokens: input + output,
    },
  });
const by = (trigger: string, parentTurn?: string) => ({
  turn_attribution: { turn_trigger: trigger, parent_turn_id: parentTurn ?? null },
});

/** One whole turn: typed input, an answer, usage. Takes four seconds and four records after the start. */
const wholeTurn = (turn: string, seconds: number, over: Rec = by('composer')) => [
  started(turn, seconds, over),
  typed(turn, seconds, `ask ${turn}`),
  said(turn, seconds + 3, `answer ${turn}`, 'final_answer'),
  usage(turn, seconds + 3, 100, 60, 10, 20),
  completed(turn, seconds + 4, `answer ${turn}`),
];

/** Numbers the records as the source does, from `first`. */
const rollout = (records: Rec[], first = 0) =>
  records.map((each, i) => JSON.stringify({ ...each, ordinal: first + i }));

const parse = (records: Rec[], first = 0) => parseCodexRollout(rollout(records, first));

test('a turn runs from task_started to task_complete, with what was typed, said and spent', async () => {
  const parsed = await parse([
    meta(P),
    started('t1', 10, by('composer')),
    record(10, 'turn_context', { turn_id: 't1', model: 'model-b' }),
    typed('t1', 10, 'fix the build'),
    said('t1', 12, 'looking at it', 'commentary'),
    typed('t1', 14, 'and the tests'),
    usage('t1', 15, 400, 100, 0, 30),
    said('t1', 18, 'all green now', 'final_answer'),
    usage('t1', 18, 1000, 700, 50, 80),
    completed('t1', 20, 'all green now'),
  ]);

  assert.deepEqual(
    [parsed.threadId, parsed.kind, parsed.parentThreadId, parsed.cwd, parsed.gitBranch, parsed.base],
    [P, 'main', null, '/work/demo', 'main', null],
  );
  assert.deepEqual(parsed.turns, [
    {
      nativeId: 't1',
      ordinal: 1,
      startedAt: ms(10),
      endedAt: ms(20),
      initiator: 'human',
      initiatorRaw: 'composer',
      inputText: 'fix the build\n\nand the tests',
      conclusionText: 'all green now',
      commentaryText: 'looking at it',
      status: 'completed',
      model: 'model-c',
      // The last record holds the turn's total; cached and cache-writing input come out of input.
      inputTokens: 250,
      outputTokens: 80,
      cacheReadTokens: 700,
      cacheWriteTokens: 50,
      extra: null,
      toolCalls: [],
    },
  ]);
});

test('turns running at the same time are told apart by id; one is aborted, one fails, one is still open', async () => {
  const parsed = await parse([
    meta(P),
    started('t1', 10, { collaboration_mode_kind: 'plan' }),
    started('t2', 11),
    said('t1', 12, 'from the first'),
    said('t2', 13, 'from the second'),
    event(14, 'turn_aborted', { turn_id: 't2', reason: 'interrupted', completed_at: epoch(14) }),
    // No turn is named here: it goes to the newest one still running, which is t1 again.
    event(15, 'token_count', { info: { last_token_usage: { input_tokens: 50, cached_input_tokens: 20, output_tokens: 5 } } }),
    event(16, 'token_count', { info: { last_token_usage: { input_tokens: 70, cached_input_tokens: 30, output_tokens: 6 } } }),
    event(17, 'token_count', { info: null }),
    completed('t1', 18, null, { error: { message: 'overloaded', codex_error_info: 'server_overloaded' } }),
    started('t3', 20),
    typed('t3', 20, 'one more thing'),
    said('t3', 25, 'working on it', 'commentary'),
  ]);

  assert.deepEqual(
    parsed.turns.map((turn) => [turn.nativeId, turn.status, turn.endedAt, turn.conclusionText, turn.extra]),
    [
      ['t1', 'failed', ms(18), 'from the first', { mode: 'plan', error: 'server_overloaded' }],
      ['t2', 'interrupted', ms(14), 'from the second', null],
      ['t3', 'open', ms(25), 'working on it', null],
    ],
  );
  // Without usage records, the counts of each model call are added up.
  const [t1, t2] = parsed.turns;
  assert.deepEqual([t1!.inputTokens, t1!.cacheReadTokens, t1!.outputTokens], [70, 50, 11]);
  assert.deepEqual([t2!.inputTokens, t2!.cacheReadTokens, t2!.outputTokens], [null, null, null]);
});

test('a tool call is pieced together from the request, the result and what the client recorded', async () => {
  const parsed = await parse([
    meta(P),
    started('t1', 10),
    // Asked for by the model, recorded by the client under the same id.
    response(11, 'function_call', { name: 'exec_command', call_id: 'call_1', arguments: JSON.stringify({ cmd: 'npm test\necho done', workdir: '/work/demo' }) }),
    response(12, 'function_call_output', { call_id: 'call_1', output: 'Chunk ID: 1\nWall time: 1.0 seconds\nProcess running with session ID 7' }),
    item('t1', 19, { type: 'CommandExecution', id: 'call_1', command: ['/bin/zsh', '-lc', 'npm test\necho done'], status: 'failed', exit_code: 1, aggregated_output: 'boom', duration: { secs: 8, nanos: 0 } }),
    // A script: the client records each thing it ran, under ids of its own.
    response(20, 'custom_tool_call', { name: 'exec', call_id: 'call_2', input: 'await tools.run()', status: 'completed' }),
    item('t1', 23, { type: 'CommandExecution', id: 'exec-a', command: ['git', 'status'], status: 'completed', exit_code: 0, aggregated_output: 'clean', duration: { secs: 2, nanos: 500_000_000 } }),
    item('t1', 24, { type: 'FileChange', id: 'exec-b', changes: { '/work/demo/a.ts': { type: 'update' } }, status: 'completed' }),
    item('t1', 25, { type: 'McpToolCall', id: 'exec-c', server: 'tracker', tool: 'find', arguments: {}, status: 'failed', error: { message: 'no such ticket' } }),
    response(26, 'custom_tool_call_output', { call_id: 'call_2', output: [{ type: 'input_text', text: 'ok' }] }),
    // A script with no record of what it ran stays, as the only trace of it.
    response(26, 'custom_tool_call', { name: 'exec', call_id: 'call_7', input: 'await tools.other()' }),
    response(26, 'custom_tool_call_output', { call_id: 'call_7', output: 'Script completed' }),
    // Known only from the request and the text handed back.
    response(27, 'function_call', { name: 'exec_command', call_id: 'call_3', arguments: '{"cmd":"false"}' }),
    response(28, 'function_call_output', { call_id: 'call_3', output: 'Chunk ID: 2\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nno' }),
    response(29, 'custom_tool_call', { name: 'apply_patch', call_id: 'call_4', input: '*** Begin Patch\n*** Update File: src/b.ts\n@@\n-a\n+b\n*** End Patch' }),
    response(30, 'function_call', { name: 'spawn_agent', namespace: 'collaboration', call_id: 'call_5', arguments: '{"task_name":"scout","message":"look"}' }),
    response(31, 'function_call', { name: 'find', namespace: 'mcp__tracker', call_id: 'call_6', arguments: '{"q": cut sho' }),
    // A search the model ran itself has no id in the request; the client's record is what counts.
    response(32, 'web_search_call', { status: 'completed', action: { type: 'search', query: 'node zstd' } }),
    item('t1', 33, { type: 'WebSearch', id: 'ws_1', query: 'node zstd', action: { type: 'search', query: 'node zstd' } }),
    item('t1', 34, { type: 'Reasoning', id: 'r1' }),
    completed('t1', 35, null),
  ]);

  const calls = parsed.turns[0]!.toolCalls;
  assert.deepEqual(
    calls.map((call) => [call.nativeId, call.name, call.category, call.target, call.ok]),
    [
      ['call_1', 'exec_command', 'shell', 'npm test', false],
      // call_2, the script, is left out: what it ran is listed instead.
      ['exec-a', 'command', 'shell', 'git status', true],
      ['exec-b', 'apply_patch', 'file_edit', '/work/demo/a.ts', true],
      ['exec-c', 'mcp__tracker__find', 'mcp', null, false],
      ['call_7', 'exec', 'other', null, null],
      ['call_3', 'exec_command', 'shell', 'false', false],
      ['call_4', 'apply_patch', 'file_edit', 'src/b.ts', null],
      ['call_5', 'spawn_agent', 'subagent', 'scout', null],
      ['call_6', 'mcp__tracker__find', 'mcp', null, null],
      ['ws_1', 'web_search', 'web', 'node zstd', null],
    ],
  );
  assert.deepEqual(
    calls.slice(0, 6).map((call) => [call.startedAt, call.endedAt, call.outputBytes, call.errorText]),
    [
      // From the request to when the command really ended, not to when it was first reported on.
      [ms(11), ms(19), 4, 'boom'],
      [ms(23) - 2500, ms(23), 5, null],
      [null, ms(24), null, null],
      [null, ms(25), null, 'no such ticket'],
      [ms(26), ms(26), 16, null],
      [ms(27), ms(28), 72, 'Chunk ID: 2\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nno'],
    ],
  );
});

test('who started a turn follows the kind of thread and what triggered it', async () => {
  const initiators = async (metaOver: Rec, turns: Rec[][]) =>
    (await parse([meta(S, metaOver), ...turns.flat()])).turns.map((turn) => turn.initiator);

  assert.deepEqual(
    await initiators({}, [
      wholeTurn('typed', 10, by('queue')),
      wholeTurn('goal', 20, by('goal')),
      wholeTurn('unlabelled', 30, {}),
      [started('silent', 40), said('silent', 41, 'resuming'), completed('silent', 42, 'resuming')],
      wholeTurn('unknown-trigger', 50, by('something_new')),
    ]),
    ['human', 'system', 'human', 'system', 'human'],
  );

  const subagent = await parse([
    meta(S, { thread_source: 'subagent', parent_thread_id: P, source: { subagent: { thread_spawn: { parent_thread_id: P } } }, agent_role: 'explorer', agent_path: '/root/scout' }),
    ...wholeTurn('s1', 10, {}),
    ...wholeTurn('s2', 20, by('composer', 'parent-turn')),
    // Nothing typed: the task came as a message from the parent agent.
    started('s3', 30),
    response(30, 'agent_message', { author: '/root', recipient: '/root/scout', content: [{ type: 'input_text', text: 'check the logs' }] }),
    response(31, 'agent_message', { author: '/root/scout', recipient: '/root', content: [{ type: 'input_text', text: 'on it' }] }),
    response(32, 'message', { role: 'assistant', content: [{ type: 'output_text', text: 'logs are fine' }], phase: 'final_answer' }),
    completed('s3', 33, 'logs are fine'),
  ]);
  assert.deepEqual([subagent.kind, subagent.parentThreadId], ['subagent', P]);
  assert.deepEqual(subagent.turns.map((turn) => turn.initiator), ['agent', 'agent', 'agent']);
  assert.deepEqual(subagent.turns[1]!.extra, { parentTurnId: 'parent-turn' });
  assert.deepEqual(
    [subagent.turns[2]!.inputText, subagent.turns[2]!.conclusionText],
    ['check the logs', 'logs are fine'],
  );

  const review = await parse([
    meta(S, { thread_source: 'guardian_review', parent_thread_id: P, source: { subagent: { other: 'guardian' } } }),
    started('g1', 10),
    // What the model was given stands in for input nobody typed; context the client adds does not.
    response(10, 'message', { role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/work/demo</cwd>\n</environment_context>' }] }),
    response(10, 'message', { role: 'user', content: [{ type: 'input_text', text: 'review this command' }], internal_chat_message_metadata_passthrough: { turn_id: 'a-turn-of-the-parent' } }),
    response(11, 'message', { role: 'assistant', content: [{ type: 'output_text', text: 'allow' }] }),
    completed('g1', 12, 'allow'),
  ]);
  assert.deepEqual([review.kind, review.parentThreadId], ['system', P]);
  assert.deepEqual(
    review.turns.map((turn) => [turn.initiator, turn.inputText, turn.conclusionText]),
    [['system', null, 'allow']],
  );

  // What the model was given still stands in for input nobody typed on non-system threads; injected context is skipped.
  const givenOnly = await parse([
    meta(S, {}),
    started('m1', 10),
    response(10, 'message', { role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/work/demo</cwd>\n</environment_context>' }] }),
    response(10, 'message', { role: 'user', content: [{ type: 'input_text', text: 'run the check' }] }),
    completed('m1', 11, 'ok'),
  ]);
  assert.deepEqual(
    givenOnly.turns.map((turn) => [turn.initiator, turn.inputText, turn.conclusionText]),
    [['system', 'run the check', 'ok']],
  );

  const old = await parse([meta(S, { thread_source: undefined, source: { subagent: { thread_spawn: { parent_thread_id: P } } } })]);
  assert.deepEqual([old.kind, old.parentThreadId], ['subagent', P]);
});

test('records of a turn that started in the file this one continues are left with that file', async () => {
  const parsed = await parse(
    [
      meta(C, { forked_from_id: P, history_base: { thread_id: P, end_ordinal_exclusive: 40, end_byte_offset: 9000 } }),
      item('earlier', 50, { type: 'FileChange', id: 'x', changes: {}, status: 'completed' }),
      event(51, 'turn_aborted', { turn_id: 'earlier', reason: 'interrupted', completed_at: epoch(51) }),
      ...wholeTurn('c1', 60),
    ],
    40,
  );

  assert.deepEqual([parsed.parentThreadId, parsed.base], [P, { key: P, end: 40 }]);
  assert.deepEqual(parsed.turns.map((turn) => [turn.nativeId, turn.ordinal, turn.toolCalls.length]), [['c1', 43, 0]]);
});

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/** A throwaway ~/.codex. */
function codexRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(root, { recursive: true }));
  mkdirSync(join(root, 'sessions', '2026', '01', '01'), { recursive: true });
  mkdirSync(join(root, 'archived_sessions'));
  return root;
}

/** `clock` is the time in the file's name, which decides the order files are collected in. */
function write(root: string, clock: string, ids: string, lines: string[], opts: { zst?: boolean; archived?: boolean } = {}) {
  const dir = opts.archived ? join(root, 'archived_sessions') : join(root, 'sessions', '2026', '01', '01');
  const path = join(dir, `rollout-2026-01-01T${clock}-${ids}.jsonl${opts.zst ? '.zst' : ''}`);
  const text = lines.map((line) => `${line}\n`).join('');
  writeFileSync(path, opts.zst ? zstdCompressSync(Buffer.from(text)) : text);
  return path;
}

const history = (db: DatabaseSync, thread: string) =>
  rows(
    db,
    `SELECT st.turn_id, t.session_id AS owner
       FROM session_turns st JOIN turns t ON t.id = st.turn_id
      WHERE st.session_id = 'codex:${thread}' ORDER BY st.idx`,
  ).map((row) => `${(row.turn_id as string).slice(6)} of ${(row.owner as string).slice(6, 10)}`);

test('collects plain and compressed rollouts, then skips threads that did not change', async (t) => {
  const root = codexRoot(t);
  write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10)]), { zst: true, archived: true });
  write(root, '11-00-00', S, rollout([
    meta(S, { thread_source: 'subagent', parent_thread_id: P, git: undefined }),
    ...wholeTurn('s1', 20, {}),
  ]));

  const db = openDatabase(':memory:');
  assert.deepEqual(await syncCodex(db, { host: 'laptop', root, privacy: [] }), { scanned: 2, unchanged: 0, parsed: 2, ignored: 0, ownTurns: 2, failures: [] });
  assert.deepEqual(
    rows(db, 'SELECT id, host, kind, parent_id, cwd, repo_url, git_branch, extra FROM sessions ORDER BY kind'),
    [
      {
        id: `codex:${P}`,
        host: 'laptop',
        kind: 'main',
        parent_id: null,
        cwd: '/work/demo',
        repo_url: 'https://example.com/acme/demo.git',
        git_branch: 'main',
        extra: '{"originator":"codex-tui","cliVersion":"1.2.3","threadSource":"user","archived":true}',
      },
      {
        id: `codex:${S}`,
        host: 'laptop',
        kind: 'subagent',
        parent_id: `codex:${P}`,
        cwd: '/work/demo',
        repo_url: null,
        git_branch: null,
        extra: '{"originator":"codex-tui","cliVersion":"1.2.3","threadSource":"subagent"}',
      },
    ],
  );
  assert.deepEqual(
    rows(db, 'SELECT id, session_id, initiator, input_tokens, cache_read_tokens FROM turns ORDER BY id'),
    [
      { id: 'codex:p1', session_id: `codex:${P}`, initiator: 'human', input_tokens: 30, cache_read_tokens: 60 },
      { id: 'codex:s1', session_id: `codex:${S}`, initiator: 'agent', input_tokens: 30, cache_read_tokens: 60 },
    ],
  );

  assert.deepEqual(await syncCodex(db, { host: 'laptop', root, privacy: [] }), { scanned: 2, unchanged: 2, parsed: 0, ignored: 0, ownTurns: 0, failures: [] });
});

test('a fork made by copying leaves each turn with the thread that first had it', async (t) => {
  const root = codexRoot(t);
  // The fork is written first here, and still collected second: its name says it is younger.
  write(root, '12-00-00', F, rollout([
    meta(F, { forked_from_id: P }),
    meta(P),
    // Copied records are stamped with the time of the copy and keep their own start time.
    ...wholeTurn('p1', 10).map((each) => ({ ...each, timestamp: at(500) })),
    ...wholeTurn('p2', 20).map((each) => ({ ...each, timestamp: at(500) })),
    ...wholeTurn('f1', 510),
  ]));
  write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10), ...wholeTurn('p2', 20), ...wholeTurn('p3', 600)]));

  const db = openDatabase(':memory:');
  const report = await syncCodex(db, { host: 'local', root, privacy: [] });

  assert.deepEqual([report.failures, report.ownTurns], [[], 4]);
  assert.deepEqual(rows(db, 'SELECT id, parent_id FROM sessions ORDER BY id'), [
    { id: `codex:${P}`, parent_id: null },
    { id: `codex:${F}`, parent_id: `codex:${P}` },
  ]);
  assert.deepEqual(history(db, P), ['p1 of 1111', 'p2 of 1111', 'p3 of 1111']);
  assert.deepEqual(history(db, F), ['p1 of 1111', 'p2 of 1111', 'f1 of 2222']);
  assert.deepEqual(rows(db, "SELECT started_at, ended_at FROM turns WHERE id = 'codex:p1'"), [
    { started_at: ms(10), ended_at: ms(14) },
  ]);
});

test('a thread taken back to an earlier point keeps every turn, and a fork follows the line it left from', async (t) => {
  const root = codexRoot(t);
  // Six records a turn after the meta record: p1 starts at ordinal 1, p2 at 6, p3 at 11.
  write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10), ...wholeTurn('p2', 20), ...wholeTurn('p3', 30)]));
  // Taken back to before p2: the thread carries on in a second file, from ordinal 6.
  write(root, '10-30-00', `${P}_${SEGMENT}`, rollout(
    [meta(P, { history_base: { thread_id: P, end_ordinal_exclusive: 6 } }), ...wholeTurn('p4', 40), ...wholeTurn('p5', 50)],
    6,
  ));
  // Forked from the second file after p4 (which starts at ordinal 7), before p5 (at 12).
  const fork = write(root, '11-00-00', C, rollout(
    [meta(C, { forked_from_id: P, history_base: { thread_id: SEGMENT, end_ordinal_exclusive: 12 } }), ...wholeTurn('c1', 60)],
    12,
  ));

  const db = openDatabase(':memory:');
  assert.deepEqual((await syncCodex(db, { host: 'local', root, privacy: [] })).failures, []);

  assert.deepEqual(history(db, P), ['p1 of 1111', 'p2 of 1111', 'p3 of 1111', 'p4 of 1111', 'p5 of 1111']);
  assert.deepEqual(rows(db, `SELECT idx FROM turns WHERE session_id = 'codex:${P}' ORDER BY idx`).length, 5);
  assert.deepEqual(history(db, C), ['p1 of 1111', 'p4 of 1111', 'c1 of 3333']);
  assert.deepEqual(rows(db, `SELECT parent_id FROM sessions WHERE id = 'codex:${C}'`), [{ parent_id: `codex:${P}` }]);

  // The fork grows; its parent is not read again, and the line is still followed.
  appendFileSync(fork, rollout(wholeTurn('c2', 70), 18).map((line) => `${line}\n`).join('') + '{"timestamp":"half a li');
  assert.deepEqual(await syncCodex(db, { host: 'local', root, privacy: [] }), { scanned: 3, unchanged: 2, parsed: 1, ignored: 0, ownTurns: 2, failures: [] });
  assert.deepEqual(history(db, C), ['p1 of 1111', 'p4 of 1111', 'c1 of 3333', 'c2 of 3333']);
});

test("names and the archived flag come from Codex's own database, fresh on every run", async (t) => {
  const root = codexRoot(t);
  write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10)]));
  write(root, '11-00-00', F, rollout([meta(F), ...wholeTurn('f1', 20)]));
  write(root, '12-00-00', C, rollout([meta(C), ...wholeTurn('c1', 30)]));
  const state = new DatabaseSync(join(root, 'state_5.sqlite'));
  state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, name TEXT, archived INTEGER);
    INSERT INTO threads VALUES
      ('${P}', 'ask p1', 'ask p1', 'Build fixes', 0),
      ('${F}', 'ask f1', 'ask f1', 'Flaky test hunt', 1),
      ('${C}', 'ask c1', 'ask c1', NULL, 0),
      ('a-thread-with-no-rollout', 'Gone', 'x', NULL, 0)`);

  const db = openDatabase(':memory:');
  await syncCodex(db, { host: 'local', root, privacy: [] });
  const titles = () =>
    rows(db, "SELECT title, json_extract(extra, '$.archived') AS archived FROM sessions ORDER BY id");
  assert.deepEqual(titles(), [
    { title: 'Build fixes', archived: null },
    { title: 'Flaky test hunt', archived: 1 },
    // Never named: its title column only repeats the first message.
    { title: null, archived: null },
  ]);

  state.exec(`UPDATE threads SET name = 'Renamed', archived = 1 WHERE id = '${P}';
    UPDATE threads SET archived = 0 WHERE id = '${F}'`);
  state.close();
  assert.equal((await syncCodex(db, { host: 'local', root, privacy: [] })).unchanged, 3);
  assert.deepEqual(titles().slice(0, 2), [
    { title: 'Renamed', archived: 1 },
    { title: 'Flaky test hunt', archived: null },
  ]);
});

test('a rollout that cannot be read is reported and does not stop the others', async (t) => {
  const root = codexRoot(t);
  write(root, '10-00-00', P, ['{"timestamp":"2026-01-01T00:00:00Z","type":"event_msg","payload":{}}']);
  write(root, '11-00-00', F, rollout([meta(F), ...wholeTurn('f1', 20)]));

  const db = openDatabase(':memory:');
  const report = await syncCodex(db, { host: 'local', root, privacy: [] });

  assert.deepEqual([report.parsed, report.failures.length], [1, 1]);
  assert.match(String(report.failures[0]!.error), /no session_meta/);
  assert.deepEqual(rows(db, 'SELECT id FROM sessions'), [{ id: `codex:${F}` }]);
});

test('a privacy rule on a repository keeps a thread out, or keeps only its numbers and no name', async (t) => {
  const root = codexRoot(t);
  // P is in the repository the rule names. C continues from P by pointing at it, from elsewhere.
  write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10), ...wholeTurn('p2', 20)]));
  write(root, '12-00-00', C, rollout([
    meta(C, { cwd: '/work/open', git: undefined, forked_from_id: P, history_base: { thread_id: P, end_ordinal_exclusive: 6, end_byte_offset: 0 } }),
    ...wholeTurn('c1', 50),
  ], 6));
  const state = new DatabaseSync(join(root, 'state_5.sqlite'));
  state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, name TEXT, archived INTEGER);
    INSERT INTO threads VALUES ('${P}', 'x', 'x', 'Secret plan', 0), ('${C}', 'y', 'y', 'Open work', 0)`);
  state.close();

  const ignored = openDatabase(':memory:');
  const report = await syncCodex(ignored, { host: 'local', root, privacy: [{ level: 'ignore', repoUrl: 'https://example.com/acme/' }] });
  assert.deepEqual(report, { scanned: 2, unchanged: 0, parsed: 2, ignored: 1, ownTurns: 1, failures: [] });
  assert.deepEqual(rows(ignored, 'SELECT id, title FROM sessions'), [{ id: `codex:${C}`, title: 'Open work' }]);
  // What it inherited from the ignored thread is not in its history.
  assert.deepEqual(history(ignored, C), ['c1 of 3333']);

  const numbers = openDatabase(':memory:');
  await syncCodex(numbers, { host: 'local', root, privacy: [{ level: 'stats_only', repoUrl: 'https://example.com/acme/' }] });
  assert.deepEqual(rows(numbers, 'SELECT title FROM sessions ORDER BY id'), [{ title: null }, { title: 'Open work' }]);
  assert.deepEqual(
    rows(numbers, `SELECT input_text, conclusion_text, output_tokens FROM turns WHERE session_id = 'codex:${P}' ORDER BY idx`),
    [
      { input_text: null, conclusion_text: null, output_tokens: 20 },
      { input_text: null, conclusion_text: null, output_tokens: 20 },
    ],
  );
  assert.deepEqual(history(numbers, C), ['p1 of 1111', 'c1 of 3333']);
});

test('syncCodex skips writing to the database when state_5.sqlite names and archived flags are unchanged', async (t) => {
  const root = codexRoot(t);
  const dbDir = mkdtempSync(join(tmpdir(), 'idid-codex-noop-'));
  const dbPath = join(dbDir, 'idid.db');
  const statePath = join(root, 'state_5.sqlite');
  let state: DatabaseSync | undefined;
  let db: ReturnType<typeof openDatabase> | undefined;
  let observer: DatabaseSync | undefined;
  // Close handles before returning so codexRoot(t)'s earlier FIFO t.after rmSync does not hit EBUSY on Windows.
  try {
    state = new DatabaseSync(statePath);
    db = openDatabase(dbPath);
    observer = new DatabaseSync(dbPath, { readOnly: true });

    write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10)]));
    write(root, '11-00-00', F, rollout([meta(F), ...wholeTurn('f1', 20)]));
    state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, name TEXT, archived INTEGER);
      INSERT INTO threads VALUES
        ('${P}', 'ask p1', 'ask p1', 'Alpha', 0),
        ('${F}', 'ask f1', 'ask f1', 'Beta', 1)`);

    await syncCodex(db, { host: 'local', root, privacy: [] });

    const totalChanges = () => Number((db!.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
    const dataVersion = () => Number((observer!.prepare('PRAGMA data_version').get() as { data_version: number }).data_version);

    const changesBefore = totalChanges();
    const versionBefore = dataVersion();

    const second = await syncCodex(db, { host: 'local', root, privacy: [] });
    assert.equal(second.unchanged, 2);
    assert.equal(totalChanges(), changesBefore);
    assert.equal(dataVersion(), versionBefore);

    state.exec(`UPDATE threads SET name = 'Alpha renamed', archived = 1 WHERE id = '${P}'`);
    const third = await syncCodex(db, { host: 'local', root, privacy: [] });
    assert.equal(third.unchanged, 2);
    assert.equal(totalChanges(), changesBefore + 1);
    assert.notEqual(dataVersion(), versionBefore);
    assert.deepEqual(
      rows(db, `SELECT title, json_extract(extra, '$.archived') AS archived FROM sessions WHERE id = 'codex:${P}'`),
      [{ title: 'Alpha renamed', archived: 1 }],
    );
  } finally {
    for (const handle of [observer, db, state]) {
      try {
        handle?.close();
      } catch {
        // ignore
      }
    }
    rmSync(dbDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('syncCodex drops input_text for guardian system reviews while keeping tokens and main input_text', async (t) => {
  const root = codexRoot(t);
  write(root, '10-00-00', P, rollout([meta(P), ...wholeTurn('p1', 10)]));
  write(
    root,
    '10-01-00',
    S,
    rollout([
      meta(S, { thread_source: 'guardian_review', parent_thread_id: P }),
      started('g1', 15),
      response(15, 'message', { role: 'user', content: [{ type: 'input_text', text: 'huge review prompt 1' }] }),
      usage('g1', 16, 200, 50, 10, 40),
      completed('g1', 17, 'allow'),
    ]),
  );
  write(
    root,
    '10-02-00',
    F,
    rollout([
      meta(F, { thread_source: undefined, parent_thread_id: P, source: { subagent: { other: 'guardian' } } }),
      started('g2', 20),
      typed('g2', 20, 'huge review prompt 2'),
      usage('g2', 21, 300, 100, 0, 50),
      completed('g2', 22, 'deny'),
    ]),
  );

  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const report = await syncCodex(db, { host: 'local', root, privacy: [] });
  assert.deepEqual(report.failures, []);
  assert.deepEqual(
    rows(
      db,
      `SELECT s.id, s.kind, t.initiator, t.input_text, t.conclusion_text, t.input_tokens, t.output_tokens
         FROM turns t JOIN sessions s ON s.id = t.session_id ORDER BY s.id`,
    ),
    [
      { id: `codex:${P}`, kind: 'main', initiator: 'human', input_text: 'ask p1', conclusion_text: 'answer p1', input_tokens: 30, output_tokens: 20 },
      { id: `codex:${F}`, kind: 'system', initiator: 'system', input_text: null, conclusion_text: 'deny', input_tokens: 200, output_tokens: 50 },
      { id: `codex:${S}`, kind: 'system', initiator: 'system', input_text: null, conclusion_text: 'allow', input_tokens: 140, output_tokens: 40 },
    ],
  );
});
