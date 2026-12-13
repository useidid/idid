// Synthetic data only.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { openDatabase } from '../src/schema.ts';
import { syncHosts } from '../src/sync/run.ts';
import { completedTurn, jsonl, rows } from './helpers.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

/** A ~/.claude of some machine with one session, whose records carry cwd /work/demo. */
function claudeRoot(root: string, session: string, seconds: number) {
  mkdirSync(join(root, 'projects', '-work-demo'), { recursive: true });
  writeFileSync(
    join(root, 'projects', '-work-demo', `${session}.jsonl`),
    jsonl(completedTurn(`t-${session}`, seconds, `ask ${session}`)).map((line) => `${line}\n`).join(''),
  );
  return root;
}

const local = (name: string, root: string, agents = ['claude-code' as const]) => ({
  name,
  ssh: null,
  agents,
  roots: { 'claude-code': root },
});

test('each host is collected under its own name; one that fails does not stop the next', async (t) => {
  const dir = tempDir(t);
  const vm = claudeRoot(join(dir, 'vm'), 'S1', 0);
  const nas = claudeRoot(join(dir, 'nas'), 'S2', 100);
  // A Codex directory whose state database cannot be read.
  const broken = join(dir, 'broken');
  mkdirSync(join(broken, 'sessions'), { recursive: true });
  writeFileSync(join(broken, 'state_5.sqlite'), 'not a database, and long enough to be taken for one'.repeat(40));

  const db = openDatabase(':memory:');
  const said: string[] = [];
  const run = (privacy: Parameters<typeof syncHosts>[1]['privacy']) =>
    syncHosts(db, {
      hosts: [
        { name: 'vm', ssh: null, agents: ['claude-code', 'codex', 'antigravity'], roots: { 'claude-code': vm, codex: broken, antigravity: join(dir, 'none') } },
        local('nas', nas),
      ],
      privacy,
      mirrors: join(dir, 'mirrors'),
      log: (line) => said.push(line.replace(/in \d+\.\ds$/, 'in 0.0s')),
    });

  assert.equal(await run([]), false);
  assert.equal(said[0], 'vm claude-code: 1 files, 0 unchanged, 1 parsed, 1 turns written in 0.0s');
  assert.match(said[1]!, /^vm codex: failed: /);
  assert.equal(said[2], `vm antigravity: nothing at ${join(dir, 'none')}`);
  assert.equal(said[3], 'nas claude-code: 1 files, 0 unchanged, 1 parsed, 1 turns written in 0.0s');
  assert.deepEqual(rows(db, 'SELECT native_id, host FROM sessions ORDER BY native_id'), [
    { native_id: 'S1', host: 'vm' },
    { native_id: 'S2', host: 'nas' },
  ]);

  // A rule made afterwards reaches what both hosts already brought.
  said.length = 0;
  await run([{ level: 'ignore', cwd: '/work/demo' }]);
  assert.equal(said.at(-1), 'privacy rules: 2 stored sessions removed, 0 emptied of their text');
  assert.deepEqual(rows(db, 'SELECT COUNT(*) AS n FROM sessions'), [{ n: 0 }]);
});

test('idid sync reads its hosts and rules from the config, or takes directories as before', (t) => {
  const dir = tempDir(t);
  const vm = claudeRoot(join(dir, 'vm'), 'S1', 0);
  const nas = claudeRoot(join(dir, 'nas'), 'S2', 100);
  const config = join(dir, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      hosts: [
        { name: 'vm', agents: ['claude-code'], roots: { 'claude-code': vm } },
        { name: 'nas', agents: ['claude-code'], roots: { 'claude-code': nas } },
      ],
      privacy: [{ level: 'stats_only', cwd: '/work' }],
    }),
  );
  const idid = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, 'sync', '--config', config, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, PI_CODING_AGENT_SESSION_DIR: '' },
    });
  const stored = (path: string) => {
    const db = openDatabase(path);
    const found = rows(db, 'SELECT s.native_id, s.host, t.input_text FROM sessions s JOIN turns t ON t.session_id = s.id ORDER BY 1');
    db.close();
    return found;
  };

  const all = join(dir, 'all.db');
  const first = idid('--db', all);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^vm claude-code: 1 files, .*\nnas claude-code: 1 files, .*\ndatabase .*: 2 sessions, 2 turns, 2 tool calls\n$/);
  assert.deepEqual(stored(all), [
    { native_id: 'S1', host: 'vm', input_text: null },
    { native_id: 'S2', host: 'nas', input_text: null },
  ]);

  const one = join(dir, 'one.db');
  assert.equal(idid('--db', one, '--host', 'nas').status, 0);
  assert.deepEqual(stored(one).map((each) => each.host), ['nas']);

  const unknown = idid('--db', one, '--host', 'elsewhere');
  assert.equal(unknown.status, 2);
  assert.ok(
    unknown.stderr.trimEnd().endsWith('no host named "elsewhere" in the config, which has vm, nas'),
    `unexpected stderr: ${unknown.stderr}`,
  );

  // A directory given by hand: this machine, under the label given. The rules still apply.
  const direct = join(dir, 'direct.db');
  const absent = join(dir, 'absent');
  const byHand = idid(
    '--db',
    direct,
    '--host',
    'laptop',
    '--claude-root',
    nas,
    '--codex-root',
    absent,
    '--antigravity-root',
    absent,
    '--opencode-root',
    absent,
    '--dsh-root',
    absent,
    '--pi-root',
    absent,
  );
  assert.equal(byHand.status, 0, byHand.stderr);
  assert.deepEqual(stored(direct), [{ native_id: 'S2', host: 'laptop', input_text: null }]);
});
