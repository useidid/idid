import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { PrivacyRule } from '../config.ts';
import { ingestSession } from '../ingest.ts';
import { privacyLevel } from '../privacy.ts';
import { redact } from '../redact.ts';
import { transaction } from '../schema.ts';
import { parseAntigravityTranscript } from '../sources/antigravity.ts';
import { rec, str } from '../sources/values.ts';
import { completeLines, cursorStore, emptyReport, fileState, repoUrlOf } from './files.ts';
import type { FileState, SyncReport } from './files.ts';
import type { ParsedSession } from '../types.ts';

const PARSER_VERSION = 2;
const AGENT = 'antigravity';
// The second one cuts long texts short; it is read only where the full one is missing.
const TRANSCRIPTS = ['transcript_full.jsonl', 'transcript.jsonl'];

/** Layout: brain/<conversation>/.system_generated/logs/transcript_full.jsonl */
function discover(brain: string): FileState[] {
  const files: FileState[] = [];
  // In a fixed order, so that which of two conversations keeps a shared turn does not vary.
  for (const conversation of readdirSync(brain).sort()) {
    const logs = join(brain, conversation, '.system_generated', 'logs');
    const path = TRANSCRIPTS.map((name) => join(logs, name)).find((each) => existsSync(each));
    if (path) files.push(fileState(path, conversation));
  }
  return files;
}

/** A conversation keeps one small file per subagent it started. Returns child -> parent. */
function parentsOfSubagents(brain: string): Map<string, string> {
  const parents = new Map<string, string>();
  for (const conversation of readdirSync(brain)) {
    const dir = join(brain, conversation, '.system_generated', 'subagents');
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      // Copying a Mac's files elsewhere can leave '._name' companions next to them.
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const child = str(rec(JSON.parse(readFileSync(join(dir, name), 'utf8')))?.conversationId);
      if (child) parents.set(child, conversation);
    }
  }
  return parents;
}

interface Listed {
  title: string | null;
  cwd: string | null;
  repoUrl: string | null;
}

/**
 * Decodes both native `file:///C:/...` Windows URIs and POSIX `file:///home/...` URIs
 * (e.g. mirrored from a remote Linux/macOS host onto a Windows machine).
 */
export function fileUriToPath(uri: string): string | null {
  if (!uri.startsWith('file:')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === 'file:' && parsed.pathname.startsWith('/')) {
        return decodeURIComponent(parsed.pathname);
      }
    } catch {
      // malformed URI
    }
    return null;
  }
}

/**
 * Titles and workspaces are only in the app's own index, which lists recent
 * conversations. Returns what it says of each, by conversation id.
 */
function conversationIndex(path: string): Map<string, Listed> {
  const listed = new Map<string, Listed>();
  if (!existsSync(path)) return listed;
  const index = new DatabaseSync(path, { readOnly: true });
  try {
    const repoUrls = new Map<string, string | null>();
    const rows = index.prepare('SELECT conversation_id, title, workspace_uris FROM conversation_summaries');
    for (const row of rows.iterate()) {
      // A JSON list of URIs, or nothing at all for a conversation opened outside a workspace.
      const uris: unknown = row.workspace_uris ? JSON.parse(row.workspace_uris as string) : null;
      const workspace = Array.isArray(uris) ? uris[0] : null;
      const cwd = typeof workspace === 'string' ? fileUriToPath(workspace) : null;
      if (cwd !== null && !repoUrls.has(cwd)) repoUrls.set(cwd, repoUrlOf(cwd));
      listed.set(row.conversation_id as string, {
        title: (row.title as string | null) || null,
        cwd,
        repoUrl: cwd === null ? null : repoUrls.get(cwd)!,
      });
    }
  } finally {
    index.close();
  }
  return listed;
}

/**
 * A conversation branched off together with its history starts with a copy of
 * the steps before the branch, under the same step numbers and times. A turn
 * that another conversation already holds is not stored again: this one only
 * lists it in its history. Which of the two is the original cannot be told from
 * the logs, so the one collected first keeps the turn.
 */
function withoutCopiedTurns(db: DatabaseSync, session: ParsedSession): ParsedSession {
  const held = db.prepare(
    `SELECT t.id FROM sessions s JOIN turns t ON t.session_id = s.id
      WHERE s.agent = '${AGENT}' AND s.native_id <> ?
        AND t.started_at = ? AND t.input_text = ? AND t.id LIKE ?`,
  );
  const original = new Map<string, string>();
  // Copies come first: the conversation's own work starts where they stop.
  for (const turn of session.turns) {
    if (turn.inputText === null) break;
    const step = turn.nativeId.slice(session.nativeId.length);
    const row = held.get(session.nativeId, turn.startedAt, redact(turn.inputText), `%${step}`);
    if (!row) break;
    original.set(turn.nativeId, (row.id as string).slice(AGENT.length + 1));
  }
  return {
    ...session,
    turns: session.turns.filter((turn) => !original.has(turn.nativeId)),
    history: session.history.map((id) => original.get(id) ?? id),
  };
}

/**
 * Collects Antigravity conversations under `root` (normally ~/.gemini/antigravity),
 * from the step logs the app writes next to each conversation. A changed log is
 * parsed from the start.
 */
export function syncAntigravity(
  db: DatabaseSync,
  opts: { host: string; root: string; privacy: PrivacyRule[] },
): SyncReport {
  const report = emptyReport();
  const cursors = cursorStore(db, opts.host, AGENT, PARSER_VERSION);
  const brain = join(opts.root, 'brain');
  const parents = parentsOfSubagents(brain);
  const listed = conversationIndex(join(opts.root, 'conversation_summaries.db'));
  const levelOf = (conversation: string) => {
    const known = listed.get(conversation);
    return privacyLevel(opts.privacy, { cwd: known?.cwd ?? null, repoUrl: known?.repoUrl ?? null });
  };

  for (const file of discover(brain)) {
    report.scanned += 1;
    if (cursors.unchanged(file) !== undefined) {
      report.unchanged += 1;
      continue;
    }
    // One unreadable log must not stop the rest. It keeps no cursor, so it is retried next run.
    try {
      const level = levelOf(file.unit);
      if (level === 'ignore') {
        cursors.save(file);
        report.parsed += 1;
        report.ignored += 1;
        continue;
      }
      const parent = parents.get(file.unit);
      const session = parseAntigravityTranscript(completeLines(readFileSync(file.path)), {
        nativeId: file.unit,
        subagent: parent !== undefined,
      });
      const result = transaction(db, () => {
        const result = ingestSession(db, {
          host: opts.host,
          session: withoutCopiedTurns(db, session),
          parentId: parent === undefined ? null : `${AGENT}:${parent}`,
          repoUrl: null,
          statsOnly: level === 'stats_only',
        });
        cursors.save(file);
        return result;
      });
      report.parsed += 1;
      report.ownTurns += result.ownTurns;
    } catch (error) {
      report.failures.push({ path: file.path, error });
    }
  }

  // Also for conversations that did not change: the app renames them and lists them late.
  // Conversations it no longer lists keep what was read earlier.
  const update = db.prepare('UPDATE sessions SET title = ?, cwd = ?, repo_url = ? WHERE id = ?');
  transaction(db, () => {
    for (const [conversation, known] of listed) {
      const title = known.title !== null && levelOf(conversation) === null ? redact(known.title) : null;
      update.run(title, known.cwd, known.repoUrl, `${AGENT}:${conversation}`);
    }
  });
  return report;
}
