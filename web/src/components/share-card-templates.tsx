import type { CSSProperties } from 'react';
import {
  ADHOC_GROUP_ID,
  assignDistinctSlots,
  formatLocalDate,
  formatTokenCount,
  isUnknownRepo,
  isoWeekNumber,
  shortProject,
  startOfLocalWeekMonday,
} from '../api.ts';
import type { AnnualSummaryResponse, DashboardGroup, OverviewResponse } from '../api.ts';
import { AgentMark, getAgentMeta } from './AgentBadge.tsx';
import { IdidLogo, drawIdidLogoOnCanvas } from './IdidLogo.tsx';

export type ShareCardPeriod = 'day' | 'week' | 'month' | 'year' | 'custom';
export type ShareCardStyle = 'classic-light' | 'classic-dark' | 'receipt' | 'poster' | 'terminal';

export interface ShareCardStyleOption {
  id: ShareCardStyle;
  zhLabel: string;
  enLabel: string;
  swatchBg: string;
  swatchBorder: string;
  swatchAccent: string;
}

export const SHARE_CARD_STYLES: readonly ShareCardStyleOption[] = [
  {
    id: 'classic-light',
    zhLabel: '极简白',
    enLabel: 'Light',
    swatchBg: '#FFFFFF',
    swatchBorder: '#D4D4D8',
    swatchAccent: '#2563EB',
  },
  {
    id: 'classic-dark',
    zhLabel: '极简黑',
    enLabel: 'Dark',
    swatchBg: '#141417',
    swatchBorder: '#32323A',
    swatchAccent: '#6096F0',
  },
  {
    id: 'receipt',
    zhLabel: '热敏小票',
    enLabel: 'Receipt',
    swatchBg: '#FAF6EE',
    swatchBorder: '#D8CEBC',
    swatchAccent: '#1F1D1A',
  },
  {
    id: 'poster',
    zhLabel: '极光海报',
    enLabel: 'Aurora',
    swatchBg: '#121830',
    swatchBorder: '#38467A',
    swatchAccent: '#818CF8',
  },
  {
    id: 'terminal',
    zhLabel: '终端极客',
    enLabel: 'Terminal',
    swatchBg: '#0B100E',
    swatchBorder: '#1E3A2F',
    swatchAccent: '#34D399',
  },
];

export interface ShareCardHighlight {
  label: string;
  value: string;
  sub: string;
  termKey: string;
}

export interface ShareCardGroupRow {
  name: string;
  pct: number;
  slot: number;
}

export interface ShareCardRhythmBar {
  label: string;
  value: number;
  active: boolean;
  highlight: boolean;
  tooltip: string;
}

export interface ShareCardTerminalRow {
  label: string;
  ratio: number;
  active: boolean;
  peak: boolean;
}

export interface ShareCardModel {
  periodKind: ShareCardPeriod;
  title: string;
  rightMeta: string;
  focusTimeMs: number;
  focusText: string;
  agentTimeMs: number;
  agentText: string;
  sessions: number;
  activeDays: number | null;
  activeHosts: number;
  totalTokens: number;
  tokensText: string;
  pureThinkingRatio: number;
  peakHoursText: string;
  subMetricsLine: string;
  highlights: ShareCardHighlight[];
  topGroups: ShareCardGroupRow[];
  rhythmBars: ShareCardRhythmBar[];
  rhythmTitle: string;
  rhythmPeakText: string;
  rhythmTicks: [string, string, string];
  terminalRows: ShareCardTerminalRow[];
  agents: { id: string; short: string; share: number }[];
  cliTitle: string;
  cliCommand: string;
  yearLabel: string;
  watermark: string;
  isEn: boolean;
  hideProjectNames: boolean;
}

interface BuildModelFormatters {
  isEn: boolean;
  bi: (zh: string, en: string) => string;
  fmtDuration: (ms: number) => string;
  fmtDurationLong: (ms: number) => string;
  fmtFullDate: (ms: number) => string;
  fmtMonthDay: (ymdOrMs: string | number) => string;
  fmtWeekPeriod: (weekStartMs: number, weekEndInclusiveMs: number) => string;
  fmtMonthPeriod: (ms: number) => string;
  fmtPeakHours: (byHour: { hour: number; humanInputs: number; focusTimeMs: number }[]) => string;
}

const MONTHS_EN_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const CLASSIC_LIGHT = {
  bg: '#FFFFFF',
  ink: '#18181B',
  ink2: '#63636A',
  ink3: '#9A9AA3',
  track: '#EFEFF3',
  line: '#ECECF0',
  bar: '#2563EB',
  barMuted: '#93B4F4',
  night: '#D97706',
  zero: '#E6E6EB',
  tileBg: '#F6F7F9',
  cats: ['#9A9AA3', '#2563EB', '#169A64', '#D97706', '#7C3AED', '#DC4C64', '#0D9488'],
  shadow: '0 16px 40px -12px rgba(0,0,0,0.14), 0 0 0 1px rgba(0,0,0,0.06)',
};

const CLASSIC_DARK = {
  bg: '#111113',
  ink: '#F4F4F6',
  ink2: '#9898A2',
  ink3: '#63636D',
  track: '#222227',
  line: '#222228',
  bar: '#6096F0',
  barMuted: '#3B5C94',
  night: '#F59E0B',
  zero: '#25252B',
  tileBg: '#19191E',
  cats: ['#63636D', '#6096F0', '#34C38F', '#F59E0B', '#A78BFA', '#F4728A', '#2DD4BF'],
  shadow: '0 22px 54px -14px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.09)',
};

const POSTER_CATS = ['#94A3B8', '#60A5FA', '#34D399', '#FBBF24', '#A78BFA', '#F472B6', '#2DD4BF'];

function isNeutralGroup(g: { id: string | null; name: string }): boolean {
  return isUnknownRepo(g.name) || g.id === null || g.id === ADHOC_GROUP_ID || g.id === '__other__';
}

function normalizeGroups(
  groups: DashboardGroup[],
  groupBy: 'topic' | 'repo',
  alreadyHasOther: boolean,
  hideProjectNames: boolean,
  bi: (zh: string, en: string) => string,
): ShareCardGroupRow[] {
  if (hideProjectNames) return [];
  const ranked = [...groups]
    .filter((g) => g.focusShare > 0 || g.sessions > 0)
    .sort((a, b) => {
      if (a.id === '__other__') return 1;
      if (b.id === '__other__') return -1;
      return b.focusShare - a.focusShare || b.sessions - a.sessions;
    });
  const baseRaw = alreadyHasOther ? ranked.slice(0, 4) : ranked.slice(0, 3);
  const slots = assignDistinctSlots(baseRaw, (g) => (isNeutralGroup(g) ? null : (g.id ?? g.name)));
  const mapped: ShareCardGroupRow[] = baseRaw.map((g, i) => ({
    name:
      g.id === '__other__'
        ? bi('其他', 'Other')
        : isUnknownRepo(g.name)
          ? bi('未识别仓库', 'No repo')
          : g.id === ADHOC_GROUP_ID
            ? bi('临时对话', 'Ad-hoc')
            : g.id === null && (g.name === '未归类' || g.name === '待归类' || !g.name)
              ? bi('待归类', 'Unclassified')
              : groupBy === 'repo'
                ? shortProject(g.name)
                : g.name,
    pct: Math.round(g.focusShare),
    slot: isNeutralGroup(g) ? 0 : slots[i] || (i % 6) + 1,
  }));
  if (alreadyHasOther) return mapped;
  const pctSum = mapped.reduce((acc, g) => acc + g.pct, 0);
  const otherCount = Math.max(0, ranked.length - mapped.length);
  const otherPct = otherCount > 0 ? Math.max(0, 100 - pctSum) : 0;
  return otherPct > 0 ? [...mapped, { name: bi('其他', 'Other'), pct: otherPct, slot: 0 }] : mapped;
}

