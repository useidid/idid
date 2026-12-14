import type { DatabaseSync } from 'node:sqlite';
import { all, get } from '../schema.ts';
import type {
  Initiator,
  Ms,
  OutcomeState,
  SessionKind,
  Span,
  ToolCategory,
  TurnStatus,
} from '../types.ts';
import { InputError } from '../errors.ts';
import { DEFAULT_MAX_IDLE_GAP_MINUTES, agentTimeBySession } from './agent-time.ts';

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface SessionFilter {
  /** Nothing before this instant. */
  from?: Ms;
  /** Nothing at or after this instant. */
  to?: Ms;
  agent?: string;
  host?: string;
  /** Part of the repository URL or of the working directory. */
  project?: string;
  /** Linked to this topic or to one of its subtopics. */
  topicId?: string;
  /** Restrict results to these exact session IDs. */
  sessionIds?: string[];
}

/** The ids of a topic and of everything nested under it. */
export function topicWithSubtopics(db: DatabaseSync, topicId: string): string[] {
  const rows = all<{ id: string }>(
    db,
    `WITH RECURSIVE tree(id) AS (
       SELECT id FROM topics WHERE id = ?
       UNION ALL
       SELECT t.id FROM topics t JOIN tree ON t.parent_id = tree.id)
     SELECT id FROM tree`,
    topicId,
  );
  if (rows.length === 0) throw new InputError(`topic not found: ${topicId}`);
  return rows.map((row) => row.id);
}

