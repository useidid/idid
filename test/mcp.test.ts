import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMcpServer } from '../src/mcp.ts';
import { openDatabase } from '../src/schema.ts';
import { call, ms, rows, seed, turn } from './helpers.ts';

type Rec = Record<string, any>;

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0' },
};
let nextId = 1;
/** A request of revision 2026-07-28: it states its revision itself. */
const request = (method: string, params: Rec = {}, meta: Rec = META) => ({
  jsonrpc: '2.0',
  id: nextId++,
  method,
  params: { ...params, _meta: meta },
});
/** A request as revisions before 2026-07-28 send it, after their handshake. */
const legacyRequest = (method: string, params?: Rec) => ({ jsonrpc: '2.0', id: nextId++, method, params });

function fill(db: DatabaseSync) {
  const a = seed(
    db,
    'A',
    [turn('a1', 0, 60, { toolCalls: [call('c1', 'shell')] }), turn('a2', 120, 300)],
    { title: 'Demo work' },
  );
  seed(db, 'B', [turn('b1', 400, 460)], { history: ['a1', 'b1'] });
  return a;
}

function server() {
  const db = openDatabase(':memory:');
  const a = fill(db);
  const mcp = createMcpServer(db, { timezone: 'UTC', scopeConfig: { defaultScope: 'none', rules: [] } });
  /** Calls a tool and returns what it answered, parsed. */
  const tool = (name: string, args: Rec = {}) => {
    const { result } = mcp.handle(request('tools/call', { name, arguments: args })) as Rec;
    assert.equal(result.resultType, 'complete');
    return { isError: result.isError as boolean, text: result.content[0].text as string };
  };
  const ok = (name: string, args: Rec = {}): Rec => {
    const answer = tool(name, args);
    assert.equal(answer.isError, false, answer.text);
    return JSON.parse(answer.text);
  };
  return { db, a, mcp, tool, ok };
}

test('revision 2026-07-28: the server describes itself and lists its tools without a handshake', () => {
  const { mcp } = server();

  const discover = mcp.handle(request('server/discover')) as Rec;
  assert.equal(discover.jsonrpc, '2.0');
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
  assert.deepEqual(discover.result.capabilities, { tools: {} });
  assert.equal(discover.result.resultType, 'complete');
  assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].name, 'idid');
  assert.equal(typeof discover.result.ttlMs, 'number');
  assert.equal(discover.result.cacheScope, 'public');

  const list = mcp.handle(request('tools/list')) as Rec;
  assert.equal(list.result.resultType, 'complete');
  assert.equal(typeof list.result.ttlMs, 'number');
  assert.deepEqual(
    list.result.tools.map((each: Rec) => each.name),
    [
      'overview',
      'search_sessions',
      'read_session',
      'read_human_inputs',
      'stats',
      'list_topics',
      'get_topic_detail',
      'list_insights',
      'upsert_topic',
      'merge_topics',
      'delete_topic',
      'write_topic_progress',
      'link_topics',
      'write_annotation',
      'write_insight',
      'undo_run',
    ],
  );
  for (const each of list.result.tools) {
    assert.equal(each.inputSchema.type, 'object', each.name);
    assert.ok(each.description.length > 20, each.name);
  }
});

