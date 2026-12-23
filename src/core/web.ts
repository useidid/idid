import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AGENTS,
  isEphemeralNpxPath,
  isNodeModulesPath,
  readSshAliases,
  resolveCliEntry,
  resolveDefaultAgentRoot,
  resolvedScopeConfig,
} from '../config.ts';
import type { Config, ScopeConfig } from '../config.ts';
import { InputError } from '../errors.ts';
import { canonicalRepo } from '../repo.ts';
import { all, get } from '../schema.ts';
import { createScopeResolver, hasScopeConfigConfigured } from '../scope.ts';
import { eachLocalHour, formatLocal, parseTime } from '../time.ts';
import type {
  Agent,
  Insight,
  InsightBasis,
  Ms,
  OutcomeState,
  ScopeFilter,
  Source,
  Topic,
  TopicProgressRecord,
  TopicStatus,
  TurnStatus,
  WorkScope,
} from '../types.ts';
import { DEFAULT_MAX_IDLE_GAP_MINUTES, agentTimeBySession } from './agent-time.ts';
import { topicWithSubtopics } from './read.ts';
import { stats } from './stats.ts';
import type { Stats } from './stats.ts';
import { getTopicProgress, listIgnoredSessions, listLatestTopicProgress } from './write.ts';
import type { IgnoredSessionItem } from './write.ts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pushSessionIdFilter(
  conds: string[],
  params: (string | number)[],
  col: string,
  allowed: string[] | undefined,
): void {
  if (allowed === undefined) return;
  if (allowed.length === 0) {
    conds.push('1 = 0');
  } else {
    conds.push(`${col} IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(allowed));
  }
}

/** Clips long prose at a natural paragraph, newline, or sentence boundary rather than mid-word. */
export function clipAtBoundary(raw: string | null | undefined, maxChars: number): string {
  const text = (raw ?? '').trim();
  if (!text || text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const floor = Math.floor(maxChars * 0.65);

  const paraBreak = slice.lastIndexOf('\n\n');
  if (paraBreak >= floor) return `${slice.slice(0, paraBreak).trimEnd()}\n…`;

  const lineBreak = slice.lastIndexOf('\n');
  if (lineBreak >= floor) return `${slice.slice(0, lineBreak).trimEnd()}\n…`;

  const sentMatches = [...slice.matchAll(/[。！？.!?；;](?:\s|$)/g)];
  const lastSent = sentMatches[sentMatches.length - 1];
  if (lastSent && lastSent.index !== undefined && lastSent.index >= floor) {
    return `${slice.slice(0, lastSent.index + 1).trimEnd()} …`;
  }
  return `${slice.trimEnd()}…`;
}

function buildStalledHandoff(
  detail: TopicDetailResponse,
  opts: { idleDays: number; latestSessionId: string; timezone: string },
): string {
  const statusMap: Record<TopicStatus, string> = {
    planned: '待开始',
    active: '进行中',
    done: '已完成',
    stalled: '已搁置',
    archived: '已归档',
  };
  const realRepos = detail.repos.filter((r) => r.project && r.project !== '(no project)').slice(0, 5);
  const metaParts = [
    `状态：${statusMap[detail.topic.status]}`,
    opts.idleDays > 0 ? `已搁置 ${opts.idleDays} 天` : '',
    `共 ${detail.totalSessions} 场对话`,
    detail.hosts.length > 0 ? `涉及机器：${detail.hosts.map((h) => h.host).join('、')}` : '',
    realRepos.length > 0 ? `涉及仓库：${realRepos.map((r) => r.project).join('、')}` : '',
  ].filter(Boolean);

  const sections: string[] = [
    `# 交接：继续推进「${detail.topic.name}」`,
    metaParts.join(' · '),
  ];

  if (detail.progress) {
    sections.push(`## 当前进展\n${detail.progress.summary.trim()}`);
    if (detail.progress.nextStep?.trim()) {
      sections.push(`## 下一步\n${detail.progress.nextStep.trim()}`);
    }
    if (detail.progress.milestones.length > 0) {
      const mLines = detail.progress.milestones.map((m) =>
        `- ${m.date ? `${m.date} ` : ''}${m.title}${m.detail ? `：${m.detail}` : ''}`,
      );
      sections.push(`## 关键阶段脉络\n${mLines.join('\n')}`);
    }
  }

  if (detail.modifiedFiles.length > 0) {
    const fLines = detail.modifiedFiles.slice(0, 8).map((f) => `- \`${f.path}\`（改动 ${f.edits} 次）`);
    sections.push(`## 关键改动文件\n${fLines.join('\n')}`);
  }

  const recent = detail.sessions.slice(0, 3);
  if (recent.length > 0) {
    const sLines = recent.map((s) => {
      const title = s.title || s.firstInput?.split('\n')[0]?.slice(0, 60) || s.id;
      const dateStr = formatLocal(s.lastActiveAt, opts.timezone).slice(0, 16);
      const outcomeStr = s.outcome?.state ? ` · ${s.outcome.state}` : '';
      const body = s.summary?.trim() || clipAtBoundary(s.lastConclusion, 800) || clipAtBoundary(s.firstInput, 400);
      return `### ${title}\n${s.agent} · ${s.host} · ${dateStr}${outcomeStr}\n${body || '（暂无摘要）'}`;
    });
    sections.push(`## 最近相关对话\n${sLines.join('\n\n')}`);
  }

  sections.push(
    `> 如需查阅全量历史，可通过 idid MCP 调用 get_topic_detail("${detail.topic.id}") 或 read_session("${opts.latestSessionId}")。`,
  );
  return sections.join('\n\n');
}

function sessionFocusBySession(
  db: DatabaseSync,
  from: Ms,
  to: Ms,
  gapMinutes: number,
): Map<string, number> {
  // CROSS JOIN forces SQLite to drive from human_actions' partial time indexes
  // (turns_human_started / turns_interrupted_ended) instead of scanning sessions_ignored.
  const actions = all<{ ts: Ms; sessionId: string }>(
    db,
    `SELECT h.ts, h.session_id AS sessionId
       FROM human_actions h
      CROSS JOIN sessions s ON s.id = h.session_id
      WHERE h.ts >= ? AND h.ts < ? AND s.ignored = 0
      ORDER BY h.ts`,
    from,
    to,
  );
  const focus = new Map<string, number>();
  const maxGap = gapMinutes * 60_000;
  for (let i = 1; i < actions.length; i += 1) {
    const prev = actions[i - 1]!;
    const curr = actions[i]!;
    const delta = curr.ts - prev.ts;
    if (delta > 0 && delta <= maxGap) {
      focus.set(curr.sessionId, (focus.get(curr.sessionId) ?? 0) + delta);
    }
  }
  return focus;
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function snippetAround(text: string, needle: string, radius = 85): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle.toLowerCase());
  if (idx === -1) return text.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + needle.length + radius);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function sameLocalDay(a: Ms, b: Ms, timezone: string): boolean {
  return formatLocal(a, timezone).slice(0, 10) === formatLocal(b, timezone).slice(0, 10);
}

// ---------------------------------------------------------------------------
// 1. Dashboard Overview (GET /api/overview)
// ---------------------------------------------------------------------------

export interface DashboardGroup {
  id: string | null;
  name: string;
  focusTimeMs: number;
  focusShare: number;
  agentTimeMs: number;
  sessions: number;
  turns: number;
  humanInputs: number;
}

export type StalledReason = 'stalled' | 'interrupted' | 'failed' | 'outcome_stalled';

export interface StalledTopicItem {
  id: string;
  name: string;
  parentId: string | null;
  reason: StalledReason;
  lastActiveAt: Ms;
  idleDays: number;
  sessionCount: number;
  latestSessionId: string;
  latestTitle: string | null;
  latestSummary: string | null;
  latestConclusion: string | null;
  nextStep: string | null;
  handoffText: string;
}

export interface AgentBreakdownItem {
  agent: string;
  sessions: number;
  turns: number;
  focusTimeMs: number;
  share: number;
}

export const ADHOC_GROUP_ID = '__adhoc__';

export interface DashboardOverview {
  stats: Stats;
  groupBy: 'topic' | 'repo';
  validSessions: number;
  filteredNoiseSessions: number;
  unclassifiedCount: number;
  totalUnclassifiedCount: number;
  activeHosts: number;
  agentBreakdown: AgentBreakdownItem[];
  pureThinking: {
    sessions: number;
    totalMainSessions: number;
    ratio: number;
  };
  groups: DashboardGroup[];
  stalledTopics: StalledTopicItem[];
}

