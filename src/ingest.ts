import type { DatabaseSync } from 'node:sqlite';
import { redact } from './redact.ts';
import type { ParsedSession } from './types.ts';

/**
 * Hidden marker prepended to prompts launched by idid's own CLI runner.
 * Any CLI that persists transcripts to disk (e.g. agy) is tagged as `system`
 * on ingest so internal classify/report runs never pollute main sessions or
 * trigger self-classification loops.
 */
export const INTERNAL_RUN_MARKER = '<!-- idid:internal-run -->';

export interface IngestInput {
  host: string;
  session: ParsedSession;
  /** Parent known from the source itself, e.g. the session a subagent ran under. */
  parentId: string | null;
  repoUrl: string | null;
  /** Keep the numbers and none of the text: see PrivacyLevel. */
  statsOnly: boolean;
}

export interface IngestResult {
  sessionId: string;
  /** Turns this session owns. Zero means nothing was written. */
  ownTurns: number;
  /** Turns of its history that other sessions own. */
  inheritedTurns: number;
}

const COMMAND_LENGTH = 200;
const ERROR_EXCERPT_LENGTH = 300;

const json = (value: unknown) => (value === null ? null : JSON.stringify(value));
const flag = (value: boolean | null) => (value === null ? null : Number(value));

/**
 * Writes one parsed session: its row, the turns it owns with their tool calls,
 * and its full history. Every text is redacted here, before it is stored.
 * Run it inside a transaction.
 */
export function ingestSession(
  db: DatabaseSync,
  { host, session, parentId, repoUrl, statsOnly }: IngestInput,
): IngestResult {
  const clean = (text: string | null) => (text === null || statsOnly ? null : redact(text));
  const idOf = (nativeId: string) => `${session.agent}:${nativeId}`;
  const sessionId = idOf(session.nativeId);
  const inheritedTurns = session.history.length - session.turns.length;
  const firstOwn = session.turns[0];
  // A file that only repeats other sessions' history has done nothing of its own yet.
  if (!firstOwn) return { sessionId, ownTurns: 0, inheritedTurns };

  const isInternalRun =
    session.kind === 'main' &&
    session.turns.some(
      (t) => t.initiator === 'human' && (t.inputText?.trimStart().startsWith(INTERNAL_RUN_MARKER) ?? false),
    );
  const effectiveKind = isInternalRun ? 'system' : session.kind;

  // A fork's parent is the owner of the turn its own work follows.
  const forkedAfter = session.history[session.history.indexOf(firstOwn.nativeId) - 1];
  if (parentId === null && forkedAfter !== undefined) {
    const owner = db.prepare('SELECT session_id FROM turns WHERE id = ?').get(idOf(forkedAfter));
    parentId = owner!.session_id as string;
  }

  // parent_id is fixed by the first ingest.
  db.prepare(
    `INSERT INTO sessions
       (id, agent, native_id, host, kind, parent_id, cwd, repo_url, git_branch, title, extra)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       kind       = CASE WHEN excluded.kind = 'system' THEN 'system' ELSE sessions.kind END,
       parent_id  = COALESCE(sessions.parent_id, excluded.parent_id),
       cwd        = COALESCE(sessions.cwd, excluded.cwd),
       repo_url   = COALESCE(excluded.repo_url, sessions.repo_url),
       git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
       title      = COALESCE(excluded.title, sessions.title),
       extra      = excluded.extra`,
  ).run(
    sessionId,
    session.agent,
    session.nativeId,
    host,
    effectiveKind,
    parentId,
    session.cwd,
    repoUrl,
    session.gitBranch,
    clean(session.title),
    json(session.extra),
  );

  // A later parse may only move a turn forward: a shorter copy of the same
  // transcript must not overwrite a more complete one.
  const upsertTurn = db.prepare(
    `INSERT INTO turns
       (id, session_id, idx, started_at, ended_at, initiator, initiator_raw, input_text,
        conclusion_text, commentary_text, status, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, extra)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       ended_at           = excluded.ended_at,
       input_text         = excluded.input_text,
       conclusion_text    = excluded.conclusion_text,
       commentary_text    = excluded.commentary_text,
       status             = excluded.status,
       model              = excluded.model,
       input_tokens       = excluded.input_tokens,
       output_tokens      = excluded.output_tokens,
       cache_read_tokens  = excluded.cache_read_tokens,
       cache_write_tokens = excluded.cache_write_tokens,
       extra              = excluded.extra
     WHERE turns.ended_at IS NULL OR excluded.ended_at >= turns.ended_at`,
  );
  const upsertCall = db.prepare(
    `INSERT INTO tool_calls
       (id, turn_id, name, category, target, ok, started_at, ended_at, approved_by, output_bytes, error_excerpt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       ok            = COALESCE(excluded.ok, tool_calls.ok),
       ended_at      = COALESCE(excluded.ended_at, tool_calls.ended_at),
       approved_by   = COALESCE(excluded.approved_by, tool_calls.approved_by),
       output_bytes  = COALESCE(excluded.output_bytes, tool_calls.output_bytes),
       error_excerpt = COALESCE(excluded.error_excerpt, tool_calls.error_excerpt)`,
  );

  session.turns.forEach((turn, idx) => {
    const turnId = idOf(turn.nativeId);
    upsertTurn.run(
      turnId,
      sessionId,
      idx,
      turn.startedAt,
      turn.endedAt,
      turn.initiator,
      turn.initiatorRaw,
      clean(turn.inputText),
      clean(turn.conclusionText),
      clean(turn.commentaryText),
      turn.status,
      turn.model,
      turn.inputTokens,
      turn.outputTokens,
      turn.cacheReadTokens,
      turn.cacheWriteTokens,
      json(turn.extra),
    );
    for (const call of turn.toolCalls) {
      // Shortened only after redaction, so that a cut cannot leave half a secret unrecognised.
      // Commands run long; paths, URLs and patterns are kept whole.
      const target = clean(call.target);
      upsertCall.run(
        idOf(call.nativeId),
        turnId,
        call.name,
        call.category,
        call.category === 'shell' ? (target?.slice(0, COMMAND_LENGTH) ?? null) : target,
        flag(call.ok),
        call.startedAt,
        call.endedAt,
        call.approvedBy,
        call.outputBytes,
        clean(call.errorText)?.slice(0, ERROR_EXCERPT_LENGTH) ?? null,
      );
    }
  });

  // The history is rewritten as a whole. A shorter one can only come from an
  // older copy of the same transcript, and is ignored like an older turn is.
  const stored = db
    .prepare('SELECT COUNT(*) AS n FROM session_turns WHERE session_id = ?')
    .get(sessionId);
  if (session.history.length >= (stored!.n as number)) {
    db.prepare('DELETE FROM session_turns WHERE session_id = ?').run(sessionId);
    const insert = db.prepare(
      'INSERT INTO session_turns (session_id, idx, turn_id) VALUES (?, ?, ?)',
    );
    session.history.forEach((nativeId, idx) => insert.run(sessionId, idx, idOf(nativeId)));
  }

  return { sessionId, ownTurns: session.turns.length, inheritedTurns };
}
