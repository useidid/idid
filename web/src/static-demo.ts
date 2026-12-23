import {
  addYmdDays,
  formatLocalDate,
  isUnknownRepo,
  shortProject,
  startOfLocalDay,
  startOfLocalWeekMonday,
} from './api.ts';
import type {
  Agent,
  AgentBreakdownItem,
  AnnualSummaryResponse,
  CalendarDayHeat,
  CalendarRepoSpan,
  CalendarResponse,
  CalendarSessionItem,
  CalendarTopicSpan,
  DashboardGroup,
  DetectedRunner,
  HeatmapDay,
  HeatmapResponse,
  InsightItem,
  OverviewResponse,
  PromptPlugin,
  ReadMode,
  RecentRunItem,
  RunnerConfig,
  RunnerJob,
  RunnerModelsResponse,
  SchedulerStatus,
  SearchHit,
  SessionReadResponse,
  Source,
  SourcesResponse,
  StalledTopicItem,
  SyncProgressState,
  TodayHourBucket,
  TodayPulseResponse,
  Topic,
  TopicDetailResponse,
  TopicTreeNode,
  UnclassifiedRangeCounts,
  UnclassifiedResponse,
  UnclassifiedSessionItem,
} from './api.ts';

export interface StaticTurnRecord {
  id: string;
  own: boolean;
  startedAt: number;
  endedAt: number | null;
  initiator: string;
  status: string;
  agentTimeMs: number;
  input: string | null;
  conclusion: string | null;
  commentary: string | null;
  tools?: SessionReadResponse['turns'][number]['tools'];
}

export interface StaticSessionRecord {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  kind: string;
  project: string | null;
  cwd: string | null;
  repoUrl: string | null;
  gitBranch: string | null;
  startedAt: number;
  lastActiveAt: number;
  ownTurns: number;
  inheritedTurns: number;
  humanTurns: number;
  agentTimeMs: number;
  firstInput: string | null;
  lastConclusion: string | null;
  lastStatus: string;
  summary: string | null;
  outcome: { state: string; note?: string } | null;
  topicLinks: {
    id: string;
    topicId: string;
    topicName: string;
    parentId: string | null;
    source: Source;
    reason: string | null;
  }[];
  linkSource: Source | null;
  topicsReviewed?: boolean;
  hasFileEdit: boolean;
  annotations: SessionReadResponse['annotations'];
  modifiedFiles: { path: string; edits: number }[];
  turns: StaticTurnRecord[];
}

export interface StaticLocaleDataset {
  topics: { roots: TopicTreeNode[]; flat: Topic[] };
  topicDetails: Record<string, TopicDetailResponse>;
  topicProgress: TodayPulseResponse['topicProgress'];
  sessions: StaticSessionRecord[];
  stalledTopics: StalledTopicItem[];
  insights: InsightItem[];
  plugins: PromptPlugin[];
  sources: SourcesResponse;
  runners: {
    detected: DetectedRunner[];
    config: RunnerConfig;
    schedule: SchedulerStatus;
    jobs: RunnerJob[];
    demoMode: true;
    totalSessions: number;
    classifiedSessions: number;
    syncState: SyncProgressState;
  };
  runnerModels: Record<string, RunnerModelsResponse>;
  runs: RecentRunItem[];
  annualSummary?: AnnualSummaryResponse;
  counts: {
    subagentSessions: number;
    systemSessions: number;
    filteredNoiseSessions: number;
  };
}

export interface StaticDemoBundle {
  version: 1;
  anchorDayStartMs: number;
  anchorNowMs: number;
  en: StaticLocaleDataset;
  zh: StaticLocaleDataset;
}

const DAY_MS = 86_400_000;
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const PREFIXED_TOKEN_RE = new RegExp(
  [
    'sk-[A-Za-z0-9_-]{20,}',
    'gh[pousr]_[A-Za-z0-9]{30,}',
    'github_pat_[A-Za-z0-9_]{22,}',
    'glpat-[A-Za-z0-9_-]{20,}',
    'xox[abeprs]-[A-Za-z0-9-]{10,}',
    '(?:AKIA|ASIA)[0-9A-Z]{16}',
    'AIza[A-Za-z0-9_-]{35}',
    '[rs]k_(?:live|test)_[A-Za-z0-9]{16,}',
    'npm_[A-Za-z0-9]{36}',
    'hf_[A-Za-z0-9]{30,}',
  ]
    .map((p) => `\\b${p}`)
    .join('|'),
  'g',
);
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/g;
const AUTH_HEADER_RE = /(\bauthorization["']?\s*[:=]\s*["']?)(?!Bearer\b|Basic\b)([^\s"',;]{8,})/gi;
const URL_PASSWORD_RE = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):([^\s@/]+)@/gi;
const SECRET_NAME_SRC = '(?:password|passwd|secret|token|(?:api|access|private|secret)[_-]?key)';
const ASSIGNMENT_RE = new RegExp(`(${SECRET_NAME_SRC}["']?\\s*(?::=|=>|[:=])\\s*["']?)([^\\s"',;&]{8,})`, 'gi');
const FLAG_RE = new RegExp(`(--?[A-Za-z-]{0,40}${SECRET_NAME_SRC}\\s+["']?)([^\\s"']{8,})`, 'gi');

function looksSecret(value: string): boolean {
  if (value.startsWith('[REDACTED')) return false;
  if (/[A-Za-z]/.test(value) && /\d/.test(value)) return true;
  return /^[A-Za-z0-9+/=_-]{24,}$/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value);
}

function redactLocal(text: string): string {
  return text
    .replace(PRIVATE_KEY_RE, '[REDACTED:private-key]')
    .replace(PREFIXED_TOKEN_RE, '[REDACTED:api-key]')
    .replace(JWT_RE, '[REDACTED:jwt]')
    .replace(AUTH_SCHEME_RE, (m, s: string, sp: string, v: string) =>
      looksSecret(v) ? `${s}${sp}[REDACTED:token]` : m,
    )
    .replace(AUTH_HEADER_RE, (m, n: string, v: string) => (looksSecret(v) ? `${n}[REDACTED:token]` : m))
    .replace(URL_PASSWORD_RE, '$1:[REDACTED:password]@')
    .replace(ASSIGNMENT_RE, (m, n: string, v: string) => (looksSecret(v) ? `${n}[REDACTED:secret]` : m))
    .replace(FLAG_RE, (m, n: string, v: string) => (looksSecret(v) ? `${n}[REDACTED:secret]` : m));
}

function demoReadOnlyError(lang: 'zh' | 'en'): Error {
  return new Error(
    lang === 'zh'
      ? 'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用'
      : 'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
  );
}

let bundlePromise: Promise<StaticDemoBundle> | null = null;
const shiftedCache = new Map<string, StaticLocaleDataset>();

