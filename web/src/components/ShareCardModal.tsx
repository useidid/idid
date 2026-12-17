import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Copy, Download, X } from 'lucide-react';
import {
  api,
  formatLocalDate,
  startOfLocalDay,
  startOfLocalMonth,
  startOfLocalWeekMonday,
} from '../api.ts';
import type { AnnualSummaryResponse, OverviewResponse, ScopeFilter } from '../api.ts';
import { useI18n } from '../i18n.ts';
import {
  SHARE_CARD_STYLES,
  ShareCardPreview,
  buildShareCardModel,
  renderShareCardCanvas,
} from './share-card-templates.tsx';
import type { ShareCardPeriod, ShareCardStyle } from './share-card-templates.tsx';

export type { ShareCardPeriod, ShareCardStyle } from './share-card-templates.tsx';

const STYLE_STORAGE_KEY = 'idid_share_card_style_v1';
const VALID_STYLES = new Set<string>(SHARE_CARD_STYLES.map((s) => s.id));

function loadSavedCardStyle(): ShareCardStyle {
  try {
    const saved = localStorage.getItem(STYLE_STORAGE_KEY);
    if (saved && VALID_STYLES.has(saved)) return saved as ShareCardStyle;
  } catch {
    // ignore storage errors
  }
  return 'classic-light';
}

