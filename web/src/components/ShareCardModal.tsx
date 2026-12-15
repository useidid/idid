import { useEffect, useState } from 'react';
import { Copy, Download, X } from 'lucide-react';
import {
  ADHOC_GROUP_ID,
  api,
  assignDistinctSlots,
  formatLocalDate,
  isUnknownRepo,
  shortProject,
  startOfLocalDay,
  startOfLocalMonth,
  startOfLocalWeekMonday,
} from '../api.ts';
import type { OverviewResponse, ScopeFilter } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, getAgentMeta } from './AgentBadge.tsx';
import { IdidLogo, drawIdidLogoOnCanvas } from './IdidLogo.tsx';

export type ShareCardPeriod = 'day' | 'week' | 'month' | 'custom';

interface ShareCardModalProps {
  open: boolean;
  overview: OverviewResponse | null;
  initialPeriod: ShareCardPeriod;
  anchorMs: number;
  customLabel?: string;
  gap: number;
  workScope?: ScopeFilter;
  hasScopeConfig?: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
}

const LIGHT_PAL = {
  bg: '#FFFFFF',
  ink: '#18181B',
  ink2: '#63636A',
  ink3: '#9A9AA3',
  track: '#EFEFF3',
  line: '#EFEFF3',
  bar: '#2563EB',
  night: '#D97706',
  zero: '#E6E6EB',
  cats: ['#9A9AA3', '#2563EB', '#169A64', '#D97706', '#7C3AED', '#DC4C64', '#0D9488'],
  shadow: '0 16px 40px -12px rgba(0,0,0,0.14), 0 0 0 1px rgba(0,0,0,0.06)',
};

const DARK_PAL = {
  bg: '#111113',
  ink: '#F4F4F6',
  ink2: '#9898A2',
  ink3: '#63636D',
  track: '#222227',
  line: '#222228',
  bar: '#6096F0',
  night: '#F59E0B',
  zero: '#25252B',
  cats: ['#63636D', '#6096F0', '#34C38F', '#F59E0B', '#A78BFA', '#F4728A', '#2DD4BF'],
  shadow: '0 22px 54px -14px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.09)',
};

function periodBounds(period: 'day' | 'week' | 'month', anchorMs: number): { from: number; to: number } {
  if (period === 'day') {
    const from = startOfLocalDay(anchorMs);
    return { from, to: from + 86_400_000 };
  }
  if (period === 'month') {
    const from = startOfLocalMonth(anchorMs);
    const d = new Date(from);
    const to = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    return { from, to };
  }
  const from = startOfLocalWeekMonday(anchorMs);
  return { from, to: from + 7 * 86_400_000 };
}

