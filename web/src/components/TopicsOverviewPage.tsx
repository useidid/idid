import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, MessageSquare, Plus, Search } from 'lucide-react';
import {
  api,
  assignDistinctSlots,
  colorSlot,
  formatLocalDate,
  startOfLocalDay,
  startOfLocalWeekMonday,
  stripMarkdown,
} from '../api.ts';
import type { ScopeFilter, StalledTopicItem, Topic, TopicStatus, TopicTreeNode } from '../api.ts';
import { buildTopicHandoff } from '../handoff.ts';
import { useI18n } from '../i18n.ts';
import { TopicGlyph, topicColorVar } from './AgentBadge.tsx';

type FilterTab = 'all' | 'active' | 'stalled' | 'planned' | 'done';
type StatusBucket = 'active' | 'stalled' | 'planned' | 'done' | 'archived';

interface TopicsOverviewPageProps {
  topics: TopicTreeNode[];
  flatTopics: Topic[];
  gap: number;
  workScope: ScopeFilter;
  refreshKey: number;
  demoMode?: boolean;
  onSelectTopic: (topicId: string) => void;
  onTopicChanged: () => void;
  onToast: (msg: string) => void;
}

interface RowTopic {
  topic: Topic;
  parent: Topic | null;
  autoStalled: StalledTopicItem | null;
  manualStalled: StalledTopicItem | null;
  bucket: StatusBucket;
  sessions: number;
  lastActiveAt: number | null;
  subtitle: string;
}

const STATUS_OPTIONS: readonly TopicStatus[] = ['planned', 'active', 'stalled', 'done', 'archived'];

function formatRelativeDay(
  ms: number | null | undefined,
  nowMs: number,
  isEn: boolean,
): { text: string; isToday: boolean } {
  if (!ms || ms <= 0) return { text: '—', isToday: false };
  const todayStart = startOfLocalDay(nowMs);
  const targetStart = startOfLocalDay(ms);
  const diffDays = Math.round((todayStart - targetStart) / 86_400_000);
  if (diffDays <= 0) return { text: isEn ? 'Today' : '今天', isToday: true };
  if (diffDays === 1) return { text: isEn ? 'Yesterday' : '昨天', isToday: false };
  if (diffDays < 30) return { text: isEn ? `${diffDays}d ago` : `${diffDays} 天前`, isToday: false };
  const ymd = formatLocalDate(ms);
  const [, mStr] = ymd.split('-');
  const m = Number(mStr) || 1;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return { text: isEn ? (MONTHS[m - 1] ?? `${m}m`) : `${m} 月`, isToday: false };
}

