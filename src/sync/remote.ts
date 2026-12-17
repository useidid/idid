import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { Agent } from '../types.ts';

// Never asks for a password, and gives up on a machine that does not answer.
const SSH_FLAGS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];
const SSH = `ssh ${SSH_FLAGS.join(' ')}`;

let cachedHasRsync: boolean | null = null;
function hasRsync(): boolean {
  if (cachedHasRsync !== null) return cachedHasRsync;
  const probe = spawnSync('rsync', ['--version'], { stdio: 'ignore', windowsHide: true });
  cachedHasRsync = !probe.error && probe.status === 0;
  return cachedHasRsync;
}

function shellQuotePosix(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds a read-only POSIX shell command executed over SSH when local `rsync` is absent
 * (e.g. default Windows 10/11, which ships native OpenSSH `ssh.exe` and `tar.exe`).
 * Exits 23 when the agent root directory does not exist on the remote host.
 */
export function sshTarRemoteCommand(agent: Agent, root: string): string {
  const filePatterns = WANTED[agent].filter((p) => !p.endsWith('/'));
  const findPreds = filePatterns.map((p) => `-path ${shellQuotePosix(`.${p}`)}`).join(' -o ');
  const qRoot = shellQuotePosix(root);
  return (
    `r=${qRoot}; case "$r" in /*) d="$r" ;; *) d="$HOME/$r" ;; esac; ` +
    `[ -d "$d" ] || exit 23; cd "$d" || exit 23; ` +
    `f=$(find . -type f ! -name '._*' \\( ${findPreds} \\) 2>/dev/null); ` +
    `[ -n "$f" ] || exit 0; printf '%s\\n' "$f" | tar -cf - -T -`
  );
}

function pullViaSshTarSync(opts: { ssh: string; root: string; agent: Agent; mirror: string }): boolean {
  const remoteCmd = sshTarRemoteCommand(opts.agent, opts.root);
  const sshRes = spawnSync('ssh', [...SSH_FLAGS, opts.ssh, remoteCmd], {
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (sshRes.error) throw sshRes.error;
  if (sshRes.status === 23) return false;
  if (sshRes.status !== 0) {
    throw new Error(`ssh tar from ${opts.ssh} ended with status ${sshRes.status}: ${sshRes.stderr.toString('utf8').trim()}`);
  }
  if (!sshRes.stdout || sshRes.stdout.length === 0) return true;
  const tarRes = spawnSync('tar', ['-xf', '-', '-C', opts.mirror], {
    input: sshRes.stdout,
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });
  if (tarRes.error) throw tarRes.error;
  if (tarRes.status !== 0) {
    throw new Error(`local tar extract for ${opts.ssh} ended with status ${tarRes.status}: ${tarRes.stderr.toString('utf8').trim()}`);
  }
  return true;
}

function pullViaSshTarAsync(opts: { ssh: string; root: string; agent: Agent; mirror: string }): Promise<boolean> {
  return new Promise<boolean>((resolvePull, rejectPull) => {
    const remoteCmd = sshTarRemoteCommand(opts.agent, opts.root);
    const sshChild = spawn('ssh', [...SSH_FLAGS, opts.ssh, remoteCmd], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let sshStderr = '';
    let tarStderr = '';
    let tarChild: ReturnType<typeof spawn> | null = null;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try { sshChild.kill(); } catch { /* ignore */ }
      try { tarChild?.kill(); } catch { /* ignore */ }
      rejectPull(err);
    };
    sshChild.stderr?.on('data', (chunk: Buffer | string) => {
      sshStderr += String(chunk);
    });
    sshChild.on('error', (err) => fail(err));

    let receivedBytes = false;
    let sshStatus: number | null = null;
    let tarStatus: number | null = null;
    const maybeFinish = () => {
      if (settled || sshStatus === null) return;
      if (receivedBytes && tarStatus === null) return;
      settled = true;
      if (sshStatus === 23) {
        resolvePull(false);
        return;
      }
      if (sshStatus !== 0) {
        rejectPull(new Error(`ssh tar from ${opts.ssh} ended with status ${sshStatus}: ${sshStderr.trim()}`));
        return;
      }
      if (receivedBytes && tarStatus !== 0) {
        rejectPull(new Error(`local tar extract for ${opts.ssh} ended with status ${tarStatus}: ${tarStderr.trim()}`));
        return;
      }
      resolvePull(true);
    };

    sshChild.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.length === 0) return;
      if (!tarChild) {
        receivedBytes = true;
        tarChild = spawn('tar', ['-xf', '-', '-C', opts.mirror], {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
        tarChild.stderr?.on('data', (c: Buffer | string) => {
          tarStderr += String(c);
        });
        tarChild.on('error', (err) => fail(err));
        tarChild.on('close', (tCode) => {
          tarStatus = tCode ?? 1;
          maybeFinish();
        });
        tarChild.stdin?.on('error', () => {
          // handled via tarChild close status
        });
      }
      tarChild.stdin?.write(chunk);
    });
    sshChild.stdout?.on('end', () => {
      tarChild?.stdin?.end();
    });

    sshChild.on('close', (code) => {
      sshStatus = code ?? 1;
      tarChild?.stdin?.end();
      maybeFinish();
    });
  });
}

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
    '/sessions/*/session*.jsonl',
    '/sessions/*/session*.jsonl.zstd',
    '/sessions/*/session*.jsonl.zst',
    '/sessions/*/*/',
    '/sessions/*/*/session*.jsonl',
    '/sessions/*/*/session*.jsonl.zstd',
    '/sessions/*/*/session*.jsonl.zst',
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
    '-rtz',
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
  if (!hasRsync()) return pullViaSshTarSync(opts);
  const done = spawnSync('rsync', rsyncArgs(opts.agent, `${opts.ssh}:${opts.root}`, opts.mirror), {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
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
 * Automatically falls back to native `ssh + tar` streaming when `rsync` is absent (e.g. Windows).
 */
export function pullAsync(opts: { ssh: string; root: string; agent: Agent; mirror: string }): Promise<boolean> {
  mkdirSync(opts.mirror, { recursive: true, mode: 0o700 });
  if (!hasRsync()) return pullViaSshTarAsync(opts);
  return new Promise<boolean>((resolvePull, rejectPull) => {
    const child = spawn('rsync', rsyncArgs(opts.agent, `${opts.ssh}:${opts.root}`, opts.mirror), {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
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
