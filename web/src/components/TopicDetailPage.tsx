import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock,
  Copy,
  FolderTree,
  GitMerge,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import {
  api,
  colorSlot,
  formatLocalTime,
  isUnknownRepo,
  sessionDisplayTitle,
  shortProject,
  stripMarkdown,
} from '../api.ts';
import type { ScopeFilter, Topic, TopicDetailResponse, TopicStatus, WorkScope } from '../api.ts';
import { buildTopicHandoff } from '../handoff.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, TopicGlyph, getAgentMeta } from './AgentBadge.tsx';
import { MacSelect } from './MacSelect.tsx';

interface TopicDetailPageProps {
  topicId: string;
  workScope?: ScopeFilter;
  refreshKey: number;
  allTopics: Topic[];
  demoMode?: boolean;
  onSelectTopic: (topicId: string) => void;
  onOpenSession: (sessionId: string, turnId?: string | null) => void;
  onRequestProgress: (opts: { topicId: string; topicName: string; hasManualProgress?: boolean }) => void;
  onAssignTopic: (sessionId: string, topicId: string | null) => Promise<void>;
  onMergedTopic: (targetTopicId: string) => void;
  onDeletedTopic: (fallbackParentId: string | null) => void;
  onTopicChanged: () => void;
  onToast: (msg: string) => void;
}

function subtreeInfo(allTopics: Topic[], rootId: string): { descendants: Set<string>; height: number } {
  const kids = new Map<string, string[]>();
  for (const t of allTopics) {
    if (!t.parentId) continue;
    const arr = kids.get(t.parentId) ?? [];
    arr.push(t.id);
    kids.set(t.parentId, arr);
  }
  const descendants = new Set<string>([rootId]);
  const walk = (id: string): number => {
    let best = 1;
    for (const cid of kids.get(id) ?? []) {
      if (descendants.has(cid)) continue;
      descendants.add(cid);
      best = Math.max(best, 1 + walk(cid));
    }
    return best;
  };
  return { descendants, height: walk(rootId) };
}

function depthOf(allTopics: Topic[], id: string): number {
  const byId = new Map(allTopics.map((t) => [t.id, t]));
  let d = 1;
  let cur = byId.get(id);
  const seen = new Set<string>([id]);
  while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    cur = byId.get(cur.parentId)!;
    d += 1;
  }
  return d;
}

const SESSIONS_PAGE_SIZE = 50;
const MAX_TOPIC_DETAIL_CACHE = 20;
const topicDetailCache = new Map<string, TopicDetailResponse>();

function readCachedTopicDetail(key: string): TopicDetailResponse | undefined {
  const hit = topicDetailCache.get(key);
  if (!hit) return undefined;
  topicDetailCache.delete(key);
  topicDetailCache.set(key, hit);
  return hit;
}

function writeCachedTopicDetail(key: string, value: TopicDetailResponse): void {
  topicDetailCache.delete(key);
  topicDetailCache.set(key, value);
  if (topicDetailCache.size > MAX_TOPIC_DETAIL_CACHE) {
    const oldest = topicDetailCache.keys().next().value;
    if (oldest !== undefined) topicDetailCache.delete(oldest);
  }
}

