import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { Agent } from '../types.ts';

// Never asks for a password, and gives up on a machine that does not answer.
const SSH = 'ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=4';

/**
 * What is fetched of an agent's data directory, as rsync patterns from its
 * root: the session files and the little that names and places them. All else
 * stays on the other machine: caches, locks, Codex's large history database.
 * Plain wildcards only, one per level, which every rsync understands.
 */
const WANTED: Record<Agent, string[]> = {
  'claude-code': [
    '/projects/',
    '/projects/*/',
    '/projects/*/*.jsonl',
    '/projects/*/*/',
    '/projects/*/*/subagents/',
    '/projects/*/*/subagents/agent-*.jsonl',
    '/projects/*/*/subagents/agent-*.meta.json',
  ],
  codex: [
    '/sessions/',
    '/sessions/*/',
    '/sessions/*/*/',
    '/sessions/*/*/*/',
    '/sessions/*/*/*/rollout-*.jsonl',
    '/sessions/*/*/*/rollout-*.jsonl.zst',
    '/archived_sessions/',
    '/archived_sessions/rollout-*.jsonl',
    '/archived_sessions/rollout-*.jsonl.zst',
    '/state_*.sqlite',
    '/state_*.sqlite-wal',
  ],
  antigravity: [
    '/conversation_summaries.db',
    '/conversation_summaries.db-wal',
    '/brain/',
    '/brain/*/',
    '/brain/*/.system_generated/',
    '/brain/*/.system_generated/logs/',
    '/brain/*/.system_generated/logs/transcript.jsonl',
    '/brain/*/.system_generated/logs/transcript_full.jsonl',
    '/brain/*/.system_generated/subagents/',
    '/brain/*/.system_generated/subagents/*.json',
  ],
  opencode: [
    '/opencode.db',
    '/opencode.db-wal',
  ],
  dsh: [
    '/sessions/',
    '/sessions/*/',
    '/sessions/*/session.jsonl',
    '/sessions/*/session.jsonl.zstd',
    '/sessions/*/session.jsonl.zst',
    '/sessions/*/*/',
    '/sessions/*/*/session.jsonl',
    '/sessions/*/*/session.jsonl.zstd',
    '/sessions/*/*/session.jsonl.zst',
  ],
  pi: [
    '/sessions/',
    '/sessions/*/',
    '/sessions/*/*.jsonl',
    '/sessions/*.jsonl',
    '/*.jsonl',
  ],
};

/**
 * The rsync arguments that make `mirror` a copy of the wanted part of `source`.
 * It only reads from the source. --delete removes from the mirror what is gone
 * from the source; files of the mirror that match no pattern are left alone.
 */
export function rsyncArgs(agent: Agent, source: string, mirror: string): string[] {
  return [
    '-rt',
    '--delete',
    '-e',
    SSH,
    // Companion files macOS leaves next to files on some disks.
    '--exclude=._*',
    ...WANTED[agent].map((pattern) => `--include=${pattern}`),
    '--exclude=*',
    `${source}/`,
    `${mirror}/`,
  ];
}

/**
 * Brings the local copy of another machine's sessions up to date, over ssh.
 * Returns false (without throwing) when the agent's root directory does not exist on the remote host.
 */
export function pull(opts: { ssh: string; root: string; agent: Agent; mirror: string }): boolean {
  mkdirSync(opts.mirror, { recursive: true, mode: 0o700 });
  const done = spawnSync('rsync', rsyncArgs(opts.agent, `${opts.ssh}:${opts.root}`, opts.mirror), {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (done.error) throw done.error;
  // 23 with "No such file or directory": agent is simply not installed on that machine.
  if (done.status === 23 && /No such file or directory/i.test(done.stderr)) {
    return false;
  }
  // 24: a file went away while being read, which happens to sessions in use.
  if (done.status !== 0 && done.status !== 24) {
    throw new Error(`rsync from ${opts.ssh} ended with status ${done.status}: ${done.stderr.trim()}`);
  }
  return true;
}

/**
 * Non-blocking version of `pull` used by the HTTP server & `syncHosts` so SSH rsync
 * transfers never freeze the Node event loop or stall live sync progress polling.
 */
export function pullAsync(opts: { ssh: string; root: string; agent: Agent; mirror: string }): Promise<boolean> {
  mkdirSync(opts.mirror, { recursive: true, mode: 0o700 });
  return new Promise<boolean>((resolvePull, rejectPull) => {
    const child = spawn('rsync', rsyncArgs(opts.agent, `${opts.ssh}:${opts.root}`, opts.mirror), {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => rejectPull(err));
    child.on('close', (status) => {
      if (status === 23 && /No such file or directory/i.test(stderr)) {
        resolvePull(false);
        return;
      }
      if (status !== 0 && status !== 24) {
        rejectPull(new Error(`rsync from ${opts.ssh} ended with status ${status}: ${stderr.trim()}`));
        return;
      }
      resolvePull(true);
    });
  });
}