async function loadBundle(): Promise<StaticDemoBundle> {
  if (!bundlePromise) {
    const base = import.meta.env.BASE_URL || './';
    const url = `${base.endsWith('/') ? base : `${base}/`}demo-data.json`;
    bundlePromise = fetch(url).then(async (res) => {
      if (!res.ok) throw new Error(`Failed to load static demo data (${res.status})`);
      return (await res.json()) as StaticDemoBundle;
    });
  }
  return bundlePromise;
}

function shiftTreeNodes(nodes: TopicTreeNode[], deltaMs: number): TopicTreeNode[] {
  return nodes.map((n) => ({
    ...n,
    createdAt: n.createdAt + deltaMs,
    lastActiveAt: n.lastActiveAt !== null ? n.lastActiveAt + deltaMs : null,
    children: shiftTreeNodes(n.children, deltaMs),
  }));
}

function shiftLocaleDataset(raw: StaticLocaleDataset, deltaMs: number, dayDiff: number): StaticLocaleDataset {
  const sh = (ms: number) => ms + deltaMs;
  const shOpt = (ms: number | null) => (ms !== null ? ms + deltaMs : null);
  const shYmd = (ymd: string) => (/^\d{4}-\d{2}-\d{2}$/.test(ymd) ? addYmdDays(ymd, dayDiff) : ymd);

  const topicDetails: Record<string, TopicDetailResponse> = {};
  for (const [id, d] of Object.entries(raw.topicDetails)) {
    topicDetails[id] = {
      ...d,
      topic: { ...d.topic, createdAt: sh(d.topic.createdAt) },
      progress: d.progress
        ? {
            ...d.progress,
            createdAt: sh(d.progress.createdAt),
            milestones: d.progress.milestones.map((m) => ({ ...m, date: shYmd(m.date) })),
          }
        : null,
      children: d.children.map((c) => ({ ...c, lastActiveAt: shOpt(c.lastActiveAt) })),
      sessions: d.sessions.map((s) => ({
        ...s,
        startedAt: sh(s.startedAt),
        lastActiveAt: sh(s.lastActiveAt),
      })),
      modifiedFiles: d.modifiedFiles.map((f) => ({ ...f, lastEditedAt: shOpt(f.lastEditedAt) })),
      lastActiveAt: shOpt(d.lastActiveAt),
    };
  }

  const topicProgress: TodayPulseResponse['topicProgress'] = {};
  for (const [tid, p] of Object.entries(raw.topicProgress)) {
    topicProgress[tid] = { ...p, updatedAt: sh(p.updatedAt) };
  }

  const shiftedSchedule: SchedulerStatus = {
    ...raw.runners.schedule,
    lastLocalSyncAt: shOpt(raw.runners.schedule.lastLocalSyncAt),
    lastRemoteSyncAt: shOpt(raw.runners.schedule.lastRemoteSyncAt),
    lastAutoCheckAt: shOpt(raw.runners.schedule.lastAutoCheckAt),
    lastAutoTriggeredAt: shOpt(raw.runners.schedule.lastAutoTriggeredAt),
    lastDailyPlanCheckAt: shOpt(raw.runners.schedule.lastDailyPlanCheckAt ?? null),
    lastDailyPlanTriggeredAt: shOpt(raw.runners.schedule.lastDailyPlanTriggeredAt ?? null),
  };

  return {
    ...raw,
    topics: {
      roots: shiftTreeNodes(raw.topics.roots, deltaMs),
      flat: raw.topics.flat.map((t) => ({
        ...t,
        createdAt: sh(t.createdAt),
        lastActiveAt: t.lastActiveAt != null ? sh(t.lastActiveAt) : null,
      })),
    },
    topicDetails,
    topicProgress,
    sessions: raw.sessions.map((s) => ({
      ...s,
      startedAt: sh(s.startedAt),
      lastActiveAt: sh(s.lastActiveAt),
      annotations: s.annotations.map((a) => ({ ...a, createdAt: sh(a.createdAt) })),
      turns: s.turns.map((t) => ({
        ...t,
        startedAt: sh(t.startedAt),
        endedAt: shOpt(t.endedAt),
      })),
    })),
    stalledTopics: raw.stalledTopics.map((st) => ({
      ...st,
      lastActiveAt: sh(st.lastActiveAt),
    })),
    insights: raw.insights.map((ins) => ({
      ...ins,
      periodStart: sh(ins.periodStart),
      periodEnd: sh(ins.periodEnd),
      createdAt: sh(ins.createdAt),
    })),
    sources: {
      ...raw.sources,
      dbSources: raw.sources.dbSources.map((src) => ({ ...src, lastSyncedAt: shOpt(src.lastSyncedAt) })),
      schedule: shiftedSchedule,
      syncState: raw.sources.syncState
        ? {
            ...raw.sources.syncState,
            startedAt: shOpt(raw.sources.syncState.startedAt),
            finishedAt: shOpt(raw.sources.syncState.finishedAt),
          }
        : undefined,
    },
    runners: {
      ...raw.runners,
      schedule: shiftedSchedule,
      syncState: {
        ...raw.runners.syncState,
        startedAt: shOpt(raw.runners.syncState.startedAt),
        finishedAt: shOpt(raw.runners.syncState.finishedAt),
      },
    },
    runs: raw.runs.map((r) => ({ ...r, createdAt: sh(r.createdAt) })),
    annualSummary: raw.annualSummary
      ? (() => {
          const orig = raw.annualSummary!;
          const targetYear = new Date().getFullYear();
          const curMonth = new Date().getMonth() + 1;
          const origPeakMonth = orig.peakMonth?.month ?? curMonth;
          const activeMonths = orig.byMonth.filter((m) => m.focusTimeMs > 0 || m.sessions > 0);
          const maxActiveMonth = activeMonths.length > 0 ? Math.max(...activeMonths.map((m) => m.month)) : origPeakMonth;
          const monthDelta = curMonth - maxActiveMonth;
          const nextMonths = Array.from({ length: 12 }, (_, i) => ({
            month: i + 1,
            focusTimeMs: 0,
            sessions: 0,
            topName: null as string | null,
          }));
          for (const m of orig.byMonth) {
            if (m.focusTimeMs <= 0 && m.sessions <= 0) continue;
            const shiftedM = Math.max(1, Math.min(12, m.month + monthDelta));
            const dst = nextMonths[shiftedM - 1]!;
            dst.focusTimeMs += m.focusTimeMs;
            dst.sessions += m.sessions;
            if (!dst.topName && m.topName) dst.topName = m.topName;
          }
          let nextPeakMonth: { month: number; focusTimeMs: number } | null = null;
          for (const m of nextMonths) {
            if (m.focusTimeMs <= 0 && m.sessions <= 0) continue;
            if (!nextPeakMonth || m.focusTimeMs > nextPeakMonth.focusTimeMs) {
              nextPeakMonth = { month: m.month, focusTimeMs: m.focusTimeMs };
            }
          }
          return {
            ...orig,
            year: targetYear,
            from: new Date(targetYear, 0, 1).getTime(),
            to: new Date(targetYear + 1, 0, 1).getTime(),
            availableYears: [targetYear],
            byMonth: nextMonths,
            peakMonth: nextPeakMonth,
            peakDay: orig.peakDay ? { ...orig.peakDay, date: shYmd(orig.peakDay.date) } : null,
            latestNight: orig.latestNight ? { ...orig.latestNight, date: shYmd(orig.latestNight.date) } : null,
          };
        })()
      : undefined,
  };
}