export function TopicDetailPage({
  topicId,
  workScope = 'all',
  refreshKey,
  allTopics,
  demoMode = false,
  onSelectTopic,
  onOpenSession,
  onRequestProgress,
  onAssignTopic,
  onMergedTopic,
  onDeletedTopic,
  onTopicChanged,
  onToast,
}: TopicDetailPageProps) {
  const { lang, bi, statusLabel, manualBadge, fmtDuration, fmtMonthDay } = useI18n();
  const currentKey = `${topicId}|${workScope}|${refreshKey}|${lang}`;
  const sessionScopeKey = `${topicId}|${workScope}`;
  const [detailState, setDetailState] = useState<{ key: string; data: TopicDetailResponse | null }>(() => {
    const hit = topicDetailCache.get(currentKey) ?? null;
    return { key: hit ? currentKey : '', data: hit };
  });
  const [failedState, setFailedState] = useState<{ key: string; notFound: boolean } | null>(null);
  const [visibleState, setVisibleState] = useState<{ scopeKey: string; count: number }>({
    scopeKey: sessionScopeKey,
    count: SESSIONS_PAGE_SIZE,
  });
  const [renaming, setRenaming] = useState(false);
  const [renameVal, setRenameVal] = useState(() => topicDetailCache.get(currentKey)?.topic.name ?? '');
  const [addingChild, setAddingChild] = useState(false);
  const [childName, setChildName] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'none' | 'reparent' | 'merge' | 'delete'>('none');
  const [selectedParentId, setSelectedParentId] = useState<string>('');
  const [selectedMergeId, setSelectedMergeId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [editingProgress, setEditingProgress] = useState(false);
  const [draftSummary, setDraftSummary] = useState('');
  const [draftNextStep, setDraftNextStep] = useState('');
  const [expandFiles, setExpandFiles] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const detail = detailState.key === currentKey ? detailState.data : (topicDetailCache.get(currentKey) ?? null);
  const visibleCount = visibleState.scopeKey === sessionScopeKey ? visibleState.count : SESSIONS_PAGE_SIZE;

  useEffect(() => {
    let alive = true;
    setRenaming(false);
    setAddingChild(false);
    setEditingProgress(false);
    setExpandFiles(false);
    setModalMode('none');
    setFailedState((prev) => (prev?.key === currentKey ? null : prev));

    const cached = readCachedTopicDetail(currentKey);
    if (cached) {
      setDetailState((prev) => (prev.key === currentKey && prev.data === cached ? prev : { key: currentKey, data: cached }));
      setRenameVal(cached.topic.name);
      return () => {
        alive = false;
      };
    }

    api
      .topicDetail(topicId, workScope)
      .then((res) => {
        writeCachedTopicDetail(currentKey, res);
        if (!alive) return;
        setDetailState({ key: currentKey, data: res });
        setRenameVal(res.topic.name);
      })
      .catch((err: Error) => {
        if (!alive) return;
        const isNotFound = /not found/i.test(err.message);
        setFailedState({ key: currentKey, notFound: isNotFound });
        if (!isNotFound) {
          onToast(bi(`加载事情详情失败：${err.message}`, `Failed to load topic: ${err.message}`));
        }
      });
    return () => {
      alive = false;
    };
  }, [currentKey, topicId, workScope, onToast, bi]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  const byId = useMemo(() => new Map(allTopics.map((t) => [t.id, t])), [allTopics]);
  const fullLabel = (t: Topic): string => {
    const names: string[] = [t.name];
    let cur = t;
    const seen = new Set<string>([t.id]);
    while (cur.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
      seen.add(cur.parentId);
      cur = byId.get(cur.parentId)!;
      names.unshift(cur.name);
    }
    return names.join(' / ');
  };

  const { reparentCandidates, mergeCandidates } = useMemo(() => {
    if (!detail) return { reparentCandidates: [] as Topic[], mergeCandidates: [] as Topic[] };
    const { descendants, height } = subtreeInfo(allTopics, detail.topic.id);
    const reparent = allTopics.filter((t) => {
      if (descendants.has(t.id)) return false;
      return depthOf(allTopics, t.id) + height <= 3;
    });
    // For merge, children of current topic move under target: childHeight = max(height - 1, 0)
    const childMaxHeight = Math.max(0, height - 1);
    const merge = allTopics.filter((t) => {
      if (descendants.has(t.id)) return false;
      return depthOf(allTopics, t.id) + childMaxHeight <= 3;
    });
    return { reparentCandidates: reparent, mergeCandidates: merge };
  }, [allTopics, detail]);

  const hasFailed = detail === null && failedState?.key === currentKey;
  const notFound = failedState?.key === currentKey ? failedState.notFound : false;

  if (!detail && !hasFailed) {
    const previewTopic = byId.get(topicId);
    return (
      <div className="page-detail" data-testid="topic-detail-loading">
        <header className="hair-b" style={{ paddingBottom: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            {previewTopic ? (
              <>
                <TopicGlyph status={previewTopic.status} colorIdx={colorSlot(previewTopic.id)} />
                <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: '-0.025em' }}>
                  {previewTopic.name}
                </h1>
              </>
            ) : (
              <div className="skeleton-bar" style={{ width: 220, height: 24, borderRadius: 6 }} />
            )}
          </div>
          <div className="skeleton-bar" style={{ width: 200, height: 14, borderRadius: 4 }} />
        </header>
        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="skeleton-bar" style={{ width: 72, height: 12, borderRadius: 4 }} />
          <div className="skeleton-bar" style={{ width: '92%', height: 15, borderRadius: 4 }} />
          <div className="skeleton-bar" style={{ width: '76%', height: 15, borderRadius: 4 }} />
          <div className="skeleton-bar" style={{ width: '58%', height: 15, borderRadius: 4 }} />
        </section>
        <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="skeleton-bar" style={{ width: 110, height: 12, borderRadius: 4 }} />
          {[0, 1, 2, 3].map((row) => (
            <div
              key={row}
              className={row > 0 ? 'hair-t' : ''}
              style={{ paddingTop: row > 0 ? 12 : 4, display: 'flex', flexDirection: 'column', gap: 7 }}
            >
              <div className="skeleton-bar" style={{ width: `${68 - row * 7}%`, height: 15, borderRadius: 4 }} />
              <div className="skeleton-bar" style={{ width: `${88 - row * 9}%`, height: 12, borderRadius: 4 }} />
            </div>
          ))}
        </section>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="page-detail" data-testid="topic-not-found">
        <div
          style={{
            padding: '44px 24px',
            borderRadius: 10,
            background: 'var(--subtle)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 10,
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)' }}>
            {notFound ? bi('找不到这件事情', 'Topic not found') : bi('无法加载事情详情', 'Unable to load topic')}
          </div>
          <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>
            {bi(
              '这件事情可能已被合并、删除，或当前数据范围已变化。',
              'It may have been merged, deleted, or removed from the active dataset.',
            )}
          </div>
          <button type="button" className="mac-btn-primary" onClick={() => onDeletedTopic(null)}>
            {bi('返回今天', 'Back to Today')}
          </button>
        </div>
      </div>
    );
  }

  const { topic, breadcrumbs, progress, children, sessions, hosts, repos, modifiedFiles } = detail;
  const slot = colorSlot(topic.id);
  const level = breadcrumbs.length;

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

  const handleStatusChange = async (status: TopicStatus) => {
    if (guardDemoWrite()) return;
    try {
      await api.updateTopic(topic.id, { status });
      onTopicChanged();
      onToast(bi(`状态已切换为「${statusLabel(status)}」`, `Status changed to ${statusLabel(status)}`));
    } catch (err) {
      onToast((err as Error).message);
    }
  };

  const handleScopeChange = async (val: string) => {
    if (guardDemoWrite()) return;
    const scope: WorkScope | null = val === 'work' || val === 'personal' ? val : null;
    try {
      await api.updateTopic(topic.id, { scope });
      onTopicChanged();
      onToast(
        scope === 'work'
          ? bi('已标记为「工作」事情', 'Marked topic as Work')
          : scope === 'personal'
            ? bi('已标记为「个人」事情', 'Marked topic as Personal')
            : bi('已恢复跟随上级 / 默认规则', 'Topic scope reset to inherit'),
      );
    } catch (err) {
      onToast((err as Error).message);
    }
  };

  const handleUnlockTopic = async () => {
    if (guardDemoWrite()) return;
    setBusy(true);
    try {
      await api.unlockTopic(topic.id);
      onTopicChanged();
      onToast(manualBadge.restoredToast);
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleUnlockProgress = async () => {
    if (guardDemoWrite()) return;
    setBusy(true);
    try {
      await api.unlockTopicProgress(topic.id);
      onTopicChanged();
      onToast(manualBadge.restoredToast);
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardDemoWrite()) {
      setRenaming(false);
      return;
    }
    const trimmed = renameVal.trim();
    if (!trimmed || trimmed === topic.name) {
      setRenaming(false);
      return;
    }
    try {
      await api.updateTopic(topic.id, { name: trimmed });
      setRenaming(false);
      onTopicChanged();
      onToast(bi('已重命名事情', 'Topic renamed'));
    } catch (err) {
      onToast((err as Error).message);
    }
  };

  const handleCreateChild = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardDemoWrite()) {
      setAddingChild(false);
      return;
    }
    const trimmed = childName.trim();
    if (!trimmed) return;
    try {
      const res = await api.createTopic({ name: trimmed, parentId: topic.id });
      setChildName('');
      setAddingChild(false);
      onTopicChanged();
      onToast(bi(`已新建子事情「${res.topic.name}」`, `Created subtopic "${res.topic.name}"`));
    } catch (err) {
      onToast((err as Error).message);
    }
  };

  const handleReparent = async () => {
    if (guardDemoWrite()) return;
    setBusy(true);
    try {
      const nextParent = selectedParentId || null;
      await api.updateTopic(topic.id, { parentId: nextParent });
      setModalMode('none');
      onTopicChanged();
      onToast(nextParent ? bi('已调整所属父级', 'Parent updated') : bi('已移至顶级事情', 'Moved to top level'));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async () => {
    if (guardDemoWrite()) return;
    if (!selectedMergeId) return;
    setBusy(true);
    try {
      const res = await api.mergeTopic(topic.id, selectedMergeId);
      setModalMode('none');
      onTopicChanged();
      onToast(
        bi(
          `已合并（迁移 ${res.movedLinks} 条关联对话）`,
          `Merged (${res.movedLinks} session links moved)`,
        ),
      );
      onMergedTopic(selectedMergeId);
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (guardDemoWrite()) return;
    setBusy(true);
    try {
      const res = await api.deleteTopic(topic.id, true);
      setModalMode('none');
      onTopicChanged();
      onToast(
        res.unlinkedSessions > 0
          ? bi(
              `已删除「${topic.name}」（解绑 ${res.unlinkedSessions} 场对话）`,
              `Deleted "${topic.name}" (${res.unlinkedSessions} sessions unlinked)`,
            )
          : bi(`已删除「${topic.name}」`, `Deleted "${topic.name}"`),
      );
      onDeletedTopic(topic.parentId);
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startEditProgress = () => {
    if (guardDemoWrite()) return;
    setDraftSummary(progress?.summary ?? '');
    setDraftNextStep(progress?.nextStep ?? '');
    setEditingProgress(true);
  };

  const saveManualProgress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (guardDemoWrite()) return;
    if (!draftSummary.trim()) return;
    setBusy(true);
    try {
      await api.saveTopicProgress(topic.id, {
        summary: draftSummary.trim(),
        nextStep: draftNextStep.trim() || null,
        milestones: progress?.milestones ?? [],
      });
      setEditingProgress(false);
      onTopicChanged();
      onToast(bi('已保存进展修改（自动整理将保留你的版本）', 'Progress saved (protected from auto-overwrite)'));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const realRepos = repos.filter((r) => !isUnknownRepo(r.project));

  const copyHandoff = () => {
    const text = buildTopicHandoff(detail, { lang, statusText: statusLabel(topic.status) });
    void navigator.clipboard
      .writeText(text)
      .then(() => onToast(bi('已复制完整交接文档', 'Full handoff copied')))
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  return (
    <div key={sessionScopeKey} className="page-detail detail-fade-in">
      {/* Breadcrumbs */}
      <nav style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ink-3)', flexWrap: 'wrap' }}>
        {breadcrumbs.map((b, i) => (
          <span key={b.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {i > 0 && <ChevronRight size={12} strokeWidth={1.6} />}
            {i < breadcrumbs.length - 1 ? (
              <button
                type="button"
                onClick={() => onSelectTopic(b.id)}
                style={{ cursor: 'pointer', color: 'var(--ink-2)' }}
              >
                {b.name}
              </button>
            ) : (
              <span style={{ color: 'var(--ink)' }}>{b.name}</span>
            )}
          </span>
        ))}
      </nav>

      {/* Header + Management Actions */}
      <header
        className="hair-b"
        style={{
          paddingBottom: 18,
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 14,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 280, flex: '1 1 280px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <TopicGlyph status={topic.status} colorIdx={slot} />
            {renaming ? (
              <form onSubmit={(e) => void handleRename(e)} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  className="mac-input"
                  style={{ height: 30, fontSize: 15, fontWeight: 600 }}
                  value={renameVal}
                  onChange={(e) => setRenameVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setRenameVal(topic.name);
                      setRenaming(false);
                    }
                  }}
                  autoFocus
                />
                <button type="submit" className="mac-btn-primary">
                  {bi('保存', 'Save')}
                </button>
                <button
                  type="button"
                  className="mac-btn"
                  onClick={() => {
                    setRenameVal(topic.name);
                    setRenaming(false);
                  }}
                >
                  {bi('取消', 'Cancel')}
                </button>
              </form>
            ) : (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                <h1
                  onClick={() => {
                    if (guardDemoWrite()) return;
                    setRenaming(true);
                  }}
                  title={bi('点击重命名', 'Click to rename')}
                  style={{
                    margin: 0,
                    fontSize: 22,
                    fontWeight: 600,
                    letterSpacing: '-0.025em',
                    cursor: 'text',
                  }}
                >
                  {topic.name}
                </h1>
                <button
                  type="button"
                  className="mac-icon-btn"
                  style={{ width: 24, height: 24, color: 'var(--ink-3)' }}
                  onClick={() => {
                    if (guardDemoWrite()) return;
                    setRenaming(true);
                  }}
                  title={bi('重命名事情', 'Rename topic')}
                >
                  <Pencil size={13} strokeWidth={1.6} />
                </button>
                {topic.source === 'user' && (
                  <button
                    type="button"
                    className="manual-protect-pill"
                    disabled={busy}
                    onClick={() => void handleUnlockTopic()}
                    title={manualBadge.tooltip}
                  >
                    <span className="manual-idle-label">{manualBadge.label}</span>
                    <span className="manual-hover-label">{manualBadge.restoreLabel}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div
            className="num"
            style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, fontSize: 12.5, color: 'var(--ink-3)' }}
          >
            <span>{bi(`${detail.totalSessions} 场对话`, `${detail.totalSessions} sessions`)}</span>
            <span>{bi('AI 耗时 ', 'Agent ')}{fmtDuration(detail.totalAgentTimeMs)}</span>
            {hosts.length > 0 && (
              <span>{bi(`${hosts.length} 台机器`, `${hosts.length} ${hosts.length === 1 ? 'machine' : 'machines'}`)}</span>
            )}
            {realRepos.length > 0 && (
              <span>{realRepos.slice(0, 2).map((r) => shortProject(r.project)).join(' · ')}</span>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
          <MacSelect
            value={topic.status}
            onChange={(val) => void handleStatusChange(val as TopicStatus)}
            ariaLabel={bi('事情状态', 'Topic status')}
            menuMinWidth={112}
            options={[
              { value: 'planned', label: statusLabel('planned') },
              { value: 'active', label: statusLabel('active') },
              { value: 'stalled', label: statusLabel('stalled') },
              { value: 'done', label: statusLabel('done') },
              { value: 'archived', label: statusLabel('archived') },
            ]}
          />

          <MacSelect
            value={topic.scope ?? ''}
            onChange={(val) => void handleScopeChange(val)}
            ariaLabel={bi('事情归属（工作/个人）', 'Topic scope (Work/Personal)')}
            title={
              detail.inheritedScopeFrom
                ? bi(`当前继承自「${detail.inheritedScopeFrom}」`, `Inheriting from "${detail.inheritedScopeFrom}"`)
                : bi('标记整个事情为工作或个人', 'Mark this topic as Work or Personal')
            }
            menuMinWidth={136}
            options={[
              {
                value: '',
                label:
                  detail.inheritedScopeFrom && detail.effectiveScope
                    ? bi(
                        `继承（${detail.effectiveScope === 'personal' ? '个人' : '工作'}）`,
                        `Inherit (${detail.effectiveScope === 'personal' ? 'Personal' : 'Work'})`,
                      )
                    : bi('归属：未设', 'Scope: None'),
              },
              { value: 'work', label: bi('工作', 'Work') },
              { value: 'personal', label: bi('个人', 'Personal') },
            ]}
          />

          <button
            type="button"
            className="mac-btn"
            onClick={() =>
              onRequestProgress({
                topicId: topic.id,
                topicName: topic.name,
                hasManualProgress: progress?.source === 'user',
              })
            }
            title={bi('读取本事情关联对话，生成或刷新进展摘要与阶段脉络', 'Generate or refresh progress summary')}
          >
            <RefreshCw size={12.5} strokeWidth={1.6} />
            <span>{bi('更新进展', 'Refresh Progress')}</span>
          </button>

          {level < 3 && (
            <button
              type="button"
              className="mac-btn"
              onClick={() => {
                if (guardDemoWrite()) return;
                setAddingChild((v) => !v);
              }}
            >
              <Plus size={13.5} strokeWidth={1.6} />
              <span>{bi('子事情', 'Subtopic')}</span>
            </button>
          )}

          <button type="button" className="mac-btn" onClick={copyHandoff}>
            <Copy size={13} strokeWidth={1.6} />
            <span>{bi('复制交接', 'Copy Handoff')}</span>
          </button>

          {/* Overflow Menu ··· */}
          <div style={{ position: 'relative' }} ref={menuRef}>
            <button
              type="button"
              className="mac-btn"
              style={{ padding: '0 8px' }}
              onClick={() => setMenuOpen((v) => !v)}
              title={bi('更多管理操作', 'More actions')}
              aria-label={bi('更多操作', 'More actions')}
            >
              <MoreHorizontal size={15} strokeWidth={1.6} />
            </button>

            {menuOpen && (
              <div className="popover-menu" style={{ width: 176, padding: 6, gap: 2 }}>
                <button
                  type="button"
                  className="topic-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    if (guardDemoWrite()) return;
                    setSelectedParentId(topic.parentId ?? '');
                    setModalMode('reparent');
                  }}
                >
                  <FolderTree size={13.5} strokeWidth={1.6} />
                  <span>{bi('调整父级', 'Move Parent')}</span>
                </button>
                <button
                  type="button"
                  className="topic-menu-item"
                  disabled={mergeCandidates.length === 0}
                  onClick={() => {
                    setMenuOpen(false);
                    if (guardDemoWrite()) return;
                    setSelectedMergeId(mergeCandidates[0]?.id ?? '');
                    setModalMode('merge');
                  }}
                >
                  <GitMerge size={13.5} strokeWidth={1.6} />
                  <span>{bi('合并到其他事情', 'Merge into…')}</span>
                </button>
                <div className="hair-t" style={{ margin: '4px 0' }} />
                <button
                  type="button"
                  className="topic-menu-item danger"
                  onClick={() => {
                    setMenuOpen(false);
                    if (guardDemoWrite()) return;
                    setModalMode('delete');
                  }}
                >
                  <Trash2 size={13.5} strokeWidth={1.6} />
                  <span>{bi('删除事情', 'Delete Topic')}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Inline Add Subtopic */}
      {addingChild && (
        <form
          onSubmit={(e) => void handleCreateChild(e)}
          style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: -12 }}
        >
          <input
            className="mac-input"
            style={{ maxWidth: 320 }}
            placeholder={bi(`在「${topic.name}」下新建子事情…`, `New subtopic under "${topic.name}"…`)}
            value={childName}
            onChange={(e) => setChildName(e.target.value)}
            autoFocus
          />
          <button type="submit" className="mac-btn-primary">
            {bi('创建', 'Create')}
          </button>
          <button type="button" className="mac-btn" onClick={() => setAddingChild(false)}>
            {bi('取消', 'Cancel')}
          </button>
        </form>
      )}

      {/* Upper Section: Progress Archive & Chronological Milestones */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-3)' }}>
            {bi('当前进展', 'Progress')}
          </span>
          {progress && !editingProgress && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {progress.source === 'user' && (
                <button
                  type="button"
                  className="manual-protect-pill"
                  disabled={busy}
                  onClick={() => void handleUnlockProgress()}
                  title={manualBadge.tooltip}
                >
                  <span className="manual-idle-label">{manualBadge.label}</span>
                  <span className="manual-hover-label">{manualBadge.restoreLabel}</span>
                </button>
              )}
              <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                {bi('更新于 ', 'Updated ')}
                {fmtMonthDay(progress.createdAt)} {formatLocalTime(progress.createdAt)}
              </span>
              <button
                type="button"
                className="mac-btn-ghost"
                style={{ height: 22, padding: '0 6px', fontSize: 11.5 }}
                onClick={startEditProgress}
              >
                {bi('编辑', 'Edit')}
              </button>
            </div>
          )}
        </div>

        {editingProgress ? (
          <form onSubmit={(e) => void saveManualProgress(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <textarea
              className="mac-textarea"
              rows={3}
              placeholder={bi('当前进展总结（2～4 句人话）', 'Progress summary (2–4 concise sentences)')}
              value={draftSummary}
              onChange={(e) => setDraftSummary(e.target.value)}
              autoFocus
            />
            <input
              className="mac-input"
              placeholder={bi('下一步建议（可选，已完成可留空）', 'Next step (optional, leave empty if done)')}
              value={draftNextStep}
              onChange={(e) => setDraftNextStep(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="mac-btn" onClick={() => setEditingProgress(false)} disabled={busy}>
                {bi('取消', 'Cancel')}
              </button>
              <button type="submit" className="mac-btn-primary" disabled={busy || !draftSummary.trim()}>
                {bi('保存进展', 'Save Progress')}
              </button>
            </div>
          </form>
        ) : progress ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <p style={{ margin: 0, fontSize: 14.5, lineHeight: 1.72, color: 'var(--ink)' }}>{progress.summary}</p>

            {progress.nextStep && (
              <div className="topic-progress-next">
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', flexShrink: 0 }}>
                  {bi('下一步', 'Next')}
                </span>
                <span style={{ fontSize: 13.5, lineHeight: 1.6, color: 'var(--ink)' }}>{progress.nextStep}</span>
              </div>
            )}

            {progress.milestones.length > 0 && (
              <div className="milestone-list">
                {progress.milestones.map((m, idx) => (
                  <div key={`${m.date}-${idx}`} className="milestone-item">
                    <span className="milestone-dot" />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
                          {m.date && (
                            <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-3)', flexShrink: 0 }}>
                              {m.date}
                            </span>
                          )}
                          <span style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--ink)' }}>{m.title}</span>
                        </div>
                        {m.sessionId && (
                          <button
                            type="button"
                            className="mac-btn-ghost"
                            style={{ height: 22, padding: '0 6px', fontSize: 11.5, color: 'var(--ink-2)', flexShrink: 0 }}
                            onClick={() => onOpenSession(m.sessionId!, m.turnId ?? null)}
                            title={bi('打开对应原话', 'Open source session')}
                          >
                            <span>{bi('原话', 'Source')}</span>
                            <ArrowUpRight size={11.5} strokeWidth={1.7} />
                          </button>
                        )}
                      </div>
                      {m.detail && (
                        <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--ink-2)' }}>{m.detail}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div
            style={{
              borderRadius: 9,
              padding: '14px 16px',
              background: 'var(--subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 14,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.55, flex: '1 1 280px' }}>
              {sessions.length > 0
                ? bi(
                    `还没有进展总结，可基于下方 ${sessions.length} 场对话生成，或手动填写。`,
                    `No progress summary yet. Generate from ${sessions.length} linked sessions below, or write manually.`,
                  )
                : bi(
                    '暂无关联对话，可先手动填写进展，或在归入对话后生成。',
                    'No linked sessions yet. Write progress manually now, or link sessions to generate.',
                  )}
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
              <button type="button" className="mac-btn" onClick={startEditProgress}>
                {bi('手动填写', 'Write Manually')}
              </button>
              {sessions.length > 0 && (
                <button
                  type="button"
                  className="mac-btn-primary"
                  onClick={() => onRequestProgress({ topicId: topic.id, topicName: topic.name })}
                >
                  {bi('生成进展总结', 'Generate Progress')}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Subtopics */}
      {children.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-3)', paddingBottom: 4 }}>
            {bi('子事情', 'Subtopics')}
          </div>
          <div className="hair-all" style={{ borderRadius: 9, overflow: 'hidden' }}>
            {children.map((c, idx) => (
              <div
                key={c.id}
                onClick={() => onSelectTopic(c.id)}
                className={`paper-row ${idx > 0 ? 'hair-t' : ''}`}
                style={{
                  padding: '10px 14px',
                  borderRadius: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                  <TopicGlyph status={c.status} colorIdx={colorSlot(c.id)} />
                  <span className="truncate" style={{ fontSize: 14, fontWeight: 500 }}>
                    {c.name}
                  </span>
                </div>
                <span className="num" style={{ fontSize: 12, color: 'var(--ink-3)', flexShrink: 0 }}>
                  {bi(`${c.totalSessions} 场`, `${c.totalSessions}s`)} · {fmtDuration(c.totalAgentTimeMs)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Modified Files */}
      {modifiedFiles.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-3)' }}>
            {bi('高频改动文件', 'Frequently Edited Files')}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            {(expandFiles ? modifiedFiles.slice(0, 20) : modifiedFiles.slice(0, 5)).map((f) => {
              const base = f.path.split('/').pop() || f.path;
              return (
                <span
                  key={f.path}
                  className="mono truncate"
                  title={f.path}
                  style={{
                    maxWidth: 220,
                    fontSize: 11.5,
                    padding: '3px 8px',
                    borderRadius: 5,
                    background: 'var(--subtle)',
                    color: 'var(--ink-2)',
                  }}
                >
                  {base} · {f.edits}
                </span>
              );
            })}
            {modifiedFiles.length > 5 && (
              <button
                type="button"
                className="mac-btn-ghost num"
                style={{ height: 24, padding: '0 7px', fontSize: 11.5, color: 'var(--ink-3)' }}
                onClick={() => setExpandFiles((v) => !v)}
              >
                {expandFiles ? bi('收起', 'Less') : bi(`+${modifiedFiles.length - 5} 个`, `+${modifiedFiles.length - 5} more`)}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Lower Section: Linked Dialogues */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div className="num" style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-3)', paddingBottom: 4 }}>
          {bi(`关联对话（${sessions.length} 场）`, `Linked Sessions (${sessions.length})`)}
        </div>
        {sessions.length === 0 ? (
          <div style={{ padding: '16px 0', fontSize: 13.5, color: 'var(--ink-3)' }}>
            {bi('暂无关联对话', 'No linked sessions')}
          </div>
        ) : (
          <div>
            {sessions.slice(0, visibleCount).map((s, idx) => {
              const snippet = stripMarkdown(s.summary ?? s.lastConclusion ?? s.firstInput);
              const startMd = fmtMonthDay(s.startedAt);
              const endMd = fmtMonthDay(s.lastActiveAt);
              const dateRange = startMd === endMd ? startMd : `${startMd}–${endMd}`;
              return (
                <div
                  key={s.id}
                  onClick={() => onOpenSession(s.id, null)}
                  className={`paper-row session-row-hover ${idx > 0 ? 'hair-t' : ''}`}
                  style={{
                    padding: '12px 10px',
                    margin: '0 -10px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                      <span className="truncate" style={{ fontSize: 14, fontWeight: 500 }}>
                        {sessionDisplayTitle(s)}
                      </span>
                      {s.outcome?.state === 'done' && (
                        <span
                          className="outcome-pill outcome-done"
                          title={s.outcome.note || bi('已完成', 'Done')}
                        >
                          <Check size={10.5} strokeWidth={2.2} />
                          <span>{bi('已完成', 'Done')}</span>
                        </span>
                      )}
                      {s.outcome?.state === 'stalled' && (
                        <span
                          className="outcome-pill outcome-stalled"
                          title={s.outcome.note || bi('已搁置', 'Stalled')}
                        >
                          <Clock size={10.5} strokeWidth={1.8} />
                          <span>{bi('已搁置', 'Stalled')}</span>
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      <span
                        className="num"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          color: 'var(--ink-3)',
                        }}
                      >
                        <AgentMark agent={s.agent} size={11} />
                        <span>
                          {getAgentMeta(s.agent).short} · {s.host} · {dateRange}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="session-row-unlink"
                        onClick={(e) => {
                          e.stopPropagation();
                          void onAssignTopic(s.id, null);
                        }}
                        title={bi('移出当前事情（变为未归类，不删原对话）', 'Unlink from this topic')}
                      >
                        <Unlink size={12} strokeWidth={1.6} />
                      </button>
                    </div>
                  </div>
                  {snippet && (
                    <div className="truncate" style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                      {snippet}
                    </div>
                  )}
                </div>
              );
            })}
            {sessions.length > visibleCount && (
              <div style={{ paddingTop: 12, display: 'flex', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="mac-btn num"
                  data-testid="topic-sessions-load-more"
                  onClick={() =>
                    setVisibleState({ scopeKey: sessionScopeKey, count: visibleCount + SESSIONS_PAGE_SIZE })
                  }
                >
                  {bi(
                    `显示更多（还有 ${sessions.length - visibleCount} 条）`,
                    `Show more (${sessions.length - visibleCount} remaining)`,
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Management Modals */}
      {modalMode !== 'none' && (
        <div className="overlay-mask" onClick={() => !busy && setModalMode('none')}>
          <div className="modal-sheet" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
            <div
              className="hair-b"
              style={{
                padding: '14px 20px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>
                {modalMode === 'reparent'
                  ? bi('调整所属父级', 'Move Parent')
                  : modalMode === 'merge'
                    ? bi('合并到其他事情', 'Merge Topic')
                    : bi(`删除「${topic.name}」`, `Delete "${topic.name}"`)}
              </h3>
              <button type="button" className="mac-icon-btn" onClick={() => !busy && setModalMode('none')}>
                <X size={15} strokeWidth={1.6} />
              </button>
            </div>

            <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {modalMode === 'reparent' ? (
                <>
                  <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.6 }}>
                    {bi(`为「${topic.name}」选择新的上级事情（最多支持 3 级嵌套）：`, `Choose a new parent for "${topic.name}" (up to 3 levels):`)}
                  </div>
                  <MacSelect
                    style={{ width: '100%', height: 34 }}
                    value={selectedParentId}
                    onChange={setSelectedParentId}
                    ariaLabel={bi('选择新的上级事情', 'Select parent topic')}
                    options={[
                      { value: '', label: bi('顶级事情（无父级）', 'Top level (no parent)') },
                      ...reparentCandidates.map((t) => ({ value: t.id, label: fullLabel(t) })),
                    ]}
                  />
                </>
              ) : modalMode === 'merge' ? (
                <>
                  <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.6 }}>
                    {bi(
                      `将「${topic.name}」下的全部 ${detail.totalSessions} 场对话${children.length > 0 ? `与 ${children.length} 个子事情` : ''}迁移至目标事情，完成后删除当前旧事情（自动去重，保留手改归属）。`,
                      `Move all ${detail.totalSessions} sessions${children.length > 0 ? ` and ${children.length} subtopics` : ''} from "${topic.name}" into the target topic, then remove the old topic.`,
                    )}
                  </div>
                  <MacSelect
                    style={{ width: '100%', height: 34 }}
                    value={selectedMergeId}
                    onChange={setSelectedMergeId}
                    ariaLabel={bi('选择合并目标事情', 'Select merge target topic')}
                    options={mergeCandidates.map((t) => ({ value: t.id, label: fullLabel(t) }))}
                  />
                </>
              ) : (
                <div style={{ fontSize: 13, color: 'var(--ink-2)', lineHeight: 1.65 }}>
                  {bi(
                    `删除「${topic.name}」后，不会删除任何原始 AI 对话：${detail.totalSessions > 0 ? `原关联的 ${detail.totalSessions} 场对话会解绑回到未归类` : '当前无关联对话'}${children.length > 0 ? `，下属 ${children.length} 个子事情会自动上移一级` : ''}。确认删除吗？`,
                    `Deleting "${topic.name}" never deletes raw sessions: ${detail.totalSessions > 0 ? `${detail.totalSessions} linked sessions become unclassified` : 'no linked sessions'}${children.length > 0 ? `, and ${children.length} subtopics move up one level` : ''}. Continue?`,
                  )}
                </div>
              )}
            </div>

            <div
              className="hair-t"
              style={{
                padding: '12px 20px',
                background: 'var(--subtle)',
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 8,
              }}
            >
              <button type="button" className="mac-btn" onClick={() => setModalMode('none')} disabled={busy}>
                {bi('取消', 'Cancel')}
              </button>
              {modalMode === 'reparent' ? (
                <button type="button" className="mac-btn-primary" disabled={busy} onClick={() => void handleReparent()}>
                  {busy ? bi('保存中…', 'Saving…') : bi('确认调整', 'Move')}
                </button>
              ) : modalMode === 'merge' ? (
                <button
                  type="button"
                  className="mac-btn-primary"
                  disabled={busy || !selectedMergeId}
                  onClick={() => void handleMerge()}
                >
                  {busy ? bi('合并中…', 'Merging…') : bi('确认合并', 'Merge')}
                </button>
              ) : (
                <button
                  type="button"
                  className="mac-btn-primary"
                  style={{ background: 'var(--c-rose)' }}
                  disabled={busy}
                  onClick={() => void handleDelete()}
                >
                  {busy ? bi('删除中…', 'Deleting…') : bi('确认删除', 'Delete')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
