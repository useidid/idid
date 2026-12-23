import { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Clock, Inbox, RefreshCw, X } from 'lucide-react';
import {
  ADHOC_GROUP_ID,
  api,
  assignDistinctSlots,
  colorSlot,
  formatLocalDate,
  formatLocalTime,
  sessionDisplayTitle,
  startOfLocalDay,
  startOfLocalWeekMonday,
  stripMarkdown,
} from '../api.ts';
import type {
  CalendarSessionItem,
  InsightItem,
  OverviewResponse,
  ScopeFilter,
  SyncProgressState,
  TodayPulseResponse,
  Topic,
  UnclassifiedRangeCounts,
  UnclassifiedSessionItem,
} from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentBadge, AgentMark, TopicGlyph, getAgentMeta } from './AgentBadge.tsx';
import { parseDailyPlanStats } from './DailyPlanDrawer.tsx';

const TODAY_VIEW_KEY = 'idid_today_view_v1';
const ONBOARDING_DISMISSED_KEY = 'idid_onboarding_3step_dismissed_v1';

type TodayViewMode = 'timeline' | 'topic';

function loadTodayView(): TodayViewMode {
  try {
    const saved = localStorage.getItem(TODAY_VIEW_KEY);
    if (saved === 'timeline' || saved === 'topic') return saved;
  } catch {
    // ignore
  }
  return 'timeline';
}

interface TodayPageProps {
  gap: number;
  workScope?: ScopeFilter;
  refreshKey: number;
  flatTopics: Topic[];
  demoMode?: boolean;
  totalSessions?: number | null;
  classifiedSessions?: number | null;
  syncState?: SyncProgressState | null;
  todayPlan?: InsightItem | null;
  onOpenDailyPlan?: () => void;
  onOpenTopics?: () => void;
  onSyncNow?: () => void;
  onOpenSettings?: () => void;
  onOpenCalendar?: () => void;
  onOpenReports?: () => void;
  onOpenInsights?: () => void;
  onOpenSession: (sessionId: string) => void;
  onSelectTopic: (topicId: string) => void;
  onOpenReviewYesterday: () => void;
  onOpenWeekInReview: () => void;
  onFilterAgentInReview: (agent: string) => void;
  onRequestClassify: (opts: {
    from?: string;
    to?: string;
    rangeLabel?: string;
    initialRange?: '7d' | '30d' | 'all';
  }) => void;
  onRequestProgress: (opts: { topicId: string; topicName: string; hasManualProgress?: boolean }) => void;
  onTopicChanged: () => void;
  onToast: (msg: string) => void;
}

