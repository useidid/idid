import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ScopeConfig } from '../src/config.ts';
import { activeStretches, workedIn } from '../src/core/agent-time.ts';
import { topicDetail, topicTree } from '../src/core/web.ts';
import { compactDatabase, listTopicsCatalog, setTopicLinks, upsertTopic } from '../src/core/write.ts';
import { openDatabase } from '../src/schema.ts';
import { createScopeResolver, hasScopeConfigConfigured } from '../src/scope.ts';
import { call, ms, rows, seed, turn } from './helpers.ts';

const REPO_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

function fileBytes(dbPath: string): number {
  let total = 0;
  for (const file of [dbPath, `${dbPath}-wal`]) {
    try {
      total += statSync(file).size;
    } catch {
      // missing or already removed after checkpoint
    }
  }
  return total;
}

test('workedIn prunes short turns and binary-searches unsorted subagent marks', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const mainId = seed(db, 'main-1', [
    turn('short', 0, 100),
    turn('exact', 1000, 1600),
    turn('long', 2000, 5000),
  ]);
  // Subagent turns and tool calls added out of chronological order, spanning before/on/inside/after `long`.
  seed(
    db,
    'sub-1',
    [
      turn('st-after', 5200, 5500),
      turn('st-mid-2', 4000, 5000), // ends exactly at `long.endedAt`
      turn('st-before', 1800, 2000), // ends exactly at `long.startedAt`
      turn('st-mid-1', 2400, 2900, {
        toolCalls: [call('tc-1', 'shell', { startedAt: ms(2600), endedAt: ms(2800) })],
      }),
    ],
    { kind: 'subagent', parentId: mainId },
  );

  const maxGap = 600_000;
  const worked = workedIn(db, maxGap, 'SELECT id FROM turns WHERE session_id = ?', mainId);

  assert.deepEqual(worked({ id: 'claude-code:short', sessionId: mainId, startedAt: ms(0), endedAt: ms(100) }), [
    [ms(0), ms(100)],
  ]);
  assert.deepEqual(worked({ id: 'claude-code:exact', sessionId: mainId, startedAt: ms(1000), endedAt: ms(1600) }), [
    [ms(1000), ms(1600)],
  ]);
  assert.deepEqual(worked({ id: 'claude-code:zero', sessionId: mainId, startedAt: ms(500), endedAt: ms(500) }), []);
  assert.deepEqual(worked({ id: 'claude-code:neg', sessionId: mainId, startedAt: ms(500), endedAt: ms(400) }), []);

  const expected = activeStretches(ms(2000), ms(5000), [ms(2400), ms(2600), ms(2800), ms(2900), ms(4000)], maxGap);
  assert.deepEqual(
    worked({ id: 'claude-code:long', sessionId: mainId, startedAt: ms(2000), endedAt: ms(5000) }),
    expected,
  );
  assert.deepEqual(expected, [
    [ms(2000), ms(3500)],
    [ms(4000), ms(4600)],
  ]);

  // Fast path when zero turns exceed maxGap.
  const onlyShort = workedIn(db, maxGap, "SELECT id FROM turns WHERE id = 'claude-code:short'");
  assert.deepEqual(onlyShort({ id: 'claude-code:short', sessionId: mainId, startedAt: ms(0), endedAt: ms(100) }), [
    [ms(0), ms(100)],
  ]);
});

