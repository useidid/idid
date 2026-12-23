import { useEffect, useMemo, useState } from 'react';
import { Check, ListChecks, X } from 'lucide-react';
import {
  api,
  colorSlot,
  formatLocalDate,
  formatLocalTime,
  startOfLocalDay,
  stripMarkdown,
} from '../api.ts';
import type { InsightItem, ScopeFilter, Topic } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { topicColorVar } from './AgentBadge.tsx';
import { MarkdownView } from './MarkdownView.tsx';

export interface DailyPlanStats {
  total: number;
  done: number;
}

const CHECKBOX_RE = /^(\s*-\s*)\[( |x|X)\](\s+)(.*)$/;

export function parseDailyPlanStats(markdown: string | null | undefined): DailyPlanStats {
  if (!markdown) return { total: 0, done: 0 };
  let total = 0;
  let done = 0;
  for (const line of markdown.split('\n')) {
    const m = CHECKBOX_RE.exec(line);
    if (!m) continue;
    total += 1;
    if (m[2]!.toLowerCase() === 'x') done += 1;
  }
  return { total, done };
}

export function findTodayDailyPlan(insights: InsightItem[], nowMs = Date.now()): InsightItem | null {
  const todayYmd = formatLocalDate(nowMs);
  for (const ins of insights) {
    if (ins.kind !== 'daily-plan') continue;
    if (formatLocalDate(ins.periodStart) === todayYmd) return ins;
    if (nowMs >= ins.periodStart && nowMs < ins.periodEnd) return ins;
  }
  return null;
}

function toggleCheckboxAtLine(markdown: string, lineIndex: number): string {
  const lines = markdown.split('\n');
  const line = lines[lineIndex];
  if (line === undefined) return markdown;
  const m = CHECKBOX_RE.exec(line);
  if (!m) return markdown;
  const nextMark = m[2]!.toLowerCase() === 'x' ? ' ' : 'x';
  lines[lineIndex] = `${m[1]}[${nextMark}]${m[3]}${m[4]}`;
  return lines.join('\n');
}

interface ParsedCheckItem {
  lineIndex: number;
  checkIdx: number;
  checked: boolean;
  title: string;
  why: string;
  rawBody: string;
}

type PlanBlock =
  | { type: 'checklist'; items: ParsedCheckItem[] }
  | { type: 'markdown'; text: string };

function parsePlanBlocks(markdown: string): { blocks: PlanBlock[]; checkCount: number } {
  const lines = markdown.split('\n');
  const blocks: PlanBlock[] = [];
  let curChecks: ParsedCheckItem[] = [];
  let curProse: string[] = [];
  let checkIdx = 0;

  const flushChecks = () => {
    if (curChecks.length > 0) {
      blocks.push({ type: 'checklist', items: curChecks });
      curChecks = [];
    }
  };
  const flushProse = () => {
    const joined = curProse.join('\n').trim();
    if (joined) blocks.push({ type: 'markdown', text: joined });
    curProse = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = CHECKBOX_RE.exec(line);
    if (m) {
      flushProse();
      const checked = m[2]!.toLowerCase() === 'x';
      const rawBody = m[4]!.trim();
      const parts = rawBody.split(/\s+(?:—|--)\s+/);
      const title = stripMarkdown(parts[0] ?? rawBody);
      const why = parts.length > 1 ? stripMarkdown(parts.slice(1).join(' — ')) : '';
      curChecks.push({ lineIndex: i, checkIdx, checked, title, why, rawBody });
      checkIdx += 1;
    } else {
      if (line.trim() === '' && curChecks.length > 0) {
        // Keep consecutive checkbox items grouped across a single blank line if next non-empty is also checkbox
        let nextNonEmpty = i + 1;
        while (nextNonEmpty < lines.length && lines[nextNonEmpty]!.trim() === '') nextNonEmpty += 1;
        if (nextNonEmpty < lines.length && CHECKBOX_RE.test(lines[nextNonEmpty]!)) {
          continue;
        }
      }
      flushChecks();
      curProse.push(line);
    }
  }
  flushChecks();
  flushProse();
  return { blocks, checkCount: checkIdx };
}

