import type { DatabaseSync } from 'node:sqlite';
import type { ScopeConfig } from '../config.ts';
import { canonicalRepo } from '../repo.ts';
import { all, get } from '../schema.ts';
import { createScopeResolver } from '../scope.ts';
import { formatLocal, parseTime } from '../time.ts';
import type { Ms, OutcomeState, ScopeFilter, TurnStatus } from '../types.ts';
import { DEFAULT_MAX_IDLE_GAP_MINUTES, agentTimeBySession } from './agent-time.ts';
import { stats } from './stats.ts';
import { annualHighlights, dashboardOverview } from './web.ts';
import { listLatestTopicProgress, listTopicsCatalog } from './write.ts';

const INSIGHT_BRIEFING_PLUGINS = new Set([
  'insight-double-loop',
  'insight-drucker',
  'insight-munger',
  'insight-aar',
  'self-mirror',
]);

const MAX_BRIEFING_CHARS = 7800;
const DAY_MS = 86_400_000;

export function isInsightBriefingPlugin(pluginId: string): boolean {
  return INSIGHT_BRIEFING_PLUGINS.has(pluginId);
}

function fmtDur(ms: number): string {
  if (!ms || ms < 30_000) return ms >= 1000 ? `${Math.round(ms / 1000)}s` : '0m';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h${m}m`;
}

function cleanSnippet(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return '';
  const flat = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

function focusBySessionInWindow(db: DatabaseSync, from: Ms, to: Ms, gapMinutes = 10): Map<string, number> {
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
  const out = new Map<string, number>();
  const maxGap = gapMinutes * 60_000;
  for (let i = 1; i < actions.length; i += 1) {
    const delta = actions[i]!.ts - actions[i - 1]!.ts;
    if (delta > 0 && delta <= maxGap) {
      const sid = actions[i]!.sessionId;
      out.set(sid, (out.get(sid) ?? 0) + delta);
    }
  }
  return out;
}

interface CandidateSession {
  id: string;
  title: string;
  agent: string;
  host: string;
  repo: string;
  topic: string;
  startedAt: Ms;
  lastActiveAt: Ms;
  isMultiDay: boolean;
  ownTurns: number;
  humanTurns: number;
  interruptedTurns: number;
  failedTurns: number;
  failedTools: number;
  lateNightInputs: number;
  lastStatus: TurnStatus;
  outcomeState: OutcomeState | null;
  focusTimeMs: number;
  agentTimeMs: number;
  summary: string;
}

function pickCandidatesForLens(pluginId: string, allSessions: CandidateSession[], targetCount = 14): CandidateSession[] {
  const picked: CandidateSession[] = [];
  const seen = new Set<string>();
  const topicCounts = new Map<string, number>();

  const tryAdd = (s: CandidateSession, maxPerTopic = 4): boolean => {
    if (seen.has(s.id) || picked.length >= targetCount) return false;
    const tKey = s.topic || '__unclassified__';
    const cur = topicCounts.get(tKey) ?? 0;
    if (cur >= maxPerTopic && allSessions.length > targetCount) return false;
    seen.add(s.id);
    topicCounts.set(tKey, cur + 1);
    picked.push(s);
    return true;
  };

  const addTop = (list: CandidateSession[], scoreFn: (s: CandidateSession) => number, limit: number, maxPerTopic = 4) => {
    const ranked = [...list].sort((a, b) => scoreFn(b) - scoreFn(a) || b.lastActiveAt - a.lastActiveAt);
    let added = 0;
    for (const s of ranked) {
      if (added >= limit || picked.length >= targetCount) break;
      if (tryAdd(s, maxPerTopic)) added += 1;
    }
  };

  if (pluginId === 'insight-aar') {
    // 1) Late-night 00:00–05:00 sessions
    addTop(
      allSessions.filter((s) => s.lateNightInputs > 0),
      (s) => s.lateNightInputs * 10 + s.focusTimeMs / 60_000,
      5,
      4,
    );
    // 2) Stalled / interrupted / failed / high tool-error sessions
    addTop(
      allSessions.filter(
        (s) =>
          s.outcomeState === 'stalled' ||
          s.lastStatus === 'interrupted' ||
          s.lastStatus === 'failed' ||
          s.interruptedTurns > 0 ||
          s.failedTurns > 0 ||
          s.failedTools > 0,
      ),
      (s) =>
        (s.outcomeState === 'stalled' ? 30 : 0) +
        (s.lastStatus === 'failed' ? 25 : s.lastStatus === 'interrupted' ? 20 : 0) +
        s.interruptedTurns * 10 +
        s.failedTurns * 12 +
        s.failedTools * 4 +
        s.focusTimeMs / 60_000,
      6,
      4,
    );
    // 3) Fill with heaviest sessions for rhythm contrast
    addTop(allSessions, (s) => s.focusTimeMs + s.agentTimeMs * 0.2, targetCount, 4);
  } else if (pluginId === 'insight-drucker') {
    // 1) Top mainline focus & compute heavyweights
    addTop(allSessions, (s) => s.focusTimeMs + s.agentTimeMs * 0.3, 6, 3);
    // 2) High AI leverage (delegated compute >> human time)
    addTop(
      allSessions.filter((s) => s.agentTimeMs >= 5 * 60_000),
      (s) => s.agentTimeMs / Math.max(60_000, s.focusTimeMs),
      4,
      3,
    );
    // 3) High-fragmentation / low-leverage candidates (many inputs or low compute per focus)
    addTop(
      allSessions,
      (s) => s.humanTurns * 2 + (s.focusTimeMs > 0 ? s.focusTimeMs / Math.max(60_000, s.agentTimeMs) : 0),
      targetCount,
      3,
    );
  } else if (pluginId === 'insight-munger') {
    // Rich decision/design sessions with breadth across topics
    addTop(
      allSessions.filter((s) => s.humanTurns >= 4 || s.ownTurns >= 6 || s.isMultiDay),
      (s) =>
        s.humanTurns * 2.5 +
        (s.isMultiDay ? 14 : 0) +
        s.interruptedTurns * 6 +
        s.focusTimeMs / 60_000 +
        s.agentTimeMs / 180_000,
      10,
      3,
    );
    addTop(allSessions, (s) => s.focusTimeMs + s.agentTimeMs * 0.25, targetCount, 3);
  } else {
    // insight-double-loop & self-mirror: rework, multi-turn correction, high human inputs
    addTop(
      allSessions.filter((s) => s.humanTurns >= 3),
      (s) =>
        s.humanTurns * 3 +
        s.interruptedTurns * 12 +
        s.failedTurns * 10 +
        s.failedTools * 4 +
        s.focusTimeMs / 120_000,
      10,
      3,
    );
    addTop(allSessions, (s) => s.humanTurns * 2 + s.focusTimeMs / 60_000, targetCount, 4);
  }

  // Fallback fill ignoring topic cap if still short
  if (picked.length < targetCount) {
    for (const s of [...allSessions].sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.humanTurns - a.humanTurns)) {
      if (picked.length >= targetCount) break;
      if (!seen.has(s.id)) {
        seen.add(s.id);
        picked.push(s);
      }
    }
  }
  return picked;
}

function candidateSignals(s: CandidateSession, isEn: boolean): string {
  const tags: string[] = [];
  if (s.lateNightInputs > 0) {
    tags.push(isEn ? `late 00-05: ${s.lateNightInputs} in` : `深夜00-05:${s.lateNightInputs}次输入`);
  }
  if (s.outcomeState === 'stalled') tags.push('stalled');
  if (s.interruptedTurns > 0) tags.push(isEn ? `${s.interruptedTurns} interrupted` : `${s.interruptedTurns}次中断`);
  if (s.failedTurns > 0) tags.push(isEn ? `${s.failedTurns} failed` : `${s.failedTurns}次失败`);
  if (s.failedTools > 0) tags.push(isEn ? `${s.failedTools} tool err` : `${s.failedTools}次工具报错`);
  if (s.isMultiDay) tags.push(isEn ? 'multi-day' : '跨天');
  if (s.focusTimeMs > 0 && s.agentTimeMs >= s.focusTimeMs * 3 && s.agentTimeMs >= 10 * 60_000) {
    tags.push(isEn ? `${(s.agentTimeMs / s.focusTimeMs).toFixed(1)}x AI leverage` : `${(s.agentTimeMs / s.focusTimeMs).toFixed(1)}x算力杠杆`);
  }
  return tags.join(', ');
}

export interface InsightBriefingResult {
  periodStart: string;
  periodEnd: string;
  fromMs: Ms;
  toMs: Ms;
  candidateSessionIds: string[];
  markdown: string;
}

/**
 * Computes a compact (~4K-7.5K char) Layer-1 quantitative & candidate-session briefing
 * directly from SQLite in <50ms so insight agents skip 30+ exploratory tool turns and
 * drill straight into 4-6 high-signal sessions via targeted MCP calls.
 */
export function buildInsightBriefing(
  db: DatabaseSync,
  opts: {
    pluginId: string;
    from?: string;
    to?: string;
    fromMs?: Ms;
    toMs?: Ms;
    timezone?: string;
    lang?: 'zh' | 'en';
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    now?: Ms;
  },
): InsightBriefingResult {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = opts.now ?? Date.now();
  const isEn = opts.lang === 'en';

  let toMs = opts.toMs ?? (opts.to ? parseTime(opts.to, tz) : now);
  let fromMs = opts.fromMs ?? (opts.from ? parseTime(opts.from, tz) : undefined);
  if (fromMs === undefined) {
    if (opts.from === undefined && opts.to === undefined) {
      const earliest = get<{ earliest: number | null }>(db, 'SELECT MIN(started_at) AS earliest FROM turns')?.earliest;
      fromMs = earliest ?? toMs - 30 * DAY_MS;
    } else {
      fromMs = toMs - 30 * DAY_MS;
    }
  }
  if (toMs <= fromMs) toMs = fromMs + DAY_MS;

  const periodStart = opts.from ?? formatLocal(fromMs, tz).slice(0, 10);
  const periodEnd = opts.to ?? formatLocal(toMs, tz).slice(0, 10);
  const scopeFilter: ScopeFilter = opts.scope ?? 'all';
  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const allowedSet = resolver ? resolver.matchingSessionIdSet(scopeFilter) : null;

  const st = stats(db, { from: fromMs, to: toMs, timezone: tz, sessionIds: allowedIds });

  // 24h rhythm summary with strict 00:00–05:00 late-night aggregation
  const lateHours = st.byHour.filter((h) => h.hour >= 0 && h.hour < 5);
  const lateFocusMs = lateHours.reduce((a, h) => a + h.focusTimeMs, 0);
  const lateInputs = lateHours.reduce((a, h) => a + h.humanInputs, 0);
  const lateSharePct = st.humanInputs > 0 ? Math.round((lateInputs / st.humanInputs) * 1000) / 10 : 0;
  const peakHours = [...st.byHour]
    .filter((h) => h.humanInputs > 0 || h.focusTimeMs > 0)
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.humanInputs - a.humanInputs)
    .slice(0, 4)
    .map((h) => `${String(h.hour).padStart(2, '0')}:00(${fmtDur(h.focusTimeMs)}/${h.humanInputs})`);

  const hourBlocks: [string, number, number][] = [
    ['00-05', 0, 5],
    ['05-09', 5, 9],
    ['09-12', 9, 12],
    ['12-18', 12, 18],
    ['18-24', 18, 24],
  ];
  const blockSummary = hourBlocks
    .map(([label, a, b]) => {
      const slice = st.byHour.filter((h) => h.hour >= a && h.hour < b);
      const f = slice.reduce((acc, h) => acc + h.focusTimeMs, 0);
      const inp = slice.reduce((acc, h) => acc + h.humanInputs, 0);
      return `${label}: ${fmtDur(f)} (${inp})`;
    })
    .join(' | ');

  // Top 10 active/stalled topics with existing progress archive
  const catalog = listTopicsCatalog(db, { recentLimit: 2 })
    .filter((t) => {
      if (resolver) {
        const eff = resolver.resolveTopic(t.id).effectiveScope;
        if (eff !== null && eff !== scopeFilter) return false;
      }
      return t.status === 'active' || t.status === 'stalled' || (t.lastActiveAt !== null && t.lastActiveAt >= fromMs!);
    })
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || b.sessions - a.sessions)
    .slice(0, 10);

  // Gather main sessions active in [fromMs, toMs) for lens-specific candidate ranking
  const rawSessionsAll = all<{
    id: string;
    title: string | null;
    agent: string;
    host: string;
    repoUrl: string | null;
    cwd: string | null;
    startedAt: Ms;
    lastActiveAt: Ms;
    ownTurns: number;
    humanTurns: number;
    interruptedTurns: number;
    failedTurns: number;
    lastStatus: TurnStatus;
    firstInput: string | null;
  }>(
    db,
    `WITH bounds AS (
       SELECT t.session_id,
              MIN(t.started_at) AS started_at,
              MAX(COALESCE(t.ended_at, t.started_at)) AS last_active_at,
              COUNT(*) AS own_turns,
              SUM(t.initiator = 'human') AS human_turns,
              SUM(t.status = 'interrupted') AS interrupted_turns,
              SUM(t.status = 'failed') AS failed_turns,
              MAX(t.idx) AS last_idx
         FROM turns t
        WHERE t.started_at >= ? AND t.started_at < ?
        GROUP BY t.session_id
     )
     SELECT s.id, s.title, s.agent, s.host, s.repo_url AS repoUrl, s.cwd,
            b.started_at AS startedAt, b.last_active_at AS lastActiveAt,
            b.own_turns AS ownTurns, b.human_turns AS humanTurns,
            b.interrupted_turns AS interruptedTurns, b.failed_turns AS failedTurns,
            last_t.status AS lastStatus,
            (SELECT SUBSTR(input_text, 1, 90) FROM turns t0
              WHERE t0.session_id = s.id AND t0.initiator = 'human' ORDER BY t0.idx ASC LIMIT 1) AS firstInput
       FROM bounds b
       JOIN sessions s ON s.id = b.session_id AND s.kind = 'main' AND s.ignored = 0
       JOIN turns last_t ON last_t.session_id = s.id AND last_t.idx = b.last_idx`,
    fromMs,
    toMs,
  );
  const rawSessions = allowedSet ? rawSessionsAll.filter((r) => allowedSet.has(r.id)) : rawSessionsAll;

  const sessionIds = rawSessions.map((r) => r.id);
  const idsJson = JSON.stringify(sessionIds);
  const agentTimes =
    sessionIds.length === 0
      ? new Map<string, number>()
      : agentTimeBySession(db, sessionIds, DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000, { from: fromMs, to: toMs });
  const focusTimes = focusBySessionInWindow(db, fromMs, toMs, 10);

  const failedToolsBySession = new Map<string, number>();
  if (sessionIds.length > 0) {
    for (const row of all<{ sessionId: string; failed: number }>(
      db,
      `SELECT t.session_id AS sessionId, COUNT(*) AS failed
         FROM tool_calls c JOIN turns t ON t.id = c.turn_id
        WHERE t.started_at >= ? AND t.started_at < ?
          AND c.ok = 0
          AND t.session_id IN (SELECT value FROM json_each(?))
        GROUP BY t.session_id`,
      fromMs,
      toMs,
      idsJson,
    )) {
      failedToolsBySession.set(row.sessionId, Number(row.failed));
    }
  }

  const lateInputsBySession = new Map<string, number>();
  if (sessionIds.length > 0) {
    for (const row of all<{ sessionId: string; startedAt: Ms }>(
      db,
      `SELECT t.session_id AS sessionId, t.started_at AS startedAt
         FROM turns t
        WHERE t.initiator = 'human'
          AND t.started_at >= ? AND t.started_at < ?
          AND t.session_id IN (SELECT value FROM json_each(?))`,
      fromMs,
      toMs,
      idsJson,
    )) {
      const hr = Number(formatLocal(row.startedAt, tz).slice(11, 13));
      if (hr >= 0 && hr < 5) {
        lateInputsBySession.set(row.sessionId, (lateInputsBySession.get(row.sessionId) ?? 0) + 1);
      }
    }
  }

  const topicNameBySession = new Map<string, string>();
  const summaryBySession = new Map<string, string>();
  const outcomeBySession = new Map<string, OutcomeState>();
  if (sessionIds.length > 0) {
    for (const row of all<{ sessionId: string; name: string }>(
      db,
      `SELECT l.session_id AS sessionId, t.name
         FROM topic_links l JOIN topics t ON t.id = l.topic_id
        WHERE l.session_id IN (SELECT value FROM json_each(?))
        ORDER BY l.source = 'user' DESC, l.created_at DESC`,
      idsJson,
    )) {
      if (!topicNameBySession.has(row.sessionId)) topicNameBySession.set(row.sessionId, row.name);
    }
    for (const row of all<{ sessionId: string; kind: string; value: string }>(
      db,
      `SELECT session_id AS sessionId, kind, value FROM annotations
        WHERE start_turn_id IS NULL AND end_turn_id IS NULL
          AND session_id IN (SELECT value FROM json_each(?))
        ORDER BY source = 'user', created_at, rowid`,
      idsJson,
    )) {
      try {
        const parsed = JSON.parse(row.value) as { text?: string; state?: OutcomeState };
        if (row.kind === 'summary' && parsed.text) summaryBySession.set(row.sessionId, parsed.text);
        if (row.kind === 'outcome' && parsed.state) outcomeBySession.set(row.sessionId, parsed.state);
      } catch {
        // ignore malformed annotation JSON
      }
    }
  }

  const allCandidates: CandidateSession[] = rawSessions.map((r) => {
    const canon = canonicalRepo(r.repoUrl, r.cwd);
    const title = cleanSnippet(r.title, 54) || cleanSnippet(r.firstInput, 54) || r.id;
    const summary = cleanSnippet(summaryBySession.get(r.id) ?? r.firstInput, 95);
    const startDay = formatLocal(r.startedAt, tz).slice(0, 10);
    const endDay = formatLocal(r.lastActiveAt, tz).slice(0, 10);
    return {
      id: r.id,
      title,
      agent: r.agent,
      host: r.host,
      repo: canon?.name ?? '-',
      topic: topicNameBySession.get(r.id) ?? (isEn ? 'Unclassified' : '未归类'),
      startedAt: r.startedAt,
      lastActiveAt: r.lastActiveAt,
      isMultiDay: startDay !== endDay,
      ownTurns: Number(r.ownTurns),
      humanTurns: Number(r.humanTurns),
      interruptedTurns: Number(r.interruptedTurns),
      failedTurns: Number(r.failedTurns),
      failedTools: failedToolsBySession.get(r.id) ?? 0,
      lateNightInputs: lateInputsBySession.get(r.id) ?? 0,
      lastStatus: r.lastStatus,
      outcomeState: outcomeBySession.get(r.id) ?? null,
      focusTimeMs: focusTimes.get(r.id) ?? 0,
      agentTimeMs: agentTimes.get(r.id) ?? 0,
      summary,
    };
  });

  const picked = pickCandidatesForLens(opts.pluginId, allCandidates, 14);

  const leverage =
    st.focus.timeMs > 0 ? `${(st.agent.timeMs / st.focus.timeMs).toFixed(1)}x` : '-';
  const failPct =
    st.toolCalls.total > 0 ? `${Math.round((st.toolCalls.failed / st.toolCalls.total) * 1000) / 10}%` : '0%';

  const lines: string[] = [];
  if (isEn) {
    lines.push(`## Pre-packed Layer-1 Briefing (Authoritative Local SQLite Snapshot)`);
    if (scopeFilter !== 'all') {
      lines.push(
        `- **Scope**: \`${scopeFilter}\` ONLY — all numbers and sessions below are strictly filtered to ${scopeFilter}. Pass \`scope: "${scopeFilter}"\` to \`write_insight\` and any drill-down MCP calls.`,
      );
    }
    lines.push(
      `- **Period**: \`${periodStart}\` to \`${periodEnd}\` (tz: \`${tz}\`) — pass these exact \`periodStart\` / \`periodEnd\` to \`write_insight\`.`,
    );
    lines.push(
      `- **Totals**: Focus ${fmtDur(st.focus.timeMs)} (est.) | AI Compute ${fmtDur(st.agent.timeMs)} (leverage ${leverage}) | Main sessions: ${st.sessions.main} (subagent: ${st.sessions.subagent}) | Turns: ${st.turns} (${st.humanInputs} human inputs) | Tool calls: ${st.toolCalls.total} (failed: ${st.toolCalls.failed}, ${failPct}; human-approved: ${st.toolCalls.approvedByHuman})`,
    );
    lines.push(
      `- **Active Hours**: ${blockSummary} | **Late-night 00:00–05:00**: ${fmtDur(lateFocusMs)}, ${lateInputs} inputs (${lateSharePct}%)${peakHours.length > 0 ? ` | Peaks: ${peakHours.join(', ')}` : ''}`,
    );
  } else {
    lines.push(`## 第一层大局简报（本地数据库直出精确统计，无需再调 stats / list_topics / overview）`);
    if (scopeFilter !== 'all') {
      const label = scopeFilter === 'work' ? '仅工作会话' : '仅个人会话';
      lines.push(
        `- **分析范围**：\`${scopeFilter}\`（${label}）——下方全部数据与候选会话均已严格过滤；调用 \`write_insight\` 或下钻 MCP 工具时请务必传入 \`scope: "${scopeFilter}"\`。`,
      );
    }
    lines.push(
      `- **分析周期**：\`${periodStart}\` 至 \`${periodEnd}\`（时区 \`${tz}\`）——调用 \`write_insight\` 时请直接使用这两个 \`periodStart\` / \`periodEnd\`。`,
    );
    lines.push(
      `- **核心盘面**：专注 ${fmtDur(st.focus.timeMs)}（估算）｜AI 耗时 ${fmtDur(st.agent.timeMs)}（杠杆 ${leverage}）｜有效主会话 ${st.sessions.main} 场（子代理 ${st.sessions.subagent}）｜总回合 ${st.turns}（人类输入 ${st.humanInputs} 次）｜工具调用 ${st.toolCalls.total} 次（报错 ${st.toolCalls.failed} 次 / ${failPct}，人工批准 ${st.toolCalls.approvedByHuman} 次）`,
    );
    lines.push(
      `- **全天活跃时段**：${blockSummary}｜**深夜 00:00–05:00**：专注 ${fmtDur(lateFocusMs)}，人类输入 ${lateInputs} 次（占 ${lateSharePct}%）${peakHours.length > 0 ? `｜高峰 ${peakHours.join('、')}` : ''}`,
    );
  }

  if (st.byAgent.length > 0) {
    const agentLine = st.byAgent
      .slice(0, 6)
      .map((a) => `${a.agent}(${a.sessions}s/${a.turns}t)`)
      .join(', ');
    lines.push(isEn ? `- **By Agent**: ${agentLine}` : `- **按 Agent 分布**：${agentLine}`);
  }

  // Top 10 Topics
  const topTopics = st.byTopic.slice(0, 10);
  if (topTopics.length > 0) {
    lines.push('', isEn ? '### Top Topics (Focus & Compute)' : '### Top 10 事情投入占比');
    for (const t of topTopics) {
      const name = t.name ?? (isEn ? 'Unclassified' : '未归类');
      lines.push(
        `- ${name}: ${fmtDur(t.focusTimeMs)} (${t.focusShare}%) | AI ${fmtDur(t.agentTimeMs)} | ${t.turns}t (${t.humanInputs} in)`,
      );
    }
  }

  // Top 10 Canonical Repos
  const topRepos = st.byProject.slice(0, 10);
  if (topRepos.length > 0) {
    lines.push('', isEn ? '### Top Repositories' : '### Top 10 仓库分布');
    for (const p of topRepos) {
      const name = p.project === '(unknown)' ? (isEn ? 'No repo' : '未识别仓库') : p.project;
      lines.push(
        `- ${name}: ${fmtDur(p.focusTimeMs)} (${p.focusShare}%) | AI ${fmtDur(p.agentTimeMs)} | ${p.sessions} sessions`,
      );
    }
  }

  // Active/Stalled Topic Progress Catalog (Top 10)
  if (catalog.length > 0) {
    lines.push('', isEn ? '### Active / Stalled Topic Progress (Top 10)' : '### 活跃/停滞事情进展摘要（Top 10）');
    for (const c of catalog) {
      const dt = c.lastActiveAt ? formatLocal(c.lastActiveAt, tz).slice(0, 10) : '-';
      const sum = cleanSnippet(c.progressSummary, 90);
      const next = cleanSnippet(c.nextStep, 60);
      lines.push(
        `- [${c.status}] ${c.name} (${c.sessions}s, ${dt})${sum ? `: ${sum}` : ''}${next ? ` | Next: ${next}` : ''}`,
      );
    }
  }

  // Candidate High-Signal Sessions (12–15)
  lines.push(
    '',
    isEn
      ? `### Candidate Focus / Anomaly Sessions (${picked.length} picked for targeted drill-down)`
      : `### 候选重点/异常会话清单（已按本视角精选 ${picked.length} 条，请从中挑 4～6 条定向下钻原话）`,
  );
  if (picked.length === 0) {
    lines.push(isEn ? '- (No main sessions in this window)' : '-（本周期内暂无主会话）');
  } else {
    picked.forEach((s, idx) => {
      const sig = candidateSignals(s, isEn);
      const dayTag = formatLocal(s.lastActiveAt, tz).slice(5, 16);
      lines.push(
        `${idx + 1}. \`${s.id}\` | ${s.title} | ${s.topic} (${s.repo}) | ${s.agent}@${s.host} | ${dayTag} | ${fmtDur(s.focusTimeMs)}/${fmtDur(s.agentTimeMs)} | ${s.ownTurns}t(${s.humanTurns}in) | ${s.lastStatus}${sig ? ` | [${sig}]` : ''}${s.summary ? ` | ${s.summary}` : ''}`,
      );
    });
  }

  let markdown = lines.join('\n');
  if (markdown.length > MAX_BRIEFING_CHARS) {
    markdown = `${markdown.slice(0, MAX_BRIEFING_CHARS - 40)}\n…(briefing clipped to budget)`;
  }

  return {
    periodStart,
    periodEnd,
    fromMs,
    toMs,
    candidateSessionIds: picked.map((s) => s.id),
    markdown,
  };
}