async function getDataset(lang: 'zh' | 'en'): Promise<StaticLocaleDataset> {
  const bundle = await loadBundle();
  const visitorTodayStart = startOfLocalDay(Date.now());
  const todayKey = formatLocalDate(visitorTodayStart);
  const cacheKey = `${lang}:${todayKey}`;
  const cached = shiftedCache.get(cacheKey);
  if (cached) return cached;

  const deltaMs = visitorTodayStart - bundle.anchorDayStartMs;
  const dayDiff = Math.round(deltaMs / DAY_MS);
  const shifted = shiftLocaleDataset(lang === 'zh' ? bundle.zh : bundle.en, deltaMs, dayDiff);
  shiftedCache.clear();
  shiftedCache.set(cacheKey, shifted);
  return shifted;
}

function pct(part: number, total: number): number {
  return total === 0 ? 0 : Math.round((part / total) * 1000) / 10;
}

function repoGroupKey(s: StaticSessionRecord): { key: string | null; label: string } {
  const raw = s.repoUrl || s.project || s.cwd;
  if (isUnknownRepo(raw)) return { key: null, label: '(no project)' };
  const name = shortProject(raw);
  return { key: name, label: name };
}

interface HumanActionPoint {
  at: number;
  session: StaticSessionRecord;
}

function computeFocusWindow(
  sessions: StaticSessionRecord[],
  fromMs: number,
  toMs: number,
  gapMin: number,
): {
  totalFocusMs: number;
  actionsCount: number;
  bySession: Map<string, number>;
  byDay: Map<string, number>;
  byHour: number[];
} {
  const gapMs = Math.max(1, gapMin) * 60_000;
  const actions: HumanActionPoint[] = [];
  for (const s of sessions) {
    for (const t of s.turns) {
      if (!t.own || t.initiator !== 'human') continue;
      if (t.startedAt >= fromMs && t.startedAt < toMs) {
        actions.push({ at: t.startedAt, session: s });
      }
      if (t.status === 'interrupted' && t.endedAt !== null && t.endedAt >= fromMs && t.endedAt < toMs) {
        actions.push({ at: t.endedAt, session: s });
      }
    }
  }
  actions.sort((a, b) => a.at - b.at);

  let totalFocusMs = 0;
  const bySession = new Map<string, number>();
  const byDay = new Map<string, number>();
  const byHour = Array.from({ length: 24 }, () => 0);

  for (let i = 1; i < actions.length; i += 1) {
    const prev = actions[i - 1]!;
    const cur = actions[i]!;
    const diff = cur.at - prev.at;
    if (diff >= 0 && diff <= gapMs) {
      totalFocusMs += diff;
      bySession.set(cur.session.id, (bySession.get(cur.session.id) ?? 0) + diff);
      const day = formatLocalDate(cur.at);
      byDay.set(day, (byDay.get(day) ?? 0) + diff);
      const hr = new Date(cur.at).getHours();
      byHour[hr] = (byHour[hr] ?? 0) + diff;
    }
  }

  return { totalFocusMs, actionsCount: actions.length, bySession, byDay, byHour };
}

function listDaysBetween(fromMs: number, toMs: number): string[] {
  const days: string[] = [];
  let cur = startOfLocalDay(fromMs);
  const limit = Math.min(toMs, cur + 400 * DAY_MS);
  while (cur < limit) {
    days.push(formatLocalDate(cur));
    const d = new Date(cur);
    d.setDate(d.getDate() + 1);
    cur = d.getTime();
  }
  return days;
}

