import type { DatabaseSync } from 'node:sqlite';
import type { ScopeConfig } from '../config.ts';
import { canonicalRepo } from '../repo.ts';
import { all, get } from '../schema.ts';
import { createScopeResolver } from '../scope.ts';
import { formatLocal, parseTime } from '../time.ts';
import type { Ms, OutcomeState, ScopeFilter, TurnStatus } from '../types.ts';
import { DEFAULT_MAX_IDLE_GAP_MINUTES, agentTimeBySession } from './agent-time.ts';
import { stats } from './stats.ts';
import { listTopicsCatalog } from './write.ts';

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
  const actions = all<{ ts: Ms; sessionId: string }>(
    db,
    `SELECT h.ts, h.session_id AS sessionId
       FROM human_actions h
       JOIN sessions s ON s.id = h.session_id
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