function fmtTokensCompact(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export interface YearlyReportBriefingResult {
  year: number;
  periodStart: string;
  periodEnd: string;
  fromMs: Ms;
  toMs: Ms;
  markdown: string;
}

/**
 * Computes a compact Layer-1 annual facts briefing for `weekly-report` when generating
 * a yearly report, preventing full-year session pagination from blowing up context windows.
 */
export function buildYearlyReportBriefing(
  db: DatabaseSync,
  opts: {
    from?: string;
    to?: string;
    fromMs?: Ms;
    toMs?: Ms;
    timezone?: string;
    lang?: 'zh' | 'en';
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    now?: Ms;
  },
): YearlyReportBriefingResult {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = opts.now ?? Date.now();
  const isEn = opts.lang === 'en';
  const scopeFilter: ScopeFilter = opts.scope ?? 'all';

  const currentYear = Number(formatLocal(now, tz).slice(0, 4));
  let fromMs = opts.fromMs ?? (opts.from ? parseTime(opts.from, tz) : parseTime(`${currentYear}-01-01`, tz));
  let toMs = opts.toMs ?? (opts.to ? parseTime(opts.to, tz) : parseTime(`${currentYear + 1}-01-01`, tz));
  if (toMs <= fromMs) toMs = fromMs + 365 * DAY_MS;

  const year = opts.from && /^\d{4}-/.test(opts.from)
    ? Number(opts.from.slice(0, 4))
    : Number(formatLocal(fromMs, tz).slice(0, 4));
  const periodStart = opts.from ?? formatLocal(fromMs, tz).slice(0, 10);
  const periodEnd = opts.to ?? formatLocal(toMs, tz).slice(0, 10);

  const summary = annualHighlights(db, {
    year,
    from: fromMs,
    to: toMs,
    timezone: tz,
    groupBy: 'topic',
    scope: scopeFilter,
    scopeConfig: opts.scopeConfig,
    now,
  });

  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const st = stats(db, { from: fromMs, to: toMs, timezone: tz, sessionIds: allowedIds });

  const scopeNote =
    scopeFilter === 'work'
      ? isEn
        ? ' · Scope: Work only'
        : ' · 范围：仅工作'
      : scopeFilter === 'personal'
        ? isEn
          ? ' · Scope: Personal only'
          : ' · 范围：仅个人'
        : '';

  const lines: string[] = [
    isEn
      ? `## Pre-packed Layer-1 Annual Facts Briefing (${periodStart} to ${periodEnd}${scopeNote}, tz: ${tz})`
      : `## 已预打包的年度事实简报（Layer-1 · ${periodStart} 至 ${periodEnd}${scopeNote} · 时区 ${tz}）`,
    isEn
      ? 'Computed directly from SQLite. Quote these numbers verbatim; do NOT paginate the entire year. Only call `read_session(sessionId, mode: "dialogue")` on 3–6 representative sessions below if a flagship milestone needs extra detail.'
      : '以下数据由本地数据库精确汇总，直接作为权威口径引用即可，**无需全量翻阅全年会话**；仅在需要补充重点细节时，从下方挑选 3–6 条代表会话定向调用 `read_session(sessionId, mode: "dialogue")` 即可。',
    '',
    isEn ? '### 1. Exact Annual Overview' : '### 1. 全年精确总览',
  ];

  const peakDayText = summary.peakDay
    ? isEn
      ? `${summary.peakDay.date} (${fmtDur(summary.peakDay.focusTimeMs)}, ${summary.peakDay.sessions} sessions)`
      : `${summary.peakDay.date}（专注 ${fmtDur(summary.peakDay.focusTimeMs)}，${summary.peakDay.sessions} 场对话）`
    : isEn
      ? 'none'
      : '无';
  const latestNightText = summary.latestNight
    ? isEn
      ? `${summary.latestNight.date} at ${summary.latestNight.time}`
      : `${summary.latestNight.date} ${summary.latestNight.time}`
    : isEn
      ? 'None (zero 00:00–05:00 sessions)'
      : '零熬夜（全年无 00:00–05:00 对话）';

  if (isEn) {
    lines.push(
      `- **Human focus**: ${fmtDur(summary.focusTimeMs)} | **AI execution time**: ${fmtDur(summary.agentTimeMs)}`,
      `- **Scale**: ${summary.sessions} main sessions | ${summary.activeDays} active days | **Longest streak**: ${summary.longestStreakDays} days | ${summary.activeHosts} machine(s)`,
      `- **Tokens & Q&A**: ${fmtTokensCompact(summary.totalTokens)} total tokens | Pure Q&A & design: ${Math.round(summary.pureThinkingRatio)}%`,
      `- **Facts**: Peak day ${peakDayText} | Latest night ${latestNightText}`,
    );
  } else {
    lines.push(
      `- **我专注**：${fmtDur(summary.focusTimeMs)}｜**AI 耗时**：${fmtDur(summary.agentTimeMs)}`,
      `- **活跃规模**：${summary.sessions} 场主对话｜活跃 ${summary.activeDays} 天｜**最长连续**：${summary.longestStreakDays} 天｜跨 ${summary.activeHosts} 台机器`,
      `- **Token 与纯问答**：总计 ${fmtTokensCompact(summary.totalTokens)} tokens｜纯问答与讨论占比 ${Math.round(summary.pureThinkingRatio)}%`,
      `- **年度记录**：最拼一天 ${peakDayText}｜最晚一次 ${latestNightText}`,
    );
  }

  // 2. 12-Month Rhythm Table (active months)
  const activeMonths = summary.byMonth.filter((m) => m.focusTimeMs > 0 || m.sessions > 0);
  lines.push('', isEn ? '### 2. Monthly Rhythm Progression' : '### 2. 12 个月节奏演进');
  if (activeMonths.length === 0) {
    lines.push(isEn ? '- No active sessions in this period.' : '- 该周期内暂无活跃对话。');
  } else {
    lines.push(
      isEn
        ? '| Month | Focus | Sessions | Top Focus Line |'
        : '| 月份 | 专注时长 | 对话数 | 当月第一主线 |',
      '| --- | --- | --- | --- |',
    );
    for (const m of activeMonths) {
      const mLabel = isEn ? `${year}-${String(m.month).padStart(2, '0')}` : `${m.month} 月`;
      lines.push(`| ${mLabel} | ${fmtDur(m.focusTimeMs)} | ${m.sessions} | ${m.topName ?? '-'} |`);
    }
  }

  // 3. Top Topics with topic_progress & representative sessionIds (or Repo fallback if unclassified)
  const namedTopics = st.byTopic.filter((t) => t.topicId !== null).slice(0, 10);
  const linkedTurns = namedTopics.reduce((acc, t) => acc + t.turns, 0);
  const useTopicSection = namedTopics.length > 0 && (st.turns === 0 || linkedTurns / Math.max(1, st.turns) >= 0.15);

  const scopeClause =
    allowedIds !== undefined
      ? allowedIds.length === 0
        ? ' AND 1 = 0'
        : ' AND s.id IN (SELECT value FROM json_each(?))'
      : '';
  const scopeParam = allowedIds !== undefined && allowedIds.length > 0 ? [JSON.stringify(allowedIds)] : [];

  if (useTopicSection) {
    const topicIds = namedTopics.map((t) => t.topicId!);
    const progressMap = listLatestTopicProgress(db, topicIds);
    const statusMap = new Map<string, string>();
    for (const r of all<{ id: string; status: string }>(
      db,
      `SELECT id, status FROM topics WHERE id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(topicIds),
    )) {
      statusMap.set(r.id, r.status);
    }

    lines.push('', isEn ? '### 3. Top Topics, Progress & Representative Sessions' : '### 3. 年度 Top 事项进展与代表会话');
    for (const t of namedTopics) {
      const tid = t.topicId!;
      const status = statusMap.get(tid) ?? 'active';
      const prog = progressMap.get(tid);
      const repSessions = all<{ id: string; title: string | null; firstInput: string | null; turns: number }>(
        db,
        `SELECT s.id, s.title,
                (SELECT input_text FROM turns WHERE session_id = s.id AND input_text IS NOT NULL ORDER BY idx LIMIT 1) AS firstInput,
                COUNT(tn.id) AS turns
           FROM topic_links l
           JOIN sessions s ON s.id = l.session_id AND s.kind = 'main' AND s.ignored = 0
           JOIN turns tn ON tn.session_id = s.id AND tn.started_at >= ? AND tn.started_at < ?
          WHERE l.topic_id = ?${scopeClause}
          GROUP BY s.id
          ORDER BY turns DESC, MAX(tn.started_at) DESC
          LIMIT 2`,
        fromMs,
        toMs,
        tid,
        ...scopeParam,
      );

      lines.push(
        `- **[${status}] ${t.name ?? tid}** — ${fmtDur(t.focusTimeMs)} (${t.focusShare}%) | AI ${fmtDur(t.agentTimeMs)} | ${t.turns}t`,
      );
      if (prog?.summary) {
        lines.push(`  - ${isEn ? 'Summary' : '进展'}：${cleanSnippet(prog.summary, 140)}`);
      }
      if (prog?.milestones && prog.milestones.length > 0) {
        const msStr = prog.milestones
          .slice(0, 3)
          .map((m) => `${m.date ? `${m.date} ` : ''}${cleanSnippet(m.title, 40)}`)
          .join('；');
        lines.push(`  - ${isEn ? 'Milestones' : '里程碑'}：${msStr}`);
      }
      if (repSessions.length > 0) {
        const refs = repSessions
          .map((s) => `\`${s.id}\` (${cleanSnippet(s.title ?? s.firstInput, 42) || s.id})`)
          .join(', ');
        lines.push(`  - ${isEn ? 'Representative sessions' : '代表会话'}：${refs}`);
      }
    }
  } else {
    const topRepos = st.byProject.slice(0, 10);
    lines.push(
      '',
      isEn ? '### 3. Top Repositories / Projects & Representative Sessions' : '### 3. 年度 Top 仓库/项目与代表会话',
    );
    const repoSessionsAll = all<{
      id: string;
      title: string | null;
      repoUrl: string | null;
      cwd: string | null;
      firstInput: string | null;
      turns: number;
    }>(
      db,
      `SELECT s.id, s.title, s.repo_url AS repoUrl, s.cwd,
              (SELECT input_text FROM turns WHERE session_id = s.id AND input_text IS NOT NULL ORDER BY idx LIMIT 1) AS firstInput,
              COUNT(tn.id) AS turns
         FROM sessions s
         JOIN turns tn ON tn.session_id = s.id AND tn.started_at >= ? AND tn.started_at < ?
        WHERE s.kind = 'main' AND s.ignored = 0${scopeClause}
        GROUP BY s.id
        ORDER BY turns DESC, MAX(tn.started_at) DESC
        LIMIT 80`,
      fromMs,
      toMs,
      ...scopeParam,
    );

    const byProjectSessions = new Map<string, { id: string; label: string }[]>();
    for (const s of repoSessionsAll) {
      const canon = canonicalRepo(s.repoUrl, s.cwd);
      const projKey = canon ? canon.raw : '(unknown)';
      const arr = byProjectSessions.get(projKey) ?? [];
      if (arr.length < 2) {
        arr.push({ id: s.id, label: cleanSnippet(s.title ?? s.firstInput, 42) || s.id });
        byProjectSessions.set(projKey, arr);
      }
    }

    for (const p of topRepos) {
      const label = p.project === '(unknown)' ? (isEn ? 'General workspace' : '通用会话') : p.project;
      const reps = byProjectSessions.get(p.project) ?? [];
      const refStr = reps.length > 0 ? ` · ${reps.map((r) => `\`${r.id}\` (${r.label})`).join(', ')}` : '';
      lines.push(
        `- **${label}** — ${fmtDur(p.focusTimeMs)} (${p.focusShare}%) | AI ${fmtDur(p.agentTimeMs)} | ${p.sessions} sessions${refStr}`,
      );
    }
  }

  // 4. AI Partner Breakdown
  lines.push('', isEn ? '### 4. AI Partner Share' : '### 4. 全年 AI 搭档占比');
  if (summary.agentBreakdown.length === 0) {
    lines.push(isEn ? '- No agent activity recorded.' : '- 暂无 AI 搭档记录。');
  } else {
    for (const a of summary.agentBreakdown) {
      lines.push(
        `- ${a.agent}: ${a.share}% (${a.sessions} ${isEn ? 'sessions' : '场对话'}, ${fmtDur(a.focusTimeMs)})`,
      );
    }
  }

  let markdown = lines.join('\n');
  if (markdown.length > MAX_BRIEFING_CHARS) {
    markdown = `${markdown.slice(0, MAX_BRIEFING_CHARS - 40)}\n…(briefing clipped to budget)`;
  }

  return { year, periodStart, periodEnd, fromMs, toMs, markdown };
}

export interface DailyPlanBriefingResult {
  todayYmd: string;
  tomorrowYmd: string;
  fromMs: Ms;
  toMs: Ms;
  markdown: string;
}

/**
 * Packs yesterday's closing sessions + active/stalled/planned topics (with nextStep)
 * + stalled reminders into a compact briefing so the `daily-plan` skill finishes in 1–2 turns.
 */
export function buildDailyPlanBriefing(
  db: DatabaseSync,
  opts: {
    from?: string;
    to?: string;
    timezone?: string;
    lang?: 'zh' | 'en';
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    now?: Ms;
  } = {},
): DailyPlanBriefingResult {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now = opts.now ?? Date.now();
  const isEn = opts.lang === 'en';
  const scopeFilter: ScopeFilter = opts.scope ?? 'all';

  const todayYmd = opts.from ?? formatLocal(now, tz).slice(0, 10);
  const [ty, tm, td] = todayYmd.split('-').map(Number);
  const tomorrowDt = new Date(Date.UTC(ty!, tm! - 1, td! + 1));
  const defaultTomorrowYmd = `${tomorrowDt.getUTCFullYear()}-${String(tomorrowDt.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrowDt.getUTCDate()).padStart(2, '0')}`;
  const tomorrowYmd = opts.to ?? defaultTomorrowYmd;
  const fromMs = parseTime(todayYmd, tz);
  const toMs = parseTime(tomorrowYmd, tz);

  const resolver = scopeFilter !== 'all' ? createScopeResolver(db, opts.scopeConfig) : null;
  const allowedIds = resolver ? resolver.matchingSessionIds(scopeFilter) : undefined;
  const scopeClause =
    allowedIds !== undefined
      ? allowedIds.length === 0
        ? ' AND 1 = 0'
        : ' AND s.id IN (SELECT value FROM json_each(?))'
      : '';
  const scopeParam = allowedIds !== undefined && allowedIds.length > 0 ? [JSON.stringify(allowedIds)] : [];

  const fetchRecentSessions = (winFrom: Ms, winTo: Ms) =>
    all<{
      id: string;
      title: string | null;
      agent: string;
      host: string;
      lastActiveAt: Ms;
      lastStatus: TurnStatus;
      firstInput: string | null;
      lastConclusion: string | null;
      summary: string | null;
      topicName: string | null;
    }>(
      db,
      `SELECT s.id,
              s.title,
              s.agent,
              s.host,
              o.last_active_at AS lastActiveAt,
              o.last_status AS lastStatus,
              o.first_input AS firstInput,
              o.last_conclusion AS lastConclusion,
              (SELECT json_extract(a.value, '$.text')
                 FROM annotations a
                WHERE a.session_id = s.id AND a.kind = 'summary'
                ORDER BY a.source = 'user' DESC, a.created_at DESC LIMIT 1) AS summary,
              (SELECT t.name
                 FROM topic_links l JOIN topics t ON t.id = l.topic_id
                WHERE l.session_id = s.id
                ORDER BY l.source = 'user' DESC, l.created_at DESC LIMIT 1) AS topicName
         FROM sessions s
         JOIN session_overview o ON o.session_id = s.id
        WHERE s.kind = 'main'
          AND s.ignored = 0
          AND o.last_active_at >= ?
          AND o.last_active_at < ?${scopeClause}
        ORDER BY o.last_active_at DESC
        LIMIT 8`,
      winFrom,
      winTo,
      ...scopeParam,
    );

  // Prefer yesterday; if quiet (e.g. Monday morning), widen to last 3 days + today so far.
  let recentSessions = fetchRecentSessions(fromMs - DAY_MS, toMs);
  let recentLabel = isEn ? 'Yesterday & Today So Far' : '昨日与今日至今对话';
  if (recentSessions.length === 0) {
    recentSessions = fetchRecentSessions(fromMs - 3 * DAY_MS, toMs);
    recentLabel = isEn ? 'Recent 3 Days Sessions' : '近 3 天对话';
  }

  const catalog = listTopicsCatalog(db, { recentLimit: 1 });
  const parentIds = new Set(catalog.map((t) => t.parentId).filter((x): x is string => x !== null));
  const scopedTopics = catalog.filter((t) => {
    if (resolver) {
      const eff = resolver.resolveTopic(t.id).effectiveScope;
      if (eff !== null && eff !== scopeFilter) return false;
    }
    // Skip pure L1 domain containers with 0 direct sessions and no progress text
    if (t.parentId === null && parentIds.has(t.id) && t.sessions === 0 && !t.nextStep && !t.progressSummary) {
      return false;
    }
    return t.status === 'active' || t.status === 'stalled' || t.status === 'planned';
  });

  const ov = dashboardOverview(db, {
    from: fromMs - 7 * DAY_MS,
    to: toMs,
    timezone: tz,
    scope: scopeFilter,
    scopeConfig: opts.scopeConfig,
    now,
  });

  const lines: string[] = [
    isEn
      ? `## Pre-packed Daily Plan Context (${todayYmd}, tz: ${tz})`
      : `## 预打包今日计划上下文（${todayYmd}，时区 ${tz}）`,
    isEn
      ? `Target write_insight params: kind: "daily-plan", periodStart: "${todayYmd}", periodEnd: "${tomorrowYmd}", scope: "${scopeFilter}".`
      : `write_insight 写入参数：kind: "daily-plan"、periodStart: "${todayYmd}"、periodEnd: "${tomorrowYmd}"、scope: "${scopeFilter}"。`,
    '',
    `### 1. ${recentLabel}`,
  ];

  if (recentSessions.length === 0) {
    lines.push(isEn ? '- No recent sessions in the last 3 days.' : '- 近 3 天暂无对话记录。');
  } else {
    for (const s of recentSessions) {
      const when = formatLocal(s.lastActiveAt, tz).slice(5, 16);
      const label = cleanSnippet(s.title ?? s.firstInput, 64) || s.id;
      const topicPart = s.topicName ? ` [${s.topicName}]` : '';
      const tail = cleanSnippet(s.summary ?? s.lastConclusion, 160);
      lines.push(`- \`${s.id}\` (${when}, ${s.agent}/${s.host}, ${s.lastStatus})${topicPart} **${label}**`);
      if (tail) lines.push(`  - ${tail}`);
    }
  }

  const pushTopicBucket = (
    heading: string,
    items: typeof scopedTopics,
    limit: number,
  ) => {
    if (items.length === 0) return;
    lines.push('', heading);
    for (const t of items.slice(0, limit)) {
      const last = t.lastActiveAt ? formatLocal(t.lastActiveAt, tz).slice(0, 10) : isEn ? 'no sessions' : '未开始对话';
      const detail = cleanSnippet(t.nextStep ?? t.progressSummary, 140);
      const latestSid = t.recentSessions[0]?.id ? ` · \`${t.recentSessions[0].id}\`` : '';
      lines.push(`- **${t.name}** (${t.sessions}s, ${last})${latestSid}${detail ? ` — ${detail}` : ''}`);
    }
  };

  const activeTopics = scopedTopics.filter((t) => t.status === 'active');
  const stalledTopics = scopedTopics.filter((t) => t.status === 'stalled');
  const plannedTopics = scopedTopics.filter((t) => t.status === 'planned');

  pushTopicBucket(isEn ? '### 2. Active Topics' : '### 2. 进行中的事情', activeTopics, 10);
  pushTopicBucket(isEn ? '### 3. Stalled Topics' : '### 3. 已搁置的事情', stalledTopics, 5);
  pushTopicBucket(isEn ? '### 4. Planned Topics' : '### 4. 待开始的事情', plannedTopics, 6);

  if (ov.stalledTopics.length > 0) {
    lines.push('', isEn ? '### 5. Auto-Detected Stalled Alerts' : '### 5. 自动识别的搁置待续');
    for (const st of ov.stalledTopics) {
      const next = cleanSnippet(st.nextStep ?? st.latestSummary ?? st.latestConclusion, 120);
      lines.push(
        `- **${st.name}** (${st.reason}, ${st.idleDays}d) · \`${st.latestSessionId}\`${next ? ` — ${next}` : ''}`,
      );
    }
  }

  let markdown = lines.join('\n');
  if (markdown.length > MAX_BRIEFING_CHARS) {
    markdown = `${markdown.slice(0, MAX_BRIEFING_CHARS - 40)}\n…(briefing clipped to budget)`;
  }

  return { todayYmd, tomorrowYmd, fromMs, toMs, markdown };
}