export function dashboardOverview(
  db: DatabaseSync,
  opts: {
    from: Ms;
    to: Ms;
    timezone: string;
    presenceGapMinutes?: number;
    groupBy?: 'topic' | 'repo';
    agent?: string;
    host?: string;
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    staleDays?: number;
    compact?: boolean;
    now?: Ms;
  },
): DashboardOverview {
  const groupBy = opts.groupBy ?? 'topic';
  const nowMs = opts.now ?? Date.now();
  const compact = opts.compact ?? false;
  const scopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const allowedSet = resolver ? resolver.matchingSessionIdSet(scopeFilter) : null;
  const s = stats(db, {
    from: opts.from,
    to: opts.to,
    timezone: opts.timezone,
    presenceGapMinutes: opts.presenceGapMinutes,
    agent: opts.agent,
    host: opts.host,
    sessionIds: allowedIds,
  });

  // Pure-thinking ratio: main sessions active in [from, to) that had 0 file_edit tool calls.
  const mainConds = [`s.kind = 'main'`, 's.ignored = 0', 't.started_at >= ?', 't.started_at < ?'];
  const mainParams: (string | number)[] = [opts.from, opts.to];
  if (opts.agent !== undefined) {
    mainConds.push('s.agent = ?');
    mainParams.push(opts.agent);
  }
  if (opts.host !== undefined) {
    mainConds.push('s.host = ?');
    mainParams.push(opts.host);
  }
  pushSessionIdFilter(mainConds, mainParams, 's.id', allowedIds);
  const activeMains = all<{ sessionId: string; hasEdit: number }>(
    db,
    `SELECT s.id AS sessionId,
            MAX(CASE WHEN EXISTS (
              SELECT 1 FROM tool_calls c WHERE c.turn_id = t.id AND c.category = 'file_edit'
            ) THEN 1 ELSE 0 END) AS hasEdit
       FROM turns t JOIN sessions s ON s.id = t.session_id
      WHERE ${mainConds.join(' AND ')}
      GROUP BY s.id`,
    ...mainParams,
  );
  const totalMainSessions = activeMains.length;
  const pureThinkingSessions = activeMains.filter((r) => r.hasEdit === 0).length;
  const pureThinkingRatio =
    totalMainSessions === 0 ? 0 : Math.round((pureThinkingSessions / totalMainSessions) * 1000) / 10;

  const unlinkedRows = all<{ sessionId: string; reviewed: number }>(
    db,
    `SELECT s.id AS sessionId,
            CASE WHEN EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics') THEN 1 ELSE 0 END AS reviewed
       FROM turns t JOIN sessions s ON s.id = t.session_id
      WHERE ${mainConds.join(' AND ')}
        AND NOT EXISTS (SELECT 1 FROM topic_links l WHERE l.session_id = s.id)
      GROUP BY s.id`,
    ...mainParams,
  );
  const pendingUnlinkedIds = unlinkedRows.filter((r) => r.reviewed === 0).map((r) => r.sessionId);
  const adhocUnlinkedIds = unlinkedRows.filter((r) => r.reviewed === 1).map((r) => r.sessionId);
  const unlinkedInWindow = unlinkedRows.length;

  const totalUnclassifiedCount = compact
    ? unlinkedInWindow
    : unclassifiedRangeCounts(db, { now: opts.to, agent: opts.agent, host: opts.host }).days7;

  // Groups based on groupBy
  let groups: DashboardGroup[];
  if (groupBy === 'repo') {
    groups = s.byProject.map((p) => {
      const missing = !p.project || p.project === '(no project)' || p.project === '(unknown)';
      return {
        id: missing ? null : p.project,
        name: missing ? '(no project)' : p.project,
        focusTimeMs: p.focusTimeMs,
        focusShare: p.focusShare,
        agentTimeMs: p.agentTimeMs,
        sessions: p.sessions,
        turns: p.turns,
        humanInputs: p.humanInputs,
      };
    });
  } else {
    // Count distinct sessions per topic in [from, to) for richer topic bars.
    const topicSessionCounts = new Map<string, number>();
    for (const row of all<{ topicId: string; sessions: number }>(
      db,
      `SELECT l.topic_id AS topicId, COUNT(DISTINCT l.session_id) AS sessions
         FROM topic_links l
         JOIN sessions s ON s.id = l.session_id
         JOIN turns t ON t.session_id = s.id
        WHERE ${mainConds.join(' AND ')}
        GROUP BY l.topic_id`,
      ...mainParams,
    )) {
      topicSessionCounts.set(row.topicId, row.sessions);
    }

    const pctOfTotalFocus = (ms: number) =>
      s.focus.timeMs === 0 ? 0 : Math.round((ms / s.focus.timeMs) * 1000) / 10;

    groups = [];
    for (const t of s.byTopic) {
      if (t.topicId !== null) {
        groups.push({
          id: t.topicId,
          name: t.name ?? '待归类',
          focusTimeMs: t.focusTimeMs,
          focusShare: t.focusShare,
          agentTimeMs: t.agentTimeMs,
          sessions: topicSessionCounts.get(t.topicId) ?? 0,
          turns: t.turns,
          humanInputs: t.humanInputs,
        });
        continue;
      }
      // Split unlinked bucket into never-reviewed ("待归类") and reviewed-and-skipped ("临时对话"),
      // omitting empty buckets cleanly.
      if (pendingUnlinkedIds.length > 0 && adhocUnlinkedIds.length === 0) {
        groups.push({
          id: null,
          name: '待归类',
          focusTimeMs: t.focusTimeMs,
          focusShare: t.focusShare,
          agentTimeMs: t.agentTimeMs,
          sessions: pendingUnlinkedIds.length,
          turns: t.turns,
          humanInputs: t.humanInputs,
        });
      } else if (pendingUnlinkedIds.length === 0 && adhocUnlinkedIds.length > 0) {
        groups.push({
          id: ADHOC_GROUP_ID,
          name: '临时对话',
          focusTimeMs: t.focusTimeMs,
          focusShare: t.focusShare,
          agentTimeMs: t.agentTimeMs,
          sessions: adhocUnlinkedIds.length,
          turns: t.turns,
          humanInputs: t.humanInputs,
        });
      } else if (pendingUnlinkedIds.length > 0 && adhocUnlinkedIds.length > 0) {
        // Compute stats() only for the smaller half and subtract from the total unlinked bucket `t`.
        const pendingIsSmaller = pendingUnlinkedIds.length <= adhocUnlinkedIds.length;
        const smallerStats = stats(db, {
          from: opts.from,
          to: opts.to,
          timezone: opts.timezone,
          presenceGapMinutes: opts.presenceGapMinutes,
          agent: opts.agent,
          host: opts.host,
          sessionIds: pendingIsSmaller ? pendingUnlinkedIds : adhocUnlinkedIds,
        });
        const smaller = {
          focusTimeMs: smallerStats.focus.timeMs,
          agentTimeMs: smallerStats.agent.timeMs,
          turns: smallerStats.turns,
          humanInputs: smallerStats.humanInputs,
        };
        const larger = {
          focusTimeMs: Math.max(0, t.focusTimeMs - smaller.focusTimeMs),
          agentTimeMs: Math.max(0, t.agentTimeMs - smaller.agentTimeMs),
          turns: Math.max(0, t.turns - smaller.turns),
          humanInputs: Math.max(0, t.humanInputs - smaller.humanInputs),
        };
        const pendingVals = pendingIsSmaller ? smaller : larger;
        const adhocVals = pendingIsSmaller ? larger : smaller;
        groups.push({
          id: null,
          name: '待归类',
          focusTimeMs: pendingVals.focusTimeMs,
          focusShare: pctOfTotalFocus(pendingVals.focusTimeMs),
          agentTimeMs: pendingVals.agentTimeMs,
          sessions: pendingUnlinkedIds.length,
          turns: pendingVals.turns,
          humanInputs: pendingVals.humanInputs,
        });
        groups.push({
          id: ADHOC_GROUP_ID,
          name: '临时对话',
          focusTimeMs: adhocVals.focusTimeMs,
          focusShare: pctOfTotalFocus(adhocVals.focusTimeMs),
          agentTimeMs: adhocVals.agentTimeMs,
          sessions: adhocUnlinkedIds.length,
          turns: adhocVals.turns,
          humanInputs: adhocVals.humanInputs,
        });
      }
    }
    groups.sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.agentTimeMs - a.agentTimeMs || b.sessions - a.sessions);
  }

  // High-signal-only stalled topics (prefer returning 0 items over noisy inactivity guesses):
  // - Anchored to `nowMs` (never `opts.to` / weekEnd).
  // - Rolls up sessions across each topic + all its descendants.
  // - Strictly excludes L1 top-level domains (`parent_id IS NULL`), `done` / `archived`,
  //   topics older than 21 days, and topics dismissed at or after their latest activity.
  // - Only enters on strong signals (max 3):
  //   1) Explicit `topics.status = 'stalled'` (within 21 days);
  //   2) Active topic whose latest rolled-up main session ended `interrupted` / `failed`
  //      or carries `outcome.state = 'stalled'`, silent between 24h and 14 days.
  const MIN_SILENT_MS = 24 * 3_600_000;
  const SIGNAL_MAX_SILENT_MS = 14 * 86_400_000;
  const HARD_MAX_AGE_MS = 21 * 86_400_000;

  const rawStalledCandidates = compact
    ? []
    : all<{
        id: string;
        name: string;
        parentId: string | null;
        topicStatus: TopicStatus;
        depth: number;
        lastActiveAt: Ms;
        sessionCount: number;
        latestSessionId: string;
        latestTitle: string | null;
        lastTurnStatus: TurnStatus;
        latestConclusion: string | null;
        latestFirstInput: string | null;
        latestOutcomeState: string | null;
        dismissedLastActiveAt: Ms | null;
      }>(
        db,
        `WITH RECURSIVE topic_depth(id, parent_id, depth) AS (
           SELECT id, parent_id, 1 FROM topics WHERE parent_id IS NULL
           UNION ALL
           SELECT t.id, t.parent_id, td.depth + 1
             FROM topics t JOIN topic_depth td ON t.parent_id = td.id
         ),
         descendants(root_id, topic_id) AS (
           SELECT id, id FROM topics
            WHERE parent_id IS NOT NULL
              AND status IN ('active', 'stalled')
           UNION ALL
           SELECT d.root_id, t.id
             FROM descendants d
             JOIN topics t ON t.parent_id = d.topic_id
         ),
         subtree_sessions AS (
           SELECT d.root_id AS topic_id,
                  l.session_id,
                  MAX(COALESCE(t.ended_at, t.started_at)) AS last_active_at,
                  MAX(t.idx) AS last_idx
             FROM descendants d
             JOIN topic_links l ON l.topic_id = d.topic_id
             JOIN sessions s ON s.id = l.session_id AND s.kind = 'main' AND s.ignored = 0
             JOIN turns t ON t.session_id = s.id
            GROUP BY d.root_id, l.session_id
         ),
         ranked AS (
           SELECT ss.topic_id, ss.session_id, ss.last_active_at, ss.last_idx, s.title,
                  COUNT(*) OVER (PARTITION BY ss.topic_id) AS session_count,
                  ROW_NUMBER() OVER (PARTITION BY ss.topic_id ORDER BY ss.last_active_at DESC, ss.session_id) AS rn
             FROM subtree_sessions ss
             JOIN sessions s ON s.id = ss.session_id
         )
         SELECT tp.id, tp.name, tp.parent_id AS parentId, tp.status AS topicStatus,
                COALESCE(td.depth, 2) AS depth,
                r.last_active_at AS lastActiveAt,
                r.session_count AS sessionCount,
                r.session_id AS latestSessionId,
                r.title AS latestTitle,
                last_t.status AS lastTurnStatus,
                SUBSTR(last_t.conclusion_text, 1, 240) AS latestConclusion,
                (SELECT SUBSTR(input_text, 1, 240) FROM turns
                  WHERE session_id = r.session_id AND initiator = 'human' ORDER BY idx ASC LIMIT 1) AS latestFirstInput,
                (SELECT json_extract(a.value, '$.state') FROM annotations a
                  WHERE a.session_id = r.session_id AND a.kind = 'outcome'
                    AND a.start_turn_id IS NULL AND a.end_turn_id IS NULL
                  ORDER BY a.source = 'user' DESC, a.created_at DESC, a.rowid DESC LIMIT 1) AS latestOutcomeState,
                sd.dismissed_last_active_at AS dismissedLastActiveAt
           FROM ranked r
           JOIN topics tp ON tp.id = r.topic_id
           LEFT JOIN topic_depth td ON td.id = tp.id
           JOIN turns last_t ON last_t.session_id = r.session_id AND last_t.idx = r.last_idx
           LEFT JOIN stalled_dismissals sd ON sd.topic_id = tp.id
          WHERE r.rn = 1`,
      );

  const matchedStalled: ((typeof rawStalledCandidates)[number] & { reason: StalledReason; priority: number })[] = [];
  for (const row of rawStalledCandidates) {
    if (allowedSet && !allowedSet.has(row.latestSessionId)) continue;
    const ageMs = nowMs - row.lastActiveAt;
    if (ageMs > HARD_MAX_AGE_MS) continue;
    if (row.dismissedLastActiveAt !== null && row.dismissedLastActiveAt >= row.lastActiveAt) continue;

    if (row.topicStatus === 'stalled') {
      matchedStalled.push({ ...row, reason: 'stalled', priority: 1 });
      continue;
    }

    // Active topic requires strong mid-flight interruption/failure/outcome-stalled signal silent 24h..14d
    if (ageMs < MIN_SILENT_MS || ageMs > SIGNAL_MAX_SILENT_MS) continue;
    if (row.lastTurnStatus === 'interrupted') {
      matchedStalled.push({ ...row, reason: 'interrupted', priority: 2 });
    } else if (row.lastTurnStatus === 'failed') {
      matchedStalled.push({ ...row, reason: 'failed', priority: 2 });
    } else if (row.latestOutcomeState === 'stalled') {
      matchedStalled.push({ ...row, reason: 'outcome_stalled', priority: 2 });
    }
  }

  // Deduplicate parent/child candidates that point to the exact same latest session (keep explicit stalled or deeper topic)
  const dedupBySession = new Map<string, (typeof matchedStalled)[number]>();
  for (const item of matchedStalled) {
    const prev = dedupBySession.get(item.latestSessionId);
    if (
      !prev ||
      item.priority < prev.priority ||
      (item.priority === prev.priority && item.depth > prev.depth)
    ) {
      dedupBySession.set(item.latestSessionId, item);
    }
  }

  const stalledRows = [...dedupBySession.values()]
    .sort((a, b) => a.priority - b.priority || b.lastActiveAt - a.lastActiveAt)
    .slice(0, 3);

  const summaryStmt = db.prepare(
    `SELECT value FROM annotations
      WHERE session_id = ? AND kind = 'summary' AND start_turn_id IS NULL AND end_turn_id IS NULL
      ORDER BY source = 'user' DESC, created_at DESC, rowid DESC LIMIT 1`,
  );

  const stalledProgressMap =
    stalledRows.length > 0
      ? listLatestTopicProgress(
          db,
          stalledRows.map((r) => r.id),
        )
      : new Map<string, TopicProgressRecord>();

  const stalledTopics: StalledTopicItem[] = stalledRows.map((row) => {
    const rawNote = summaryStmt.get(row.latestSessionId) as { value: string } | undefined;
    const latestSummary = rawNote ? ((JSON.parse(rawNote.value) as { text?: string }).text ?? null) : null;
    const prog = stalledProgressMap.get(row.id) ?? null;
    const idleDays = Math.max(0, Math.floor((nowMs - row.lastActiveAt) / 86_400_000));
    const detail = topicDetail(db, row.id, { scope: scopeFilter, scopeConfig: opts.scopeConfig });
    const handoffText = buildStalledHandoff(detail, {
      idleDays,
      latestSessionId: row.latestSessionId,
      timezone: opts.timezone,
    });
    return {
      id: row.id,
      name: row.name,
      parentId: row.parentId,
      reason: row.reason,
      lastActiveAt: row.lastActiveAt,
      idleDays,
      sessionCount: row.sessionCount,
      latestSessionId: row.latestSessionId,
      latestTitle: row.latestTitle,
      latestSummary: prog?.summary ?? latestSummary,
      latestConclusion: row.latestConclusion ? row.latestConclusion.slice(0, 240) : null,
      nextStep: prog?.nextStep ?? null,
      handoffText,
    };
  });

  const activeHostCount =
    get<{ n: number }>(
      db,
      `SELECT COUNT(DISTINCT s.host) AS n
         FROM turns t JOIN sessions s ON s.id = t.session_id
        WHERE ${mainConds.join(' AND ')}`,
      ...mainParams,
    )?.n ?? 0;

  const fallbackHostCount =
    activeHostCount > 0 || allowedSet !== null
      ? activeHostCount
      : (get<{ n: number }>(db, `SELECT COUNT(DISTINCT host) AS n FROM sessions WHERE kind = 'main' AND ignored = 0`)?.n ?? 0);

  const sessionFocusMap = sessionFocusBySession(db, opts.from, opts.to, opts.presenceGapMinutes ?? 10);
  const agentStatsMap = new Map<string, { sessions: number; turns: number; focusTimeMs: number }>();
  for (const row of all<{ id: string; agent: string; turns: number }>(
    db,
    `SELECT s.id, s.agent, COUNT(t.id) AS turns
       FROM turns t JOIN sessions s ON s.id = t.session_id
      WHERE ${mainConds.join(' AND ')}
      GROUP BY s.id`,
    ...mainParams,
  )) {
    const cur = agentStatsMap.get(row.agent) ?? { sessions: 0, turns: 0, focusTimeMs: 0 };
    cur.sessions += 1;
    cur.turns += row.turns;
    cur.focusTimeMs += sessionFocusMap.get(row.id) ?? 0;
    agentStatsMap.set(row.agent, cur);
  }
  const totalAgentFocus = [...agentStatsMap.values()].reduce((acc, v) => acc + v.focusTimeMs, 0);
  const totalAgentSessions = [...agentStatsMap.values()].reduce((acc, v) => acc + v.sessions, 0);
  const agentBreakdown: AgentBreakdownItem[] = [...agentStatsMap.entries()]
    .map(([agent, v]) => ({
      agent,
      sessions: v.sessions,
      turns: v.turns,
      focusTimeMs: v.focusTimeMs,
      share:
        totalAgentFocus > 0
          ? Math.round((v.focusTimeMs / totalAgentFocus) * 100)
          : totalAgentSessions > 0
            ? Math.round((v.sessions / totalAgentSessions) * 100)
            : 0,
    }))
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.sessions - a.sessions);

  return {
    stats: s,
    groupBy,
    validSessions: s.sessions.main,
    filteredNoiseSessions: s.sessions.subagent + s.sessions.system,
    unclassifiedCount: unlinkedInWindow,
    totalUnclassifiedCount,
    activeHosts: fallbackHostCount,
    agentBreakdown,
    pureThinking: {
      sessions: pureThinkingSessions,
      totalMainSessions,
      ratio: pureThinkingRatio,
    },
    groups,
    stalledTopics,
  };
}

export interface TodayHourBucket {
  hour: number;
  sessions: number;
  turns: number;
  focusTimeMs: number;
  titles: string[];
}

export interface TodayAgentItem {
  agent: Agent;
  sessions: number;
  focusTimeMs: number;
}

export interface TodayPulseResponse {
  todayDate: string;
  todayFocusTimeMs: number;
  todaySessions: number;
  todayTurns: number;
  todayHosts: string[];
  todayAgents: TodayAgentItem[];
  hours: TodayHourBucket[];
  topicProgress: Record<
    string,
    {
      summary: string;
      nextStep: string | null;
      milestonesCount: number;
      source: 'model' | 'user';
      updatedAt: Ms;
    }
  >;
}

