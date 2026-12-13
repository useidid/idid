import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PrivacyRule } from '../config.ts';
import { ingestSession } from '../ingest.ts';
import { privacyLevel } from '../privacy.ts';
import { transaction } from '../schema.ts';
import { parseOpenCodeSession } from '../sources/opencode.ts';
import type { OpenCodeMessageRow, OpenCodePartRow, OpenCodeSessionRow } from '../sources/opencode.ts';
import { cursorStore, emptyReport, repoUrlOf } from './files.ts';
import type { FileState, SyncReport } from './files.ts';

const PARSER_VERSION = 1;
const AGENT = 'opencode';

function openReadOnlySqlite(dbPath: string): { db: DatabaseSync; cleanup: () => void } {
  let direct: DatabaseSync | null = null;
  try {
    direct = new DatabaseSync(dbPath, { readOnly: true });
    // Probe a lightweight read to confirm WAL / shm accessibility.
    direct.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    const opened = direct;
    return { db: opened, cleanup: () => opened.close() };
  } catch {
    if (direct) {
      try {
        direct.close();
      } catch {
        // ignore close failure
      }
    }
    // Fallback for WAL databases on read-only directories where SQLite cannot create -shm.
    const tmpDir = mkdtempSync(join(tmpdir(), 'idid-opencode-'));
    const copyPath = join(tmpDir, 'opencode.db');
    copyFileSync(dbPath, copyPath);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) {
        copyFileSync(`${dbPath}${suffix}`, `${copyPath}${suffix}`);
      }
    }
    const db = new DatabaseSync(copyPath, { readOnly: true });
    return {
      db,
      cleanup: () => {
        try {
          db.close();
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    };
  }
}

/**
 * Collects OpenCode sessions from `<root>/opencode.db` (normally `~/.local/share/opencode/opencode.db`).
 * Tracks each session's `time_updated` and message/part counts in `sync_cursors` so unchanged
 * sessions are skipped on subsequent syncs.
 */
export function syncOpenCode(
  db: DatabaseSync,
  opts: { host: string; root: string; privacy: PrivacyRule[] },
): SyncReport {
  const report = emptyReport();
  const dbPath = join(opts.root, 'opencode.db');
  if (!existsSync(dbPath)) return report;

  const cursors = cursorStore(db, opts.host, AGENT, PARSER_VERSION);
  const repoUrls = new Map<string, string | null>();
  const { db: src, cleanup } = openReadOnlySqlite(dbPath);

  try {
    // Main sessions first, then subagents, oldest first.
    const sessionRows = src
      .prepare(
        `SELECT id, parent_id, directory, title, version, slug,
                time_created, time_updated, time_archived
           FROM session
          ORDER BY (parent_id IS NOT NULL) ASC, time_created ASC, id ASC`,
      )
      .all() as unknown as OpenCodeSessionRow[];

    const countsBySession = new Map<string, number>();
    for (const row of src
      .prepare('SELECT session_id, COUNT(*) AS n FROM message GROUP BY session_id')
      .all() as unknown as { session_id: string; n: number }[]) {
      countsBySession.set(row.session_id, Number(row.n));
    }
    for (const row of src
      .prepare('SELECT session_id, COUNT(*) AS n FROM part GROUP BY session_id')
      .all() as unknown as { session_id: string; n: number }[]) {
      countsBySession.set(row.session_id, (countsBySession.get(row.session_id) ?? 0) + Number(row.n));
    }

    const selectMessages = src.prepare(
      `SELECT id, session_id, time_created, time_updated, data
         FROM message
        WHERE session_id = ?
        ORDER BY time_created ASC, id ASC`,
    );
    const selectParts = src.prepare(
      `SELECT id, message_id, session_id, time_created, time_updated, data
         FROM part
        WHERE session_id = ?
        ORDER BY time_created ASC, id ASC`,
    );

    for (const sRow of sessionRows) {
      report.scanned += 1;
      const state: FileState = {
        unit: sRow.id,
        path: dbPath,
        size: countsBySession.get(sRow.id) ?? 0,
        mtime: Math.trunc(sRow.time_updated || sRow.time_created || 0),
      };
      if (cursors.unchanged(state) !== undefined) {
        report.unchanged += 1;
        continue;
      }

      try {
        const cwd = sRow.directory || null;
        if (cwd !== null && !repoUrls.has(cwd)) repoUrls.set(cwd, repoUrlOf(cwd));
        const repoUrl = cwd === null ? null : repoUrls.get(cwd)!;
        const level = privacyLevel(opts.privacy, { cwd, repoUrl });
        if (level === 'ignore') {
          cursors.save(state);
          report.parsed += 1;
          report.ignored += 1;
          continue;
        }

        const messages = selectMessages.all(sRow.id) as unknown as OpenCodeMessageRow[];
        const parts = selectParts.all(sRow.id) as unknown as OpenCodePartRow[];
        const parsed = parseOpenCodeSession({ session: sRow, messages, parts });

        const result = transaction(db, () => {
          const r = ingestSession(db, {
            host: opts.host,
            session: parsed,
            parentId: sRow.parent_id ? `${AGENT}:${sRow.parent_id}` : null,
            repoUrl,
            statsOnly: level === 'stats_only',
          });
          cursors.save(state);
          return r;
        });

        report.parsed += 1;
        report.ownTurns += result.ownTurns;
      } catch (error) {
        report.failures.push({ path: `${dbPath}#${sRow.id}`, error });
      }
    }
  } finally {
    cleanup();
  }

  return report;
}
