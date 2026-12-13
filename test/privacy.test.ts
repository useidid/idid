// Synthetic data only.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stats } from '../src/core/stats.ts';
import { setTopicLinks, upsertTopic, writeAnnotation, writeInsight } from '../src/core/write.ts';
import { enforcePrivacy } from '../src/privacy.ts';
import { openDatabase } from '../src/schema.ts';
import { call, ms, rows, seed, turn } from './helpers.ts';

const MARK = 'zebra crossing';
const marked = (id: string, start: number) =>
  turn(id, start, start + 60, {
    inputText: `${MARK} input ${id}`,
    conclusionText: `${MARK} conclusion ${id}`,
    commentaryText: `${MARK} commentary ${id}`,
    toolCalls: [
      call(`${id}-c1`, 'shell', { target: `${MARK} command`, ok: false, errorText: `${MARK} error`, startedAt: ms(start + 1), endedAt: ms(start + 2) }),
    ],
  });
const texts = (db: ReturnType<typeof openDatabase>, session: string) => ({
  ...rows(db, `SELECT title FROM sessions WHERE id = '${session}'`)[0],
  ...rows(db, `SELECT input_text, conclusion_text, commentary_text FROM turns WHERE session_id = '${session}'`)[0],
  ...rows(db, `SELECT c.target, c.error_excerpt FROM tool_calls c JOIN turns t ON t.id = c.turn_id WHERE t.session_id = '${session}'`)[0],
});
const NO_TEXT = { title: null, input_text: null, conclusion_text: null, commentary_text: null, target: null, error_excerpt: null };

test('a session kept for its numbers only is stored without any of its text', () => {
  const db = openDatabase(':memory:');
  const id = seed(db, 'A', [marked('a1', 0)], { title: `${MARK} title`, statsOnly: true });

  assert.deepEqual(texts(db, id), NO_TEXT);
  assert.deepEqual(
    rows(db, 'SELECT initiator, status, model, input_tokens, output_tokens, ended_at - started_at AS took FROM turns'),
    [{ initiator: 'human', status: 'completed', model: 'model-x', input_tokens: 1, output_tokens: 10, took: 60_000 }],
  );
  assert.deepEqual(rows(db, 'SELECT name, category, ok, ended_at - started_at AS took FROM tool_calls'), [
    { name: 'shell', category: 'shell', ok: 0, took: 1000 },
  ]);
  const counted = stats(db, { from: ms(0), to: ms(3600), timezone: 'UTC' });
  assert.deepEqual([counted.turns, counted.humanInputs, counted.toolCalls.failed, counted.agent.timeMs], [1, 1, 1, 60_000]);
});

test('a rule made after a session was collected takes its text out of the database file too', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'idid.db');
  const db = openDatabase(path);
  const onDisk = () =>
    [path, `${path}-wal`].filter((file) => existsSync(file)).some((file) => readFileSync(file).includes(MARK));
  const client = seed(db, 'A', [marked('a1', 0)], { title: `${MARK} title`, cwd: '/work/client/app' });
  const open = seed(db, 'B', [turn('b1', 100, 160)], { cwd: '/work/open' });
  assert.ok(onDisk());

  assert.deepEqual(enforcePrivacy(db, [{ level: 'stats_only', cwd: '/work/client' }]), { removed: 0, emptied: 1 });
  assert.deepEqual(texts(db, client), NO_TEXT);
  assert.equal(rows(db, `SELECT input_text FROM turns WHERE session_id = '${open}'`)[0]!.input_text, 'ask b1');
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS turns, SUM(output_tokens) AS output FROM turns'), [{ turns: 2, output: 20 }]);
  assert.ok(!onDisk());
  // Nothing left to do the next time.
  assert.deepEqual(enforcePrivacy(db, [{ level: 'stats_only', cwd: '/work/client' }]), { removed: 0, emptied: 0 });
  db.close();
});

test('a session a rule now ignores is removed with all that rested on it', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'idid.db');
  const db = openDatabase(path);
  const secret = seed(db, 'A', [marked('a1', 0), marked('a2', 100)], { repoUrl: 'https://example.com/acme/vault.git' });
  // A fork made elsewhere inherited both turns; a subagent ran under the secret session.
  const fork = seed(db, 'B', [turn('b1', 300, 360)], { history: ['a1', 'a2', 'b1'], cwd: '/work/open' });
  const sub = seed(db, 'S', [turn('s1', 10, 20, { initiator: 'agent' })], { kind: 'subagent', parentId: secret, cwd: '/work/open' });
  db.prepare("INSERT INTO claude_code_records (uuid, turn_id) VALUES ('r1', 'claude-code:a1'), ('r2', 'claude-code:b1')").run();
  const topic = upsertTopic(db, { name: 'Vault', source: 'model' });
  setTopicLinks(db, {
    sessions: [
      { sessionId: secret, links: [{ topicId: topic.id }] },
      { sessionId: fork, links: [{ topicId: topic.id }] },
    ],
    source: 'model',
    engine: 'test',
  });
  writeAnnotation(db, { kind: 'summary', sessionId: secret, startTurnId: null, endTurnId: null, value: { text: `${MARK} summary` }, source: 'user', engine: 'test' });
  // A note on the fork that rests on a turn of the secret session, and one that does not.
  writeAnnotation(db, { kind: 'summary', sessionId: fork, startTurnId: 'claude-code:a2', endTurnId: 'claude-code:b1', value: { text: `${MARK} span` }, source: 'model', engine: 'test' });
  writeAnnotation(db, { kind: 'outcome', sessionId: fork, startTurnId: null, endTurnId: null, value: { state: 'done' }, source: 'model', engine: 'test' });
  writeInsight(db, {
    kind: 'daily',
    periodStart: ms(0),
    periodEnd: ms(86_400),
    body: 'a report',
    basis: { spans: [{ sessionId: fork, startTurnId: null, endTurnId: null }], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'test',
  });

  assert.deepEqual(enforcePrivacy(db, [{ level: 'ignore', repoUrl: 'https://example.com/acme/' }]), { removed: 1, emptied: 0 });

  assert.deepEqual(rows(db, 'SELECT id FROM sessions ORDER BY id').map((each) => each.id), [fork, sub]);
  assert.deepEqual(rows(db, 'SELECT id FROM turns ORDER BY id').map((each) => each.id), ['claude-code:b1', 'claude-code:s1']);
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM tool_calls'), [{ n: 0 }]);
  // The fork's history closes up over what is gone.
  assert.deepEqual(rows(db, `SELECT idx, turn_id FROM session_turns WHERE session_id = '${fork}'`), [
    { idx: 0, turn_id: 'claude-code:b1' },
  ]);
  assert.deepEqual(rows(db, 'SELECT uuid FROM claude_code_records'), [{ uuid: 'r2' }]);
  assert.deepEqual(rows(db, 'SELECT session_id FROM topic_links'), [{ session_id: fork }]);
  assert.deepEqual(rows(db, 'SELECT session_id, kind FROM annotations'), [{ session_id: fork, kind: 'outcome' }]);
  assert.equal(rows(db, 'SELECT COUNT(*) AS n FROM insights')[0]!.n, 1);
  assert.deepEqual(rows(db, 'PRAGMA foreign_key_check'), []);
  assert.ok(![path, `${path}-wal`].filter((file) => existsSync(file)).some((file) => readFileSync(file).includes(MARK)));
  db.close();
});