function handleOverview(ds: StaticLocaleDataset, qs: URLSearchParams, lang: 'zh' | 'en'): OverviewResponse {
  const tz = qs.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rawFrom = qs.get('from') ?? '0';
  const toMs = Number(qs.get('to')) || Date.now();
  const gap = Number(qs.get('gap')) || 10;
  const groupBy: 'topic' | 'repo' = qs.get('groupBy') === 'repo' ? 'repo' : 'topic';
  const agentFilter = qs.get('agent') || undefined;
  const compact = qs.get('compact') === '1' || qs.get('compact') === 'true';

  const filteredSessions = agentFilter ? ds.sessions.filter((s) => s.agent === agentFilter) : ds.sessions;
  let fromMs: number;
  if (rawFrom === 'all') {
    let earliest = toMs - 90 * DAY_MS;
    for (const s of filteredSessions) {
      if (s.startedAt < earliest) earliest = s.startedAt;
    }
    fromMs = startOfLocalDay(earliest);
  } else {
    fromMs = Number(rawFrom) || 0;
  }

  const focus = computeFocusWindow(filteredSessions, fromMs, toMs, gap);

  let totalTurns = 0;
  let totalHumanInputs = 0;
  let totalAgentMs = 0;
  let totalUncappedMs = 0;
  const activeSessions: StaticSessionRecord[] = [];
  const activeHostsSet = new Set<string>();
  const byDayTurns = new Map<string, { agentTimeMs: number; humanInputs: number; turns: number }>();
  const byHourInputs = Array.from({ length: 24 }, () => 0);
  const byAgentMap = new Map<string, { sessions: number; turns: number; focusTimeMs: number }>();

  let pureThinkingCount = 0;
  let unlinkedInWindow = 0;

  const groupMap = new Map<
    string,
    { id: string | null; name: string; focusTimeMs: number; agentTimeMs: number; sessions: Set<string>; turns: number; humanInputs: number }
  >();
  const addGroup = (
    key: string,
    id: string | null,
    name: string,
    sessionId: string,
    focusMs: number,
    agentMs: number,
    turns: number,
    humanInputs: number,
  ) => {
    let g = groupMap.get(key);
    if (!g) {
      g = { id, name, focusTimeMs: 0, agentTimeMs: 0, sessions: new Set(), turns: 0, humanInputs: 0 };
      groupMap.set(key, g);
    }
    g.sessions.add(sessionId);
    g.focusTimeMs += focusMs;
    g.agentTimeMs += agentMs;
    g.turns += turns;
    g.humanInputs += humanInputs;
  };

  for (const s of filteredSessions) {
    const winTurns = s.turns.filter((t) => t.own && t.startedAt >= fromMs && t.startedAt < toMs);
    if (winTurns.length === 0) continue;
    activeSessions.push(s);
    activeHostsSet.add(s.host);
    if (!s.hasFileEdit) pureThinkingCount += 1;
    if (s.topicLinks.length === 0) unlinkedInWindow += 1;

    let sAgentMs = 0;
    let sHuman = 0;
    for (const t of winTurns) {
      totalTurns += 1;
      sAgentMs += t.agentTimeMs;
      totalAgentMs += t.agentTimeMs;
      totalUncappedMs += t.endedAt !== null ? Math.max(0, t.endedAt - t.startedAt) : t.agentTimeMs;
      const day = formatLocalDate(t.startedAt);
      const dayCell = byDayTurns.get(day) ?? { agentTimeMs: 0, humanInputs: 0, turns: 0 };
      dayCell.turns += 1;
      dayCell.agentTimeMs += t.agentTimeMs;
      if (t.initiator === 'human') {
        totalHumanInputs += 1;
        sHuman += 1;
        dayCell.humanInputs += 1;
        const hr = new Date(t.startedAt).getHours();
        byHourInputs[hr] = (byHourInputs[hr] ?? 0) + 1;
      }
      byDayTurns.set(day, dayCell);
    }

    const sFocusMs = focus.bySession.get(s.id) ?? 0;
    const ag = byAgentMap.get(s.agent) ?? { sessions: 0, turns: 0, focusTimeMs: 0 };
    ag.sessions += 1;
    ag.turns += winTurns.length;
    ag.focusTimeMs += sFocusMs;
    byAgentMap.set(s.agent, ag);

    if (groupBy === 'repo') {
      const rk = repoGroupKey(s);
      addGroup(rk.key ?? '__none__', rk.key, rk.label, s.id, sFocusMs, sAgentMs, winTurns.length, sHuman);
    } else if (s.topicLinks.length === 0) {
      if (s.topicsReviewed) {
        addGroup(
          '__adhoc__',
          '__adhoc__',
          lang === 'zh' ? '临时对话' : 'Ad-hoc',
          s.id,
          sFocusMs,
          sAgentMs,
          winTurns.length,
          sHuman,
        );
      } else {
        addGroup(
          '__unclassified__',
          null,
          lang === 'zh' ? '待归类' : 'Unclassified',
          s.id,
          sFocusMs,
          sAgentMs,
          winTurns.length,
          sHuman,
        );
      }
    } else {
      const shareDiv = s.topicLinks.length;
      for (const link of s.topicLinks) {
        addGroup(
          link.topicId,
          link.topicId,
          link.topicName,
          s.id,
          sFocusMs / shareDiv,
          sAgentMs / shareDiv,
          winTurns.length / shareDiv,
          sHuman / shareDiv,
        );
      }
    }
  }

  const allDays = listDaysBetween(fromMs, toMs);
  const byDay = allDays.map((date) => {
    const cell = byDayTurns.get(date);
    return {
      date,
      focusTimeMs: Math.round(focus.byDay.get(date) ?? 0),
      agentTimeMs: Math.round(cell?.agentTimeMs ?? 0),
      humanInputs: cell?.humanInputs ?? 0,
      turns: cell?.turns ?? 0,
    };
  });

  const byHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    focusTimeMs: Math.round(focus.byHour[hour] ?? 0),
    humanInputs: byHourInputs[hour] ?? 0,
  }));

  const byAgent = [...byAgentMap.entries()]
    .map(([agent, v]) => ({ agent, sessions: v.sessions, turns: v.turns }))
    .sort((a, b) => b.sessions - a.sessions);

  const totalAgentFocus = [...byAgentMap.values()].reduce((acc, v) => acc + v.focusTimeMs, 0);
  const totalAgentSess = [...byAgentMap.values()].reduce((acc, v) => acc + v.sessions, 0);
  const agentBreakdown: AgentBreakdownItem[] = [...byAgentMap.entries()]
    .map(([agent, v]) => ({
      agent,
      sessions: v.sessions,
      turns: v.turns,
      focusTimeMs: Math.round(v.focusTimeMs),
      share:
        totalAgentFocus > 0
          ? Math.round((v.focusTimeMs / totalAgentFocus) * 100)
          : totalAgentSess > 0
            ? Math.round((v.sessions / totalAgentSess) * 100)
            : 0,
    }))
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.sessions - a.sessions);

  const groups: DashboardGroup[] = [...groupMap.values()]
    .map((g) => ({
      id: g.id,
      name: g.name,
      focusTimeMs: Math.round(g.focusTimeMs),
      focusShare: pct(g.focusTimeMs, focus.totalFocusMs),
      agentTimeMs: Math.round(g.agentTimeMs),
      sessions: g.sessions.size,
      turns: Math.round(g.turns),
      humanInputs: Math.round(g.humanInputs),
    }))
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.agentTimeMs - a.agentTimeMs);

  const unclassCounts = computeUnclassifiedCounts(filteredSessions, toMs);
  const fallbackHosts = new Set(filteredSessions.map((s) => s.host)).size;

  return {
    stats: {
      from: fromMs,
      to: toMs,
      timezone: tz,
      sessions: {
        main: activeSessions.length,
        subagent: ds.counts.subagentSessions,
        system: ds.counts.systemSessions,
      },
      turns: totalTurns,
      humanInputs: totalHumanInputs,
      agent: {
        timeMs: Math.round(totalAgentMs),
        maxIdleGapMinutes: 10,
        uncappedTimeMs: Math.round(totalUncappedMs),
      },
      focus: {
        timeMs: Math.round(focus.totalFocusMs),
        presenceGapMinutes: gap,
        actions: focus.actionsCount,
      },
      byDay,
      byHour,
      byAgent,
    },
    groupBy,
    validSessions: activeSessions.length,
    filteredNoiseSessions: ds.counts.filteredNoiseSessions,
    unclassifiedCount: unlinkedInWindow,
    totalUnclassifiedCount: compact ? unlinkedInWindow : unclassCounts.days7,
    activeHosts: activeHostsSet.size || fallbackHosts,
    agentBreakdown,
    pureThinking: {
      sessions: pureThinkingCount,
      totalMainSessions: activeSessions.length,
      ratio: pct(pureThinkingCount, activeSessions.length),
    },
    groups,
    stalledTopics: compact ? [] : ds.stalledTopics,
  };
}