/** Conditions on `sessions s` for the parts of a filter that describe a session. */
function sessionConditions(db: DatabaseSync, filter: SessionFilter) {
  const where: string[] = ['s.ignored = 0'];
  const params: (string | number)[] = [];
  if (filter.agent !== undefined) {
    where.push('s.agent = ?');
    params.push(filter.agent);
  }
  if (filter.host !== undefined) {
    where.push('s.host = ?');
    params.push(filter.host);
  }
  if (filter.project !== undefined) {
    where.push(`instr(COALESCE(s.repo_url, '') || ' ' || COALESCE(s.cwd, ''), ?) > 0`);
    params.push(filter.project);
  }
  if (filter.topicId !== undefined) {
    where.push(
      `EXISTS (SELECT 1 FROM topic_links l WHERE l.session_id = s.id
                 AND l.topic_id IN (SELECT value FROM json_each(?)))`,
    );
    params.push(JSON.stringify(topicWithSubtopics(db, filter.topicId)));
  }
  if (filter.sessionIds !== undefined) {
    if (filter.sessionIds.length === 0) {
      where.push('1 = 0');
    } else {
      where.push(`s.id IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(filter.sessionIds));
    }
  }
  return { where, params };
}

function clip(text: string | null, limit: number | undefined): string | null {
  if (text === null || limit === undefined || text.length <= limit) return text;
  return `${text.slice(0, limit)}… [+${text.length - limit} chars]`;
}

/**
 * Where a span starts and ends in its session's full history. Throws when the
 * session is unknown or a turn is not part of that history.
 */
export function spanBounds(db: DatabaseSync, span: Span): { first: number; last: number } {
  const { size } = get<{ size: number }>(
    db,
    'SELECT COUNT(*) AS size FROM session_turns WHERE session_id = ?',
    span.sessionId,
  )!;
  if (size === 0) throw new InputError(`session not found: ${span.sessionId}`);
  const position = (turnId: string) => {
    const row = get<{ idx: number }>(
      db,
      'SELECT idx FROM session_turns WHERE session_id = ? AND turn_id = ?',
      span.sessionId,
      turnId,
    );
    if (!row) throw new InputError(`turn ${turnId} is not part of session ${span.sessionId}`);
    return row.idx;
  };
  const first = span.startTurnId === null ? 0 : position(span.startTurnId);
  const last = span.endTurnId === null ? size - 1 : position(span.endTurnId);
  if (first > last) {
    throw new InputError(`the span ends (${span.endTurnId}) before it starts (${span.startTurnId})`);
  }
  return { first, last };
}

// ---------------------------------------------------------------------------
// overview: a light list of sessions
// ---------------------------------------------------------------------------

export interface OverviewOptions extends SessionFilter {
  /** Default: main sessions only. */
  kind?: SessionKind;
  /**
   * unlinked: sessions with no topic. stale: sessions that changed since they
   * were last analysed, or never were (by `analyzer`, if given).
   */
  only?: 'unlinked' | 'stale';
  analyzer?: string;
  limit?: number;
  offset?: number;
  /** Longest excerpt of an input or a reply. */
  textLimit?: number;
}

export interface SessionSummary {
  id: string;
  agent: string;
  host: string;
  kind: SessionKind;
  parentId: string | null;
  title: string | null;
  /** Repository URL, or the working directory when there is none. */
  project: string | null;
  gitBranch: string | null;
  startedAt: Ms;
  lastActiveAt: Ms;
  /** Turns counted in totals for this session. */
  ownTurns: number;
  /** Turns of its history that another session owns and is counted for. */
  inheritedTurns: number;
  humanTurns: number;
  subagents: number;
  /** Time the agent worked in its own turns, idle stretches cut as in the stats. */
  agentTimeMs: number;
  tokens: Tokens;
  firstInput: string | null;
  /** Set when the session typed nothing itself and the input shown comes from its inherited history. */
  firstInputInherited?: true;
  lastInput: string | null;
  lastConclusion: string | null;
  lastStatus: TurnStatus;
  /** Changes whenever the session's last turn does. */
  fingerprint: string;
  topics: { id: string; name: string }[];
  summary: string | null;
  outcome: { state: OutcomeState; note?: string } | null;
}

interface OverviewRow
  extends Omit<SessionSummary, 'tokens' | 'topics' | 'summary' | 'outcome' | 'agentTimeMs'> {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

export function overview(
  db: DatabaseSync,
  opts: OverviewOptions = {},
): { total: number; sessions: SessionSummary[] } {
  const { where, params } = sessionConditions(db, opts);
  where.push('s.kind = ?');
  params.push(opts.kind ?? 'main');
  if (opts.from !== undefined) {
    where.push('o.last_active_at >= ?');
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    where.push('o.started_at < ?');
    params.push(opts.to);
  }
  if (opts.only === 'unlinked') {
    where.push('NOT EXISTS (SELECT 1 FROM topic_links l WHERE l.session_id = s.id)');
  }
  if (opts.only === 'stale') {
    where.push(
      `NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id
                     AND r.input_fingerprint = o.fingerprint
                     ${opts.analyzer === undefined ? '' : 'AND r.analyzer = ?'})`,
    );
    if (opts.analyzer !== undefined) params.push(opts.analyzer);
  }
  const matching = `FROM sessions s JOIN session_overview o ON o.session_id = s.id
                    WHERE ${where.join(' AND ')}`;

  const { total } = get<{ total: number }>(db, `SELECT COUNT(*) AS total ${matching}`, ...params)!;
  const rows = all<OverviewRow>(
    db,
    `SELECT s.id, s.agent, s.host, s.kind, s.parent_id AS parentId, s.title,
            COALESCE(s.repo_url, s.cwd) AS project, s.git_branch AS gitBranch,
            o.started_at AS startedAt, o.last_active_at AS lastActiveAt,
            o.turn_count AS ownTurns,
            (SELECT COUNT(*) FROM session_turns WHERE session_id = s.id) - o.turn_count AS inheritedTurns,
            o.human_turn_count AS humanTurns,
            (SELECT COUNT(*) FROM sessions c WHERE c.parent_id = s.id AND c.kind = 'subagent') AS subagents,
            o.input_tokens AS inputTokens, o.output_tokens AS outputTokens,
            o.cache_read_tokens AS cacheReadTokens, o.cache_write_tokens AS cacheWriteTokens,
            o.first_input AS firstInput, o.last_input AS lastInput,
            o.last_conclusion AS lastConclusion, o.last_status AS lastStatus, o.fingerprint
     ${matching}
     ORDER BY o.last_active_at DESC, s.id
     LIMIT ? OFFSET ?`,
    ...params,
    opts.limit ?? 30,
    opts.offset ?? 0,
  );

  const ids = JSON.stringify(rows.map((row) => row.id));
  const agentTime = agentTimeBySession(
    db,
    rows.map((row) => row.id),
    DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000,
  );
  const topics = Map.groupBy(
    all<{ sessionId: string; id: string; name: string }>(
      db,
      `SELECT DISTINCT l.session_id AS sessionId, t.id, t.name
         FROM topic_links l JOIN topics t ON t.id = l.topic_id
        WHERE l.session_id IN (SELECT value FROM json_each(?))
        ORDER BY t.name`,
      ids,
    ),
    (row) => row.sessionId,
  );
  // Ordered so that the row to show comes last: the user's if there is one, else the newest.
  const notes = new Map<string, string>();
  for (const note of all<{ sessionId: string; kind: string; value: string }>(
    db,
    `SELECT session_id AS sessionId, kind, value FROM annotations
      WHERE start_turn_id IS NULL AND end_turn_id IS NULL
        AND session_id IN (SELECT value FROM json_each(?))
      ORDER BY source = 'user', created_at, rowid`,
    ids,
  )) {
    notes.set(`${note.kind} ${note.sessionId}`, note.value);
  }
  const inheritedInput = db.prepare(
    `SELECT t.input_text AS text FROM session_turns st JOIN turns t ON t.id = st.turn_id
      WHERE st.session_id = ? AND t.initiator = 'human' ORDER BY st.idx LIMIT 1`,
  );

  const sessions = rows.map((row): SessionSummary => {
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ...session } = row;
    const summary = notes.get(`summary ${row.id}`);
    const outcome = notes.get(`outcome ${row.id}`);
    // Not a session whose own input merely has no text stored: one kept for its numbers only.
    const inherited =
      row.humanTurns === 0
        ? (inheritedInput.get(row.id) as { text: string | null } | undefined)
        : undefined;
    return {
      ...session,
      agentTimeMs: agentTime.get(row.id)!,
      firstInput: clip(inherited ? inherited.text : row.firstInput, opts.textLimit ?? 200),
      ...(inherited ? { firstInputInherited: true } : {}),
      lastInput: clip(row.lastInput, opts.textLimit ?? 200),
      lastConclusion: clip(row.lastConclusion, opts.textLimit ?? 200),
      tokens: {
        input: inputTokens ?? 0,
        output: outputTokens ?? 0,
        cacheRead: cacheReadTokens ?? 0,
        cacheWrite: cacheWriteTokens ?? 0,
      },
      topics: (topics.get(row.id) ?? []).map(({ id, name }) => ({ id, name })),
      summary: summary === undefined ? null : (JSON.parse(summary) as { text: string }).text,
      outcome: outcome === undefined ? null : (JSON.parse(outcome) as SessionSummary['outcome']),
    };
  });
  return { total, sessions };
}

// ---------------------------------------------------------------------------
// One session, read in one of three depths
// ---------------------------------------------------------------------------

/**
 * human_only: what the person typed, and when.
 * dialogue: what the person typed and the closing reply of each turn.
 * full_progress: every turn with its replies and a summary of its tool calls.
 */
export type ReadMode = 'human_only' | 'dialogue' | 'full_progress';

export interface ReadOptions {
  sessionId: string;
  mode: ReadMode;
  /** Read from this turn on. Default: the start of the session's history. */
  startTurnId?: string | null;
  /** Read up to and including this turn. Default: the end. */
  endTurnId?: string | null;
  /** Leave out the turns inherited from other sessions. Default: read the full history. */
  ownOnly?: boolean;
  /** Longest text returned for one field. Default: whole texts. */
  textLimit?: number;
  /** Stop once the turns returned take this many characters as JSON. Default: no limit. */
  budget?: number;
  /** Most tool calls listed for one turn. Default: all. */
  toolLimit?: number;
}

export interface ToolSummary {
  total: number;
  failed: number;
  approvedByHuman: number;
  byCategory: Partial<Record<ToolCategory, number>>;
  calls: { name: string; target: string | null; ok: boolean | null }[];
  /** Calls left out of `calls`. */
  notListed?: number;
}

export interface TurnRead {
  id: string;
  /** False for a turn inherited from another session. */
  own: boolean;
  startedAt: Ms;
  endedAt?: Ms | null;
  initiator?: Initiator;
  status?: TurnStatus;
  input?: string | null;
  conclusion?: string | null;
  commentary?: string | null;
  tools?: ToolSummary;
}

export interface SessionRead {
  session: {
    id: string;
    title: string | null;
    project: string | null;
    gitBranch: string | null;
    ownTurns: number;
    inheritedTurns: number;
  };
  turns: TurnRead[];
  /** Set when the budget ran out: read on with this as `startTurnId`. */
  nextTurnId: string | null;
}

interface TurnRow {
  id: string;
  own: number;
  startedAt: Ms;
  endedAt: Ms | null;
  initiator: Initiator;
  status: TurnStatus;
  input: string | null;
  conclusion: string | null;
  commentary: string | null;
}

export function readSession(db: DatabaseSync, opts: ReadOptions): SessionRead {
  const { first, last } = spanBounds(db, {
    sessionId: opts.sessionId,
    startTurnId: opts.startTurnId ?? null,
    endTurnId: opts.endTurnId ?? null,
  });
  const session = get<SessionRead['session']>(
    db,
    `SELECT s.id, s.title, COALESCE(s.repo_url, s.cwd) AS project, s.git_branch AS gitBranch,
            (SELECT COUNT(*) FROM turns WHERE session_id = s.id) AS ownTurns,
            (SELECT COUNT(*) FROM session_turns st JOIN turns t ON t.id = st.turn_id
              WHERE st.session_id = s.id AND t.session_id <> s.id) AS inheritedTurns
       FROM sessions s WHERE s.id = ?`,
    opts.sessionId,
  )!;
  const rows = all<TurnRow>(
    db,
    `SELECT t.id, t.session_id = st.session_id AS own, t.started_at AS startedAt,
            t.ended_at AS endedAt, t.initiator, t.status, t.input_text AS input,
            t.conclusion_text AS conclusion, t.commentary_text AS commentary
       FROM session_turns st JOIN turns t ON t.id = st.turn_id
      WHERE st.session_id = ? AND st.idx BETWEEN ? AND ?
      ORDER BY st.idx`,
    opts.sessionId,
    first,
    last,
  );
  const callsOf = db.prepare(
    `SELECT name, category, target, ok, approved_by AS approvedBy
       FROM tool_calls WHERE turn_id = ? ORDER BY started_at, id`,
  );
  const text = (value: string | null) => clip(value, opts.textLimit);

  const turns: TurnRead[] = [];
  let used = 0;
  let nextTurnId: string | null = null;
  for (const row of rows) {
    if (opts.ownOnly && !row.own) continue;
    const human = row.initiator === 'human';
    let turn: TurnRead;
    if (opts.mode === 'human_only') {
      if (!human) continue;
      turn = { id: row.id, own: Boolean(row.own), startedAt: row.startedAt, input: text(row.input) };
    } else if (opts.mode === 'dialogue') {
      // Inputs that did not come from the person (notifications, subagent prompts) are left out.
      if (!human && row.conclusion === null) continue;
      turn = {
        id: row.id,
        own: Boolean(row.own),
        startedAt: row.startedAt,
        initiator: row.initiator,
        status: row.status,
        input: human ? text(row.input) : null,
        conclusion: text(row.conclusion),
      };
    } else {
      const calls = callsOf.all(row.id) as unknown as {
        name: string;
        category: ToolCategory;
        target: string | null;
        ok: number | null;
        approvedBy: string | null;
      }[];
      const byCategory: ToolSummary['byCategory'] = {};
      for (const call of calls) byCategory[call.category] = (byCategory[call.category] ?? 0) + 1;
      const listed = calls.slice(0, opts.toolLimit);
      turn = {
        id: row.id,
        own: Boolean(row.own),
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        initiator: row.initiator,
        status: row.status,
        input: text(row.input),
        conclusion: text(row.conclusion),
        commentary: text(row.commentary),
        tools: {
          total: calls.length,
          failed: calls.filter((call) => call.ok === 0).length,
          approvedByHuman: calls.filter((call) => call.approvedBy === 'human').length,
          byCategory,
          calls: listed.map((call) => ({
            name: call.name,
            target: call.target,
            ok: call.ok === null ? null : Boolean(call.ok),
          })),
          ...(listed.length < calls.length ? { notListed: calls.length - listed.length } : {}),
        },
      };
    }

    const size = JSON.stringify(turn).length;
    // The first turn is returned whatever its size, so that reading always moves on.
    if (opts.budget !== undefined && turns.length > 0 && used + size > opts.budget) {
      nextTurnId = row.id;
      break;
    }
    used += size;
    turns.push(turn);
  }
  return { session, turns, nextTurnId };
}

// ---------------------------------------------------------------------------
// What the person typed, across sessions
// ---------------------------------------------------------------------------

export interface HumanInput {
  turnId: string;
  sessionId: string;
  title: string | null;
  project: string | null;
  startedAt: Ms;
  input: string | null;
}

/**
 * Every input the person typed in a period, oldest first. Each is listed once,
 * under the session that owns it, however many forks share it.
 */
export function humanInputs(
  db: DatabaseSync,
  opts: SessionFilter & {
    limit?: number;
    offset?: number;
    textLimit?: number;
    /** Stop once the inputs returned take this many characters as JSON. Default: no limit. */
    budget?: number;
  } = {},
): { total: number; inputs: HumanInput[] } {
  const { where, params } = sessionConditions(db, opts);
  where.push(`t.initiator = 'human'`);
  if (opts.from !== undefined) {
    where.push('t.started_at >= ?');
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    where.push('t.started_at < ?');
    params.push(opts.to);
  }
  const matching = `FROM turns t JOIN sessions s ON s.id = t.session_id WHERE ${where.join(' AND ')}`;
  const { total } = get<{ total: number }>(db, `SELECT COUNT(*) AS total ${matching}`, ...params)!;
  const page = all<HumanInput>(
    db,
    `SELECT t.id AS turnId, t.session_id AS sessionId, s.title, COALESCE(s.repo_url, s.cwd) AS project,
            t.started_at AS startedAt, t.input_text AS input
     ${matching} ORDER BY t.started_at, t.id LIMIT ? OFFSET ?`,
    ...params,
    opts.limit ?? -1,
    opts.offset ?? 0,
  );
  const inputs: HumanInput[] = [];
  let used = 0;
  for (const input of page) {
    input.input = clip(input.input, opts.textLimit);
    used += JSON.stringify(input).length;
    if (opts.budget !== undefined && inputs.length > 0 && used > opts.budget) break;
    inputs.push(input);
  }
  return { total, inputs };
}
