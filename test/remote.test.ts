import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { rsyncArgs } from '../src/sync/remote.ts';
import type { Agent } from '../src/types.ts';

test('another machine is only read from, over ssh that never waits for a password', () => {
  const args = rsyncArgs('antigravity', 'mac:.gemini/antigravity', '/home/me/.idid/mirrors/mac/antigravity');
  assert.deepEqual(args, [
    '-rtz',
    '--delete',
    '-e',
    'ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4',
    '--exclude=._*',
    '--include=/conversation_summaries.db',
    '--include=/conversation_summaries.db-wal',
    '--include=/brain/',
    '--include=/brain/*/',
    '--include=/brain/*/.system_generated/',
    '--include=/brain/*/.system_generated/logs/',
    '--include=/brain/*/.system_generated/logs/transcript.jsonl',
    '--include=/brain/*/.system_generated/logs/transcript_full.jsonl',
    '--include=/brain/*/.system_generated/subagents/',
    '--include=/brain/*/.system_generated/subagents/*.json',
    '--exclude=*',
    'mac:.gemini/antigravity/',
    '/home/me/.idid/mirrors/mac/antigravity/',
  ]);
  for (const agent of ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'] as const) {
    const all = rsyncArgs(agent, 'mac:x', '/m');
    // The source comes second to last: rsync writes to the last path only.
    assert.deepEqual(all.slice(-2), ['mac:x/', '/m/']);
    // Nothing that would change or remove files on the other side.
    assert.ok(!all.some((arg) => /^--(remove-source-files|delete-excluded)$/.test(arg)));
    assert.equal(all.at(-3), '--exclude=*');
  }
});

// The patterns are checked with rsync itself, copying between two local directories.
const rsync = spawnSync('rsync', ['--version']).status === 0;
const noRsync = rsync ? false : 'rsync is not installed';

function tree(t: TestContext, files: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const file of files) {
    mkdirSync(dirname(join(dir, 'source', file)), { recursive: true });
    writeFileSync(join(dir, 'source', file), file);
  }
  const mirror = join(dir, 'mirror');
  mkdirSync(mirror);
  const copy = (agent: Agent) => {
    const done = spawnSync('rsync', rsyncArgs(agent, join(dir, 'source'), mirror), { encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
    return (readdirSync(mirror, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(mirror.length + 1))
      .sort();
  };
  return { source: join(dir, 'source'), mirror, copy };
}

test('of Claude Code, the session files and subagent files are fetched', { skip: noRsync }, (t) => {
  const { copy } = tree(t, [
    'projects/-work-demo/S1.jsonl',
    'projects/-work-demo/S1/subagents/agent-a1.jsonl',
    'projects/-work-demo/S1/subagents/agent-a1.meta.json',
    'projects/-work-demo/S1/tool-results/big.txt',
    'projects/-work-demo/._S1.jsonl',
    'projects/-work-demo/memory/MEMORY.md',
    'history.jsonl',
    '.credentials.json',
    'settings.json',
    'todos/x.json',
  ]);
  assert.deepEqual(copy('claude-code'), [
    'projects/-work-demo/S1.jsonl',
    'projects/-work-demo/S1/subagents/agent-a1.jsonl',
    'projects/-work-demo/S1/subagents/agent-a1.meta.json',
  ]);
});

test('of Codex, the rollouts and the small state database are fetched, not the large history', { skip: noRsync }, (t) => {
  const { source, mirror, copy } = tree(t, [
    'sessions/2026/01/01/rollout-a.jsonl',
    'sessions/2026/01/02/rollout-b.jsonl.zst',
    'sessions/2026/01/02/._rollout-b.jsonl.zst',
    'sessions/2026/01/02/rollout-b.jsonl.lock',
    'archived_sessions/rollout-c.jsonl',
    'state_5.sqlite',
    'state_5.sqlite-wal',
    'state_5.sqlite-shm',
    'thread_history_1.sqlite',
    'auth.json',
    'config.toml',
    'log/codex.log',
  ]);
  const wanted = [
    'archived_sessions/rollout-c.jsonl',
    'sessions/2026/01/01/rollout-a.jsonl',
    'sessions/2026/01/02/rollout-b.jsonl.zst',
    'state_5.sqlite',
    'state_5.sqlite-wal',
  ];
  assert.deepEqual(copy('codex'), wanted);

  // A rollout gone from the source goes from the copy; what reading the copy left beside it stays.
  rmSync(join(source, 'sessions/2026/01/01/rollout-a.jsonl'));
  writeFileSync(join(mirror, 'state_5.sqlite-shm'), 'made by reading the copy');
  assert.deepEqual(copy('codex'), [...wanted.filter((file) => !file.endsWith('rollout-a.jsonl')), 'state_5.sqlite-shm'].sort());
});

test('of Antigravity, the step logs, the subagent records and the index are fetched', { skip: noRsync }, (t) => {
  const { copy } = tree(t, [
    'brain/c1/.system_generated/logs/transcript.jsonl',
    'brain/c1/.system_generated/logs/transcript_full.jsonl',
    'brain/c1/.system_generated/logs/transcript_chunk_0001.jsonl',
    'brain/c1/.system_generated/subagents/s1.json',
    'brain/c1/.system_generated/subagents/._s1.json',
    'brain/c1/.system_generated/steps/1/output.txt',
    'brain/c1/notes.md',
    'conversation_summaries.db',
    'conversation_summaries.db-wal',
    'conversations/c1.pb',
    'user_settings.pb',
  ]);
  assert.deepEqual(copy('antigravity'), [
    'brain/c1/.system_generated/logs/transcript.jsonl',
    'brain/c1/.system_generated/logs/transcript_full.jsonl',
    'brain/c1/.system_generated/subagents/s1.json',
    'conversation_summaries.db',
    'conversation_summaries.db-wal',
  ]);
});

test('of OpenCode, DSH, and Pi, only their session stores and transcripts are fetched', { skip: noRsync }, (t) => {
  const oc = tree(t, [
    'opencode.db',
    'opencode.db-wal',
    'opencode.db-shm',
    'log/app.log',
    'snapshot/blob1',
  ]);
  assert.deepEqual(oc.copy('opencode'), ['opencode.db', 'opencode.db-wal']);

  const dsh = tree(t, [
    'sessions/--work-demo--/session-a/session.jsonl.zstd',
    'sessions/--work-demo--/session-b/session.jsonl',
    'sessions/--work-demo--/session-a/._session.jsonl.zstd',
    'sessions/session-flat/session.jsonl.zst',
    'credentials.json',
    'cache/tmp.bin',
  ]);
  assert.deepEqual(dsh.copy('dsh'), [
    'sessions/--work-demo--/session-a/session.jsonl.zstd',
    'sessions/--work-demo--/session-b/session.jsonl',
    'sessions/session-flat/session.jsonl.zst',
  ]);

  const pi = tree(t, [
    'sessions/--work-demo--/2026-12-01_s1.jsonl',
    'sessions/flat.jsonl',
    'settings.json',
    'auth.json',
  ]);
  assert.deepEqual(pi.copy('pi'), [
    'sessions/--work-demo--/2026-12-01_s1.jsonl',
    'sessions/flat.jsonl',
  ]);
});