function saveCardStyle(style: ShareCardStyle): void {
  try {
    localStorage.setItem(STYLE_STORAGE_KEY, style);
  } catch {
    // ignore storage errors
  }
}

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
  const i18n = useI18n();
  const { bi } = i18n;
  const [cardStyle, setCardStyle] = useState<ShareCardStyle>(loadSavedCardStyle);
  const [period, setPeriod] = useState<ShareCardPeriod>(initialPeriod);
  const [cardScope, setCardScope] = useState<ScopeFilter>(workScope);
  const [activeAnchorMs, setActiveAnchorMs] = useState<number>(initialAnchorMs);
  const [selectedYear, setSelectedYear] = useState<number>(() => new Date(initialAnchorMs).getFullYear());
  const [hideProjectNames, setHideProjectNames] = useState(false);
  const [data, setData] = useState<OverviewResponse | null>(initialOverview);
  const [annualData, setAnnualData] = useState<AnnualSummaryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [copying, setCopying] = useState(false);

  const loadAnnualSummary = useCallback(
    async (year: number, nextScope: ScopeFilter, groupBy: 'topic' | 'repo') => {
      setLoading(true);
      try {
        const res = await api.annualSummary({
          year,
          gap,
          groupBy,
          scope: nextScope,
        });
        setAnnualData(res);
      } catch (err) {
        onToast(
          bi(
            `加载年度画像失败：${(err as Error).message}`,
            `Failed to load annual summary: ${(err as Error).message}`,
          ),
        );
      } finally {
        setLoading(false);
      }
    },
    [gap, bi, onToast],
  );

  useEffect(() => {
    if (!open) return;
    const initYear = new Date(initialAnchorMs).getFullYear();
    setPeriod(initialPeriod);
    setCardScope(workScope);
    setActiveAnchorMs(initialAnchorMs);
    setSelectedYear(initYear);
    setData(initialOverview);
    setAnnualData(null);
    if (initialPeriod === 'year') {
      void loadAnnualSummary(initYear, workScope, initialOverview?.groupBy ?? 'topic');
    }
  }, [open, initialPeriod, workScope, initialAnchorMs, initialOverview, loadAnnualSummary]);

  const fetchCardOverview = async (
    nextPeriod: Exclude<ShareCardPeriod, 'year'>,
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

  const handleSelectStyle = (next: ShareCardStyle) => {
    setCardStyle(next);
    saveCardStyle(next);
  };

  const handleSelectPeriod = async (next: 'day' | 'week' | 'month' | 'year') => {
    const nowAnchor = Date.now();
    setPeriod(next);
    setActiveAnchorMs(nowAnchor);
    if (next === 'year') {
      const curYear = new Date(nowAnchor).getFullYear();
      setSelectedYear(curYear);
      await loadAnnualSummary(curYear, cardScope, data?.groupBy ?? initialOverview?.groupBy ?? 'topic');
      return;
    }
    await fetchCardOverview(next, cardScope, nowAnchor);
  };

  const handleSelectYear = async (nextYear: number) => {
    if (nextYear === selectedYear && annualData?.year === nextYear) return;
    setSelectedYear(nextYear);
    await loadAnnualSummary(nextYear, cardScope, data?.groupBy ?? initialOverview?.groupBy ?? 'topic');
  };

  const handleSelectScope = async (nextScope: ScopeFilter) => {
    if (nextScope === cardScope) return;
    setCardScope(nextScope);
    if (period === 'year') {
      await loadAnnualSummary(selectedYear, nextScope, data?.groupBy ?? initialOverview?.groupBy ?? 'topic');
      return;
    }
    await fetchCardOverview(period, nextScope, activeAnchorMs);
  };

  const model = useMemo(
    () =>
      buildShareCardModel({
        period,
        anchorMs: activeAnchorMs,
        customLabel,
        hideProjectNames,
        overview: data,
        annual: annualData,
        fmt: i18n,
      }),
    [period, activeAnchorMs, customLabel, hideProjectNames, data, annualData, i18n],
  );

  const showScopeToggle = hasScopeConfig || workScope !== 'all';
  const isAnnual = period === 'year';

  if (!open) return null;
  if (!isAnnual && !data) return null;

  const availableYears = annualData?.availableYears ?? [];
  const yearIdx = availableYears.indexOf(selectedYear);
  const olderYear: number | null =
    yearIdx >= 0 && yearIdx < availableYears.length - 1 ? (availableYears[yearIdx + 1] ?? null) : null;
  const newerYear: number | null = yearIdx > 0 ? (availableYears[yearIdx - 1] ?? null) : null;

  const copyImage = async () => {
    if (!model) return;
    const canvas = renderShareCardCanvas(model, cardStyle);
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
    if (!model) return;
    const canvas = renderShareCardCanvas(model, cardStyle);
    if (!canvas) return;
    const a = document.createElement('a');
    a.download = isAnnual
      ? `idid-${annualData?.year ?? selectedYear}-${cardStyle}.png`
      : `idid-${period}-${formatLocalDate(activeAnchorMs)}-${cardStyle}.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
    const styleMeta = SHARE_CARD_STYLES.find((s) => s.id === cardStyle);
    const label = styleMeta ? bi(styleMeta.zhLabel, styleMeta.enLabel) : cardStyle;
    onToast(bi(`已保存「${label}」画像卡 PNG`, `Saved ${label} card PNG`));
  };

  const canExport = Boolean(model) && !loading;

  return (
    <div className="overlay-mask" onClick={onClose}>
      <div
        className="share-split-sheet"
        data-testid="share-card-modal"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Left Stage: Pure floating card preview */}
        <div className="share-split-stage thin-scroll">
          {model ? (
            <ShareCardPreview model={model} style={cardStyle} loading={loading} />
          ) : (
            <div style={{ padding: '48px 0', textAlign: 'center', fontSize: 13, color: 'var(--ink-3)' }}>
              {bi('正在汇总画像数据…', 'Loading share card…')}
            </div>
          )}
        </div>

        {/* Right Control Panel */}
        <aside className="share-split-panel thin-scroll">
          {/* Header */}
          <div
            className="hair-b"
            style={{
              padding: '13px 16px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 600 }}>{bi('画像卡', 'Share Card')}</h3>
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

          {/* Controls Stack */}
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 16, flex: 1 }}>
            {/* 1. Time Period */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-3)' }}>
                {bi('时间周期', 'Period')}
              </span>
              <div
                className="mac-seg"
                role="tablist"
                aria-label={bi('切换画像卡周期', 'Card period')}
                style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}
              >
                {(
                  [
                    ['day', bi('今日', 'Day')],
                    ['week', bi('本周', 'Week')],
                    ['month', bi('本月', 'Month')],
                    ['year', bi('今年', 'Year')],
                  ] as const
                ).map(([p, label]) => (
                  <button
                    key={p}
                    type="button"
                    role="tab"
                    data-share-period={p}
                    aria-selected={period === p}
                    className={`mac-seg-btn ${period === p ? 'on' : ''}`}
                    style={{ padding: '0 4px', fontSize: 12 }}
                    disabled={loading}
                    onClick={() => void handleSelectPeriod(p)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Compact Year Stepper when multiple years exist */}
              {isAnnual && availableYears.length > 1 && (
                <div
                  data-testid="share-card-year-picker"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                    padding: '3px 6px',
                    borderRadius: 7,
                    background: 'var(--subtle)',
                    border: '1px solid var(--line)',
                  }}
                >
                  <button
                    type="button"
                    className="mac-icon-btn"
                    style={{ width: 24, height: 24 }}
                    disabled={loading || olderYear === null}
                    title={bi('上一年', 'Previous year')}
                    onClick={() => {
                      if (olderYear !== null) void handleSelectYear(olderYear);
                    }}
                  >
                    <ChevronLeft size={14} strokeWidth={1.7} />
                  </button>
                  <span className="num" style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--ink)' }}>
                    {bi(`${selectedYear} 年`, `${selectedYear}`)}
                  </span>
                  <button
                    type="button"
                    className="mac-icon-btn"
                    style={{ width: 24, height: 24 }}
                    disabled={loading || newerYear === null}
                    title={bi('下一年', 'Next year')}
                    onClick={() => {
                      if (newerYear !== null) void handleSelectYear(newerYear);
                    }}
                  >
                    <ChevronRight size={14} strokeWidth={1.7} />
                  </button>
                </div>
              )}
            </div>

            {/* 2. Style Templates (5 choices with color swatch preview) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-3)' }}>
                {bi('风格模板', 'Style')}
              </span>
              <div className="share-style-grid" role="radiogroup" aria-label={bi('选择画像卡风格', 'Card style')}>
                {SHARE_CARD_STYLES.map((opt) => {
                  const active = cardStyle === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-share-style={opt.id}
                      className={`share-style-btn ${active ? 'on' : ''}`}
                      onClick={() => handleSelectStyle(opt.id)}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          width: 14,
                          height: 14,
                          borderRadius: 999,
                          background: opt.swatchBg,
                          border: `1.5px solid ${opt.swatchBorder}`,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <span
                          style={{
                            width: 5,
                            height: 5,
                            borderRadius: 999,
                            background: opt.swatchAccent,
                          }}
                        />
                      </span>
                      <span className="truncate">{bi(opt.zhLabel, opt.enLabel)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3. Optional Scope Filter */}
            {showScopeToggle && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-3)' }}>
                  {bi('统计范围', 'Scope')}
                </span>
                <div
                  className="mac-seg"
                  data-testid="share-card-scope-seg"
                  role="tablist"
                  aria-label={bi('筛选画像卡范围', 'Card scope')}
                  style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}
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
                      style={{ padding: '0 4px', fontSize: 12 }}
                      disabled={loading}
                      onClick={() => void handleSelectScope(s)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 4. Privacy Toggle */}
            <label
              data-testid="share-hide-projects-toggle"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 10px',
                borderRadius: 8,
                background: 'var(--subtle)',
                border: '1px solid var(--line)',
                fontSize: 12.5,
                color: 'var(--ink-2)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input
                type="checkbox"
                checked={hideProjectNames}
                onChange={(e) => setHideProjectNames(e.target.checked)}
                style={{ accentColor: 'var(--accent)', width: 14, height: 14, margin: 0, cursor: 'pointer' }}
              />
              <span>{bi('隐藏项目名', 'Hide project names')}</span>
            </label>
          </div>

          {/* 5. Footer Primary Actions */}
          <div
            className="hair-t"
            style={{
              padding: '12px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <button
              type="button"
              className="mac-btn-primary"
              data-testid="share-save-png-btn"
              style={{ width: '100%', height: 34 }}
              onClick={exportPng}
              disabled={!canExport}
            >
              <Download size={14} strokeWidth={1.7} />
              <span>{bi('保存 PNG', 'Save PNG')}</span>
            </button>
            <button
              type="button"
              className="mac-btn"
              data-testid="share-copy-image-btn"
              style={{ width: '100%', height: 32 }}
              onClick={() => void copyImage()}
              disabled={!canExport || copying}
            >
              <Copy size={13.5} strokeWidth={1.6} />
              <span>{copying ? bi('复制中…', 'Copying…') : bi('复制图片', 'Copy Image')}</span>
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}
