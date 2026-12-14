import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Share,
  SlidersHorizontal,
} from 'lucide-react';
import {
  ADHOC_GROUP_ID,
  api,
  assignDistinctSlots,
  colorSlot,
  formatLocalDate,
  formatLocalTime,
  isUnknownRepo,
  sessionDisplayTitle,
  shortProject,
  startOfLocalDay,
  startOfLocalMonth,
  startOfLocalWeekMonday,
} from '../api.ts';
import type {
  CalendarRepoSpan,
  CalendarResponse,
  CalendarSessionItem,
  OverviewResponse,
  ScopeFilter,
  TopicStatus,
} from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, TopicGlyph, getAgentMeta } from './AgentBadge.tsx';

export type ReviewTab = 'day' | 'week' | 'month';

interface ReviewPageProps {
  tab: ReviewTab;
  anchorMs: number;
  groupBy: 'topic' | 'repo';
  groupByPinned: boolean;
  agentFilter: string;
  workScope?: ScopeFilter;
  gap: number;
  refreshKey: number;
  onTabChange: (tab: ReviewTab) => void;
  onAnchorChange: (ms: number) => void;
  onJumpToDay: (ms: number) => void;
  onGroupByChange: (groupBy: 'topic' | 'repo', manual?: boolean) => void;
  onAgentFilterChange: (agent: string) => void;
  onOpenSession: (sessionId: string, turnId?: string | null) => void;
  onOpenCrowdedDay: (title: string, items: CalendarSessionItem[]) => void;
  onSelectTopic: (topicId: string) => void;
  onAssignTopic: (sessionId: string, topicId: string | null) => Promise<void>;
  onOpenShareCard: (
    overview: OverviewResponse | null,
    periodLabel: string,
    period?: 'day' | 'week' | 'month',
    anchor?: number,
  ) => void;
  onRequestClassify?: (opts: { initialRange?: '7d' | '30d' | 'all' }) => void;
  onToast: (msg: string) => void;
}

const AUTO_REPO_HINT_KEY = 'idid_cal_auto_repo_hint_dismissed_v1';
const GROUPED_HINT_KEY = 'idid_cal_grouped_hint_dismissed_v1';

function monthGridWeeks(anchorMs: number): { ymd: string; day: number; inMonth: boolean; ms: number }[][] {
  const firstMs = startOfLocalMonth(anchorMs);
  const first = new Date(firstMs);
  const targetMonth = first.getMonth();
  const gridStartMs = startOfLocalWeekMonday(firstMs);
  const weeks: { ymd: string; day: number; inMonth: boolean; ms: number }[][] = [];
  for (let w = 0; w < 6; w += 1) {
    const row: { ymd: string; day: number; inMonth: boolean; ms: number }[] = [];
    for (let d = 0; d < 7; d += 1) {
      const cellDate = new Date(gridStartMs + (w * 7 + d) * 86_400_000);
      row.push({
        ymd: formatLocalDate(cellDate.getTime()),
        day: cellDate.getDate(),
        inMonth: cellDate.getMonth() === targetMonth,
        ms: cellDate.getTime(),
      });
    }
    if (w === 5 && !row.some((c) => c.inMonth)) break;
    weeks.push(row);
  }
  return weeks;
}

interface ReviewCacheEntry {
  overview: OverviewResponse;
  cal: CalendarResponse;
}

const reviewCache = new Map<string, ReviewCacheEntry>();
const MAX_REVIEW_CACHE = 48;

function putReviewCache(key: string, val: ReviewCacheEntry): void {
  reviewCache.set(key, val);
  if (reviewCache.size > MAX_REVIEW_CACHE) {
    const oldest = reviewCache.keys().next().value;
    if (oldest !== undefined) reviewCache.delete(oldest);
  }
}

