import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PrivacyRule } from '../config.ts';
import { ingestSession } from '../ingest.ts';
import { privacyLevel } from '../privacy.ts';
import { transaction } from '../schema.ts';
import { parseDshSession } from '../sources/dsh.ts';
import { cursorStore, emptyReport, fileState, linesOf, repoUrlOf } from './files.ts';
import type { FileState, SyncReport } from './files.ts';

const PARSER_VERSION = 3;
const AGENT = 'dsh';
const SESSION_FILE = /^session(?:\.v\d+)?\.jsonl(\.zstd|\.zst)?$/;

function* sessionFilesUnder(dir: string): Generator<FileState> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* sessionFilesUnder(path);
    } else if (entry.isFile() && SESSION_FILE.test(entry.name)) {
      const unit = basename(dirname(path)) || entry.name;
      yield fileState(path, unit);
    }
  }
}

/**
 * Collects DeepSeek Harness sessions under `<root>/sessions` (normally `~/.dsh/sessions`),
 * supporting both compressed (`session.jsonl.zstd` / `.zst`) and plain `session.jsonl` files.
 */
export async function syncDsh(
  db: DatabaseSync,
  opts: { host: string; root: string; privacy: PrivacyRule[] },
): Promise<SyncReport> {
  const report = emptyReport();
  const sessionsDir = join(opts.root, 'sessions');
  if (!existsSync(sessionsDir)) return report;

  const cursors = cursorStore(db, opts.host, AGENT, PARSER_VERSION);
  const repoUrls = new Map<string, string | null>();
  const files = [...sessionFilesUnder(sessionsDir)].sort((a, b) => a.mtime - b.mtime || a.unit.localeCompare(b.unit));

  for (const file of files) {
    report.scanned += 1;
    if (cursors.unchanged(file) !== undefined) {
      report.unchanged += 1;
      continue;
    }

    try {
      const session = await parseDshSession(linesOf(file.path), { fallbackId: file.unit });
      if (session.cwd !== null && !repoUrls.has(session.cwd)) repoUrls.set(session.cwd, repoUrlOf(session.cwd));
      const repoUrl = session.cwd === null ? null : repoUrls.get(session.cwd)!;
      const level = privacyLevel(opts.privacy, { cwd: session.cwd, repoUrl });

      if (level === 'ignore') {
        cursors.save(file);
        report.parsed += 1;
        report.ignored += 1;
        continue;
      }

      const result = transaction(db, () => {
        const r = ingestSession(db, {
          host: opts.host,
          session,
          parentId: null,
          repoUrl,
          statsOnly: level === 'stats_only',
        });
        cursors.save(file);
        return r;
      });

      report.parsed += 1;
      report.ownTurns += result.ownTurns;
    } catch (error) {
      report.failures.push({ path: file.path, error });
    }
  }

  return report;
}
