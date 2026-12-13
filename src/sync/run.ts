import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Host, PrivacyRule } from '../config.ts';
import { enforcePrivacy } from '../privacy.ts';
import type { Agent } from '../types.ts';
import { syncAntigravity } from './antigravity.ts';
import { syncClaudeCode } from './claude-code.ts';
import { syncCodex } from './codex.ts';
import { syncDsh } from './dsh.ts';
import type { SyncReport } from './files.ts';
import { syncOpenCode } from './opencode.ts';
import { syncPi } from './pi.ts';
import { pullAsync } from './remote.ts';

type Collect = (
  db: DatabaseSync,
  opts: { host: string; root: string; privacy: PrivacyRule[] },
) => SyncReport | Promise<SyncReport>;

/** Each agent: its data directory under a home directory, what in it holds the sessions, how to collect it. */
const SOURCES: Record<Agent, { home: string; data: string; collect: Collect }> = {
  'claude-code': { home: '.claude', data: 'projects', collect: syncClaudeCode },
  codex: { home: '.codex', data: 'sessions', collect: syncCodex },
  antigravity: { home: '.gemini/antigravity', data: 'brain', collect: syncAntigravity },
  opencode: { home: '.local/share/opencode', data: 'opencode.db', collect: syncOpenCode },
  dsh: { home: '.dsh', data: 'sessions', collect: syncDsh },
  pi: { home: '.pi/agent', data: 'sessions', collect: syncPi },
};

function defaultLocalRoot(agent: Agent): string {
  if (agent === 'pi' && process.env.PI_CODING_AGENT_SESSION_DIR) {
    return resolve(process.env.PI_CODING_AGENT_SESSION_DIR);
  }
  return resolve(homedir(), SOURCES[agent].home);
}

function hasSourceData(agent: Agent, root: string): boolean {
  const source = SOURCES[agent];
  if (existsSync(join(root, source.data))) return true;
  // Pi users may set PI_CODING_AGENT_SESSION_DIR or --pi-root directly to the sessions folder.
  if (agent === 'pi' && existsSync(root)) return true;
  return false;
}

export interface SyncProgressEvent {
  phase: 'start' | 'done' | 'skip';
  host: string;
  agent: Agent;
  sessions?: number;
  ownTurns?: number;
  elapsedMs?: number;
}

/**
 * Collects from every host given, then brings what is stored in line with the
 * privacy rules. Another machine's files are first copied under `mirrors`, and
 * collected from that copy like local ones. A host or an agent that fails is
 * reported and does not stop the others. Returns whether all went well.
 */
export async function syncHosts(
  db: DatabaseSync,
  opts: {
    hosts: Host[];
    privacy: PrivacyRule[];
    mirrors: string;
    log: (line: string) => void;
    onProgress?: (ev: SyncProgressEvent) => void;
  },
): Promise<boolean> {
  const countMainFor = (hostName: string, agent: Agent): number =>
    Number(
      (
        db
          .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE host = ? AND agent = ? AND kind = 'main'`)
          .get(hostName, agent) as { n: number } | undefined
      )?.n ?? 0,
    );

  let allWell = true;
  for (const host of opts.hosts) {
    for (const agent of host.agents) {
      const source = SOURCES[agent];
      const label = `${host.name} ${agent}`;
      try {
        let root: string;
        if (host.ssh === null) {
          root = host.roots[agent] ? resolve(homedir(), host.roots[agent]!) : defaultLocalRoot(agent);
        } else {
          root = join(opts.mirrors, host.name, agent);
          opts.onProgress?.({ phase: 'start', host: host.name, agent });
          opts.log(`${label}: pulling via ssh ${host.ssh}…`);
          const present = await pullAsync({ ssh: host.ssh, root: host.roots[agent] ?? source.home, agent, mirror: root });
          if (!present) {
            opts.log(`${label}: nothing on ${host.ssh}`);
            opts.onProgress?.({ phase: 'skip', host: host.name, agent });
            continue;
          }
        }
        if (!hasSourceData(agent, root)) {
          opts.log(`${label}: nothing at ${root}`);
          opts.onProgress?.({ phase: 'skip', host: host.name, agent });
          continue;
        }
        if (host.ssh === null) {
          opts.onProgress?.({ phase: 'start', host: host.name, agent });
        }
        const startedAt = Date.now();
        const report = await source.collect(db, { host: host.name, root, privacy: opts.privacy });
        const elapsedMs = Date.now() - startedAt;
        const sessions = countMainFor(host.name, agent);
        opts.onProgress?.({ phase: 'done', host: host.name, agent, sessions, ownTurns: report.ownTurns, elapsedMs });
        opts.log(
          `${label}: ${report.scanned} files, ${report.unchanged} unchanged, ${report.parsed} parsed` +
            (report.ignored > 0 ? ` (${report.ignored} kept out by a privacy rule)` : '') +
            `, ${report.ownTurns} turns written in ${(elapsedMs / 1000).toFixed(1)}s`,
        );
        for (const { path, error } of report.failures) opts.log(`${label}: failed: ${path}: ${String(error)}`);
        if (report.failures.length > 0) allWell = false;
      } catch (error) {
        opts.log(`${label}: failed: ${String(error)}`);
        opts.onProgress?.({ phase: 'done', host: host.name, agent, sessions: countMainFor(host.name, agent) });
        allWell = false;
      }
    }
  }
  const { removed, emptied } = enforcePrivacy(db, opts.privacy);
  if (removed + emptied > 0) {
    opts.log(`privacy rules: ${removed} stored sessions removed, ${emptied} emptied of their text`);
  }
  return allWell;
}
