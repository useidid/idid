import { useState } from 'react';
import {
  Activity,
  Archive,
  Calendar,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  ListTree,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Star,
  Sun,
  X,
} from 'lucide-react';
import { assignDistinctSlots, colorSlot } from '../api.ts';
import type { TopicTreeNode, UpdateStatusResponse } from '../api.ts';
import { useI18n } from '../i18n.ts';
import { TopicGlyph } from './AgentBadge.tsx';
import { IdidLogo } from './IdidLogo.tsx';

export type SpaceRoute = 'today' | 'review' | 'reports' | 'me' | 'topics' | 'topic';

interface SidebarProps {
  route: SpaceRoute;
  activeTopicId: string | null;
  topics: TopicTreeNode[];
  unclassifiedCount: number;
  theme: 'light' | 'dark';
  demoMode?: boolean;
  updateStatus?: UpdateStatusResponse | null;
  isDrawer?: boolean;
  onCollapseDesktop?: () => void;
  onCloseDrawer?: () => void;
  onGo: (route: SpaceRoute) => void;
  onSelectTopic: (topicId: string) => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onOpenUpdate?: () => void;
  onToggleTheme: () => void;
  onCreateTopic: (name: string, parentId: string | null) => Promise<void>;
  onDemoWriteBlocked?: () => void;
  onRequestConsolidate: () => void;
  onDropSessionToTopic: (sessionId: string, topicId: string) => void;
}

