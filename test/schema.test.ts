import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/schema.ts';
import { rows } from './helpers.ts';

test('a new database has the model tables, the Claude Code record index and two views', () => {
  const db = openDatabase(':memory:');
  const names = (type: string) =>
    rows(db, `SELECT name FROM sqlite_schema WHERE type = '${type}' ORDER BY name`).map((row) => row.name);

  assert.deepEqual(names('table'), [
    'annotations',
    'claude_code_records',
    'insights',
    'runs',
    'session_turns',
    'sessions',
    'stalled_dismissals',
    'sync_cursors',
    'tool_calls',
    'topic_links',
    'topics',
    'turns',
  ]);
  assert.deepEqual(names('view'), ['human_actions', 'session_overview']);
});

test('an existing database is reopened as is, and a different version is refused', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'idid.db');

  const db = openDatabase(path);
  db.exec("INSERT INTO topics (id, name, source, created_at) VALUES ('t1', 'Demo', 'user', 0)");
  db.close();

  const reopened = openDatabase(path);
  assert.deepEqual(rows(reopened, 'SELECT name FROM topics'), [{ name: 'Demo' }]);
  reopened.exec('PRAGMA user_version = 99');
  reopened.close();

  assert.throws(() => openDatabase(path), /schema version 99/);
});
