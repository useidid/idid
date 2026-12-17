import type { DatabaseSync } from 'node:sqlite';
import { all } from '../schema.ts';
import type { Ms } from '../types.ts';

export const DEFAULT_MAX_IDLE_GAP_MINUTES = 10;

/**
 * The stretches of a turn during which the agent counts as working. A turn is
 * cut at every moment something is known to have happened in it (`marks`).
 * Between two such moments the agent counts as working for at most `maxGap`:
 * a turn left waiting for an answer, or one call that hung for hours, adds
 * `maxGap` and no more, while a long turn of many short steps counts in full.
 */
export function activeStretches(startedAt: Ms, endedAt: Ms, marks: Ms[], maxGap: Ms): [Ms, Ms][] {
  const inside = marks.filter((at) => at > startedAt && at < endedAt).sort((a, b) => a - b);
  const stretches: [Ms, Ms][] = [];
  let from = startedAt;
  for (const at of [...inside, endedAt]) {
    const until = Math.min(at, from + maxGap);
    const last = stretches.at(-1);
    if (last && last[1] === from) last[1] = until;
    else if (until > from) stretches.push([from, until]);
    from = at;
  }
  return stretches;
}

type Marks = Map<string, Ms[]>;

function collect(rows: { key: string; a: Ms | null; b: Ms | null }[]): Marks {
  const marks: Marks = new Map();
  for (const row of rows) {
    let list = marks.get(row.key);
    if (!list) marks.set(row.key, (list = []));
    if (row.a !== null) list.push(row.a);
    if (row.b !== null) list.push(row.b);
  }
  return marks;
}

function sliceStrictlyBetween(sorted: Ms[], loExcl: Ms, hiExcl: Ms): Ms[] | undefined {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= loExcl) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < hiExcl) lo = mid + 1;
    else hi = mid;
  }
  return lo > start ? sorted.slice(start, lo) : undefined;
}

/**
 * Returns, for a turn, the stretches the agent worked in it. Something is known
 * to have happened when one of the turn's tool calls started or ended, and when
 * a subagent or review running under the turn's session started or ended a turn
 * or a tool call: waiting for a subagent that is busy is not idling.
 * `turns` is a query giving the ids of the turns that will be asked about.
 */
