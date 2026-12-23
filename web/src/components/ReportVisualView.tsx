import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ADHOC_GROUP_ID, api, formatLocalDate, formatTokenCount, isUnknownRepo, shortProject } from '../api.ts';
import type { AnnualSummaryResponse, DashboardGroup, InsightItem, OverviewResponse, ScopeFilter } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { getAgentMeta } from './AgentBadge.tsx';
import { MarkdownView } from './MarkdownView.tsx';
import {
  buildRhythmSeries,
  computeReportHighlights,
  extractBulletBadge,
  formatShortYmd,
  matchGroupToCardId,
  parseReportMarkdown,
  shouldFallbackToRepoGroups,
} from './report-visual-utils.ts';

export {
  buildRhythmSeries,
  computeReportHighlights,
  extractBulletBadge,
  matchGroupToCardId,
  parseReportMarkdown,
  shouldFallbackToRepoGroups,
};

const TOPIC_PALETTE = [
  'var(--c-blue)',
  'var(--c-green)',
  'var(--c-amber)',
  'var(--c-plum)',
  'var(--c-rose)',
  'var(--c-teal)',
] as const;

interface CachedReportStats {
  overview: OverviewResponse;
  annual: AnnualSummaryResponse | null;
  groupMode: 'topic' | 'repo';
}

const MAX_REPORT_STATS_CACHE = 24;
const reportStatsCache = new Map<string, CachedReportStats>();

function writeReportStatsCache(key: string, entry: CachedReportStats): void {
  if (reportStatsCache.has(key)) reportStatsCache.delete(key);
  reportStatsCache.set(key, entry);
  while (reportStatsCache.size > MAX_REPORT_STATS_CACHE) {
    const oldest = reportStatsCache.keys().next().value;
    if (oldest === undefined) break;
    reportStatsCache.delete(oldest);
  }
}

interface ReportVisualViewProps {
  report: InsightItem;
  gap: number;
  refreshKey: number;
  fullCalendarYear: number | null;
  evidenceCount: number;
  evidenceSlot?: ReactNode;
}

interface DistributionRow {
  key: string;
  name: string;
  color: string;
  focusTimeMs: number;
  focusShare: number;
  agentTimeMs: number;
  sessions: number;
  targetCardId: string | null;
}

interface TocEntry {
  id: string;
  label: string;
  sub: boolean;
}

function formatCompactPeak(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins >= 60) {
    const hrs = Math.round(mins / 60);
    return `${hrs}h`;
  }
  return `${Math.max(1, mins)}m`;
}