test('listTopicsCatalog enforces recentLimit, orders by lastActiveAt DESC then id, excludes 0-turn/ignored sessions', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const alpha = upsertTopic(db, { name: 'Alpha', source: 'user' });
  const beta = upsertTopic(db, { name: 'Beta', source: 'user' });
  const empty = upsertTopic(db, { name: 'Empty', source: 'user' });

  const longPrompt = 'a'.repeat(120);
  const s1 = seed(db, 's1', [turn('t1', 0, 100)], { title: 'Explicit Title' });
  const s2 = seed(db, 's2', [turn('t2', 0, 300, { inputText: 'first line s2' })]);
  const s3 = seed(db, 's3', [turn('t3', 0, 300, { inputText: 'first line s3' })]);
  const s4 = seed(db, 's4', [turn('t4', 0, 200, { inputText: longPrompt })]);
  const sIgn = seed(db, 's-ign', [turn('ti', 0, 900, { inputText: 'ignored' })]);
  const sBeta = seed(db, 'sb', [turn('tb', 0, 50, { inputText: 'beta task' })]);

  // Insert a 0-turn main session directly.
  const sZero = 'claude-code:s-zero';
  db.prepare(
    `INSERT INTO sessions (id, agent, native_id, host, kind) VALUES (?, 'claude-code', 's-zero', 'local', 'main')`,
  ).run(sZero);
  db.prepare('UPDATE sessions SET ignored = 1 WHERE id = ?').run(sIgn);

  setTopicLinks(db, {
    source: 'user',
    engine: 'test',
    sessions: [
      { sessionId: s1, links: [{ topicId: alpha.id }] },
      { sessionId: s2, links: [{ topicId: alpha.id }] },
      { sessionId: s3, links: [{ topicId: alpha.id }] },
      { sessionId: s4, links: [{ topicId: alpha.id }] },
      { sessionId: sIgn, links: [{ topicId: alpha.id }] },
      { sessionId: sBeta, links: [{ topicId: beta.id }] },
    ],
  });
  db.prepare(
    `INSERT INTO topic_links (id, topic_id, session_id, source, created_at) VALUES ('tl-zero', ?, ?, 'user', 1000)`,
  ).run(alpha.id, sZero);

  db.prepare(
    `INSERT INTO annotations (id, kind, session_id, start_turn_id, end_turn_id, value, source, run_id, created_at)
     VALUES ('ann-1', 'summary', ?, NULL, NULL, ?, 'model', NULL, 1000)`,
  ).run(s2, JSON.stringify({ text: 'Summary for s2' }));

  const top2 = new Map(listTopicsCatalog(db, { recentLimit: 2 }).map((entry) => [entry.id, entry]));
  assert.equal(top2.get(alpha.id)!.lastActiveAt, ms(300));
  assert.deepEqual(top2.get(alpha.id)!.recentSessions, [
    { id: s2, title: 'first line s2', summary: 'Summary for s2', lastActiveAt: ms(300) },
    { id: s3, title: 'first line s3', summary: null, lastActiveAt: ms(300) },
  ]);
  assert.deepEqual(top2.get(beta.id)!.recentSessions.map((r) => r.id), [sBeta]);
  assert.equal(top2.get(empty.id)!.lastActiveAt, null);
  assert.deepEqual(top2.get(empty.id)!.recentSessions, []);

  const top10 = new Map(listTopicsCatalog(db, { recentLimit: 10 }).map((entry) => [entry.id, entry]));
  assert.deepEqual(top10.get(alpha.id)!.recentSessions.map((r) => r.id), [s2, s3, s4, s1]);
  assert.equal(top10.get(alpha.id)!.recentSessions[2]!.title, 'a'.repeat(90));
  assert.equal(top10.get(alpha.id)!.recentSessions[3]!.title, 'Explicit Title');

  const top0 = new Map(listTopicsCatalog(db, { recentLimit: 0 }).map((entry) => [entry.id, entry]));
  assert.equal(top0.get(alpha.id)!.lastActiveAt, null);
  assert.deepEqual(top0.get(alpha.id)!.recentSessions, []);
});

test('topicDetail deduplicates directChildren totalAgentTimeMs across sibling grandchildren', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const root = upsertTopic(db, { name: 'Root', source: 'user' });
  const childA = upsertTopic(db, { name: 'Child A', parentId: root.id, source: 'user' });
  const childB = upsertTopic(db, { name: 'Child B', parentId: root.id, source: 'user' });
  const grand1 = upsertTopic(db, { name: 'Grand 1', parentId: childA.id, source: 'user' });
  const grand2 = upsertTopic(db, { name: 'Grand 2', parentId: childA.id, source: 'user' });

  const sShared = seed(db, 'shared', [turn('t-shared', 0, 100)]);
  const sAOnly = seed(db, 'a-only', [turn('t-a', 0, 200)]);
  const sB = seed(db, 'b-only', [turn('t-b', 0, 300)]);
  const sUnrelated = seed(db, 'other', [turn('t-other', 0, 500)]);

  setTopicLinks(db, {
    source: 'user',
    engine: 'test',
    sessions: [
      { sessionId: sShared, links: [{ topicId: grand1.id }, { topicId: grand2.id }] },
      { sessionId: sAOnly, links: [{ topicId: childA.id }] },
      { sessionId: sB, links: [{ topicId: childB.id }] },
    ],
  });
  void sUnrelated;

  const detail = topicDetail(db, root.id);
  const fullTree = new Map(topicTree(db, { includeAgentTime: true }).flat.map((n) => [n.id, n]));
  const byChild = new Map(detail.children.map((c) => [c.id, c]));

  assert.equal(byChild.get(childA.id)!.totalAgentTimeMs, 300_000);
  assert.equal(byChild.get(childB.id)!.totalAgentTimeMs, 300_000);
  assert.equal(byChild.get(childA.id)!.totalAgentTimeMs, fullTree.get(childA.id)!.totalAgentTimeMs);
  assert.equal(byChild.get(childB.id)!.totalAgentTimeMs, fullTree.get(childB.id)!.totalAgentTimeMs);
  assert.equal(detail.totalAgentTimeMs, 600_000);
});