function handleHeatmap(ds: StaticLocaleDataset, qs: URLSearchParams): HeatmapResponse {
  const weeks = Math.max(1, Math.min(52, Math.round(Number(qs.get('weeks')) || 12)));
  const gap = Number(qs.get('gap')) || 10;
  const tz = qs.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const agentFilter = qs.get('agent') || undefined;

  const todayStart = startOfLocalDay(Date.now());
  const todayYmd = formatLocalDate(todayStart);
  const thisMon = startOfLocalWeekMonday(todayStart);
  const monYmd = formatLocalDate(thisMon);
  const startYmd = addYmdDays(monYmd, -(weeks - 1) * 7);
  const endInclusiveYmd = addYmdDays(monYmd, 6);

  const [sy, sm, sd] = startYmd.split('-').map(Number);
  const fromMs = new Date(sy!, sm! - 1, sd!).getTime();
  const [ey, em, ed] = addYmdDays(endInclusiveYmd, 1).split('-').map(Number);
  const toMs = new Date(ey!, em! - 1, ed!).getTime();

  const sessions = agentFilter ? ds.sessions.filter((s) => s.agent === agentFilter) : ds.sessions;
  const focus = computeFocusWindow(sessions, fromMs, toMs, gap);

  const dayMeta = new Map<string, { sessionIds: Set<string>; turns: number; humanInputs: number }>();
  for (const s of sessions) {
    for (const t of s.turns) {
      if (!t.own || t.startedAt < fromMs || t.startedAt >= toMs) continue;
      const d = formatLocalDate(t.startedAt);
      let cell = dayMeta.get(d);
      if (!cell) {
        cell = { sessionIds: new Set(), turns: 0, humanInputs: 0 };
        dayMeta.set(d, cell);
      }
      cell.sessionIds.add(s.id);
      cell.turns += 1;
      if (t.initiator === 'human') cell.humanInputs += 1;
    }
  }

  const totalDays = weeks * 7;
  const rawDays: { date: string; focusTimeMs: number; sessions: number; turns: number; humanInputs: number; future: boolean }[] = [];
  for (let i = 0; i < totalDays; i += 1) {
    const date = addYmdDays(startYmd, i);
    const meta = dayMeta.get(date);
    rawDays.push({
      date,
      focusTimeMs: Math.round(focus.byDay.get(date) ?? 0),
      sessions: meta?.sessionIds.size ?? 0,
      turns: meta?.turns ?? 0,
      humanInputs: meta?.humanInputs ?? 0,
      future: date > todayYmd,
    });
  }

  const nonZero = rawDays
    .filter((d) => !d.future && (d.focusTimeMs > 0 || d.turns > 0))
    .map((d) => d.focusTimeMs || d.turns * 120_000)
    .sort((a, b) => a - b);
  const q1 = nonZero[Math.floor(nonZero.length * 0.25)] ?? 0;
  const q2 = nonZero[Math.floor(nonZero.length * 0.5)] ?? 0;
  const q3 = nonZero[Math.floor(nonZero.length * 0.75)] ?? 0;

  let activeDays = 0;
  const days: HeatmapDay[] = rawDays.map((d) => {
    if (d.future || (d.focusTimeMs === 0 && d.turns === 0)) {
      return { ...d, level: 0 };
    }
    activeDays += 1;
    const score = d.focusTimeMs || d.turns * 120_000;
    const level: 1 | 2 | 3 | 4 = score <= q1 ? 1 : score <= q2 ? 2 : score <= q3 ? 3 : 4;
    return { ...d, level };
  });

  return {
    weeks,
    timezone: tz,
    fromDate: startYmd,
    toDate: endInclusiveYmd,
    activeDays,
    days,
  };
}

function handleTodayPulse(ds: StaticLocaleDataset, qs: URLSearchParams): TodayPulseResponse {
  const gap = Number(qs.get('gap')) || 10;
  const todayStart = startOfLocalDay(Date.now());
  const nextDay = new Date(todayStart);
  nextDay.setDate(nextDay.getDate() + 1);
  const todayEnd = nextDay.getTime();
  const todayDate = formatLocalDate(todayStart);

  const focus = computeFocusWindow(ds.sessions, todayStart, todayEnd, gap);

  const hourSessionSets = Array.from({ length: 24 }, () => new Set<string>());
  const hourTitles = Array.from({ length: 24 }, () => new Set<string>());
  const hourTurns = Array.from({ length: 24 }, () => 0);
  const todaySessionIds = new Set<string>();
  const todayHosts = new Set<string>();
  const todayAgentMap = new Map<Agent, { sessions: Set<string>; focusTimeMs: number }>();
  let todayTurns = 0;

  for (const s of ds.sessions) {
    const winTurns = s.turns.filter((t) => t.own && t.startedAt >= todayStart && t.startedAt < todayEnd);
    if (winTurns.length === 0) continue;
    todaySessionIds.add(s.id);
    todayHosts.add(s.host);
    const ag = todayAgentMap.get(s.agent) ?? { sessions: new Set(), focusTimeMs: 0 };
    ag.sessions.add(s.id);
    ag.focusTimeMs += focus.bySession.get(s.id) ?? 0;
    todayAgentMap.set(s.agent, ag);

    for (const t of winTurns) {
      todayTurns += 1;
      const hr = new Date(t.startedAt).getHours();
      hourTurns[hr] = (hourTurns[hr] ?? 0) + 1;
      hourSessionSets[hr]!.add(s.id);
      if (s.title) hourTitles[hr]!.add(s.title);
    }
  }

  const hours: TodayHourBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    sessions: hourSessionSets[hour]!.size,
    turns: hourTurns[hour] ?? 0,
    focusTimeMs: Math.round(focus.byHour[hour] ?? 0),
    titles: [...hourTitles[hour]!].slice(0, 4),
  }));

  const todayAgents = [...todayAgentMap.entries()]
    .map(([agent, v]) => ({ agent, sessions: v.sessions.size, focusTimeMs: Math.round(v.focusTimeMs) }))
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.sessions - a.sessions);

  return {
    todayDate,
    todayFocusTimeMs: Math.round(focus.totalFocusMs),
    todaySessions: todaySessionIds.size,
    todayTurns,
    todayHosts: [...todayHosts],
    todayAgents,
    hours,
    topicProgress: ds.topicProgress,
  };
}