export function ReportVisualView({
  report,
  gap,
  refreshKey,
  fullCalendarYear,
  evidenceCount,
  evidenceSlot,
}: ReportVisualViewProps) {
  const { bi, isEn, fmtDuration } = useI18n();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const reqSeqRef = useRef(0);

  const days = Math.max(1, Math.round((report.periodEnd - report.periodStart) / 86_400_000));
  const isSingleDay = days <= 1;
  const startYmd = formatLocalDate(report.periodStart);
  const endInclusiveYmd = formatLocalDate(Math.max(report.periodStart, report.periodEnd - 1));
  // Always honor the report's own scope rather than the global sidebar workScope filter.
  const reportScope: ScopeFilter = report.scope ?? 'all';
  const cacheKey = `${report.periodStart}|${report.periodEnd}|${reportScope}|${gap}|${fullCalendarYear ?? ''}|${refreshKey}`;

  const [fetched, setFetched] = useState<{
    key: string;
    overview: OverviewResponse | null;
    annual: AnnualSummaryResponse | null;
    groupMode: 'topic' | 'repo';
    loading: boolean;
  }>(() => {
    const hit = reportStatsCache.get(cacheKey);
    return hit
      ? { key: cacheKey, overview: hit.overview, annual: hit.annual, groupMode: hit.groupMode, loading: false }
      : { key: '', overview: null, annual: null, groupMode: 'topic', loading: true };
  });
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [activeTocId, setActiveTocId] = useState<string>('');
  const [highlightedCardId, setHighlightedCardId] = useState<string | null>(null);

  // Gate rendering strictly by `cacheKey` so a previous report's charts can never flash above a new report.
  const cachedSync = reportStatsCache.get(cacheKey);
  const overview = cachedSync ? cachedSync.overview : fetched.key === cacheKey ? fetched.overview : null;
  const annual = cachedSync ? cachedSync.annual : fetched.key === cacheKey ? fetched.annual : null;
  const groupMode: 'topic' | 'repo' = cachedSync
    ? cachedSync.groupMode
    : fetched.key === cacheKey
      ? fetched.groupMode
      : 'topic';
  const statsLoading = cachedSync ? false : fetched.key === cacheKey ? fetched.loading : true;

  useEffect(() => {
    setHoveredIdx(null);
    const hit = reportStatsCache.get(cacheKey);
    if (hit) {
      setFetched({
        key: cacheKey,
        overview: hit.overview,
        annual: hit.annual,
        groupMode: hit.groupMode,
        loading: false,
      });
      return;
    }

    const seq = ++reqSeqRef.current;
    const ctrl = new AbortController();
    setFetched({ key: cacheKey, overview: null, annual: null, groupMode: 'topic', loading: true });

    const load = async (): Promise<CachedReportStats | null> => {
      if (fullCalendarYear !== null) {
        // Single request: annualSummary embeds its already-computed compact dashboardOverview.
        const annTopic = await api.annualSummary(
          { year: fullCalendarYear, gap, groupBy: 'topic', scope: reportScope, includeOverview: true },
          ctrl.signal,
        );
        let finalAnn: AnnualSummaryResponse = annTopic;
        let finalOv: OverviewResponse | null = annTopic.overview ?? null;
        let finalMode: 'topic' | 'repo' = 'topic';
        if (!finalOv) {
          finalOv = await api.overview(
            { from: report.periodStart, to: report.periodEnd, gap, groupBy: 'topic', scope: reportScope, compact: true },
            ctrl.signal,
          );
        }
        if (shouldFallbackToRepoGroups(finalOv.groups)) {
          try {
            const annRepo = await api.annualSummary(
              { year: fullCalendarYear, gap, groupBy: 'repo', scope: reportScope, includeOverview: true },
              ctrl.signal,
            );
            const repoOv = annRepo.overview ?? null;
            if (repoOv && repoOv.groups.some((g) => g.sessions > 0 || g.focusTimeMs > 0 || g.agentTimeMs > 0)) {
              finalAnn = annRepo;
              finalOv = repoOv;
              finalMode = 'repo';
            }
          } catch {
            // Keep topic annual summary if repo fallback fails
          }
        }
        return { overview: finalOv, annual: finalAnn, groupMode: finalMode };
      }

      const topicOv = await api.overview(
        {
          from: report.periodStart,
          to: report.periodEnd,
          gap,
          groupBy: 'topic',
          scope: reportScope,
          compact: true,
        },
        ctrl.signal,
      );
      let finalOv = topicOv;
      let finalMode: 'topic' | 'repo' = 'topic';
      if (shouldFallbackToRepoGroups(topicOv.groups)) {
        try {
          const repoOv = await api.overview(
            {
              from: report.periodStart,
              to: report.periodEnd,
              gap,
              groupBy: 'repo',
              scope: reportScope,
              compact: true,
            },
            ctrl.signal,
          );
          if (repoOv.groups.some((g) => g.sessions > 0 || g.focusTimeMs > 0 || g.agentTimeMs > 0)) {
            finalOv = repoOv;
            finalMode = 'repo';
          }
        } catch {
          // Keep topic overview if repo fallback fails
        }
      }
      return { overview: finalOv, annual: null, groupMode: finalMode };
    };

    load()
      .then((result) => {
        if (seq !== reqSeqRef.current) return;
        if (result) {
          writeReportStatsCache(cacheKey, result);
          setFetched({
            key: cacheKey,
            overview: result.overview,
            annual: result.annual,
            groupMode: result.groupMode,
            loading: false,
          });
        } else {
          setFetched({ key: cacheKey, overview: null, annual: null, groupMode: 'topic', loading: false });
        }
      })
      .catch((err: Error) => {
        if (err.name === 'AbortError' || seq !== reqSeqRef.current) return;
        // Silently hide stats/charts on failure while preserving full report prose.
        setFetched({ key: cacheKey, overview: null, annual: null, groupMode: 'topic', loading: false });
      });

    return () => {
      ctrl.abort();
    };
  }, [cacheKey, report.periodStart, report.periodEnd, reportScope, gap, fullCalendarYear]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const parsed = useMemo(() => parseReportMarkdown(report.body), [report.body]);
  const allCards = useMemo(() => parsed.sections.flatMap((s) => s.cards), [parsed.sections]);

  const highlights = useMemo(() => {
    if (!overview) return null;
    return computeReportHighlights({
      byDay: overview.stats.byDay,
      byHour: overview.stats.byHour,
      tokens: overview.stats.tokens ?? null,
      annual:
        annual !== null
          ? {
              activeDays: annual.activeDays,
              longestStreakDays: annual.longestStreakDays,
              peakDay: annual.peakDay,
              totalTokens: annual.totalTokens,
              latestNight: annual.latestNight,
            }
          : null,
    });
  }, [overview, annual]);

  const rhythm = useMemo(() => {
    if (!overview) return null;
    return buildRhythmSeries({
      startYmd,
      endInclusiveYmd,
      days,
      fullCalendarYear,
      byDay: overview.stats.byDay,
      byHour: overview.stats.byHour,
      annualByMonth: annual?.byMonth ?? null,
      isEn,
    });
  }, [overview, annual, startYmd, endInclusiveYmd, days, fullCalendarYear, isEn]);

  const distributionRows = useMemo<DistributionRow[]>(() => {
    if (!overview) return [];
    const active: DashboardGroup[] = [...overview.groups]
      .filter((g) => g.focusTimeMs > 0 || g.agentTimeMs > 0 || g.sessions > 0)
      .sort((a, b) => b.focusShare - a.focusShare || b.focusTimeMs - a.focusTimeMs || b.sessions - a.sessions);
    if (active.length === 0) return [];

    const totalFocus = active.reduce((acc, g) => acc + g.focusTimeMs, 0);
    const totalAgent = active.reduce((acc, g) => acc + g.agentTimeMs, 0);
    const shareOf = (g: DashboardGroup): number => {
      if (g.focusShare > 0) return Math.round(g.focusShare);
      if (totalFocus > 0) return Math.round((g.focusTimeMs / totalFocus) * 100);
      if (totalAgent > 0) return Math.round((g.agentTimeMs / totalAgent) * 100);
      return 0;
    };

    const top = active.slice(0, 6);
    const rest = active.slice(6);
    let paletteIdx = 0;
    const rows: DistributionRow[] = top.map((g, idx) => {
      const isUnlinked = g.id === null || g.id === ADHOC_GROUP_ID;
      let displayName: string;
      if (groupMode === 'repo') {
        displayName = isUnknownRepo(g.name) ? bi('未识别仓库', 'Unrecognized repo') : shortProject(g.name);
      } else {
        displayName = isUnlinked ? bi('其他零散对话', 'Other chats') : g.name;
      }
      const isMuted = isUnlinked || (groupMode === 'repo' && isUnknownRepo(g.name));
      const color = isMuted ? 'var(--ink-3)' : TOPIC_PALETTE[paletteIdx++ % TOPIC_PALETTE.length]!;
      return {
        key: `${groupMode}-${g.id ?? 'none'}-${idx}`,
        name: displayName,
        color,
        focusTimeMs: g.focusTimeMs,
        focusShare: shareOf(g),
        agentTimeMs: g.agentTimeMs,
        sessions: g.sessions,
        targetCardId: isMuted ? null : matchGroupToCardId(displayName, allCards),
      };
    });

    if (rest.length > 0) {
      const restFocus = rest.reduce((acc, g) => acc + g.focusTimeMs, 0);
      const restAgent = rest.reduce((acc, g) => acc + g.agentTimeMs, 0);
      const restSessions = rest.reduce((acc, g) => acc + g.sessions, 0);
      const restShare =
        totalFocus > 0
          ? Math.max(1, Math.round((restFocus / totalFocus) * 100))
          : totalAgent > 0
            ? Math.max(1, Math.round((restAgent / totalAgent) * 100))
            : 0;
      rows.push({
        key: `${groupMode}-other-rest`,
        name: bi(`其余 ${rest.length} 项`, `${rest.length} others`),
        color: 'var(--ink-3)',
        focusTimeMs: restFocus,
        focusShare: restShare,
        agentTimeMs: restAgent,
        sessions: restSessions,
        targetCardId: null,
      });
    }
    return rows;
  }, [overview, groupMode, allCards, bi]);

  const hasAnyLinkableRow = distributionRows.some((r) => r.targetCardId !== null);
  const agents = useMemo(() => {
    const src = overview?.agentBreakdown ?? [];
    return src.filter((a) => a.sessions > 0 || a.share > 0);
  }, [overview]);

  const showCharts = Boolean(overview && (distributionRows.length > 0 || (rhythm && rhythm.buckets.length > 0)));
  const showToc = parsed.fallbackMarkdown === null && parsed.sections.length > 0;

  const tocItems = useMemo<TocEntry[]>(() => {
    if (!showToc) return [];
    const items: TocEntry[] = [];
    if (parsed.leadMarkdown) {
      items.push({ id: 'report-sec-lead', label: parsed.leadTitle ?? bi('核心摘要', 'Summary'), sub: false });
    }
    if (showCharts) {
      items.push({ id: 'report-sec-charts', label: bi('数据与节奏', 'Data & Rhythm'), sub: false });
    }
    let subBudget = 8;
    for (const sec of parsed.sections) {
      items.push({ id: sec.id, label: `${sec.index} ${sec.title}`, sub: false });
      for (const card of sec.cards) {
        if (subBudget <= 0) break;
        items.push({ id: card.id, label: card.title, sub: true });
        subBudget -= 1;
      }
    }
    if (evidenceCount > 0) {
      items.push({
        id: 'report-sec-evidence',
        label: bi(`引用对话 (${evidenceCount})`, `Sources (${evidenceCount})`),
        sub: false,
      });
    }
    return items;
  }, [showToc, parsed, showCharts, evidenceCount, bi]);

  // Scrollspy anchored to the real desktop scroll container (.mac-main-col) as well as window on narrow viewports.
  useEffect(() => {
    if (tocItems.length === 0) {
      setActiveTocId('');
      return;
    }
    const scrollHost = rootRef.current?.closest('.mac-main-col') ?? null;
    const updateActive = () => {
      const hostTop = scrollHost ? scrollHost.getBoundingClientRect().top : 0;
      const threshold = hostTop + 110;
      let current = tocItems[0]!.id;
      for (const item of tocItems) {
        const el = document.getElementById(item.id);
        if (el && el.getBoundingClientRect().top <= threshold) {
          current = item.id;
        }
      }
      setActiveTocId(current);
    };
    updateActive();
    scrollHost?.addEventListener('scroll', updateActive, { passive: true });
    window.addEventListener('scroll', updateActive, { passive: true });
    window.addEventListener('resize', updateActive, { passive: true });
    return () => {
      scrollHost?.removeEventListener('scroll', updateActive);
      window.removeEventListener('scroll', updateActive);
      window.removeEventListener('resize', updateActive);
    };
  }, [tocItems]);

  const scrollToId = (targetId: string, highlight = false) => {
    const el = document.getElementById(targetId);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setActiveTocId(targetId);
    if (highlight) {
      setHighlightedCardId(targetId);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedCardId((prev) => (prev === targetId ? null : prev));
      }, 1100);
    }
  };

  const focusMs = overview?.stats.focus.timeMs ?? 0;
  const agentMs = overview?.stats.agent.timeMs ?? 0;
  const validSessions = overview?.validSessions ?? 0;
  const activeHosts = overview?.activeHosts ?? 0;
  const purePct = overview ? Math.round(overview.pureThinking.ratio) : null;
  const hasAnyStats = Boolean(overview && highlights);

  const highlightItems: { label: string; value: string }[] = [];
  if (hasAnyStats && overview && highlights) {
    if (!isSingleDay) {
      if (highlights.longestStreakDays > 0) {
        const rangeHint =
          highlights.longestStreakRange && highlights.longestStreakDays > 1
            ? `（${formatShortYmd(highlights.longestStreakRange.start)}–${formatShortYmd(highlights.longestStreakRange.end)}）`
            : '';
        highlightItems.push({
          label: bi('最长连续', 'Longest streak'),
          value: bi(`${highlights.longestStreakDays} 天${rangeHint}`, `${highlights.longestStreakDays}d${rangeHint}`),
        });
      }
      if (highlights.peakDay && highlights.peakDay.focusTimeMs > 0) {
        highlightItems.push({
          label: bi('最拼一天', 'Peak day'),
          value: `${formatShortYmd(highlights.peakDay.date)} · ${bi('专注', 'focus')} ${fmtDuration(highlights.peakDay.focusTimeMs)}`,
        });
      }
      if (fullCalendarYear !== null && annual !== null) {
        highlightItems.push({
          label: bi('最晚一次', 'Latest night'),
          value: highlights.latestNight
            ? `${highlights.latestNight.time}（${formatShortYmd(highlights.latestNight.date)}）`
            : bi('零熬夜', 'Zero late nights'),
        });
      }
    } else if (highlights.peakHour) {
      const hh = String(highlights.peakHour.hour).padStart(2, '0');
      const hhNext = String((highlights.peakHour.hour + 1) % 24).padStart(2, '0');
      highlightItems.push({
        label: bi('最活跃时段', 'Peak hour'),
        value: `${hh}:00–${hhNext}:00`,
      });
    }
    if (purePct !== null && validSessions > 0) {
      highlightItems.push({
        label: bi('问答与讨论', 'Q&A & discussion'),
        value: `${purePct}%`,
      });
    }
  }

  const rhythmTitle = (() => {
    if (!rhythm) return '';
    if (rhythm.granularity === 'hour') return bi('全天活跃时段', 'Hourly Rhythm');
    if (rhythm.granularity === 'month') {
      return fullCalendarYear !== null ? bi('全年节奏', 'Monthly Rhythm') : bi('月度节奏', 'Monthly Rhythm');
    }
    if (days === 7) return bi('本周节奏', 'Weekly Rhythm');
    return bi('每日节奏', 'Daily Rhythm');
  })();

  const rhythmNote = (() => {
    if (!rhythm) return '';
    const peak = rhythm.peakIdx >= 0 ? rhythm.buckets[rhythm.peakIdx] : null;
    const unit =
      rhythm.granularity === 'hour'
        ? bi('按小时专注时长', 'Hourly focus')
        : rhythm.granularity === 'month'
          ? bi('按月专注时长', 'Monthly focus')
          : bi('按天专注时长', 'Daily focus');
    if (!peak) return unit;
    return `${unit} · ${bi('峰值', 'peak')} ${peak.fullLabel}`;
  })();

  const maxBarVal = useMemo(() => {
    if (!rhythm) return 1;
    let m = 0;
    for (const b of rhythm.buckets) {
      const v = rhythm.metric === 'focus' ? b.focusTimeMs : b.agentTimeMs;
      if (v > m) m = v;
    }
    return Math.max(m, 1);
  }, [rhythm]);

  const maxGroupShare = useMemo(
    () => Math.max(...distributionRows.map((r) => r.focusShare), 1),
    [distributionRows],
  );

  const renderTooltipText = (idx: number): string => {
    if (!rhythm) return '';
    const b = rhythm.buckets[idx];
    if (!b) return '';
    if (rhythm.granularity === 'hour') {
      if (b.focusTimeMs <= 0) return `${b.fullLabel} · ${bi('无记录', 'No activity')}`;
      return `${b.fullLabel} · ${bi('专注', 'Focus')} ${fmtDuration(b.focusTimeMs)}`;
    }
    if (b.focusTimeMs <= 0 && b.agentTimeMs <= 0 && !b.sessions) {
      return `${b.fullLabel} · ${bi('无记录', 'No activity')}`;
    }
    const parts = [b.fullLabel];
    if (b.focusTimeMs > 0) parts.push(`${bi('专注', 'Focus')} ${fmtDuration(b.focusTimeMs)}`);
    if (b.agentTimeMs > 0) parts.push(`AI ${fmtDuration(b.agentTimeMs)}`);
    if (rhythm.granularity === 'month' && b.sessions !== undefined && b.sessions > 0) {
      parts.push(bi(`${b.sessions} 场`, `${b.sessions} sessions`));
    }
    return parts.join(' · ');
  };

  return (
    <div ref={rootRef} className="report-visual-root" data-testid="report-visual-view">
      {/* Layer 1: 4-cell KPI strip + objective highlights (non-blocking skeleton while loading) */}
      {statsLoading && !hasAnyStats ? (
        <div className="report-stats-skeleton no-print" aria-hidden="true">
          <div className="report-kpi-grid">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="report-kpi-card report-skel-card">
                <span className="report-skel-line" style={{ width: '42%', height: 10 }} />
                <span className="report-skel-line" style={{ width: '68%', height: 22 }} />
                <span className="report-skel-line" style={{ width: '58%', height: 10 }} />
              </div>
            ))}
          </div>
        </div>
      ) : hasAnyStats && overview && highlights ? (
        <>
          <div className="report-kpi-grid" data-testid="report-kpi-grid">
            <div className="report-kpi-card">
              <span className="report-kpi-label">{bi('我专注', 'I Focused')}</span>
              <span className="report-kpi-value num">{focusMs > 0 ? fmtDuration(focusMs) : '0m'}</span>
              <span className="report-kpi-sub num">
                {isSingleDay
                  ? bi(`共 ${overview.stats.focus.actions} 次互动`, `${overview.stats.focus.actions} actions`)
                  : highlights.activeDays > 0 && focusMs > 0
                    ? bi(
                        `日均 ${fmtDuration(Math.round(focusMs / highlights.activeDays))}（活跃日）`,
                        `Avg ${fmtDuration(Math.round(focusMs / highlights.activeDays))} / active day`,
                      )
                    : bi('暂无专注记录', 'No focus logged')}
              </span>
            </div>

            <div className="report-kpi-card">
              <span className="report-kpi-label">{bi('AI 耗时', 'AI Ran')}</span>
              <span className="report-kpi-value num">{agentMs > 0 ? fmtDuration(agentMs) : '0m'}</span>
              <span className="report-kpi-sub num">
                {focusMs > 0
                  ? bi(`AI 并行 ${(agentMs / focusMs).toFixed(1)}×`, `${(agentMs / focusMs).toFixed(1)}× AI parallel`)
                  : bi(`共 ${overview.stats.turns} 轮`, `${overview.stats.turns} turns`)}
              </span>
            </div>

            <div className="report-kpi-card">
              <span className="report-kpi-label">
                {isSingleDay ? bi('有效对话', 'Sessions') : bi('活跃天数', 'Active Days')}
              </span>
              <span className="report-kpi-value num">
                {isSingleDay
                  ? bi(`${validSessions} 场`, `${validSessions}`)
                  : bi(`${highlights.activeDays} 天`, `${highlights.activeDays}d`)}
              </span>
              <span className="report-kpi-sub num">
                {isSingleDay
                  ? bi(`共 ${overview.stats.turns} 轮`, `${overview.stats.turns} turns`)
                  : bi(`共 ${validSessions.toLocaleString()} 场有效对话`, `${validSessions.toLocaleString()} sessions`)}
              </span>
            </div>

            <div className="report-kpi-card">
              <span className="report-kpi-label">{bi('Token 总量', 'Total Tokens')}</span>
              <span className="report-kpi-value num">
                {highlights.totalTokens > 0 ? formatTokenCount(highlights.totalTokens) : '—'}
              </span>
              <span className="report-kpi-sub num">
                {bi(
                  `跨 ${activeHosts} 台机器 · ${agents.length} 个 CLI`,
                  `${activeHosts} ${activeHosts === 1 ? 'host' : 'hosts'} · ${agents.length} ${agents.length === 1 ? 'CLI' : 'CLIs'}`,
                )}
              </span>
            </div>
          </div>

          {highlightItems.length > 0 && (
            <div className="report-highlights-row num" data-testid="report-highlights-row">
              {highlightItems.map((it, idx) => (
                <span key={it.label} className="report-hl-wrap">
                  {idx > 0 && <span className="report-hl-dot" aria-hidden="true" />}
                  <span className="report-hl-item">
                    {it.label} <strong>{it.value}</strong>
                  </span>
                </span>
              ))}
            </div>
          )}
        </>
      ) : null}

      {/* Lead summary card */}
      {parsed.leadMarkdown && (
        <div className="report-lead-card" id="report-sec-lead">
          <div className="report-lead-eyebrow">{parsed.leadTitle ?? bi('核心摘要', 'Summary')}</div>
          <div className="report-lead-body">
            <MarkdownView text={parsed.leadMarkdown} enhanceReportBadges />
          </div>
        </div>
      )}

      {/* Layer 2: 2-column compact visual charts */}
      {showCharts && overview && rhythm && (
        <div className="report-charts-grid" id="report-sec-charts">
          {/* Left: Topic / Repo distribution */}
          <div className="report-chart-card">
            <div className="report-chart-head">
              <span className="report-chart-title">{bi('投入分布', 'Time Distribution')}</span>
              <span className="report-chart-note">
                {groupMode === 'repo' ? bi('按仓库', 'By repo') : bi('按事情', 'By topic')}
                {hasAnyLinkableRow ? bi(' · 点击跳到正文', ' · click to jump') : ''}
              </span>
            </div>
            {distributionRows.length > 0 ? (
              <div className="report-topic-bars">
                {distributionRows.map((row) => {
                  const widthPct =
                    row.focusShare > 0
                      ? Math.max(4, Math.min(100, (row.focusShare / maxGroupShare) * 100))
                      : 0;
                  const inner = (
                    <>
                      <div className="report-tbar-top">
                        <span className="report-tbar-name-wrap">
                          <span className="report-topic-dot" style={{ background: row.color }} />
                          <span className="report-tbar-name" title={row.name}>
                            {row.name}
                          </span>
                        </span>
                        <span className="report-tbar-meta num">
                          {row.focusTimeMs > 0 ? `${fmtDuration(row.focusTimeMs)} · ` : ''}
                          {row.focusShare}%
                          {row.agentTimeMs > 0 && (
                            <span className="report-tbar-agent"> / AI {fmtDuration(row.agentTimeMs)}</span>
                          )}
                        </span>
                      </div>
                      <div className="report-tbar-track">
                        <div className="report-tbar-fill" style={{ width: `${widthPct}%`, background: row.color }} />
                      </div>
                    </>
                  );
                  if (row.targetCardId) {
                    const target = row.targetCardId;
                    return (
                      <button
                        key={row.key}
                        type="button"
                        className="report-tbar-row is-clickable"
                        onClick={() => scrollToId(target, true)}
                      >
                        {inner}
                      </button>
                    );
                  }
                  return (
                    <div key={row.key} className="report-tbar-row">
                      {inner}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="report-chart-empty">{bi('该周期暂无投入分布数据', 'No distribution data in this period')}</div>
            )}
          </div>

          {/* Right: Adaptive rhythm bar chart (pure CSS bars + HTML labels, crisp hover tooltip) + Agent strip */}
          <div className="report-chart-card">
            <div className="report-chart-head">
              <span className="report-chart-title">{rhythmTitle}</span>
              <span className="report-chart-note num">{rhythmNote}</span>
            </div>
            <div className="report-rhythm-wrap">
              <div
                className={`report-rhythm-plot ${hoveredIdx !== null ? 'is-hovering' : ''}`}
                onMouseLeave={() => setHoveredIdx(null)}
              >
                <div
                  className="report-rhythm-bars"
                  style={{ gap: rhythm.buckets.length > 20 ? 2 : rhythm.buckets.length > 14 ? 4 : 7 }}
                >
                  {rhythm.buckets.map((b, idx) => {
                    const val = rhythm.metric === 'focus' ? b.focusTimeMs : b.agentTimeMs;
                    const ratio = val / maxBarVal;
                    const heightPct = val > 0 ? Math.max(4, Math.round(ratio * 100)) : 0;
                    const isHovered = hoveredIdx === idx;
                    const tone = b.isPeak ? 'peak' : ratio > 0.65 ? 'mid' : val > 0 ? 'idle' : 'empty';
                    const alignCls =
                      idx < rhythm.buckets.length * 0.2
                        ? 'align-left'
                        : idx > rhythm.buckets.length * 0.8
                          ? 'align-right'
                          : 'align-center';
                    return (
                      <div
                        key={b.key}
                        className={`report-rhythm-col ${isHovered ? 'is-active' : ''}`}
                        onMouseEnter={() => setHoveredIdx(idx)}
                      >
                        {isHovered && (
                          <div className={`report-rhythm-tooltip num ${alignCls}`} role="tooltip">
                            {renderTooltipText(idx)}
                          </div>
                        )}
                        <div className="report-rhythm-bar-slot">
                          {b.isPeak && val > 0 && hoveredIdx === null && (
                            <span className="report-rhythm-peak-lbl num">{formatCompactPeak(val)}</span>
                          )}
                          <div
                            className={`report-rhythm-bar tone-${tone}`}
                            style={{
                              height: val > 0 ? `${heightPct}%` : '2px',
                              borderRadius: rhythm.buckets.length > 18 ? '2px 2px 1px 1px' : '4px 4px 1px 1px',
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div
                  className="report-rhythm-axis"
                  style={{ gap: rhythm.buckets.length > 20 ? 2 : rhythm.buckets.length > 14 ? 4 : 7 }}
                >
                  {rhythm.buckets.map((b, idx) => (
                    <span
                      key={b.key}
                      className={`report-rhythm-tick num ${b.isPeak || hoveredIdx === idx ? 'is-peak' : ''}`}
                    >
                      {b.label}
                    </span>
                  ))}
                </div>
              </div>

              {agents.length > 0 && (
                <div className="report-agent-strip">
                  <div className="report-agent-strip-title">{bi('Agent 协作占比', 'Agent Breakdown')}</div>
                  <div className="report-agent-stack">
                    {agents.map((a) => {
                      const meta = getAgentMeta(a.agent);
                      return (
                        <div
                          key={a.agent}
                          className="report-agent-seg"
                          style={{ width: `${Math.max(a.share, 1.5)}%`, background: meta.tint }}
                          title={`${meta.name} ${Math.round(a.share)}%`}
                        />
                      );
                    })}
                  </div>
                  <div className="report-agent-legend">
                    {agents.map((a) => {
                      const meta = getAgentMeta(a.agent);
                      const rounded = Math.round(a.share);
                      const pctLabel = a.share > 0 && rounded === 0 ? '<1%' : `${rounded}%`;
                      return (
                        <span key={a.agent} className="report-agent-leg-item num">
                          <span className="report-agent-leg-dot" style={{ background: meta.tint }} />
                          <span>
                            {meta.name} {pctLabel}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Layer 3: Editorial body (all expanded) + sticky right TOC */}
      {parsed.fallbackMarkdown !== null ? (
        <div className="report-editorial">
          {parsed.fallbackMarkdown ? <MarkdownView text={parsed.fallbackMarkdown} enhanceReportBadges /> : null}
          {evidenceCount > 0 && evidenceSlot && (
            <section id="report-sec-evidence" className="report-sec-block report-evidence-block">
              <div className="report-evidence-title">
                {bi(`引用对话（${evidenceCount}）`, `Sources (${evidenceCount})`)}
              </div>
              {evidenceSlot}
            </section>
          )}
        </div>
      ) : (
        <div className={`report-body-grid ${showToc ? '' : 'no-toc'}`}>
          <div className="report-editorial">
            {parsed.sections.map((sec) => (
              <section key={sec.id} id={sec.id} className="report-sec-block">
                <h2 className="report-sec-h2">
                  <span className="report-sec-num num">{sec.index}</span>
                  <span>{sec.title}</span>
                </h2>
                {sec.cards.length > 0 ? (
                  <>
                    {sec.introMarkdown && <MarkdownView text={sec.introMarkdown} enhanceReportBadges />}
                    <div className="report-sub-cards">
                      {sec.cards.map((card) => (
                        <div
                          key={card.id}
                          id={card.id}
                          className={`report-sub-card ${highlightedCardId === card.id ? 'is-highlighted' : ''}`}
                        >
                          <div className="report-sub-card-head">
                            <h3 className="report-sub-card-title">
                              <span className="report-sub-idx num">{card.index}</span>
                              <span>{card.title}</span>
                            </h3>
                            {card.stat && <span className="report-sub-stat num">{card.stat}</span>}
                          </div>
                          {card.bodyMarkdown && (
                            <div className="report-sub-card-body">
                              <MarkdownView text={card.bodyMarkdown} enhanceReportBadges />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                ) : sec.bodyMarkdown ? (
                  <MarkdownView text={sec.bodyMarkdown} enhanceReportBadges />
                ) : null}
              </section>
            ))}

            {evidenceCount > 0 && evidenceSlot && (
              <section id="report-sec-evidence" className="report-sec-block report-evidence-block">
                <div className="report-evidence-title">
                  {bi(`引用对话（${evidenceCount}）`, `Sources (${evidenceCount})`)}
                </div>
                {evidenceSlot}
              </section>
            )}
          </div>

          {showToc && tocItems.length > 1 && (
            <nav className="report-toc no-print" aria-label={bi('报告目录', 'Table of contents')}>
              <div className="report-toc-label">{bi('目录', 'Contents')}</div>
              {tocItems.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  className={`report-toc-link ${it.sub ? 'is-sub' : ''} ${activeTocId === it.id ? 'active' : ''}`}
                  title={it.label}
                  onClick={() => scrollToId(it.id, it.sub)}
                >
                  {it.label}
                </button>
              ))}
            </nav>
          )}
        </div>
      )}
    </div>
  );
}
