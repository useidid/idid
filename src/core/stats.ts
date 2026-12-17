import type { DatabaseSync } from 'node:sqlite';
import { canonicalRepo } from '../repo.ts';
import { all, get } from '../schema.ts';
import { eachLocalHour, utcOffset } from '../time.ts';
import type { Ms, SessionKind, ToolCategory } from '../types.ts';
import { DEFAULT_MAX_IDLE_GAP_MINUTES, workedIn } from './agent-time.ts';
import { topicWithSubtopics } from './read.ts';
import type { SessionFilter, Tokens } from './read.ts';

export interface StatsOptions extends SessionFilter {
  from: Ms;
  to: Ms;
  /** IANA name. Days and hours are those of this zone's wall clock. */
  timezone: string;
  /** Longest pause between two actions of the person that still counts as them being there. Default 10. */
  presenceGapMinutes?: number;
  /** Longest stretch inside a turn with nothing known to happen that still counts as the agent working. Default 10. */
  maxIdleGapMinutes?: number;
}

export interface Stats {
  from: Ms;
  to: Ms;
  timezone: string;
  /** Sessions with a turn of their own in the period. System sessions are automatic reviews. */
  sessions: Record<SessionKind, number>;
  /** Turns started in the period. Each is counted once, for the session that owns it. */
  turns: number;
  /** The same turns by the kind of session that owns them. Those of main sessions are what was asked of the agent. */
  turnsBySessionKind: Record<SessionKind, number>;
  humanInputs: number;
  toolCalls: {
    total: number;
    failed: number;
    approvedByHuman: number;
    byCategory: Partial<Record<ToolCategory, number>>;
  };
  tokens: Tokens;
  byAgent: { agent: string; sessions: number; turns: number; tokens: Tokens }[];
  agent: {
    /** Time the agent spent working in the turns of main sessions. Subagents run inside those turns. */
    timeMs: number;
    maxIdleGapMinutes: number;
    /** The same turns from start to end, idle stretches included. */
    uncappedTimeMs: number;
    method: string;
  };
  focus: {
    timeMs: number;
    /** Always true: nothing records when the person was actually at the keyboard. */
    estimated: true;
    presenceGapMinutes: number;
    /** Inputs and interrupts the estimate is built from. */
    actions: number;
    method: string;
  };
  byDay: { date: string; focusTimeMs: number; agentTimeMs: number; humanInputs: number; turns: number }[];
  /** All 24 hours of the day, summed over the period. */
  byHour: { hour: number; focusTimeMs: number; humanInputs: number }[];
  byProject: {
    project: string;
    focusTimeMs: number;
    /** Percent of the period's focus time. */
    focusShare: number;
    agentTimeMs: number;
    sessions: number;
    turns: number;
    humanInputs: number;
    tokens: Tokens;
  }[];
  /** `topicId` null gathers what no topic covers. Time is split evenly when several topics cover a turn. */
  byTopic: {
    topicId: string | null;
    name: string | null;
    focusTimeMs: number;
    focusShare: number;
    agentTimeMs: number;
    turns: number;
    humanInputs: number;
  }[];
}

const AGENT_METHOD =
  'Each turn of a main session counts from its start to its end, cut at every start and end of ' +
  'a tool call, its own or of a subagent working under it. A stretch between two such moments ' +
  'counts for at most maxIdleGapMinutes: time spent waiting for the person, or in one call that ' +
  'hung, is left out. Sessions running at the same time add up.';

const FOCUS_METHOD =
  'All inputs and interrupts of the person, from every session and machine, are put on one ' +
  'timeline. A pause between two consecutive ones counts as focus time when it is no longer ' +
  'than presenceGapMinutes, and goes to the session of the action that ends it.';

interface TurnRow extends Tokens {
  id: string;
  sessionId: string;
  startedAt: Ms;
  endedAt: Ms | null;
  initiator: string;
  agent: string;
  host: string;
  kind: SessionKind;
  repoUrl: string | null;
  cwd: string | null;
}

