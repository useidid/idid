import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, Copy, Share } from 'lucide-react';
import {
  api,
  formatLocalDate,
  startOfLocalDay,
  startOfLocalWeekMonday,
  stripMarkdown,
} from '../api.ts';
import type {
  HeatmapDay,
  HeatmapResponse,
  InsightItem,
  InsightRangePreset,
  OverviewResponse,
  ReflectionInsightKind,
  ScopeFilter,
} from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, getAgentMeta } from './AgentBadge.tsx';
import { MarkdownView, parseSelfMirrorMarkdown } from './MarkdownView.tsx';
import type { ShareCardPeriod } from './ShareCardModal.tsx';

const INSIGHT_READ_IDS_KEY = 'idid.insights.readIds';

function loadReadInsightIds(): Record<string, string> {
  try {
    const raw = localStorage.getItem(INSIGHT_READ_IDS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object') return parsed as Record<string, string>;
    return {};
  } catch {
    return {};
  }
}

function saveReadInsightIds(map: Record<string, string>): void {
  try {
    localStorage.setItem(INSIGHT_READ_IDS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function formatEvidenceLabel(sp: { sessionId: string; sessionTitle?: string | null }): {
  short: string;
  full: string;
} {
  const cleanTitle = stripMarkdown(sp.sessionTitle);
  if (cleanTitle) {
    const short = cleanTitle.length > 22 ? `${cleanTitle.slice(0, 22)}…` : cleanTitle;
    return { short, full: cleanTitle };
  }
  const fallback = sp.sessionId.split(':').slice(1).join(':').slice(0, 12) || sp.sessionId;
  return { short: fallback, full: sp.sessionId };
}

interface ReflectionLensDef {
  kind: ReflectionInsightKind;
  pluginId: string;
  zhLabel: string;
  enLabel: string;
  zhMethod: string;
  enMethod: string;
  zhSummary: string;
  enSummary: string;
  zhEmptyTitle: string;
  enEmptyTitle: string;
  zhActionTitle: string;
  enActionTitle: string;
  zhCopyBtn: string;
  enCopyBtn: string;
  zhCopyToast: string;
  enCopyToast: string;
  fallbackKind?: 'self-mirror';
}

const REFLECTION_LENSES: readonly ReflectionLensDef[] = [
  {
    kind: 'insight:double-loop',
    pluginId: 'insight-double-loop',
    zhLabel: '习惯与规则',
    enLabel: 'Habits & Rules',
    zhMethod: '阿吉里斯双环学习',
    enMethod: 'Argyris Double-Loop',
    zhSummary: '从反复返工的对话里，总结出可以直接写进 AGENTS.md 的协作规则。',
    enSummary: 'Spot recurring rework habits and turn them into rules for AGENTS.md.',
    zhEmptyTitle: '尚未生成「习惯与规则」洞察',
    enEmptyTitle: 'No Habits & Rules insight yet',
    zhActionTitle: '可写入 AGENTS.md 的协作规则',
    enActionTitle: 'Collaboration Rules for AGENTS.md',
    zhCopyBtn: '复制规则',
    enCopyBtn: 'Copy Rules',
    zhCopyToast: '已复制协作规则',
    enCopyToast: 'Collaboration rules copied',
    fallbackKind: 'self-mirror',
  },
  {
    kind: 'insight:drucker',
    pluginId: 'insight-drucker',
    zhLabel: '时间与投入',
    enLabel: 'Time & Focus',
    zhMethod: '德鲁克时间诊断 × 80/20',
    enMethod: 'Drucker Time Audit × 80/20',
    zhSummary: '看清时间花在主线还是杂活上，找出最值得投入的事。',
    enSummary: 'See whether your time goes to core work or distractions, and spot what pays off most.',
    zhEmptyTitle: '尚未生成「时间与投入」洞察',
    enEmptyTitle: 'No Time & Focus insight yet',
    zhActionTitle: '本周期行动清单',
    enActionTitle: 'Action Checklist',
    zhCopyBtn: '复制清单',
    enCopyBtn: 'Copy Checklist',
    zhCopyToast: '已复制行动清单',
    enCopyToast: 'Action checklist copied',
  },
  {
    kind: 'insight:munger',
    pluginId: 'insight-munger',
    zhLabel: '决策与取舍',
    enLabel: 'Decisions & Trade-offs',
    zhMethod: '芒格逆向思维 × 第一性原理',
    enMethod: 'Munger Inversion × First Principles',
    zhSummary: '回顾关键方案的改动和弯路，看看哪些早点做减法更好。',
    enSummary: 'Review key design pivots and detours to see where simplifying earlier would have helped.',
    zhEmptyTitle: '尚未生成「决策与取舍」洞察',
    enEmptyTitle: 'No Decisions & Trade-offs insight yet',
    zhActionTitle: '本周期行动清单',
    enActionTitle: 'Action Checklist',
    zhCopyBtn: '复制清单',
    enCopyBtn: 'Copy Checklist',
    zhCopyToast: '已复制行动清单',
    enCopyToast: 'Action checklist copied',
  },
  {
    kind: 'insight:aar',
    pluginId: 'insight-aar',
    zhLabel: '卡点与作息',
    enLabel: 'Blockers & Habits',
    zhMethod: 'AAR 事后复盘 × 斯多葛省察',
    enMethod: 'AAR × Stoic Reflection',
    zhSummary: '找出经常卡住、报错中断和深夜加班的原因。',
    enSummary: 'Find what triggers stuck loops, tool errors, and late-night sessions.',
    zhEmptyTitle: '尚未生成「卡点与作息」洞察',
    enEmptyTitle: 'No Blockers & Habits insight yet',
    zhActionTitle: '本周期行动清单',
    enActionTitle: 'Action Checklist',
    zhCopyBtn: '复制清单',
    enCopyBtn: 'Copy Checklist',
    zhCopyToast: '已复制行动清单',
    enCopyToast: 'Action checklist copied',
  },
];

function computeOverviewBounds(preset: InsightRangePreset, now: number): { from: number | 'all'; to: number } {
  const todayStart = startOfLocalDay(now);
  const to = todayStart + 86_400_000;
  if (preset === 'all') return { from: 'all', to };
  const days = preset === '90d' ? 90 : preset === '30d' ? 30 : 7;
  return { from: todayStart - (days - 1) * 86_400_000, to };
}

interface AboutMePageProps {
  gap: number;
  workScope?: ScopeFilter;
  refreshKey: number;
  onFilterAgentInReview: (agent: string) => void;
  onJumpDayInReview: (ymd: string) => void;
  onOpenSession: (sessionId: string, turnId?: string | null) => void;
  onRequestMirror: (opts: {
    pluginId: string;
    initialInsightRange: InsightRangePreset;
    from?: string;
    to?: string;
    rangeLabel: string;
  }) => void;
  onOpenShareCard: (overview: OverviewResponse | null, periodLabel: string, period?: ShareCardPeriod, anchorMs?: number) => void;
  onToast: (msg: string) => void;
}

export function AboutMePage({
  gap,
  workScope = 'all',
  refreshKey,
  onFilterAgentInReview,
  onJumpDayInReview,
  onOpenSession,
  onRequestMirror,
  onOpenShareCard,
  onToast,
}: AboutMePageProps) {
  const { bi, fmtDuration, fmtMonthDay, fmtWeekPeriod, fmtPeakHours } = useI18n();
  const [rangePreset, setRangePreset] = useState<InsightRangePreset>('7d');
  const [activeLensKind, setActiveLensKind] = useState<ReflectionInsightKind>('insight:double-loop');
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [heatmap, setHeatmap] = useState<HeatmapResponse | null>(null);
  const [allInsights, setAllInsights] = useState<InsightItem[]>([]);
  const [insightsLoading, setInsightsLoading] = useState(true);
  const [readIds, setReadIds] = useState<Record<string, string>>(loadReadInsightIds);
  const [hoverDay, setHoverDay] = useState<HeatmapDay | null>(null);
  const [hoverHour, setHoverHour] = useState<{ hour: number; inputs: number } | null>(null);

  const localTz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);

  // Load range-dependent overview metrics & 24h rhythm
  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setOverviewLoading(true);
    const bounds = computeOverviewBounds(rangePreset, Date.now());
    api
      .overview({ from: bounds.from, to: bounds.to, gap, groupBy: 'topic', scope: workScope, compact: true }, ctrl.signal)
      .then((ov) => {
        if (alive) setOverview(ov);
      })
      .catch((err: Error) => {
        if (alive && err.name !== 'AbortError') {
          onToast(bi(`加载洞察统计失败：${err.message}`, `Failed to load stats: ${err.message}`));
        }
      })
      .finally(() => {
        if (alive) setOverviewLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [rangePreset, gap, workScope, refreshKey, onToast, bi]);

  // Load range-independent 12-week heatmap & reflection insights
  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setInsightsLoading(true);
    Promise.all([
      api.heatmap({ weeks: 12, gap, scope: workScope }, ctrl.signal),
      api.insights(undefined, ctrl.signal, workScope),
    ])
      .then(([hm, ins]) => {
        if (!alive) return;
        setHeatmap(hm);
        setAllInsights(ins.insights);
      })
      .catch((err: Error) => {
        if (alive && err.name !== 'AbortError') {
          onToast(bi(`加载洞察数据失败：${err.message}`, `Failed to load Insights: ${err.message}`));
        }
      })
      .finally(() => {
        if (alive) setInsightsLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [gap, workScope, refreshKey, onToast, bi]);

  // Latest insight per kind sorted by createdAt DESC (so newly generated 'all' insights always win)
  const latestByKind = useMemo(() => {
    const map = new Map<string, InsightItem>();
    for (const ins of allInsights) {
      const prev = map.get(ins.kind);
      if (!prev || ins.createdAt > prev.createdAt) {
        map.set(ins.kind, ins);
      }
    }
    return map;
  }, [allInsights]);

  const insightForLens = (lens: ReflectionLensDef): InsightItem | null =>
    latestByKind.get(lens.kind) ??
    (lens.fallbackKind ? latestByKind.get(lens.fallbackKind) : undefined) ??
    null;

  const activeLens = REFLECTION_LENSES.find((l) => l.kind === activeLensKind) ?? REFLECTION_LENSES[0]!;
  const activeInsight = insightForLens(activeLens);

  // Mark currently viewed perspective's latest insight as read immediately so its unread dot clears
  useEffect(() => {
    if (!activeInsight) return;
    if (readIds[activeLens.kind] === activeInsight.id) return;
    setReadIds((prev) => {
      if (prev[activeLens.kind] === activeInsight.id) return prev;
      const next = { ...prev, [activeLens.kind]: activeInsight.id };
      saveReadInsightIds(next);
      return next;
    });
  }, [activeLens.kind, activeInsight?.id, readIds]);

  const now = Date.now();
  const weekStart = startOfLocalWeekMonday(now);
  const shareLabel = (() => {
    if (rangePreset === '7d') return fmtWeekPeriod(weekStart, weekStart + 6 * 86_400_000);
    if (rangePreset === '30d') return bi('近 30 天', 'Last 30 Days');
    if (rangePreset === '90d') return bi('近 90 天', 'Last 90 Days');
    return bi('全部历史', 'All Time');
  })();
  const sharePeriod: ShareCardPeriod = rangePreset === '7d' ? 'week' : rangePreset === '30d' ? 'month' : 'custom';

  const triggerInsightRun = (lens: ReflectionLensDef = activeLens) => {
    const cur = Date.now();
    const today = formatLocalDate(cur);
    if (rangePreset === 'all') {
      onRequestMirror({
        pluginId: lens.pluginId,
        initialInsightRange: 'all',
        rangeLabel: bi('全部历史', 'All history'),
      });
      return;
    }
    const days = rangePreset === '90d' ? 90 : rangePreset === '30d' ? 30 : 7;
    const from = formatLocalDate(cur - days * 86_400_000);
    const to = formatLocalDate(cur + 86_400_000);
    onRequestMirror({
      pluginId: lens.pluginId,
      initialInsightRange: rangePreset,
      from,
      to,
      rangeLabel: bi(`近 ${days} 天（${from} 至 ${today}）`, `Last ${days} days (${from} – ${today})`),
    });
  };

  const weekCols: HeatmapDay[][] = [];
  if (heatmap) {
    for (let i = 0; i < heatmap.days.length; i += 7) {
      weekCols.push(heatmap.days.slice(i, i + 7));
    }
  }

  const startMonthLabel = heatmap ? fmtMonthDay(heatmap.fromDate) : bi('12 周前', '12w ago');

  const hourly = overview?.stats.byHour ?? Array.from({ length: 24 }, (_, hour) => ({ hour, focusTimeMs: 0, humanInputs: 0 }));
  const maxHourInputs = Math.max(...hourly.map((h) => h.humanInputs), 1);
  const peakText = fmtPeakHours(hourly);

  const parsedInsight = activeInsight ? parseSelfMirrorMarkdown(activeInsight.body) : null;

  const focusMetricLabel =
    rangePreset === '7d'
      ? bi('近 7 天专注', 'Focus (7D)')
      : rangePreset === '30d'
        ? bi('近 30 天专注', 'Focus (30D)')
        : rangePreset === '90d'
          ? bi('近 90 天专注', 'Focus (90D)')
          : bi('累计专注', 'Focus (All)');

  const copyRule = (text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => onToast(bi(activeLens.zhCopyToast, activeLens.enCopyToast)))
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  return (
    <div className="page-me">
      {/* Header */}
      <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600, letterSpacing: '-0.025em', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <span>{bi('洞察', 'Insights')}</span>
            {overviewLoading && <span className="job-spinner" title={bi('正在加载…', 'Loading…')} />}
          </h1>

          <div className="mac-seg" role="tablist" aria-label={bi('洞察统计周期', 'Insights time range')}>
            {(
              [
                ['7d', bi('近 7 天', '7D')],
                ['30d', bi('近 30 天', '30D')],
                ['90d', bi('近 90 天', '90D')],
                ['all', bi('全部', 'All')],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={rangePreset === val}
                className={`mac-seg-btn ${rangePreset === val ? 'on' : ''}`}
                onClick={() => setRangePreset(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button type="button" className="mac-btn" onClick={() => triggerInsightRun(activeLens)}>
            {bi('刷新洞察', 'Refresh Insights')}
          </button>
          <button
            type="button"
            className="mac-btn-primary"
            onClick={() => onOpenShareCard(overview, shareLabel, sharePeriod, now)}
          >
            <Share size={13.5} strokeWidth={1.6} />
            <span>{bi('画像卡', 'Share Card')}</span>
          </button>
        </div>
      </header>

      {/* 3 Minimal Big Figures + Dual-Column Zero-Model Charts + Agent Split */}
      <section className="hair-b" style={{ paddingBottom: 30, display: 'flex', flexDirection: 'column', gap: 30 }}>
        <div className="me-metrics-grid">
          <div>
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{focusMetricLabel}</div>
            <div className="num" style={{ fontSize: 28, fontWeight: 600, letterSpacing: '-0.03em', marginTop: 2 }}>
              {overview ? fmtDuration(overview.stats.focus.timeMs) : '—'}
            </div>
          </div>
          <div className="hair-l" style={{ paddingLeft: 24 }}>
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{bi('AI 耗时', 'Agent Time')}</div>
            <div className="num" style={{ fontSize: 28, fontWeight: 600, letterSpacing: '-0.03em', marginTop: 2 }}>
              {overview ? fmtDuration(overview.stats.agent.timeMs) : '—'}
            </div>
          </div>
          <div
            className="hair-l"
            style={{ paddingLeft: 24 }}
            title={bi(
              '未改动代码文件的讨论、规划与问答类对话占比',
              'Share of Q&A, planning, and discussion sessions without code edits',
            )}
          >
            <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>{bi('问答与讨论', 'Q&A & Planning')}</div>
            <div className="num" style={{ fontSize: 28, fontWeight: 600, letterSpacing: '-0.03em', marginTop: 2 }}>
              {overview ? `${Math.round(overview.pureThinking.ratio)}%` : '—'}
            </div>
          </div>
        </div>

        {/* 12-Week Brand Cobalt Heatmap + 24h Rhythm */}
        <div className="me-charts-grid">
          {/* Left: 12-Week Heatmap */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, whiteSpace: 'nowrap' }}>
              <span style={{ color: 'var(--ink-3)', flexShrink: 0 }}>{bi('近 12 周协作热力', '12-Week Activity')}</span>
              <span className="num truncate" data-testid="heatmap-stat" style={{ color: 'var(--ink-2)', minWidth: 0, textAlign: 'right' }}>
                {hoverDay
                  ? hoverDay.future
                    ? fmtMonthDay(hoverDay.date)
                    : `${fmtMonthDay(hoverDay.date)} · ${
                        hoverDay.sessions > 0
                          ? `${fmtDuration(hoverDay.focusTimeMs)} · ${bi(`${hoverDay.sessions} 场`, `${hoverDay.sessions}s`)}`
                          : bi('无记录', 'Quiet')
                      }`
                  : heatmap
                    ? bi(`活跃 ${heatmap.activeDays} 天`, `${heatmap.activeDays} active days`)
                    : bi('加载中…', 'Loading…')}
              </span>
            </div>

            <div
              data-testid="heatmap-grid"
              onMouseLeave={() => setHoverDay(null)}
              style={{ display: 'flex', alignItems: 'center', gap: 5, paddingTop: 4 }}
            >
              {weekCols.map((col, ci) => (
                <div key={ci} style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {col.map((d) => (
                    <div
                      key={d.date}
                      className="hcell"
                      onMouseEnter={() => setHoverDay(d)}
                      onClick={() => !d.future && onJumpDayInReview(d.date)}
                      style={{
                        background: `var(--hm-${d.level})`,
                        opacity: d.future ? 0.35 : 1,
                      }}
                    />
                  ))}
                </div>
              ))}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 11,
                color: 'var(--ink-3)',
              }}
            >
              <span>{startMonthLabel}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span>{bi('少', 'Less')}</span>
                {[0, 1, 2, 3, 4].map((lv) => (
                  <span
                    key={lv}
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 2,
                      display: 'inline-block',
                      background: `var(--hm-${lv})`,
                    }}
                  />
                ))}
                <span>{bi('多', 'More')}</span>
              </span>
            </div>
          </div>

          {/* Right: 24h Rhythm (Brand Blue Day + Amber Late Night 00:00–05:00 Local Time) */}
          <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, whiteSpace: 'nowrap' }}>
                <span style={{ color: 'var(--ink-3)', flexShrink: 0 }}>{bi('全天活跃时段', 'Active Hours')}</span>
                <span className="num truncate" data-testid="rhythm-24h-stat" style={{ color: 'var(--ink-2)', minWidth: 0, textAlign: 'right' }}>
                  {hoverHour
                    ? `${String(hoverHour.hour).padStart(2, '0')}:00 · ${bi(`${hoverHour.inputs} 轮`, `${hoverHour.inputs} turns`)}`
                    : peakText}
                </span>
              </div>
              <div
                style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11, color: 'var(--ink-3)', whiteSpace: 'nowrap' }}
                title={bi(`按本地时区（${localTz}）统计`, `Local timezone (${localTz})`)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--c-blue)', display: 'inline-block' }} />
                  <span>{bi('白天', 'Day')}</span>
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--c-amber)', display: 'inline-block' }} />
                  <span>{bi('深夜 00–05 点', 'Late 00–05')}</span>
                </span>
              </div>
            </div>

            <div
              data-testid="rhythm-24h-bars"
              onMouseLeave={() => setHoverHour(null)}
              style={{ position: 'relative', flex: '1 1 128px', minHeight: 128 }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: '8px 0 0 0',
                  display: 'flex',
                  alignItems: 'stretch',
                  gap: 3,
                }}
              >
                {hourly.map((h) => {
                  const v = h.humanInputs;
                  const pct = v > 0 ? Math.max(14, Math.round((v / maxHourInputs) * 100)) : 6;
                  const night = h.hour >= 0 && h.hour < 5;
                  const isHover = hoverHour?.hour === h.hour;
                  return (
                    <div
                      key={h.hour}
                      className={`rbar-col ${isHover ? 'hover' : ''}`}
                      data-hour={h.hour}
                      onMouseEnter={() => setHoverHour({ hour: h.hour, inputs: v })}
                    >
                      <div
                        className="rbar"
                        style={{
                          height: `${pct}%`,
                          background: v > 0 ? (night ? 'var(--c-amber)' : 'var(--c-blue)') : 'var(--line)',
                          opacity: hoverHour === null ? (v > 0 ? 0.84 : 0.9) : isHover ? 1 : 0.42,
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            <div
              className="num"
              style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--ink-3)' }}
            >
              <span>00:00</span>
              <span>06:00</span>
              <span>12:00</span>
              <span>18:00</span>
              <span>23:00</span>
            </div>
          </div>
        </div>

        {/* Single-Row Multi-Agent Split */}
        {overview && overview.agentBreakdown.length > 0 && (
          <div
            className="hair-t"
            style={{
              paddingTop: 18,
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              fontSize: 12.5,
            }}
          >
            <span style={{ color: 'var(--ink-3)' }}>{bi('工具协作分布', 'Agents Used')}</span>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16 }}>
              {overview.agentBreakdown.map((a) => {
                const shareLabel = a.sessions > 0 && a.share === 0 ? '<1%' : `${a.share}%`;
                const agentTitle = `${getAgentMeta(a.agent).name} · ${bi(
                  `${a.sessions} 场对话`,
                  `${a.sessions} ${a.sessions === 1 ? 'session' : 'sessions'}`,
                )}`;
                return (
                  <button
                    key={a.agent}
                    type="button"
                    data-agent-share={a.agent}
                    title={agentTitle}
                    onClick={() => onFilterAgentInReview(a.agent)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      cursor: 'pointer',
                    }}
                  >
                    <AgentMark agent={a.agent} size={12} />
                    <span style={{ fontWeight: 500, color: 'var(--ink)' }}>{getAgentMeta(a.agent).name}</span>
                    <span className="num" style={{ color: 'var(--ink-3)' }}>
                      {shareLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Insights 2.0: 4 Classic Reflection Frameworks */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: 12, fontWeight: 500, color: 'var(--ink-3)' }}>
              {bi('深度复盘视角', 'Reflection Perspectives')}
            </h2>
            {activeInsight && (
              <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                {formatLocalDate(activeInsight.periodStart)} – {formatLocalDate(activeInsight.periodEnd)}
                {' · '}
                {bi('更新于 ', 'Updated ')}
                {formatLocalDate(activeInsight.createdAt)}
              </span>
            )}
          </div>

          <div className="insight-lens-bar" role="tablist" aria-label={bi('洞察视角切换', 'Insight perspective tabs')}>
            {REFLECTION_LENSES.map((lens) => {
              const selected = lens.kind === activeLens.kind;
              const lensIns = insightForLens(lens);
              const isUnread = Boolean(lensIns && !selected && readIds[lens.kind] !== lensIns.id);
              const isEmpty = !lensIns;
              return (
                <button
                  key={lens.kind}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`insight-lens-tab ${selected ? 'on' : ''} ${isEmpty && !selected ? 'empty' : ''}`}
                  onClick={() => setActiveLensKind(lens.kind)}
                >
                  <span>{bi(lens.zhLabel, lens.enLabel)}</span>
                  {isUnread && (
                    <span
                      className="insight-lens-dot"
                      aria-label={bi('有新生成的洞察', 'Unread insight')}
                      title={bi('有新生成的洞察', 'New insight')}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {insightsLoading && !activeInsight ? (
          <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>{bi('正在读取洞察…', 'Loading insights…')}</div>
        ) : !activeInsight ? (
          <div
            style={{
              padding: '20px 22px',
              borderRadius: 9,
              background: 'var(--subtle)',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 16,
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 320px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ fontSize: 14, fontWeight: 500 }}>
                  {bi(activeLens.zhEmptyTitle, activeLens.enEmptyTitle)}
                </div>
                <span className="insight-method-pill" data-testid="insight-method-pill">
                  {bi(activeLens.zhMethod, activeLens.enMethod)}
                </span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.6 }}>
                {bi(activeLens.zhSummary, activeLens.enSummary)}
              </div>
            </div>
            <button type="button" className="mac-btn-primary" onClick={() => triggerInsightRun(activeLens)}>
              {bi('生成洞察', 'Generate Insight')}
            </button>
          </div>
        ) : parsedInsight && parsedInsight.observations.length > 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--ink-3)', lineHeight: 1.55 }}>
              <span className="insight-method-pill" data-testid="insight-method-pill">
                {bi(activeLens.zhMethod, activeLens.enMethod)}
              </span>
              {workScope === 'all' && activeInsight.scope === 'work' && (
                <span className="insight-method-pill">{bi('仅工作', 'Work')}</span>
              )}
              {workScope === 'all' && activeInsight.scope === 'personal' && (
                <span className="insight-method-pill">{bi('仅个人', 'Personal')}</span>
              )}
              <span>{bi(activeLens.zhSummary, activeLens.enSummary)}</span>
            </div>

            {parsedInsight.observations.map((obs, idx) => (
              <div
                key={idx}
                className={idx > 0 ? 'hair-t' : ''}
                style={{ paddingTop: idx > 0 ? 22 : 0, display: 'flex', flexDirection: 'column', gap: 8 }}
              >
                <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 600, letterSpacing: '-0.01em' }}>{obs.title}</h3>
                <MarkdownView text={obs.body} />
              </div>
            ))}

            {activeInsight.basis.spans.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 4 }}>
                {activeInsight.basis.spans.map((sp, idx) => {
                  const lbl = formatEvidenceLabel(sp);
                  return (
                    <button
                      key={`${sp.sessionId}-${sp.startTurnId ?? idx}`}
                      type="button"
                      className="evidence-pill"
                      onClick={() => onOpenSession(sp.sessionId, sp.startTurnId)}
                      title={lbl.full}
                    >
                      <span className="truncate">{lbl.short}</span>
                      <ArrowUpRight size={12} strokeWidth={1.6} style={{ flexShrink: 0 }} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--ink-3)', lineHeight: 1.55 }}>
              <span className="insight-method-pill" data-testid="insight-method-pill">
                {bi(activeLens.zhMethod, activeLens.enMethod)}
              </span>
              {workScope === 'all' && activeInsight.scope === 'work' && (
                <span className="insight-method-pill">{bi('仅工作', 'Work')}</span>
              )}
              {workScope === 'all' && activeInsight.scope === 'personal' && (
                <span className="insight-method-pill">{bi('仅个人', 'Personal')}</span>
              )}
              <span>{bi(activeLens.zhSummary, activeLens.enSummary)}</span>
            </div>
            <MarkdownView text={activeInsight.body} />
            {activeInsight.basis.spans.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {activeInsight.basis.spans.map((sp, idx) => {
                  const lbl = formatEvidenceLabel(sp);
                  return (
                    <button
                      key={`${sp.sessionId}-${sp.startTurnId ?? idx}`}
                      type="button"
                      className="evidence-pill"
                      onClick={() => onOpenSession(sp.sessionId, sp.startTurnId)}
                      title={lbl.full}
                    >
                      <span className="truncate">{lbl.short}</span>
                      <ArrowUpRight size={12} strokeWidth={1.6} style={{ flexShrink: 0 }} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Rendered Markdown Rules / Action Checklist Card */}
      {parsedInsight?.ruleDraft && (
        <section className="hair-t" style={{ paddingTop: 22, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <h2 style={{ margin: 0, fontSize: 12, fontWeight: 500, color: 'var(--ink-3)' }}>
              {bi(activeLens.zhActionTitle, activeLens.enActionTitle)}
            </h2>
            <button type="button" className="mac-btn" onClick={() => copyRule(parsedInsight.ruleDraft!)}>
              <Copy size={13} strokeWidth={1.6} />
              <span>{bi(activeLens.zhCopyBtn, activeLens.enCopyBtn)}</span>
            </button>
          </div>
          <div className="insight-action-card">
            <MarkdownView text={parsedInsight.ruleBody ?? parsedInsight.ruleDraft} />
          </div>
        </section>
      )}
    </div>
  );
}