function handleCalendar(ds: StaticLocaleDataset, qs: URLSearchParams): CalendarResponse {
  const rawView = qs.get('view');
  const view: 'day' | 'week' | 'month' = rawView === 'day' || rawView === 'month' ? rawView : 'week';
  const fromMs = Number(qs.get('from')) || startOfLocalWeekMonday(Date.now());
  const toMs = Number(qs.get('to')) || fromMs + 7 * DAY_MS;
  const gap = Number(qs.get('gap')) || 10;
  const tz = qs.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const groupBy: 'topic' | 'repo' = qs.get('groupBy') === 'repo' ? 'repo' : 'topic';
  const agentFilter = qs.get('agent') || undefined;

  const allReposSet = new Set<string>();
  const allAgentsSet = new Set<string>();
  for (const s of ds.sessions) {
    allAgentsSet.add(s.agent);
    const rk = repoGroupKey(s);
    if (rk.key) allReposSet.add(rk.key);
  }

  const filteredSessions = agentFilter ? ds.sessions.filter((s) => s.agent === agentFilter) : ds.sessions;
  const focus = computeFocusWindow(filteredSessions, fromMs, toMs, gap);

  const dayList = listDaysBetween(fromMs, toMs);
  const daySessMap = new Map<string, Set<string>>();
  const dayAgentMap = new Map<string, number>();

  const calSessions: CalendarSessionItem[] = [];
  const windowRepos = new Set<string>();
  let unclassifiedCount = 0;

  const topicMap = new Map<string, Topic>();
  for (const t of ds.topics.flat) topicMap.set(t.id, t);

  const topicSpanAcc = new Map<
    string,
    { topic: Topic; startedAt: number; lastActiveAt: number; sessionIds: Set<string>; agentTimeMs: number; focusTimeMs: number }
  >();
  const repoSpanAcc = new Map<
    string,
    { repoKey: string | null; name: string; startedAt: number; lastActiveAt: number; sessionIds: Set<string>; agentTimeMs: number; focusTimeMs: number }
  >();

  for (const s of filteredSessions) {
    const winTurns = s.turns.filter((t) => t.own && t.startedAt >= fromMs && t.startedAt < toMs);
    if (winTurns.length === 0) continue;

    let periodAgentMs = 0;
    let firstAt = winTurns[0]!.startedAt;
    let lastAt = winTurns[0]!.endedAt ?? winTurns[0]!.startedAt;
    for (const t of winTurns) {
      periodAgentMs += t.agentTimeMs;
      if (t.startedAt < firstAt) firstAt = t.startedAt;
      const end = t.endedAt ?? t.startedAt;
      if (end > lastAt) lastAt = end;
      const d = formatLocalDate(t.startedAt);
      let set = daySessMap.get(d);
      if (!set) {
        set = new Set();
        daySessMap.set(d, set);
      }
      set.add(s.id);
      dayAgentMap.set(d, (dayAgentMap.get(d) ?? 0) + t.agentTimeMs);
    }

    const sFocusMs = Math.round(focus.bySession.get(s.id) ?? 0);
    const startDate = formatLocalDate(firstAt);
    const endDate = formatLocalDate(lastAt);
    const rk = repoGroupKey(s);
    if (rk.key) windowRepos.add(rk.key);
    if (s.topicLinks.length === 0) unclassifiedCount += 1;

    calSessions.push({
      id: s.id,
      title: s.title,
      agent: s.agent,
      host: s.host,
      project: s.project,
      cwd: s.cwd,
      repoUrl: s.repoUrl,
      gitBranch: s.gitBranch,
      startedAt: s.startedAt,
      lastActiveAt: s.lastActiveAt,
      startDate,
      endDate,
      isMultiDay: startDate !== endDate,
      ownTurns: s.ownTurns,
      inheritedTurns: s.inheritedTurns,
      humanTurns: s.humanTurns,
      agentTimeMs: s.agentTimeMs,
      periodAgentTimeMs: Math.round(periodAgentMs),
      periodLastActiveAt: lastAt,
      periodTurns: winTurns.length,
      focusTimeMs: sFocusMs,
      firstInput: s.firstInput,
      lastConclusion: s.lastConclusion,
      lastStatus: s.lastStatus,
      summary: s.summary,
      outcome: s.outcome,
      topicLinks: s.topicLinks.map((l) => ({
        topicId: l.topicId,
        topicName: l.topicName,
        parentId: l.parentId,
        source: l.source,
        reason: l.reason,
      })),
      linkSource: s.linkSource,
      topicsReviewed: Boolean(s.topicsReviewed),
    });

    for (const l of s.topicLinks) {
      const topic = topicMap.get(l.topicId);
      if (!topic) continue;
      let acc = topicSpanAcc.get(topic.id);
      if (!acc) {
        acc = { topic, startedAt: firstAt, lastActiveAt: lastAt, sessionIds: new Set(), agentTimeMs: 0, focusTimeMs: 0 };
        topicSpanAcc.set(topic.id, acc);
      }
      if (firstAt < acc.startedAt) acc.startedAt = firstAt;
      if (lastAt > acc.lastActiveAt) acc.lastActiveAt = lastAt;
      acc.sessionIds.add(s.id);
      acc.agentTimeMs += periodAgentMs / s.topicLinks.length;
      acc.focusTimeMs += sFocusMs / s.topicLinks.length;
    }

    const rKey = rk.key ?? '__none__';
    let racc = repoSpanAcc.get(rKey);
    if (!racc) {
      racc = {
        repoKey: rk.key,
        name: rk.label,
        startedAt: firstAt,
        lastActiveAt: lastAt,
        sessionIds: new Set(),
        agentTimeMs: 0,
        focusTimeMs: 0,
      };
      repoSpanAcc.set(rKey, racc);
    }
    if (firstAt < racc.startedAt) racc.startedAt = firstAt;
    if (lastAt > racc.lastActiveAt) racc.lastActiveAt = lastAt;
    racc.sessionIds.add(s.id);
    racc.agentTimeMs += periodAgentMs;
    racc.focusTimeMs += sFocusMs;
  }

  calSessions.sort((a, b) => (b.periodLastActiveAt ?? b.lastActiveAt) - (a.periodLastActiveAt ?? a.lastActiveAt));

  const dayHeat: CalendarDayHeat[] = dayList.map((date) => ({
    date,
    sessionCount: daySessMap.get(date)?.size ?? 0,
    focusTimeMs: Math.round(focus.byDay.get(date) ?? 0),
    agentTimeMs: Math.round(dayAgentMap.get(date) ?? 0),
  }));

  const topicSpans: CalendarTopicSpan[] = [...topicSpanAcc.values()]
    .map((a) => {
      const sd = formatLocalDate(a.startedAt);
      const ed = formatLocalDate(a.lastActiveAt);
      return {
        topicId: a.topic.id,
        name: a.topic.name,
        parentId: a.topic.parentId,
        status: a.topic.status,
        startedAt: a.startedAt,
        lastActiveAt: a.lastActiveAt,
        startDate: sd,
        endDate: ed,
        isMultiDay: sd !== ed,
        sessionCount: a.sessionIds.size,
        agentTimeMs: Math.round(a.agentTimeMs),
        focusTimeMs: Math.round(a.focusTimeMs),
      };
    })
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.agentTimeMs - a.agentTimeMs);

  const repoSpans: CalendarRepoSpan[] = [...repoSpanAcc.values()]
    .map((a) => {
      const sd = formatLocalDate(a.startedAt);
      const ed = formatLocalDate(a.lastActiveAt);
      return {
        repoKey: a.repoKey,
        name: a.name,
        startedAt: a.startedAt,
        lastActiveAt: a.lastActiveAt,
        startDate: sd,
        endDate: ed,
        isMultiDay: sd !== ed,
        sessionCount: a.sessionIds.size,
        agentTimeMs: Math.round(a.agentTimeMs),
        focusTimeMs: Math.round(a.focusTimeMs),
      };
    })
    .sort((a, b) => b.focusTimeMs - a.focusTimeMs || b.agentTimeMs - a.agentTimeMs);

  return {
    view,
    from: fromMs,
    to: toMs,
    timezone: tz,
    groupBy,
    topics: ds.topics.flat,
    repos: [...windowRepos].sort(),
    allRepos: [...allReposSet].sort(),
    allAgents: [...allAgentsSet].sort(),
    unclassifiedCount,
    dayHeat,
    topicSpans,
    repoSpans,
    sessions: calSessions,
  };
}