export function workedIn(
  db: DatabaseSync,
  maxGap: Ms,
  turns: string,
  ...params: (string | number)[]
): (turn: { id: string; sessionId: string; startedAt: Ms; endedAt: Ms }) => [Ms, Ms][] {
  // Turns no longer than maxGap cannot have an idle gap cut out of them, so skip loading their marks.
  const longRows = all<{ id: string; sessionId: string }>(
    db,
    `SELECT id, session_id AS sessionId FROM turns
      WHERE id IN (${turns}) AND ended_at IS NOT NULL AND ended_at - started_at > ?`,
    ...params,
    maxGap,
  );
  const own: Marks =
    longRows.length === 0
      ? new Map()
      : collect(
          all(
            db,
            `SELECT turn_id AS key, started_at AS a, ended_at AS b
               FROM tool_calls WHERE turn_id IN (SELECT value FROM json_each(?))`,
            JSON.stringify(longRows.map((r) => r.id)),
          ),
        );

  const under: Marks = new Map();
  if (longRows.length > 0) {
    // Only walk subagents/system sessions descending from sessions that have at least one long turn.
    const longSessionIds = [...new Set(longRows.map((r) => r.sessionId))];
    const underRows = all<{ sessionId: string; above: string }>(
      db,
      `WITH RECURSIVE target(id) AS (
         SELECT value FROM json_each(?)
       ),
       under(session_id, above) AS (
         SELECT s.id, s.parent_id FROM sessions s
          WHERE s.kind <> 'main' AND s.parent_id IN (SELECT id FROM target)
         UNION
         SELECT s.id, u.above FROM sessions s JOIN under u ON s.parent_id = u.session_id
          WHERE s.kind <> 'main'
       )
       SELECT session_id AS sessionId, above FROM under`,
      JSON.stringify(longSessionIds),
    );
    if (underRows.length > 0) {
      const aboveBySub = new Map<string, string[]>();
      for (const row of underRows) {
        let list = aboveBySub.get(row.sessionId);
        if (!list) aboveBySub.set(row.sessionId, (list = []));
        list.push(row.above);
      }
      const pushMark = (above: string, a: Ms | null, b: Ms | null) => {
        let list = under.get(above);
        if (!list) under.set(above, (list = []));
        if (a !== null) list.push(a);
        if (b !== null) list.push(b);
      };
      const subTurns = all<{ id: string; sessionId: string; a: Ms | null; b: Ms | null }>(
        db,
        `SELECT id, session_id AS sessionId, started_at AS a, ended_at AS b
           FROM turns WHERE session_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify([...aboveBySub.keys()]),
      );
      const subTurnSession = new Map<string, string>();
      for (const t of subTurns) {
        subTurnSession.set(t.id, t.sessionId);
        for (const above of aboveBySub.get(t.sessionId) ?? []) pushMark(above, t.a, t.b);
      }
      if (subTurns.length > 0) {
        for (const c of all<{ turnId: string; a: Ms | null; b: Ms | null }>(
          db,
          `SELECT turn_id AS turnId, started_at AS a, ended_at AS b
             FROM tool_calls WHERE turn_id IN (SELECT value FROM json_each(?))`,
          JSON.stringify(subTurns.map((t) => t.id)),
        )) {
          const sid = subTurnSession.get(c.turnId);
          if (!sid) continue;
          for (const above of aboveBySub.get(sid) ?? []) pushMark(above, c.a, c.b);
        }
      }
      for (const list of under.values()) list.sort((a, b) => a - b);
    }
  }
  return (turn) => {
    if (turn.endedAt <= turn.startedAt) return [];
    if (turn.endedAt - turn.startedAt <= maxGap) return [[turn.startedAt, turn.endedAt]];
    const ownMarks = own.get(turn.id);
    const underAll = under.get(turn.sessionId);
    const underMarks = underAll ? sliceStrictlyBetween(underAll, turn.startedAt, turn.endedAt) : undefined;
    const marks = ownMarks && underMarks ? [...ownMarks, ...underMarks] : (ownMarks ?? underMarks ?? []);
    return activeStretches(turn.startedAt, turn.endedAt, marks, maxGap);
  };
}

/** Agent time of each session given: its own turns, with idle stretches cut as above. */
export function agentTimeBySession(
  db: DatabaseSync,
  sessionIds: string[],
  maxGap: Ms,
  window?: { from: Ms; to: Ms },
): Map<string, number> {
  const ids = JSON.stringify(sessionIds);
  const ofSessions = window
    ? `SELECT id FROM turns WHERE session_id IN (SELECT value FROM json_each(?)) AND ended_at >= ? AND started_at < ?`
    : `SELECT id FROM turns WHERE session_id IN (SELECT value FROM json_each(?))`;
  const params: (string | number)[] = window ? [ids, window.from, window.to] : [ids];
  const worked = workedIn(db, maxGap, ofSessions, ...params);
  const time = new Map<string, number>(sessionIds.map((id) => [id, 0]));
  for (const turn of all<{ id: string; sessionId: string; startedAt: Ms; endedAt: Ms }>(
    db,
    `SELECT id, session_id AS sessionId, started_at AS startedAt, ended_at AS endedAt
       FROM turns WHERE ended_at IS NOT NULL AND id IN (${ofSessions})`,
    ...params,
  )) {
    for (const [from, until] of worked(turn)) {
      const start = window ? Math.max(from, window.from) : from;
      const end = window ? Math.min(until, window.to) : until;
      if (end > start) {
        time.set(turn.sessionId, time.get(turn.sessionId)! + end - start);
      }
    }
  }
  return time;
}