export function TodayPage({
  gap,
  workScope = 'all',
  refreshKey,
  flatTopics,
  demoMode = false,
  totalSessions = null,
  classifiedSessions = null,
  syncState = null,
  todayPlan = null,
  onOpenDailyPlan,
  onOpenTopics,
  onSyncNow,
  onOpenSettings,
  onOpenCalendar,
  onOpenReports,
  onOpenInsights,
  onOpenSession,
  onSelectTopic,
  onOpenReviewYesterday,
  onOpenWeekInReview,
  onFilterAgentInReview,
  onRequestClassify,
  onRequestProgress,
  onTopicChanged,
  onToast,
}: TodayPageProps) {
  const { bi, fmtDuration, fmtMonthDay, fmtTodayHeading, stalledReasonLabel, statusLabel } = useI18n();
  const [viewMode, setViewMode] = useState<TodayViewMode>(loadTodayView);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [pulse, setPulse] = useState<TodayPulseResponse | null>(null);
  const [unclassTotal, setUnclassTotal] = useState(0);
  const [updatedDays7, setUpdatedDays7] = useState(0);
  const [unclassCounts, setUnclassCounts] = useState<UnclassifiedRangeCounts>({ days7: 0, days30: 0, all: 0 });
  const [unclassList, setUnclassList] = useState<UnclassifiedSessionItem[]>([]);
  const [todaySessions, setTodaySessions] = useState<CalendarSessionItem[]>([]);
  const [expandUnclass, setExpandUnclass] = useState(false);
  const [loadingMoreUnclass, setLoadingMoreUnclass] = useState(false);
  const [expandedTopics, setExpandedTopics] = useState<Record<string, boolean>>({});
  const [hoverHour, setHoverHour] = useState<number | null>(null);
  const [busyStalledId, setBusyStalledId] = useState<string | null>(null);
  const [hiddenStalledIds, setHiddenStalledIds] = useState<Set<string>>(() => new Set());
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [loading, setLoading] = useState(true);

  const switchViewMode = (next: TodayViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(TODAY_VIEW_KEY, next);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const now = Date.now();
    const todayStart = startOfLocalDay(now);
    const todayEnd = todayStart + 86_400_000;
    const weekStart = startOfLocalWeekMonday(now);
    const weekEnd = weekStart + 7 * 86_400_000;

    Promise.all([
      api.overview({ from: weekStart, to: weekEnd, gap, groupBy: 'topic', scope: workScope }),
      api.todayPulse(gap, undefined, workScope),
      api.unclassified({ days: 7, limit: 80 }),
      api.calendar({ view: 'day', from: todayStart, to: todayEnd, gap, groupBy: 'topic', scope: workScope }),
    ])
      .then(([ov, pl, unc, cal]) => {
        if (!alive) return;
        setOverview(ov);
        setPulse(pl);
        setUnclassTotal(unc.total);
        setUpdatedDays7(unc.updatedCounts?.days7 ?? 0);
        setUnclassCounts(unc.counts ?? { days7: unc.total, days30: unc.total, all: unc.total });
        setUnclassList(unc.sessions);
        setTodaySessions(cal.sessions);
        setHiddenStalledIds(new Set());
      })
      .catch((err: Error) => {
        if (alive) onToast(bi(`加载首页失败：${err.message}`, `Failed to load Today: ${err.message}`));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [gap, workScope, refreshKey, onToast, bi]);

  const todayLabel = fmtTodayHeading(Date.now());

  const formatTodaySessionDuration = (s: CalendarSessionItem): string => {
    const durMs = s.focusTimeMs > 0 ? s.focusTimeMs : (s.periodAgentTimeMs ?? 0);
    if (durMs >= 30_000) return fmtDuration(durMs);
    if (durMs > 0) return '<1m';
    if (s.periodTurns && s.periodTurns > 0) {
      return bi(`${s.periodTurns} 轮`, `${s.periodTurns}t`);
    }
    return '';
  };

  const triggerClassify = (initialRange: '7d' | '30d' | 'all' = '7d') => {
    const today = formatLocalDate(Date.now());
    const tomorrow = formatLocalDate(Date.now() + 86_400_000);
    if (initialRange === 'all') {
      onRequestClassify({ rangeLabel: bi('全部历史', 'All History'), initialRange: 'all' });
      return;
    }
    const days = initialRange === '30d' ? 30 : 7;
    const from = formatLocalDate(Date.now() - days * 86_400_000);
    onRequestClassify({
      from,
      to: tomorrow,
      rangeLabel: bi(`近 ${days} 天（${from} 至 ${today}）`, `Last ${days} days (${from} – ${today})`),
      initialRange,
    });
  };

  const handleToggleExpandUnclass = async () => {
    if (expandUnclass) {
      setExpandUnclass(false);
      return;
    }
    if (unclassTotal > unclassList.length && unclassList.length < 300) {
      setLoadingMoreUnclass(true);
      try {
        const res = await api.unclassified({ days: 7, limit: Math.min(unclassTotal, 300) });
        setUnclassTotal(res.total);
        setUpdatedDays7(res.updatedCounts?.days7 ?? updatedDays7);
        setUnclassCounts(res.counts ?? unclassCounts);
        setUnclassList(res.sessions);
      } catch (err) {
        onToast(bi(`加载更多待归类失败：${(err as Error).message}`, `Failed to load more: ${(err as Error).message}`));
      } finally {
        setLoadingMoreUnclass(false);
      }
    }
    setExpandUnclass(true);
  };

  const guardDemoWrite = (): boolean => {
    if (!demoMode) return false;
    onToast(
      bi(
        'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
        'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
      ),
    );
    return true;
  };

  const handleMarkStalledDone = async (topicId: string, name: string) => {
    if (guardDemoWrite()) return;
    setBusyStalledId(topicId);
    try {
      await api.updateTopic(topicId, { status: 'done' });
      setHiddenStalledIds((prev) => new Set(prev).add(topicId));
      onTopicChanged();
      onToast(bi(`已将「${name}」标为已完成`, `Marked "${name}" as Done`));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusyStalledId(null);
    }
  };

  const handleDismissStalled = async (topicId: string) => {
    if (guardDemoWrite()) return;
    setBusyStalledId(topicId);
    try {
      await api.dismissStalledTopic(topicId);
      setHiddenStalledIds((prev) => new Set(prev).add(topicId));
      onTopicChanged();
      onToast(bi('已暂不提醒，后续有新进展时会再次评估', 'Dismissed until new activity occurs'));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusyStalledId(null);
    }
  };

  // Resolve display L2 topic (promote L3 to L2 parent; keep L1 if direct)
  const resolveDisplayTopic = useMemo(() => {
    const topicById = new Map(flatTopics.map((t) => [t.id, t]));
    const topicDepth = (t: Topic): number => {
      let d = 1;
      let cur = t;
      const seen = new Set<string>([t.id]);
      while (cur.parentId && topicById.has(cur.parentId) && !seen.has(cur.parentId)) {
        seen.add(cur.parentId);
        cur = topicById.get(cur.parentId)!;
        d += 1;
      }
      return d;
    };
    return (s: CalendarSessionItem): Topic | null => {
      const link = s.topicLinks[0];
      if (!link) return null;
      const t = topicById.get(link.topicId);
      if (t) {
        if (topicDepth(t) >= 3 && t.parentId && topicById.has(t.parentId)) {
          return topicById.get(t.parentId)!;
        }
        return t;
      }
      return {
        id: link.topicId,
        parentId: link.parentId,
        name: link.topicName,
        status: 'active',
        source: link.source,
        createdAt: s.startedAt,
      };
    };
  }, [flatTopics]);

  // Strict Today Timeline: newest first by today's actual activity timestamp
  const timelineSessions = useMemo(() => {
    return [...todaySessions].sort(
      (a, b) => (b.periodLastActiveAt ?? b.lastActiveAt) - (a.periodLastActiveAt ?? a.lastActiveAt),
    );
  }, [todaySessions]);

  // Strict Today By-Topic: group today's classified sessions by L2 topic, and split unlinked into 待归类 vs 临时对话
  const { orderedGroups, todayPendingSessions, todayAdhocSessions } = useMemo(() => {
    const map = new Map<
      string,
      { topic: Topic; items: CalendarSessionItem[]; latestAt: number; todayDurMs: number; agents: Set<string> }
    >();
    const pending: CalendarSessionItem[] = [];
    const adhoc: CalendarSessionItem[] = [];
    for (const s of todaySessions) {
      const target = resolveDisplayTopic(s);
      if (!target) {
        if (s.topicsReviewed) adhoc.push(s);
        else pending.push(s);
        continue;
      }
      const activeAt = s.periodLastActiveAt ?? s.lastActiveAt;
      const durMs = s.focusTimeMs > 0 ? s.focusTimeMs : (s.periodAgentTimeMs ?? 0);
      const existing = map.get(target.id);
      if (existing) {
        existing.items.push(s);
        existing.latestAt = Math.max(existing.latestAt, activeAt);
        existing.todayDurMs += durMs;
        existing.agents.add(s.agent);
      } else {
        map.set(target.id, {
          topic: target,
          items: [s],
          latestAt: activeAt,
          todayDurMs: durMs,
          agents: new Set([s.agent]),
        });
      }
    }
    const byRecent = (a: CalendarSessionItem, b: CalendarSessionItem) =>
      (b.periodLastActiveAt ?? b.lastActiveAt) - (a.periodLastActiveAt ?? a.lastActiveAt);
    pending.sort(byRecent);
    adhoc.sort(byRecent);
    return {
      orderedGroups: [...map.values()].sort((a, b) => b.latestAt - a.latestAt),
      todayPendingSessions: pending,
      todayAdhocSessions: adhoc,
    };
  }, [todaySessions, resolveDisplayTopic]);

  // Top-3 7-day classified topic focus share + remainder ("Other") segment so the bar accounts for 100%
  const { top3Topics, otherShare } = useMemo(() => {
    if (!overview) {
      return {
        top3Topics: [] as { id: string; name: string; pct: number; exactPct: number; slot: number }[],
        otherShare: null as { pct: number; tooltip: string; count: number } | null,
      };
    }
    const nonEmpty = overview.groups
      .filter((g) => g.focusShare > 0 || g.sessions > 0)
      .sort((a, b) => b.focusShare - a.focusShare || b.sessions - a.sessions);
    const classified = nonEmpty.filter((g) => g.id !== null && g.id !== ADHOC_GROUP_ID).slice(0, 3);
    const slots = assignDistinctSlots(classified, (g) => g.id);
    const top = classified.map((g, idx) => ({
      id: g.id!,
      name: g.name,
      pct: Math.round(g.focusShare),
      exactPct: g.focusShare,
      slot: slots[idx]!,
    }));
    const pickedIds = new Set(top.map((g) => g.id));
    const rest = nonEmpty.filter((g) => !g.id || !pickedIds.has(g.id));
    const sumExact = top.reduce((acc, g) => acc + g.exactPct, 0);
    const otherPct = Math.max(0, Math.round(100 - sumExact));
    if (top.length > 0 && rest.length > 0 && otherPct > 0) {
      const restLabel = (g: (typeof rest)[number]) =>
        g.id === ADHOC_GROUP_ID
          ? bi('临时对话', 'Ad-hoc')
          : g.id === null
            ? bi('待归类', 'Unclassified')
            : g.name;
      const lines = rest
        .slice(0, 8)
        .map((g) => `${restLabel(g)} ${Math.round(g.focusShare)}%`)
        .join(' · ');
      const extraMore = rest.length > 8 ? bi(` 等 ${rest.length} 项`, ` (+${rest.length - 8} more)`) : '';
      return {
        top3Topics: top,
        otherShare: {
          pct: otherPct,
          count: rest.length,
          tooltip: `${bi('其他', 'Other')} ${otherPct}%：${lines}${extraMore}`,
        },
      };
    }
    return { top3Topics: top, otherShare: null };
  }, [overview, bi]);

  const maxHourWeight = useMemo(() => {
    if (!pulse) return 1;
    return Math.max(1, ...pulse.hours.map((h) => h.focusTimeMs || h.turns * 60_000 || h.sessions * 60_000));
  }, [pulse]);

  const activeHoverBucket = hoverHour !== null && pulse ? pulse.hours[hoverHour] ?? null : null;
  const shownUnclass = expandUnclass ? unclassList : unclassList.slice(0, 5);
  const progressMap = pulse?.topicProgress ?? {};
  const todayCount = todaySessions.length > 0 ? todaySessions.length : (pulse?.todaySessions ?? 0);
  const visibleStalled = (overview?.stalledTopics ?? []).filter((t) => !hiddenStalledIds.has(t.id));

  const copyHandoff = (text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => onToast(bi('已复制交接摘要', 'Handoff copied')))
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  const showOnboardingStrip =
    !demoMode &&
    !(syncState?.running && syncState.initial) &&
    totalSessions !== null &&
    totalSessions > 0 &&
    classifiedSessions === 0 &&
    !onboardingDismissed;

  const dismissOnboarding = () => {
    setOnboardingDismissed(true);
    try {
      localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      // ignore
    }
  };

  return (
    <div className="page-today">
      {/* Header + Restrained Rhythm Pulse Strip */}
      <header style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600, letterSpacing: '-0.025em', lineHeight: 1.2 }}>
              {bi('今天', 'Today')}
            </h1>
            <span className="num" style={{ fontSize: 13, color: 'var(--ink-3)' }}>
              {todayLabel}
            </span>
            {syncState?.running && !syncState.initial && (
              <span
                data-testid="today-bg-sync-indicator"
                title={
                  syncState.currentHost && syncState.currentAgent
                    ? `${syncState.currentHost} · ${getAgentMeta(syncState.currentAgent).name}`
                    : syncState.currentAgent
                      ? getAgentMeta(syncState.currentAgent).name
                      : syncState.currentHost ?? bi('正在同步对话', 'Syncing sessions')
                }
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 12,
                  color: 'var(--ink-3)',
                  marginLeft: 2,
                }}
              >
                <RefreshCw size={11.5} strokeWidth={1.7} className="spin" aria-hidden="true" />
                <span>{bi('同步中…', 'Syncing…')}</span>
              </span>
            )}
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <div className="mac-seg" role="tablist" aria-label={bi('今日视图切换', 'Today view mode')}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'timeline'}
                className={`mac-seg-btn ${viewMode === 'timeline' ? 'on' : ''}`}
                onClick={() => switchViewMode('timeline')}
              >
                {bi('时间线', 'Timeline')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'topic'}
                className={`mac-seg-btn ${viewMode === 'topic' ? 'on' : ''}`}
                onClick={() => switchViewMode('topic')}
              >
                {bi('按事情', 'By Topic')}
              </button>
            </div>
            {onOpenDailyPlan && (() => {
              const planStats = parseDailyPlanStats(todayPlan?.body);
              return (
                <button
                  type="button"
                  data-testid="today-daily-plan-btn"
                  className={`mac-btn plan-trigger ${todayPlan ? 'has-plan' : ''}`}
                  onClick={onOpenDailyPlan}
                >
                  {todayPlan && <span className="plan-btn-dot" />}
                  <span>{bi('今日计划', 'Daily Plan')}</span>
                  {todayPlan && planStats.total > 0 && (
                    <span className="plan-btn-cnt num">
                      {planStats.done}/{planStats.total}
                    </span>
                  )}
                </button>
              );
            })()}
            <button type="button" className="mac-btn" onClick={() => triggerClassify('7d')}>
              {bi('整理对话', 'Organize')}
            </button>
          </div>
        </div>

        {/* Minimalist Two-Column Rhythm Pulse Strip: Left = Today, Right = This Week */}
        {(overview || pulse) && (
          <div className="today-pulse-strip hair-b">
            {/* Left: Strictly Today (focus, sessions, today's hosts & agents, 24h micro-tick pulse) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
              <div className="num" style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                {todayCount > 0 ? (
                  <>
                    <span style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                      {bi('今日专注 ', 'Today ')}
                      <strong style={{ fontWeight: 600, color: 'var(--ink)' }}>
                        {fmtDuration(pulse?.todayFocusTimeMs ?? 0)}
                      </strong>
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                      · {bi(`${todayCount} 场`, `${todayCount} ${todayCount === 1 ? 'session' : 'sessions'}`)}
                    </span>
                    {pulse?.todayHosts && pulse.todayHosts.length > 0 && (
                      <span
                        style={{ fontSize: 12, color: 'var(--ink-3)' }}
                        title={pulse.todayHosts.join(', ')}
                      >
                        · {bi(`${pulse.todayHosts.length} 台机器`, `${pulse.todayHosts.length} ${pulse.todayHosts.length === 1 ? 'machine' : 'machines'}`)}
                      </span>
                    )}
                    {pulse?.todayAgents && pulse.todayAgents.length > 0 && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 2 }}>
                        {pulse.todayAgents.slice(0, 4).map((a) => (
                          <span
                            key={a.agent}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11.5, color: 'var(--ink-2)' }}
                            title={`${getAgentMeta(a.agent).name} · ${bi(`${a.sessions} 场`, `${a.sessions}s`)}`}
                          >
                            <AgentMark agent={a.agent} size={10.5} />
                            <span>{getAgentMeta(a.agent).short}</span>
                          </span>
                        ))}
                      </span>
                    )}
                  </>
                ) : (
                  <span style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                    {bi('今日暂无对话', 'Quiet today')}
                  </span>
                )}
              </div>

              {/* 24-hour ultra-thin micro-tick bar */}
              {pulse && (
                <div style={{ position: 'relative' }} onMouseLeave={() => setHoverHour(null)}>
                  <div className="pulse-24h" aria-label={bi('今日 24 小时活动分布', 'Today 24h activity')}>
                    {pulse.hours.map((h) => {
                      const active = h.sessions > 0 || h.turns > 0;
                      const weight = h.focusTimeMs || h.turns * 60_000 || h.sessions * 60_000;
                      const barHeight = active ? Math.max(6, Math.round((weight / maxHourWeight) * 18)) : 3;
                      const isHover = hoverHour === h.hour;
                      return (
                        <div
                          key={h.hour}
                          className="pulse-tick-col"
                          onMouseEnter={() => setHoverHour(h.hour)}
                        >
                          <span
                            className={`pulse-tick ${active ? 'active' : ''} ${isHover ? 'hover' : ''}`}
                            style={{ height: barHeight }}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="mono pulse-axis">
                    <span>00:00</span>
                    <span>06:00</span>
                    <span>12:00</span>
                    <span>18:00</span>
                    <span>24:00</span>
                  </div>
                  {activeHoverBucket && (
                    <div className="pulse-tooltip num">
                      <strong>{String(activeHoverBucket.hour).padStart(2, '0')}:00</strong>
                      {activeHoverBucket.sessions > 0 ? (
                        <>
                          <span>
                            {' '}
                            · {bi(`${activeHoverBucket.sessions} 场`, `${activeHoverBucket.sessions}s`)}
                            {activeHoverBucket.focusTimeMs > 0
                              ? ` · ${fmtDuration(activeHoverBucket.focusTimeMs)}`
                              : ''}
                          </span>
                          {activeHoverBucket.titles.length > 0 && (
                            <span style={{ color: 'var(--ink-2)' }}>
                              {' '}
                              — {stripMarkdown(activeHoverBucket.titles[0]).slice(0, 36)}
                            </span>
                          )}
                        </>
                      ) : (
                        <span style={{ color: 'var(--ink-3)' }}> · {bi('暂无对话', 'No activity')}</span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right: Explicitly "This Week" (focus time, machine count, Top-3 topic share bar, week agent filters) */}
            {overview && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, justifyContent: 'space-between' }}>
                <div className="num" style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                    {bi('本周重心 ', 'This Week ')}
                    <strong style={{ fontWeight: 600, color: 'var(--ink)' }}>
                      {fmtDuration(overview.stats.focus.timeMs)}
                    </strong>
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                    {bi(
                      `${overview.activeHosts} 台机器`,
                      `${overview.activeHosts} ${overview.activeHosts === 1 ? 'machine' : 'machines'}`,
                    )}
                  </span>
                </div>

                {top3Topics.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div
                      style={{
                        height: 4,
                        borderRadius: 999,
                        overflow: 'hidden',
                        display: 'flex',
                        gap: 2,
                        background: 'var(--seg-bg)',
                      }}
                    >
                      {top3Topics.map((seg) => (
                        <button
                          key={seg.id}
                          type="button"
                          className={`dot-${seg.slot}`}
                          style={{ width: `${Math.max(seg.pct, 6)}%`, height: '100%', cursor: 'pointer' }}
                          title={`${seg.name} ${seg.pct}%`}
                          onClick={() => onSelectTopic(seg.id)}
                        />
                      ))}
                      {otherShare && (
                        <button
                          key="other-remainder"
                          type="button"
                          className="dot-0"
                          style={{ width: `${Math.max(otherShare.pct, 4)}%`, height: '100%', cursor: 'pointer' }}
                          title={otherShare.tooltip}
                          onClick={onOpenWeekInReview}
                        />
                      )}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 12px', fontSize: 12, color: 'var(--ink-2)' }}>
                      {top3Topics.map((seg) => (
                        <button
                          key={seg.id}
                          type="button"
                          onClick={() => onSelectTopic(seg.id)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            cursor: 'pointer',
                            color: 'var(--ink-2)',
                          }}
                        >
                          <span className={`dot-${seg.slot}`} style={{ width: 5.5, height: 5.5, borderRadius: '50%' }} />
                          <span className="truncate" style={{ maxWidth: 110 }}>
                            {seg.name}
                          </span>
                          <span className="num" style={{ color: 'var(--ink-3)' }}>
                            {seg.pct}%
                          </span>
                        </button>
                      ))}
                      {otherShare && (
                        <button
                          key="other-legend"
                          type="button"
                          onClick={onOpenWeekInReview}
                          title={otherShare.tooltip}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            cursor: 'pointer',
                            color: 'var(--ink-3)',
                          }}
                        >
                          <span className="dot-0" style={{ width: 5.5, height: 5.5, borderRadius: '50%' }} />
                          <span>{bi('其他', 'Other')}</span>
                          <span className="num">{otherShare.pct}%</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                    {bi('归类后将在此呈现本周事情重心', 'Weekly topic focus appears after organizing')}
                  </div>
                )}

                {overview.agentBreakdown.length > 0 && (
                  <div
                    className="num"
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: '4px 9px',
                      fontSize: 12,
                      color: 'var(--ink-3)',
                    }}
                  >
                    {overview.agentBreakdown.map((a) => (
                      <button
                        key={a.agent}
                        type="button"
                        onClick={() => onFilterAgentInReview(a.agent)}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          cursor: 'pointer',
                          color: 'var(--ink-2)',
                          fontSize: 12,
                        }}
                        title={bi(`按 ${getAgentMeta(a.agent).name} 筛选日历`, `Filter Calendar by ${getAgentMeta(a.agent).name}`)}
                      >
                        <AgentBadge agent={a.agent} size={11} />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </header>

      {/* Gentle 3-Step First-Run Onboarding Strip (non-demo, scanned > 0, unclassified only, dismissible) */}
      {showOnboardingStrip && (
        <section className="onboarding-strip" data-testid="onboarding-strip">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>
              {bi('3 步快速开始', 'Quick 3-Step Start')}
            </div>
            <button
              type="button"
              className="mac-icon-btn"
              style={{ width: 22, height: 22 }}
              title={bi('关闭指引', 'Dismiss guide')}
              aria-label={bi('关闭指引', 'Dismiss guide')}
              onClick={dismissOnboarding}
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          </div>
          <div className="onboarding-steps">
            <div className="onboarding-step">
              <span className="onboarding-num num">1</span>
              <span>
                {bi(`已读取本机 ${totalSessions} 场对话，可直接去 `, `Indexed ${totalSessions} local sessions. Open `)}
                <button
                  type="button"
                  className="onboarding-link"
                  onClick={() => (onOpenCalendar ? onOpenCalendar() : onOpenWeekInReview())}
                >
                  {bi('日历', 'Calendar')}
                </button>
                {bi(' 按仓库看时间分布', ' to see time by repo.')}
              </span>
            </div>
            <div className="onboarding-step">
              <span className="onboarding-num num">2</span>
              <span>
                {bi('点一下 ', 'Click ')}
                <button
                  type="button"
                  className="onboarding-link"
                  onClick={() => triggerClassify('7d')}
                >
                  {bi('归类新对话', 'Classify New')}
                </button>
                {bi('，让本机 AI 按事情理顺（随时可撤销）', ' to group sessions by topic with your local CLI (undoable).')}
              </span>
            </div>
            <div className="onboarding-step">
              <span className="onboarding-num num">3</span>
              <span>
                {bi('想写复盘去 ', 'Draft summaries in ')}
                <button
                  type="button"
                  className="onboarding-link"
                  onClick={() => onOpenReports?.()}
                >
                  {bi('报告', 'Reports')}
                </button>
                {bi('，想看工作习惯去 ', ', or review habits in ')}
                <button
                  type="button"
                  className="onboarding-link"
                  onClick={() => onOpenInsights?.()}
                >
                  {bi('洞察', 'Insights')}
                </button>
                {bi('。', '.')}
              </span>
            </div>
          </div>
        </section>
      )}

      {/* Quiet Unclassified Strip (Last 7 Days Only; Hidden on Inbox Zero) */}
      {unclassTotal > 0 && (
        <section
          style={{
            borderRadius: 9,
            padding: '14px 16px',
            background: 'var(--subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 500 }}>
              <Inbox size={15} strokeWidth={1.6} style={{ color: 'var(--ink-2)' }} />
              <span className="num">
                {bi(`近 7 天 ${unclassTotal} 条新对话待归类`, `${unclassTotal} unclassified sessions (7d)`)}
                {updatedDays7 > 0 && (
                  <span style={{ color: 'var(--ink-3)', fontWeight: 400, fontSize: 12.5, marginLeft: 6 }}>
                    {bi(`· 另有 ${updatedDays7} 条有新进展`, `· ${updatedDays7} updated`)}
                  </span>
                )}
              </span>
            </div>
            <button type="button" className="mac-btn-primary" onClick={() => triggerClassify('7d')}>
              {bi('归类新对话', 'Classify New')}
            </button>
          </div>

          <div className="hair-t" style={{ paddingTop: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {shownUnclass.map((s) => (
              <div
                key={s.id}
                onClick={() => onOpenSession(s.id)}
                className="paper-row"
                style={{
                  padding: '7px 8px',
                  margin: '0 -8px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <span className="truncate" style={{ fontSize: 13.5 }}>
                  {sessionDisplayTitle(s)}
                </span>
                <span
                  className="num"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    color: 'var(--ink-3)',
                    flexShrink: 0,
                  }}
                >
                  <AgentMark agent={s.agent} size={11} />
                  <span>
                    {getAgentMeta(s.agent).short} · {fmtMonthDay(s.lastActiveAt)} {formatLocalTime(s.lastActiveAt)}
                  </span>
                </span>
              </div>
            ))}

            {unclassTotal > 5 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 2 }}>
                <button
                  type="button"
                  className="mac-btn-ghost"
                  style={{ fontSize: 12 }}
                  disabled={loadingMoreUnclass}
                  onClick={() => void handleToggleExpandUnclass()}
                >
                  {loadingMoreUnclass
                    ? bi('加载中…', 'Loading…')
                    : expandUnclass
                      ? bi('收起列表', 'Collapse')
                      : bi(`展开其余 ${unclassTotal - 5} 条`, `Show ${unclassTotal - 5} more`)}
                </button>
                {expandUnclass && unclassTotal > unclassList.length && (
                  <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                    {bi(`仅展示最新 ${unclassList.length} 条`, `Showing latest ${unclassList.length}`)}
                  </span>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Main Today Feed: Strict Today Only (Timeline | By Topic) */}
      {loading && !pulse ? (
        <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>{bi('正在读取今日记录…', 'Loading today…')}</div>
      ) : timelineSessions.length === 0 ? (
        syncState?.running && syncState.initial ? (
          <section className="today-empty-box" data-testid="initial-scan-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span className="job-spinner" aria-hidden="true" />
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)' }}>
                {bi('正在首次扫描本机 AI 对话…', 'Scanning your local AI sessions…')}
              </div>
            </div>
            <div className="num" style={{ fontSize: 13, color: 'var(--ink-2)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {syncState.currentAgent ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <span>{bi('正在读取', 'Reading')}</span>
                  <AgentMark agent={syncState.currentAgent} size={12} />
                  <strong>{getAgentMeta(syncState.currentAgent).name}</strong>
                </span>
              ) : (
                <span>{bi('正在探测本机已安装的编程 Agent…', 'Detecting installed local coding agents…')}</span>
              )}
              {syncState.scannedSessions > 0 && (
                <span>
                  · {bi(`已读入 ${syncState.scannedSessions} 场对话`, `${syncState.scannedSessions} sessions indexed`)}
                </span>
              )}
            </div>
            {syncState.agentsDone.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
                {syncState.agentsDone.map((item) => (
                  <span
                    key={item.agent}
                    className="num hair-all"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '3px 8px',
                      borderRadius: 999,
                      background: 'var(--canvas)',
                      fontSize: 11.5,
                      color: 'var(--ink-2)',
                    }}
                  >
                    <AgentMark agent={item.agent} size={11} />
                    <span>{getAgentMeta(item.agent).short}</span>
                    <span style={{ color: 'var(--c-green)', fontWeight: 500 }}>✓ {item.sessions}</span>
                  </span>
                ))}
              </div>
            )}
            <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>
              {bi(
                '全部数据仅存在本机 SQLite，每读完一个工具页面会自动刷新。',
                '100% local SQLite — your board will refresh automatically as each agent finishes.',
              )}
            </div>
          </section>
        ) : totalSessions === 0 && unclassTotal === 0 ? (
          <section className="today-empty-box" data-testid="empty-onboarding-card">
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)' }}>
              {bi('欢迎使用 idid — 尚未发现本机 AI 对话', 'Welcome to idid — No local AI sessions yet')}
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.65 }}>
              {bi(
                'idid 会自动读取本机 Claude Code、Codex、Antigravity、OpenCode、DeepSeek Harness 与 Pi 的对话记录，保存在本地 SQLite。',
                'idid automatically reads local session logs from Claude Code, Codex, Antigravity, OpenCode, DeepSeek Harness, and Pi into a single local SQLite database.',
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
              {onSyncNow && (
                <button
                  type="button"
                  className="mac-btn-primary"
                  style={{ height: 30, padding: '0 12px', fontSize: 12.5 }}
                  onClick={onSyncNow}
                >
                  {bi('重新扫描本机', 'Rescan Local Agents')}
                </button>
              )}
              {onOpenSettings && (
                <button
                  type="button"
                  className="mac-btn"
                  style={{ height: 30, padding: '0 12px', fontSize: 12.5 }}
                  onClick={onOpenSettings}
                >
                  {bi('配置远端机器 / 设置', 'Settings & Remote Hosts')}
                </button>
              )}
            </div>
            <div style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 2 }}>
              {bi('想先零门槛看完整效果？在终端运行 ', 'Want an instant preview with sample data? Run ')}
              <code className="mono" style={{ color: 'var(--ink-2)', background: 'var(--subtle)', padding: '1px 5px', borderRadius: 4 }}>
                npx useidid demo
              </code>
            </div>
          </section>
        ) : (
          <section className="today-empty-box">
            <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--ink-2)' }}>
              {bi('今天还没有新对话', 'No new sessions today yet')}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, color: 'var(--ink-3)' }}>
                {bi(
                  '开始与 AI 协作后会按时间自动记录在这里，也可以先去日历看看昨天。',
                  'New AI sessions appear here automatically as you work, or jump to yesterday in Calendar.',
                )}
              </span>
              <button
                type="button"
                className="mac-btn-ghost"
                style={{ height: 26, padding: '0 8px', fontSize: 12.5, color: 'var(--accent)' }}
                onClick={onOpenReviewYesterday}
              >
                {bi('去日历看昨天 ›', 'View Yesterday ›')}
              </button>
            </div>
          </section>
        )
      ) : viewMode === 'timeline' ? (
        /* ================= TODAY TIMELINE VIEW (DEFAULT) ================= */
        <section className="today-timeline" aria-label={bi('今日时间线', 'Today Timeline')}>
          {timelineSessions.map((s, idx) => {
            const activeAt = s.periodLastActiveAt ?? s.lastActiveAt;
            const topic = resolveDisplayTopic(s);
            const slot = topic ? colorSlot(topic.id) : 0;
            const durLabel = formatTodaySessionDuration(s);
            const snippet = stripMarkdown(s.summary ?? s.lastConclusion ?? s.firstInput);
            const isFirst = idx === 0;
            const isLast = idx === timelineSessions.length - 1;

            return (
              <div key={s.id} className="today-tl-row">
                {/* Left Time + Ultra-Thin Vertical Rail + Dot */}
                <div className="today-tl-rail">
                  <span className="mono num today-tl-time">{formatLocalTime(activeAt)}</span>
                  <div className="today-tl-axis">
                    <span className={`today-tl-line top ${isFirst ? 'hidden' : ''}`} />
                    <span className={`today-tl-dot ${topic ? `dot-${slot}` : 'muted'}`} />
                    <span className={`today-tl-line bottom ${isLast ? 'hidden' : ''}`} />
                  </div>
                </div>

                {/* Right Clickable Session Node */}
                <div
                  className="paper-row today-tl-item"
                  onClick={() => onOpenSession(s.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onOpenSession(s.id);
                    }
                  }}
                >
                  <div className="today-tl-head">
                    <div className="today-tl-title-wrap">
                      <span className="truncate today-tl-title">{sessionDisplayTitle(s)}</span>
                      {topic ? (
                        <button
                          type="button"
                          className="today-tl-topic-chip"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectTopic(topic.id);
                          }}
                          title={bi(`查看事情「${topic.name}」`, `Open "${topic.name}"`)}
                        >
                          <span className={`dot-${slot}`} style={{ width: 5.5, height: 5.5, borderRadius: '50%', flexShrink: 0 }} />
                          <span className="truncate" style={{ maxWidth: 136 }}>
                            {topic.name}
                          </span>
                        </button>
                      ) : s.topicsReviewed ? (
                        <span className="today-tl-topic-chip adhoc">{bi('临时对话', 'Ad-hoc')}</span>
                      ) : (
                        <span className="today-tl-topic-chip muted">{bi('待归类', 'Unclassified')}</span>
                      )}
                    </div>

                    <span className="num today-tl-meta">
                      <AgentMark agent={s.agent} size={11} />
                      <span>
                        {getAgentMeta(s.agent).short}
                        {durLabel ? ` · ${durLabel}` : ''}
                      </span>
                    </span>
                  </div>

                  {(snippet || s.outcome?.state === 'done' || s.outcome?.state === 'stalled') && (
                    <div className="today-tl-sub">
                      {snippet && <span className="truncate today-tl-snippet">{snippet}</span>}
                      {s.outcome?.state === 'done' && (
                        <span className="outcome-pill outcome-done" title={s.outcome.note || bi('已完成', 'Done')}>
                          <Check size={10.5} strokeWidth={2.2} />
                          <span>{bi('已完成', 'Done')}</span>
                        </span>
                      )}
                      {s.outcome?.state === 'stalled' && (
                        <span className="outcome-pill outcome-stalled" title={s.outcome.note || bi('已搁置', 'Stalled')}>
                          <Clock size={10.5} strokeWidth={1.8} />
                          <span>{bi('已搁置', 'Stalled')}</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </section>
      ) : orderedGroups.length === 0 && todayPendingSessions.length === 0 && todayAdhocSessions.length === 0 ? (
        <section className="today-empty-box">
          <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--ink-2)' }}>
            {bi('今天还没有新的对话记录', 'No sessions recorded today yet')}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="mac-btn-ghost"
              style={{ fontSize: 12.5, color: 'var(--ink-2)' }}
              onClick={() => switchViewMode('timeline')}
            >
              {bi('切回时间线浏览 ›', 'Back to Timeline ›')}
            </button>
          </div>
        </section>
      ) : (
        /* ================= TODAY BY-TOPIC VIEW ================= */
        <section style={{ display: 'flex', flexDirection: 'column', gap: 26 }} aria-label={bi('今日按事情视图', 'Today By Topic')}>
          {orderedGroups.map(({ topic, items, todayDurMs, agents }) => {
            const slot = colorSlot(topic.id);
            const sorted = [...items].sort(
              (a, b) => (b.periodLastActiveAt ?? b.lastActiveAt) - (a.periodLastActiveAt ?? a.lastActiveAt),
            );
            const prog = progressMap[topic.id];
            const fallbackSummary = stripMarkdown(
              sorted[0]?.summary ?? sorted[0]?.lastConclusion ?? sorted[0]?.firstInput,
            );
            const isExpanded = Boolean(expandedTopics[topic.id]);
            const visibleItems = isExpanded ? sorted.slice(0, 8) : sorted.slice(0, 2);
            const hiddenCount = sorted.length - 2;

            return (
              <div key={topic.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {/* Topic Unit Header */}
                <div
                  className="hair-b"
                  style={{
                    paddingBottom: 8,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div
                    onClick={() => onSelectTopic(topic.id)}
                    style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, cursor: 'pointer', flex: 1 }}
                  >
                    <TopicGlyph status={topic.status} colorIdx={slot} />
                    <h2
                      className="truncate"
                      style={{ margin: 0, fontSize: 15.5, fontWeight: 600, letterSpacing: '-0.015em' }}
                    >
                      {topic.name}
                    </h2>
                    {topic.status === 'done' && (
                      <span style={{ fontSize: 11, color: 'var(--c-green)', flexShrink: 0 }}>
                        {statusLabel('done')}
                      </span>
                    )}
                    {topic.status === 'stalled' && (
                      <span style={{ fontSize: 11, color: 'var(--c-amber)', flexShrink: 0 }}>
                        {statusLabel('stalled')}
                      </span>
                    )}
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      {[...agents].slice(0, 3).map((ag) => (
                        <AgentMark key={ag} agent={ag} size={11} />
                      ))}
                    </span>
                    <span className="num" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                      {todayDurMs >= 30_000
                        ? fmtDuration(todayDurMs)
                        : bi(`${sorted.length} 场`, `${sorted.length}s`)}
                    </span>
                  </div>
                </div>

                {/* Progress Summary Block */}
                <div
                  className="today-progress-box"
                  onClick={() => onSelectTopic(topic.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectTopic(topic.id);
                    }
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
                      <div className="clamp-2" style={{ fontSize: 13.5, lineHeight: 1.6, color: 'var(--ink-2)' }}>
                        {prog ? (
                          <span className="today-progress-tag">{bi('进展', 'Progress')}</span>
                        ) : fallbackSummary ? (
                          <span className="today-progress-tag latest">{bi('最新小结', 'Latest')}</span>
                        ) : null}
                        <span>
                          {prog
                            ? stripMarkdown(prog.summary)
                            : fallbackSummary || bi('点击查看事情详情或更新进展总结', 'Open topic details or refresh progress')}
                        </span>
                      </div>
                      {prog?.nextStep && (
                        <div className="truncate" style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--accent)' }}>
                          {bi('下一步：', 'Next: ')}
                          {stripMarkdown(prog.nextStep)}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="mac-btn-ghost"
                      style={{ height: 24, padding: '0 7px', fontSize: 11.5, color: 'var(--ink-3)', flexShrink: 0 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRequestProgress({
                          topicId: topic.id,
                          topicName: topic.name,
                          hasManualProgress: prog?.source === 'user',
                        });
                      }}
                      title={bi('为该事情提炼或刷新当前进展与下一步', 'Refresh progress summary & next step')}
                    >
                      <RefreshCw size={11.5} strokeWidth={1.6} />
                      <span>{bi('更新进展', 'Refresh')}</span>
                    </button>
                  </div>
                </div>

                {/* Collapsible Single-Line Today Sessions Only */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1, marginTop: 4 }}>
                  {visibleItems.map((s) => {
                    const activeAt = s.periodLastActiveAt ?? s.lastActiveAt;
                    const durLabel = formatTodaySessionDuration(s);
                    return (
                      <div
                        key={s.id}
                        onClick={() => onOpenSession(s.id)}
                        className="paper-row"
                        style={{
                          padding: '7px 8px',
                          margin: '0 -8px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                          <span className="truncate" style={{ fontSize: 13.5, fontWeight: 450, color: 'var(--ink)' }}>
                            {sessionDisplayTitle(s)}
                          </span>
                          {s.outcome?.state === 'done' && (
                            <span className="outcome-pill outcome-done" title={s.outcome.note || bi('已完成', 'Done')}>
                              <Check size={10.5} strokeWidth={2.2} />
                              <span>{bi('已完成', 'Done')}</span>
                            </span>
                          )}
                        </div>
                        <span
                          className="num"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 12,
                            color: 'var(--ink-3)',
                            flexShrink: 0,
                          }}
                        >
                          <AgentMark agent={s.agent} size={10.5} />
                          <span>
                            {getAgentMeta(s.agent).short} · {formatLocalTime(activeAt)}
                            {durLabel ? ` · ${durLabel}` : ''}
                          </span>
                        </span>
                      </div>
                    );
                  })}

                  {hiddenCount > 0 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 2 }}>
                      <button
                        type="button"
                        className="mac-btn-ghost"
                        style={{ height: 24, padding: '0 6px', fontSize: 12, color: 'var(--ink-3)' }}
                        onClick={() =>
                          setExpandedTopics((prev) => ({ ...prev, [topic.id]: !prev[topic.id] }))
                        }
                      >
                        {isExpanded ? (
                          <>
                            <ChevronDown size={12.5} strokeWidth={1.6} />
                            <span>{bi('收起', 'Collapse')}</span>
                          </>
                        ) : (
                          <>
                            <ChevronRight size={12.5} strokeWidth={1.6} />
                            <span>{bi(`展开今日其余 ${hiddenCount} 场对话`, `Show ${hiddenCount} more today`)}</span>
                          </>
                        )}
                      </button>
                      {isExpanded && sorted.length > 8 && (
                        <button
                          type="button"
                          className="mac-btn-ghost"
                          style={{ height: 24, padding: '0 6px', fontSize: 12, color: 'var(--ink-2)' }}
                          onClick={() => onSelectTopic(topic.id)}
                        >
                          {bi(`查看全部 ${sorted.length} 场 ›`, `View all ${sorted.length} ›`)}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {[
            {
              key: '__pending__',
              label: bi('待归类', 'Unclassified'),
              items: todayPendingSessions,
              isAdhoc: false,
            },
            {
              key: ADHOC_GROUP_ID,
              label: bi('临时对话', 'Ad-hoc'),
              items: todayAdhocSessions,
              isAdhoc: true,
            },
          ]
            .filter((bucket) => bucket.items.length > 0)
            .map(({ key, label, items, isAdhoc }) => {
              const bucketDurMs = items.reduce(
                (acc, s) => acc + (s.focusTimeMs > 0 ? s.focusTimeMs : (s.periodAgentTimeMs ?? 0)),
                0,
              );
              const bucketAgents = [...new Set(items.map((s) => s.agent))];
              const isExpanded = Boolean(expandedTopics[key]);
              const visibleItems = isExpanded ? items.slice(0, 10) : items.slice(0, 3);
              const hiddenCount = items.length - visibleItems.length;
              return (
                <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div
                    className="hair-b"
                    style={{
                      paddingBottom: 8,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0, flex: 1 }}>
                      <TopicGlyph status="active" colorIdx={0} />
                      <h2
                        className="truncate"
                        style={{
                          margin: 0,
                          fontSize: 15,
                          fontWeight: 550,
                          letterSpacing: '-0.015em',
                          color: isAdhoc ? 'var(--ink-3)' : 'var(--ink-2)',
                        }}
                      >
                        {label}
                      </h2>
                      <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                        {bi(`${items.length} 场`, `${items.length}`)}
                      </span>
                    </div>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      {!isAdhoc && (
                        <button
                          type="button"
                          className="mac-btn-ghost"
                          style={{ height: 24, padding: '0 7px', fontSize: 11.5, color: 'var(--ink-2)' }}
                          onClick={() => triggerClassify('7d')}
                        >
                          {bi('归类新对话', 'Classify')}
                        </button>
                      )}
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        {bucketAgents.slice(0, 3).map((ag) => (
                          <AgentMark key={ag} agent={ag} size={11} />
                        ))}
                      </span>
                      <span className="num" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                        {bucketDurMs >= 30_000
                          ? fmtDuration(bucketDurMs)
                          : bi(`${items.length} 场`, `${items.length}s`)}
                      </span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                    {visibleItems.map((s) => {
                      const activeAt = s.periodLastActiveAt ?? s.lastActiveAt;
                      const durLabel = formatTodaySessionDuration(s);
                      return (
                        <div
                          key={s.id}
                          onClick={() => onOpenSession(s.id)}
                          className="paper-row"
                          style={{
                            padding: '7px 8px',
                            margin: '0 -8px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 12,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                            <span
                              className="truncate"
                              style={{ fontSize: 13.5, fontWeight: 450, color: isAdhoc ? 'var(--ink-2)' : 'var(--ink)' }}
                            >
                              {sessionDisplayTitle(s)}
                            </span>
                          </div>
                          <span
                            className="num"
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              fontSize: 12,
                              color: 'var(--ink-3)',
                              flexShrink: 0,
                            }}
                          >
                            <AgentMark agent={s.agent} size={10.5} />
                            <span>
                              {getAgentMeta(s.agent).short} · {formatLocalTime(activeAt)}
                              {durLabel ? ` · ${durLabel}` : ''}
                            </span>
                          </span>
                        </div>
                      );
                    })}

                    {(hiddenCount > 0 || isExpanded) && items.length > 3 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 2 }}>
                        <button
                          type="button"
                          className="mac-btn-ghost"
                          style={{ height: 24, padding: '0 6px', fontSize: 12, color: 'var(--ink-3)' }}
                          onClick={() => setExpandedTopics((prev) => ({ ...prev, [key]: !prev[key] }))}
                        >
                          {isExpanded ? (
                            <>
                              <ChevronDown size={12.5} strokeWidth={1.6} />
                              <span>{bi('收起', 'Collapse')}</span>
                            </>
                          ) : (
                            <>
                              <ChevronRight size={12.5} strokeWidth={1.6} />
                              <span>{bi(`展开今日其余 ${hiddenCount} 场对话`, `Show ${hiddenCount} more today`)}</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
        </section>
      )}

      {/* High-Signal-Only Stalled Section (Completely hidden when 0 matches) */}
      {visibleStalled.length > 0 && (
        <section
          className="stalled-section"
          aria-label={bi('搁置待续', 'Needs Attention')}
          style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}
        >
          <div
            className="hair-b"
            style={{
              paddingBottom: 8,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: 12,
              fontWeight: 500,
              color: 'var(--ink-3)',
            }}
          >
            <span>{bi('搁置待续', 'Needs Attention')}</span>
            {onOpenTopics && (
              <button
                type="button"
                className="mac-btn-ghost"
                style={{ height: 22, fontSize: 11.5, padding: '0 6px', color: 'var(--ink-3)' }}
                onClick={onOpenTopics}
              >
                {bi('全部事情 ›', 'All Topics ›')}
              </button>
            )}
          </div>
          {visibleStalled.map((t, idx) => {
            const busy = busyStalledId === t.id;
            const reasonLine = t.nextStep
              ? `${bi('下一步：', 'Next: ')}${stripMarkdown(t.nextStep)}`
              : stalledReasonLabel(t.reason, t.idleDays);
            const reasonSubtitle = t.nextStep ? stalledReasonLabel(t.reason, t.idleDays) : null;

            return (
              <div
                key={t.id}
                className={`stalled-row ${idx > 0 ? 'hair-t' : ''}`}
                style={{
                  padding: '12px 0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 14,
                  flexWrap: 'wrap',
                }}
              >
                <div
                  onClick={() => onSelectTopic(t.id)}
                  style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0, cursor: 'pointer', flex: 1 }}
                >
                  <span style={{ marginTop: 4 }}>
                    <TopicGlyph status="stalled" colorIdx={colorSlot(t.id)} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 14, fontWeight: 500 }}>{t.name}</span>
                      {reasonSubtitle && (
                        <span className="num" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                          {reasonSubtitle}
                        </span>
                      )}
                    </div>
                    <div
                      className="truncate"
                      style={{
                        fontSize: 13,
                        color: t.nextStep ? 'var(--accent)' : 'var(--ink-2)',
                        marginTop: 2,
                      }}
                    >
                      {reasonLine}
                    </div>
                  </div>
                </div>

                <div className="stalled-actions">
                  <button
                    type="button"
                    className="stalled-icon-btn"
                    disabled={busy}
                    onClick={() => copyHandoff(t.handoffText)}
                  >
                    <span>{bi('复制交接', 'Copy Handoff')}</span>
                  </button>
                  <button
                    type="button"
                    className="stalled-icon-btn done"
                    disabled={busy}
                    onClick={() => void handleMarkStalledDone(t.id, t.name)}
                    title={bi('标记为已完成并移出', 'Mark as Done')}
                  >
                    <Check size={13} strokeWidth={2} />
                    <span>{bi('标已完成', 'Done')}</span>
                  </button>
                  <button
                    type="button"
                    className="stalled-icon-btn dismiss"
                    disabled={busy}
                    onClick={() => void handleDismissStalled(t.id)}
                    title={bi('暂不提醒（后续有新进展时会再次评估）', 'Dismiss until new activity')}
                    aria-label={bi('暂不提醒', 'Dismiss')}
                  >
                    <X size={13} strokeWidth={1.8} />
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      )}

      {/* Quiet Understated Older History Hint */}
      {(!loading || pulse) && unclassCounts.all > unclassTotal && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingTop: 4,
            fontSize: 12,
            color: 'var(--ink-3)',
          }}
        >
          <span className="num">
            {bi(
              `更早还有 ${unclassCounts.all - unclassTotal} 条历史对话待整理`,
              `${unclassCounts.all - unclassTotal} older sessions to organize`,
            )}
          </span>
          <button
            type="button"
            className="mac-btn-ghost"
            style={{ fontSize: 12, height: 26, color: 'var(--ink-2)' }}
            onClick={() => triggerClassify(unclassCounts.days30 > unclassTotal ? '30d' : 'all')}
          >
            {bi('整理历史 ›', 'Organize History ›')}
          </button>
        </div>
      )}
    </div>
  );
}