function computeUnclassifiedCounts(sessions: StaticSessionRecord[], nowMs: number): UnclassifiedRangeCounts {
  const unlinked = sessions.filter((s) => s.topicLinks.length === 0 && !s.topicsReviewed);
  const cut7 = nowMs - 7 * DAY_MS;
  const cut30 = nowMs - 30 * DAY_MS;
  return {
    days7: unlinked.filter((s) => s.lastActiveAt >= cut7).length,
    days30: unlinked.filter((s) => s.lastActiveAt >= cut30).length,
    all: unlinked.length,
  };
}

function handleUnclassified(ds: StaticLocaleDataset, qs: URLSearchParams): UnclassifiedResponse {
  const toMs = Number(qs.get('to')) || Date.now();
  const isAll = qs.get('all') === '1' || qs.get('all') === 'true';
  const fromMs = isAll ? 0 : Number(qs.get('from')) || toMs - 7 * DAY_MS;
  const limit = Math.max(1, Math.min(500, Number(qs.get('limit')) || 80));
  const agentFilter = qs.get('agent') || undefined;

  const pool = agentFilter ? ds.sessions.filter((s) => s.agent === agentFilter) : ds.sessions;
  const counts = computeUnclassifiedCounts(pool, toMs);
  const matched = pool
    .filter((s) => s.topicLinks.length === 0 && !s.topicsReviewed && (isAll || (s.lastActiveAt >= fromMs && s.lastActiveAt <= toMs + DAY_MS)))
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt);

  const items: UnclassifiedSessionItem[] = matched.slice(0, limit).map((s) => ({
    id: s.id,
    title: s.title,
    agent: s.agent,
    host: s.host,
    project: s.project,
    gitBranch: s.gitBranch,
    startedAt: s.startedAt,
    lastActiveAt: s.lastActiveAt,
    ownTurns: s.ownTurns,
    humanTurns: s.humanTurns,
    agentTimeMs: s.agentTimeMs,
    firstInput: s.firstInput,
    lastConclusion: s.lastConclusion,
    lastStatus: s.lastStatus,
  }));

  return {
    total: matched.length,
    counts,
    updatedCounts: { days7: 0, days30: 0, all: 0 },
    pendingCounts: counts,
    sessions: items,
  };
}

function handleSessionRead(ds: StaticLocaleDataset, id: string, qs: URLSearchParams): SessionReadResponse {
  const s = ds.sessions.find((item) => item.id === id);
  if (!s) throw new Error(`Session not found: ${id}`);
  const rawMode = qs.get('mode');
  const mode: ReadMode =
    rawMode === 'human_only' || rawMode === 'full_progress' ? rawMode : 'dialogue';
  const startTurnId = qs.get('startTurnId');

  let turns = s.turns;
  if (startTurnId) {
    const idx = turns.findIndex((t) => t.id === startTurnId);
    if (idx >= 0) turns = turns.slice(idx);
  }
  const pageSize = 40;
  const sliced = turns.slice(0, pageSize);
  const nextTurnId = turns.length > pageSize ? turns[pageSize]!.id : null;

  return {
    mode,
    session: {
      id: s.id,
      agent: s.agent,
      host: s.host,
      kind: s.kind,
      title: s.title,
      project: s.project,
      gitBranch: s.gitBranch,
      topicsReviewed: Boolean(s.topicsReviewed),
    },
    turns: sliced.map((t) => {
      if (mode === 'human_only') {
        return {
          id: t.id,
          own: t.own,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
          initiator: t.initiator,
          status: t.status,
          input: t.input,
        };
      }
      if (mode === 'dialogue') {
        return {
          id: t.id,
          own: t.own,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
          initiator: t.initiator,
          status: t.status,
          input: t.input,
          conclusion: t.conclusion,
          tools: t.tools,
        };
      }
      return {
        id: t.id,
        own: t.own,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        initiator: t.initiator,
        status: t.status,
        input: t.input,
        conclusion: t.conclusion,
        commentary: t.commentary,
        tools: t.tools,
      };
    }),
    nextTurnId,
    topicLinks: s.topicLinks.map((l) => ({
      id: l.id,
      topicId: l.topicId,
      topicName: l.topicName,
      source: l.source,
      reason: l.reason,
    })),
    annotations: s.annotations,
    modifiedFiles: s.modifiedFiles,
  };
}

