import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PrivacyRule } from '../config.ts';
import { ingestSession } from '../ingest.ts';
import { privacyLevel } from '../privacy.ts';
import { transaction } from '../schema.ts';
import { parseClaudeCodeTranscript } from '../sources/claude-code.ts';
import type { Json } from '../types.ts';
import { completeLines, cursorStore, emptyReport, fileState, repoUrlOf } from './files.ts';
import type { FileState, SyncReport } from './files.ts';

const PARSER_VERSION = 2;
const AGENT = 'claude-code';

/** `unit`: two copies of one subagent transcript are two units. */
interface SourceFile extends FileState {
  nativeId: string;
  /** Set for subagent transcripts: the session directory they sit in. */
  parentNativeId: string | null;
}

const sourceFile = (
  path: string,
  unit: string,
  nativeId: string,
  parentNativeId: string | null,
): SourceFile => ({ ...fileState(path, unit), nativeId, parentNativeId });

/** Layout: projects/<project>/<session>.jsonl and projects/<project>/<session>/subagents/agent-<id>.jsonl */
function discover(root: string): SourceFile[] {
  const sessions: SourceFile[] = [];
  const subagents: SourceFile[] = [];
  const projects = join(root, 'projects');
  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDir = join(projects, project.name);
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const nativeId = entry.name.slice(0, -'.jsonl'.length);
        sessions.push(sourceFile(join(projectDir, entry.name), nativeId, nativeId, null));
      } else if (entry.isDirectory()) {
        const subagentDir = join(projectDir, entry.name, 'subagents');
        if (!existsSync(subagentDir)) continue;
        for (const name of readdirSync(subagentDir)) {
          const agentId = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
          if (!agentId) continue;
          subagents.push(
            sourceFile(join(subagentDir, name), `${entry.name}/${agentId}`, agentId, entry.name),
          );
        }
      }
    }
  }
  // Oldest first, so that records shared by several files tend to stay with the older one.
  const byAge = (a: SourceFile, b: SourceFile) => a.mtime - b.mtime;
  return [...sessions.sort(byAge), ...subagents.sort(byAge)];
}

function readSubagentMeta(transcriptPath: string): Json | null {
  const path = transcriptPath.replace(/\.jsonl$/, '.meta.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Json) : null;
}

/**
 * Collects Claude Code sessions under `root` (normally ~/.claude). Files whose
 * size and mtime are unchanged are skipped; a changed file is parsed from the
 * start, which keeps forked history and still-running turns simple to handle.
 * A record found in several files is stored by the first file that brings it.
 */
export function syncClaudeCode(
  db: DatabaseSync,
  opts: { host: string; root: string; privacy: PrivacyRule[] },
): SyncReport {
  const report = emptyReport();
  const cursors = cursorStore(db, opts.host, AGENT, PARSER_VERSION);
  const repoUrls = new Map<string, string | null>();
  const readRecord = db.prepare(
    `SELECT r.turn_id FROM claude_code_records r JOIN turns t ON t.id = r.turn_id
      WHERE r.uuid = ? AND t.session_id <> ?`,
  );
  const writeRecord = db.prepare(
    `INSERT INTO claude_code_records (uuid, turn_id) VALUES (?, ?)
     ON CONFLICT(uuid) DO UPDATE SET turn_id = excluded.turn_id`,
  );
  const sessionOfCall = db.prepare(
    'SELECT t.session_id FROM tool_calls c JOIN turns t ON t.id = c.turn_id WHERE c.id = ?',
  );
  const setParent = db.prepare('UPDATE sessions SET parent_id = ? WHERE id = ?');

  for (const file of discover(opts.root)) {
    report.scanned += 1;
    if (cursors.unchanged(file) !== undefined) {
      report.unchanged += 1;
      continue;
    }
    // One unreadable file must not stop the rest. It keeps no cursor, so it is retried next run.
    try {
      const subagent = file.parentNativeId !== null;
      const sessionId = `${AGENT}:${file.nativeId}`;
      const session = parseClaudeCodeTranscript(completeLines(readFileSync(file.path)), {
        nativeId: file.nativeId,
        subagent,
        inheritedTurnOf: (uuid) => {
          const stored = readRecord.get(uuid, sessionId);
          return stored ? (stored.turn_id as string).slice(AGENT.length + 1) : null;
        },
      });
      if (subagent) {
        const meta = readSubagentMeta(file.path);
        if (meta) {
          session.title = typeof meta.description === 'string' ? meta.description : null;
          session.extra = {
            ...session.extra,
            agentType: meta.agentType,
            toolUseId: meta.toolUseId,
            spawnDepth: meta.spawnDepth,
          };
        }
      }
      let repoUrl: string | null = null;
      if (session.cwd) {
        if (!repoUrls.has(session.cwd)) repoUrls.set(session.cwd, repoUrlOf(session.cwd));
        repoUrl = repoUrls.get(session.cwd) ?? null;
      }
      const level = privacyLevel(opts.privacy, { cwd: session.cwd, repoUrl });
      if (level === 'ignore') {
        cursors.save(file);
        report.parsed += 1;
        report.ignored += 1;
        continue;
      }
      const result = transaction(db, () => {
        const result = ingestSession(db, {
          host: opts.host,
          session,
          parentId: file.parentNativeId ? `${AGENT}:${file.parentNativeId}` : null,
          repoUrl,
          statsOnly: level === 'stats_only',
        });
        for (const [uuid, turn] of session.records) writeRecord.run(uuid, `${AGENT}:${turn}`);
        // The directory a subagent transcript sits in is only a guess at its parent: a fork gets
        // copies of these files. The tool call that started the subagent settles it.
        if (typeof session.extra?.toolUseId === 'string') {
          const call = sessionOfCall.get(`${AGENT}:${session.extra.toolUseId}`);
          if (call) setParent.run(call.session_id as string, sessionId);
        }
        cursors.save(file);
        return result;
      });
      report.parsed += 1;
      report.ownTurns += result.ownTurns;
    } catch (error) {
      report.failures.push({ path: file.path, error });
    }
  }
  return report;
}