test('hasScopeConfigConfigured matches createScopeResolver().hasScopeConfig across edge cases', (t) => {
  const configs: (ScopeConfig | null | undefined)[] = [
    undefined,
    null,
    { defaultScope: 'none', rules: [] },
    { enabled: false, defaultScope: 'work', rules: [{ host: 'mac', scope: 'personal' }] },
    { enabled: true, defaultScope: 'none', rules: [] },
    { defaultScope: 'work', rules: [] },
    { defaultScope: 'none', rules: [{ host: 'mac', scope: 'work' }] },
  ];

  const assertMatches = (db: ReturnType<typeof openDatabase>, label: string) => {
    for (const cfg of configs) {
      assert.equal(
        hasScopeConfigConfigured(db, cfg),
        createScopeResolver(db, cfg).hasScopeConfig,
        `${label}: ${JSON.stringify(cfg)}`,
      );
    }
  };

  const db1 = openDatabase(':memory:');
  const db2 = openDatabase(':memory:');
  t.after(() => {
    db1.close();
    db2.close();
  });

  assertMatches(db1, 'empty');
  assert.equal(hasScopeConfigConfigured(db1, null), false);

  const ignSid = seed(db1, 'ign', [turn('t1', 0, 10)]);
  db1.prepare("UPDATE sessions SET ignored = 1, manual_scope = 'work' WHERE id = ?").run(ignSid);
  assertMatches(db1, 'ignored scoped session');
  assert.equal(hasScopeConfigConfigured(db1, null), false);

  const activeSid = seed(db1, 'active', [turn('t2', 0, 10)]);
  db1.prepare("UPDATE sessions SET manual_scope = 'personal' WHERE id = ?").run(activeSid);
  assertMatches(db1, 'active scoped session');
  assert.equal(hasScopeConfigConfigured(db1, null), true);
  assert.equal(hasScopeConfigConfigured(db1, { enabled: false, defaultScope: 'none', rules: [] }), false);

  upsertTopic(db2, { name: 'Work Topic', scope: 'work', source: 'user' });
  assertMatches(db2, 'scoped topic');
  assert.equal(hasScopeConfigConfigured(db2, null), true);
  assert.equal(hasScopeConfigConfigured(db2, { enabled: false, defaultScope: 'none', rules: [] }), false);
});

test('compactDatabase clears only codex system input_text, preserves tokens, and shrinks file size', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-compact-'));
  const dbPath = join(dir, 'idid.db');
  let db: ReturnType<typeof openDatabase> | null = openDatabase(dbPath);
  t.after(() => {
    try {
      db?.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const bigPrompt = `${'r'.repeat(200_000)}审查文本`;
  const codexSys = seed(
    db,
    'sys-1',
    [
      turn('g1', 0, 10, {
        initiator: 'system',
        inputText: bigPrompt,
        conclusionText: 'allow',
        inputTokens: 123,
        outputTokens: 45,
        cacheReadTokens: 67,
        cacheWriteTokens: 8,
      }),
      turn('g2', 20, 30, {
        initiator: 'system',
        inputText: bigPrompt,
        conclusionText: 'deny',
        inputTokens: 200,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ],
    { agent: 'codex', kind: 'system' },
  );
  const codexMain = seed(db, 'main-1', [turn('m1', 0, 10, { inputText: 'keep codex main' })], {
    agent: 'codex',
    kind: 'main',
  });
  const codexSub = seed(db, 'sub-1', [turn('s1', 0, 10, { inputText: 'keep codex subagent' })], {
    agent: 'codex',
    kind: 'subagent',
    parentId: codexMain,
  });
  const claudeSys = seed(
    db,
    'csys-1',
    [turn('c1', 0, 10, { initiator: 'system', inputText: 'keep claude system' })],
    { agent: 'claude-code', kind: 'system' },
  );
  const claudeMain = seed(db, 'cmain-1', [turn('cm1', 0, 10, { inputText: 'keep claude main' })], {
    agent: 'claude-code',
    kind: 'main',
  });

  const before = fileBytes(dbPath);
  const res = compactDatabase(db);
  assert.deepEqual(res, {
    clearedTurns: 2,
    clearedTextBytes: 2 * Buffer.byteLength(bigPrompt),
  });

  assert.deepEqual(
    rows(
      db,
      `SELECT id, input_text, conclusion_text, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
         FROM turns WHERE session_id = '${codexSys}' ORDER BY idx`,
    ),
    [
      {
        id: 'codex:g1',
        input_text: null,
        conclusion_text: 'allow',
        input_tokens: 123,
        output_tokens: 45,
        cache_read_tokens: 67,
        cache_write_tokens: 8,
      },
      {
        id: 'codex:g2',
        input_text: null,
        conclusion_text: 'deny',
        input_tokens: 200,
        output_tokens: 10,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
      },
    ],
  );
  assert.deepEqual(
    rows(
      db,
      `SELECT session_id, input_text FROM turns WHERE session_id IN ('${codexMain}', '${codexSub}', '${claudeSys}', '${claudeMain}') ORDER BY session_id`,
    ),
    [
      { session_id: claudeMain, input_text: 'keep claude main' },
      { session_id: claudeSys, input_text: 'keep claude system' },
      { session_id: codexMain, input_text: 'keep codex main' },
      { session_id: codexSub, input_text: 'keep codex subagent' },
    ],
  );

  db.close();
  db = null;
  const after = fileBytes(dbPath);
  assert.ok(after < before, `expected compacted DB (${after}) to be smaller than before (${before})`);

  // CLI compact on an already-clean DB reports 0 prompts to clear and exits 0.
  const cli = spawnSync(process.execPath, [join(REPO_DIR, 'src', 'cli.ts'), 'compact', '--db', dbPath], {
    encoding: 'utf8',
    cwd: REPO_DIR,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /0 prompts to clear/);
});