// What a subagent or a review did counts under the project of the session that sent it, wherever it ran.
const TURNS = `
  SELECT t.id, t.session_id AS sessionId, t.started_at AS startedAt, t.ended_at AS endedAt,
         t.initiator, COALESCE(t.input_tokens, 0) AS input, COALESCE(t.output_tokens, 0) AS output,
         COALESCE(t.cache_read_tokens, 0) AS cacheRead, COALESCE(t.cache_write_tokens, 0) AS cacheWrite,
         s.agent, s.host, s.kind,
         CASE WHEN p.id IS NULL THEN s.repo_url ELSE p.repo_url END AS repoUrl,
         CASE WHEN p.id IS NULL THEN s.cwd ELSE p.cwd END AS cwd
    FROM turns t JOIN sessions s ON s.id = t.session_id
    LEFT JOIN sessions p ON s.kind <> 'main' AND p.id = s.parent_id`;

/** For each turn in [from, to), the topics whose links cover it. */
function topicsByTurn(
  db: DatabaseSync,
  from: Ms,
  to: Ms,
  sessionIdsJson: string | null = null,
): Map<string, string[]> {
  const sessionClause =
    sessionIdsJson === null ? '' : ' AND t.session_id IN (SELECT value FROM json_each(?))';
  const rows = all<{ turnId: string; topicId: string }>(
    db,
    `SELECT DISTINCT t.id AS turnId, l.topic_id AS topicId
       FROM turns t
       JOIN topic_links l ON l.session_id = t.session_id
       JOIN session_turns st ON st.session_id = l.session_id AND st.turn_id = t.id
       LEFT JOIN session_turns a ON a.session_id = l.session_id AND a.turn_id = l.start_turn_id
       LEFT JOIN session_turns b ON b.session_id = l.session_id AND b.turn_id = l.end_turn_id
      WHERE t.id IN (
              SELECT id FROM turns WHERE started_at >= ? AND started_at < ?
              UNION
              SELECT turn_id FROM human_actions WHERE ts >= ? AND ts < ?
            )${sessionClause}
        AND st.idx >= COALESCE(a.idx, 0)
        AND (b.idx IS NULL OR st.idx <= b.idx)`,
    from,
    to,
    from,
    to,
    ...(sessionIdsJson === null ? [] : [sessionIdsJson]),
  );
  const topics = new Map<string, string[]>();
  for (const { turnId, topicId } of rows) {
    const list = topics.get(turnId);
    if (list) list.push(topicId);
    else topics.set(turnId, [topicId]);
  }
  return topics;
}

const noTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function addTokens(total: Tokens, turn: Tokens): void {
  total.input += turn.input;
  total.output += turn.output;
  total.cacheRead += turn.cacheRead;
  total.cacheWrite += turn.cacheWrite;
}

/** The entry for `key`, created on first use. */
function entry<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

const percent = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);

/**
 * Counts and sums for a period, computed here so that no reader has to add
 * anything up. A turn belongs to the period it started in.
 */