export function TopicsOverviewPage({
  topics,
  flatTopics,
  gap,
  workScope,
  refreshKey,
  demoMode = false,
  onSelectTopic,
  onTopicChanged,
  onToast,
}: TopicsOverviewPageProps) {
  const { isEn, bi, stalledReasonLabel } = useI18n();
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ done: true, archived: true });
  const [openStatusId, setOpenStatusId] = useState<string | null>(null);
  const [quickAdding, setQuickAdding] = useState(false);
  const [quickAddValue, setQuickAddValue] = useState('');
  const [savingQuickAdd, setSavingQuickAdd] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [stalledList, setStalledList] = useState<StalledTopicItem[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const quickInputRef = useRef<HTMLInputElement | null>(null);

  const shortStatusLabel = (s: TopicStatus): string => {
    switch (s) {
      case 'planned':
        return bi('待开始', 'Planned');
      case 'active':
        return bi('进行中', 'Active');
      case 'stalled':
        return bi('搁置', 'Stalled');
      case 'done':
        return bi('已完成', 'Done');
      case 'archived':
        return bi('已归档', 'Archived');
    }
  };

  // Reuse cached weekly overview for auto-detected stalled markers & handoff copy
  useEffect(() => {
    let alive = true;
    const now = Date.now();
    const weekStart = startOfLocalWeekMonday(now);
    const weekEnd = weekStart + 7 * 86_400_000;
    api
      .overview({ from: weekStart, to: weekEnd, gap, groupBy: 'topic', scope: workScope })
      .then((ov) => {
        if (!alive) return;
        setStalledList(ov.stalledTopics ?? []);
        setDismissedIds(new Set());
      })
      .catch(() => {
        if (alive) setStalledList([]);
      });
    return () => {
      alive = false;
    };
  }, [gap, workScope, refreshKey]);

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

  const handleChangeStatus = async (topic: Topic, nextStatus: TopicStatus) => {
    setOpenStatusId(null);
    if (guardDemoWrite()) return;
    if (topic.status === nextStatus) return;
    setBusyId(topic.id);
    try {
      await api.updateTopic(topic.id, { status: nextStatus });
      if (nextStatus !== 'stalled') {
        setDismissedIds((prev) => new Set(prev).add(topic.id));
      }
      onTopicChanged();
      onToast(bi(`「${topic.name}」已改为${shortStatusLabel(nextStatus)}`, `"${topic.name}" marked ${shortStatusLabel(nextStatus)}`));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissAutoStalled = async (topic: Topic) => {
    setOpenStatusId(null);
    if (guardDemoWrite()) return;
    setBusyId(topic.id);
    try {
      await api.dismissStalledTopic(topic.id);
      setDismissedIds((prev) => new Set(prev).add(topic.id));
      onTopicChanged();
      onToast(bi(`已暂不提醒「${topic.name}」搁置`, `Dismissed stalled reminder for "${topic.name}"`));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyHandoff = async (row: RowTopic) => {
    const existing = row.autoStalled?.handoffText ?? row.manualStalled?.handoffText;
    if (existing) {
      void navigator.clipboard
        .writeText(existing)
        .then(() => onToast(bi('已复制交接上下文', 'Handoff copied')))
        .catch(() => onToast(bi('复制失败', 'Copy failed')));
      return;
    }
    setBusyId(row.topic.id);
    try {
      const detail = await api.topicDetail(row.topic.id, workScope);
      const text = buildTopicHandoff(detail, {
        lang: isEn ? 'en' : 'zh',
        statusText: shortStatusLabel(detail.topic.status),
      });
      await navigator.clipboard.writeText(text);
      onToast(bi('已复制交接上下文', 'Handoff copied'));
    } catch (err) {
      onToast(bi(`复制失败：${(err as Error).message}`, `Copy failed: ${(err as Error).message}`));
    } finally {
      setBusyId(null);
    }
  };

  const startQuickAdd = () => {
    if (guardDemoWrite()) return;
    setOpenStatusId(null);
    if (filterTab !== 'all' && filterTab !== 'planned') {
      setFilterTab('all');
    }
    setCollapsed((prev) => ({ ...prev, planned: false }));
    setQuickAdding(true);
    setQuickAddValue('');
    requestAnimationFrame(() => {
      quickInputRef.current?.focus();
    });
  };

  const cancelQuickAdd = () => {
    setQuickAdding(false);
    setQuickAddValue('');
  };

  const commitQuickAdd = async () => {
    const name = quickAddValue.trim();
    if (!name) {
      cancelQuickAdd();
      return;
    }
    if (guardDemoWrite()) return;
    setSavingQuickAdd(true);
    try {
      await api.createTopic({
        name,
        parentId: null,
        status: 'planned',
        ...(workScope !== 'all' ? { scope: workScope } : {}),
      });
      setQuickAdding(false);
      setQuickAddValue('');
      onTopicChanged();
      onToast(bi(`已添加到待开始：${name}`, `Added to Planned: ${name}`));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSavingQuickAdd(false);
    }
  };

  // Click outside & keyboard shortcuts (1-5, Esc) for open status popover
  useEffect(() => {
    if (!openStatusId) return;
    const close = () => setOpenStatusId(null);
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenStatusId(null);
        return;
      }
      if (['1', '2', '3', '4', '5'].includes(e.key)) {
        const target = flatTopics.find((t) => t.id === openStatusId);
        const nextStatus = STATUS_OPTIONS[Number(e.key) - 1];
        if (target && nextStatus) {
          e.preventDefault();
          void handleChangeStatus(target, nextStatus);
        }
      }
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  });

  const parentSlotById = useMemo(() => {
    const slots = assignDistinctSlots(topics, (n) => n.id);
    return new Map(topics.map((n, idx) => [n.id, slots[idx]!]));
  }, [topics]);

  // Build rows: exclude pure L1 domain containers (top-level active topics that have children and 0 direct sessions)
  const rows = useMemo<RowTopic[]>(() => {
    const byId = new Map<string, Topic>();
    for (const t of flatTopics) byId.set(t.id, t);

    const hasChildrenIds = new Set<string>();
    const walk = (nodes: TopicTreeNode[]) => {
      for (const n of nodes) {
        if (n.children.length > 0) hasChildrenIds.add(n.id);
        walk(n.children);
      }
    };
    walk(topics);

    const stalledMap = new Map<string, StalledTopicItem>();
    for (const s of stalledList) {
      if (!dismissedIds.has(s.id)) stalledMap.set(s.id, s);
    }

    const out: RowTopic[] = [];
    for (const t of flatTopics) {
      const isPureContainer =
        t.parentId === null &&
        hasChildrenIds.has(t.id) &&
        (t.directSessions ?? 0) === 0 &&
        t.status === 'active';
      if (isPureContainer) continue;

      const parent = t.parentId ? (byId.get(t.parentId) ?? null) : null;
      const stItem = stalledMap.get(t.id) ?? null;
      const autoStalled = t.status === 'active' && stItem ? stItem : null;
      const manualStalled = t.status === 'stalled' && stItem ? stItem : null;

      let bucket: StatusBucket;
      if (t.status === 'archived' || t.status === 'done' || t.status === 'planned') {
        bucket = t.status;
      } else if (t.status === 'stalled' || autoStalled) {
        bucket = 'stalled';
      } else {
        bucket = 'active';
      }

      const rawSubtitle = t.nextStep?.trim() || t.progressSummary?.trim() || stItem?.nextStep?.trim() || '';
      const subtitle = stripMarkdown(rawSubtitle);

      out.push({
        topic: t,
        parent,
        autoStalled,
        manualStalled,
        bucket,
        sessions: t.totalSessions ?? 0,
        lastActiveAt: t.lastActiveAt ?? null,
        subtitle,
      });
    }

    out.sort(
      (a, b) =>
        (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) ||
        b.sessions - a.sessions ||
        b.topic.createdAt - a.topic.createdAt,
    );
    return out;
  }, [topics, flatTopics, stalledList, dismissedIds]);

  const counts = useMemo(() => {
    const c = { all: 0, active: 0, stalled: 0, planned: 0, done: 0, archived: 0 };
    for (const r of rows) {
      c[r.bucket] += 1;
      if (r.bucket !== 'archived') c.all += 1;
    }
    return c;
  }, [rows]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (r.bucket === 'archived' && !showArchived) return false;
      if (filterTab !== 'all' && r.bucket !== filterTab) return false;
      if (q) {
        const hay = `${r.topic.name} ${r.subtitle} ${r.parent?.name ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, query, showArchived, filterTab]);

  const sections: { key: StatusBucket; label: string; dim?: boolean }[] = [
    { key: 'active', label: bi('进行中', 'Active') },
    { key: 'stalled', label: bi('搁置', 'Stalled') },
    { key: 'planned', label: bi('待开始', 'Planned') },
    { key: 'done', label: bi('已完成', 'Done'), dim: true },
    ...(showArchived ? [{ key: 'archived' as const, label: bi('已归档', 'Archived'), dim: true }] : []),
  ];

  const tabs: readonly [FilterTab, string, number][] = [
    ['all', bi('全部', 'All'), counts.all],
    ['active', bi('进行中', 'Active'), counts.active],
    ['stalled', bi('搁置', 'Stalled'), counts.stalled],
    ['planned', bi('待开始', 'Planned'), counts.planned],
    ['done', bi('已完成', 'Done'), counts.done],
  ];

  const nowMs = Date.now();

  return (
    <div className="page-topics" data-testid="topics-overview-page">
      {/* Header */}
      <header className="topics-ov-head">
        <div style={{ display: 'inline-flex', alignItems: 'baseline', gap: 10 }}>
          <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600, letterSpacing: '-0.025em' }}>
            {bi('事情', 'Topics')}
          </h1>
          <span className="num" style={{ fontSize: 13, color: 'var(--ink-3)' }}>
            {counts.all}
          </span>
        </div>
        <button
          type="button"
          data-testid="topics-new-btn"
          className="mac-btn-primary"
          onClick={startQuickAdd}
        >
          <Plus size={13.5} strokeWidth={2} />
          <span>{bi('新建', 'New')}</span>
        </button>
      </header>

      {/* Toolbar */}
      <div className="topics-ov-bar">
        <div className="mac-seg" role="tablist" aria-label={bi('按状态筛选事情', 'Filter topics by status')}>
          {tabs.map(([key, label, cnt]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filterTab === key}
              data-testid={`topics-tab-${key}`}
              className={`mac-seg-btn ${filterTab === key ? 'on' : ''}`}
              onClick={() => setFilterTab(key)}
            >
              <span>{label}</span>
              <span className="topics-seg-cnt num">{cnt}</span>
            </button>
          ))}
        </div>

        <div className="topics-bar-right">
          <div className="topics-search-box">
            <Search size={13} strokeWidth={1.8} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
            <input
              type="text"
              data-testid="topics-filter-input"
              placeholder={bi('筛选…', 'Filter…')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {(counts.archived > 0 || showArchived) && (
            <button
              type="button"
              data-testid="topics-archive-toggle"
              className="mac-btn-ghost"
              style={{ height: 28, fontSize: 12.5, padding: '0 9px' }}
              onClick={() => setShowArchived((v) => !v)}
            >
              {showArchived
                ? bi('隐藏归档', 'Hide archived')
                : bi(`归档 (${counts.archived})`, `Archived (${counts.archived})`)}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Status Groups */}
      <div className="topics-ov-groups">
        {sections.map((sec) => {
          if (filterTab !== 'all' && filterTab !== sec.key) return null;
          const groupRows = filtered.filter((r) => r.bucket === sec.key);
          const showQuickAddHere = sec.key === 'planned' && quickAdding;
          const showEmptyPlannedTrigger =
            sec.key === 'planned' && !quickAdding && (filterTab === 'planned' || (filterTab === 'all' && !query.trim()));
          if (groupRows.length === 0 && !showQuickAddHere && !showEmptyPlannedTrigger) return null;

          const isCollapsed = filterTab === 'all' && Boolean(collapsed[sec.key]) && !showQuickAddHere && !query.trim();

          return (
            <section key={sec.key} className="t-sec" data-testid={`topics-sec-${sec.key}`}>
              <div className="t-sec-head">
                <button
                  type="button"
                  className="t-sec-btn"
                  onClick={() => setCollapsed((prev) => ({ ...prev, [sec.key]: !prev[sec.key] }))}
                >
                  {isCollapsed ? (
                    <ChevronRight size={12.5} strokeWidth={2} />
                  ) : (
                    <ChevronDown size={12.5} strokeWidth={2} />
                  )}
                  <span>{sec.label}</span>
                  <span className="t-sec-cnt num">{groupRows.length}</span>
                </button>
              </div>

              {!isCollapsed && (
                <div className="t-rows">
                  {groupRows.map((row) => {
                    const t = row.topic;
                    const slot = colorSlot(t.id);
                    const isOpen = openStatusId === t.id;
                    const isBusy = busyId === t.id;
                    const rel =
                      row.sessions > 0
                        ? formatRelativeDay(row.lastActiveAt, nowMs, isEn)
                        : { text: '—', isToday: false };
                    const idleBadge = row.autoStalled
                      ? row.autoStalled.idleDays > 0
                        ? bi(`闲置 ${row.autoStalled.idleDays} 天`, `Idle ${row.autoStalled.idleDays}d`)
                        : stalledReasonLabel(row.autoStalled.reason, 0)
                      : null;

                    return (
                      <div
                        key={t.id}
                        data-testid={`topic-row-${t.id}`}
                        className={`t-row ${sec.dim ? 'dim' : ''} ${isOpen ? 'menu-open' : ''}`}
                      >
                        {/* Left: interactive status glyph + title + single-line excerpt */}
                        <div className="t-l">
                          <div className="st-wrap">
                            <button
                              type="button"
                              data-testid={`topic-status-btn-${t.id}`}
                              className={`st-btn ${isOpen ? 'open' : ''}`}
                              disabled={isBusy}
                              title={bi('点击切换状态', 'Change status')}
                              aria-label={bi(`切换「${t.name}」状态`, `Change status for ${t.name}`)}
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpenStatusId((cur) => (cur === t.id ? null : t.id));
                              }}
                            >
                              <TopicGlyph
                                status={t.status}
                                colorIdx={slot}
                                autoIdle={Boolean(row.autoStalled)}
                                size={14}
                                ringActive
                              />
                            </button>

                            {isOpen && (
                              <div
                                className="st-menu"
                                data-testid={`topic-status-menu-${t.id}`}
                                onClick={(e) => e.stopPropagation()}
                              >
                                {STATUS_OPTIONS.map((opt, idx) => (
                                  <button
                                    key={opt}
                                    type="button"
                                    className="st-item"
                                    onClick={() => void handleChangeStatus(t, opt)}
                                  >
                                    <span className="st-item-l">
                                      <TopicGlyph status={opt} colorIdx={slot} size={13.5} ringActive />
                                      <span>{shortStatusLabel(opt)}</span>
                                    </span>
                                    <span className="st-item-r">
                                      {t.status === opt ? (
                                        <Check size={12.5} strokeWidth={2.4} style={{ color: 'var(--accent)' }} />
                                      ) : (
                                        <span className="st-kbd num">{idx + 1}</span>
                                      )}
                                    </span>
                                  </button>
                                ))}

                                {row.autoStalled && (
                                  <>
                                    <div className="st-sep" />
                                    <button
                                      type="button"
                                      className="st-item"
                                      style={{ color: 'var(--ink-2)' }}
                                      onClick={() => void handleDismissAutoStalled(t)}
                                    >
                                      <span>{bi('暂不提醒搁置', 'Dismiss stalled reminder')}</span>
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            className="t-name"
                            onClick={() => onSelectTopic(t.id)}
                          >
                            {t.name}
                          </button>
                          {row.subtitle && (
                            <>
                              <span className="t-sep-dot" aria-hidden="true">
                                ·
                              </span>
                              <span className="t-next" onClick={() => onSelectTopic(t.id)}>
                                {row.subtitle}
                              </span>
                            </>
                          )}
                        </div>

                        {/* Right (Option A): idle pill (auto-stalled only) + fixed-width parent pill + session count + relative time; swapped cleanly on hover */}
                        <div className="t-r">
                          <div className="t-meta-cols">
                            {idleBadge && <span className="t-idle">{idleBadge}</span>}

                            <span className="t-parent-col">
                              {row.parent ? (
                                <span className="t-parent-pill" title={row.parent.name}>
                                  <span
                                    className="t-parent-dot"
                                    style={{
                                      background: topicColorVar(
                                        parentSlotById.get(row.parent.id) ?? colorSlot(row.parent.id),
                                      ),
                                    }}
                                  />
                                  <span className="truncate">{row.parent.name}</span>
                                </span>
                              ) : null}
                            </span>

                            <span className={`t-sess-col num ${row.sessions === 0 ? 'empty' : ''}`}>
                              {row.sessions > 0 ? (
                                <>
                                  <MessageSquare size={11} strokeWidth={1.7} style={{ opacity: 0.65, flexShrink: 0 }} />
                                  <span>{row.sessions}</span>
                                </>
                              ) : (
                                <span>—</span>
                              )}
                            </span>

                            <span className={`t-time-col num ${rel.isToday ? 'today' : ''}`}>{rel.text}</span>
                          </div>

                          <div className="t-hover-actions">
                            {row.bucket === 'stalled' && (
                              <button
                                type="button"
                                className="mac-btn t-act-btn"
                                disabled={isBusy}
                                onClick={() => void handleCopyHandoff(row)}
                              >
                                {bi('复制交接', 'Copy Handoff')}
                              </button>
                            )}
                            {row.bucket === 'planned' && (
                              <button
                                type="button"
                                className="mac-btn t-act-btn"
                                disabled={isBusy}
                                onClick={() => void handleChangeStatus(t, 'active')}
                              >
                                {bi('开始', 'Start')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="mac-btn-ghost t-act-btn"
                              onClick={() => onSelectTopic(t.id)}
                            >
                              {bi('详情 ›', 'Open ›')}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {/* Things 3 inline single-line quick-add inside Planned section */}
                  {showQuickAddHere ? (
                    <div className="quick-add-row" data-testid="topics-quick-add-row">
                      <TopicGlyph status="planned" colorIdx={0} size={14} ringActive />
                      <input
                        ref={quickInputRef}
                        type="text"
                        data-testid="topics-quick-add-input"
                        disabled={savingQuickAdd}
                        placeholder={bi('输入事情名称，回车直接加入「待开始」…', 'Topic name, press Enter to add to Planned…')}
                        value={quickAddValue}
                        onChange={(e) => setQuickAddValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void commitQuickAdd();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelQuickAdd();
                          }
                        }}
                      />
                      <span className="quick-add-hint">
                        {bi('Enter 创建 · Esc 取消', 'Enter to add · Esc to cancel')}
                      </span>
                    </div>
                  ) : sec.key === 'planned' ? (
                    <button
                      type="button"
                      data-testid="topics-quick-add-trigger"
                      className="quick-add-trigger"
                      onClick={startQuickAdd}
                    >
                      <Plus size={13} strokeWidth={1.9} />
                      <span>{bi('记一件待开始的事…', 'Add a planned topic…')}</span>
                    </button>
                  ) : null}
                </div>
              )}
            </section>
          );
        })}

        {filtered.length === 0 && !quickAdding && (
          <div
            style={{
              padding: '44px 16px',
              textAlign: 'center',
              fontSize: 13,
              color: 'var(--ink-3)',
            }}
          >
            {query.trim()
              ? bi('没有匹配的事情', 'No matching topics')
              : bi('当前筛选下暂无事情', 'No topics in this view')}
          </div>
        )}
      </div>
    </div>
  );
}