export function buildShareCardModel(params: {
  period: ShareCardPeriod;
  anchorMs: number;
  customLabel?: string;
  hideProjectNames: boolean;
  overview: OverviewResponse | null;
  annual: AnnualSummaryResponse | null;
  fmt: BuildModelFormatters;
}): ShareCardModel | null {
  const { period, anchorMs, customLabel, hideProjectNames, overview, annual, fmt } = params;
  const { isEn, bi, fmtDuration, fmtDurationLong, fmtFullDate, fmtMonthDay, fmtWeekPeriod, fmtMonthPeriod, fmtPeakHours } =
    fmt;

  if (period === 'year') {
    if (!annual) return null;
    const maxMonthVal = Math.max(
      ...annual.byMonth.map((m) => (m.focusTimeMs > 0 ? m.focusTimeMs : m.sessions * 60_000)),
      1,
    );
    const rhythmBars: ShareCardRhythmBar[] = annual.byMonth.map((m) => {
      const value = m.focusTimeMs > 0 ? m.focusTimeMs : m.sessions * 60_000;
      const active = m.focusTimeMs > 0 || m.sessions > 0;
      const label = bi(`${m.month}月`, MONTHS_EN_SHORT[m.month - 1] ?? String(m.month));
      return {
        label,
        value,
        active,
        highlight: annual.peakMonth?.month === m.month,
        tooltip: `${label}: ${fmtDuration(m.focusTimeMs)} · ${m.sessions} ${bi('场', 'sessions')}`,
      };
    });
    const terminalRows: ShareCardTerminalRow[] = annual.byMonth.map((m) => {
      const value = m.focusTimeMs > 0 ? m.focusTimeMs : m.sessions * 60_000;
      const active = m.focusTimeMs > 0 || m.sessions > 0;
      return {
        label: String(m.month).padStart(2, '0'),
        ratio: active ? Math.max(0.1, value / maxMonthVal) : 0,
        active,
        peak: annual.peakMonth?.month === m.month,
      };
    });

    const tokensText = annual.totalTokens > 0 ? formatTokenCount(annual.totalTokens) : '—';
    const subMetricsLine = isEn
      ? `${annual.sessions} ${annual.sessions === 1 ? 'session' : 'sessions'} · ${annual.activeDays} active ${annual.activeDays === 1 ? 'day' : 'days'}${annual.totalTokens > 0 ? ` · ${tokensText} tokens` : ''}`
      : `${annual.sessions} 场对话 · 活跃 ${annual.activeDays} 天${annual.totalTokens > 0 ? ` · ${tokensText} tokens` : ''}`;

    const highlights: ShareCardHighlight[] = [
      {
        label: bi('最拼一天', 'Peak Day'),
        value: annual.peakDay ? fmtMonthDay(annual.peakDay.date) : '—',
        sub: annual.peakDay ? fmtDuration(annual.peakDay.focusTimeMs) : bi('暂无记录', 'No data'),
        termKey: 'peak_day',
      },
      {
        label: bi('最长连续', 'Longest Streak'),
        value:
          annual.longestStreakDays > 0
            ? bi(`${annual.longestStreakDays} 天`, `${annual.longestStreakDays}d`)
            : '—',
        sub: annual.longestStreakDays > 0 ? bi('连续活跃', 'in a row') : bi('暂无记录', 'No data'),
        termKey: 'streak',
      },
      {
        label: bi('最晚一次', 'Latest Night'),
        value: annual.latestNight ? annual.latestNight.time : bi('零熬夜', 'Zero late'),
        sub: annual.latestNight ? fmtMonthDay(annual.latestNight.date) : bi('作息规律', 'Healthy hours'),
        termKey: 'latest',
      },
    ];

    const peakMonthText = annual.peakMonth
      ? bi(
          `峰值 ${annual.peakMonth.month} 月`,
          `Peak ${MONTHS_EN_SHORT[annual.peakMonth.month - 1] ?? annual.peakMonth.month}`,
        )
      : bi('暂无活跃月份', 'No activity');

    return {
      periodKind: 'year',
      title: bi(`${annual.year} 年度回顾`, `${annual.year} Year in Review`),
      rightMeta: isEn
        ? `${annual.sessions} sessions · ${annual.activeDays}d`
        : `${annual.sessions} 场 · ${annual.activeDays} 天`,
      focusTimeMs: annual.focusTimeMs,
      focusText: fmtDurationLong(annual.focusTimeMs),
      agentTimeMs: annual.agentTimeMs,
      agentText: fmtDurationLong(annual.agentTimeMs),
      sessions: annual.sessions,
      activeDays: annual.activeDays,
      activeHosts: annual.activeHosts,
      totalTokens: annual.totalTokens,
      tokensText,
      pureThinkingRatio: annual.pureThinkingRatio,
      peakHoursText: peakMonthText,
      subMetricsLine,
      highlights,
      topGroups: normalizeGroups(annual.topGroups, annual.groupBy, true, hideProjectNames, bi),
      rhythmBars,
      rhythmTitle: bi('年度节奏', 'Monthly Rhythm'),
      rhythmPeakText: peakMonthText,
      rhythmTicks: [bi('1月', 'Jan'), bi('6月', 'Jun'), bi('12月', 'Dec')],
      terminalRows,
      agents: annual.agentBreakdown.slice(0, 3).map((a) => ({
        id: a.agent,
        short: getAgentMeta(a.agent).short,
        share: a.share,
      })),
      cliTitle: `zsh — idid --year ${annual.year}`,
      cliCommand: `$ idid stats --year ${annual.year}`,
      yearLabel: String(annual.year),
      watermark: String(annual.year),
      isEn,
      hideProjectNames,
    };
  }

  if (!overview) return null;

  const d = new Date(anchorMs);
  const title =
    period === 'day'
      ? bi('今日回顾', "Today's Log")
      : period === 'week'
        ? bi('本周回顾', 'This Week')
        : period === 'month'
          ? bi('本月回顾', 'This Month')
          : bi('周期回顾', 'Focus Log');

  const rightMeta = (() => {
    if (period === 'day') return fmtFullDate(anchorMs);
    if (period === 'week') {
      const ws = startOfLocalWeekMonday(anchorMs);
      return fmtWeekPeriod(ws, ws + 6 * 86_400_000);
    }
    if (period === 'month') return fmtMonthPeriod(anchorMs);
    return customLabel || fmtFullDate(anchorMs);
  })();

  const tokensObj = overview.stats.tokens;
  const totalTokens = tokensObj
    ? (tokensObj.input ?? 0) + (tokensObj.output ?? 0) + (tokensObj.cacheRead ?? 0) + (tokensObj.cacheWrite ?? 0)
    : 0;
  const tokensText = totalTokens > 0 ? formatTokenCount(totalTokens) : '—';
  const purePct = Math.round(overview.pureThinking.ratio);
  const peakHoursText = fmtPeakHours(overview.stats.byHour);
  const shortPeakClock = (() => {
    const ranked = [...overview.stats.byHour]
      .filter((h) => h.humanInputs > 0 || h.focusTimeMs > 0)
      .sort((a, b) => b.humanInputs - a.humanInputs || b.focusTimeMs - a.focusTimeMs);
    return ranked[0] ? `${String(ranked[0].hour).padStart(2, '0')}:00` : '—';
  })();

  const subMetricsLine = isEn
    ? `${overview.validSessions} ${overview.validSessions === 1 ? 'session' : 'sessions'} · ${overview.activeHosts} ${overview.activeHosts === 1 ? 'machine' : 'machines'} · ${purePct}% Q&A${totalTokens > 0 ? ` · ${tokensText} tokens` : ''}`
    : `${overview.validSessions} 场对话 · 跨 ${overview.activeHosts} 台机器 · ${purePct}% 问答与讨论${totalTokens > 0 ? ` · ${tokensText} tokens` : ''}`;

  const highlights: ShareCardHighlight[] = [
    {
      label: bi('对话场次', 'Sessions'),
      value: `${overview.validSessions}`,
      sub: isEn
        ? `${overview.activeHosts} ${overview.activeHosts === 1 ? 'machine' : 'machines'}`
        : `跨 ${overview.activeHosts} 台机器`,
      termKey: 'hosts',
    },
    {
      label: bi('问答占比', 'Q&A Share'),
      value: `${purePct}%`,
      sub: bi('方案与讨论', 'Q&A & design'),
      termKey: 'qa_ratio',
    },
    {
      label: bi('活跃高峰', 'Peak Hour'),
      value: shortPeakClock,
      sub: bi('最高频时段', 'busiest hour'),
      termKey: 'peak',
    },
  ];

  const hourly = overview.stats.byHour;
  const rhythmBars: ShareCardRhythmBar[] = hourly.map((h) => ({
    label: `${String(h.hour).padStart(2, '0')}:00`,
    value: h.humanInputs,
    active: h.humanInputs > 0,
    highlight: h.hour >= 0 && h.hour < 5,
    tooltip: `${String(h.hour).padStart(2, '0')}:00 · ${h.humanInputs} ${bi('次提问', 'prompts')}`,
  }));

  // 8 rows of 3-hour buckets (00h..21h) for terminal neofetch layout
  const binTotals = Array.from({ length: 8 }, (_, idx) => {
    const sum = hourly.slice(idx * 3, idx * 3 + 3).reduce((acc, h) => acc + h.humanInputs, 0);
    return { label: `${String(idx * 3).padStart(2, '0')}h`, sum };
  });
  const maxBin = Math.max(...binTotals.map((b) => b.sum), 1);
  const peakBinIdx = binTotals.reduce((best, b, i) => (b.sum > binTotals[best]!.sum ? i : best), 0);
  const terminalRows: ShareCardTerminalRow[] = binTotals.map((b, i) => ({
    label: b.label,
    ratio: b.sum > 0 ? Math.max(0.12, b.sum / maxBin) : 0,
    active: b.sum > 0,
    peak: b.sum > 0 && i === peakBinIdx,
  }));

  const cliFlag =
    period === 'day'
      ? '--today'
      : period === 'week'
        ? '--week'
        : period === 'month'
          ? '--month'
          : `--from ${formatLocalDate(overview.stats.from)}`;

  const watermark =
    period === 'day'
      ? `${d.getMonth() + 1}/${d.getDate()}`
      : period === 'week'
        ? `W${isoWeekNumber(anchorMs)}`
        : period === 'month'
          ? bi(`${d.getMonth() + 1}月`, MONTHS_EN_SHORT[d.getMonth()] ?? '')
          : String(d.getFullYear());

  return {
    periodKind: period,
    title,
    rightMeta,
    focusTimeMs: overview.stats.focus.timeMs,
    focusText: fmtDurationLong(overview.stats.focus.timeMs),
    agentTimeMs: overview.stats.agent.timeMs,
    agentText: fmtDurationLong(overview.stats.agent.timeMs),
    sessions: overview.validSessions,
    activeDays: null,
    activeHosts: overview.activeHosts,
    totalTokens,
    tokensText,
    pureThinkingRatio: overview.pureThinking.ratio,
    peakHoursText,
    subMetricsLine,
    highlights,
    topGroups: normalizeGroups(overview.groups, overview.groupBy, false, hideProjectNames, bi),
    rhythmBars,
    rhythmTitle: bi('全天活跃时段', 'Active Hours'),
    rhythmPeakText: peakHoursText,
    rhythmTicks: ['00:00', '12:00', '23:00'],
    terminalRows,
    agents: overview.agentBreakdown.slice(0, 3).map((a) => ({
      id: a.agent,
      short: getAgentMeta(a.agent).short,
      share: a.share,
    })),
    cliTitle: `zsh — idid ${cliFlag}`,
    cliCommand: `$ idid stats ${cliFlag}`,
    yearLabel: String(d.getFullYear()),
    watermark,
    isEn,
    hideProjectNames,
  };
}