function makeExcerpt(text: string, qLower: string): string {
  const idx = text.toLowerCase().indexOf(qLower);
  if (idx < 0) return text.slice(0, 140);
  const start = Math.max(0, idx - 32);
  const end = Math.min(text.length, idx + qLower.length + 96);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function handleSearch(ds: StaticLocaleDataset, qs: URLSearchParams): { query: string; hits: SearchHit[] } {
  const query = (qs.get('q') ?? '').trim();
  const limit = Math.max(1, Math.min(50, Number(qs.get('limit')) || 25));
  if (!query) return { query, hits: [] };
  const qLower = query.toLowerCase();
  const hits: SearchHit[] = [];

  for (const t of ds.topics.flat) {
    if (t.name.toLowerCase().includes(qLower)) {
      hits.push({
        kind: 'topic',
        topicId: t.id,
        sessionId: null,
        turnId: null,
        title: t.name,
        project: null,
        agent: null,
        host: null,
        timestamp: t.createdAt,
        matchedIn: 'topic',
        excerpt: t.name,
      });
    }
  }

  for (const s of ds.sessions) {
    if (hits.length >= limit) break;
    const fields: [string, string | null][] = [
      ['title', s.title],
      ['summary', s.summary],
      ['project', s.project],
      ['input', s.firstInput],
    ];
    let matchedSession = false;
    for (const [field, val] of fields) {
      if (val && val.toLowerCase().includes(qLower)) {
        hits.push({
          kind: 'session',
          topicId: s.topicLinks[0]?.topicId ?? null,
          sessionId: s.id,
          turnId: null,
          title: s.title,
          project: s.project,
          agent: s.agent,
          host: s.host,
          timestamp: s.lastActiveAt,
          matchedIn: field,
          excerpt: makeExcerpt(val, qLower),
        });
        matchedSession = true;
        break;
      }
    }
    if (matchedSession || hits.length >= limit) continue;

    for (const turn of s.turns) {
      const turnText =
        turn.input && turn.input.toLowerCase().includes(qLower)
          ? { field: 'input', text: turn.input }
          : turn.conclusion && turn.conclusion.toLowerCase().includes(qLower)
            ? { field: 'conclusion', text: turn.conclusion }
            : null;
      if (turnText) {
        hits.push({
          kind: 'turn',
          topicId: s.topicLinks[0]?.topicId ?? null,
          sessionId: s.id,
          turnId: turn.id,
          title: s.title,
          project: s.project,
          agent: s.agent,
          host: s.host,
          timestamp: turn.startedAt,
          matchedIn: turnText.field,
          excerpt: makeExcerpt(turnText.text, qLower),
        });
        break;
      }
    }
  }

  return { query, hits: hits.slice(0, limit) };
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  if (!init?.body || typeof init.body !== 'string') return {};
  try {
    return JSON.parse(init.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function staticDemoRequest<T>(
  rawUrl: string,
  init: RequestInit | undefined,
  lang: 'zh' | 'en',
): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const parsed = new URL(rawUrl, 'http://idid.local');
  const pathname = parsed.pathname;
  const qs = parsed.searchParams;

  // Read-only POST previews permitted in Demo mode
  if (method === 'POST' && pathname === '/api/redact/preview') {
    const body = parseJsonBody(init);
    const text = typeof body.text === 'string' ? body.text : '';
    const redacted = redactLocal(text);
    return { redacted, changed: redacted !== text } as T;
  }

  if (method === 'POST' && pathname === '/api/sync') {
    return {
      ok: true,
      skipped: true,
      demoMode: true,
      durationMs: 0,
      addedSessions: 0,
      logs: [
        lang === 'zh'
          ? '在线演示基于内置合成数据运行。本机运行 npx useidid 即可同步你自己的对话。'
          : 'Online demo runs on built-in synthetic data. Run "npx useidid" locally to sync your own sessions.',
      ],
    } as T;
  }

  const pluginRunMatch = /^\/api\/plugins\/([^/]+)\/run$/.exec(pathname);
  if (method === 'POST' && pluginRunMatch) {
    const ds = await getDataset(lang);
    const pluginId = decodeURIComponent(pluginRunMatch[1]!);
    const plugin = ds.plugins.find((p) => p.id === pluginId) ?? ds.plugins[0];
    if (!plugin) throw new Error(`Unknown plugin: ${pluginId}`);
    const body = parseJsonBody(init);
    const isEn = (body.lang === 'en' || body.lang === 'zh' ? body.lang : lang) === 'en';
    const prompt = [
      isEn
        ? `Use the connected idid MCP tools to run "${plugin.name}" following these instructions:`
        : `请使用已接入的 idid MCP 工具，严格按以下分析说明执行「${plugin.name}」：`,
      '',
      '---',
      plugin.body,
    ].join('\n');
    return {
      pluginId: plugin.id,
      name: plugin.name,
      prompt,
      mcpCommand: 'npx -y useidid mcp',
    } as T;
  }

  // Block all other writes with the standard Demo read-only message
  if (method !== 'GET') {
    throw demoReadOnlyError(lang);
  }

  const ds = await getDataset(lang);

  if (pathname === '/api/overview') return handleOverview(ds, qs, lang) as T;
  if (pathname === '/api/annual-summary') {
    const requestedYear = qs.get('year') ? Number(qs.get('year')) : new Date().getFullYear();
    const includeOverview = qs.get('includeOverview') === '1' || qs.get('includeOverview') === 'true';
    const attachOverview = <R extends { from: number; to: number; groupBy: 'topic' | 'repo' }>(res: R) => {
      if (!includeOverview) return res;
      const ovQs = new URLSearchParams(qs);
      ovQs.set('from', String(res.from));
      ovQs.set('to', String(res.to));
      ovQs.set('groupBy', qs.get('groupBy') === 'repo' ? 'repo' : res.groupBy);
      ovQs.set('compact', '1');
      return { ...res, overview: handleOverview(ds, ovQs, lang) };
    };
    const base = ds.annualSummary;
    if (base && requestedYear === base.year) return attachOverview(base) as T;
    const y = Number.isInteger(requestedYear) ? requestedYear : new Date().getFullYear();
    return attachOverview({
      year: y,
      from: new Date(y, 0, 1).getTime(),
      to: new Date(y + 1, 0, 1).getTime(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      groupBy: qs.get('groupBy') === 'repo' ? 'repo' : 'topic',
      availableYears: base?.availableYears ?? [new Date().getFullYear()],
      focusTimeMs: 0,
      agentTimeMs: 0,
      agentWorkdays: 0,
      sessions: 0,
      activeDays: 0,
      activeHosts: 0,
      totalTokens: 0,
      pureThinkingRatio: 0,
      byMonth: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, focusTimeMs: 0, sessions: 0, topName: null })),
      peakMonth: null,
      peakDay: null,
      longestStreakDays: 0,
      latestNight: null,
      persona: {
        id: 'steady_shipper',
        zhTitle: '稳健交付者',
        enTitle: 'Steady Shipper',
        zhReason: '节奏稳健，持续推进每条主线',
        enReason: 'Steady cadence across core workstreams',
      },
      topGroups: [],
      agentBreakdown: [],
    }) as T;
  }
  if (pathname === '/api/stats/heatmap') return handleHeatmap(ds, qs) as T;
  if (pathname === '/api/today-pulse') return handleTodayPulse(ds, qs) as T;
  if (pathname === '/api/calendar') return handleCalendar(ds, qs) as T;
  if (pathname === '/api/unclassified') return handleUnclassified(ds, qs) as T;
  if (pathname === '/api/topics') return ds.topics as T;

  const topicMatch = /^\/api\/topics\/([^/]+)$/.exec(pathname);
  if (topicMatch) {
    const id = decodeURIComponent(topicMatch[1]!);
    const detail = ds.topicDetails[id];
    if (!detail) throw new Error(`Topic not found: ${id}`);
    return detail as T;
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionMatch) {
    const id = decodeURIComponent(sessionMatch[1]!);
    return handleSessionRead(ds, id, qs) as T;
  }

  if (pathname === '/api/search') return handleSearch(ds, qs) as T;

  if (pathname === '/api/insights') {
    const kind = qs.get('kind');
    const items = kind ? ds.insights.filter((i) => i.kind === kind) : ds.insights;
    return { insights: items } as T;
  }

  if (pathname === '/api/plugins') return { plugins: ds.plugins } as T;
  if (pathname === '/api/runners') return ds.runners as T;

  const modelsMatch = /^\/api\/runners\/([^/]+)\/models$/.exec(pathname);
  if (modelsMatch) {
    const id = decodeURIComponent(modelsMatch[1]!);
    return (
      ds.runnerModels[id] ?? {
        runnerId: id,
        models: [],
        loading: false,
        cached: true,
      }
    ) as T;
  }

  if (pathname === '/api/jobs') return { jobs: [] } as T;

  if (pathname === '/api/runs') {
    const limit = Math.max(1, Math.min(100, Number(qs.get('limit')) || 20));
    return { runs: ds.runs.slice(0, limit) } as T;
  }

  if (pathname === '/api/sources') return ds.sources as T;

  if (pathname === '/api/update/status') {
    return {
      currentVersion: ds.sources.version ?? '0.2.8',
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: null,
      publishedAt: null,
      isDesktop: false,
      installKind: 'cli',
      canAutoApply: false,
      blockedReason: null,
      asset: null,
      updateCheckEnabled: true,
      checkedAt: null,
      checkError: null,
      demoMode: true,
      progress: { stage: 'idle', downloadedBytes: 0, totalBytes: 0, percent: 0, error: null },
    } as T;
  }

  throw new Error(`Unsupported static demo endpoint: ${method} ${pathname}`);
}