interface DailyPlanDrawerProps {
  open: boolean;
  plan: InsightItem | null;
  flatTopics: Topic[];
  workScope: ScopeFilter;
  demoMode?: boolean;
  onClose: () => void;
  onPlanUpdated: (next: InsightItem) => void;
  onRequestGenerate: () => void;
  onSelectTopic: (topicId: string) => void;
  onOpenSession: (sessionId: string, turnId?: string | null) => void;
  onToast: (msg: string) => void;
}

export function DailyPlanDrawer({
  open,
  plan,
  flatTopics,
  workScope,
  demoMode = false,
  onClose,
  onPlanUpdated,
  onRequestGenerate,
  onSelectTopic,
  onOpenSession,
  onToast,
}: DailyPlanDrawerProps) {
  const { isEn, bi, fmtMonthDay } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  // Reset edit mode whenever drawer closes or plan switches
  useEffect(() => {
    if (!open) setEditing(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (editing) {
          setEditing(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, editing, onClose]);

  const sortedTopicsForMatch = useMemo(
    () =>
      [...flatTopics]
        .filter((t) => t.name.trim().length >= 2)
        .sort((a, b) => b.name.length - a.name.length),
    [flatTopics],
  );

  const parsed = useMemo(() => (plan ? parsePlanBlocks(plan.body) : { blocks: [], checkCount: 0 }), [plan]);
  const stats = useMemo(() => parseDailyPlanStats(plan?.body), [plan?.body]);

  if (!open) return null;

  const nowMs = Date.now();
  const todayDateLabel = isEn
    ? fmtMonthDay(nowMs)
    : `${new Date(nowMs).getMonth() + 1} 月 ${new Date(nowMs).getDate()} 日`;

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

  const handleToggleItem = async (lineIndex: number) => {
    if (!plan || saving) return;
    if (guardDemoWrite()) return;
    const nextBody = toggleCheckboxAtLine(plan.body, lineIndex);
    if (nextBody === plan.body) return;
    const optimistic: InsightItem = { ...plan, body: nextBody };
    onPlanUpdated(optimistic);
    setSaving(true);
    try {
      const res = await api.saveInsightEdit(plan.id, nextBody);
      onPlanUpdated(res.insight);
    } catch (err) {
      onPlanUpdated(plan);
      onToast(bi(`保存失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`));
    } finally {
      setSaving(false);
    }
  };

  const startEdit = () => {
    if (guardDemoWrite()) return;
    setDraft(plan?.body ?? '');
    setEditing(true);
  };

  const handleSaveEdit = async () => {
    if (guardDemoWrite()) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      onToast(bi('计划内容不能为空', 'Plan body cannot be empty'));
      return;
    }
    setSaving(true);
    try {
      if (plan) {
        const res = await api.saveInsightEdit(plan.id, draft);
        onPlanUpdated(res.insight);
      } else {
        const todayStart = startOfLocalDay(Date.now());
        const res = await api.createInsight({
          kind: 'daily-plan',
          periodStart: todayStart,
          periodEnd: todayStart + 86_400_000,
          body: draft,
          scope: workScope,
        });
        onPlanUpdated(res.insight);
      }
      setEditing(false);
      onToast(bi('已保存今日计划', 'Daily plan saved'));
    } catch (err) {
      onToast(bi(`保存失败：${(err as Error).message}`, `Save failed: ${(err as Error).message}`));
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = () => {
    if (!plan) return;
    void navigator.clipboard
      .writeText(plan.body)
      .then(() => onToast(bi('已复制 Markdown', 'Markdown copied')))
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  const matchTopic = (text: string): Topic | null => {
    const lower = text.toLowerCase();
    for (const t of sortedTopicsForMatch) {
      if (lower.includes(t.name.toLowerCase())) return t;
    }
    return null;
  };

  const spans = plan?.basis?.spans ?? [];
  const alignSpansByIndex = spans.length > 0 && spans.length === parsed.checkCount;
  const usedSpanIndices = new Set<number>();

  const formatSpanShort = (sp: InsightItem['basis']['spans'][number]): string => {
    const raw = stripMarkdown(sp.sessionTitle ?? '');
    if (raw) return raw.length > 20 ? `${raw.slice(0, 20)}…` : raw;
    return sp.sessionId.split(':').slice(1).join(':').slice(0, 12) || sp.sessionId;
  };

  return (
    <div
      className="dp-backdrop"
      data-testid="daily-plan-drawer-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="dp-drawer"
        data-testid="daily-plan-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={bi('今日计划', 'Daily Plan')}
      >
        {/* Header */}
        <div className="dp-head">
          <div className="dp-head-l">
            <h3 className="dp-title">{bi('今日计划', 'Daily Plan')}</h3>
            <span className="dp-date">{todayDateLabel}</span>
            {plan && stats.total > 0 && (
              <span className="dp-pill num" data-testid="daily-plan-progress-pill">
                {stats.done}/{stats.total}
              </span>
            )}
          </div>
          <div className="dp-head-actions">
            {plan && !editing && (
              <>
                <button
                  type="button"
                  data-testid="daily-plan-edit-btn"
                  className="mac-btn-ghost"
                  style={{ height: 24, fontSize: 12, padding: '0 8px' }}
                  onClick={startEdit}
                >
                  {bi('编辑', 'Edit')}
                </button>
                <button
                  type="button"
                  data-testid="daily-plan-refresh-btn"
                  className="mac-btn-ghost"
                  style={{ height: 24, fontSize: 12, padding: '0 8px' }}
                  onClick={() => {
                    if (guardDemoWrite()) return;
                    onRequestGenerate();
                  }}
                >
                  {bi('刷新', 'Refresh')}
                </button>
              </>
            )}
            <button
              type="button"
              className="mac-icon-btn"
              title={bi('关闭 (Esc)', 'Close (Esc)')}
              aria-label={bi('关闭', 'Close')}
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {/* Body */}
        {!plan && !editing ? (
          <>
            <div className="dp-empty" data-testid="daily-plan-empty">
              <div className="dp-empty-icon">
                <ListChecks size={18} strokeWidth={1.7} />
              </div>
              <h4>{bi('还没有今日计划', 'No daily plan yet')}</h4>
              <p>
                {bi(
                  '结合昨日对话尾声与当前进行中、搁置的事情，用本机 CLI 整理 3–5 条今日优先项。',
                  'Combine yesterday’s closing turns with active and stalled topics into 3–5 concrete priorities using your local CLI.',
                )}
              </p>
              <button
                type="button"
                data-testid="daily-plan-generate-btn"
                className="mac-btn-primary"
                onClick={() => {
                  if (guardDemoWrite()) return;
                  onRequestGenerate();
                }}
              >
                {bi('生成今日计划', 'Generate Daily Plan')}
              </button>
            </div>
            <div className="dp-foot">
              <span>{bi('也可在「设置 → 定时」开启早上自动生成', 'Or turn on morning auto-generation in Settings → Schedule')}</span>
            </div>
          </>
        ) : editing ? (
          <div className="dp-body">
            <div className="dp-edit">
              <textarea
                className="dp-ta"
                data-testid="daily-plan-textarea"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={bi(
                  '- [ ] **今天要完成的事** — 一句话依据',
                  '- [ ] **Priority item** — one-line reason',
                )}
                autoFocus
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                  {bi('支持 Markdown，勾选框与 - [ ] 自动同步', 'Markdown supported — checkboxes sync with - [ ]')}
                </span>
                <div style={{ display: 'inline-flex', gap: 6 }}>
                  <button
                    type="button"
                    className="mac-btn"
                    disabled={saving}
                    onClick={() => setEditing(false)}
                  >
                    {bi('取消', 'Cancel')}
                  </button>
                  <button
                    type="button"
                    data-testid="daily-plan-save-btn"
                    className="mac-btn-primary"
                    disabled={saving}
                    onClick={() => void handleSaveEdit()}
                  >
                    {bi('保存', 'Save')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="dp-body thin-scroll" data-testid="daily-plan-content">
              {parsed.blocks.map((blk, bIdx) => {
                if (blk.type === 'markdown') {
                  return (
                    <div key={`md-${bIdx}`} className="dp-prose-block">
                      <MarkdownView text={blk.text} />
                    </div>
                  );
                }
                return (
                  <ul key={`chk-${bIdx}`} className="dp-list">
                    {blk.items.map((it) => {
                      const matchedTopic = matchTopic(it.rawBody);
                      let matchedSpan: InsightItem['basis']['spans'][number] | null = null;
                      if (alignSpansByIndex && spans[it.checkIdx]) {
                        matchedSpan = spans[it.checkIdx]!;
                        usedSpanIndices.add(it.checkIdx);
                      }
                      return (
                        <li
                          key={it.lineIndex}
                          data-testid={`daily-plan-item-${it.checkIdx}`}
                          className={`dp-item ${it.checked ? 'done' : ''}`}
                        >
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={it.checked}
                            data-testid={`daily-plan-chk-${it.checkIdx}`}
                            className={`dp-chk ${it.checked ? 'on' : ''}`}
                            disabled={saving}
                            onClick={() => void handleToggleItem(it.lineIndex)}
                          >
                            {it.checked && <Check size={11} strokeWidth={2.8} />}
                          </button>
                          <div className="dp-main">
                            <div className="dp-item-title">{it.title}</div>
                            {it.why && <div className="dp-item-why">{it.why}</div>}
                            {(matchedTopic || matchedSpan) && (
                              <div className="dp-links">
                                {matchedTopic && (
                                  <button
                                    type="button"
                                    className="dp-tag"
                                    onClick={() => {
                                      onClose();
                                      onSelectTopic(matchedTopic.id);
                                    }}
                                  >
                                    <span
                                      className="t-parent-dot"
                                      style={{ background: topicColorVar(colorSlot(matchedTopic.id)) }}
                                    />
                                    <span>{matchedTopic.name}</span>
                                  </button>
                                )}
                                {matchedSpan && (
                                  <button
                                    type="button"
                                    className="dp-src"
                                    title={matchedSpan.sessionTitle || matchedSpan.sessionId}
                                    onClick={() => onOpenSession(matchedSpan!.sessionId, matchedSpan!.startTurnId)}
                                  >
                                    {formatSpanShort(matchedSpan)} ›
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                );
              })}

              {/* Any remaining unaligned source session links */}
              {spans.some((_, idx) => !usedSpanIndices.has(idx)) && (
                <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
                  <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginBottom: 6 }}>
                    {bi('参考对话', 'Referenced Sessions')}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {spans.map((sp, idx) =>
                      usedSpanIndices.has(idx) ? null : (
                        <button
                          key={`${sp.sessionId}-${idx}`}
                          type="button"
                          className="dp-tag"
                          title={sp.sessionTitle || sp.sessionId}
                          onClick={() => onOpenSession(sp.sessionId, sp.startTurnId)}
                        >
                          <span>{formatSpanShort(sp)} ›</span>
                        </button>
                      ),
                    )}
                  </div>
                </div>
              )}
            </div>

            {plan && (
              <div className="dp-foot">
                <span>
                  {formatLocalTime(plan.createdAt)}
                  {plan.source === 'user'
                    ? bi(' 已保存更新', ' saved')
                    : bi(' 基于昨日对话与未完成事情生成', ' drafted from recent sessions & topics')}
                </span>
                <button
                  type="button"
                  className="mac-btn-ghost"
                  style={{ height: 22, fontSize: 11.5, padding: '0 7px' }}
                  onClick={handleCopy}
                >
                  {bi('复制', 'Copy')}
                </button>
              </div>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