export function todayPulse(
  db: DatabaseSync,
  opts: { now?: Ms; timezone: string; presenceGapMinutes?: number; scope?: ScopeFilter; scopeConfig?: ScopeConfig },
): TodayPulseResponse {
  const now = opts.now ?? Date.now();
  const todayDate = formatLocal(now, opts.timezone).slice(0, 10);
  const from = parseTime(todayDate, opts.timezone);
  const to = from + 86_400_000;
  const gap = opts.presenceGapMinutes ?? 10;
  const scopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const allowedSet = resolver ? resolver.matchingSessionIdSet(scopeFilter) : null;

  const todayStats = stats(db, {
    from,
    to,
    timezone: opts.timezone,
    presenceGapMinutes: gap,
    sessionIds: allowedIds,
  });

  const focusByHour = new Map<number, number>();
  for (const h of todayStats.byHour) {
    focusByHour.set(h.hour, h.focusTimeMs);
  }

  // Gather today's main session turns grouped by local hour (0..23) + today's actual hosts & agents
  const turnRows = all<{
    sessionId: string;
    agent: Agent;
    host: string;
    startedAt: Ms;
    title: string | null;
    firstInput: string | null;
  }>(
    db,
    `SELECT t.session_id AS sessionId, s.agent, s.host, t.started_at AS startedAt, s.title,
            (SELECT SUBSTR(input_text, 1, 70) FROM turns t0
              WHERE t0.session_id = s.id AND t0.initiator = 'human' ORDER BY t0.idx ASC LIMIT 1) AS firstInput
       FROM turns t
       JOIN sessions s ON s.id = t.session_id AND s.kind = 'main' AND s.ignored = 0
      WHERE t.started_at >= ? AND t.started_at < ?
      ORDER BY t.started_at ASC`,
    from,
    to,
  );

  const buckets = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    sessionIds: new Set<string>(),
    titles: [] as string[],
    seenTitles: new Set<string>(),
    turns: 0,
  }));

  const todayHostSet = new Set<string>();
  const todaySessionAgent = new Map<string, Agent>();
  for (const r of turnRows) {
    if (allowedSet && !allowedSet.has(r.sessionId)) continue;
    if (r.host) todayHostSet.add(r.host);
    if (!todaySessionAgent.has(r.sessionId)) todaySessionAgent.set(r.sessionId, r.agent);
    const hr = Number(formatLocal(r.startedAt, opts.timezone).slice(11, 13));
    const b = buckets[hr];
    if (!b) continue;
    b.turns += 1;
    if (!b.sessionIds.has(r.sessionId)) {
      b.sessionIds.add(r.sessionId);
      const label = (r.title ?? r.firstInput ?? '').trim();
      if (label && b.titles.length < 4 && !b.seenTitles.has(label)) {
        b.seenTitles.add(label);
        b.titles.push(label);
      }
    }
  }

  const todayFocusMap = sessionFocusBySession(db, from, to, gap);
  const todayAgentMap = new Map<Agent, { sessions: number; focusTimeMs: number }>();
  for (const [sid, agent] of todaySessionAgent.entries()) {
    const cur = todayAgentMap.get(agent) ?? { sessions: 0, focusTimeMs: 0 };
    cur.sessions += 1;
    cur.focusTimeMs += todayFocusMap.get(sid) ?? 0;
    todayAgentMap.set(agent, cur);
  }
  const todayAgents: TodayAgentItem[] = [...todayAgentMap.entries()]
    .map(([agent, v]) => ({ agent, sessions: v.sessions, focusTimeMs: v.focusTimeMs }))
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.sessions - a.sessions);
  const todayHosts = [...todayHostSet].sort();

  const hours: TodayHourBucket[] = buckets.map((b) => ({
    hour: b.hour,
    sessions: b.sessionIds.size,
    turns: b.turns,
    focusTimeMs: focusByHour.get(b.hour) ?? 0,
    titles: b.titles,
  }));

  const latestProgress = listLatestTopicProgress(db);
  const topicProgress: TodayPulseResponse['topicProgress'] = {};
  for (const [tid, rec] of latestProgress.entries()) {
    topicProgress[tid] = {
      summary: rec.summary,
      nextStep: rec.nextStep,
      milestonesCount: rec.milestones.length,
      source: rec.source,
      updatedAt: rec.createdAt,
    };
  }

  return {
    todayDate,
    todayFocusTimeMs: todayStats.focus.timeMs,
    todaySessions: todayStats.sessions.main,
    todayTurns: todayStats.turns,
    todayHosts,
    todayAgents,
    hours,
    topicProgress,
  };
}

// ---------------------------------------------------------------------------
// 2. Calendar View (GET /api/calendar)
// ---------------------------------------------------------------------------

export interface CalendarSessionItem {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  project: string | null;
  cwd: string | null;
  repoUrl: string | null;
  gitBranch: string | null;
  startedAt: Ms;
  lastActiveAt: Ms;
  startDate: string;
  endDate: string;
  isMultiDay: boolean;
  ownTurns: number;
  inheritedTurns: number;
  humanTurns: number;
  agentTimeMs: number;
  periodAgentTimeMs: number;
  periodLastActiveAt: Ms;
  periodTurns: number;
  focusTimeMs: number;
  firstInput: string | null;
  lastConclusion: string | null;
  lastStatus: TurnStatus;
  summary: string | null;
  outcome: { state: OutcomeState; note?: string } | null;
  topicLinks: {
    topicId: string;
    topicName: string;
    parentId: string | null;
    source: Source;
    reason: string | null;
  }[];
  linkSource: Source | null;
  topicsReviewed: boolean;
}

export interface CalendarTopicSpan {
  topicId: string;
  name: string;
  parentId: string | null;
  status: TopicStatus;
  startedAt: Ms;
  lastActiveAt: Ms;
  startDate: string;
  endDate: string;
  isMultiDay: boolean;
  sessionCount: number;
  agentTimeMs: number;
  focusTimeMs: number;
}

export interface CalendarRepoSpan {
  repoKey: string | null;
  name: string;
  startedAt: Ms;
  lastActiveAt: Ms;
  startDate: string;
  endDate: string;
  isMultiDay: boolean;
  sessionCount: number;
  agentTimeMs: number;
  focusTimeMs: number;
}

export interface CalendarDayHeat {
  date: string;
  sessionCount: number;
  focusTimeMs: number;
  agentTimeMs: number;
}

export interface CalendarResponse {
  view: 'day' | 'week' | 'month';
  from: Ms;
  to: Ms;
  timezone: string;
  groupBy: 'topic' | 'repo';
  topics: Topic[];
  repos: string[];
  allRepos: string[];
  allAgents: string[];
  unclassifiedCount: number;
  dayHeat: CalendarDayHeat[];
  topicSpans: CalendarTopicSpan[];
  repoSpans: CalendarRepoSpan[];
  sessions: CalendarSessionItem[];
}

export function calendarView(
  db: DatabaseSync,
  opts: {
    view: 'day' | 'week' | 'month';
    from: Ms;
    to: Ms;
    timezone: string;
    groupBy?: 'topic' | 'repo';
    agent?: string;
    host?: string;
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    presenceGapMinutes?: number;
  },
): CalendarResponse {
  const groupBy = opts.groupBy ?? 'topic';
  const scopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const sessionWhere = [`s.kind = 'main'`, 's.ignored = 0'];
  const sessionParams: (string | number)[] = [];
  if (opts.agent !== undefined) {
    sessionWhere.push('s.agent = ?');
    sessionParams.push(opts.agent);
  }
  if (opts.host !== undefined) {
    sessionWhere.push('s.host = ?');
    sessionParams.push(opts.host);
  }
  pushSessionIdFilter(sessionWhere, sessionParams, 's.id', allowedIds);

  // Use the covering index `turns_session_bounds` to find sessions overlapping [from, to)
  // without scanning bloated text columns across the whole turns table.
  // In day view, require actual turn activity inside [from, to) so idle days of multi-day sessions are excluded.
  const rows = all<{
    id: string;
    title: string | null;
    agent: Agent;
    host: string;
    project: string | null;
    cwd: string | null;
    repoUrl: string | null;
    gitBranch: string | null;
    startedAt: Ms;
    lastActiveAt: Ms;
    periodLastActiveAt: Ms | null;
    periodTurns: number;
    ownTurns: number;
    inheritedTurns: number;
    humanTurns: number;
    firstInput: string | null;
    lastConclusion: string | null;
    lastStatus: TurnStatus;
    topicsReviewed: number;
  }>(
    db,
    `WITH bounds AS (
       SELECT session_id,
              MIN(started_at) AS started_at,
              MAX(COALESCE(ended_at, started_at)) AS last_active_at,
              COUNT(*) AS own_turns,
              MAX(idx) AS last_idx,
              COUNT(CASE WHEN COALESCE(ended_at, started_at) >= ? AND started_at < ? THEN 1 END) AS period_turns,
              MAX(CASE
                    WHEN COALESCE(ended_at, started_at) >= ? AND started_at < ? THEN
                      CASE WHEN COALESCE(ended_at, started_at) > ? THEN ? ELSE COALESCE(ended_at, started_at) END
                  END) AS period_last_active_at
         FROM turns
        GROUP BY session_id
       HAVING ${opts.view === 'day' ? 'period_turns > 0' : 'last_active_at >= ? AND started_at < ?'}
     )
     SELECT s.id, s.title, s.agent, s.host,
            COALESCE(s.repo_url, s.cwd) AS project, s.cwd, s.repo_url AS repoUrl, s.git_branch AS gitBranch,
            b.started_at AS startedAt, b.last_active_at AS lastActiveAt,
            b.period_last_active_at AS periodLastActiveAt, b.period_turns AS periodTurns,
            b.own_turns AS ownTurns,
            (SELECT COUNT(*) FROM session_turns WHERE session_id = s.id) - b.own_turns AS inheritedTurns,
            (SELECT COUNT(*) FROM turns WHERE session_id = s.id AND initiator = 'human') AS humanTurns,
            (SELECT SUBSTR(input_text, 1, 160) FROM turns
              WHERE session_id = s.id AND initiator = 'human' ORDER BY idx ASC LIMIT 1) AS firstInput,
            SUBSTR(last_t.conclusion_text, 1, 200) AS lastConclusion,
            last_t.status AS lastStatus,
            CASE WHEN EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics') THEN 1 ELSE 0 END AS topicsReviewed
       FROM bounds b
       JOIN sessions s ON s.id = b.session_id
       JOIN turns last_t ON last_t.session_id = s.id AND last_t.idx = b.last_idx
      WHERE ${sessionWhere.join(' AND ')}
      ORDER BY b.started_at ASC, s.id`,
    opts.from,
    opts.to,
    opts.from,
    opts.to,
    opts.to,
    opts.to,
    ...(opts.view === 'day' ? [] : [opts.from, opts.to]),
    ...sessionParams,
  );

  const sessionIds = rows.map((r) => r.id);
  const agentTimes =
    sessionIds.length === 0
      ? new Map<string, number>()
      : agentTimeBySession(db, sessionIds, DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000);
  const periodAgentTimes =
    sessionIds.length === 0
      ? new Map<string, number>()
      : agentTimeBySession(db, sessionIds, DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000, { from: opts.from, to: opts.to });
  const focusTimes = sessionFocusBySession(db, opts.from, opts.to, opts.presenceGapMinutes ?? 10);

  const idsJson = JSON.stringify(sessionIds);
  const linksBySession = Map.groupBy(
    sessionIds.length === 0
      ? []
      : all<{
          sessionId: string;
          topicId: string;
          topicName: string;
          parentId: string | null;
          source: Source;
          reason: string | null;
        }>(
          db,
          `SELECT l.session_id AS sessionId, t.id AS topicId, t.name AS topicName,
                  t.parent_id AS parentId, l.source, l.reason
             FROM topic_links l JOIN topics t ON t.id = l.topic_id
            WHERE l.session_id IN (SELECT value FROM json_each(?))
            ORDER BY l.source = 'user' DESC, t.name`,
          idsJson,
        ),
    (r) => r.sessionId,
  );

  const notes = new Map<string, string>();
  if (sessionIds.length > 0) {
    for (const note of all<{ sessionId: string; kind: string; value: string }>(
      db,
      `SELECT session_id AS sessionId, kind, value FROM annotations
        WHERE start_turn_id IS NULL AND end_turn_id IS NULL
          AND session_id IN (SELECT value FROM json_each(?))
        ORDER BY source = 'user', created_at, rowid`,
      idsJson,
    )) {
      notes.set(`${note.kind} ${note.sessionId}`, note.value);
    }
  }

  const inheritedInput = db.prepare(
    `SELECT SUBSTR(t.input_text, 1, 160) AS text FROM session_turns st JOIN turns t ON t.id = st.turn_id
      WHERE st.session_id = ? AND t.initiator = 'human' ORDER BY st.idx LIMIT 1`,
  );

  const reposSet = new Set<string>();
  const spanMap = new Map<
    string,
    {
      topicId: string;
      name: string;
      parentId: string | null;
      startedAt: Ms;
      lastActiveAt: Ms;
      sessionIds: Set<string>;
      agentTimeMs: number;
      focusTimeMs: number;
    }
  >();
  const repoSpanMap = new Map<
    string,
    {
      repoKey: string | null;
      canonicalName: string;
      rawValues: Set<string>;
      anyStripped: boolean;
      name: string;
      startedAt: Ms;
      lastActiveAt: Ms;
      sessionIds: Set<string>;
      agentTimeMs: number;
      focusTimeMs: number;
    }
  >();

  // First pass: resolve canonical repo buckets so worktrees & cross-machine paths merge cleanly
  const sessionCanon = new Map<string, ReturnType<typeof canonicalRepo>>();
  const bucketRawMeta = new Map<string, { name: string; rawValues: Set<string>; anyStripped: boolean }>();
  for (const r of rows) {
    const canon = canonicalRepo(r.repoUrl, r.cwd);
    sessionCanon.set(r.id, canon);
    if (!canon) continue;
    let meta = bucketRawMeta.get(canon.key);
    if (!meta) {
      meta = { name: canon.name, rawValues: new Set(), anyStripped: false };
      bucketRawMeta.set(canon.key, meta);
    }
    meta.rawValues.add(canon.raw);
    if (canon.stripped) meta.anyStripped = true;
  }
  const resolvedProjectLabel = (canon: ReturnType<typeof canonicalRepo>): string | null => {
    if (!canon) return null;
    const meta = bucketRawMeta.get(canon.key);
    if (!meta) return canon.name;
    return meta.rawValues.size > 1 || meta.anyStripped ? meta.name : canon.raw;
  };

  const sessions: CalendarSessionItem[] = rows.map((r) => {
    const canon = sessionCanon.get(r.id) ?? null;
    const cleanProject = resolvedProjectLabel(canon);
    if (cleanProject) reposSet.add(cleanProject);
    const links = (linksBySession.get(r.id) ?? []).map(({ sessionId: _, ...rest }) => rest);
    const dedupLinks: CalendarSessionItem['topicLinks'] = [];
    const seenTopics = new Set<string>();
    for (const l of links) {
      if (seenTopics.has(l.topicId)) continue;
      seenTopics.add(l.topicId);
      dedupLinks.push(l);
    }
    const agentMs = agentTimes.get(r.id) ?? 0;
    const focusMs = focusTimes.get(r.id) ?? 0;

    // Aggregate per-repo span across the calendar window (canonicalized across worktrees & hosts)
    const repoMapKey = canon ? canon.key : '__no_repo__';
    let rsp = repoSpanMap.get(repoMapKey);
    if (!rsp) {
      rsp = {
        repoKey: cleanProject,
        canonicalName: canon ? canon.name : '(no project)',
        rawValues: new Set(canon ? [canon.raw] : []),
        anyStripped: Boolean(canon?.stripped),
        name: cleanProject ?? '(no project)',
        startedAt: r.startedAt,
        lastActiveAt: r.lastActiveAt,
        sessionIds: new Set(),
        agentTimeMs: 0,
        focusTimeMs: 0,
      };
      repoSpanMap.set(repoMapKey, rsp);
    } else if (canon) {
      rsp.rawValues.add(canon.raw);
      if (canon.stripped) rsp.anyStripped = true;
      rsp.repoKey = cleanProject;
      rsp.name = cleanProject ?? '(no project)';
    }
    if (r.startedAt < rsp.startedAt) rsp.startedAt = r.startedAt;
    if (r.lastActiveAt > rsp.lastActiveAt) rsp.lastActiveAt = r.lastActiveAt;
    if (!rsp.sessionIds.has(r.id)) {
      rsp.sessionIds.add(r.id);
      rsp.agentTimeMs += agentMs;
      rsp.focusTimeMs += focusMs;
    }

    for (const l of dedupLinks) {
      let sp = spanMap.get(l.topicId);
      if (!sp) {
        sp = {
          topicId: l.topicId,
          name: l.topicName,
          parentId: l.parentId,
          startedAt: r.startedAt,
          lastActiveAt: r.lastActiveAt,
          sessionIds: new Set(),
          agentTimeMs: 0,
          focusTimeMs: 0,
        };
        spanMap.set(l.topicId, sp);
      }
      if (r.startedAt < sp.startedAt) sp.startedAt = r.startedAt;
      if (r.lastActiveAt > sp.lastActiveAt) sp.lastActiveAt = r.lastActiveAt;
      if (!sp.sessionIds.has(r.id)) {
        sp.sessionIds.add(r.id);
        sp.agentTimeMs += agentMs;
        sp.focusTimeMs += focusMs;
      }
    }

    const rawSummary = notes.get(`summary ${r.id}`);
    const rawOutcome = notes.get(`outcome ${r.id}`);
    const first =
      r.firstInput ??
      (r.humanTurns === 0
        ? ((inheritedInput.get(r.id) as { text: string | null } | undefined)?.text ?? null)
        : null);
    const startDate = formatLocal(r.startedAt, opts.timezone).slice(0, 10);
    const endDate = formatLocal(r.lastActiveAt, opts.timezone).slice(0, 10);
    const linkSource: Source | null = dedupLinks.some((l) => l.source === 'user')
      ? 'user'
      : (dedupLinks[0]?.source ?? null);

    return {
      id: r.id,
      title: r.title,
      agent: r.agent,
      host: r.host,
      project: cleanProject,
      cwd: r.cwd,
      repoUrl: r.repoUrl,
      gitBranch: r.gitBranch,
      startedAt: r.startedAt,
      lastActiveAt: r.lastActiveAt,
      startDate,
      endDate,
      isMultiDay: !sameLocalDay(r.startedAt, r.lastActiveAt, opts.timezone),
      ownTurns: r.ownTurns,
      inheritedTurns: r.inheritedTurns,
      humanTurns: r.humanTurns,
      agentTimeMs: agentMs,
      periodAgentTimeMs: periodAgentTimes.get(r.id) ?? 0,
      periodLastActiveAt: r.periodLastActiveAt ?? r.lastActiveAt,
      periodTurns: r.periodTurns,
      focusTimeMs: focusMs,
      firstInput: first ? first.slice(0, 140) : null,
      lastConclusion: r.lastConclusion ? r.lastConclusion.slice(0, 180) : null,
      lastStatus: r.lastStatus,
      summary: rawSummary ? ((JSON.parse(rawSummary) as { text?: string }).text ?? null) : null,
      outcome: rawOutcome ? (JSON.parse(rawOutcome) as { state: OutcomeState; note?: string }) : null,
      topicLinks: dedupLinks,
      linkSource,
      topicsReviewed: Boolean(r.topicsReviewed),
    };
  });

  const allTopics = all<Topic>(
    db,
    `SELECT id, parent_id AS parentId, name, status, scope, source, created_at AS createdAt
       FROM topics ORDER BY name, id`,
  );
  const statusById = new Map(allTopics.map((t) => [t.id, t.status]));

  const topicSpans: CalendarTopicSpan[] = [...spanMap.values()]
    .map((sp) => {
      const startDate = formatLocal(sp.startedAt, opts.timezone).slice(0, 10);
      const endDate = formatLocal(sp.lastActiveAt, opts.timezone).slice(0, 10);
      return {
        topicId: sp.topicId,
        name: sp.name,
        parentId: sp.parentId,
        status: statusById.get(sp.topicId) ?? 'active',
        startedAt: sp.startedAt,
        lastActiveAt: sp.lastActiveAt,
        startDate,
        endDate,
        isMultiDay: startDate !== endDate,
        sessionCount: sp.sessionIds.size,
        agentTimeMs: sp.agentTimeMs,
        focusTimeMs: sp.focusTimeMs,
      };
    })
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt);

  const repoSpans: CalendarRepoSpan[] = [...repoSpanMap.values()]
    .map((sp) => {
      const startDate = formatLocal(sp.startedAt, opts.timezone).slice(0, 10);
      const endDate = formatLocal(sp.lastActiveAt, opts.timezone).slice(0, 10);
      return {
        repoKey: sp.repoKey,
        name: sp.name,
        startedAt: sp.startedAt,
        lastActiveAt: sp.lastActiveAt,
        startDate,
        endDate,
        isMultiDay: startDate !== endDate,
        sessionCount: sp.sessionIds.size,
        agentTimeMs: sp.agentTimeMs,
        focusTimeMs: sp.focusTimeMs,
      };
    })
    .sort((a, b) => {
      if (a.repoKey === null && b.repoKey !== null) return 1;
      if (a.repoKey !== null && b.repoKey === null) return -1;
      return b.sessionCount - a.sessionCount || b.lastActiveAt - a.lastActiveAt;
    });

  const allRepoBuckets = new Map<string, { name: string; rawValues: Set<string>; anyStripped: boolean }>();
  for (const r of all<{ repoUrl: string | null; cwd: string | null }>(
    db,
    `SELECT DISTINCT repo_url AS repoUrl, cwd FROM sessions WHERE kind = 'main' AND ignored = 0`,
  )) {
    const canon = canonicalRepo(r.repoUrl, r.cwd);
    if (!canon) continue;
    let bucket = allRepoBuckets.get(canon.key);
    if (!bucket) {
      bucket = { name: canon.name, rawValues: new Set(), anyStripped: false };
      allRepoBuckets.set(canon.key, bucket);
    }
    bucket.rawValues.add(canon.raw);
    if (canon.stripped) bucket.anyStripped = true;
  }
  const allRepos = [...allRepoBuckets.values()]
    .map((b) => (b.rawValues.size > 1 || b.anyStripped ? b.name : [...b.rawValues][0]!))
    .sort();

  const allAgents = all<{ agent: string }>(
    db,
    `SELECT s.agent
       FROM sessions s
      WHERE s.kind = 'main' AND s.ignored = 0
        AND EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id)
      GROUP BY s.agent
      ORDER BY COUNT(*) DESC, s.agent`,
  ).map((r) => r.agent);

  const heatMap = new Map<string, CalendarDayHeat>();
  for (const s of sessions) {
    const startKey = s.startDate;
    const endKey = s.endDate;
    // Attribute session heat to its start and end days (and intermediate days for short spans <= 14d).
    const dates = new Set<string>([startKey, endKey]);
    if (s.isMultiDay) {
      const spanDays = Math.min(14, Math.ceil((s.lastActiveAt - s.startedAt) / 86_400_000));
      for (let d = 1; d < spanDays; d += 1) {
        dates.add(formatLocal(s.startedAt + d * 86_400_000, opts.timezone).slice(0, 10));
      }
    }
    const perDayFocus = Math.round(s.focusTimeMs / dates.size);
    const perDayAgent = Math.round(s.agentTimeMs / dates.size);
    for (const dt of dates) {
      let cell = heatMap.get(dt);
      if (!cell) {
        cell = { date: dt, sessionCount: 0, focusTimeMs: 0, agentTimeMs: 0 };
        heatMap.set(dt, cell);
      }
      cell.sessionCount += 1;
      cell.focusTimeMs += perDayFocus;
      cell.agentTimeMs += perDayAgent;
    }
  }

  const unclassifiedCount = sessions.filter((s) => s.topicLinks.length === 0).length;

  return {
    view: opts.view,
    from: opts.from,
    to: opts.to,
    timezone: opts.timezone,
    groupBy,
    topics: allTopics,
    repos: [...reposSet].sort(),
    allRepos,
    allAgents,
    unclassifiedCount,
    dayHeat: [...heatMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    topicSpans,
    repoSpans,
    sessions,
  };
}

