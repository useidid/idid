import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase } from '../src/schema.ts';
import { syncOpenCode } from '../src/sync/opencode.ts';
import { rows } from './helpers.ts';

function buildOpenCodeFixture(dir: string): DatabaseSync {
  const oc = new DatabaseSync(join(dir, 'opencode.db'));
  oc.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      directory TEXT,
      title TEXT,
      version TEXT,
      slug TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return oc;
}

test('OpenCode sync parses main + subagent sessions, step-finish tokens, tool states, placeholder titles, and privacy', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idid-oc-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const oc = buildOpenCodeFixture(root);
  const t0 = 1_780_000_000_000;

  // Main session with custom title + 2-step assistant response + failed tool + subagent child
  oc.prepare(
    `INSERT INTO session (id, parent_id, directory, title, version, slug, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ses_main', null, '/work/app', 'Investigate auth timeout', '1.0', 'auth-timeout', t0, t0 + 9000, null);

  oc.prepare(
    `INSERT INTO session (id, parent_id, directory, title, version, slug, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ses_sub', 'ses_main', '/work/app', 'Explore repo (@explore subagent)', '1.0', 'explore', t0 + 2000, t0 + 5000, null);

  // Placeholder title session in ignored directory + archived session
  oc.prepare(
    `INSERT INTO session (id, parent_id, directory, title, version, slug, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ses_placeholder', null, '/work/other', 'New session - 2026-05-25T08:07:33.406Z', '1.0', null, t0 + 10_000, t0 + 15_000, t0 + 16_000);

  oc.prepare(
    `INSERT INTO session (id, parent_id, directory, title, version, slug, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ses_secret', null, '/work/secret', 'Secret stuff', '1.0', null, t0 + 20_000, t0 + 25_000, null);

  const insMsg = oc.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
  const insPart = oc.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)');

  // ses_main turn 1
  insMsg.run('msg_u1', 'ses_main', t0 + 100, t0 + 100, JSON.stringify({ role: 'user', agent: 'build', time: { created: t0 + 100 } }));
  insPart.run('prt_u1', 'msg_u1', 'ses_main', t0 + 100, t0 + 100, JSON.stringify({ type: 'text', text: 'Check why auth times out' }));

  insMsg.run(
    'msg_a1',
    'ses_main',
    t0 + 200,
    t0 + 4000,
    JSON.stringify({
      role: 'assistant',
      parentID: 'msg_u1',
      modelID: 'deepseek-v4-flash',
      finish: 'tool-calls',
      tokens: { input: 1000, output: 100, cache: { read: 500, write: 10 } },
      time: { created: t0 + 200, completed: t0 + 4000 },
    }),
  );
  insPart.run('prt_a1_t', 'msg_a1', 'ses_main', t0 + 300, t0 + 500, JSON.stringify({ type: 'text', text: 'Reading auth config first.' }));
  insPart.run(
    'prt_a1_tool1',
    'msg_a1',
    'ses_main',
    t0 + 600,
    t0 + 1500,
    JSON.stringify({
      type: 'tool',
      tool: 'read',
      callID: 'call_read_1',
      state: { status: 'completed', input: { filePath: '/work/app/auth.ts' }, output: 'export const timeout = 5000;', time: { start: t0 + 600, end: t0 + 1500 } },
    }),
  );
  insPart.run(
    'prt_a1_tool2',
    'msg_a1',
    'ses_main',
    t0 + 1600,
    t0 + 2500,
    JSON.stringify({
      type: 'tool',
      tool: 'bash',
      callID: 'call_bash_err',
      state: { status: 'error', input: { command: 'npm test\necho done' }, error: 'Exit code 1: timeout', time: { start: t0 + 1600, end: t0 + 2500 } },
    }),
  );
  insPart.run(
    'prt_a1_sf',
    'msg_a1',
    'ses_main',
    t0 + 3900,
    t0 + 3900,
    JSON.stringify({ type: 'step-finish', reason: 'tool-calls', tokens: { input: 1000, output: 100, cache: { read: 500, write: 10 } } }),
  );

  insMsg.run(
    'msg_a2',
    'ses_main',
    t0 + 5000,
    t0 + 8000,
    JSON.stringify({
      role: 'assistant',
      parentID: 'msg_u1',
      modelID: 'deepseek-v4-flash',
      finish: 'stop',
      tokens: { input: 200, output: 300, cache: { read: 1500, write: 0 } },
      time: { created: t0 + 5000, completed: t0 + 8000 },
    }),
  );
  insPart.run('prt_a2_t', 'msg_a2', 'ses_main', t0 + 7000, t0 + 8000, JSON.stringify({ type: 'text', text: 'Timeout was set to 5s; raised to 30s.' }));
  insPart.run(
    'prt_a2_sf',
    'msg_a2',
    'ses_main',
    t0 + 8000,
    t0 + 8000,
    JSON.stringify({ type: 'step-finish', reason: 'stop', tokens: { input: 200, output: 300, cache: { read: 1500, write: 0 } } }),
  );

  // ses_sub turn
  insMsg.run('msg_sub_u', 'ses_sub', t0 + 2100, t0 + 2100, JSON.stringify({ role: 'user', agent: 'explore', time: { created: t0 + 2100 } }));
  insPart.run('prt_sub_u', 'msg_sub_u', 'ses_sub', t0 + 2100, t0 + 2100, JSON.stringify({ type: 'text', text: 'List auth files' }));
  insMsg.run(
    'msg_sub_a',
    'ses_sub',
    t0 + 2200,
    t0 + 4500,
    JSON.stringify({ role: 'assistant', parentID: 'msg_sub_u', modelID: 'deepseek-v4-flash', finish: 'stop', tokens: { input: 50, output: 60, cache: { read: 0, write: 0 } }, time: { created: t0 + 2200, completed: t0 + 4500 } }),
  );
  insPart.run('prt_sub_a', 'msg_sub_a', 'ses_sub', t0 + 4500, t0 + 4500, JSON.stringify({ type: 'text', text: 'Found auth.ts' }));

  // ses_placeholder turn
  insMsg.run('msg_p_u', 'ses_placeholder', t0 + 10_100, t0 + 10_100, JSON.stringify({ role: 'user', time: { created: t0 + 10_100 } }));
  insPart.run('prt_p_u', 'msg_p_u', 'ses_placeholder', t0 + 10_100, t0 + 10_100, JSON.stringify({ type: 'text', text: 'Quick question' }));
  insMsg.run(
    'msg_p_a',
    'ses_placeholder',
    t0 + 10_200,
    t0 + 12_000,
    JSON.stringify({ role: 'assistant', parentID: 'msg_p_u', finish: 'stop', time: { created: t0 + 10_200, completed: t0 + 12_000 } }),
  );
  insPart.run('prt_p_a', 'msg_p_a', 'ses_placeholder', t0 + 12_000, t0 + 12_000, JSON.stringify({ type: 'text', text: 'Quick answer' }));

  // ses_secret turn
  insMsg.run('msg_s_u', 'ses_secret', t0 + 20_100, t0 + 20_100, JSON.stringify({ role: 'user', time: { created: t0 + 20_100 } }));
  insPart.run('prt_s_u', 'msg_s_u', 'ses_secret', t0 + 20_100, t0 + 20_100, JSON.stringify({ type: 'text', text: 'Top secret' }));

  oc.close();

  const db = openDatabase(':memory:');
  const r1 = syncOpenCode(db, {
    host: 'mac',
    root,
    privacy: [{ level: 'ignore', cwd: '/work/secret' }],
  });
  assert.deepEqual(r1, { scanned: 4, unchanged: 0, parsed: 4, ignored: 1, ownTurns: 3, failures: [] });

  assert.deepEqual(rows(db, 'SELECT id, kind, parent_id, title, cwd FROM sessions ORDER BY id'), [
    { id: 'opencode:ses_main', kind: 'main', parent_id: null, title: 'Investigate auth timeout', cwd: '/work/app' },
    { id: 'opencode:ses_placeholder', kind: 'main', parent_id: null, title: null, cwd: '/work/other' },
    { id: 'opencode:ses_sub', kind: 'subagent', parent_id: 'opencode:ses_main', title: 'Explore repo (@explore subagent)', cwd: '/work/app' },
  ]);

  const mainTurn = rows(
    db,
    "SELECT id, initiator, input_text, commentary_text, conclusion_text, status, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM turns WHERE session_id = 'opencode:ses_main'",
  );
  assert.deepEqual(mainTurn, [
    {
      id: 'opencode:msg_u1',
      initiator: 'human',
      input_text: 'Check why auth times out',
      commentary_text: 'Reading auth config first.',
      conclusion_text: 'Timeout was set to 5s; raised to 30s.',
      status: 'completed',
      model: 'deepseek-v4-flash',
      input_tokens: 1200,
      output_tokens: 400,
      cache_read_tokens: 2000,
      cache_write_tokens: 10,
    },
  ]);

  const subTurn = rows(db, "SELECT initiator FROM turns WHERE session_id = 'opencode:ses_sub'");
  assert.deepEqual(subTurn, [{ initiator: 'agent' }]);

  const calls = rows(db, 'SELECT id, name, category, target, ok, error_excerpt FROM tool_calls ORDER BY id');
  assert.deepEqual(calls, [
    {
      id: 'opencode:call_bash_err',
      name: 'bash',
      category: 'shell',
      target: 'npm test',
      ok: 0,
      error_excerpt: 'Exit code 1: timeout',
    },
    {
      id: 'opencode:call_read_1',
      name: 'read',
      category: 'file_read',
      target: '/work/app/auth.ts',
      ok: 1,
      error_excerpt: null,
    },
  ]);

  // Second sync skips all 4 unchanged sessions via sync_cursors.
  const r2 = syncOpenCode(db, {
    host: 'mac',
    root,
    privacy: [{ level: 'ignore', cwd: '/work/secret' }],
  });
  assert.deepEqual(r2, { scanned: 4, unchanged: 4, parsed: 0, ignored: 0, ownTurns: 0, failures: [] });
});
