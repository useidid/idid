import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PrivacyRule } from '../config.ts';
import { ingestSession } from '../ingest.ts';
import { privacyLevel } from '../privacy.ts';
import { redact } from '../redact.ts';
import { transaction } from '../schema.ts';
import { parseCodexRollout } from '../sources/codex.ts';
import type { CodexRollout } from '../sources/codex.ts';
import type { ParsedSession } from '../types.ts';
import { cursorStore, emptyReport, fileState, linesOf, repoUrlOf, withoutCredentials } from './files.ts';
import type { FileState, SyncReport } from './files.ts';

const PARSER_VERSION = 1;
const AGENT = 'codex';

// rollout-<local time>-<thread id>.jsonl, compressed to .jsonl.zst once it is old. A file a
// thread moved to after being taken back to an earlier point has an id of its own after the
// thread's: rollout-<local time>-<thread id>_<file id>.jsonl
const ROLLOUT =
  /^(rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f-]{36})(?:_([0-9a-f-]{36}))?)\.jsonl(\.zst)?$/;

interface RolloutFile extends FileState {
  threadId: string;
  /** What another file's history_base calls this file: its own id, or the thread's. */
  key: string;
  createdAt: string;
  archived: boolean;
}

/** What is kept of a file so that a fork can be traced through it without reading it again. */
interface Outline {
  base: CodexRollout['base'];
  /** [ordinal, turn id] of every turn started in the file. */
  turns: [number, string][];
}

function* rolloutsUnder(dir: string, archived: boolean): Generator<RolloutFile> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* rolloutsUnder(path, archived);
    const name = ROLLOUT.exec(entry.name);
    if (!name) continue;
    yield {
      ...fileState(path, name[1]!),
      threadId: name[3]!,
      key: name[4] ?? name[3]!,
      createdAt: name[2]!,
      archived,
    };
  }
}

/** Layout: sessions/<year>/<month>/<day>/rollout-*.jsonl[.zst] and archived_sessions/rollout-*.jsonl[.zst] */
function discover(root: string): RolloutFile[][] {
  const files = [
    ...rolloutsUnder(join(root, 'sessions'), false),
    ...rolloutsUnder(join(root, 'archived_sessions'), true),
  ];
  // Oldest first: a thread is collected before the forks and subagents that copy from it,
  // so a turn found in several files stays with the thread it was first written in.
  files.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.unit.localeCompare(b.unit));
  const threads = new Map<string, RolloutFile[]>();
  for (const file of files) {
    const thread = threads.get(file.threadId);
    if (thread) thread.push(file);
    else threads.set(file.threadId, [file]);
  }
  return [...threads.values()];
}