export function ShareCardModal({
  open,
  overview: initialOverview,
  initialPeriod,
  anchorMs: initialAnchorMs,
  customLabel,
  gap,
  workScope = 'all',
  hasScopeConfig = false,
  onClose,
  onToast,
}: ShareCardModalProps) {
  const { isEn, bi, fmtDurationLong, fmtFullDate, fmtWeekPeriod, fmtMonthPeriod, fmtPeakHours } = useI18n();
  const [cardTheme, setCardTheme] = useState<'light' | 'dark'>('light');
  const [period, setPeriod] = useState<ShareCardPeriod>(initialPeriod);
  const [cardScope, setCardScope] = useState<ScopeFilter>(workScope);
  const [activeAnchorMs, setActiveAnchorMs] = useState<number>(initialAnchorMs);
  const [data, setData] = useState<OverviewResponse | null>(initialOverview);
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPeriod(initialPeriod);
    setCardScope(workScope);
    setActiveAnchorMs(initialAnchorMs);
    setData(initialOverview);
  }, [open, initialPeriod, workScope, initialAnchorMs, initialOverview]);

  const fetchCardOverview = async (
    nextPeriod: ShareCardPeriod,
    nextScope: ScopeFilter,
    nextAnchorMs: number,
  ) => {
    setLoading(true);
    try {
      const bounds =
        nextPeriod === 'custom' && initialOverview
          ? {
              from: initialOverview.stats.from,
              to: initialOverview.stats.to,
            }
          : periodBounds(nextPeriod === 'custom' ? 'week' : nextPeriod, nextAnchorMs);
      const ov = await api.overview({
        from: bounds.from,
        to: bounds.to,
        gap,
        groupBy: data?.groupBy ?? initialOverview?.groupBy ?? 'topic',
        scope: nextScope,
        compact: true,
      });
      setData(ov);
    } catch (err) {
      onToast(bi(`加载周期数据失败：${(err as Error).message}`, `Failed to load period: ${(err as Error).message}`));
    } finally {
      setLoading(false);
    }
  };

  const handleSelectPeriod = async (next: 'day' | 'week' | 'month') => {
    const nowAnchor = Date.now();
    setPeriod(next);
    setActiveAnchorMs(nowAnchor);
    await fetchCardOverview(next, cardScope, nowAnchor);
  };

  const handleSelectScope = async (nextScope: ScopeFilter) => {
    if (nextScope === cardScope) return;
    setCardScope(nextScope);
    await fetchCardOverview(period, nextScope, activeAnchorMs);
  };

  const showScopeToggle = hasScopeConfig || workScope !== 'all';

  if (!open || !data) return null;

  const dark = cardTheme === 'dark';
  const pal = dark ? DARK_PAL : LIGHT_PAL;

  const focusHeadline =
    period === 'day'
      ? bi('今日专注', "Today's Focus")
      : period === 'week'
        ? bi('本周专注', 'This Week')
        : period === 'month'
          ? bi('本月专注', 'This Month')
          : bi('周期专注', 'Focus Period');

  const periodSubtitle = (() => {
    if (period === 'day') return fmtFullDate(activeAnchorMs);
    if (period === 'week') {
      const ws = startOfLocalWeekMonday(activeAnchorMs);
      return fmtWeekPeriod(ws, ws + 6 * 86_400_000);
    }
    if (period === 'month') return fmtMonthPeriod(activeAnchorMs);
    return customLabel || fmtFullDate(activeAnchorMs);
  })();

  const rankedGroups = [...data.groups]
    .filter((g) => g.focusShare > 0 || g.sessions > 0)
    .sort((a, b) => b.focusShare - a.focusShare || b.sessions - a.sessions);
  const top3Raw = rankedGroups.slice(0, 3);
  const isNeutralGroup = (g: { id: string | null; name: string }) =>
    isUnknownRepo(g.name) || g.id === null || g.id === ADHOC_GROUP_ID;
  const top3Slots = assignDistinctSlots(top3Raw, (g) => (isNeutralGroup(g) ? null : (g.id ?? g.name)));
  const top3 = top3Raw.map((g, i) => ({
    name:
      isUnknownRepo(g.name)
        ? bi('未识别仓库', 'No repo')
        : g.id === ADHOC_GROUP_ID
          ? bi('临时对话', 'Ad-hoc')
          : g.id === null && (g.name === '未归类' || g.name === '待归类' || !g.name)
            ? bi('待归类', 'Unclassified')
            : data.groupBy === 'repo'
              ? shortProject(g.name)
              : g.name,
    pct: Math.round(g.focusShare),
    color: pal.cats[isNeutralGroup(g) ? 0 : top3Slots[i] || (i % 6) + 1]!,
  }));
  const top3PctSum = top3.reduce((acc, g) => acc + g.pct, 0);
  const otherGroupsCount = Math.max(0, rankedGroups.length - top3.length);
  const otherPct = otherGroupsCount > 0 ? Math.max(0, 100 - top3PctSum) : 0;
  const shareRows =
    otherPct > 0
      ? [...top3, { name: bi('其他', 'Other'), pct: otherPct, color: pal.cats[0]! }]
      : top3;

  const hourly = data.stats.byHour;
  const maxH = Math.max(...hourly.map((h) => h.humanInputs), 1);
  const peakText = fmtPeakHours(hourly);
  const focusLong = fmtDurationLong(data.stats.focus.timeMs);
  const purePct = Math.round(data.pureThinking.ratio);
  const subMetricLine = isEn
    ? `${data.validSessions} ${data.validSessions === 1 ? 'session' : 'sessions'} · ${data.activeHosts} ${data.activeHosts === 1 ? 'machine' : 'machines'} · ${purePct}% Q&A & planning`
    : `${data.validSessions} 场对话 · 跨 ${data.activeHosts} 台机器 · ${purePct}% 问答与讨论`;

  const renderCardCanvas = (): HTMLCanvasElement | null => {
    const canvas = document.createElement('canvas');
    canvas.width = 816;
    canvas.height = 940;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const fontStack = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", sans-serif';

    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, 816, 940);

    // Top Row: Dynamic Focus Headline (left) + Period Subtitle (right)
    ctx.fillStyle = pal.ink2;
    ctx.font = `500 22px ${fontStack}`;
    ctx.textAlign = 'left';
    ctx.fillText(focusHeadline, 64, 88);

    ctx.fillStyle = pal.ink3;
    ctx.font = `400 20px ${fontStack}`;
    ctx.textAlign = 'right';
    ctx.fillText(periodSubtitle, 752, 88);
    ctx.textAlign = 'left';

    // Hero Figure + Sub-metrics
    ctx.fillStyle = pal.ink;
    ctx.font = `600 68px ${fontStack}`;
    ctx.fillText(focusLong, 64, 178);

    ctx.fillStyle = pal.ink2;
    ctx.font = `400 21px ${fontStack}`;
    ctx.fillText(subMetricLine, 64, 226);

    // Top Focus Bars (Top-3 + Other remainder if present)
    const barStep = shareRows.length > 3 ? 66 : 84;
    shareRows.forEach((g, i) => {
      const y = 308 + i * barStep;
      ctx.fillStyle = pal.ink;
      ctx.font = `500 22px ${fontStack}`;
      const label = g.name.length > 24 ? `${g.name.slice(0, 24)}…` : g.name;
      ctx.fillText(label, 64, y);

      ctx.fillStyle = pal.ink2;
      ctx.textAlign = 'right';
      ctx.font = `500 21px ${fontStack}`;
      ctx.fillText(`${g.pct}%`, 752, y);
      ctx.textAlign = 'left';

      ctx.fillStyle = pal.track;
      ctx.fillRect(64, y + 14, 688, 10);
      ctx.fillStyle = g.color;
      ctx.fillRect(64, y + 14, Math.max(8, Math.round((688 * g.pct) / 100)), 10);
    });

    // 24h Rhythm (Late night: 00:00–05:00 local time)
    ctx.fillStyle = pal.ink3;
    ctx.font = `400 20px ${fontStack}`;
    ctx.fillText(bi('全天活跃时段', 'Active Hours'), 64, 628);
    ctx.textAlign = 'right';
    ctx.fillText(peakText, 752, 628);
    ctx.textAlign = 'left';

    hourly.forEach((h) => {
      const v = h.humanInputs;
      const bh = v > 0 ? Math.max(12, Math.round((v / maxH) * 124)) : 8;
      const night = h.hour >= 0 && h.hour < 5;
      ctx.fillStyle = v > 0 ? (night ? pal.night : pal.bar) : pal.zero;
      ctx.fillRect(64 + h.hour * 28.8, 792 - bh, 17, bh);
    });

    // Minimalist Footer: Dual-layer vector mark + "idid" on left, active agents on right
    ctx.strokeStyle = pal.line;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(64, 846);
    ctx.lineTo(752, 846);
    ctx.stroke();

    drawIdidLogoOnCanvas(ctx, 64, 868, 34, cardTheme);

    ctx.fillStyle = pal.ink;
    ctx.font = `600 24px ${fontStack}`;
    ctx.textAlign = 'left';
    ctx.fillText('idid', 108, 893);

    ctx.fillStyle = pal.ink2;
    ctx.font = `400 19px ${fontStack}`;
    ctx.textAlign = 'right';
    const agentLine = data.agentBreakdown.map((a) => getAgentMeta(a.agent).short).join(' · ');
    ctx.fillText(agentLine, 752, 893);

    return canvas;
  };

  const copyImage = async () => {
    const canvas = renderCardCanvas();
    if (!canvas) return;
    if (
      typeof navigator === 'undefined' ||
      !navigator.clipboard?.write ||
      typeof ClipboardItem === 'undefined'
    ) {
      onToast(
        bi(
          '当前浏览器不支持直接复制图片，请点击「保存 PNG」',
          'Image copy is not supported in this browser — use Save PNG',
        ),
      );
      return;
    }
    setCopying(true);
    try {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('canvas toBlob returned null');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      onToast(bi('已复制图片，可直接粘贴', 'Image copied — ready to paste'));
    } catch {
      onToast(
        bi(
          '复制图片失败，请点击「保存 PNG」下载',
          'Failed to copy image — use Save PNG instead',
        ),
      );
    } finally {
      setCopying(false);
    }
  };

  const exportPng = () => {
    const canvas = renderCardCanvas();
    if (!canvas) return;
    const a = document.createElement('a');
    a.download = `idid-${period}-${formatLocalDate(activeAnchorMs)}-${cardTheme}.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
    onToast(
      dark
        ? bi('已保存深色画像卡 PNG', 'Saved dark card PNG')
        : bi('已保存浅色画像卡 PNG', 'Saved light card PNG'),
    );
  };

  return (
    <div className="overlay-mask" onClick={onClose}>
      <div className="modal-sheet" style={{ maxWidth: showScopeToggle ? 590 : 530 }} onClick={(e) => e.stopPropagation()}>
        <div
          className="hair-b"
          style={{
            padding: '13px 20px',
            display: 'flex',
            flexWrap: 'nowrap',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: 1 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{bi('画像卡', 'Share Card')}</h3>
            <div className="mac-seg" role="tablist" aria-label={bi('切换画像卡周期', 'Card period')}>
              {(
                [
                  ['day', bi('今日', 'Today')],
                  ['week', bi('本周', 'Week')],
                  ['month', bi('本月', 'Month')],
                ] as const
              ).map(([p, label]) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  aria-selected={period === p}
                  className={`mac-seg-btn ${period === p ? 'on' : ''}`}
                  disabled={loading}
                  onClick={() => void handleSelectPeriod(p)}
                >
                  {label}
                </button>
              ))}
            </div>
            {showScopeToggle && (
              <div
                className="mac-seg"
                data-testid="share-card-scope-seg"
                role="tablist"
                aria-label={bi('筛选画像卡范围', 'Card scope')}
              >
                {(
                  [
                    ['all', bi('全部', 'All')],
                    ['work', bi('工作', 'Work')],
                    ['personal', bi('个人', 'Personal')],
                  ] as const
                ).map(([s, label]) => (
                  <button
                    key={s}
                    type="button"
                    role="tab"
                    aria-selected={cardScope === s}
                    className={`mac-seg-btn ${cardScope === s ? 'on' : ''}`}
                    disabled={loading}
                    onClick={() => void handleSelectScope(s)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <div className="mac-seg">
              <button
                type="button"
                className={`mac-seg-btn ${!dark ? 'on' : ''}`}
                onClick={() => setCardTheme('light')}
              >
                {bi('浅色', 'Light')}
              </button>
              <button
                type="button"
                className={`mac-seg-btn ${dark ? 'on' : ''}`}
                onClick={() => setCardTheme('dark')}
              >
                {bi('深色', 'Dark')}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="mac-icon-btn"
            style={{ flexShrink: 0 }}
            onClick={onClose}
            title={bi('关闭', 'Close')}
          >
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        <div
          className="thin-scroll modal-scroll-body"
          style={{
            padding: 24,
            background: 'var(--subtle)',
            gap: 18,
          }}
        >
          {/* Collectible Postcard Preview */}
          <div
            className="share-card-preview"
            style={{
              maxWidth: 408,
              width: '100%',
              margin: '0 auto',
              borderRadius: 12,
              padding: 28,
              background: pal.bg,
              color: pal.ink,
              boxShadow: pal.shadow,
              display: 'flex',
              flexDirection: 'column',
              gap: 22,
              opacity: loading ? 0.65 : 1,
              transition: 'background 150ms ease, color 150ms ease, opacity 120ms ease',
            }}
          >
            {/* Dynamic Top Bar: Focus Label + Period */}
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
              <span style={{ fontSize: 12.5, fontWeight: 500, color: pal.ink2 }}>{focusHeadline}</span>
              <span className="num" style={{ fontSize: 11.5, color: pal.ink3 }}>
                {periodSubtitle}
              </span>
            </div>

            {/* Hero Figure & Sub-Metrics */}
            <div style={{ marginTop: -8 }}>
              <div
                className="num"
                style={{ fontSize: 36, fontWeight: 600, letterSpacing: '-0.03em', lineHeight: 1.12 }}
              >
                {focusLong}
              </div>
              <div className="num" style={{ fontSize: 12, color: pal.ink2, marginTop: 6 }}>
                {subMetricLine}
              </div>
            </div>

            {shareRows.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {shareRows.map((g, i) => (
                  <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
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
                          background: g.color,
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: pal.ink3 }}>
                <span>{bi('全天活跃时段', 'Active Hours')}</span>
                <span className="num">{peakText}</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 44 }}>
                {hourly.map((h) => {
                  const v = h.humanInputs;
                  const pct = v > 0 ? Math.max(16, Math.round((v / maxH) * 100)) : 7;
                  const night = h.hour >= 0 && h.hour < 5;
                  return (
                    <div
                      key={h.hour}
                      style={{
                        flex: 1,
                        borderRadius: 2,
                        height: `${pct}%`,
                        background: v > 0 ? (night ? pal.night : pal.bar) : pal.zero,
                        opacity: v > 0 ? 0.88 : 0.8,
                      }}
                    />
                  );
                })}
              </div>
            </div>

            {/* Minimalist Footer: Dual-layer vector mark + "idid" on left, active agents on right */}
            <div
              className="share-card-footer"
              style={{
                paddingTop: 14,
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
                <IdidLogo size={18} theme={cardTheme} />
                <span>idid</span>
              </span>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  justifyContent: 'flex-end',
                }}
              >
                {data.agentBreakdown.map((a) => (
                  <span
                    key={a.agent}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: pal.ink2 }}
                  >
                    <AgentMark agent={a.agent} size={10} tinted={false} />
                    <span>{getAgentMeta(a.agent).short}</span>
                  </span>
                ))}
              </span>
            </div>
          </div>

          {/* Actions */}
          <div
            style={{
              maxWidth: 408,
              width: '100%',
              margin: '0 auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              className="mac-btn"
              data-testid="share-copy-image-btn"
              onClick={() => void copyImage()}
              disabled={loading || copying}
            >
              <Copy size={13.5} strokeWidth={1.6} />
              <span>{copying ? bi('复制中…', 'Copying…') : bi('复制图片', 'Copy Image')}</span>
            </button>
            <button type="button" className="mac-btn-primary" onClick={exportPng} disabled={loading}>
              <Download size={13.5} strokeWidth={1.6} />
              <span>{bi('保存 PNG', 'Save PNG')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