export function stats(db: DatabaseSync, opts: StatsOptions): Stats {
  const gapMinutes = opts.presenceGapMinutes ?? 10;
  const idleMinutes = opts.maxIdleGapMinutes ?? DEFAULT_MAX_IDLE_GAP_MINUTES;
  const allowedSessionIds = opts.sessionIds === undefined ? null : new Set(opts.sessionIds);
  const emptySessionFilter = allowedSessionIds !== null && allowedSessionIds.size === 0;
  const sessionIdsJson =
    allowedSessionIds !== null && allowedSessionIds.size > 0
      ? JSON.stringify([...allowedSessionIds])
      : null;
  const sessionClause = emptySessionFilter
    ? ' AND 1 = 0'
    : sessionIdsJson !== null
      ? ' AND t.session_id IN (SELECT value FROM json_each(?))'
      : '';
  const sessionParams: (string | number)[] = sessionIdsJson !== null ? [sessionIdsJson] : [];

  const inPeriod = emptySessionFilter
    ? 'SELECT t.id FROM turns t WHERE 1 = 0'
    : `SELECT t.id FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.kind = 'main' AND s.ignored = 0 AND t.started_at >= ? AND t.started_at < ?${sessionClause}`;
  const worked = emptySessionFilter
    ? () => [] as [Ms, Ms][]
    : workedIn(db, idleMinutes * 60_000, inPeriod, opts.from, opts.to, ...sessionParams);
  const topicsOf = emptySessionFilter
    ? new Map<string, string[]>()
    : topicsByTurn(db, opts.from, opts.to, sessionIdsJson);
  const wantedTopics =
    opts.topicId === undefined ? null : new Set(topicWithSubtopics(db, opts.topicId));
  const matches = (turn: TurnRow) => {
    if (allowedSessionIds !== null && !allowedSessionIds.has(turn.sessionId)) return false;
    if (opts.agent !== undefined && turn.agent !== opts.agent) return false;
    if (opts.host !== undefined && turn.host !== opts.host) return false;
    if (opts.project !== undefined) {
      const canon = canonicalRepo(turn.repoUrl, turn.cwd);
      if (!`${turn.repoUrl ?? ''} ${turn.cwd ?? ''} ${canon?.name ?? ''}`.includes(opts.project)) {
        return false;
      }
    }
    if (wantedTopics !== null && !(topicsOf.get(turn.id) ?? []).some((id) => wantedTopics.has(id))) {
      return false;
    }
    return true;
  };

  const days = new Map<string, Stats['byDay'][number]>();
  const day = (date: string) =>
    entry(days, date, () => ({ date, focusTimeMs: 0, agentTimeMs: 0, humanInputs: 0, turns: 0 }));
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, focusTimeMs: 0, humanInputs: 0 }));
  const projects = new Map<
    string,
    Stats['byProject'][number] & {
      sessionIds: Set<string>;
      canonicalName: string;
      rawValues: Set<string>;
      anyStripped: boolean;
    }
  >();
  const project = (turn: TurnRow) => {
    const canon = canonicalRepo(turn.repoUrl, turn.cwd);
    const key = canon ? canon.key : '(unknown)';
    const bucket = entry(projects, key, () => ({
      project: canon ? canon.raw : '(unknown)',
      canonicalName: canon ? canon.name : '(unknown)',
      rawValues: new Set<string>(),
      anyStripped: false,
      focusTimeMs: 0,
      focusShare: 0,
      agentTimeMs: 0,
      sessions: 0,
      turns: 0,
      humanInputs: 0,
      tokens: noTokens(),
      sessionIds: new Set<string>(),
    }));
    if (canon) {
      bucket.rawValues.add(canon.raw);
      if (canon.stripped) bucket.anyStripped = true;
    }
    return bucket;
  };
  const topics = new Map<string | null, Stats['byTopic'][number]>();
  const topicsCovering = (turn: TurnRow) =>
    (topicsOf.get(turn.id) ?? [null]).map((topicId) =>
      entry(topics, topicId, () => ({
        topicId,
        name: null,
        focusTimeMs: 0,
        focusShare: 0,
        agentTimeMs: 0,
        turns: 0,
        humanInputs: 0,
      })),
    );
  const agents = new Map<string, Stats['byAgent'][number] & { sessionIds: Set<string> }>();
  const sessionIds: Record<SessionKind, Set<string>> = {
    main: new Set(),
    subagent: new Set(),
    system: new Set(),
  };
  const tokens = noTokens();
  const counted = new Set<string>();
  const turnsBySessionKind: Record<SessionKind, number> = { main: 0, subagent: 0, system: 0 };
  let humanInputs = 0;
  let agentTimeMs = 0;
  let uncappedTimeMs = 0;

  const turns = emptySessionFilter
    ? []
    : all<TurnRow>(
        db,
        `${TURNS} WHERE t.started_at >= ? AND t.started_at < ? AND s.ignored = 0 AND COALESCE(p.ignored, 0) = 0${sessionClause} ORDER BY t.started_at`,
        opts.from,
        opts.to,
        ...sessionParams,
      );
  for (const turn of turns) {
    if (!matches(turn)) continue;
    counted.add(turn.id);
    sessionIds[turn.kind].add(turn.sessionId);
    const human = turn.initiator === 'human' ? 1 : 0;
    // Subagents run while a turn of their parent is running: counting both would count that time twice.
    const stretches =
      turn.kind === 'main' && turn.endedAt !== null ? worked({ ...turn, endedAt: turn.endedAt }) : [];
    const duration = stretches.reduce((sum, [from, until]) => sum + until - from, 0);
    if (stretches.length > 0) uncappedTimeMs += turn.endedAt! - turn.startedAt;
    const startedOn = new Date(turn.startedAt + utcOffset(turn.startedAt, opts.timezone));

    turnsBySessionKind[turn.kind] += 1;
    humanInputs += human;
    agentTimeMs += duration;
    addTokens(tokens, turn);

    const ofAgent = entry(agents, turn.agent, () => ({
      agent: turn.agent,
      sessions: 0,
      turns: 0,
      tokens: noTokens(),
      sessionIds: new Set<string>(),
    }));
    ofAgent.sessionIds.add(turn.sessionId);
    ofAgent.turns += 1;
    addTokens(ofAgent.tokens, turn);

    const ofProject = project(turn);
    ofProject.sessionIds.add(turn.sessionId);
    ofProject.turns += 1;
    ofProject.humanInputs += human;
    ofProject.agentTimeMs += duration;
    addTokens(ofProject.tokens, turn);

    const covering = topicsCovering(turn);
    for (const topic of covering) {
      topic.turns += 1;
      topic.humanInputs += human;
      topic.agentTimeMs += duration / covering.length;
    }

    const onDay = day(startedOn.toISOString().slice(0, 10));
    onDay.turns += 1;
    onDay.humanInputs += human;
    hours[startedOn.getUTCHours()]!.humanInputs += human;
    for (const [from, until] of stretches) {
      eachLocalHour(from, until, opts.timezone, (date, _hour, ms) => {
        day(date).agentTimeMs += ms;
      });
    }
  }

  const toolCalls: Stats['toolCalls'] = { total: 0, failed: 0, approvedByHuman: 0, byCategory: {} };
  if (counted.size > 0) {
    for (const row of all<{
      turnId: string;
      category: ToolCategory;
      total: number;
      failed: number;
      approved: number;
    }>(
      db,
      `SELECT c.turn_id AS turnId, c.category, COUNT(*) AS total,
              COALESCE(SUM(c.ok = 0), 0) AS failed,
              COALESCE(SUM(c.approved_by = 'human'), 0) AS approved
         FROM tool_calls c JOIN turns t ON t.id = c.turn_id
        WHERE t.started_at >= ? AND t.started_at < ?${sessionClause}
        GROUP BY c.turn_id, c.category`,
      opts.from,
      opts.to,
      ...sessionParams,
    )) {
      if (!counted.has(row.turnId)) continue;
      toolCalls.total += row.total;
      toolCalls.failed += row.failed;
      toolCalls.approvedByHuman += row.approved;
      toolCalls.byCategory[row.category] = (toolCalls.byCategory[row.category] ?? 0) + row.total;
    }
  }

  // Focus time. The timeline is built from everyone's actions before any filter is applied:
  // time spent in another project must not turn into a longer pause in this one.
  const turnById = new Map(turns.map((turn) => [turn.id, turn]));
  const turnOf = (id: string) =>
    entry(turnById, id, () => get<TurnRow>(db, `${TURNS} WHERE t.id = ?`, id)!);
  // CROSS JOIN forces SQLite to drive from human_actions' partial time indexes
  // (turns_human_started / turns_interrupted_ended) instead of scanning sessions_ignored.
  // Keep the full unfiltered timeline so `actions[i - 1]` preserves exact cross-session pauses.
  const actions = emptySessionFilter
    ? []
    : all<{ ts: Ms; turnId: string; sessionId: string }>(
        db,
        `SELECT h.ts, h.turn_id AS turnId, h.session_id AS sessionId
           FROM human_actions h
          CROSS JOIN sessions s ON s.id = h.session_id
           LEFT JOIN sessions p ON s.kind <> 'main' AND p.id = s.parent_id
          WHERE h.ts >= ? AND h.ts < ?
            AND s.ignored = 0 AND COALESCE(p.ignored, 0) = 0
          ORDER BY h.ts`,
        opts.from,
        opts.to,
      );
  let focusTimeMs = 0;
  let focusActions = 0;
  actions.forEach((action, i) => {
    if (allowedSessionIds !== null && !allowedSessionIds.has(action.sessionId)) return;
    const turn = turnOf(action.turnId);
    if (!matches(turn)) return;
    focusActions += 1;
    const previous = actions[i - 1];
    if (!previous || action.ts - previous.ts > gapMinutes * 60_000) return;
    const pause = action.ts - previous.ts;
    focusTimeMs += pause;
    project(turn).focusTimeMs += pause;
    const covering = topicsCovering(turn);
    for (const topic of covering) topic.focusTimeMs += pause / covering.length;
    eachLocalHour(previous.ts, action.ts, opts.timezone, (date, hour, ms) => {
      day(date).focusTimeMs += ms;
      hours[hour]!.focusTimeMs += ms;
    });
  });

  const names = new Map(
    all<{ id: string; name: string }>(db, 'SELECT id, name FROM topics').map((t) => [t.id, t.name]),
  );
  const byFocus = (a: { focusTimeMs: number; agentTimeMs: number }, b: typeof a) =>
    b.focusTimeMs - a.focusTimeMs || b.agentTimeMs - a.agentTimeMs;

  return {
    from: opts.from,
    to: opts.to,
    timezone: opts.timezone,
    sessions: {
      main: sessionIds.main.size,
      subagent: sessionIds.subagent.size,
      system: sessionIds.system.size,
    },
    turns: counted.size,
    turnsBySessionKind,
    humanInputs,
    toolCalls,
    tokens,
    byAgent: [...agents.values()].map(({ sessionIds: ids, ...agent }) => ({
      ...agent,
      sessions: ids.size,
    })),
    agent: {
      timeMs: agentTimeMs,
      maxIdleGapMinutes: idleMinutes,
      uncappedTimeMs,
      method: AGENT_METHOD,
    },
    focus: {
      timeMs: focusTimeMs,
      estimated: true,
      presenceGapMinutes: gapMinutes,
      actions: focusActions,
      method: FOCUS_METHOD,
    },
    byDay: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    byHour: hours,
    byProject: [...projects.values()]
      .map(({ sessionIds: ids, canonicalName, rawValues, anyStripped, ...row }) => ({
        ...row,
        project:
          canonicalName === '(unknown)'
            ? '(unknown)'
            : rawValues.size > 1 || anyStripped
              ? canonicalName
              : row.project,
        sessions: ids.size,
        focusShare: percent(row.focusTimeMs, focusTimeMs),
      }))
      .sort(byFocus),
    byTopic: [...topics.values()]
      .map((row) => ({
        ...row,
        name: row.topicId === null ? null : names.get(row.topicId)!,
        focusTimeMs: Math.round(row.focusTimeMs),
        agentTimeMs: Math.round(row.agentTimeMs),
        focusShare: percent(row.focusTimeMs, focusTimeMs),
      }))
      .sort(byFocus),
  };
}