export function ReviewPage({
  tab,
  anchorMs,
  groupBy,
  groupByPinned,
  agentFilter,
  workScope = 'all',
  gap,
  refreshKey,
  onTabChange,
  onAnchorChange,
  onJumpToDay,
  onGroupByChange,
  onAgentFilterChange,
  onOpenSession,
  onOpenCrowdedDay,
  onSelectTopic,
  onAssignTopic,
  onOpenShareCard,
  onRequestClassify,
  onToast,
}: ReviewPageProps) {
  const { bi, isEn, dowMon, fmtDuration, fmtMonthDay, fmtReviewWeekTitle, fmtReviewMonthTitle } = useI18n();
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [cal, setCal] = useState<CalendarResponse | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [dragOverRow, setDragOverRow] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [autoRepoDismissed, setAutoRepoDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(AUTO_REPO_HINT_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [groupedHintDismissed, setGroupedHintDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(GROUPED_HINT_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [sawAutoRepoThisSession, setSawAutoRepoThisSession] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);
  const lastRefreshKeyRef = useRef(refreshKey);

  // Clear client review cache whenever underlying DB data changed
  if (lastRefreshKeyRef.current !== refreshKey) {
    lastRefreshKeyRef.current = refreshKey;
    reviewCache.clear();
  }

  const todayYmd = formatLocalDate(Date.now());

  const { fromMs, toMs, periodTitle } = useMemo(() => {
    const d = new Date(anchorMs);
    if (tab === 'day') {
      const start = startOfLocalDay(anchorMs);
      return {
        fromMs: start,
        toMs: start + 86_400_000,
        periodTitle: isEn ? fmtMonthDay(start) : `${d.getMonth() + 1} 月 ${d.getDate()} 日`,
      };
    }
    if (tab === 'month') {
      const start = startOfLocalMonth(anchorMs);
      const nextMonth = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
      return {
        fromMs: start,
        toMs: nextMonth,
        periodTitle: fmtReviewMonthTitle(anchorMs),
      };
    }
    const start = startOfLocalWeekMonday(anchorMs);
    return {
      fromMs: start,
      toMs: start + 7 * 86_400_000,
      periodTitle: fmtReviewWeekTitle(anchorMs),
    };
  }, [tab, anchorMs, isEn, fmtMonthDay, fmtReviewWeekTitle, fmtReviewMonthTitle]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (filterOpen && popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setFilterOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [filterOpen]);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    const ctrl = new AbortController();
    const agentParam = agentFilter === 'all' ? undefined : agentFilter;

    const calRangeFrom = tab === 'month' ? startOfLocalWeekMonday(fromMs) : fromMs;
    const calRangeTo = tab === 'month' ? startOfLocalWeekMonday(toMs - 1) + 7 * 86_400_000 : toMs;
    const cacheKey = `${refreshKey}|${tab}|${fromMs}|${toMs}|${gap}|${groupBy}|${agentFilter}|${workScope}`;

    const cached = reviewCache.get(cacheKey);
    if (cached) {
      setOverview(cached.overview);
      setCal(cached.cal);
      setLoading(false);
    } else {
      setLoading(true);
      Promise.all([
        api.overview({ from: fromMs, to: toMs, gap, groupBy, agent: agentParam, scope: workScope, compact: true }, ctrl.signal),
        api.calendar(
          {
            view: tab,
            from: calRangeFrom,
            to: calRangeTo,
            gap,
            groupBy,
            agent: agentParam,
            scope: workScope,
          },
          ctrl.signal,
        ),
      ])
        .then(([ov, c]) => {
          if (seq !== reqSeqRef.current) return;
          putReviewCache(cacheKey, { overview: ov, cal: c });
          setOverview(ov);
          setCal(c);
        })
        .catch((err: Error) => {
          if (err.name === 'AbortError' || seq !== reqSeqRef.current) return;
          onToast(bi(`加载日历失败：${err.message}`, `Failed to load calendar: ${err.message}`));
        })
        .finally(() => {
          if (seq === reqSeqRef.current) setLoading(false);
        });
    }

    // Idle silent prefetch of previous day so consecutive "yesterday -> day before" clicks open in 0ms
    let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
    const prefetchCtrl = new AbortController();
    if (tab === 'day') {
      const prevFrom = fromMs - 86_400_000;
      const prevTo = fromMs;
      const prevKey = `${refreshKey}|day|${prevFrom}|${prevTo}|${gap}|${groupBy}|${agentFilter}|${workScope}`;
      if (!reviewCache.has(prevKey)) {
        prefetchTimer = setTimeout(() => {
          Promise.all([
            api.overview(
              { from: prevFrom, to: prevTo, gap, groupBy, agent: agentParam, scope: workScope, compact: true },
              prefetchCtrl.signal,
            ),
            api.calendar(
              { view: 'day', from: prevFrom, to: prevTo, gap, groupBy, agent: agentParam, scope: workScope },
              prefetchCtrl.signal,
            ),
          ])
            .then(([ov, c]) => {
              if (lastRefreshKeyRef.current === refreshKey) {
                putReviewCache(prevKey, { overview: ov, cal: c });
              }
            })
            .catch(() => {
              // silent background prefetch
            });
        }, 160);
      }
    }

    return () => {
      ctrl.abort();
      if (prefetchTimer) clearTimeout(prefetchTimer);
      prefetchCtrl.abort();
    };
  }, [tab, fromMs, toMs, gap, groupBy, agentFilter, workScope, refreshKey, onToast]);

  // Zero-model cold-start fallback: when user has not manually chosen groupBy,
  // auto-switch to 'repo' if >= 80% of sessions in current window are unclassified (or 0 classified),
  // and auto-restore to 'topic' once sessions are classified.
  const calUnclassStats = useMemo(() => {
    const list = cal?.sessions ?? [];
    if (list.length === 0) return { total: 0, classified: 0, unclassRatio: 0 };
    const classified = list.filter((s) => s.topicLinks.length > 0).length;
    return {
      total: list.length,
      classified,
      unclassRatio: (list.length - classified) / list.length,
    };
  }, [cal]);

  const mostlyUnclassified =
    calUnclassStats.total > 0 && (calUnclassStats.classified === 0 || calUnclassStats.unclassRatio >= 0.8);

  useEffect(() => {
    if (loading || !cal || groupByPinned) return;
    if (cal.sessions.length === 0) return;
    if (groupBy === 'topic' && mostlyUnclassified) {
      setSawAutoRepoThisSession(true);
      onGroupByChange('repo', false);
    } else if (groupBy === 'repo' && !mostlyUnclassified) {
      onGroupByChange('topic', false);
    }
  }, [loading, cal, groupBy, groupByPinned, mostlyUnclassified, onGroupByChange]);

  const shiftPeriod = (dir: -1 | 1) => {
    const d = new Date(anchorMs);
    if (tab === 'day') onAnchorChange(anchorMs + dir * 86_400_000);
    else if (tab === 'month') onAnchorChange(new Date(d.getFullYear(), d.getMonth() + dir, 1).getTime());
    else onAnchorChange(anchorMs + dir * 7 * 86_400_000);
  };

  const jumpToDay = (ms: number) => {
    onJumpToDay(ms);
  };

  const weekStartMs = startOfLocalWeekMonday(anchorMs);
  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const ms = weekStartMs + i * 86_400_000;
    const d = new Date(ms);
    const ymd = formatLocalDate(ms);
    return { idx: i, ms, ymd, day: d.getDate(), dow: dowMon[i]!, today: ymd === todayYmd };
  });

  // Top-4 + Other proportional bar segments (distinct non-colliding hues across 6-color palette)
  const shareSegments = useMemo(() => {
    if (!overview) return [];
    const sorted = [...overview.groups]
      .filter((g) => g.focusShare > 0 || g.sessions > 0)
      .sort((a, b) => b.focusShare - a.focusShare || b.sessions - a.sessions);
    const isNeutralGroup = (g: { id: string | null; name: string }) =>
      isUnknownRepo(g.name) || g.id === null || g.id === ADHOC_GROUP_ID;
    const labelOf = (g: { id: string | null; name: string }) =>
      isUnknownRepo(g.name)
        ? bi('未识别仓库', 'No repo')
        : g.id === ADHOC_GROUP_ID
          ? bi('临时对话', 'Ad-hoc')
          : g.id === null && (g.name === '未归类' || g.name === '待归类' || !g.name)
            ? bi('待归类', 'Unclassified')
            : shortProjectIfRepo(g.name, groupBy);
    const picks = sorted.slice(0, 4);
    const slots = assignDistinctSlots(picks, (g) => (isNeutralGroup(g) ? null : (g.id ?? g.name)));
    const top = picks.map((g, i) => ({
      id: g.id,
      name: labelOf(g),
      pct: g.focusShare,
      slot: isNeutralGroup(g) ? 0 : slots[i] || (i % 6) + 1,
      tooltip: `${labelOf(g)} ${g.focusShare}%`,
    }));
    if (sorted.length <= 4) return top;
    const rest = sorted.slice(4);
    const otherPct = Math.max(0, Math.round((100 - top.reduce((a, x) => a + x.pct, 0)) * 10) / 10);
    if (otherPct > 0) {
      const restSummary = rest
        .slice(0, 8)
        .map((g) => `${labelOf(g)} ${Math.round(g.focusShare)}%`)
        .join(' · ');
      const moreSuffix = rest.length > 8 ? bi(` 等 ${rest.length} 项`, ` (+${rest.length - 8} more)`) : '';
      top.push({
        id: null,
        name: bi('其他', 'Other'),
        pct: otherPct,
        slot: 0,
        tooltip: `${bi('其他', 'Other')} ${Math.round(otherPct)}%：${restSummary}${moreSuffix}`,
      });
    }
    return top;
  }, [overview, groupBy, bi]);

  // Strictly dynamic list of agents that actually have sessions in the user's database
  const availableAgents = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (ag: string | null | undefined) => {
      if (!ag || ag === 'all' || seen.has(ag)) return;
      seen.add(ag);
      ordered.push(ag);
    };
    for (const ag of cal?.allAgents ?? []) add(ag);
    for (const a of overview?.agentBreakdown ?? []) add(a.agent);
    for (const s of cal?.sessions ?? []) add(s.agent);
    if (agentFilter && agentFilter !== 'all') add(agentFilter);
    return ordered;
  }, [overview, cal, agentFilter]);

  return (
    <div className="page-review">
      {/* Single Crisp Header Row */}
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: '-0.025em', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <span>{periodTitle}</span>
            {loading && <span className="job-spinner" title={bi('正在加载…', 'Loading…')} />}
          </h1>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            <button type="button" className="mac-icon-btn" onClick={() => shiftPeriod(-1)} title={bi('上一周期', 'Previous period')}>
              <ChevronLeft size={15} strokeWidth={1.6} />
            </button>
            <button type="button" className="mac-btn-ghost" onClick={() => onAnchorChange(Date.now())}>
              {bi('今天', 'Today')}
            </button>
            <button type="button" className="mac-icon-btn" onClick={() => shiftPeriod(1)} title={bi('下一周期', 'Next period')}>
              <ChevronRight size={15} strokeWidth={1.6} />
            </button>
          </div>

          {agentFilter !== 'all' && (
            <button
              type="button"
              onClick={() => onAgentFilterChange('all')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 26,
                padding: '0 9px',
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 500,
                background: 'var(--subtle)',
                color: 'var(--ink)',
                cursor: 'pointer',
              }}
              title={bi('清除 Agent 筛选', 'Clear agent filter')}
            >
              <AgentMark agent={agentFilter} size={11} />
              <span>{getAgentMeta(agentFilter).short}</span>
              <span style={{ color: 'var(--ink-3)' }}>×</span>
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="mac-seg">
            {(
              [
                ['day', bi('日', 'Day')],
                ['week', bi('周', 'Week')],
                ['month', bi('月', 'Month')],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`mac-seg-btn ${tab === k ? 'on' : ''}`}
                onClick={() => onTabChange(k)}
              >
                {label}
              </button>
            ))}
          </div>

          <div style={{ position: 'relative' }} ref={popoverRef}>
                <button
                  type="button"
                  className="mac-btn"
                  onClick={() => setFilterOpen((v) => !v)}
                  title={bi('筛选与分组', 'Filter & Group')}
                >
                  <SlidersHorizontal size={13.5} strokeWidth={1.6} />
                  <span>{bi('视图', 'View')}</span>
                  <span style={{ fontSize: 11, color: 'var(--ink-3)', fontWeight: 400 }}>
                    · {groupBy === 'repo' ? bi('按仓库', 'Repo') : bi('按事情', 'Topic')}
                  </span>
                </button>
                {filterOpen && (
                  <div className="popover-menu">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('分组', 'Group by')}</div>
                      <div className="mac-seg" style={{ width: '100%' }}>
                        <button
                          type="button"
                          className={`mac-seg-btn ${groupBy === 'topic' ? 'on' : ''}`}
                          style={{ flex: 1 }}
                          onClick={() => {
                            onGroupByChange('topic', true);
                            setFilterOpen(false);
                          }}
                        >
                          {bi('按事情', 'By Topic')}
                        </button>
                        <button
                          type="button"
                          className={`mac-seg-btn ${groupBy === 'repo' ? 'on' : ''}`}
                          style={{ flex: 1 }}
                          onClick={() => {
                            onGroupByChange('repo', true);
                            setFilterOpen(false);
                          }}
                        >
                          {bi('按仓库', 'By Repo')}
                        </button>
                      </div>
                    </div>

                    <div className="hair-t" style={{ paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>Agent</div>
                      <div className="popover-choice-list" role="listbox" aria-label={bi('按 Agent 筛选', 'Filter by Agent')}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={agentFilter === 'all'}
                          className={`popover-choice ${agentFilter === 'all' ? 'on' : ''}`}
                          onClick={() => {
                            onAgentFilterChange('all');
                            setFilterOpen(false);
                          }}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                            <span
                              style={{
                                width: 12,
                                height: 12,
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <span
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: '50%',
                                  background: agentFilter === 'all' ? 'var(--accent)' : 'var(--ink-3)',
                                }}
                              />
                            </span>
                            <span className="truncate">{bi('全部', 'All')}</span>
                          </span>
                          {agentFilter === 'all' && (
                            <Check size={13} strokeWidth={2.2} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          )}
                        </button>
                        {availableAgents.map((ag) => {
                          const selected = agentFilter === ag;
                          return (
                            <button
                              key={ag}
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`popover-choice ${selected ? 'on' : ''}`}
                              onClick={() => {
                                onAgentFilterChange(ag);
                                setFilterOpen(false);
                              }}
                            >
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                                <AgentMark agent={ag} size={12} />
                                <span className="truncate">{getAgentMeta(ag).name}</span>
                              </span>
                              {selected && (
                                <Check size={13} strokeWidth={2.2} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                className="mac-btn"
                onClick={() => onOpenShareCard(overview, periodTitle, tab, anchorMs)}
                title={bi('专注画像卡', 'Focus Card')}
              >
                <Share size={13.5} strokeWidth={1.6} />
                <span>{bi('画像卡', 'Share Card')}</span>
              </button>
        </div>
      </header>

      {/* Cold-Start Auto-Repo or Post-Classification Grouping Hint (single line, dismissible) */}
      {!loading && groupBy === 'repo' && !groupByPinned && mostlyUnclassified && !autoRepoDismissed && (
        <div
          data-testid="calendar-auto-repo-hint"
          className="hair-all"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--subtle)',
            fontSize: 12.5,
            color: 'var(--ink-2)',
          }}
        >
          <span>
            {bi(
              '当前对话尚未归类，已为你先按仓库展示。',
              'Sessions are not classified yet — showing them grouped by repository.',
            )}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {onRequestClassify && (
              <button
                type="button"
                className="mac-btn"
                style={{ height: 24, padding: '0 8px', fontSize: 12 }}
                onClick={() => onRequestClassify({ initialRange: '7d' })}
              >
                {bi('归类新对话', 'Classify New')}
              </button>
            )}
            <button
              type="button"
              className="mac-icon-btn"
              style={{ width: 22, height: 22 }}
              title={bi('关闭提示', 'Dismiss')}
              onClick={() => {
                setAutoRepoDismissed(true);
                try {
                  localStorage.setItem(AUTO_REPO_HINT_KEY, '1');
                } catch {
                  // ignore
                }
              }}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {!loading && groupBy === 'topic' && !mostlyUnclassified && sawAutoRepoThisSession && !groupedHintDismissed && (
        <div
          className="hair-all"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 12px',
            borderRadius: 8,
            background: 'var(--accent-soft)',
            fontSize: 12.5,
            color: 'var(--ink-2)',
          }}
        >
          <span>
            {bi(
              '已完成归类并切换为按事情展示，点击右上角「视图」可随时切换按仓库查看。',
              'Switched to By Topic after classification — toggle By Repo anytime under View.',
            )}
          </span>
          <button
            type="button"
            className="mac-icon-btn"
            style={{ width: 22, height: 22, flexShrink: 0 }}
            title={bi('关闭提示', 'Dismiss')}
            onClick={() => {
              setGroupedHintDismissed(true);
              try {
                localStorage.setItem(GROUPED_HINT_KEY, '1');
              } catch {
                // ignore
              }
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* Flat Hairline Summary Strip */}
      {overview && (
        <div
          className="hair-b"
          style={{
            paddingBottom: 16,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 16,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
            <span className="num" style={{ fontSize: 20, fontWeight: 600, letterSpacing: '-0.02em' }}>
              {fmtDuration(overview.stats.focus.timeMs)}
            </span>
            <span className="num" style={{ fontSize: 12.5, color: 'var(--ink-2)' }}>
              {tab === 'day'
                ? bi('当日专注', 'Day Focus')
                : tab === 'month'
                  ? bi('本月专注', 'Month Focus')
                  : bi('本周专注', 'Week Focus')}{' '}
              · {bi(`${overview.validSessions} 场对话`, `${overview.validSessions} sessions`)}
            </span>
          </div>

          {shareSegments.length > 0 && (
            <div style={{ flex: 1, minWidth: 200, maxWidth: 440, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  height: 6,
                  borderRadius: 999,
                  overflow: 'hidden',
                  display: 'flex',
                  gap: 2,
                  background: 'var(--seg-bg)',
                }}
              >
                {shareSegments.map((seg, i) => (
                  <button
                    key={`${seg.id ?? 'other'}-${i}`}
                    type="button"
                    className={`dot-${seg.slot}`}
                    style={{
                      width: `${Math.max(seg.pct, 2)}%`,
                      height: '100%',
                      cursor: seg.id && groupBy === 'topic' ? 'pointer' : 'default',
                    }}
                    title={seg.tooltip}
                    onClick={() => {
                      if (seg.id && groupBy === 'topic') onSelectTopic(seg.id);
                    }}
                  />
                ))}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px', fontSize: 12, color: 'var(--ink-2)' }}>
                {shareSegments.map((seg, i) => (
                  <span
                    key={`${seg.name}-${i}`}
                    title={seg.tooltip}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  >
                    <span className={`dot-${seg.slot}`} style={{ width: 6, height: 6, borderRadius: '50%' }} />
                    <span>{seg.name}</span>
                    <span className="num" style={{ color: 'var(--ink-3)' }}>
                      {Math.round(seg.pct)}%
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Active Review Body with subtle top 2px loading bar & dim transition */}
      <div style={{ position: 'relative' }}>
        {loading && (
          <div className="mac-loading-track">
            <div className="mac-loading-bar" />
          </div>
        )}
        <div
          style={{
            opacity: loading && cal ? 0.45 : 1,
            transition: 'opacity 120ms ease',
          }}
        >
          {loading && !cal ? (
            <div style={{ fontSize: 13, color: 'var(--ink-3)', paddingTop: 12 }}>{bi('正在加载时间线…', 'Loading timeline…')}</div>
          ) : tab === 'week' && cal ? (
            <WeekMatrix
              cal={cal}
              weekDays={weekDays}
              groupBy={groupBy}
              dragOverRow={dragOverRow}
              setDragOverRow={setDragOverRow}
              onJumpDay={jumpToDay}
              onSelectTopic={onSelectTopic}
              onOpenSession={(sid) => onOpenSession(sid, null)}
              onOpenCrowdedDay={onOpenCrowdedDay}
              onAssignTopic={onAssignTopic}
            />
          ) : tab === 'day' && cal ? (
            <DayTimeline
              cal={cal}
              weekDays={weekDays}
              activeYmd={formatLocalDate(anchorMs)}
              groupBy={groupBy}
              onPickDay={onAnchorChange}
              onOpenSession={(sid) => onOpenSession(sid, null)}
            />
          ) : cal ? (
            <MonthGrid
              cal={cal}
              anchorMs={anchorMs}
              todayYmd={todayYmd}
              groupBy={groupBy}
              onJumpDay={jumpToDay}
              onSelectTopic={onSelectTopic}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function shortProjectIfRepo(name: string, groupBy: 'topic' | 'repo'): string {
  return groupBy === 'repo' ? shortProject(name) : name;
}

/* ================= WEEK MATRIX ================= */

function WeekMatrix({
  cal,
  weekDays,
  groupBy,
  dragOverRow,
  setDragOverRow,
  onJumpDay,
  onSelectTopic,
  onOpenSession,
  onOpenCrowdedDay,
  onAssignTopic,
}: {
  cal: CalendarResponse;
  weekDays: { idx: number; ms: number; ymd: string; day: number; dow: string; today: boolean }[];
  groupBy: 'topic' | 'repo';
  dragOverRow: string | null;
  setDragOverRow: (id: string | null) => void;
  onJumpDay: (ms: number) => void;
  onSelectTopic: (topicId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenCrowdedDay: (title: string, items: CalendarSessionItem[]) => void;
  onAssignTopic: (sessionId: string, topicId: string | null) => Promise<void>;
}) {
  const { bi, fmtDuration, fmtMonthDay } = useI18n();
  const firstYmd = weekDays[0]!.ymd;
  const lastYmd = weekDays[6]!.ymd;

  const colIndex = (ymd: string): number => {
    if (ymd <= firstYmd) return 1;
    if (ymd >= lastYmd) return 7;
    const found = weekDays.findIndex((d) => d.ymd === ymd);
    return found >= 0 ? found + 1 : 1;
  };

  interface LaneRow {
    id: string;
    topicId: string | null;
    name: string;
    status: TopicStatus;
    slot: number;
    items: CalendarSessionItem[];
    span: { startDate: string; endDate: string } | null;
  }

  const topicStatusById = new Map(cal.topics.map((t) => [t.id, t.status]));
  const rows: LaneRow[] = [];
  if (groupBy === 'repo') {
    const byRepo = new Map<string, CalendarSessionItem[]>();
    for (const s of cal.sessions) {
      const key = isUnknownRepo(s.project) ? '(no project)' : s.project!;
      const list = byRepo.get(key) ?? [];
      list.push(s);
      byRepo.set(key, list);
    }
    for (const [repoKey, items] of byRepo.entries()) {
      const missing = repoKey === '(no project)';
      rows.push({
        id: repoKey,
        topicId: null,
        name: missing ? bi('未识别仓库', 'No repo') : shortProject(repoKey),
        status: 'active',
        slot: missing ? 0 : colorSlot(repoKey),
        items,
        span: null,
      });
    }
  } else {
    const topicSpanMap = new Map(cal.topicSpans.map((sp) => [sp.topicId, sp]));
    const byTopic = new Map<string, { name: string; topicId: string | null; items: CalendarSessionItem[] }>();
    for (const s of cal.sessions) {
      const primary = s.topicLinks[0];
      const key = primary ? primary.topicId : s.topicsReviewed ? ADHOC_GROUP_ID : '__unclassified__';
      const cur = byTopic.get(key) ?? {
        name: primary
          ? primary.topicName
          : s.topicsReviewed
            ? bi('临时对话', 'Ad-hoc')
            : bi('待归类', 'Unclassified'),
        topicId: primary ? primary.topicId : null,
        items: [],
      };
      cur.items.push(s);
      byTopic.set(key, cur);
    }
    for (const [key, v] of byTopic.entries()) {
      const sp = v.topicId ? topicSpanMap.get(v.topicId) : undefined;
      rows.push({
        id: key,
        topicId: v.topicId,
        name: v.name,
        status: v.topicId ? (topicStatusById.get(v.topicId) ?? 'active') : 'active',
        slot: v.topicId ? colorSlot(v.topicId) : 0,
        items: v.items,
        span: sp && sp.isMultiDay ? { startDate: sp.startDate, endDate: sp.endDate } : null,
      });
    }
  }

  rows.sort((a, b) => {
    const rankOf = (id: string) =>
      id === ADHOC_GROUP_ID ? 2 : id === '__unclassified__' || id === '(no project)' ? 1 : 0;
    const ra = rankOf(a.id);
    const rb = rankOf(b.id);
    if (ra !== rb) return ra - rb;
    const fa = a.items.reduce((acc, s) => acc + (s.focusTimeMs || s.agentTimeMs), 0);
    const fb = b.items.reduce((acc, s) => acc + (s.focusTimeMs || s.agentTimeMs), 0);
    return fb - fa || b.items.length - a.items.length;
  });

  if (rows.length === 0) {
    return (
      <div style={{ padding: '24px 0', fontSize: 13.5, color: 'var(--ink-3)' }}>
        {bi('本周暂无符合条件的对话记录。', 'No matching sessions this week.')}
      </div>
    );
  }

  return (
    <div className="week-table-frame">
      <div className="week-scroll thin-scroll">
        <div className="week-inner">
          {/* Header Row */}
          <div className="week-head-grid">
            <div style={{ padding: '10px 16px', fontSize: 12, fontWeight: 500, color: 'var(--ink-3)' }}>
              {groupBy === 'topic' ? bi('事情', 'Topic') : bi('仓库', 'Repo')}
            </div>
            {weekDays.map((d) => (
              <button
                key={d.ymd}
                type="button"
                className="hair-l"
                onClick={() => onJumpDay(d.ms)}
                style={{
                  padding: '8px 6px',
                  textAlign: 'center',
                  cursor: 'pointer',
                  transition: 'background 100ms ease',
                }}
              >
                <span style={{ fontSize: 12, color: d.today ? 'var(--accent)' : 'var(--ink-3)' }}>{d.dow}</span>
                <span
                  className="num"
                  style={{
                    marginLeft: 5,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 21,
                    height: 21,
                    borderRadius: '50%',
                    fontSize: 12,
                    fontWeight: 600,
                    background: d.today ? 'var(--accent)' : 'transparent',
                    color: d.today ? '#fff' : 'var(--ink)',
                  }}
                >
                  {d.day}
                </span>
              </button>
            ))}
          </div>

          {/* Active Lanes */}
          {rows.map((row, rIdx) => {
            const multi = row.items.filter((s) => s.endDate > s.startDate);
            const single = row.items.filter((s) => s.endDate === s.startDate);
            const totalMs = row.items.reduce((acc, s) => acc + (s.focusTimeMs || s.agentTimeMs), 0);
            const droppable = groupBy === 'topic';

            return (
              <div
                key={row.id}
                className={`week-lane-grid ${rIdx > 0 ? 'hair-t' : ''} ${dragOverRow === row.id ? 'drop-ring' : ''}`}
                onDragOver={(e) => {
                  if (!droppable) return;
                  e.preventDefault();
                  setDragOverRow(row.id);
                }}
                onDragLeave={() => {
                  if (dragOverRow === row.id) setDragOverRow(null);
                }}
                onDrop={(e) => {
                  if (!droppable) return;
                  e.preventDefault();
                  setDragOverRow(null);
                  const sid = e.dataTransfer.getData('text/plain');
                  if (sid) void onAssignTopic(sid, row.topicId);
                }}
              >
                {/* Left Row Label */}
                <div
                  className="hair-r"
                  style={{
                    padding: '12px 14px',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'flex-start',
                    gap: 4,
                    minWidth: 0,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => row.topicId && onSelectTopic(row.topicId)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      textAlign: 'left',
                      fontSize: 13.5,
                      fontWeight: 500,
                      color: row.id === ADHOC_GROUP_ID ? 'var(--ink-3)' : undefined,
                      cursor: row.topicId ? 'pointer' : 'default',
                      minWidth: 0,
                    }}
                  >
                    <TopicGlyph status={row.status} colorIdx={row.slot} />
                    <span className="truncate">{row.name}</span>
                  </button>
                  <div className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)', paddingLeft: 15 }}>
                    {bi(
                      `${row.items.length} 场`,
                      `${row.items.length} ${row.items.length === 1 ? 'session' : 'sessions'}`,
                    )}
                    {totalMs > 0 ? ` · ${fmtDuration(totalMs)}` : ''}
                  </div>
                </div>

                {/* Right 7-Day Track */}
                <div style={{ position: 'relative', padding: '8px 0', minHeight: 74 }}>
                  {/* Background Column Hairlines */}
                  <div
                    className="week-7"
                    style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
                  >
                    {weekDays.map((d, ci) => (
                      <div
                        key={d.ymd}
                        className={ci > 0 ? 'hair-l' : ''}
                        style={{
                          background: d.today ? 'color-mix(in srgb, var(--accent) 2.6%, transparent)' : 'transparent',
                        }}
                      />
                    ))}
                  </div>

                  <div style={{ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {/* Topic Span Bar */}
                    {row.span && (
                      <div className="week-7" style={{ padding: '0 6px' }}>
                        {(() => {
                          const c1 = colIndex(row.span.startDate);
                          const c2 = colIndex(row.span.endDate);
                          return (
                            <button
                              type="button"
                              className={`span-${row.slot}`}
                              onClick={() => row.topicId && onSelectTopic(row.topicId)}
                              style={{
                                gridColumn: `${c1} / span ${Math.max(1, c2 - c1 + 1)}`,
                                height: 22,
                                padding: '0 8px',
                                borderRadius: 5,
                                fontSize: 11.5,
                                fontWeight: 500,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                cursor: row.topicId ? 'pointer' : 'default',
                              }}
                            >
                              <span className="truncate">{row.name}</span>
                              <span className="num" style={{ opacity: 0.78, marginLeft: 8, flexShrink: 0 }}>
                                {fmtMonthDay(row.span.startDate)}–{row.span.endDate.slice(8).replace(/^0/, '')}
                              </span>
                            </button>
                          );
                        })()}
                      </div>
                    )}

                    {/* Multi-day Session Bars (max 3 shown to prevent bloat) */}
                    {multi.slice(0, 3).map((s) => {
                      const c1 = colIndex(s.startDate);
                      const c2 = colIndex(s.endDate);
                      return (
                        <div key={s.id} className="week-7" style={{ padding: '0 6px' }}>
                          <div
                            draggable={droppable}
                            onDragStart={(e) => e.dataTransfer.setData('text/plain', s.id)}
                            onClick={() => onOpenSession(s.id)}
                            className={`ev-${row.slot}`}
                            style={{
                              gridColumn: `${c1} / span ${Math.max(1, c2 - c1 + 1)}`,
                              borderRadius: 6,
                              padding: '5px 8px',
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              minWidth: 0,
                            }}
                          >
                            <span className="truncate" style={{ fontSize: 12.5, fontWeight: 500 }}>
                              {sessionDisplayTitle(s)}
                            </span>
                            <span
                              className="num"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                fontSize: 11,
                                color: 'var(--ink-2)',
                                flexShrink: 0,
                              }}
                            >
                              <AgentMark agent={s.agent} size={10.5} />
                              <span>{getAgentMeta(s.agent).short}</span>
                            </span>
                          </div>
                        </div>
                      );
                    })}

                    {/* Single-day Session Cells (Max 2 Cards + "+N 场 ›") */}
                    <div className="week-7" style={{ padding: '0 6px', columnGap: 6 }}>
                      {weekDays.map((d) => {
                        const list = single
                          .filter((s) => s.startDate === d.ymd)
                          .sort((a, b) => (b.focusTimeMs || b.agentTimeMs) - (a.focusTimeMs || a.agentTimeMs));
                        const shown = list.slice(0, 2);
                        const extra = list.length - shown.length;
                        return (
                          <div key={d.ymd} style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                            {shown.map((s) => (
                              <div
                                key={s.id}
                                draggable={droppable}
                                onDragStart={(e) => e.dataTransfer.setData('text/plain', s.id)}
                                onClick={() => onOpenSession(s.id)}
                                className={`ev-${row.slot}`}
                                style={{
                                  borderRadius: 6,
                                  padding: '6px 8px',
                                  cursor: 'pointer',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 4,
                                  minWidth: 0,
                                }}
                              >
                                <div className="clamp-2" style={{ fontSize: 12.5, fontWeight: 500, lineHeight: 1.35 }}>
                                  {sessionDisplayTitle(s)}
                                </div>
                                <div
                                  className="num"
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    fontSize: 11,
                                    color: 'var(--ink-2)',
                                  }}
                                >
                                  <AgentMark agent={s.agent} size={10.5} />
                                  <span className="truncate">
                                    {getAgentMeta(s.agent).short}
                                    {s.focusTimeMs > 0 || s.agentTimeMs > 0
                                      ? ` · ${fmtDuration(s.focusTimeMs || s.agentTimeMs)}`
                                      : ''}
                                  </span>
                                </div>
                              </div>
                            ))}

                            {extra > 0 && (
                              <button
                                type="button"
                                className={`txt-${row.slot}`}
                                onClick={() => onOpenCrowdedDay(`${row.name} · ${fmtMonthDay(d.ymd)}`, list)}
                                style={{
                                  width: '100%',
                                  padding: '3px 6px',
                                  borderRadius: 5,
                                  fontSize: 11.5,
                                  fontWeight: 500,
                                  textAlign: 'left',
                                  cursor: 'pointer',
                                }}
                              >
                                {bi(`+${extra} 场 ›`, `+${extra} more ›`)}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* ================= DAY TIMELINE ================= */

function DayTimeline({
  cal,
  weekDays,
  activeYmd,
  groupBy,
  onPickDay,
  onOpenSession,
}: {
  cal: CalendarResponse;
  weekDays: { idx: number; ms: number; ymd: string; day: number; dow: string; today: boolean }[];
  activeYmd: string;
  groupBy: 'topic' | 'repo';
  onPickDay: (ms: number) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { bi, fmtDuration } = useI18n();
  const byHour = new Map<number, CalendarSessionItem[]>();
  for (const s of cal.sessions) {
    const hr = new Date(s.startedAt).getHours();
    const list = byHour.get(hr) ?? [];
    list.push(s);
    byHour.set(hr, list);
  }

  const baseHours = [9, 10, 11, 12, 14, 15, 16, 17, 20, 22, 23];
  const hours = [...new Set([...baseHours, ...byHour.keys()])].sort((a, b) => a - b);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto', paddingBottom: 2 }}>
        {weekDays.map((d) => {
          const on = d.ymd === activeYmd;
          return (
            <button
              key={d.ymd}
              type="button"
              onClick={() => onPickDay(d.ms)}
              style={{
                height: 28,
                padding: '0 11px',
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 500,
                whiteSpace: 'nowrap',
                cursor: 'pointer',
                background: on ? 'var(--ink)' : 'transparent',
                color: on ? 'var(--canvas)' : 'var(--ink-2)',
              }}
            >
              {d.dow} {d.day}
            </button>
          );
        })}
      </div>

      <div className="hair-all" style={{ borderRadius: 10, padding: '4px 20px', overflow: 'hidden' }}>
        {hours.map((hr, idx) => {
          const items = byHour.get(hr) ?? [];
          return (
            <div
              key={hr}
              className={idx > 0 ? 'hair-t' : ''}
              style={{ display: 'grid', gridTemplateColumns: '54px 1fr', minHeight: 46, alignItems: 'start' }}
            >
              <div className="num" style={{ padding: '11px 0', fontSize: 12, color: 'var(--ink-3)' }}>
                {String(hr).padStart(2, '0')}:00
              </div>
              <div style={{ padding: '8px 0 8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                {items.map((s) => {
                  const link = s.topicLinks[0];
                  const repoMissing = isUnknownRepo(s.project);
                  const slot =
                    groupBy === 'repo'
                      ? repoMissing
                        ? 0
                        : colorSlot(s.project!)
                      : link
                        ? colorSlot(link.topicId)
                        : 0;
                  const subtitle =
                    groupBy === 'repo'
                      ? repoMissing
                        ? bi('未识别仓库', 'No repo')
                        : shortProject(s.project)
                      : link
                        ? link.topicName
                        : s.topicsReviewed
                          ? bi('临时对话', 'Ad-hoc')
                          : bi('待归类', 'Unclassified');
                  return (
                    <div
                      key={s.id}
                      onClick={() => onOpenSession(s.id)}
                      className={`ev-${slot}`}
                      style={{
                        borderRadius: 6,
                        padding: '8px 12px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="truncate" style={{ fontSize: 13.5, fontWeight: 500 }}>
                          {sessionDisplayTitle(s)}
                        </div>
                        <div className="num" style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                          {formatLocalTime(s.startedAt)} · {subtitle}
                        </div>
                      </div>
                      <span
                        className="num"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          color: 'var(--ink-2)',
                          flexShrink: 0,
                        }}
                      >
                        <AgentMark agent={s.agent} size={11.5} />
                        <span>
                          {getAgentMeta(s.agent).short}
                          {s.focusTimeMs > 0 || s.agentTimeMs > 0
                            ? ` · ${fmtDuration(s.focusTimeMs || s.agentTimeMs)}`
                            : ''}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ================= MONTH GRID ================= */

function MonthGrid({
  cal,
  anchorMs,
  todayYmd,
  groupBy,
  onJumpDay,
  onSelectTopic,
}: {
  cal: CalendarResponse;
  anchorMs: number;
  todayYmd: string;
  groupBy: 'topic' | 'repo';
  onJumpDay: (ms: number) => void;
  onSelectTopic: (topicId: string) => void;
}) {
  const { bi, dowMon } = useI18n();
  const weeks = monthGridWeeks(anchorMs);
  const heatMap = new Map(cal.dayHeat.map((h) => [h.date, h]));

  const repoSpans = useMemo(() => {
    const rawList: CalendarRepoSpan[] =
      cal.repoSpans && cal.repoSpans.length > 0
        ? cal.repoSpans
        : (() => {
            const map = new Map<string, CalendarRepoSpan>();
            for (const s of cal.sessions) {
              const missing = isUnknownRepo(s.project);
              const repoKey = missing ? null : s.project!;
              const k = repoKey ?? '__no_repo__';
              const cur = map.get(k);
              if (!cur) {
                map.set(k, {
                  repoKey,
                  name: repoKey ?? '(no project)',
                  startedAt: s.startedAt,
                  lastActiveAt: s.lastActiveAt,
                  startDate: s.startDate,
                  endDate: s.endDate,
                  isMultiDay: s.startDate !== s.endDate,
                  sessionCount: 1,
                  agentTimeMs: s.agentTimeMs,
                  focusTimeMs: s.focusTimeMs,
                });
              } else {
                if (s.startedAt < cur.startedAt) {
                  cur.startedAt = s.startedAt;
                  cur.startDate = s.startDate;
                }
                if (s.lastActiveAt > cur.lastActiveAt) {
                  cur.lastActiveAt = s.lastActiveAt;
                  cur.endDate = s.endDate;
                }
                cur.isMultiDay = cur.startDate !== cur.endDate;
                cur.sessionCount += 1;
                cur.agentTimeMs += s.agentTimeMs;
                cur.focusTimeMs += s.focusTimeMs;
              }
            }
            return [...map.values()];
          })();

    // Merge spans that represent the same repository across different machines/paths (same shortProject name)
    const merged = new Map<
      string,
      CalendarRepoSpan & { matchKeys: Set<string | null>; displayName: string }
    >();
    for (const sp of rawList) {
      const displayName = sp.repoKey ? shortProject(sp.name) : '__no_repo__';
      const cur = merged.get(displayName);
      if (!cur) {
        merged.set(displayName, {
          ...sp,
          matchKeys: new Set([sp.repoKey]),
          displayName,
        });
      } else {
        cur.matchKeys.add(sp.repoKey);
        if (sp.startedAt < cur.startedAt) {
          cur.startedAt = sp.startedAt;
          cur.startDate = sp.startDate;
        }
        if (sp.lastActiveAt > cur.lastActiveAt) {
          cur.lastActiveAt = sp.lastActiveAt;
          cur.endDate = sp.endDate;
        }
        cur.isMultiDay = cur.startDate !== cur.endDate;
        cur.sessionCount += sp.sessionCount;
        cur.agentTimeMs += sp.agentTimeMs;
        cur.focusTimeMs += sp.focusTimeMs;
      }
    }

    return [...merged.values()].sort((a, b) => {
      if (a.repoKey === null && b.repoKey !== null) return 1;
      if (a.repoKey !== null && b.repoKey === null) return -1;
      return b.sessionCount - a.sessionCount || b.lastActiveAt - a.lastActiveAt;
    });
  }, [cal.repoSpans, cal.sessions]);

  // Month-level distinct slot assignment so the same topic/repo keeps one color across weeks
  // while top stacked bars never collide on the same hue.
  const topicSlotMap = useMemo(() => {
    const ordered = [...cal.topicSpans].sort((a, b) => b.sessionCount - a.sessionCount || b.lastActiveAt - a.lastActiveAt);
    const slots = assignDistinctSlots(ordered, (sp) => sp.topicId);
    const map = new Map<string, number>();
    ordered.forEach((sp, i) => map.set(sp.topicId, slots[i]!));
    return map;
  }, [cal.topicSpans]);

  const repoSlotMap = useMemo(() => {
    const slots = assignDistinctSlots(repoSpans, (sp) => (sp.repoKey ? sp.displayName : null));
    const map = new Map<string, number>();
    repoSpans.forEach((sp, i) => map.set(sp.displayName, sp.repoKey ? slots[i]! : 0));
    return map;
  }, [repoSpans]);

  const jumpRepoSpan = (
    sp: CalendarRepoSpan & { matchKeys: Set<string | null> },
    wk: { ymd: string; ms: number }[],
    fallbackIdx: number,
  ) => {
    const wStart = wk[0]!.ymd;
    const wEnd = wk[6]!.ymd;
    let latestMs: number | null = null;
    for (const s of cal.sessions) {
      const sKey = isUnknownRepo(s.project) ? null : s.project!;
      if (!sp.matchKeys.has(sKey)) continue;
      if (s.endDate >= wStart && s.startDate <= wEnd) {
        const activeDate = s.endDate <= wEnd ? s.endDate : wEnd;
        const matched = wk.find((c) => c.ymd === activeDate);
        if (matched && (latestMs === null || matched.ms > latestMs)) {
          latestMs = matched.ms;
        }
      }
    }
    onJumpDay(latestMs ?? wk[fallbackIdx]!.ms);
  };

  return (
    <div className="hair-all" style={{ borderRadius: 10, overflow: 'hidden' }}>
      <div
        className="month-7 hair-b"
        style={{ textAlign: 'center', fontSize: 12, fontWeight: 500, color: 'var(--ink-3)', padding: '8px 0' }}
      >
        {dowMon.map((w) => (
          <div key={w}>{w}</div>
        ))}
      </div>

      {weeks.map((wk, wi) => {
        const wStart = wk[0]!.ymd;
        const wEnd = wk[6]!.ymd;
        const wkTopicSpans =
          groupBy === 'topic'
            ? cal.topicSpans
                .filter((sp) => sp.startDate <= wEnd && sp.endDate >= wStart)
                .sort((a, b) => b.sessionCount - a.sessionCount)
            : [];
        const wkRepoSpans =
          groupBy === 'repo'
            ? repoSpans
                .filter((sp) => sp.startDate <= wEnd && sp.endDate >= wStart)
                .sort((a, b) => {
                  if (a.repoKey === null && b.repoKey !== null) return 1;
                  if (a.repoKey !== null && b.repoKey === null) return -1;
                  return b.sessionCount - a.sessionCount || b.lastActiveAt - a.lastActiveAt;
                })
            : [];

        return (
          <div
            key={wStart}
            className={wi > 0 ? 'hair-t' : ''}
            style={{ position: 'relative', minHeight: 106, paddingBottom: 8 }}
          >
            <div className="month-7" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
              {wk.map((c, ci) => (
                <div key={c.ymd} className={ci > 0 ? 'hair-l' : ''} style={{ opacity: c.inMonth ? 1 : 0.35 }} />
              ))}
            </div>

            <div style={{ position: 'relative', zIndex: 1 }}>
              <div className="month-7">
                {wk.map((c) => {
                  const isToday = c.ymd === todayYmd;
                  const heat = heatMap.get(c.ymd);
                  return (
                    <button
                      key={c.ymd}
                      type="button"
                      onClick={() => onJumpDay(c.ms)}
                      style={{
                        padding: '6px 6px 4px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        cursor: 'pointer',
                      }}
                    >
                      <span
                        className="num"
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: '50%',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: 12,
                          fontWeight: 500,
                          background: isToday ? 'var(--accent)' : 'transparent',
                          color: isToday ? '#fff' : c.inMonth ? 'var(--ink)' : 'var(--ink-3)',
                        }}
                      >
                        {c.day}
                      </span>
                      {heat && heat.sessionCount > 0 && (
                        <span className="num" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                          {heat.sessionCount}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, padding: '2px 4px 0' }}>
                {groupBy === 'topic'
                  ? wkTopicSpans.slice(0, 3).map((sp) => {
                      const sIdx = Math.max(0, wk.findIndex((c) => c.ymd >= sp.startDate));
                      let eIdx = 6;
                      for (let i = 6; i >= 0; i -= 1) {
                        if (wk[i]!.ymd <= sp.endDate) {
                          eIdx = i;
                          break;
                        }
                      }
                      if (eIdx < sIdx) return null;
                      const slot = topicSlotMap.get(sp.topicId) ?? colorSlot(sp.topicId);
                      return (
                        <div key={sp.topicId} className="month-7">
                          <button
                            type="button"
                            className={`span-${slot} truncate`}
                            onClick={() => onSelectTopic(sp.topicId)}
                            style={{
                              gridColumn: `${sIdx + 1} / span ${eIdx - sIdx + 1}`,
                              height: 20,
                              padding: '0 7px',
                              borderRadius: 4,
                              fontSize: 11.5,
                              fontWeight: 500,
                              textAlign: 'left',
                              cursor: 'pointer',
                            }}
                          >
                            {sp.name}
                          </button>
                        </div>
                      );
                    })
                  : wkRepoSpans.slice(0, 3).map((sp) => {
                      const sIdx = Math.max(0, wk.findIndex((c) => c.ymd >= sp.startDate));
                      let eIdx = 6;
                      for (let i = 6; i >= 0; i -= 1) {
                        if (wk[i]!.ymd <= sp.endDate) {
                          eIdx = i;
                          break;
                        }
                      }
                      if (eIdx < sIdx) return null;
                      const slot = repoSlotMap.get(sp.displayName) ?? (sp.repoKey ? colorSlot(sp.displayName) : 0);
                      const label = sp.repoKey ? sp.displayName : bi('未识别仓库', 'No repo');
                      return (
                        <div key={sp.displayName} className="month-7">
                          <button
                            type="button"
                            className={`span-${slot} truncate`}
                            onClick={() => jumpRepoSpan(sp, wk, eIdx)}
                            title={
                              sp.repoKey
                                ? `${sp.name} · ${bi(`${sp.sessionCount} 场，点击查看日视图`, `${sp.sessionCount}s · view day`)}`
                                : bi(`未识别仓库 · ${sp.sessionCount} 场`, `No repo · ${sp.sessionCount}s`)
                            }
                            style={{
                              gridColumn: `${sIdx + 1} / span ${eIdx - sIdx + 1}`,
                              height: 20,
                              padding: '0 7px',
                              borderRadius: 4,
                              fontSize: 11.5,
                              fontWeight: 500,
                              textAlign: 'left',
                              cursor: 'pointer',
                            }}
                          >
                            {label}
                          </button>
                        </div>
                      );
                    })}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