// ---------------------------------------------------------------------------
// 3. Topics Tree & Single Topic Detail (GET /api/topics, GET /api/topics/:id)
// ---------------------------------------------------------------------------

export interface TopicTreeNode extends Topic {
  effectiveScope: WorkScope | null;
  inheritedScopeFrom: string | null;
  depth: number;
  directSessions: number;
  totalSessions: number;
  totalAgentTimeMs: number;
  lastActiveAt: Ms | null;
  nextStep: string | null;
  progressSummary: string | null;
  children: TopicTreeNode[];
}

export function topicTree(
  db: DatabaseSync,
  opts: {
    status?: TopicStatus;
    from?: Ms;
    to?: Ms;
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    includeAgentTime?: boolean;
  } = {},
): {
  roots: TopicTreeNode[];
  flat: (Topic & {
    effectiveScope: WorkScope | null;
    inheritedScopeFrom: string | null;
    directSessions: number;
    totalSessions: number;
    totalAgentTimeMs: number;
    lastActiveAt: Ms | null;
    nextStep: string | null;
    progressSummary: string | null;
  })[];
} {
  const scopeFilter = opts.scope ?? 'all';
  const includeAgentTime = opts.includeAgentTime ?? true;
  const resolver = createScopeResolver(db, opts.scopeConfig);
  const allowedIds = scopeFilter !== 'all' ? resolver.matchingSessionIds(scopeFilter) : undefined;

  const topics = all<Topic>(
    db,
    `SELECT id, parent_id AS parentId, name, status, scope, source, created_at AS createdAt
       FROM topics WHERE ? IS NULL OR status = ? ORDER BY name, id`,
    opts.status ?? null,
    opts.status ?? null,
  );

  const linkWhere = [`s.kind = 'main'`, 's.ignored = 0'];
  const linkParams: (string | number)[] = [];
  pushSessionIdFilter(linkWhere, linkParams, 's.id', allowedIds);

  const timeWhere: string[] = [];
  const timeParams: (string | number)[] = [];
  if (opts.from !== undefined) {
    timeWhere.push('sp.lastActiveAt >= ?');
    timeParams.push(opts.from);
  }
  if (opts.to !== undefined) {
    timeWhere.push('sp.startedAt < ?');
    timeParams.push(opts.to);
  }
  const timeWhereSql = timeWhere.length > 0 ? `WHERE ${timeWhere.join(' AND ')}` : '';

  // Aggregate turn spans ONLY for topic-linked main sessions instead of scanning the full session_overview view.
  const linkRows = all<{ topicId: string; sessionId: string; lastActiveAt: Ms }>(
    db,
    `WITH linked AS (
       SELECT DISTINCT l.topic_id AS topicId, s.id AS sessionId
         FROM topic_links l
         JOIN sessions s ON s.id = l.session_id
        WHERE ${linkWhere.join(' AND ')}
     ),
     linked_sessions AS (
       SELECT DISTINCT sessionId FROM linked
     ),
     session_span AS (
       SELECT t.session_id AS sessionId,
              MIN(t.started_at) AS startedAt,
              MAX(COALESCE(t.ended_at, t.started_at)) AS lastActiveAt
         FROM linked_sessions ls
        CROSS JOIN turns t ON t.session_id = ls.sessionId
        GROUP BY t.session_id
     )
     SELECT lk.topicId, lk.sessionId, sp.lastActiveAt
       FROM linked lk
       JOIN session_span sp ON sp.sessionId = lk.sessionId
      ${timeWhereSql}`,
    ...linkParams,
    ...timeParams,
  );

  const allSessionIds = [...new Set(linkRows.map((r) => r.sessionId))];
  const agentTimes =
    !includeAgentTime || allSessionIds.length === 0
      ? new Map<string, number>()
      : agentTimeBySession(db, allSessionIds, DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000);
  const lastActiveBySession = new Map<string, Ms>();
  const directByTopic = new Map<string, Set<string>>();
  for (const r of linkRows) {
    lastActiveBySession.set(r.sessionId, r.lastActiveAt);
    let set = directByTopic.get(r.topicId);
    if (!set) directByTopic.set(r.topicId, (set = new Set()));
    set.add(r.sessionId);
  }

  const byId = new Map(topics.map((t) => [t.id, t]));
  const progressByTopic = topics.length > 0 ? listLatestTopicProgress(db, topics.map((t) => t.id)) : new Map();
  const childIds = new Map<string, string[]>();
  const rootIds: string[] = [];
  for (const t of topics) {
    if (t.parentId !== null && byId.has(t.parentId)) {
      let arr = childIds.get(t.parentId);
      if (!arr) childIds.set(t.parentId, (arr = []));
      arr.push(t.id);
    } else {
      rootIds.push(t.id);
    }
  }

  const subtreeSessionsCache = new Map<string, Set<string>>();
  const collectSubtree = (id: string, visiting = new Set<string>()): Set<string> => {
    const cached = subtreeSessionsCache.get(id);
    if (cached) return cached;
    const result = new Set<string>(directByTopic.get(id) ?? []);
    if (visiting.has(id)) return result;
    visiting.add(id);
    for (const cid of childIds.get(id) ?? []) {
      for (const sid of collectSubtree(cid, visiting)) result.add(sid);
    }
    subtreeSessionsCache.set(id, result);
    return result;
  };

  const buildNode = (id: string, depth: number): TopicTreeNode => {
    const t = byId.get(id)!;
    const direct = directByTopic.get(id) ?? new Set<string>();
    const total = collectSubtree(id);
    let totalAgentTimeMs = 0;
    let lastActiveAt: Ms | null = null;
    for (const sid of total) {
      totalAgentTimeMs += agentTimes.get(sid) ?? 0;
      const at = lastActiveBySession.get(sid);
      if (at !== undefined && (lastActiveAt === null || at > lastActiveAt)) lastActiveAt = at;
    }
    const ts = resolver.resolveTopic(id);
    const prog = progressByTopic.get(id);
    return {
      ...t,
      effectiveScope: ts.effectiveScope,
      inheritedScopeFrom: ts.inheritedFrom,
      depth,
      directSessions: direct.size,
      totalSessions: total.size,
      totalAgentTimeMs,
      lastActiveAt,
      nextStep: prog?.nextStep ?? null,
      progressSummary: prog?.summary ?? null,
      children: (childIds.get(id) ?? []).map((cid) => buildNode(cid, depth + 1)),
    };
  };

  const filterScopedNodes = (nodes: TopicTreeNode[]): TopicTreeNode[] => {
    if (scopeFilter === 'all') return nodes;
    const out: TopicTreeNode[] = [];
    for (const node of nodes) {
      if (node.effectiveScope !== null && node.effectiveScope !== scopeFilter) continue;
      const children = filterScopedNodes(node.children);
      const matchesOwnScope = node.effectiveScope === scopeFilter;
      if (matchesOwnScope || node.totalSessions > 0 || children.length > 0) {
        out.push({ ...node, children });
      }
    }
    return out;
  };

  const roots = filterScopedNodes(rootIds.map((id) => buildNode(id, 1)));
  const flat: (Topic & {
    effectiveScope: WorkScope | null;
    inheritedScopeFrom: string | null;
    directSessions: number;
    totalSessions: number;
    totalAgentTimeMs: number;
    lastActiveAt: Ms | null;
    nextStep: string | null;
    progressSummary: string | null;
  })[] = [];
  const flatten = (nodes: TopicTreeNode[]) => {
    for (const n of nodes) {
      const { children, depth: _, ...rest } = n;
      flat.push(rest);
      flatten(children);
    }
  };
  flatten(roots);
  return { roots, flat };
}

