import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, Copy, Printer } from 'lucide-react';
import { api, formatLocalDate } from '../api.ts';
import type { InsightItem, ReportPeriodPreset, ScopeFilter } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { MarkdownView, markdownToPlainText } from './MarkdownView.tsx';
import { ReportVisualView } from './ReportVisualView.tsx';

type ReportViewMode = 'visual' | 'plain';
const REPORT_VIEW_MODE_KEY = 'idid_report_view_mode_v1';

function loadReportViewMode(): ReportViewMode {
  try {
    const saved = localStorage.getItem(REPORT_VIEW_MODE_KEY);
    if (saved === 'plain' || saved === 'visual') return saved;
  } catch {
    // ignore storage errors
  }
  return 'visual';
}

function saveReportViewMode(mode: ReportViewMode): void {
  try {
    localStorage.setItem(REPORT_VIEW_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

interface ReportsPageProps {
  refreshKey: number;
  gap?: number;
  workScope?: ScopeFilter;
  demoMode?: boolean;
  defaultPreset?: ReportPeriodPreset;
  onOpenSession: (sessionId: string, turnId?: string | null) => void;
  onRequestReport: (opts: { initialReportPreset?: ReportPeriodPreset }) => void;
  onToast: (msg: string) => void;
}

function isFullCalendarYearRange(report: InsightItem): number | null {
  const startYmd = formatLocalDate(report.periodStart);
  const endYmd = formatLocalDate(report.periodEnd);
  if (!startYmd.endsWith('-01-01') || !endYmd.endsWith('-01-01')) return null;
  const sy = Number(startYmd.slice(0, 4));
  const ey = Number(endYmd.slice(0, 4));
  return Number.isInteger(sy) && ey === sy + 1 ? sy : null;
}

function classifyReportDisplayKind(
  report: InsightItem,
  bi: (zh: string, en: string) => string,
): { short: string; full: string } {
  const days = Math.max(1, Math.round((report.periodEnd - report.periodStart) / 86_400_000));
  if (report.kind === 'yearly' || days > 180 || isFullCalendarYearRange(report) !== null) {
    return { short: bi('年报', 'Annual'), full: bi('年报', 'Annual Report') };
  }
  if (days <= 1) return { short: bi('日报', 'Daily'), full: bi('日报', 'Daily Report') };
  if (days === 7) return { short: bi('周报', 'Weekly'), full: bi('周报', 'Weekly Report') };
  const startDate = new Date(report.periodStart);
  const endExcl = new Date(report.periodEnd);
  const isFullCalendarMonth =
    days >= 28 &&
    days <= 31 &&
    startDate.getDate() === 1 &&
    endExcl.getDate() === 1;
  if (isFullCalendarMonth) return { short: bi('月报', 'Monthly'), full: bi('月报', 'Monthly Report') };
  if (report.kind === 'daily') return { short: bi('日报', 'Daily'), full: bi('日报', 'Daily Report') };
  if (report.kind === 'monthly' && days >= 28) return { short: bi('月报', 'Monthly'), full: bi('月报', 'Monthly Report') };
  return { short: bi('自定义', 'Custom'), full: bi('自定义报告', 'Custom Report') };
}

export function ReportsPage({
  refreshKey,
  gap = 10,
  workScope = 'all',
  demoMode = false,
  defaultPreset = 'this_week',
  onOpenSession,
  onRequestReport,
  onToast,
}: ReportsPageProps) {
  const { bi, fmtMonthDay } = useI18n();
  const [reports, setReports] = useState<InsightItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [viewMode, setViewMode] = useState<ReportViewMode>(() => loadReportViewMode());
  const reqSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    const ctrl = new AbortController();
    setLoading(true);
    api
      .insights(undefined, ctrl.signal, workScope)
      .then((res) => {
        if (seq !== reqSeqRef.current) return;
        const filtered = res.insights.filter(
          (i) => i.kind === 'daily' || i.kind === 'weekly' || i.kind === 'monthly' || i.kind === 'yearly',
        );
        setReports(filtered);
        setSelectedId((prev) =>
          prev && filtered.some((r) => r.id === prev) ? prev : (filtered[0]?.id ?? null),
        );
      })
      .catch((err: Error) => {
        if (err.name === 'AbortError' || seq !== reqSeqRef.current) return;
        onToast(bi(`加载报告失败：${err.message}`, `Failed to load reports: ${err.message}`));
      })
      .finally(() => {
        if (seq === reqSeqRef.current) setLoading(false);
      });
    return () => {
      ctrl.abort();
    };
  }, [refreshKey, workScope, onToast, bi]);

  const activeReport = reports.find((r) => r.id === selectedId) ?? reports[0] ?? null;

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

  const saveReport = async () => {
    if (guardDemoWrite()) return;
    if (!activeReport || !editDraft.trim()) return;
    setSaving(true);
    try {
      const res = await api.saveInsightEdit(activeReport.id, editDraft);
      setReports((prev) => [res.insight, ...prev.filter((x) => x.id !== activeReport.id)]);
      setSelectedId(res.insight.id);
      setEditing(false);
      onToast(bi('已保存报告修改', 'Report saved'));
    } catch (err) {
      onToast(bi(`保存失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`));
    } finally {
      setSaving(false);
    }
  };

  const formatRangeShort = (r: InsightItem): string => {
    const fullYear = isFullCalendarYearRange(r);
    if (fullYear !== null) return bi(`${fullYear} 年`, `${fullYear}`);
    const startYmd = formatLocalDate(r.periodStart);
    const endYmd = formatLocalDate(Math.max(r.periodStart, r.periodEnd - 1));
    if (startYmd === endYmd) return fmtMonthDay(r.periodStart);
    return `${fmtMonthDay(r.periodStart)} – ${fmtMonthDay(Math.max(r.periodStart, r.periodEnd - 1))}`;
  };

  const formatRangeFull = (r: InsightItem): string => {
    const startYmd = formatLocalDate(r.periodStart);
    const endYmd = formatLocalDate(Math.max(r.periodStart, r.periodEnd - 1));
    return startYmd === endYmd ? startYmd : `${startYmd} – ${endYmd}`;
  };

  const isVisualActive = Boolean(activeReport && !editing && viewMode === 'visual');

  const handleSetViewMode = (next: ReportViewMode) => {
    setViewMode(next);
    saveReportViewMode(next);
  };

  const renderEvidencePills = (report: InsightItem) => (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {report.basis.spans.map((sp, idx) => {
        const fullTitle = sp.sessionTitle?.trim() || '';
        const shortTitle = fullTitle
          ? fullTitle.length > 24
            ? `${fullTitle.slice(0, 24)}…`
            : fullTitle
          : sp.sessionId.split(':').slice(1).join(':').slice(0, 12) || sp.sessionId;
        return (
          <button
            key={`${sp.sessionId}-${sp.startTurnId ?? idx}`}
            type="button"
            className="evidence-pill"
            title={fullTitle ? `${fullTitle} (${sp.sessionId})` : sp.sessionId}
            onClick={() => onOpenSession(sp.sessionId, sp.startTurnId)}
          >
            <span className={fullTitle ? 'truncate' : 'truncate mono'}>{shortTitle}</span>
            <ArrowUpRight size={12} strokeWidth={1.6} />
          </button>
        );
      })}
    </div>
  );

  return (
    <div className={`page-reports ${isVisualActive ? 'is-visual' : ''}`}>
      <header
        className="no-print"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
          <h1
            style={{
              margin: 0,
              fontSize: 24,
              fontWeight: 600,
              letterSpacing: '-0.025em',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <span>{bi('报告', 'Reports')}</span>
            {loading && <span className="job-spinner" title={bi('正在加载…', 'Loading…')} />}
          </h1>
          {reports.length > 0 && (
            <span className="num" style={{ fontSize: 13, color: 'var(--ink-3)' }}>
              {bi(`共 ${reports.length} 份`, `${reports.length} ${reports.length === 1 ? 'report' : 'reports'}`)}
            </span>
          )}
        </div>

        <button
          type="button"
          data-testid="generate-report-btn"
          className="mac-btn-primary"
          onClick={() => onRequestReport({ initialReportPreset: defaultPreset })}
        >
          {bi('生成报告', 'Generate Report')}
        </button>
      </header>

      {/* Always-visible report switcher whenever >= 1 report exists */}
      {reports.length > 0 && (
        <div
          data-testid="reports-list"
          className="reports-switcher no-print"
          role="tablist"
          aria-label={bi('已生成报告列表', 'Saved reports')}
        >
          {reports.map((r) => {
            const active = activeReport?.id === r.id;
            const kind = classifyReportDisplayKind(r, bi);
            return (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-report-id={r.id}
                className={`report-tab-chip num ${active ? 'active' : ''}`}
                onClick={() => {
                  setSelectedId(r.id);
                  setEditing(false);
                }}
                title={`${kind.full} · ${formatRangeFull(r)}`}
              >
                <span className="report-kind-tag">{kind.short}</span>
                {workScope === 'all' && r.scope === 'work' && (
                  <span style={{ fontSize: 10.5, color: 'var(--accent)', fontWeight: 500 }}>
                    {bi('工作', 'Work')}
                  </span>
                )}
                {workScope === 'all' && r.scope === 'personal' && (
                  <span style={{ fontSize: 10.5, color: 'var(--c-purple, var(--ink-2))', fontWeight: 500 }}>
                    {bi('个人', 'Personal')}
                  </span>
                )}
                <span>{formatRangeShort(r)}</span>
                {r.source === 'user' && (
                  <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{bi('已改', 'Edited')}</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {loading && !activeReport ? (
        <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>{bi('正在加载报告…', 'Loading reports…')}</div>
      ) : !activeReport ? (
        <div
          className="hair-t"
          style={{ maxWidth: 640, padding: '24px 0', display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <div style={{ fontSize: 15, fontWeight: 500 }}>{bi('还没有生成报告', 'No reports yet')}</div>
          <div style={{ fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.65 }}>
            {bi(
              '支持日报、周报、月报、年报或任意自定义日期区间，基于真实统计与对话记录一键生成带原话出处的报告草稿，支持在线编辑与纯文本复制。',
              'Generate daily, weekly, monthly, annual, or custom-range reports grounded in your real session stats and quotes, with inline editing and plain-text copy.',
            )}
          </div>
          <div>
            <button
              type="button"
              className="mac-btn-primary"
              onClick={() => onRequestReport({ initialReportPreset: defaultPreset })}
            >
              {bi('生成报告', 'Generate Report')}
            </button>
          </div>
        </div>
      ) : (
        <article style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
          <div
            className="hair-b"
            style={{
              paddingBottom: 16,
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>
                  {classifyReportDisplayKind(activeReport, bi).full} · {formatRangeShort(activeReport)}
                </span>
                {workScope === 'all' && activeReport.scope === 'work' && (
                  <span className="insight-method-pill">{bi('仅工作', 'Work')}</span>
                )}
                {workScope === 'all' && activeReport.scope === 'personal' && (
                  <span className="insight-method-pill">{bi('仅个人', 'Personal')}</span>
                )}
              </h2>
              <div className="num" style={{ fontSize: 12, color: 'var(--ink-3)', marginTop: 3 }}>
                {formatRangeFull(activeReport)}
                {activeReport.source === 'user' ? bi(' · 已手动编辑', ' · Edited manually') : ''}
              </div>
            </div>

            <div className="report-actions no-print">
              {editing ? (
                <>
                  <button
                    type="button"
                    className="mac-btn"
                    onClick={() => setEditing(false)}
                    disabled={saving}
                  >
                    {bi('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    className="mac-btn-primary"
                    onClick={() => void saveReport()}
                    disabled={saving}
                  >
                    {saving ? bi('保存中…', 'Saving…') : bi('保存', 'Save')}
                  </button>
                </>
              ) : (
                <>
                  <div
                    className="mac-seg"
                    role="tablist"
                    data-testid="report-view-toggle"
                    aria-label={bi('视图切换', 'Report view mode')}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'visual'}
                      data-view-mode="visual"
                      className={`mac-seg-btn ${viewMode === 'visual' ? 'on' : ''}`}
                      onClick={() => handleSetViewMode('visual')}
                    >
                      {bi('可视化', 'Visual')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={viewMode === 'plain'}
                      data-view-mode="plain"
                      className={`mac-seg-btn ${viewMode === 'plain' ? 'on' : ''}`}
                      onClick={() => handleSetViewMode('plain')}
                    >
                      {bi('纯文本', 'Plain')}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="mac-btn"
                    data-testid="report-export-pdf"
                    onClick={() => window.print()}
                  >
                    <Printer size={13} strokeWidth={1.6} />
                    <span>{bi('导出 PDF', 'Export PDF')}</span>
                  </button>
                  <button
                    type="button"
                    className="mac-btn"
                    onClick={() => {
                      const plain = markdownToPlainText(activeReport.body);
                      void navigator.clipboard
                        .writeText(plain)
                        .then(() => onToast(bi('已复制纯文本', 'Plain text copied')))
                        .catch(() => onToast(bi('复制失败', 'Copy failed')));
                    }}
                  >
                    <Copy size={13} strokeWidth={1.6} />
                    <span>{bi('复制纯文本', 'Copy Plain Text')}</span>
                  </button>
                  <button
                    type="button"
                    className="mac-btn"
                    onClick={() => {
                      if (guardDemoWrite()) return;
                      setEditDraft(activeReport.body);
                      setEditing(true);
                    }}
                  >
                    {bi('编辑', 'Edit')}
                  </button>
                </>
              )}
            </div>
          </div>

          {editing ? (
            <textarea
              className="mac-textarea mono"
              rows={16}
              style={{ background: 'var(--subtle)', padding: 14, fontSize: 13 }}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
            />
          ) : viewMode === 'visual' ? (
            <ReportVisualView
              report={activeReport}
              gap={gap}
              refreshKey={refreshKey}
              fullCalendarYear={isFullCalendarYearRange(activeReport)}
              evidenceCount={activeReport.basis.spans.length}
              evidenceSlot={activeReport.basis.spans.length > 0 ? renderEvidencePills(activeReport) : undefined}
            />
          ) : (
            <MarkdownView text={activeReport.body} />
          )}

          {(editing || viewMode === 'plain') && activeReport.basis.spans.length > 0 && (
            <div className="hair-t" style={{ paddingTop: 14 }}>
              {renderEvidencePills(activeReport)}
            </div>
          )}
        </article>
      )}
    </div>
  );
}