test('revision 2026-07-28: a request must state a revision the server speaks', () => {
  const { mcp } = server();
  const error = (message: unknown) => (mcp.handle(message) as Rec).error;

  assert.equal(error({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).code, -32602);
  assert.equal(error(request('tools/list', {}, { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' })).code, -32602);
  assert.deepEqual(error(request('tools/list', {}, { ...META, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' })), {
    code: -32022,
    message: 'Unsupported protocol version',
    data: { supported: ['2026-07-28'], requested: '2030-01-01' },
  });
  assert.equal(error(request('resources/list')).code, -32601);
  assert.equal(error(request('tools/call', { name: 'nope' })).code, -32602);
  assert.equal(error('not a request').code, -32600);
});

test('earlier revisions: a handshake, then requests that state nothing', () => {
  const { db, a, mcp } = server();

  const hello = mcp.handle(
    legacyRequest('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'old-client', version: '0.1' },
    }),
  ) as Rec;
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.deepEqual(hello.result.capabilities, { tools: {} });
  assert.equal(hello.result.serverInfo.name, 'idid');
  // Notifications are not answered.
  assert.equal(mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), null);
  assert.deepEqual((mcp.handle(legacyRequest('ping')) as Rec).result, {});

  assert.equal((mcp.handle(legacyRequest('tools/list')) as Rec).result.tools.length, 16);
  const linked = mcp.handle(
    legacyRequest('tools/call', { name: 'write_annotation', arguments: { kind: 'summary', sessionId: a, text: 'short' } }),
  ) as Rec;
  assert.equal(linked.result.isError, false);
  // The client named in the handshake is on record as the one that wrote.
  assert.deepEqual(rows(db, 'SELECT engine FROM runs'), [{ engine: 'mcp:old-client' }]);

  // A revision the server does not know is answered with one it does.
  const other = createMcpServer(db, { timezone: 'UTC' });
  const answer = other.handle(legacyRequest('initialize', { protocolVersion: '2023-01-01', capabilities: {} })) as Rec;
  assert.equal(answer.result.protocolVersion, '2025-11-25');
});

test('read tools answer compactly, with local times and durations worked out', () => {
  const { a, ok } = server();

  const list = ok('overview');
  assert.equal(list.total, 2);
  assert.equal(list.nextOffset, undefined);
  assert.deepEqual(list.sessions[1], {
    id: a,
    agent: 'claude-code',
    host: 'local',
    kind: 'main',
    title: 'Demo work',
    project: '/work/demo',
    gitBranch: 'main',
    startedAt: '2026-01-01T00:00:00+00:00',
    lastActiveAt: '2026-01-01T00:05:00+00:00',
    ownTurns: 2,
    inheritedTurns: 0,
    humanTurns: 2,
    subagents: 0,
    agentTime: '4m',
    tokens: { input: 2, output: 20, cacheRead: 200, cacheWrite: 2000 },
    firstInput: 'ask a1',
    lastInput: 'ask a2',
    lastConclusion: 'answer a2',
    lastStatus: 'completed',
    fingerprint: `claude-code:a2|${ms(300)}|completed`,
    topics: [],
  });
  assert.equal(ok('overview', { tz: 'Asia/Shanghai' }).sessions[1].startedAt, '2026-01-01T08:00:00+08:00');
  assert.deepEqual([ok('overview', { limit: 1 }).nextOffset, ok('overview', { limit: 1, offset: 1 }).nextOffset], [1, undefined]);
  // A date is a day in the caller's zone.
  assert.equal(ok('overview', { from: '2026-01-02' }).total, 0);
  assert.equal(ok('overview', { from: '2026-01-01', to: '2026-01-01T00:06' }).total, 1);

  const read = ok('read_session', { sessionId: 'claude-code:B', mode: 'human_only' });
  assert.deepEqual(read.turns, [
    { id: 'claude-code:a1', own: false, startedAt: '2026-01-01T00:00:00+00:00', input: 'ask a1' },
    { id: 'claude-code:b1', own: true, startedAt: '2026-01-01T00:06:40+00:00', input: 'ask b1' },
  ]);
  const paged = ok('read_session', { sessionId: a, mode: 'full_progress', maxChars: 1 });
  assert.deepEqual([paged.turns.length, paged.nextTurnId], [1, 'claude-code:a2']);
  assert.equal(paged.turns[0].tools.calls[0].name, 'shell');

  const typed = ok('read_human_inputs', { to: '2026-01-02' });
  assert.deepEqual([typed.total, typed.nextOffset], [3, undefined]);
  assert.deepEqual(typed.sessions, [
    {
      sessionId: a,
      title: 'Demo work',
      project: '/work/demo',
      inputs: [
        { turnId: 'claude-code:a1', startedAt: '2026-01-01T00:00:00+00:00', input: 'ask a1' },
        { turnId: 'claude-code:a2', startedAt: '2026-01-01T00:02:00+00:00', input: 'ask a2' },
      ],
    },
    {
      sessionId: 'claude-code:B',
      project: '/work/demo',
      inputs: [{ turnId: 'claude-code:b1', startedAt: '2026-01-01T00:06:40+00:00', input: 'ask b1' }],
    },
  ]);
  assert.equal(ok('read_human_inputs', { maxChars: 1 }).nextOffset, 1);

  const numbers = ok('stats', { from: '2026-01-01', to: '2026-01-02' });
  assert.deepEqual(
    [numbers.sessions, numbers.turns, numbers.humanInputs, numbers.agent.time, numbers.agent.uncappedTime, numbers.focus.time, numbers.focus.estimated],
    [{ main: 2, subagent: 0, system: 0 }, 3, 3, '5m', '5m', '7m', true],
  );
  assert.equal(numbers.from, '2026-01-01T00:00:00+00:00');
  assert.equal(numbers.byDay[0].agentTime, '5m');
});

test('write tools keep what the user set, and their writes can be taken back', () => {
  const { db, a, ok } = server();

  const topic = ok('upsert_topic', { name: 'Billing' });
  assert.deepEqual([topic.name, topic.source], ['Billing', 'model']);
  assert.equal(ok('upsert_topic', { name: 'Billing' }).id, topic.id);

  const [linked] = ok('link_topics', {
    sessions: [{ sessionId: a, links: [{ topicId: topic.id, endTurnId: 'claude-code:a1', reason: 'invoice work' }] }],
  }).results;
  assert.equal(linked.written, 1);
  assert.deepEqual(ok('overview', { topicId: topic.id }).sessions.map((each: Rec) => each.id), [a]);
  assert.deepEqual(ok('list_topics').topics.map((each: Rec) => [each.name, each.sessions]), [['Billing', 1]]);
  assert.deepEqual(rows(db, 'SELECT analyzer, engine FROM runs'), [{ analyzer: 'topics', engine: 'mcp:test-client' }]);

  ok('write_annotation', { kind: 'outcome', sessionId: a, state: 'done', note: 'shipped', source: 'user' });
  const refused = ok('write_annotation', { kind: 'outcome', sessionId: a, state: 'stalled' });
  assert.equal(refused.skipped, 'the user wrote this one by hand');
  assert.deepEqual(ok('overview', { topicId: topic.id }).sessions[0].outcome, { state: 'done', note: 'shipped' });

  const report = ok('write_insight', {
    kind: 'daily',
    periodStart: '2026-01-01',
    periodEnd: '2026-01-02',
    body: '# The day\nInvoices.',
    spans: [{ sessionId: a }],
  });
  assert.deepEqual(
    ok('list_insights', { kind: 'daily' }).insights.map((each: Rec) => [each.periodStart, each.body, each.evidenceSpans]),
    [['2026-01-01T00:00:00+00:00', '# The day\nInvoices.', 1]],
  );

  assert.deepEqual(ok('undo_run', { runIds: [linked.runId, report.runId] }).undone, [
    { runId: linked.runId, topicLinks: 1, annotations: 0, insights: 0 },
    { runId: report.runId, topicLinks: 0, annotations: 0, insights: 1 },
  ]);
  assert.equal(ok('overview', { only: 'unlinked' }).total, 2);
  assert.deepEqual(ok('list_insights').insights, []);
});

test('a call the caller got wrong comes back as a tool error it can read', () => {
  const { db, a, tool } = server();
  const failure = (name: string, args: Rec) => {
    const answer = tool(name, args);
    assert.equal(answer.isError, true);
    return answer.text;
  };

  assert.equal(failure('read_session', { sessionId: a }), 'arguments.mode: required');
  assert.equal(failure('read_session', { sessionId: a, mode: 'everything' }), 'arguments.mode: expected one of human_only, dialogue, full_progress');
  assert.equal(failure('overview', { limit: 'ten' }), 'arguments.limit: expected integer');
  assert.equal(failure('overview', { page: 2 }), 'arguments.page: unknown argument');
  assert.equal(failure('link_topics', { sessions: [{ sessionId: a }] }), 'arguments.sessions[0].links: required');
  assert.equal(failure('overview', { from: 'yesterday' }), 'not a date or a date-time: yesterday');
  assert.equal(failure('stats', { tz: 'Mars/Olympus' }), 'unknown time zone: Mars/Olympus');
  assert.equal(failure('read_session', { sessionId: 'nope', mode: 'dialogue' }), 'session not found: nope');
  assert.equal(failure('write_annotation', { kind: 'summary', sessionId: a }), 'a summary needs text');
  assert.equal(
    failure('write_annotation', { kind: 'summary', sessionId: 'claude-code:B', text: 'x', startTurnId: 'claude-code:a2' }),
    'turn claude-code:a2 is not part of session claude-code:B',
  );
  assert.equal(failure('undo_run', { runIds: ['nope'] }), 'run not found: nope');
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM runs'), [{ n: 0 }]);
});

// --- over stdio, as a client starts it ---

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function start(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'idid.db');
  const db = openDatabase(path);
  fill(db);
  db.close();

  const child = spawn(process.execPath, [CLI, 'mcp', '--db', path, '--tz', 'UTC'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const received: Rec[] = [];
  const waiting: ((message: Rec) => void)[] = [];
  // Every line the server prints must be one JSON-RPC message: parsing fails the test otherwise.
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as Rec;
    assert.equal(message.jsonrpc, '2.0');
    received.push(message);
    waiting.shift()?.(message);
  });
  const write = (line: string) => child.stdin.write(`${line}\n`);
  /** Sends one line and waits for the next message the server prints. */
  const ask = (message: unknown) =>
    new Promise<Rec>((resolve) => {
      waiting.push(resolve);
      write(typeof message === 'string' ? message : JSON.stringify(message));
    });
  const stop = async () => {
    child.stdin.end();
    const [code] = await once(child, 'exit');
    return code as number | null;
  };
  return { path, received, write, ask, stop };
}

test('over stdio, revision 2026-07-28: discover, list, call, and leave when the input closes', async (t) => {
  const { path, received, write, ask, stop } = start(t);

  const probe = request('server/discover');
  const discover = await ask(probe);
  assert.equal(discover.id, probe.id);
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);

  assert.equal((await ask(request('tools/list'))).result.tools.length, 16);

  const overview = await ask(request('tools/call', { name: 'overview', arguments: { limit: 5 } }));
  assert.equal(overview.result.isError, false);
  assert.equal(JSON.parse(overview.result.content[0].text).total, 2);

  const topic = JSON.parse(
    (await ask(request('tools/call', { name: 'upsert_topic', arguments: { name: 'Billing' } }))).result.content[0].text,
  );
  const linked = await ask(
    request('tools/call', {
      name: 'link_topics',
      arguments: { sessions: [{ sessionId: 'claude-code:A', links: [{ topicId: topic.id }] }] },
    }),
  );
  assert.equal(JSON.parse(linked.result.content[0].text).results[0].written, 1);

  // A line that is not JSON is answered with a parse error, and the server carries on.
  assert.deepEqual(await ask('{"jsonrpc": "2.0", "id": 7, "method"'), {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: 'Parse error' },
  });
  // Notifications and blank lines get no answer: the next answer is the one to the request after them.
  write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }));
  write('');
  const failed = request('tools/call', { name: 'read_session', arguments: { sessionId: 'nope', mode: 'dialogue' } });
  const answer = await ask(failed);
  assert.equal(answer.id, failed.id);
  assert.deepEqual(answer.result.content, [{ type: 'text', text: 'session not found: nope' }]);
  assert.equal(answer.result.isError, true);

  assert.equal(await stop(), 0);
  assert.equal(received.length, 7);
  // What was written through the server is in the file.
  const db = openDatabase(path);
  assert.deepEqual(rows(db, 'SELECT t.name, l.session_id, l.source FROM topic_links l JOIN topics t ON t.id = l.topic_id'), [
    { name: 'Billing', session_id: 'claude-code:A', source: 'model' },
  ]);
  assert.deepEqual(rows(db, 'SELECT engine FROM runs'), [{ engine: 'mcp:test-client' }]);
  db.close();
});

test('over stdio, earlier revisions: handshake, list, call', async (t) => {
  const { ask, write, stop } = start(t);

  const hello = await ask(
    legacyRequest('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'old-client', version: '0.1' },
    }),
  );
  assert.equal(hello.result.protocolVersion, '2025-11-25');
  write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  assert.equal((await ask(legacyRequest('tools/list'))).result.tools.length, 16);
  const numbers = await ask(
    legacyRequest('tools/call', { name: 'stats', arguments: { from: '2026-01-01', to: '2026-01-02' } }),
  );
  assert.equal(JSON.parse(numbers.result.content[0].text).turns, 3);
  assert.equal(await stop(), 0);
});