export interface TopicDetailResponse {
  topic: Topic;
  effectiveScope: WorkScope | null;
  inheritedScopeFrom: string | null;
  breadcrumbs: { id: string; name: string }[];
  progress: TopicProgressRecord | null;
  children: {
    id: string;
    name: string;
    status: TopicStatus;
    totalSessions: number;
    totalAgentTimeMs: number;
    lastActiveAt: Ms | null;
  }[];
  sessions: {
    id: string;
    title: string | null;
    agent: Agent;
    host: string;
    project: string | null;
    gitBranch: string | null;
    startedAt: Ms;
    lastActiveAt: Ms;
    ownTurns: number;
    humanTurns: number;
    agentTimeMs: number;
    firstInput: string | null;
    lastConclusion: string | null;
    lastStatus: TurnStatus;
    summary: string | null;
    outcome: { state: OutcomeState; note?: string } | null;
    viaTopicId: string;
    viaTopicName: string;
    linkSource: Source;
    linkReason: string | null;
    startTurnId: string | null;
    endTurnId: string | null;
  }[];
  hosts: { host: string; sessions: number }[];
  repos: { project: string; sessions: number }[];
  modifiedFiles: { path: string; edits: number; lastEditedAt: Ms | null }[];
  totalAgentTimeMs: number;
  totalSessions: number;
  lastActiveAt: Ms | null;
}

export function topicDetail(
  db: DatabaseSync,
  topicId: string,
  opts: { scope?: ScopeFilter; scopeConfig?: ScopeConfig } = {},
): TopicDetailResponse {
  const scopeFilter = opts.scope ?? 'all';
  const resolver = createScopeResolver(db, opts.scopeConfig);
  const allowedSet = scopeFilter !== 'all' ? resolver.matchingSessionIdSet(scopeFilter) : null;
  const topic = get<Topic>(
    db,
    `SELECT id, parent_id AS parentId, name, status, scope, source, created_at AS createdAt
       FROM topics WHERE id = ?`,
    topicId,
  );
  if (!topic) throw new InputError(`topic not found: ${topicId}`);
  const resolvedTopic = resolver.resolveTopic(topic.id);

  // Breadcrumbs up to root
  const breadcrumbs: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  let cursor: Topic | undefined = topic;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    breadcrumbs.unshift({ id: cursor.id, name: cursor.name });
    cursor =
      cursor.parentId === null
        ? undefined
        : get<Topic>(
            db,
            `SELECT id, parent_id AS parentId, name, status, scope, source, created_at AS createdAt
               FROM topics WHERE id = ?`,
            cursor.parentId,
          );
  }

  const tree = topicTree(db, { scope: scopeFilter, scopeConfig: opts.scopeConfig, includeAgentTime: false });
  const flatMap = new Map(tree.flat.map((t) => [t.id, t]));
  const directChildren = all<Topic>(
    db,
    `SELECT id, parent_id AS parentId, name, status, scope, source, created_at AS createdAt
       FROM topics WHERE parent_id = ? ORDER BY name, id`,
    topicId,
  ).map((c) => {
    const agg = flatMap.get(c.id);
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      totalSessions: agg?.totalSessions ?? 0,
      totalAgentTimeMs: 0,
      lastActiveAt: agg?.lastActiveAt ?? null,
    };
  });

  const subtreeIds = topicWithSubtopics(db, topicId);
  const subJson = JSON.stringify(subtreeIds);

  const sessionRows = all<{
    id: string;
    title: string | null;
    agent: Agent;
    host: string;
    project: string | null;
    gitBranch: string | null;
    startedAt: Ms;
    lastActiveAt: Ms;
    ownTurns: number;
    humanTurns: number;
    firstInput: string | null;
    lastConclusion: string | null;
    lastStatus: TurnStatus;
    viaTopicId: string;
    viaTopicName: string;
    linkSource: Source;
    linkReason: string | null;
    startTurnId: string | null;
    endTurnId: string | null;
  }>(
    db,
    `WITH sub_links AS (
       SELECT l.topic_id AS viaTopicId, tp.name AS viaTopicName,
              l.source AS linkSource, l.reason AS linkReason,
              l.start_turn_id AS startTurnId, l.end_turn_id AS endTurnId,
              s.id, s.title, s.agent, s.host, COALESCE(s.repo_url, s.cwd) AS project, s.git_branch AS gitBranch
         FROM topic_links l
         JOIN topics tp ON tp.id = l.topic_id
         JOIN sessions s ON s.id = l.session_id AND s.kind = 'main' AND s.ignored = 0
        WHERE l.topic_id IN (SELECT value FROM json_each(?))
     ),
     sub_sessions AS (
       SELECT DISTINCT id FROM sub_links
     ),
     session_agg AS (
       SELECT t.session_id AS sessionId,
              MIN(t.started_at) AS startedAt,
              MAX(COALESCE(t.ended_at, t.started_at)) AS lastActiveAt,
              COUNT(*) AS ownTurns,
              SUM(t.initiator = 'human') AS humanTurns,
              MAX(t.idx) AS lastIdx
         FROM sub_sessions ss
        CROSS JOIN turns t ON t.session_id = ss.id
        GROUP BY t.session_id
     ),
     session_meta AS (
       SELECT agg.sessionId, agg.startedAt, agg.lastActiveAt, agg.ownTurns, agg.humanTurns,
              SUBSTR(
                (SELECT input_text FROM turns
                  WHERE session_id = agg.sessionId AND initiator = 'human' ORDER BY idx ASC LIMIT 1),
                1,
                800
              ) AS firstInput,
              SUBSTR(last.conclusion_text, 1, 1400) AS lastConclusion,
              last.status AS lastStatus
         FROM session_agg agg
         JOIN turns last ON last.session_id = agg.sessionId AND last.idx = agg.lastIdx
     )
     SELECT sl.id, sl.title, sl.agent, sl.host, sl.project, sl.gitBranch,
            sm.startedAt, sm.lastActiveAt, sm.ownTurns, sm.humanTurns,
            sm.firstInput, sm.lastConclusion, sm.lastStatus,
            sl.viaTopicId, sl.viaTopicName, sl.linkSource, sl.linkReason,
            sl.startTurnId, sl.endTurnId
       FROM sub_links sl
       JOIN session_meta sm ON sm.sessionId = sl.id
      ORDER BY sm.lastActiveAt DESC, sl.id`,
    subJson,
  );

  // Deduplicate by session id, keeping the link closest to current topic or user link first.
  const dedupedRows: typeof sessionRows = [];
  const seenSessions = new Set<string>();
  const sessionsByTopic = new Map<string, Set<string>>();
  for (const r of sessionRows) {
    if (allowedSet && !allowedSet.has(r.id)) continue;
    let topicSet = sessionsByTopic.get(r.viaTopicId);
    if (!topicSet) sessionsByTopic.set(r.viaTopicId, (topicSet = new Set()));
    topicSet.add(r.id);
    if (seenSessions.has(r.id)) continue;
    seenSessions.add(r.id);
    dedupedRows.push(r);
  }

  const sessionIds = dedupedRows.map((r) => r.id);
  const idsJson = JSON.stringify(sessionIds);
  const agentTimes =
    sessionIds.length === 0
      ? new Map<string, number>()
      : agentTimeBySession(db, sessionIds, DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000);

  if (directChildren.length > 0 && agentTimes.size > 0) {
    for (const child of directChildren) {
      if (!flatMap.has(child.id)) continue;
      const childSessions = new Set<string>();
      for (const tid of topicWithSubtopics(db, child.id)) {
        const set = sessionsByTopic.get(tid);
        if (!set) continue;
        for (const sid of set) childSessions.add(sid);
      }
      let sum = 0;
      for (const sid of childSessions) sum += agentTimes.get(sid) ?? 0;
      child.totalAgentTimeMs = sum;
    }
  }

  const notes = new Map<string, string>();
  if (sessionIds.length > 0) {
    for (const note of all<{ sessionId: string; kind: string; value: string }>(
      db,
      `SELECT session_id AS sessionId, kind, value FROM annotations
        WHERE start_turn_id IS NULL AND end_turn_id IS NULL
          AND session_id IN (SELECT value FROM json_each(?))
        ORDER BY source = 'user', created_at, rowid`,
      idsJson,
    )) {
      notes.set(`${note.kind} ${note.sessionId}`, note.value);
    }
  }

  const hostCounts = new Map<string, number>();
  const repoCounts = new Map<string, number>();
  let totalAgentTimeMs = 0;
  let lastActiveAt: Ms | null = null;

  const sessions = dedupedRows.map((r, idx) => {
    const ms = agentTimes.get(r.id) ?? 0;
    totalAgentTimeMs += ms;
    if (lastActiveAt === null || r.lastActiveAt > lastActiveAt) lastActiveAt = r.lastActiveAt;
    hostCounts.set(r.host, (hostCounts.get(r.host) ?? 0) + 1);
    const repoKey = r.project ?? '(no project)';
    repoCounts.set(repoKey, (repoCounts.get(repoKey) ?? 0) + 1);
    const rawSummary = notes.get(`summary ${r.id}`);
    const rawOutcome = notes.get(`outcome ${r.id}`);
    const isTop = idx < 3;
    return {
      ...r,
      agentTimeMs: ms,
      firstInput: r.firstInput ? clipAtBoundary(r.firstInput, isTop ? 400 : 200) : null,
      lastConclusion: r.lastConclusion ? clipAtBoundary(r.lastConclusion, isTop ? 800 : 240) : null,
      summary: rawSummary ? ((JSON.parse(rawSummary) as { text?: string }).text ?? null) : null,
      outcome: rawOutcome ? (JSON.parse(rawOutcome) as { state: OutcomeState; note?: string }) : null,
    };
  });

  const modifiedFiles =
    sessionIds.length === 0
      ? []
      : all<{ path: string; edits: number; lastEditedAt: Ms | null }>(
          db,
          `SELECT c.target AS path, COUNT(*) AS edits, MAX(COALESCE(c.ended_at, c.started_at, t.started_at)) AS lastEditedAt
             FROM (SELECT value AS sid FROM json_each(?)) ids
            CROSS JOIN turns t ON t.session_id = ids.sid
            CROSS JOIN tool_calls c ON c.turn_id = t.id
            WHERE c.category = 'file_edit'
              AND c.target IS NOT NULL AND c.target <> ''
            GROUP BY c.target
            ORDER BY edits DESC, lastEditedAt DESC
            LIMIT 50`,
          idsJson,
        );

  return {
    topic,
    effectiveScope: resolvedTopic.effectiveScope,
    inheritedScopeFrom: resolvedTopic.inheritedFrom,
    breadcrumbs,
    progress: getTopicProgress(db, topicId),
    children: directChildren,
    sessions,
    hosts: [...hostCounts.entries()]
      .map(([host, count]) => ({ host, sessions: count }))
      .sort((a, b) => b.sessions - a.sessions),
    repos: [...repoCounts.entries()]
      .map(([project, count]) => ({ project, sessions: count }))
      .sort((a, b) => b.sessions - a.sessions),
    modifiedFiles,
    totalAgentTimeMs,
    totalSessions: sessions.length,
    lastActiveAt,
  };
}

// ---------------------------------------------------------------------------
// 4. Cross-machine Memory Search (GET /api/search)
// ---------------------------------------------------------------------------

export interface SearchHit {
  kind: 'topic' | 'session' | 'turn';
  topicId: string | null;
  sessionId: string | null;
  turnId: string | null;
  title: string | null;
  project: string | null;
  agent: string | null;
  host: string | null;
  timestamp: Ms | null;
  matchedIn: string;
  excerpt: string;
}

export function searchMemory(
  db: DatabaseSync,
  opts: { q: string; limit?: number; agent?: string; host?: string; scope?: ScopeFilter; scopeConfig?: ScopeConfig },
): { query: string; hits: SearchHit[] } {
  const q = opts.q.trim();
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  if (!q) return { query: '', hits: [] };

  const scopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const pattern = `%${escapeLike(q)}%`;
  const hits: SearchHit[] = [];

  // 1. Matching topics
  if (opts.agent === undefined && opts.host === undefined) {
    for (const row of all<{ id: string; name: string; status: string; createdAt: Ms }>(
      db,
      `SELECT id, name, status, created_at AS createdAt
         FROM topics WHERE name LIKE ? ESCAPE '\\' ORDER BY name LIMIT ?`,
      pattern,
      Math.min(10, limit),
    )) {
      if (resolver) {
        const ts = resolver.resolveTopic(row.id);
        if (ts.effectiveScope !== null && ts.effectiveScope !== scopeFilter) continue;
      }
      hits.push({
        kind: 'topic',
        topicId: row.id,
        sessionId: null,
        turnId: null,
        title: row.name,
        project: null,
        agent: null,
        host: null,
        timestamp: row.createdAt,
        matchedIn: 'topic',
        excerpt: `事项 · ${row.name} (${row.status})`,
      });
    }
  }

  // 2. Matching session titles / repos / cwds / branches
  const sWhere = [
    `s.kind = 'main'`,
    's.ignored = 0',
    `(s.title LIKE ? ESCAPE '\\' OR s.repo_url LIKE ? ESCAPE '\\' OR s.cwd LIKE ? ESCAPE '\\' OR s.git_branch LIKE ? ESCAPE '\\')`,
  ];
  const sParams: (string | number)[] = [pattern, pattern, pattern, pattern];
  if (opts.agent !== undefined) {
    sWhere.push('s.agent = ?');
    sParams.push(opts.agent);
  }
  if (opts.host !== undefined) {
    sWhere.push('s.host = ?');
    sParams.push(opts.host);
  }
  pushSessionIdFilter(sWhere, sParams, 's.id', allowedIds);
  const seenSessions = new Set<string>();
  const remainingForSessions = Math.max(0, limit - hits.length);
  if (remainingForSessions > 0) {
    for (const row of all<{
      id: string;
      title: string | null;
      project: string | null;
      gitBranch: string | null;
      agent: string;
      host: string;
      lastActiveAt: Ms;
      firstInput: string | null;
    }>(
      db,
      `SELECT s.id, s.title, COALESCE(s.repo_url, s.cwd) AS project, s.git_branch AS gitBranch,
              s.agent, s.host, o.last_active_at AS lastActiveAt, o.first_input AS firstInput
         FROM sessions s JOIN session_overview o ON o.session_id = s.id
        WHERE ${sWhere.join(' AND ')}
        ORDER BY o.last_active_at DESC
        LIMIT ?`,
      ...sParams,
      Math.min(15, remainingForSessions),
    )) {
      seenSessions.add(row.id);
      const sourceText = row.title?.toLowerCase().includes(q.toLowerCase())
        ? row.title
        : row.project ?? row.gitBranch ?? row.firstInput ?? '';
      hits.push({
        kind: 'session',
        topicId: null,
        sessionId: row.id,
        turnId: null,
        title: row.title,
        project: row.project,
        agent: row.agent,
        host: row.host,
        timestamp: row.lastActiveAt,
        matchedIn: row.title?.toLowerCase().includes(q.toLowerCase()) ? 'title' : 'project',
        excerpt: snippetAround(sourceText, q),
      });
    }
  }

  // 3. Matching turns (human input or conclusion text)
  const remainingForTurns = Math.max(0, limit - hits.length);
  if (remainingForTurns > 0) {
    const tWhere = [
      `s.kind = 'main'`,
      's.ignored = 0',
      `(t.input_text LIKE ? ESCAPE '\\' OR t.conclusion_text LIKE ? ESCAPE '\\')`,
    ];
    const tParams: (string | number)[] = [pattern, pattern];
    if (opts.agent !== undefined) {
      tWhere.push('s.agent = ?');
      tParams.push(opts.agent);
    }
    if (opts.host !== undefined) {
      tWhere.push('s.host = ?');
      tParams.push(opts.host);
    }
    pushSessionIdFilter(tWhere, tParams, 's.id', allowedIds);
    for (const row of all<{
      turnId: string;
      sessionId: string;
      title: string | null;
      project: string | null;
      agent: string;
      host: string;
      startedAt: Ms;
      inputText: string | null;
      conclusionText: string | null;
    }>(
      db,
      `SELECT t.id AS turnId, s.id AS sessionId, s.title, COALESCE(s.repo_url, s.cwd) AS project,
              s.agent, s.host, t.started_at AS startedAt, t.input_text AS inputText, t.conclusion_text AS conclusionText
         FROM turns t JOIN sessions s ON s.id = t.session_id
        WHERE ${tWhere.join(' AND ')}
        ORDER BY t.started_at DESC
        LIMIT ?`,
      ...tParams,
      remainingForTurns,
    )) {
      const inInput = row.inputText?.toLowerCase().includes(q.toLowerCase()) ?? false;
      const body = inInput ? (row.inputText ?? '') : (row.conclusionText ?? '');
      hits.push({
        kind: 'turn',
        topicId: null,
        sessionId: row.sessionId,
        turnId: row.turnId,
        title: row.title,
        project: row.project,
        agent: row.agent,
        host: row.host,
        timestamp: row.startedAt,
        matchedIn: inInput ? 'input' : 'conclusion',
        excerpt: snippetAround(body, q),
      });
    }
  }

  return { query: q, hits: hits.slice(0, limit) };
}