export function Sidebar({
  route,
  activeTopicId,
  topics,
  unclassifiedCount,
  theme,
  demoMode = false,
  updateStatus = null,
  isDrawer = false,
  onCollapseDesktop,
  onCloseDrawer,
  onGo,
  onSelectTopic,
  onOpenSearch,
  onOpenSettings,
  onOpenUpdate,
  onToggleTheme,
  onCreateTopic,
  onDemoWriteBlocked,
  onRequestConsolidate,
  onDropSessionToTopic,
}: SidebarProps) {
  const { bi } = useI18n();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const hasArchived = topics.some(function check(n: TopicTreeNode): boolean {
    return n.status === 'archived' || n.children.some(check);
  });

  const filterTree = (nodes: TopicTreeNode[]): TopicTreeNode[] => {
    if (showArchived) return nodes;
    const out: TopicTreeNode[] = [];
    for (const node of nodes) {
      const children = filterTree(node.children);
      // Keep active, stalled, and done topics visible; only archived is tucked away by default.
      if (node.status !== 'archived' || children.length > 0 || node.id === activeTopicId) {
        out.push({ ...node, children });
      }
    }
    return out;
  };

  const visibleTopics = filterTree(topics);
  const rootSlots = assignDistinctSlots(topics, (n) => n.id);
  const rootSlotById = new Map(topics.map((n, idx) => [n.id, rootSlots[idx]!]));

  const isExpanded = (node: TopicTreeNode) => {
    if (expanded[node.id] !== undefined) return expanded[node.id]!;
    return node.depth === 0; // L1 expanded by default
  };

  const toggleExpand = (id: string, current: boolean, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpanded((prev) => ({ ...prev, [id]: !current }));
  };

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    await onCreateTopic(trimmed, null);
    setNewName('');
    setCreating(false);
  };

  const renderNode = (node: TopicTreeNode) => {
    const hasKids = node.children.length > 0;
    const exp = isExpanded(node);
    const active = route === 'topic' && activeTopicId === node.id;
    const padLeft = node.depth === 0 ? 8 : node.depth === 1 ? 24 : 40;
    const slot = rootSlotById.get(node.id) ?? colorSlot(node.id);

    return (
      <div key={node.id}>
        <div
          className={`side-row ${active ? 'active' : ''} ${dragOverId === node.id ? 'drop-ring' : ''}`}
          style={{ padding: `6px 8px 6px ${padLeft}px`, fontSize: 13 }}
          onClick={() => {
            onSelectTopic(node.id);
            onCloseDrawer?.();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOverId(node.id);
          }}
          onDragLeave={() => {
            setDragOverId((cur) => (cur === node.id ? null : cur));
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverId(null);
            const sid = e.dataTransfer.getData('text/plain');
            if (sid) onDropSessionToTopic(sid, node.id);
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
            {hasKids ? (
              <button
                type="button"
                onClick={(e) => toggleExpand(node.id, exp, e)}
                style={{
                  width: 16,
                  height: 16,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: 4,
                  color: 'var(--ink-3)',
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                {exp ? <ChevronDown size={13} strokeWidth={1.6} /> : <ChevronRight size={13} strokeWidth={1.6} />}
              </button>
            ) : (
              <span style={{ width: 16, flexShrink: 0 }} />
            )}

            {node.depth === 0 ? (
              node.status === 'archived' ? (
                <Archive size={13.5} strokeWidth={1.6} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
              ) : (
                <Folder size={13.5} strokeWidth={1.6} style={{ color: 'var(--ink-2)', flexShrink: 0 }} />
              )
            ) : (
              <TopicGlyph status={node.status} colorIdx={slot} />
            )}

            <span className="truncate">{node.name}</span>
          </div>

          {node.totalSessions > 0 && (
            <span className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)', flexShrink: 0 }}>
              {node.totalSessions}
            </span>
          )}
        </div>

        {hasKids && exp && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, marginTop: 1 }}>
            {node.children.map((child) => renderNode(child))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', justifyContent: 'space-between' }}>
      <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
        {/* Brand + Collapse + Search */}
        <div style={{ padding: '16px 14px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 4px' }}>
            <button
              type="button"
              className="brand-btn"
              onClick={() => {
                onGo('today');
                onCloseDrawer?.();
              }}
              aria-label="idid"
            >
              <IdidLogo size={18} theme={theme} />
              <span className="brand-wordmark">
                <span className="brand-easter-a" aria-hidden="true">a</span>idid
              </span>
              {demoMode && (
                <span
                  className="demo-pill"
                  title={bi(
                    '当前为内置虚构示例数据，不会影响你本机的真实记录 (~/.idid/idid.db)',
                    'Running on built-in synthetic sample data (~/.idid/idid.db untouched)',
                  )}
                >
                  Demo
                </span>
              )}
            </button>

            {isDrawer ? (
              <button type="button" className="mac-icon-btn" onClick={onCloseDrawer} title={bi('关闭导航', 'Close navigation')}>
                <X size={15} strokeWidth={1.6} />
              </button>
            ) : (
              onCollapseDesktop && (
                <button
                  type="button"
                  className="mac-icon-btn"
                  onClick={onCollapseDesktop}
                  title={bi('收起侧边栏 (⌘\\)', 'Collapse Sidebar (⌘\\)')}
                >
                  <PanelLeft size={15.5} strokeWidth={1.6} />
                </button>
              )
            )}
          </div>

          <button
            type="button"
            className="side-search-btn"
            onClick={() => {
              onCloseDrawer?.();
              onOpenSearch();
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
              <Search size={13.5} strokeWidth={1.6} style={{ flexShrink: 0 }} />
              <span className="truncate">{bi('查找对话与事情', 'Search sessions & topics')}</span>
            </span>
            <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
              ⌘K
            </span>
          </button>
        </div>

        {/* Spaces & Topic Tree */}
        <div
          className="thin-scroll modal-scroll-body"
          style={{
            padding: '0 10px 16px',
            gap: 20,
          }}
        >
          <nav style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <button
              type="button"
              className={`side-row ${route === 'today' ? 'active' : ''}`}
              style={{ padding: '6.5px 10px', fontSize: 13.5 }}
              onClick={() => {
                onGo('today');
                onCloseDrawer?.();
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                <Star size={15} strokeWidth={1.6} style={{ color: 'var(--accent)' }} />
                <span>{bi('今天', 'Today')}</span>
              </span>
              {unclassifiedCount > 0 && (
                <span className="num" style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-2)' }}>
                  {unclassifiedCount}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`side-row ${route === 'review' ? 'active' : ''}`}
              style={{ padding: '6.5px 10px', fontSize: 13.5 }}
              onClick={() => {
                onGo('review');
                onCloseDrawer?.();
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                <Calendar size={15} strokeWidth={1.6} style={{ color: 'var(--ink-2)' }} />
                <span>{bi('日历', 'Calendar')}</span>
              </span>
            </button>

            <button
              type="button"
              data-testid="nav-reports"
              className={`side-row ${route === 'reports' ? 'active' : ''}`}
              style={{ padding: '6.5px 10px', fontSize: 13.5 }}
              onClick={() => {
                onGo('reports');
                onCloseDrawer?.();
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                <FileText size={15} strokeWidth={1.6} style={{ color: 'var(--ink-2)' }} />
                <span>{bi('报告', 'Reports')}</span>
              </span>
            </button>

            <button
              type="button"
              className={`side-row ${route === 'me' ? 'active' : ''}`}
              style={{ padding: '6.5px 10px', fontSize: 13.5 }}
              onClick={() => {
                onGo('me');
                onCloseDrawer?.();
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                <Activity size={15} strokeWidth={1.6} style={{ color: 'var(--ink-2)' }} />
                <span>{bi('洞察', 'Insights')}</span>
              </span>
            </button>
          </nav>

          {/* 1-3 Level Topic Tree */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div
              style={{
                padding: '0 6px 0 4px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 11.5,
                fontWeight: 500,
                color: 'var(--ink-3)',
              }}
            >
              <button
                type="button"
                data-testid="nav-topics"
                className={`side-sec-link ${route === 'topics' ? 'active' : ''}`}
                onClick={() => {
                  onGo('topics');
                  onCloseDrawer?.();
                }}
                title={bi('查看全部事情与状态', 'View all topics and statuses')}
              >
                <span>{bi('事情', 'Topics')}</span>
                <ChevronRight size={11.5} strokeWidth={2} />
              </button>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {hasArchived && (
                  <button
                    type="button"
                    onClick={() => setShowArchived((v) => !v)}
                    style={{
                      fontSize: 11,
                      padding: '1px 5px',
                      borderRadius: 4,
                      color: 'var(--ink-3)',
                      cursor: 'pointer',
                    }}
                    title={bi('切换是否显示已归档事情', 'Toggle archived topics')}
                  >
                    {showArchived ? bi('含归档', 'All') : bi('未归档', 'Active')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onCloseDrawer?.();
                    onRequestConsolidate();
                  }}
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: 4,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--ink-3)',
                    cursor: 'pointer',
                  }}
                  title={bi('整理全部事情', 'Reorganize topics')}
                >
                  <ListTree size={13} strokeWidth={1.6} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (demoMode) {
                      onDemoWriteBlocked?.();
                      return;
                    }
                    setCreating((v) => !v);
                  }}
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: 4,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--ink-3)',
                    cursor: 'pointer',
                  }}
                  title={bi('新建事情', 'New topic')}
                >
                  <Plus size={13.5} strokeWidth={1.6} />
                </button>
              </div>
            </div>

            {creating && (
              <form onSubmit={(e) => void submitCreate(e)} style={{ padding: '2px 6px 4px', display: 'flex', gap: 4 }}>
                <input
                  className="mac-input"
                  style={{ height: 27, fontSize: 12.5, padding: '0 8px' }}
                  placeholder={bi('新事情名称…', 'New topic name…')}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setCreating(false);
                      setNewName('');
                    }
                  }}
                  autoFocus
                />
                <button type="submit" className="mac-btn-primary" style={{ height: 27, padding: '0 8px', fontSize: 12 }}>
                  {bi('建', 'Add')}
                </button>
              </form>
            )}

            {visibleTopics.length === 0 ? (
              <div style={{ padding: '6px 10px', fontSize: 12, color: 'var(--ink-3)' }}>
                {bi('暂无事情', 'No topics yet')}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {visibleTopics.map((node) => renderNode(node))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Footer: Settings + Optional Update Pill + Theme */}
      <div
        className="hair-t"
        style={{
          padding: '10px 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
          <button
            type="button"
            className="mac-btn-ghost"
            onClick={() => {
              onCloseDrawer?.();
              onOpenSettings();
            }}
          >
            <Settings size={15} strokeWidth={1.6} />
            <span>{bi('设置', 'Settings')}</span>
          </button>

          {!demoMode && updateStatus?.hasUpdate && updateStatus.latestVersion && onOpenUpdate && (
            <button
              type="button"
              data-testid="sidebar-update-pill"
              onClick={() => {
                onCloseDrawer?.();
                onOpenUpdate();
              }}
              title={bi(
                `发现新版本 v${updateStatus.latestVersion}，点击查看更新`,
                `New version v${updateStatus.latestVersion} available`,
              )}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: 23,
                padding: '0 8px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 500,
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                border: '1px solid var(--line)',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background: 'var(--accent)',
                  flexShrink: 0,
                }}
              />
              <span className="num">
                {bi(`新版 v${updateStatus.latestVersion}`, `v${updateStatus.latestVersion}`)}
              </span>
            </button>
          )}
        </div>

        <button
          type="button"
          className="mac-icon-btn"
          onClick={onToggleTheme}
          title={theme === 'light' ? bi('切换深色外观', 'Dark mode') : bi('切换浅色外观', 'Light mode')}
        >
          {theme === 'light' ? <Moon size={15} strokeWidth={1.6} /> : <Sun size={15} strokeWidth={1.6} />}
        </button>
      </div>
    </div>
  );
}