/** Deterministic barcode widths (sums cleanly inside target width) for the receipt template. */
function buildBarcodePattern(seedStr: string): number[] {
  let hash = 2166136261;
  for (let i = 0; i < seedStr.length; i += 1) {
    hash ^= seedStr.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const bars: number[] = [];
  for (let i = 0; i < 46; i += 1) {
    hash = (Math.imul(hash, 1664525) + 1013904223) >>> 0;
    bars.push(((hash >>> 24) % 3) + 1);
  }
  return bars;
}

function asciiBar(ratio: number, width: number): { filled: string; empty: string } {
  const n = ratio <= 0 ? 0 : Math.max(1, Math.min(width, Math.round(ratio * width)));
  return { filled: '█'.repeat(n), empty: '░'.repeat(width - n) };
}

function clipText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/* ============================================================================
 * DOM PREVIEW RENDERER (408px collectible postcard, matches Canvas 1:1)
 * ========================================================================== */

export function ShareCardPreview({
  model,
  style,
  loading = false,
}: {
  model: ShareCardModel;
  style: ShareCardStyle;
  loading?: boolean;
}) {
  const bi = (zh: string, en: string) => (model.isEn ? en : zh);

  if (style === 'receipt') {
    return <ReceiptCardPreview model={model} loading={loading} bi={bi} />;
  }
  if (style === 'poster') {
    return <PosterCardPreview model={model} loading={loading} bi={bi} />;
  }
  if (style === 'terminal') {
    return <TerminalCardPreview model={model} loading={loading} />;
  }
  return <ClassicCardPreview model={model} dark={style === 'classic-dark'} loading={loading} bi={bi} />;
}

function ClassicCardPreview({
  model,
  dark,
  loading,
  bi,
}: {
  model: ShareCardModel;
  dark: boolean;
  loading: boolean;
  bi: (zh: string, en: string) => string;
}) {
  const pal = dark ? CLASSIC_DARK : CLASSIC_LIGHT;
  const maxBar = Math.max(...model.rhythmBars.map((b) => b.value), 1);
  const isYear = model.periodKind === 'year';

  return (
    <div
      className="share-card-preview"
      data-testid="share-card-preview"
      data-card-style={dark ? 'classic-dark' : 'classic-light'}
      style={{
        maxWidth: 408,
        width: '100%',
        margin: '0 auto',
        borderRadius: 12,
        padding: 26,
        background: pal.bg,
        color: pal.ink,
        boxShadow: pal.shadow,
        display: 'flex',
        flexDirection: 'column',
        gap: 18,
        opacity: loading ? 0.65 : 1,
        transition: 'background 150ms ease, color 150ms ease, opacity 120ms ease',
      }}
    >
      {/* Top Bar: Title + Objective Right Meta */}
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
        <span style={{ fontSize: 12.5, fontWeight: 550, color: pal.ink2 }}>{model.title}</span>
        <span className="num" style={{ fontSize: 11.5, color: pal.ink3 }}>
          {model.rightMeta}
        </span>
      </div>

      {/* Hero Dual Metric: I did. AI did. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1px 1fr', alignItems: 'stretch', gap: 14 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 500, color: pal.ink3, marginBottom: 3 }}>
              {bi('我专注', 'I Focused')}
            </div>
            <div
              className="num truncate"
              style={{ fontSize: 30, fontWeight: 650, letterSpacing: '-0.03em', lineHeight: 1.1, color: pal.ink }}
            >
              {model.focusText}
            </div>
          </div>
          <div style={{ background: pal.line, margin: '4px 0' }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 500, color: pal.ink3, marginBottom: 3 }}>
              {bi('AI 耗时', 'AI Ran')}
            </div>
            <div
              className="num truncate"
              style={{
                fontSize: 30,
                fontWeight: 600,
                letterSpacing: '-0.03em',
                lineHeight: 1.1,
                color: model.agentTimeMs > 0 ? pal.bar : pal.ink3,
              }}
            >
              {model.agentText}
            </div>
          </div>
        </div>
        <div className="num" style={{ fontSize: 11.5, color: pal.ink2 }}>
          {model.subMetricsLine}
        </div>
      </div>

      {/* Annual 3-Cell Pure Fact Tiles */}
      {isYear && (
        <div
          data-testid="annual-highlights-grid"
          style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}
        >
          {model.highlights.map((cell, idx) => (
            <div
              key={idx}
              style={{
                background: pal.tileBg,
                borderRadius: 8,
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 0,
              }}
            >
              <span style={{ fontSize: 10.5, color: pal.ink3 }}>{cell.label}</span>
              <span className="num truncate" style={{ fontSize: 14.5, fontWeight: 600, color: pal.ink, lineHeight: 1.25 }}>
                {cell.value}
              </span>
              <span className="num truncate" style={{ fontSize: 10.5, color: pal.ink2 }}>
                {cell.sub}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Optional Top-3 Focus Bars */}
      {model.topGroups.length > 0 && (
        <div data-testid="share-card-project-bars" style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          {model.topGroups.map((g, i) => (
            <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span className="truncate" style={{ fontWeight: 500, maxWidth: '80%' }}>
                  {g.name}
                </span>
                <span className="num" style={{ color: pal.ink2 }}>
                  {g.pct}%
                </span>
              </div>
              <div style={{ height: 5, borderRadius: 999, overflow: 'hidden', background: pal.track }}>
                <div
                  style={{
                    height: '100%',
                    borderRadius: 999,
                    width: `${Math.max(g.pct, 3)}%`,
                    background: pal.cats[g.slot] ?? pal.cats[0],
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Rhythm Bar Chart */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: pal.ink3 }}>
          <span>{model.rhythmTitle}</span>
          <span className="num">{model.rhythmPeakText}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: isYear ? 5 : 3, height: 46 }}>
          {model.rhythmBars.map((b, i) => {
            const pct = b.active ? Math.max(16, Math.round((b.value / maxBar) * 100)) : 9;
            const bg = !b.active
              ? pal.zero
              : isYear
                ? b.highlight
                  ? pal.bar
                  : pal.barMuted
                : b.highlight
                  ? pal.night
                  : pal.bar;
            return (
              <div
                key={i}
                title={b.tooltip}
                style={{
                  flex: 1,
                  borderRadius: isYear ? 3 : 2,
                  height: `${pct}%`,
                  background: bg,
                }}
              />
            );
          })}
        </div>
        <div className="num" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: pal.ink3 }}>
          <span>{model.rhythmTicks[0]}</span>
          <span>{model.rhythmTicks[1]}</span>
          <span>{model.rhythmTicks[2]}</span>
        </div>
      </div>

      {/* Footer */}
      <div
        className="share-card-footer"
        style={{
          paddingTop: 13,
          borderTop: `1px solid ${pal.line}`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          fontSize: 11,
          color: pal.ink3,
        }}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 7,
            fontSize: 13.5,
            fontWeight: 650,
            letterSpacing: '-0.03em',
            color: pal.ink,
          }}
        >
          <IdidLogo size={18} theme={dark ? 'dark' : 'light'} />
          <span>idid</span>
        </span>
        <span className="num" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {model.agents.map((a) => (
            <span key={a.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: pal.ink2 }}>
              <AgentMark agent={a.id} size={10} tinted={false} />
              <span>
                {a.short} {a.share}%
              </span>
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}

function ReceiptCardPreview({
  model,
  loading,
  bi,
}: {
  model: ShareCardModel;
  loading: boolean;
  bi: (zh: string, en: string) => string;
}) {
  const isYear = model.periodKind === 'year';
  const paper = '#FAF6EE';
  const ink = '#1F1D1A';
  const ink2 = '#6B655B';
  const ink3 = '#948C7F';
  const dash = '#CFC5B3';
  const barcode = buildBarcodePattern(`${model.yearLabel}-${model.sessions}-${model.focusTimeMs}`);

  const metricRows: { k: string; v: string; bold?: boolean }[] = [
    { k: bi('我专注', 'I FOCUSED'), v: model.focusText, bold: true },
    { k: bi('AI 耗时', 'AI RAN'), v: model.agentText, bold: true },
    { k: bi('对话场次', 'SESSIONS'), v: `${model.sessions}` },
  ];
  if (isYear && model.activeDays !== null) {
    metricRows.push({ k: bi('活跃天数', 'ACTIVE DAYS'), v: bi(`${model.activeDays} 天`, `${model.activeDays}d`) });
  }
  if (model.totalTokens > 0) {
    metricRows.push({ k: bi('消耗 TOKENS', 'TOKENS'), v: model.tokensText });
  }
  if (!isYear) {
    metricRows.push({ k: bi('问答占比', 'Q&A SHARE'), v: `${Math.round(model.pureThinkingRatio)}%` });
    metricRows.push({ k: bi('活跃高峰', 'PEAK HOUR'), v: model.highlights[2]?.value ?? '—' });
  }

  // Sawtooth SVG teeth across 408px (34 teeth × 12px)
  const toothCount = 34;
  const toothW = 408 / toothCount;
  const points: string[] = ['0,0', '408,0'];
  for (let i = toothCount; i >= 0; i -= 1) {
    const x = i * toothW;
    if (i < toothCount) points.push(`${(x + toothW / 2).toFixed(1)},9`);
    points.push(`${x.toFixed(1)},0`);
  }

  return (
    <div
      className="share-card-preview mono"
      data-testid="share-card-preview"
      data-card-style="receipt"
      style={{
        maxWidth: 408,
        width: '100%',
        margin: '0 auto',
        opacity: loading ? 0.65 : 1,
        transition: 'opacity 120ms ease',
        filter: 'drop-shadow(0 14px 26px rgba(0, 0, 0, 0.16))',
      }}
    >
      <div
        style={{
          background: paper,
          color: ink,
          borderRadius: '6px 6px 0 0',
          padding: '24px 24px 18px',
          display: 'flex',
          flexDirection: 'column',
          gap: 13,
          fontSize: 12,
          lineHeight: 1.45,
        }}
      >
        {/* Receipt Store Header */}
        <div style={{ textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ fontSize: 17, fontWeight: 700, letterSpacing: '0.28em', paddingLeft: '0.28em' }}>IDID</div>
          <div style={{ fontSize: 10, letterSpacing: '0.16em', color: ink3 }}>
            {isYear ? 'ANNUAL WORK LOG RECEIPT' : 'AI WORK LOG RECEIPT'}
          </div>
          <div style={{ fontSize: 11.5, color: ink2, marginTop: 2 }}>
            {model.title} · {model.rightMeta}
          </div>
        </div>

        <div style={{ borderTop: `1px dashed ${dash}` }} />

        {/* Core Dotted Rows */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {metricRows.map((row, idx) => (
            <div key={idx} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
              <span style={{ color: ink2, flexShrink: 0 }}>{row.k}</span>
              <span style={{ flex: 1, borderBottom: `1px dotted ${dash}`, transform: 'translateY(-3px)' }} />
              <span className="num" style={{ fontWeight: row.bold ? 700 : 600, fontSize: row.bold ? 13.5 : 12, flexShrink: 0 }}>
                {row.v}
              </span>
            </div>
          ))}
        </div>

        {/* Optional TOP FOCUS numbered section */}
        {model.topGroups.length > 0 && (
          <>
            <div style={{ borderTop: `1px dashed ${dash}` }} />
            <div data-testid="share-card-project-bars" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ fontSize: 10.5, letterSpacing: '0.12em', color: ink3, fontWeight: 600 }}>TOP FOCUS</div>
              {model.topGroups.map((g, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                  <span style={{ color: ink3, flexShrink: 0 }}>{String(i + 1).padStart(2, '0')}</span>
                  <span className="truncate" style={{ color: ink, maxWidth: '68%' }}>
                    {g.name}
                  </span>
                  <span style={{ flex: 1, borderBottom: `1px dotted ${dash}`, transform: 'translateY(-3px)' }} />
                  <span className="num" style={{ fontWeight: 600, flexShrink: 0 }}>
                    {g.pct}%
                  </span>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Highlights (Year 3 lines / Non-year hosts + rhythm density) */}
        <div style={{ borderTop: `1px dashed ${dash}` }} />
        {isYear ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {model.highlights.map((h, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
                <span style={{ color: ink2, flexShrink: 0 }}>{h.label}</span>
                <span style={{ flex: 1, borderBottom: `1px dotted ${dash}`, transform: 'translateY(-3px)' }} />
                <span className="num" style={{ fontWeight: 600, flexShrink: 0 }}>
                  {h.value}
                  {h.sub && h.value !== '—' && h.value !== bi('零熬夜', 'Zero late') ? ` (${h.sub})` : ''}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
              <span style={{ color: ink2, flexShrink: 0 }}>{bi('活跃机器', 'MACHINES')}</span>
              <span style={{ flex: 1, borderBottom: `1px dotted ${dash}`, transform: 'translateY(-3px)' }} />
              <span className="num" style={{ fontWeight: 600 }}>
                {model.activeHosts}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
              <span style={{ color: ink2 }}>{bi('全天节律', 'RHYTHM')}</span>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: 16, width: 150 }}>
                {(() => {
                  const mx = Math.max(...model.rhythmBars.map((b) => b.value), 1);
                  return model.rhythmBars.map((b, i) => (
                    <div
                      key={i}
                      style={{
                        flex: 1,
                        height: `${b.active ? Math.max(22, Math.round((b.value / mx) * 100)) : 12}%`,
                        background: b.active ? ink : '#DDD4C3',
                      }}
                    />
                  ));
                })()}
              </div>
            </div>
          </div>
        )}

        {/* Agents Summary */}
        {model.agents.length > 0 && (
          <>
            <div style={{ borderTop: `1px dashed ${dash}` }} />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, fontSize: 11 }}>
              <span style={{ color: ink3, letterSpacing: '0.08em' }}>AGENTS</span>
              <span className="num" style={{ color: ink, fontWeight: 600, textAlign: 'right' }}>
                {model.agents.map((a) => `${a.short} ${a.share}%`).join(' · ')}
              </span>
            </div>
          </>
        )}

        {/* Barcode + Footer */}
        <div style={{ paddingTop: 6, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'stretch', justifyContent: 'center', gap: 1.8, height: 28, width: '78%' }}>
            {barcode.map((w, i) => (
              <div
                key={i}
                style={{
                  width: w === 1 ? 1.2 : w === 2 ? 2.2 : 3.4,
                  background: i % 2 === 0 ? ink : 'transparent',
                }}
              />
            ))}
          </div>
          <div style={{ fontSize: 9.5, letterSpacing: '0.18em', color: ink3 }}>
            I DID. AI DID. · LOCAL FIRST
          </div>
        </div>
      </div>

      {/* Serrated Tear-Edge SVG */}
      <svg
        viewBox="0 0 408 10"
        preserveAspectRatio="none"
        style={{ display: 'block', width: '100%', height: 10 }}
        aria-hidden="true"
      >
        <polygon points={points.join(' ')} fill={paper} />
      </svg>
    </div>
  );
}

function PosterCardPreview({
  model,
  loading,
  bi,
}: {
  model: ShareCardModel;
  loading: boolean;
  bi: (zh: string, en: string) => string;
}) {
  const isYear = model.periodKind === 'year';
  const maxBar = Math.max(...model.rhythmBars.map((b) => b.value), 1);
  const glassStyle: CSSProperties = {
    background: 'rgba(255, 255, 255, 0.055)',
    border: '1px solid rgba(255, 255, 255, 0.10)',
    borderRadius: 11,
    padding: '12px 13px',
  };

  return (
    <div
      className="share-card-preview"
      data-testid="share-card-preview"
      data-card-style="poster"
      style={{
        maxWidth: 408,
        width: '100%',
        margin: '0 auto',
        borderRadius: 14,
        padding: 24,
        position: 'relative',
        overflow: 'hidden',
        background:
          'radial-gradient(circle at 86% 12%, rgba(99, 102, 241, 0.34), transparent 48%), radial-gradient(circle at 14% 88%, rgba(56, 189, 248, 0.22), transparent 50%), linear-gradient(155deg, #0D1222 0%, #141A33 52%, #0E1729 100%)',
        color: '#F8FAFC',
        boxShadow: '0 22px 54px -14px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.12)',
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        opacity: loading ? 0.65 : 1,
        transition: 'opacity 120ms ease',
      }}
    >
      {/* Subtle Large Watermark */}
      <div
        className="num"
        aria-hidden="true"
        style={{
          position: 'absolute',
          top: -8,
          right: 14,
          fontSize: 66,
          fontWeight: 750,
          letterSpacing: '-0.05em',
          color: 'rgba(255, 255, 255, 0.065)',
          lineHeight: 1,
          pointerEvents: 'none',
          userSelect: 'none',
        }}
      >
        {model.watermark}
      </div>

      {/* Top Row */}
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, position: 'relative' }}>
        <span style={{ fontSize: 12.5, fontWeight: 550, color: '#CBD5E1' }}>{model.title}</span>
        <span className="num" style={{ fontSize: 11, color: '#94A3B8' }}>
          {model.rightMeta}
        </span>
      </div>

      {/* Row 1 Bento: Left Big Focus + Right Stacked AI & Tokens */}
      <div style={{ display: 'grid', gridTemplateColumns: '1.32fr 1fr', gap: 9, position: 'relative' }}>
        <div style={{ ...glassStyle, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 6 }}>
          <span style={{ fontSize: 11, color: '#94A3B8' }}>{bi('我专注', 'I Focused')}</span>
          <div className="num" style={{ fontSize: 30, fontWeight: 700, letterSpacing: '-0.035em', lineHeight: 1.08 }}>
            {model.focusText}
          </div>
          <span className="num truncate" style={{ fontSize: 11, color: '#94A3B8' }}>
            {isYear && model.activeDays !== null
              ? bi(`${model.sessions} 场 · ${model.activeDays} 天`, `${model.sessions} sessions · ${model.activeDays}d`)
              : bi(`${model.sessions} 场 · ${model.activeHosts} 台机器`, `${model.sessions} sessions · ${model.activeHosts} hosts`)}
          </span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          <div style={{ ...glassStyle, flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
            <span style={{ fontSize: 10.5, color: '#94A3B8' }}>{bi('AI 耗时', 'AI Ran')}</span>
            <span className="num truncate" style={{ fontSize: 19, fontWeight: 650, color: '#93C5FD', letterSpacing: '-0.02em' }}>
              {model.agentText}
            </span>
          </div>
          <div style={{ ...glassStyle, flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
            <span style={{ fontSize: 10.5, color: '#94A3B8' }}>
              {model.totalTokens > 0 ? 'Tokens' : bi('问答占比', 'Q&A Share')}
            </span>
            <span className="num truncate" style={{ fontSize: 18, fontWeight: 650, color: '#C4B5FD', letterSpacing: '-0.02em' }}>
              {model.totalTokens > 0 ? model.tokensText : `${Math.round(model.pureThinkingRatio)}%`}
            </span>
          </div>
        </div>
      </div>

      {/* Row 2 Bento: Left Rhythm Chart + Right 2 Highlight Tiles */}
      <div style={{ display: 'grid', gridTemplateColumns: '1.32fr 1fr', gap: 9, position: 'relative' }}>
        <div style={{ ...glassStyle, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 7 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: '#94A3B8' }}>
            <span>{model.rhythmTitle}</span>
            <span className="num" style={{ color: '#CBD5E1' }}>
              {model.rhythmPeakText}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: isYear ? 4 : 2, height: 50 }}>
            {model.rhythmBars.map((b, i) => {
              const pct = b.active ? Math.max(16, Math.round((b.value / maxBar) * 100)) : 10;
              const bg = !b.active
                ? 'rgba(255,255,255,0.10)'
                : isYear
                  ? b.highlight
                    ? 'linear-gradient(180deg, #60A5FA 0%, #818CF8 100%)'
                    : 'rgba(129, 140, 248, 0.55)'
                  : b.highlight
                    ? '#FBBF24'
                    : '#60A5FA';
              return (
                <div
                  key={i}
                  title={b.tooltip}
                  style={{ flex: 1, borderRadius: 2.5, height: `${pct}%`, background: bg }}
                />
              );
            })}
          </div>
          <div className="num" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9.5, color: '#64748B' }}>
            <span>{model.rhythmTicks[0]}</span>
            <span>{model.rhythmTicks[1]}</span>
            <span>{model.rhythmTicks[2]}</span>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          {isYear ? (
            <>
              <div style={{ ...glassStyle, flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
                <span style={{ fontSize: 10.5, color: '#94A3B8' }}>{model.highlights[0]?.label}</span>
                <span className="num truncate" style={{ fontSize: 16, fontWeight: 650, color: '#F8FAFC' }}>
                  {model.highlights[0]?.value}
                </span>
                <span className="num truncate" style={{ fontSize: 10.5, color: '#94A3B8' }}>
                  {model.highlights[0]?.sub}
                </span>
              </div>
              <div style={{ ...glassStyle, flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 3 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5 }}>
                  <span style={{ color: '#94A3B8' }}>{model.highlights[1]?.label}</span>
                  <span className="num" style={{ fontWeight: 600, color: '#6EE7B7' }}>
                    {model.highlights[1]?.value}
                  </span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5 }}>
                  <span style={{ color: '#94A3B8' }}>{model.highlights[2]?.label}</span>
                  <span className="num" style={{ fontWeight: 600, color: '#FDE68A' }}>
                    {model.highlights[2]?.value}
                  </span>
                </div>
              </div>
            </>
          ) : (
            <>
              <div style={{ ...glassStyle, flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
                <span style={{ fontSize: 10.5, color: '#94A3B8' }}>{model.highlights[0]?.label}</span>
                <span className="num truncate" style={{ fontSize: 16, fontWeight: 650 }}>
                  {model.highlights[0]?.value}
                </span>
                <span className="num truncate" style={{ fontSize: 10.5, color: '#94A3B8' }}>
                  {model.highlights[0]?.sub}
                </span>
              </div>
              <div style={{ ...glassStyle, flex: 1, padding: '10px 12px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
                <span style={{ fontSize: 10.5, color: '#94A3B8' }}>{model.highlights[2]?.label}</span>
                <span className="num truncate" style={{ fontSize: 16, fontWeight: 650, color: '#6EE7B7' }}>
                  {model.highlights[2]?.value}
                </span>
                <span className="num truncate" style={{ fontSize: 10.5, color: '#94A3B8' }}>
                  {bi('问答', 'Q&A')} {model.highlights[1]?.value}
                </span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Row 3 Optional Stacked Share Bar */}
      {model.topGroups.length > 0 && (
        <div
          data-testid="share-card-project-bars"
          style={{ ...glassStyle, padding: '11px 13px', display: 'flex', flexDirection: 'column', gap: 8, position: 'relative' }}
        >
          <div style={{ display: 'flex', height: 9, borderRadius: 999, overflow: 'hidden', gap: 2, background: 'rgba(255,255,255,0.08)' }}>
            {model.topGroups.map((g, i) => (
              <div
                key={i}
                style={{
                  width: `${Math.max(g.pct, 4)}%`,
                  background: POSTER_CATS[g.slot] ?? POSTER_CATS[0],
                  borderRadius: 999,
                }}
              />
            ))}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px 12px', fontSize: 11 }}>
            {model.topGroups.map((g, i) => (
              <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, maxWidth: '47%' }}>
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 999,
                    background: POSTER_CATS[g.slot] ?? POSTER_CATS[0],
                    flexShrink: 0,
                  }}
                />
                <span className="truncate" style={{ color: '#E2E8F0' }}>
                  {g.name}
                </span>
                <span className="num" style={{ color: '#94A3B8', flexShrink: 0 }}>
                  {g.pct}%
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Footer */}
      <div
        className="share-card-footer"
        style={{
          paddingTop: 11,
          borderTop: '1px solid rgba(255, 255, 255, 0.10)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          fontSize: 11,
          color: '#94A3B8',
          position: 'relative',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 13.5, fontWeight: 650, letterSpacing: '-0.03em', color: '#F8FAFC' }}>
          <IdidLogo size={18} theme="dark" />
          <span>idid</span>
        </span>
        <span className="num" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {model.agents.map((a) => (
            <span key={a.id} style={{ color: '#CBD5E1' }}>
              {a.short} {a.share}%
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}

function TerminalCardPreview({
  model,
  loading,
}: {
  model: ShareCardModel;
  loading: boolean;
}) {
  const bg = '#0B100E';
  const barBg = '#121A16';
  const border = '#1E2E26';
  const green = '#34D399';
  const brightGreen = '#6EE7B7';
  const text = '#ECFDF5';
  const muted = '#6B8F7E';
  const dim = '#233B30';

  const kvRows: { k: string; v: string }[] = [
    { k: 'focus', v: model.focusText },
    { k: 'ai_time', v: model.agentText },
    {
      k: 'sessions',
      v: model.activeDays !== null ? `${model.sessions} (${model.activeDays}d)` : `${model.sessions}`,
    },
  ];
  if (model.totalTokens > 0) kvRows.push({ k: 'tokens', v: model.tokensText });
  for (const h of model.highlights) {
    const val = h.termKey === 'hosts' ? `${model.activeHosts}` : h.value;
    kvRows.push({ k: h.termKey, v: val });
  }

  return (
    <div
      className="share-card-preview mono"
      data-testid="share-card-preview"
      data-card-style="terminal"
      style={{
        maxWidth: 408,
        width: '100%',
        margin: '0 auto',
        borderRadius: 12,
        overflow: 'hidden',
        background: bg,
        color: text,
        border: `1px solid ${border}`,
        boxShadow: '0 22px 54px -14px rgba(0,0,0,0.70)',
        opacity: loading ? 0.65 : 1,
        transition: 'opacity 120ms ease',
        fontSize: 11.5,
        lineHeight: 1.45,
      }}
    >
      {/* Window Title Bar */}
      <div
        style={{
          background: barBg,
          borderBottom: `1px solid ${border}`,
          padding: '8px 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 9, height: 9, borderRadius: 999, background: '#FF5F56' }} />
          <span style={{ width: 9, height: 9, borderRadius: 999, background: '#FFBD2E' }} />
          <span style={{ width: 9, height: 9, borderRadius: 999, background: '#27C93F' }} />
        </div>
        <span className="truncate" style={{ fontSize: 10.5, color: muted }}>
          {model.cliTitle}
        </span>
        <span style={{ width: 39 }} />
      </div>

      {/* Terminal Body */}
      <div style={{ padding: '14px 16px 15px', display: 'flex', flexDirection: 'column', gap: 13 }}>
        {/* Command Prompt */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span className="truncate" style={{ color: text }}>
            <span style={{ color: green }}>$</span> {model.cliCommand.replace(/^\$\s*/, '')}
          </span>
          <span style={{ fontSize: 10, color: muted, flexShrink: 0 }}>{model.rightMeta}</span>
        </div>

        {/* Neofetch 2-Column Layout */}
        <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 16, alignItems: 'center' }}>
          {/* Left: ASCII Block Heatmap */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: model.terminalRows.length > 9 ? 1.5 : 3.5, fontSize: 10.5, lineHeight: 1.25 }}>
            {model.terminalRows.map((row, idx) => {
              const bar = asciiBar(row.ratio, 9);
              return (
                <div key={idx} style={{ whiteSpace: 'pre' }}>
                  <span style={{ color: muted }}>{row.label} </span>
                  <span style={{ color: row.peak ? brightGreen : green }}>{bar.filled}</span>
                  <span style={{ color: dim }}>{bar.empty}</span>
                </div>
              );
            })}
          </div>

          {/* Right: Key-Value Spec Table */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3.5, minWidth: 0 }}>
            {kvRows.map((kv, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
                <span style={{ color: green, minWidth: 62, flexShrink: 0 }}>{kv.k}</span>
                <span className="truncate" style={{ color: text, fontWeight: i < 2 ? 650 : 500 }}>
                  {kv.v}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Optional # top_focus ASCII bars */}
        {model.topGroups.length > 0 && (
          <div
            data-testid="share-card-project-bars"
            style={{
              paddingTop: 10,
              borderTop: `1px solid ${border}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              fontSize: 11,
            }}
          >
            <div style={{ color: muted, fontSize: 10.5 }}># top_focus</div>
            {model.topGroups.map((g, i) => {
              const bar = asciiBar(g.pct / 100, 10);
              return (
                <div key={i} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span className="truncate" style={{ color: text, flex: 1 }}>
                    {g.name}
                  </span>
                  <span style={{ whiteSpace: 'pre', flexShrink: 0, fontSize: 10.5 }}>
                    <span style={{ color: green }}>{bar.filled}</span>
                    <span style={{ color: dim }}>{bar.empty}</span>
                    <span style={{ color: muted }}> {String(g.pct).padStart(2, ' ')}%</span>
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {/* Footer */}
        <div
          style={{
            paddingTop: 10,
            borderTop: `1px solid ${border}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            fontSize: 10.5,
          }}
        >
          <span className="truncate" style={{ color: muted }}>
            agents:{' '}
            <span style={{ color: text }}>
              {model.agents.length > 0 ? model.agents.map((a) => `${a.short} ${a.share}%`).join(' · ') : 'none'}
            </span>
          </span>
          <span style={{ color: brightGreen, fontWeight: 700, flexShrink: 0 }}>idid_</span>
        </div>
      </div>
    </div>
  );
}

/* ============================================================================
 * 2x NATIVE CANVAS PNG RENDERERS (816px width, 1:1 visual match with DOM)
 * ========================================================================== */

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

const SANS_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", sans-serif';
const MONO_FONT = '"SF Mono", ui-monospace, Menlo, Consolas, "PingFang SC", monospace';

export function renderShareCardCanvas(model: ShareCardModel, style: ShareCardStyle): HTMLCanvasElement | null {
  if (style === 'receipt') return renderReceiptCanvas(model);
  if (style === 'poster') return renderPosterCanvas(model);
  if (style === 'terminal') return renderTerminalCanvas(model);
  return renderClassicCanvas(model, style === 'classic-dark');
}

function renderClassicCanvas(model: ShareCardModel, dark: boolean): HTMLCanvasElement | null {
  const pal = dark ? CLASSIC_DARK : CLASSIC_LIGHT;
  const isYear = model.periodKind === 'year';
  const bi = (zh: string, en: string) => (model.isEn ? en : zh);
  const hasBars = model.topGroups.length > 0;
  const barStep = model.topGroups.length > 3 ? 62 : 74;

  let curY = 266;
  const highlightsY = curY;
  if (isYear) curY += 150;
  const barsStartY = curY + 12;
  if (hasBars) curY = barsStartY + model.topGroups.length * barStep + 18;
  const rhythmHeaderY = curY + 16;
  const chartBottomY = rhythmHeaderY + 132;
  const ticksY = chartBottomY + 28;
  const footerLineY = ticksY + 34;
  const totalH = footerLineY + 90;

  const canvas = document.createElement('canvas');
  canvas.width = 816;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, 816, totalH);

  // Top Row
  ctx.fillStyle = pal.ink2;
  ctx.font = `500 23px ${SANS_FONT}`;
  ctx.textAlign = 'left';
  ctx.fillText(model.title, 56, 78);

  ctx.fillStyle = pal.ink3;
  ctx.font = `400 20px ${SANS_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.rightMeta, 760, 78);
  ctx.textAlign = 'left';

  // Dual Hero: I did. AI did.
  ctx.fillStyle = pal.ink3;
  ctx.font = `500 20px ${SANS_FONT}`;
  ctx.fillText(bi('我专注', 'I Focused'), 56, 128);
  ctx.fillText(bi('AI 耗时', 'AI Ran'), 430, 128);

  ctx.fillStyle = pal.ink;
  ctx.font = `600 58px ${SANS_FONT}`;
  ctx.fillText(model.focusText, 56, 192);

  ctx.fillStyle = model.agentTimeMs > 0 ? pal.bar : pal.ink3;
  ctx.font = `600 58px ${SANS_FONT}`;
  ctx.fillText(model.agentText, 430, 192);

  // Center vertical divider
  ctx.fillStyle = pal.line;
  ctx.fillRect(402, 114, 2, 84);

  // Sub-metrics
  ctx.fillStyle = pal.ink2;
  ctx.font = `400 21px ${SANS_FONT}`;
  ctx.fillText(model.subMetricsLine, 56, 236);

  // Annual 3-cell fact tiles
  if (isYear) {
    const gap = 16;
    const cellW = (704 - gap * 2) / 3;
    model.highlights.forEach((cell, idx) => {
      const cx = 56 + idx * (cellW + gap);
      ctx.fillStyle = pal.tileBg;
      drawRoundedRect(ctx, cx, highlightsY, cellW, 120, 14);
      ctx.fill();

      ctx.fillStyle = pal.ink3;
      ctx.font = `400 18px ${SANS_FONT}`;
      ctx.fillText(cell.label, cx + 18, highlightsY + 33);

      ctx.fillStyle = pal.ink;
      ctx.font = `600 28px ${SANS_FONT}`;
      ctx.fillText(cell.value, cx + 18, highlightsY + 72);

      ctx.fillStyle = pal.ink2;
      ctx.font = `400 18px ${SANS_FONT}`;
      ctx.fillText(cell.sub, cx + 18, highlightsY + 102);
    });
  }

  // Optional Top-3 Focus Bars
  if (hasBars) {
    model.topGroups.forEach((g, i) => {
      const y = barsStartY + i * barStep;
      ctx.fillStyle = pal.ink;
      ctx.font = `500 21px ${SANS_FONT}`;
      ctx.fillText(clipText(g.name, 26), 56, y);

      ctx.fillStyle = pal.ink2;
      ctx.textAlign = 'right';
      ctx.font = `500 20px ${SANS_FONT}`;
      ctx.fillText(`${g.pct}%`, 760, y);
      ctx.textAlign = 'left';

      ctx.fillStyle = pal.track;
      drawRoundedRect(ctx, 56, y + 14, 704, 10, 5);
      ctx.fill();
      ctx.fillStyle = pal.cats[g.slot] ?? pal.cats[0]!;
      drawRoundedRect(ctx, 56, y + 14, Math.max(10, Math.round((704 * g.pct) / 100)), 10, 5);
      ctx.fill();
    });
  }

  // Rhythm Bar Chart
  ctx.fillStyle = pal.ink3;
  ctx.font = `400 20px ${SANS_FONT}`;
  ctx.fillText(model.rhythmTitle, 56, rhythmHeaderY);
  ctx.textAlign = 'right';
  ctx.fillText(model.rhythmPeakText, 760, rhythmHeaderY);
  ctx.textAlign = 'left';

  const maxBar = Math.max(...model.rhythmBars.map((b) => b.value), 1);
  const count = model.rhythmBars.length;
  const bGap = isYear ? 12 : 6;
  const bW = (704 - bGap * (count - 1)) / count;
  model.rhythmBars.forEach((b, idx) => {
    const bh = b.active ? Math.max(14, Math.round((b.value / maxBar) * 96)) : 10;
    ctx.fillStyle = !b.active
      ? pal.zero
      : isYear
        ? b.highlight
          ? pal.bar
          : pal.barMuted
        : b.highlight
          ? pal.night
          : pal.bar;
    drawRoundedRect(ctx, 56 + idx * (bW + bGap), chartBottomY - bh, bW, bh, isYear ? 5 : 3);
    ctx.fill();
  });

  ctx.fillStyle = pal.ink3;
  ctx.font = `400 18px ${SANS_FONT}`;
  ctx.textAlign = 'left';
  ctx.fillText(model.rhythmTicks[0], 56, ticksY);
  ctx.textAlign = 'center';
  ctx.fillText(model.rhythmTicks[1], 408, ticksY);
  ctx.textAlign = 'right';
  ctx.fillText(model.rhythmTicks[2], 760, ticksY);
  ctx.textAlign = 'left';

  // Footer
  ctx.strokeStyle = pal.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(56, footerLineY);
  ctx.lineTo(760, footerLineY);
  ctx.stroke();

  drawIdidLogoOnCanvas(ctx, 56, footerLineY + 20, 34, dark ? 'dark' : 'light');

  ctx.fillStyle = pal.ink;
  ctx.font = `600 24px ${SANS_FONT}`;
  ctx.fillText('idid', 100, footerLineY + 45);

  ctx.fillStyle = pal.ink2;
  ctx.font = `400 19px ${SANS_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.agents.map((a) => `${a.short} ${a.share}%`).join(' · '), 760, footerLineY + 45);

  return canvas;
}

function renderReceiptCanvas(model: ShareCardModel): HTMLCanvasElement | null {
  const isYear = model.periodKind === 'year';
  const bi = (zh: string, en: string) => (model.isEn ? en : zh);
  const paper = '#FAF6EE';
  const ink = '#1F1D1A';
  const ink2 = '#6B655B';
  const ink3 = '#948C7F';
  const dash = '#CFC5B3';

  const metricRows: { k: string; v: string; bold?: boolean }[] = [
    { k: bi('我专注', 'I FOCUSED'), v: model.focusText, bold: true },
    { k: bi('AI 耗时', 'AI RAN'), v: model.agentText, bold: true },
    { k: bi('对话场次', 'SESSIONS'), v: `${model.sessions}` },
  ];
  if (isYear && model.activeDays !== null) {
    metricRows.push({ k: bi('活跃天数', 'ACTIVE DAYS'), v: bi(`${model.activeDays} 天`, `${model.activeDays}d`) });
  }
  if (model.totalTokens > 0) {
    metricRows.push({ k: bi('消耗 TOKENS', 'TOKENS'), v: model.tokensText });
  }
  if (!isYear) {
    metricRows.push({ k: bi('问答占比', 'Q&A SHARE'), v: `${Math.round(model.pureThinkingRatio)}%` });
    metricRows.push({ k: bi('活跃高峰', 'PEAK HOUR'), v: model.highlights[2]?.value ?? '—' });
  }

  const hasGroups = model.topGroups.length > 0;
  const hasAgents = model.agents.length > 0;

  let bodyH = 176 + metricRows.length * 42 + 28;
  if (hasGroups) bodyH += 50 + model.topGroups.length * 38 + 26;
  bodyH += (isYear ? model.highlights.length * 38 : 88) + 28;
  if (hasAgents) bodyH += 64;
  bodyH += 136; // barcode + footer
  const toothH = 18;
  const totalH = bodyH + toothH;

  const canvas = document.createElement('canvas');
  canvas.width = 816;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Draw serrated receipt paper silhouette
  const teeth = 34;
  const tw = 816 / teeth;
  ctx.fillStyle = paper;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(816, 0);
  ctx.lineTo(816, bodyH);
  for (let i = teeth; i >= 0; i -= 1) {
    const x = i * tw;
    if (i < teeth) ctx.lineTo(x + tw / 2, bodyH + toothH);
    ctx.lineTo(x, bodyH);
  }
  ctx.closePath();
  ctx.fill();

  const drawDashed = (y: number) => {
    ctx.save();
    ctx.strokeStyle = dash;
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 8]);
    ctx.beginPath();
    ctx.moveTo(48, y);
    ctx.lineTo(768, y);
    ctx.stroke();
    ctx.restore();
  };

  const drawDottedRow = (y: number, leftText: string, rightText: string, bold = false) => {
    ctx.font = `400 22px ${MONO_FONT}`;
    ctx.fillStyle = ink2;
    ctx.textAlign = 'left';
    ctx.fillText(leftText, 48, y);
    const lw = ctx.measureText(leftText).width;

    ctx.font = `${bold ? 700 : 600} ${bold ? 25 : 22}px ${MONO_FONT}`;
    ctx.fillStyle = ink;
    ctx.textAlign = 'right';
    ctx.fillText(rightText, 768, y);
    const rw = ctx.measureText(rightText).width;

    const dotStart = 48 + lw + 14;
    const dotEnd = 768 - rw - 14;
    if (dotEnd > dotStart + 10) {
      ctx.save();
      ctx.strokeStyle = dash;
      ctx.lineWidth = 2;
      ctx.setLineDash([3, 7]);
      ctx.beginPath();
      ctx.moveTo(dotStart, y - 5);
      ctx.lineTo(dotEnd, y - 5);
      ctx.stroke();
      ctx.restore();
    }
    ctx.textAlign = 'left';
  };

  // Header
  ctx.textAlign = 'center';
  ctx.fillStyle = ink;
  ctx.font = `700 34px ${MONO_FONT}`;
  ctx.fillText('I  D  I  D', 408, 74);

  ctx.fillStyle = ink3;
  ctx.font = `500 18px ${MONO_FONT}`;
  ctx.fillText(isYear ? 'ANNUAL WORK LOG RECEIPT' : 'AI WORK LOG RECEIPT', 408, 108);

  ctx.fillStyle = ink2;
  ctx.font = `400 21px ${MONO_FONT}`;
  ctx.fillText(`${model.title} · ${model.rightMeta}`, 408, 142);
  ctx.textAlign = 'left';

  let y = 172;
  drawDashed(y);
  y += 40;

  for (const row of metricRows) {
    drawDottedRow(y, row.k, row.v, row.bold);
    y += 42;
  }

  if (hasGroups) {
    y -= 6;
    drawDashed(y);
    y += 38;
    ctx.fillStyle = ink3;
    ctx.font = `600 19px ${MONO_FONT}`;
    ctx.fillText('TOP FOCUS', 48, y);
    y += 36;
    model.topGroups.forEach((g, idx) => {
      const prefix = `${String(idx + 1).padStart(2, '0')} ${clipText(g.name, 20)}`;
      drawDottedRow(y, prefix, `${g.pct}%`, false);
      y += 38;
    });
  }

  y -= 4;
  drawDashed(y);
  y += 38;

  if (isYear) {
    for (const h of model.highlights) {
      const val =
        h.sub && h.value !== '—' && h.value !== bi('零熬夜', 'Zero late') ? `${h.value} (${h.sub})` : h.value;
      drawDottedRow(y, h.label, val, false);
      y += 38;
    }
  } else {
    drawDottedRow(y, bi('活跃机器', 'MACHINES'), `${model.activeHosts}`, false);
    y += 40;
    ctx.font = `400 22px ${MONO_FONT}`;
    ctx.fillStyle = ink2;
    ctx.fillText(bi('全天节律', 'RHYTHM'), 48, y);
    const mx = Math.max(...model.rhythmBars.map((b) => b.value), 1);
    const barAreaW = 300;
    const bx0 = 768 - barAreaW;
    const bw = (barAreaW - 23 * 3) / 24;
    model.rhythmBars.forEach((b, idx) => {
      const bh = b.active ? Math.max(8, Math.round((b.value / mx) * 30)) : 4;
      ctx.fillStyle = b.active ? ink : '#DDD4C3';
      ctx.fillRect(bx0 + idx * (bw + 3), y - bh + 2, bw, bh);
    });
    y += 34;
  }

  if (hasAgents) {
    drawDashed(y);
    y += 38;
    ctx.fillStyle = ink3;
    ctx.font = `500 19px ${MONO_FONT}`;
    ctx.fillText('AGENTS', 48, y);
    ctx.fillStyle = ink;
    ctx.font = `600 20px ${MONO_FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(model.agents.map((a) => `${a.short} ${a.share}%`).join(' · '), 768, y);
    ctx.textAlign = 'left';
    y += 28;
  }

  // Deterministic Barcode
  const barcode = buildBarcodePattern(`${model.yearLabel}-${model.sessions}-${model.focusTimeMs}`);
  const barWidths = barcode.map((w) => (w === 1 ? 3 : w === 2 ? 6 : 9));
  const totalBarW = barWidths.reduce((a, w) => a + w, 0) + (barcode.length - 1) * 4;
  let bx = (816 - totalBarW) / 2;
  const barY = y + 18;
  barcode.forEach((_, idx) => {
    const w = barWidths[idx]!;
    if (idx % 2 === 0) {
      ctx.fillStyle = ink;
      ctx.fillRect(bx, barY, w, 54);
    }
    bx += w + 4;
  });

  ctx.textAlign = 'center';
  ctx.fillStyle = ink3;
  ctx.font = `500 17px ${MONO_FONT}`;
  ctx.fillText('I DID. AI DID. · LOCAL FIRST', 408, barY + 84);

  return canvas;
}

function renderPosterCanvas(model: ShareCardModel): HTMLCanvasElement | null {
  const isYear = model.periodKind === 'year';
  const bi = (zh: string, en: string) => (model.isEn ? en : zh);
  const hasGroups = model.topGroups.length > 0;

  const row1Y = 104;
  const row1H = 210;
  const row2Y = row1Y + row1H + 18;
  const row2H = 228;
  const row3Y = row2Y + row2H + 18;
  const row3H = hasGroups ? (model.topGroups.length > 2 ? 124 : 96) : 0;
  const footerLineY = hasGroups ? row3Y + row3H + 26 : row2Y + row2H + 28;
  const totalH = footerLineY + 84;

  const canvas = document.createElement('canvas');
  canvas.width = 816;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Base aurora gradient
  const lin = ctx.createLinearGradient(0, 0, 816, totalH);
  lin.addColorStop(0, '#0D1222');
  lin.addColorStop(0.52, '#141A33');
  lin.addColorStop(1, '#0E1729');
  ctx.fillStyle = lin;
  ctx.fillRect(0, 0, 816, totalH);

  const glow1 = ctx.createRadialGradient(700, 110, 10, 700, 110, 380);
  glow1.addColorStop(0, 'rgba(99, 102, 241, 0.34)');
  glow1.addColorStop(1, 'rgba(99, 102, 241, 0)');
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, 816, totalH);

  const glow2 = ctx.createRadialGradient(120, totalH - 120, 10, 120, totalH - 120, 380);
  glow2.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
  glow2.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, 816, totalH);

  // Subtle Watermark
  ctx.fillStyle = 'rgba(255, 255, 255, 0.065)';
  ctx.font = `700 132px ${SANS_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.watermark, 788, 114);
  ctx.textAlign = 'left';

  // Top Header
  ctx.fillStyle = '#CBD5E1';
  ctx.font = `500 23px ${SANS_FONT}`;
  ctx.fillText(model.title, 48, 72);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 20px ${SANS_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.rightMeta, 768, 72);
  ctx.textAlign = 'left';

  const drawGlass = (x: number, y: number, w: number, h: number) => {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.055)';
    drawRoundedRect(ctx, x, y, w, h, 20);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.lineWidth = 2;
    drawRoundedRect(ctx, x, y, w, h, 20);
    ctx.stroke();
  };

  const leftW = 406;
  const gap = 18;
  const rightX = 48 + leftW + gap;
  const rightW = 720 - leftW - gap;

  // Row 1 Left: Big Focus
  drawGlass(48, row1Y, leftW, row1H);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 20px ${SANS_FONT}`;
  ctx.fillText(bi('我专注', 'I Focused'), 74, row1Y + 44);
  ctx.fillStyle = '#F8FAFC';
  ctx.font = `700 58px ${SANS_FONT}`;
  ctx.fillText(model.focusText, 74, row1Y + 128);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 20px ${SANS_FONT}`;
  const subRow1 =
    isYear && model.activeDays !== null
      ? bi(`${model.sessions} 场 · ${model.activeDays} 天`, `${model.sessions} sessions · ${model.activeDays}d`)
      : bi(`${model.sessions} 场 · ${model.activeHosts} 台机器`, `${model.sessions} sessions · ${model.activeHosts} hosts`);
  ctx.fillText(subRow1, 74, row1Y + 178);

  // Row 1 Right: AI + Tokens
  const halfH = (row1H - gap) / 2;
  drawGlass(rightX, row1Y, rightW, halfH);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 19px ${SANS_FONT}`;
  ctx.fillText(bi('AI 耗时', 'AI Ran'), rightX + 24, row1Y + 36);
  ctx.fillStyle = '#93C5FD';
  ctx.font = `600 36px ${SANS_FONT}`;
  ctx.fillText(model.agentText, rightX + 24, row1Y + 78);

  const r1BotY = row1Y + halfH + gap;
  drawGlass(rightX, r1BotY, rightW, halfH);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 19px ${SANS_FONT}`;
  ctx.fillText(model.totalTokens > 0 ? 'Tokens' : bi('问答占比', 'Q&A Share'), rightX + 24, r1BotY + 36);
  ctx.fillStyle = '#C4B5FD';
  ctx.font = `600 34px ${SANS_FONT}`;
  ctx.fillText(
    model.totalTokens > 0 ? model.tokensText : `${Math.round(model.pureThinkingRatio)}%`,
    rightX + 24,
    r1BotY + 78,
  );

  // Row 2 Left: Rhythm Chart
  drawGlass(48, row2Y, leftW, row2H);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 19px ${SANS_FONT}`;
  ctx.fillText(model.rhythmTitle, 74, row2Y + 38);
  ctx.fillStyle = '#CBD5E1';
  ctx.textAlign = 'right';
  ctx.fillText(model.rhythmPeakText, 48 + leftW - 24, row2Y + 38);
  ctx.textAlign = 'left';

  const maxBar = Math.max(...model.rhythmBars.map((b) => b.value), 1);
  const bCount = model.rhythmBars.length;
  const bGap = isYear ? 8 : 4;
  const chartW = leftW - 52;
  const bw = (chartW - bGap * (bCount - 1)) / bCount;
  const chartBot = row2Y + 174;
  model.rhythmBars.forEach((b, idx) => {
    const bh = b.active ? Math.max(14, Math.round((b.value / maxBar) * 102)) : 10;
    ctx.fillStyle = !b.active
      ? 'rgba(255,255,255,0.10)'
      : isYear
        ? b.highlight
          ? '#60A5FA'
          : 'rgba(129, 140, 248, 0.55)'
        : b.highlight
          ? '#FBBF24'
          : '#60A5FA';
    drawRoundedRect(ctx, 74 + idx * (bw + bGap), chartBot - bh, bw, bh, 4);
    ctx.fill();
  });
  ctx.fillStyle = '#64748B';
  ctx.font = `400 17px ${SANS_FONT}`;
  ctx.fillText(model.rhythmTicks[0], 74, row2Y + 206);
  ctx.textAlign = 'center';
  ctx.fillText(model.rhythmTicks[1], 74 + chartW / 2, row2Y + 206);
  ctx.textAlign = 'right';
  ctx.fillText(model.rhythmTicks[2], 74 + chartW, row2Y + 206);
  ctx.textAlign = 'left';

  // Row 2 Right: Highlights
  const r2HalfH = (row2H - gap) / 2;
  drawGlass(rightX, row2Y, rightW, r2HalfH);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 19px ${SANS_FONT}`;
  ctx.fillText(model.highlights[0]?.label ?? '', rightX + 24, row2Y + 34);
  ctx.fillStyle = '#F8FAFC';
  ctx.font = `600 30px ${SANS_FONT}`;
  ctx.fillText(model.highlights[0]?.value ?? '—', rightX + 24, row2Y + 69);
  ctx.fillStyle = '#94A3B8';
  ctx.font = `400 18px ${SANS_FONT}`;
  ctx.fillText(model.highlights[0]?.sub ?? '', rightX + 24, row2Y + 95);

  const r2BotY = row2Y + r2HalfH + gap;
  drawGlass(rightX, r2BotY, rightW, r2HalfH);
  if (isYear) {
    ctx.fillStyle = '#94A3B8';
    ctx.font = `400 19px ${SANS_FONT}`;
    ctx.fillText(model.highlights[1]?.label ?? '', rightX + 24, r2BotY + 42);
    ctx.fillStyle = '#6EE7B7';
    ctx.font = `600 22px ${SANS_FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(model.highlights[1]?.value ?? '—', rightX + rightW - 24, r2BotY + 42);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#94A3B8';
    ctx.font = `400 19px ${SANS_FONT}`;
    ctx.fillText(model.highlights[2]?.label ?? '', rightX + 24, r2BotY + 82);
    ctx.fillStyle = '#FDE68A';
    ctx.font = `600 22px ${SANS_FONT}`;
    ctx.textAlign = 'right';
    ctx.fillText(model.highlights[2]?.value ?? '—', rightX + rightW - 24, r2BotY + 82);
    ctx.textAlign = 'left';
  } else {
    ctx.fillStyle = '#94A3B8';
    ctx.font = `400 19px ${SANS_FONT}`;
    ctx.fillText(model.highlights[2]?.label ?? '', rightX + 24, r2BotY + 34);
    ctx.fillStyle = '#6EE7B7';
    ctx.font = `600 30px ${SANS_FONT}`;
    ctx.fillText(model.highlights[2]?.value ?? '—', rightX + 24, r2BotY + 69);
    ctx.fillStyle = '#94A3B8';
    ctx.font = `400 18px ${SANS_FONT}`;
    ctx.fillText(`${bi('问答', 'Q&A')} ${model.highlights[1]?.value ?? '0%'}`, rightX + 24, r2BotY + 95);
  }

  // Row 3 Optional Stacked Bar + Legend
  if (hasGroups) {
    drawGlass(48, row3Y, 720, row3H);
    const barX = 74;
    const barY = row3Y + 26;
    const barW = 668;
    const totalPct = model.topGroups.reduce((a, g) => a + Math.max(g.pct, 4), 0) || 100;
    let sx = barX;
    model.topGroups.forEach((g, idx) => {
      const segW = Math.max(12, Math.round((barW - (model.topGroups.length - 1) * 4) * (Math.max(g.pct, 4) / totalPct)));
      ctx.fillStyle = POSTER_CATS[g.slot] ?? POSTER_CATS[0]!;
      drawRoundedRect(ctx, sx, barY, Math.min(segW, barX + barW - sx), 16, 8);
      ctx.fill();
      sx += segW + (idx < model.topGroups.length - 1 ? 4 : 0);
    });

    model.topGroups.forEach((g, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const lx = 74 + col * 340;
      const ly = row3Y + 76 + row * 30;
      ctx.fillStyle = POSTER_CATS[g.slot] ?? POSTER_CATS[0]!;
      ctx.beginPath();
      ctx.arc(lx + 6, ly - 6, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#E2E8F0';
      ctx.font = `400 20px ${SANS_FONT}`;
      ctx.fillText(`${clipText(g.name, 14)} ${g.pct}%`, lx + 20, ly);
    });
  }

  // Footer
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(48, footerLineY);
  ctx.lineTo(768, footerLineY);
  ctx.stroke();

  drawIdidLogoOnCanvas(ctx, 48, footerLineY + 18, 34, 'dark');
  ctx.fillStyle = '#F8FAFC';
  ctx.font = `600 24px ${SANS_FONT}`;
  ctx.fillText('idid', 92, footerLineY + 43);

  ctx.fillStyle = '#CBD5E1';
  ctx.font = `400 19px ${SANS_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.agents.map((a) => `${a.short} ${a.share}%`).join(' · '), 768, footerLineY + 43);

  return canvas;
}

function renderTerminalCanvas(model: ShareCardModel): HTMLCanvasElement | null {
  const bg = '#0B100E';
  const barBg = '#121A16';
  const border = '#1E2E26';
  const green = '#34D399';
  const brightGreen = '#6EE7B7';
  const text = '#ECFDF5';
  const muted = '#6B8F7E';
  const dim = '#233B30';

  const kvRows: { k: string; v: string }[] = [
    { k: 'focus', v: model.focusText },
    { k: 'ai_time', v: model.agentText },
    {
      k: 'sessions',
      v: model.activeDays !== null ? `${model.sessions} (${model.activeDays}d)` : `${model.sessions}`,
    },
  ];
  if (model.totalTokens > 0) kvRows.push({ k: 'tokens', v: model.tokensText });
  for (const h of model.highlights) {
    kvRows.push({ k: h.termKey, v: h.termKey === 'hosts' ? `${model.activeHosts}` : h.value });
  }

  const leftLineH = model.terminalRows.length > 9 ? 28 : 36;
  const leftBlockH = model.terminalRows.length * leftLineH;
  const rightBlockH = kvRows.length * 36;
  const neofetchH = Math.max(leftBlockH, rightBlockH);
  const neofetchY = 148;
  const hasGroups = model.topGroups.length > 0;
  const groupsLineY = neofetchY + neofetchH + 26;
  const footerLineY = hasGroups ? groupsLineY + 56 + model.topGroups.length * 36 + 20 : groupsLineY;
  const totalH = footerLineY + 68;

  const canvas = document.createElement('canvas');
  canvas.width = 816;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Background
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 816, totalH);

  // Title bar
  ctx.fillStyle = barBg;
  ctx.fillRect(0, 0, 816, 60);
  ctx.fillStyle = border;
  ctx.fillRect(0, 60, 816, 2);

  // Traffic lights
  const dots: [number, string][] = [
    [32, '#FF5F56'],
    [58, '#FFBD2E'],
    [84, '#27C93F'],
  ];
  for (const [cx, color] of dots) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(cx, 30, 8.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = muted;
  ctx.font = `400 20px ${MONO_FONT}`;
  ctx.textAlign = 'center';
  ctx.fillText(model.cliTitle, 408, 37);
  ctx.textAlign = 'left';

  // Command line
  ctx.font = `500 22px ${MONO_FONT}`;
  ctx.fillStyle = green;
  ctx.fillText('$', 34, 108);
  ctx.fillStyle = text;
  ctx.fillText(model.cliCommand.replace(/^\$\s*/, ''), 58, 108);
  ctx.fillStyle = muted;
  ctx.font = `400 18px ${MONO_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText(model.rightMeta, 782, 108);
  ctx.textAlign = 'left';

  // Left ASCII heatmap column
  const leftStartY = neofetchY + Math.round((neofetchH - leftBlockH) / 2) + 20;
  ctx.font = `500 20px ${MONO_FONT}`;
  model.terminalRows.forEach((row, idx) => {
    const ry = leftStartY + idx * leftLineH;
    const bar = asciiBar(row.ratio, 9);
    ctx.fillStyle = muted;
    ctx.fillText(`${row.label} `, 34, ry);
    const labelW = ctx.measureText(`${row.label} `).width;
    ctx.fillStyle = row.peak ? brightGreen : green;
    ctx.fillText(bar.filled, 34 + labelW, ry);
    const fillW = ctx.measureText(bar.filled).width;
    ctx.fillStyle = dim;
    ctx.fillText(bar.empty, 34 + labelW + fillW, ry);
  });

  // Right key-value column
  const rightStartY = neofetchY + Math.round((neofetchH - rightBlockH) / 2) + 22;
  const rx = 384;
  kvRows.forEach((kv, idx) => {
    const ky = rightStartY + idx * 36;
    ctx.font = `500 21px ${MONO_FONT}`;
    ctx.fillStyle = green;
    ctx.fillText(kv.k, rx, ky);
    ctx.font = `${idx < 2 ? 700 : 500} 21px ${MONO_FONT}`;
    ctx.fillStyle = text;
    ctx.fillText(clipText(kv.v, 18), rx + 130, ky);
  });

  // Optional # top_focus
  if (hasGroups) {
    ctx.fillStyle = border;
    ctx.fillRect(34, groupsLineY, 748, 2);
    ctx.fillStyle = muted;
    ctx.font = `400 20px ${MONO_FONT}`;
    ctx.fillText('# top_focus', 34, groupsLineY + 38);

    model.topGroups.forEach((g, idx) => {
      const gy = groupsLineY + 76 + idx * 36;
      const bar = asciiBar(g.pct / 100, 10);
      ctx.fillStyle = text;
      ctx.font = `400 21px ${MONO_FONT}`;
      ctx.fillText(clipText(g.name, 18), 34, gy);

      const pctStr = ` ${String(g.pct).padStart(2, ' ')}%`;
      ctx.textAlign = 'right';
      ctx.fillStyle = muted;
      ctx.fillText(pctStr, 782, gy);
      const pctW = ctx.measureText(pctStr).width;

      ctx.fillStyle = dim;
      ctx.fillText(bar.empty, 782 - pctW, gy);
      const emptyW = ctx.measureText(bar.empty).width;

      ctx.fillStyle = green;
      ctx.fillText(bar.filled, 782 - pctW - emptyW, gy);
      ctx.textAlign = 'left';
    });
  }

  // Footer
  ctx.fillStyle = border;
  ctx.fillRect(34, footerLineY, 748, 2);
  ctx.font = `400 20px ${MONO_FONT}`;
  ctx.fillStyle = muted;
  ctx.fillText('agents:', 34, footerLineY + 42);
  const agLabelW = ctx.measureText('agents: ').width;
  ctx.fillStyle = text;
  const agText = model.agents.length > 0 ? model.agents.map((a) => `${a.short} ${a.share}%`).join(' · ') : 'none';
  ctx.fillText(clipText(agText, 36), 34 + agLabelW, footerLineY + 42);

  ctx.fillStyle = brightGreen;
  ctx.font = `700 22px ${MONO_FONT}`;
  ctx.textAlign = 'right';
  ctx.fillText('idid_', 782, footerLineY + 42);

  return canvas;
}