// ---------------------------------------------------------------------------
// 5. Insights Update Helper (for PUT /api/insights/:id append-only)
// ---------------------------------------------------------------------------

export function getInsightById(db: DatabaseSync, id: string): Insight | null {
  const row = get<Omit<Insight, 'basis'> & { basis: string }>(
    db,
    `SELECT id, kind, COALESCE(scope, 'all') AS scope, period_start AS periodStart, period_end AS periodEnd, body, basis, source,
            run_id AS runId, created_at AS createdAt
       FROM insights WHERE id = ?`,
    id,
  );
  if (!row) return null;
  return { ...row, basis: JSON.parse(row.basis) as InsightBasis };
}

// ---------------------------------------------------------------------------
// 6. Sources & Privacy Status (GET /api/sources)
// ---------------------------------------------------------------------------

export interface SourcesStatusResponse {
  configPath: string;
  config: Config;
  localAgents: { agent: Agent; path: string; detected: boolean }[];
  dbSources: {
    host: string;
    agent: Agent;
    mainSessions: number;
    subagentSessions: number;
    systemSessions: number;
    filteredNoise: number;
    turns: number;
    lastSyncedAt: Ms | null;
  }[];
  sshAliases: string[];
  projects: { project: string; cwd: string | null; repoUrl: string | null; sessions: number; textStored: boolean }[];
  scope: ScopeConfig;
  hasScopeConfig: boolean;
  ignoredSessions: IgnoredSessionItem[];
  mcpInstallCommand: string;
  mcpConfigExample: {
    mcpServers: {
      idid: {
        command: string;
        args: string[];
      };
    };
  };
}

