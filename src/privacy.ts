import type { DatabaseSync } from 'node:sqlite';
import { normalizePrivacyCwd } from './config.ts';
import type { PrivacyLevel, PrivacyRule } from './config.ts';
import { all, transaction } from './schema.ts';

function canonicalCompareCwd(raw: string): string {
  const norm = normalizePrivacyCwd(raw);
  // Windows drive paths (`C:/...`) and UNC paths (`\\server\share`) are case-insensitive.
  return /^[A-Za-z]:\//.test(norm) || norm.startsWith('\\\\') ? norm.toLowerCase() : norm;
}

export function cwdMatchesPrefix(cwd: string | null, ruleCwd: string): boolean {
  if (cwd === null) return false;
  const target = canonicalCompareCwd(cwd);
  const base = canonicalCompareCwd(ruleCwd);
  if (target === base) return true;
  const sep = base.startsWith('\\\\') ? '\\' : '/';
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return target.startsWith(prefix);
}

function applies(rule: PrivacyRule, at: { cwd: string | null; repoUrl: string | null }): boolean {
  if ('repoUrl' in rule) return at.repoUrl !== null && at.repoUrl.startsWith(rule.repoUrl);
  return cwdMatchesPrefix(at.cwd, rule.cwd);
}

/** How a session run there is to be kept. Where several rules apply, the strictest does. */
export function privacyLevel(
  rules: PrivacyRule[],
  at: { cwd: string | null; repoUrl: string | null },
): PrivacyLevel | null {
  const levels = rules.filter((rule) => applies(rule, at)).map((rule) => rule.level);
  return levels.includes('ignore') ? 'ignore' : levels.includes('stats_only') ? 'stats_only' : null;
}

/** Removes a session with everything that rests on it. */
export function removeSession(db: DatabaseSync, id: string): void {
  const own = 'SELECT id FROM turns WHERE session_id = ?';
  // Links and notes on the session, and those of a fork that start or end on one of its turns.
  for (const table of ['topic_links', 'annotations']) {
    db.prepare(`DELETE FROM ${table} WHERE session_id = ? OR start_turn_id IN (${own}) OR end_turn_id IN (${own})`).run(
      id,
      id,
      id,
    );
  }
  for (const table of ['topic_links', 'annotations', 'insights']) {
    db.prepare(`UPDATE ${table} SET run_id = NULL WHERE run_id IN (SELECT id FROM runs WHERE session_id = ?)`).run(id);
  }
  db.prepare('DELETE FROM runs WHERE session_id = ?').run(id);
  db.prepare(`DELETE FROM claude_code_records WHERE turn_id IN (${own})`).run(id);
  db.prepare(`DELETE FROM tool_calls WHERE turn_id IN (${own})`).run(id);

  // Forks that inherited its turns lose them from their history, which is numbered anew.
  const heirs = all<{ sessionId: string }>(
    db,
    `SELECT DISTINCT session_id AS sessionId FROM session_turns WHERE turn_id IN (${own}) AND session_id <> ?`,
    id,
    id,
  );
  db.prepare(`DELETE FROM session_turns WHERE session_id = ? OR turn_id IN (${own})`).run(id, id);
  const insert = db.prepare('INSERT INTO session_turns (session_id, idx, turn_id) VALUES (?, ?, ?)');
  for (const { sessionId } of heirs) {
    const left = all<{ turnId: string }>(
      db,
      'SELECT turn_id AS turnId FROM session_turns WHERE session_id = ? ORDER BY idx',
      sessionId,
    );
    db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(sessionId);
    left.forEach(({ turnId }, idx) => insert.run(sessionId, idx, turnId));
  }
  db.prepare('DELETE FROM turns WHERE session_id = ?').run(id);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
}

/** Removes every text of a session. Returns whether there was any. */
function removeTexts(db: DatabaseSync, id: string): boolean {
  const changed = [
    `UPDATE sessions SET title = NULL WHERE id = ? AND title IS NOT NULL`,
    `UPDATE turns SET input_text = NULL, conclusion_text = NULL, commentary_text = NULL
      WHERE session_id = ?
        AND (input_text IS NOT NULL OR conclusion_text IS NOT NULL OR commentary_text IS NOT NULL)`,
    `UPDATE tool_calls SET target = NULL, error_excerpt = NULL
      WHERE turn_id IN (SELECT id FROM turns WHERE session_id = ?)
        AND (target IS NOT NULL OR error_excerpt IS NOT NULL)`,
  ].map((sql) => db.prepare(sql).run(id).changes);
  return changed.some((rows) => Number(rows) > 0);
}

/**
 * Brings what is already stored in line with the rules: a session collected
 * before a rule covered it is removed, or loses its texts. Run after each
 * collection. What it removes is also removed from the database file, which is
 * rewritten for that.
 */
export function enforcePrivacy(db: DatabaseSync, rules: PrivacyRule[]): { removed: number; emptied: number } {
  const done = transaction(db, () => {
    let removed = 0;
    let emptied = 0;
    const sessions = all<{ id: string; cwd: string | null; repoUrl: string | null }>(
      db,
      'SELECT id, cwd, repo_url AS repoUrl FROM sessions',
    );
    for (const session of sessions) {
      const level = privacyLevel(rules, session);
      if (level === 'ignore') {
        removeSession(db, session.id);
        removed += 1;
      } else if (level === 'stats_only' && removeTexts(db, session.id)) {
        emptied += 1;
      }
    }
    return { removed, emptied };
  });
  // Deleted text stays readable in the file's unused pages and in the log beside it.
  if (done.removed + done.emptied > 0) db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  return done;
}