const stateDatabase = (root: string): string | null => {
  const versions = readdirSync(root)
    .map((name) => /^state_(\d+)\.sqlite$/.exec(name))
    .filter((name) => name !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  return versions[0] ? join(root, versions[0][0]) : null;
};

/**
 * Names and the archived flag live in Codex's own database, and change without
 * the rollout changing, so they are read afresh on every run. Its `title` column
 * is left alone: where a thread has no name it only repeats the first message.
 */
function applyThreadIndex(db: DatabaseSync, path: string, privacy: PrivacyRule[]): void {
  const state = new DatabaseSync(path, { readOnly: true });
  try {
    const stored = db.prepare(
      "SELECT title, cwd, repo_url, json_extract(extra, '$.archived') AS archived FROM sessions WHERE id = ?",
    );
    const pending: { title: string | null; archived: 0 | 1; id: string }[] = [];
    for (const thread of state.prepare('SELECT * FROM threads').iterate()) {
      const id = `${AGENT}:${thread.id}`;
      const session = stored.get(id);
      if (!session) continue;
      const kept = privacyLevel(privacy, {
        cwd: session.cwd as string | null,
        repoUrl: session.repo_url as string | null,
      });
      const nextTitle = typeof thread.name === 'string' && thread.name && kept === null ? redact(thread.name) : null;
      const nextArchived: 0 | 1 = thread.archived ? 1 : 0;
      if (((session.title as string | null) ?? null) === nextTitle && Boolean(session.archived) === Boolean(nextArchived)) {
        continue;
      }
      pending.push({ title: nextTitle, archived: nextArchived, id });
    }
    if (pending.length === 0) return;
    const update = db.prepare(
      `UPDATE sessions SET
         title = ?,
         extra = CASE WHEN ? THEN json_set(COALESCE(extra, '{}'), '$.archived', json('true'))
                      ELSE json_remove(extra, '$.archived') END
       WHERE id = ?`,
    );
    transaction(db, () => {
      for (const row of pending) {
        update.run(row.title, row.archived, row.id);
      }
    });
  } finally {
    state.close();
  }
}

/**
 * Collects Codex threads under `root` (normally ~/.codex). A thread whose files
 * are all unchanged is skipped; otherwise all of its files are read again.
 *
 * A fork made by copying repeats its parent's turns under the same ids: each
 * turn stays with the first thread that has it, and the fork lists it as
 * inherited history. A fork that only points at its parent (history_base) takes
 * the parent's turns up to the ordinal it was cut at.
 */
export async function syncCodex(
  db: DatabaseSync,
  opts: { host: string; root: string; privacy: PrivacyRule[] },
): Promise<SyncReport> {
  const report = emptyReport();
  const cursors = cursorStore(db, opts.host, AGENT, PARSER_VERSION);
  const ownerOf = db.prepare('SELECT session_id FROM turns WHERE id = ?');
  const outlines = new Map<string, Outline>();

  const historyUpTo = (base: Outline['base']): string[] => {
    const file = base && outlines.get(base.key);
    if (!file) return []; // not forked, or forked from a file that is gone
    const before = file.turns.filter(([ordinal]) => ordinal < base.end).map(([, id]) => id);
    return [...historyUpTo(file.base), ...before];
  };

  for (const files of discover(opts.root)) {
    report.scanned += files.length;
    const saved = files.map((file) => cursors.unchanged(file));
    if (saved.every((cursor) => cursor !== undefined)) {
      files.forEach((file, i) => outlines.set(file.key, JSON.parse(saved[i]!) as Outline));
      report.unchanged += files.length;
      continue;
    }
    // One unreadable thread must not stop the rest. It keeps no cursor, so it is retried next run.
    try {
      // Read line by line: a compressed rollout can hold gigabytes.
      const rollouts: CodexRollout[] = [];
      for (const file of files) rollouts.push(await parseCodexRollout(linesOf(file.path)));
      const outlineOf = (rollout: CodexRollout): Outline => ({
        base: rollout.base,
        turns: rollout.turns.map((turn) => [turn.ordinal, turn.nativeId]),
      });
      files.forEach((file, i) => outlines.set(file.key, outlineOf(rollouts[i]!)));

      const thread = rollouts[0]!;
      const sessionId = `${AGENT}:${thread.threadId}`;
      const repoUrl =
        (thread.repoUrl && withoutCredentials(thread.repoUrl)) || (thread.cwd ? repoUrlOf(thread.cwd) : null);
      const level = privacyLevel(opts.privacy, { cwd: thread.cwd, repoUrl });
      const saveCursors = () =>
        files.forEach((file, i) => cursors.save(file, JSON.stringify(outlineOf(rollouts[i]!))));
      if (level === 'ignore') {
        transaction(db, saveCursors);
        report.parsed += files.length;
        report.ignored += files.length;
        continue;
      }
      const turns = [...new Map(rollouts.flatMap((r) => r.turns).map((turn) => [turn.nativeId, turn])).values()];
      const session: ParsedSession = {
        agent: AGENT,
        nativeId: thread.threadId,
        kind: thread.kind,
        cwd: thread.cwd,
        gitBranch: thread.gitBranch,
        title: null,
        extra: { ...thread.extra, archived: files.some((file) => file.archived) || undefined },
        turns: turns.filter((turn) => {
          const owner = ownerOf.get(`${AGENT}:${turn.nativeId}`);
          return !owner || owner.session_id === sessionId;
        }),
        history: [
          ...new Set([
            // Turns of a thread that was not stored (a privacy rule, a file that failed) are left out.
            ...historyUpTo(thread.base).filter((id) => ownerOf.get(`${AGENT}:${id}`) !== undefined),
            ...turns.map((turn) => turn.nativeId),
          ]),
        ],
      };
      const result = transaction(db, () => {
        const result = ingestSession(db, {
          host: opts.host,
          session,
          parentId: thread.parentThreadId && `${AGENT}:${thread.parentThreadId}`,
          repoUrl,
          statsOnly: level === 'stats_only',
        });
        saveCursors();
        return result;
      });
      report.parsed += files.length;
      report.ownTurns += result.ownTurns;
    } catch (error) {
      report.failures.push({ path: files[0]!.path, error });
    }
  }

  const state = stateDatabase(opts.root);
  if (state) applyThreadIndex(db, state, opts.privacy);
  return report;
}