export function sourcesStatus(
  db: DatabaseSync,
  opts: { configPath: string; config: Config; dbPath: string; repoDir: string; sshConfigPath?: string },
): SourcesStatusResponse {
  const localAgents = AGENTS.map((agent) => {
    const info = resolveDefaultAgentRoot(agent);
    return { agent, path: info.path, detected: info.detected };
  });

  const cursorRows = all<{ host: string; agent: Agent; lastSyncedAt: Ms }>(
    db,
    `SELECT host, agent, MAX(synced_at) AS lastSyncedAt FROM sync_cursors GROUP BY host, agent`,
  );
  const syncedMap = new Map(cursorRows.map((r) => [`${r.host}\0${r.agent}`, r.lastSyncedAt]));

  const dbRows = all<{
    host: string;
    agent: Agent;
    mainSessions: number;
    subagentSessions: number;
    systemSessions: number;
    turns: number;
  }>(
    db,
    `SELECT s.host, s.agent,
            SUM(s.kind = 'main') AS mainSessions,
            SUM(s.kind = 'subagent') AS subagentSessions,
            SUM(s.kind = 'system') AS systemSessions,
            COALESCE(SUM(tc.n), 0) AS turns
       FROM sessions s
       LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM turns GROUP BY session_id) tc
         ON tc.session_id = s.id
      WHERE s.ignored = 0
      GROUP BY s.host, s.agent
      ORDER BY s.host, s.agent`,
  );

  const dbSources = dbRows.map((r) => ({
    ...r,
    filteredNoise: r.subagentSessions + r.systemSessions,
    lastSyncedAt: syncedMap.get(`${r.host}\0${r.agent}`) ?? null,
  }));

  const projects = all<{
    project: string;
    cwd: string | null;
    repoUrl: string | null;
    sessions: number;
    hasText: number;
  }>(
    db,
    `SELECT COALESCE(s.repo_url, s.cwd) AS project,
            MAX(s.cwd) AS cwd,
            MAX(s.repo_url) AS repoUrl,
            COUNT(DISTINCT s.id) AS sessions,
            MAX(CASE WHEN t.input_text IS NOT NULL OR t.conclusion_text IS NOT NULL THEN 1 ELSE 0 END) AS hasText
       FROM sessions s
       LEFT JOIN turns t ON t.session_id = s.id
      WHERE s.kind = 'main' AND s.ignored = 0 AND COALESCE(s.repo_url, s.cwd) IS NOT NULL
      GROUP BY COALESCE(s.repo_url, s.cwd)
      ORDER BY sessions DESC, project
      LIMIT 100`,
  ).map(({ hasText, ...rest }) => ({ ...rest, textStored: hasText === 1 }));

  const mcpEntry = isEphemeralNpxPath(opts.repoDir)
    ? { command: 'npx', args: ['-y', 'useidid', 'mcp', '--db', opts.dbPath] }
    : isNodeModulesPath(opts.repoDir)
      ? { command: 'idid', args: ['mcp', '--db', opts.dbPath] }
      : { command: 'node', args: [resolveCliEntry(opts.repoDir), 'mcp', '--db', opts.dbPath] };

  const defaultDbPath = resolve(join(homedir(), '.idid', 'idid.db'));
  const mcpBaseCmd = isEphemeralNpxPath(opts.repoDir) ? 'npx -y useidid mcp' : 'idid mcp';
  const mcpInstallCommand =
    resolve(opts.dbPath) === defaultDbPath
      ? `npx -y add-mcp "${mcpBaseCmd}" -n idid -g`
      : `npx -y add-mcp "${mcpBaseCmd}" --args --db --args ${JSON.stringify(opts.dbPath)} -n idid -g`;

  const scopeCfg = resolvedScopeConfig(opts.config);

  return {
    configPath: opts.configPath,
    config: opts.config,
    localAgents,
    dbSources,
    sshAliases: readSshAliases(opts.sshConfigPath),
    projects,
    scope: scopeCfg,
    hasScopeConfig: hasScopeConfigConfigured(db, scopeCfg),
    ignoredSessions: listIgnoredSessions(db),
    mcpInstallCommand,
    mcpConfigExample: {
      mcpServers: {
        idid: mcpEntry,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 7. Unclassified Sessions Inbox (GET /api/unclassified)
// ---------------------------------------------------------------------------

export interface UnclassifiedSessionItem {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  project: string | null;
  gitBranch: string | null;
  startedAt: Ms;
  lastActiveAt: Ms;
  ownTurns: number;
  humanTurns: number;
  agentTimeMs: number;
  firstInput: string | null;
  lastConclusion: string | null;
  lastStatus: TurnStatus;
}

export interface UnclassifiedRangeCounts {
  days7: number;
  days30: number;
  all: number;
}

const STALE_MAIN_POOL_CTE = `
  WITH bounds AS (
    SELECT session_id,
           MIN(started_at) AS started_at,
           MAX(COALESCE(ended_at, started_at)) AS last_active_at,
           COUNT(*) AS turn_count,
           MAX(idx) AS last_idx
      FROM turns
     GROUP BY session_id
  ),
  main_pool AS (
    SELECT s.id, s.agent, s.host, s.title,
           COALESCE(s.repo_url, s.cwd) AS project, s.git_branch AS gitBranch,
           b.started_at AS startedAt, b.last_active_at AS lastActiveAt,
           b.turn_count AS ownTurns,
           last_t.status AS lastStatus,
           SUBSTR(last_t.conclusion_text, 1, 220) AS lastConclusion,
           (last_t.id || '|' || COALESCE(last_t.ended_at, '') || '|' || last_t.status) AS fingerprint,
           CASE WHEN EXISTS (SELECT 1 FROM topic_links l WHERE l.session_id = s.id) THEN 1 ELSE 0 END AS isLinked,
           (SELECT MAX(l.created_at) FROM topic_links l WHERE l.session_id = s.id) AS lastLinkedAt,
           CASE WHEN EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics') THEN 1 ELSE 0 END AS hasTopicsRun
      FROM bounds b
      JOIN sessions s ON s.id = b.session_id
      JOIN turns last_t ON last_t.session_id = s.id AND last_t.idx = b.last_idx
     WHERE s.kind = 'main' AND s.ignored = 0
  ),
  stale_pool AS (
    SELECT * FROM main_pool WHERE isLinked = 0
  ),
  updated_pool AS (
    SELECT *
      FROM main_pool mp
     WHERE mp.isLinked = 1
       AND NOT EXISTS (
         SELECT 1 FROM runs r
          WHERE r.session_id = mp.id AND r.analyzer = 'topics'
            AND (
              (r.input_fingerprint IS NOT NULL AND r.input_fingerprint = mp.fingerprint)
              OR (mp.lastStatus = 'open' AND r.created_at >= mp.lastActiveAt)
            )
       )
       AND (
         mp.hasTopicsRun = 1
         OR mp.lastActiveAt > COALESCE(mp.lastLinkedAt, 0)
       )
  )
`;

export function updatedClassifiedRangeCounts(
  db: DatabaseSync,
  opts: { now?: Ms; agent?: string; host?: string } = {},
): UnclassifiedRangeCounts {
  const now = opts.now ?? Date.now();
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.agent !== undefined) {
    where.push('up.agent = ?');
    params.push(opts.agent);
  }
  if (opts.host !== undefined) {
    where.push('up.host = ?');
    params.push(opts.host);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const row = get<{ days7: number; days30: number; allCount: number }>(
    db,
    `${STALE_MAIN_POOL_CTE}
     SELECT COALESCE(SUM(up.lastActiveAt >= ?), 0) AS days7,
            COALESCE(SUM(up.lastActiveAt >= ?), 0) AS days30,
            COUNT(*) AS allCount
       FROM updated_pool up
      ${whereSql}`,
    now - 7 * 86_400_000,
    now - 30 * 86_400_000,
    ...params,
  );
  return {
    days7: Number(row?.days7 ?? 0),
    days30: Number(row?.days30 ?? 0),
    all: Number(row?.allCount ?? 0),
  };
}

export function updatedClassifiedCountInWindow(
  db: DatabaseSync,
  opts: { from?: Ms; to?: Ms; agent?: string; host?: string } = {},
): number {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.from !== undefined) {
    where.push('up.lastActiveAt >= ?');
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    where.push('up.startedAt < ?');
    params.push(opts.to);
  }
  if (opts.agent !== undefined) {
    where.push('up.agent = ?');
    params.push(opts.agent);
  }
  if (opts.host !== undefined) {
    where.push('up.host = ?');
    params.push(opts.host);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  return Number(
    get<{ n: number }>(
      db,
      `${STALE_MAIN_POOL_CTE}
       SELECT COUNT(*) AS n FROM updated_pool up ${whereSql}`,
      ...params,
    )?.n ?? 0,
  );
}

/**
 * Exact set of main session IDs currently pending auto-classify in [from, to):
 * unreviewed unlinked sessions + classified sessions with new activity since their last topics run.
 * Used to lock a target snapshot at the start of continuous batch classification so concurrent
 * background syncs never hijack or inflate remaining counts mid-run.
 */
export function pendingAutoClassifyIds(
  db: DatabaseSync,
  opts: { from?: Ms; to?: Ms; agent?: string; host?: string } = {},
): string[] {
  const spWhere: string[] = [
    `NOT EXISTS (
      SELECT 1 FROM runs r
       WHERE r.session_id = sp.id AND r.analyzer = 'topics'
         AND (
           (r.input_fingerprint IS NOT NULL AND r.input_fingerprint = sp.fingerprint)
           OR (sp.lastStatus = 'open' AND r.created_at >= sp.lastActiveAt)
         )
    )`,
  ];
  const upWhere: string[] = [];
  const spParams: (string | number)[] = [];
  const upParams: (string | number)[] = [];
  if (opts.from !== undefined) {
    spWhere.push('sp.lastActiveAt >= ?');
    spParams.push(opts.from);
    upWhere.push('up.lastActiveAt >= ?');
    upParams.push(opts.from);
  }
  if (opts.to !== undefined) {
    spWhere.push('sp.startedAt < ?');
    spParams.push(opts.to);
    upWhere.push('up.startedAt < ?');
    upParams.push(opts.to);
  }
  if (opts.agent !== undefined) {
    spWhere.push('sp.agent = ?');
    spParams.push(opts.agent);
    upWhere.push('up.agent = ?');
    upParams.push(opts.agent);
  }
  if (opts.host !== undefined) {
    spWhere.push('sp.host = ?');
    spParams.push(opts.host);
    upWhere.push('up.host = ?');
    upParams.push(opts.host);
  }
  const spWhereSql = `WHERE ${spWhere.join(' AND ')}`;
  const upWhereSql = upWhere.length > 0 ? `WHERE ${upWhere.join(' AND ')}` : '';
  const rows = all<{ id: string }>(
    db,
    `${STALE_MAIN_POOL_CTE}
     SELECT id FROM (
       SELECT sp.id, sp.lastActiveAt FROM stale_pool sp ${spWhereSql}
       UNION ALL
       SELECT up.id, up.lastActiveAt FROM updated_pool up ${upWhereSql}
     )
     GROUP BY id
     ORDER BY MAX(lastActiveAt) DESC, id DESC`,
    ...spParams,
    ...upParams,
  );
  return rows.map((r) => r.id);
}

export function unclassifiedRangeCounts(
  db: DatabaseSync,
  opts: { now?: Ms; agent?: string; host?: string; staleOnly?: boolean } = {},
): UnclassifiedRangeCounts {
  const now = opts.now ?? Date.now();
  const staleOnly = opts.staleOnly ?? true;
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (staleOnly) {
    where.push(
      `NOT EXISTS (
        SELECT 1 FROM runs r
         WHERE r.session_id = sp.id AND r.analyzer = 'topics'
           AND (
             (r.input_fingerprint IS NOT NULL AND r.input_fingerprint = sp.fingerprint)
             OR (sp.lastStatus = 'open' AND r.created_at >= sp.lastActiveAt)
           )
      )`,
    );
  }
  if (opts.agent !== undefined) {
    where.push('sp.agent = ?');
    params.push(opts.agent);
  }
  if (opts.host !== undefined) {
    where.push('sp.host = ?');
    params.push(opts.host);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const row = get<{ days7: number; days30: number; allCount: number }>(
    db,
    `${STALE_MAIN_POOL_CTE}
     SELECT COALESCE(SUM(sp.lastActiveAt >= ?), 0) AS days7,
            COALESCE(SUM(sp.lastActiveAt >= ?), 0) AS days30,
            COUNT(*) AS allCount
       FROM stale_pool sp
      ${whereSql}`,
    now - 7 * 86_400_000,
    now - 30 * 86_400_000,
    ...params,
  );
  return {
    days7: row?.days7 ?? 0,
    days30: row?.days30 ?? 0,
    all: row?.allCount ?? 0,
  };
}

export function unclassifiedSessions(
  db: DatabaseSync,
  opts: { from?: Ms; to?: Ms; agent?: string; host?: string; limit?: number; staleOnly?: boolean } = {},
): {
  total: number;
  counts: UnclassifiedRangeCounts;
  updatedCounts: UnclassifiedRangeCounts;
  pendingCounts: UnclassifiedRangeCounts;
  sessions: UnclassifiedSessionItem[];
} {
  const staleOnly = opts.staleOnly ?? true;
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (staleOnly) {
    where.push(
      `NOT EXISTS (
        SELECT 1 FROM runs r
         WHERE r.session_id = sp.id AND r.analyzer = 'topics'
           AND (
             (r.input_fingerprint IS NOT NULL AND r.input_fingerprint = sp.fingerprint)
             OR (sp.lastStatus = 'open' AND r.created_at >= sp.lastActiveAt)
           )
      )`,
    );
  }
  if (opts.from !== undefined) {
    where.push('sp.lastActiveAt >= ?');
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    where.push('sp.startedAt < ?');
    params.push(opts.to);
  }
  if (opts.agent !== undefined) {
    where.push('sp.agent = ?');
    params.push(opts.agent);
  }
  if (opts.host !== undefined) {
    where.push('sp.host = ?');
    params.push(opts.host);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const total =
    get<{ n: number }>(
      db,
      `${STALE_MAIN_POOL_CTE}
       SELECT COUNT(*) AS n FROM stale_pool sp ${whereSql}`,
      ...params,
    )?.n ?? 0;

  const limit = opts.limit ?? 80;
  const rows = all<{
    id: string;
    title: string | null;
    agent: Agent;
    host: string;
    project: string | null;
    gitBranch: string | null;
    startedAt: Ms;
    lastActiveAt: Ms;
    ownTurns: number;
    humanTurns: number;
    firstInput: string | null;
    lastConclusion: string | null;
    lastStatus: TurnStatus;
  }>(
    db,
    `${STALE_MAIN_POOL_CTE}
     SELECT sp.id, sp.title, sp.agent, sp.host, sp.project, sp.gitBranch,
            sp.startedAt, sp.lastActiveAt, sp.ownTurns,
            (SELECT COUNT(*) FROM turns WHERE session_id = sp.id AND initiator = 'human') AS humanTurns,
            (SELECT SUBSTR(input_text, 1, 180) FROM turns
              WHERE session_id = sp.id AND initiator = 'human' ORDER BY idx ASC LIMIT 1) AS firstInput,
            sp.lastConclusion, sp.lastStatus
       FROM stale_pool sp
      ${whereSql}
      ORDER BY sp.lastActiveAt DESC, sp.id
      LIMIT ?`,
    ...params,
    limit,
  );

  const agentTimes =
    rows.length === 0
      ? new Map<string, number>()
      : agentTimeBySession(
          db,
          rows.map((r) => r.id),
          DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000,
        );

  const nowAnchor = opts.to ?? Date.now();
  const counts = unclassifiedRangeCounts(db, {
    now: nowAnchor,
    agent: opts.agent,
    host: opts.host,
    staleOnly,
  });
  const updatedCounts = updatedClassifiedRangeCounts(db, {
    now: nowAnchor,
    agent: opts.agent,
    host: opts.host,
  });
  const pendingCounts: UnclassifiedRangeCounts = {
    days7: counts.days7 + updatedCounts.days7,
    days30: counts.days30 + updatedCounts.days30,
    all: counts.all + updatedCounts.all,
  };

  return {
    total,
    counts,
    updatedCounts,
    pendingCounts,
    sessions: rows.map((r) => ({
      ...r,
      agentTimeMs: agentTimes.get(r.id) ?? 0,
      firstInput: r.firstInput ? clipAtBoundary(r.firstInput, 600) : null,
      lastConclusion: r.lastConclusion ? clipAtBoundary(r.lastConclusion, 1200) : null,
    })),
  };
}

// ---------------------------------------------------------------------------
// 8. 12-Week Collaboration Heatmap (GET /api/stats/heatmap)
// ---------------------------------------------------------------------------

export interface HeatmapDay {
  date: string;
  focusTimeMs: number;
  sessions: number;
  turns: number;
  humanInputs: number;
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

export interface HeatmapResponse {
  weeks: number;
  timezone: string;
  fromDate: string;
  toDate: string;
  activeDays: number;
  days: HeatmapDay[];
}

function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + delta));
  return dt.toISOString().slice(0, 10);
}

function mondayOffsetForYmd(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return (dow + 6) % 7;
}

export function heatmapStats(
  db: DatabaseSync,
  opts: {
    weeks?: number;
    timezone: string;
    presenceGapMinutes?: number;
    agent?: string;
    host?: string;
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    includeOverview?: boolean;
    now?: Ms;
  },
): HeatmapResponse {
  const weeks = Math.max(1, Math.min(52, Math.round(opts.weeks ?? 12)));
  const gapMinutes = opts.presenceGapMinutes ?? 10;
  const now = opts.now ?? Date.now();
  const scopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const allowedSet = resolver ? resolver.matchingSessionIdSet(scopeFilter) : null;
  const todayYmd = formatLocal(now, opts.timezone).slice(0, 10);
  const monOfThisWeek = addDaysYmd(todayYmd, -mondayOffsetForYmd(todayYmd));
  const startYmd = addDaysYmd(monOfThisWeek, -(weeks - 1) * 7);
  const endInclusiveYmd = addDaysYmd(monOfThisWeek, 6);
  const endExclusiveYmd = addDaysYmd(endInclusiveYmd, 1);

  const fromMs = parseTime(startYmd, opts.timezone);
  const toMs = parseTime(endExclusiveYmd, opts.timezone);

  const dayMap = new Map<string, { focusTimeMs: number; sessionIds: Set<string>; turns: number; humanInputs: number }>();
  const ensureDay = (date: string) => {
    let entry = dayMap.get(date);
    if (!entry) {
      entry = { focusTimeMs: 0, sessionIds: new Set(), turns: 0, humanInputs: 0 };
      dayMap.set(date, entry);
    }
    return entry;
  };

  const turnConds = [`s.kind = 'main'`, 's.ignored = 0', 't.started_at >= ?', 't.started_at < ?'];
  const turnParams: (string | number)[] = [fromMs, toMs];
  if (opts.agent !== undefined) {
    turnConds.push('s.agent = ?');
    turnParams.push(opts.agent);
  }
  if (opts.host !== undefined) {
    turnConds.push('s.host = ?');
    turnParams.push(opts.host);
  }
  pushSessionIdFilter(turnConds, turnParams, 's.id', allowedIds);
  for (const row of all<{ sessionId: string; startedAt: Ms; initiator: string }>(
    db,
    `SELECT t.session_id AS sessionId, t.started_at AS startedAt, t.initiator
       FROM turns t JOIN sessions s ON s.id = t.session_id
      WHERE ${turnConds.join(' AND ')}`,
    ...turnParams,
  )) {
    const d = formatLocal(row.startedAt, opts.timezone).slice(0, 10);
    const cell = ensureDay(d);
    cell.sessionIds.add(row.sessionId);
    cell.turns += 1;
    if (row.initiator === 'human') cell.humanInputs += 1;
  }

  // CROSS JOIN forces SQLite to drive from human_actions' partial time indexes
  // (turns_human_started / turns_interrupted_ended) instead of scanning sessions_ignored.
  const actions = all<{ ts: Ms; sessionId: string; agent: string; host: string }>(
    db,
    `SELECT h.ts, h.session_id AS sessionId, s.agent, s.host
       FROM human_actions h
      CROSS JOIN sessions s ON s.id = h.session_id
      WHERE h.ts >= ? AND h.ts < ? AND s.ignored = 0
      ORDER BY h.ts`,
    fromMs,
    toMs,
  );
  const maxGap = gapMinutes * 60_000;
  for (let i = 1; i < actions.length; i += 1) {
    const prev = actions[i - 1]!;
    const curr = actions[i]!;
    if (opts.agent !== undefined && curr.agent !== opts.agent) continue;
    if (opts.host !== undefined && curr.host !== opts.host) continue;
    if (allowedSet && !allowedSet.has(curr.sessionId)) continue;
    const delta = curr.ts - prev.ts;
    if (delta <= 0 || delta > maxGap) continue;
    eachLocalHour(prev.ts, curr.ts, opts.timezone, (date, _hr, ms) => {
      ensureDay(date).focusTimeMs += ms;
    });
  }

  const totalDays = weeks * 7;
  const rawDays: Omit<HeatmapDay, 'level'>[] = [];
  for (let i = 0; i < totalDays; i += 1) {
    const date = addDaysYmd(startYmd, i);
    const future = date > todayYmd;
    const cell = dayMap.get(date);
    rawDays.push({
      date,
      focusTimeMs: future ? 0 : (cell?.focusTimeMs ?? 0),
      sessions: future ? 0 : (cell?.sessionIds.size ?? 0),
      turns: future ? 0 : (cell?.turns ?? 0),
      humanInputs: future ? 0 : (cell?.humanInputs ?? 0),
      future,
    });
  }

  const scores = rawDays
    .filter((d) => !d.future && (d.focusTimeMs > 0 || d.sessions > 0))
    .map((d) => (d.focusTimeMs > 0 ? d.focusTimeMs : d.sessions * 180_000))
    .sort((a, b) => a - b);

  const q = (p: number) => (scores.length === 0 ? 0 : scores[Math.min(scores.length - 1, Math.floor(scores.length * p))]!);
  const q1 = q(0.25);
  const q2 = q(0.5);
  const q3 = q(0.75);

  const days: HeatmapDay[] = rawDays.map((d) => {
    if (d.future || (d.focusTimeMs === 0 && d.sessions === 0)) {
      return { ...d, level: 0 };
    }
    const score = d.focusTimeMs > 0 ? d.focusTimeMs : d.sessions * 180_000;
    const level: 1 | 2 | 3 | 4 = score <= q1 ? 1 : score <= q2 ? 2 : score <= q3 ? 3 : 4;
    return { ...d, level };
  });

  return {
    weeks,
    timezone: opts.timezone,
    fromDate: startYmd,
    toDate: endInclusiveYmd,
    activeDays: days.filter((d) => d.level > 0).length,
    days,
  };
}

// ---------------------------------------------------------------------------
// 9. Recent Runs History (GET /api/runs)
// ---------------------------------------------------------------------------

export interface RecentRunItem {
  id: string;
  analyzer: string;
  engine: string;
  sessionId: string | null;
  createdAt: Ms;
  topicLinks: number;
  annotations: number;
  insights: number;
}

export function recentRuns(db: DatabaseSync, limit = 20): RecentRunItem[] {
  return all<RecentRunItem>(
    db,
    `SELECT r.id, r.analyzer, r.engine, r.session_id AS sessionId, r.created_at AS createdAt,
            (SELECT COUNT(*) FROM topic_links WHERE run_id = r.id) AS topicLinks,
            (SELECT COUNT(*) FROM annotations WHERE run_id = r.id) AS annotations,
            (SELECT COUNT(*) FROM insights WHERE run_id = r.id) AS insights
       FROM runs r
      ORDER BY r.created_at DESC
      LIMIT ?`,
    Math.max(1, Math.min(100, limit)),
  );
}

// ---------------------------------------------------------------------------
// 10. Annual Highlights & Collaboration Portrait (GET /api/annual-summary)
// ---------------------------------------------------------------------------

export interface AnnualMonthBucket {
  month: number; // 1..12
  focusTimeMs: number;
  sessions: number;
  topName: string | null;
}

export type AnnualPersonaId =
  | 'midnight_architect'
  | 'early_bird_builder'
  | 'deep_thinker'
  | 'multi_agent_conductor'
  | 'parallel_multiplier'
  | 'steady_shipper';

export interface AnnualPersona {
  id: AnnualPersonaId;
  zhTitle: string;
  enTitle: string;
  zhReason: string;
  enReason: string;
}

export interface AnnualSummaryResponse {
  year: number;
  from: Ms;
  to: Ms;
  timezone: string;
  groupBy: 'topic' | 'repo';
  availableYears: number[];
  focusTimeMs: number;
  agentTimeMs: number;
  agentWorkdays: number;
  sessions: number;
  activeDays: number;
  activeHosts: number;
  totalTokens: number;
  pureThinkingRatio: number;
  byMonth: AnnualMonthBucket[];
  peakMonth: { month: number; focusTimeMs: number } | null;
  peakDay: { date: string; focusTimeMs: number; sessions: number } | null;
  longestStreakDays: number;
  latestNight: { date: string; time: string; minutesAfterMidnight: number } | null;
  persona: AnnualPersona;
  topGroups: DashboardGroup[];
  agentBreakdown: AgentBreakdownItem[];
  overview?: DashboardOverview;
}

function ymdToDayIndex(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  return Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000);
}

function computeLongestStreakDays(dates: Iterable<string>): number {
  const indices = [...new Set(dates)]
    .map(ymdToDayIndex)
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
  if (indices.length === 0) return 0;
  let longest = 1;
  let current = 1;
  for (let i = 1; i < indices.length; i += 1) {
    if (indices[i]! === indices[i - 1]! + 1) {
      current += 1;
      if (current > longest) longest = current;
    } else if (indices[i]! !== indices[i - 1]!) {
      current = 1;
    }
  }
  return longest;
}

function classifyAnnualPersona(input: {
  byHour: { hour: number; humanInputs: number }[];
  pureThinkingRatio: number;
  totalMainSessions: number;
  agentBreakdown: AgentBreakdownItem[];
  focusTimeMs: number;
  agentTimeMs: number;
}): AnnualPersona {
  const totalInputs = input.byHour.reduce((acc, h) => acc + h.humanInputs, 0);
  const lateInputs = input.byHour.filter((h) => h.hour >= 0 && h.hour < 5).reduce((acc, h) => acc + h.humanInputs, 0);
  const lateShare = totalInputs > 0 ? lateInputs / totalInputs : 0;
  if (lateShare >= 0.2) {
    const pct = Math.round(lateShare * 100);
    return {
      id: 'midnight_architect',
      zhTitle: '深夜架构师',
      enTitle: 'Midnight Architect',
      zhReason: `深夜 00:00–05:00 提问占比达 ${pct}%`,
      enReason: `${pct}% of prompts happened between midnight and 5 AM`,
    };
  }

  const morningInputs = input.byHour
    .filter((h) => h.hour >= 6 && h.hour < 10)
    .reduce((acc, h) => acc + h.humanInputs, 0);
  const morningShare = totalInputs > 0 ? morningInputs / totalInputs : 0;
  if (morningShare >= 0.28) {
    const pct = Math.round(morningShare * 100);
    return {
      id: 'early_bird_builder',
      zhTitle: '早鸟攻坚派',
      enTitle: 'Early-Bird Builder',
      zhReason: `早间 06:00–10:00 提问占比达 ${pct}%`,
      enReason: `${pct}% of prompts happened between 6 and 10 AM`,
    };
  }

  if (input.totalMainSessions > 0 && input.pureThinkingRatio >= 55) {
    const pct = Math.round(input.pureThinkingRatio);
    return {
      id: 'deep_thinker',
      zhTitle: '深度思考者',
      enTitle: 'Deep Thinker',
      zhReason: `纯问答与方案推演占 ${pct}%`,
      enReason: `${pct}% of sessions focused on Q&A and design thinking`,
    };
  }

  const activeAgents = input.agentBreakdown.filter((a) => a.sessions > 0);
  if (activeAgents.length >= 3 && (activeAgents[0]?.share ?? 100) < 70) {
    return {
      id: 'multi_agent_conductor',
      zhTitle: '多 Agent 指挥官',
      enTitle: 'Multi-Agent Conductor',
      zhReason: `协同驾驭 ${activeAgents.length} 个 AI 搭档`,
      enReason: `Orchestrated ${activeAgents.length} AI coding partners`,
    };
  }

  if (input.focusTimeMs > 0 && input.agentTimeMs / input.focusTimeMs >= 2.2) {
    const ratio = (input.agentTimeMs / input.focusTimeMs).toFixed(1);
    return {
      id: 'parallel_multiplier',
      zhTitle: '高杠杆推进器',
      enTitle: 'Parallel Multiplier',
      zhReason: `AI 并行执行达个人专注的 ${ratio} 倍`,
      enReason: `${ratio}x AI execution leverage over human focus time`,
    };
  }

  return {
    id: 'steady_shipper',
    zhTitle: '稳健交付者',
    enTitle: 'Steady Shipper',
    zhReason: '节奏稳健，持续推进每条主线',
    enReason: 'Steady cadence across core workstreams',
  };
}

export function annualHighlights(
  db: DatabaseSync,
  opts: {
    year?: number;
    from?: Ms;
    to?: Ms;
    timezone: string;
    presenceGapMinutes?: number;
    groupBy?: 'topic' | 'repo';
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    includeOverview?: boolean;
    now?: Ms;
  },
): AnnualSummaryResponse {
  const nowMs = opts.now ?? Date.now();
  const tz = opts.timezone;
  const currentYear = Number(formatLocal(nowMs, tz).slice(0, 4));
  const year =
    opts.year !== undefined
      ? opts.year
      : opts.from !== undefined
        ? Number(formatLocal(opts.from, tz).slice(0, 4))
        : currentYear;
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new InputError(`year must be an integer between 2000 and 2100, got "${String(opts.year)}"`);
  }

  const from = opts.from ?? parseTime(`${year}-01-01`, tz);
  const to = opts.to ?? parseTime(`${year + 1}-01-01`, tz);
  const groupBy = opts.groupBy ?? 'topic';
  const scopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;

  // Discover all local years with at least one main session (respecting scope filter)
  const yearConds = [`s.kind = 'main'`, 's.ignored = 0'];
  const yearParams: (string | number)[] = [];
  pushSessionIdFilter(yearConds, yearParams, 's.id', allowedIds);
  const sessionYearSpans = all<{ minTs: Ms; maxTs: Ms }>(
    db,
    `SELECT MIN(t.started_at) AS minTs, MAX(COALESCE(t.ended_at, t.started_at)) AS maxTs
       FROM turns t JOIN sessions s ON s.id = t.session_id
      WHERE ${yearConds.join(' AND ')}
      GROUP BY s.id`,
    ...yearParams,
  );
  const yearSet = new Set<number>();
  for (const row of sessionYearSpans) {
    const sy = Number(formatLocal(row.minTs, tz).slice(0, 4));
    const ey = Number(formatLocal(row.maxTs, tz).slice(0, 4));
    if (sy >= 2000 && sy <= 2100) yearSet.add(sy);
    if (ey >= 2000 && ey <= 2100) yearSet.add(ey);
  }
  if (yearSet.size === 0) yearSet.add(currentYear);
  const availableYears = [...yearSet].sort((a, b) => b - a);

  const ov = dashboardOverview(db, {
    from,
    to,
    timezone: tz,
    presenceGapMinutes: opts.presenceGapMinutes,
    groupBy,
    scope: scopeFilter,
    scopeConfig: opts.scopeConfig,
    compact: true,
    now: nowMs,
  });

  const focusTimeMs = ov.stats.focus.timeMs;
  const agentTimeMs = ov.stats.agent.timeMs;
  const agentWorkdays = Math.round((agentTimeMs / 3_600_000 / 8) * 10) / 10;
  const totalTokens =
    (ov.stats.tokens.input ?? 0) +
    (ov.stats.tokens.output ?? 0) +
    (ov.stats.tokens.cacheRead ?? 0) +
    (ov.stats.tokens.cacheWrite ?? 0);
  const activeHosts = ov.validSessions === 0 ? 0 : ov.activeHosts;

  // Per-turn pass for exact per-day sessions, per-month sessions & topName, and latestNight (00:00–04:59)
  const turnConds = [`s.kind = 'main'`, 's.ignored = 0', 't.started_at >= ?', 't.started_at < ?'];
  const turnParams: (string | number)[] = [from, to];
  pushSessionIdFilter(turnConds, turnParams, 's.id', allowedIds);
  const turnRows = all<{
    sessionId: string;
    startedAt: Ms;
    endedAt: Ms | null;
    repoUrl: string | null;
    cwd: string | null;
  }>(
    db,
    `SELECT t.session_id AS sessionId, t.started_at AS startedAt, t.ended_at AS endedAt,
            s.repo_url AS repoUrl, s.cwd
       FROM turns t JOIN sessions s ON s.id = t.session_id
      WHERE ${turnConds.join(' AND ')}`,
    ...turnParams,
  );

  // Primary topic name per session (prefers user links, newest)
  const primaryTopicBySession = new Map<string, string>();
  if (turnRows.length > 0 && groupBy === 'topic') {
    const activeSessionIds = [...new Set(turnRows.map((r) => r.sessionId))];
    for (const row of all<{ sessionId: string; topicName: string }>(
      db,
      `SELECT l.session_id AS sessionId, tp.name AS topicName
         FROM topic_links l JOIN topics tp ON tp.id = l.topic_id
        WHERE l.session_id IN (SELECT value FROM json_each(?))
        ORDER BY l.source = 'user' DESC, l.created_at DESC, l.rowid DESC`,
      JSON.stringify(activeSessionIds),
    )) {
      if (!primaryTopicBySession.has(row.sessionId)) {
        primaryTopicBySession.set(row.sessionId, row.topicName);
      }
    }
  }

  const daySessions = new Map<string, Set<string>>();
  const monthSessions: Set<string>[] = Array.from({ length: 12 }, () => new Set<string>());
  const monthLabelTurns: Map<string, number>[] = Array.from({ length: 12 }, () => new Map<string, number>());

  const nightState: {
    best: { date: string; time: string; minutesAfterMidnight: number; ts: Ms } | null;
  } = { best: null };
  const checkNight = (ts: Ms) => {
    if (ts < from || ts >= to) return;
    const iso = formatLocal(ts, tz);
    const hour = Number(iso.slice(11, 13));
    if (hour >= 0 && hour < 5) {
      const minute = Number(iso.slice(14, 16));
      const minutesAfterMidnight = hour * 60 + minute;
      const prev = nightState.best;
      if (
        !prev ||
        minutesAfterMidnight > prev.minutesAfterMidnight ||
        (minutesAfterMidnight === prev.minutesAfterMidnight && ts > prev.ts)
      ) {
        nightState.best = {
          date: iso.slice(0, 10),
          time: iso.slice(11, 16),
          minutesAfterMidnight,
          ts,
        };
      }
    }
  };

  for (const row of turnRows) {
    const startIso = formatLocal(row.startedAt, tz);
    const dayStr = startIso.slice(0, 10);
    const monthNum = Number(startIso.slice(5, 7));
    if (monthNum >= 1 && monthNum <= 12) {
      monthSessions[monthNum - 1]!.add(row.sessionId);
      let ds = daySessions.get(dayStr);
      if (!ds) {
        ds = new Set<string>();
        daySessions.set(dayStr, ds);
      }
      ds.add(row.sessionId);

      const canon = canonicalRepo(row.repoUrl, row.cwd);
      const label =
        groupBy === 'topic'
          ? (primaryTopicBySession.get(row.sessionId) ?? canon?.name ?? null)
          : (canon?.name ?? null);
      if (label) {
        const mMap = monthLabelTurns[monthNum - 1]!;
        mMap.set(label, (mMap.get(label) ?? 0) + 1);
      }
    }

    checkNight(row.startedAt);
    if (row.endedAt !== null && row.endedAt !== row.startedAt) {
      checkNight(row.endedAt);
    }
  }

  // Monthly focus & active days / peakDay / longestStreakDays
  const monthFocusMs = Array.from({ length: 12 }, () => 0);
  const dayStatsMap = new Map<string, { focusTimeMs: number; turns: number; humanInputs: number }>();
  for (const d of ov.stats.byDay) {
    if (d.focusTimeMs <= 0 && d.turns <= 0 && d.humanInputs <= 0) continue;
    dayStatsMap.set(d.date, { focusTimeMs: d.focusTimeMs, turns: d.turns, humanInputs: d.humanInputs });
    const mNum = Number(d.date.slice(5, 7));
    if (mNum >= 1 && mNum <= 12) {
      monthFocusMs[mNum - 1]! += d.focusTimeMs;
    }
  }

  const allActiveDates = new Set<string>([...daySessions.keys(), ...dayStatsMap.keys()]);
  const activeDays = allActiveDates.size;
  const longestStreakDays = computeLongestStreakDays(allActiveDates);

  let peakDay: { date: string; focusTimeMs: number; sessions: number } | null = null;
  let peakDayTurns = -1;
  for (const date of allActiveDates) {
    const ds = dayStatsMap.get(date);
    const focus = ds?.focusTimeMs ?? 0;
    const sessionsCount = daySessions.get(date)?.size ?? 0;
    const turns = ds?.turns ?? 0;
    if (
      !peakDay ||
      focus > peakDay.focusTimeMs ||
      (focus === peakDay.focusTimeMs && sessionsCount > peakDay.sessions) ||
      (focus === peakDay.focusTimeMs && sessionsCount === peakDay.sessions && turns > peakDayTurns) ||
      (focus === peakDay.focusTimeMs && sessionsCount === peakDay.sessions && turns === peakDayTurns && date > peakDay.date)
    ) {
      peakDay = { date, focusTimeMs: focus, sessions: sessionsCount };
      peakDayTurns = turns;
    }
  }

  const byMonth: AnnualMonthBucket[] = Array.from({ length: 12 }, (_, idx) => {
    const labelMap = monthLabelTurns[idx]!;
    let topName: string | null = null;
    let bestScore = -1;
    for (const [name, score] of labelMap.entries()) {
      if (score > bestScore) {
        bestScore = score;
        topName = name;
      }
    }
    return {
      month: idx + 1,
      focusTimeMs: monthFocusMs[idx]!,
      sessions: monthSessions[idx]!.size,
      topName,
    };
  });

  let peakMonth: { month: number; focusTimeMs: number } | null = null;
  let peakMonthSessions = -1;
  for (const m of byMonth) {
    if (m.focusTimeMs <= 0 && m.sessions <= 0) continue;
    if (
      !peakMonth ||
      m.focusTimeMs > peakMonth.focusTimeMs ||
      (m.focusTimeMs === peakMonth.focusTimeMs && m.sessions > peakMonthSessions)
    ) {
      peakMonth = { month: m.month, focusTimeMs: m.focusTimeMs };
      peakMonthSessions = m.sessions;
    }
  }

  // Top 3 groups + Other remainder (reusing dashboardOverview's ranking & unlinked split)
  const rankedGroups = [...ov.groups]
    .filter((g) => g.focusShare > 0 || g.sessions > 0)
    .sort((a, b) => b.focusShare - a.focusShare || b.focusTimeMs - a.focusTimeMs || b.sessions - a.sessions);
  const top3 = rankedGroups.slice(0, 3);
  const rest = rankedGroups.slice(3);
  const topGroups: DashboardGroup[] = [...top3];
  if (rest.length > 0) {
    const top3ShareSum = top3.reduce((acc, g) => acc + g.focusShare, 0);
    const otherShare =
      focusTimeMs > 0 ? Math.max(0, Math.round((100 - top3ShareSum) * 10) / 10) : 0;
    const otherFocusMs = rest.reduce((acc, g) => acc + g.focusTimeMs, 0);
    const otherAgentMs = rest.reduce((acc, g) => acc + g.agentTimeMs, 0);
    const otherSessions = rest.reduce((acc, g) => acc + g.sessions, 0);
    const otherTurns = rest.reduce((acc, g) => acc + g.turns, 0);
    const otherInputs = rest.reduce((acc, g) => acc + g.humanInputs, 0);
    if (otherShare > 0 || (focusTimeMs === 0 && otherSessions > 0)) {
      topGroups.push({
        id: '__other__',
        name: '其他',
        focusTimeMs: otherFocusMs,
        focusShare: otherShare,
        agentTimeMs: otherAgentMs,
        sessions: otherSessions,
        turns: otherTurns,
        humanInputs: otherInputs,
      });
    }
  }

  const persona = classifyAnnualPersona({
    byHour: ov.stats.byHour,
    pureThinkingRatio: ov.pureThinking.ratio,
    totalMainSessions: ov.pureThinking.totalMainSessions,
    agentBreakdown: ov.agentBreakdown,
    focusTimeMs,
    agentTimeMs,
  });

  return {
    year,
    from,
    to,
    timezone: tz,
    groupBy,
    availableYears,
    focusTimeMs,
    agentTimeMs,
    agentWorkdays,
    sessions: ov.validSessions,
    activeDays,
    activeHosts,
    totalTokens,
    pureThinkingRatio: ov.pureThinking.ratio,
    byMonth,
    peakMonth,
    peakDay,
    longestStreakDays,
    latestNight: nightState.best
      ? {
          date: nightState.best.date,
          time: nightState.best.time,
          minutesAfterMidnight: nightState.best.minutesAfterMidnight,
        }
      : null,
    persona,
    topGroups,
    agentBreakdown: ov.agentBreakdown,
    ...(opts.includeOverview ? { overview: ov } : {}),
  };
}
