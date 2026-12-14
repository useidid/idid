import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Maximize2,
  Minimize2,
  Wrench,
  X,
} from 'lucide-react';
import {
  api,
  formatLocalTime,
  sessionDisplayTitle,
  shortProject,
  stripMarkdown,
} from '../api.ts';
import type { CalendarSessionItem, ReadMode, SessionReadResponse, Topic, WorkScope } from '../api.ts';
import { buildSessionHandoff } from '../handoff.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, getAgentMeta } from './AgentBadge.tsx';
import { MacSelect } from './MacSelect.tsx';
import { MarkdownView } from './MarkdownView.tsx';

export type DrawerState =
  | null
  | { kind: 'session'; sessionId: string; highlightTurnId: string | null }
  | { kind: 'daylist'; title: string; items: CalendarSessionItem[] };

interface SessionDrawerProps {
  drawer: DrawerState;
  allTopics: Topic[];
  demoMode?: boolean;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
  onAssignTopic: (sessionId: string, topicId: string | null) => Promise<void>;
  onDataChanged?: () => void;
  onToast: (msg: string) => void;
}

const WIDE_STORAGE_KEY = 'idid_drawer_wide_v1';

function loadWidePref(): boolean {
  try {
    return localStorage.getItem(WIDE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function formatCharCount(n: number, isEn: boolean): string {
  if (isEn) {
    if (n >= 1000) return `~${(n / 1000).toFixed(1)}k chars`;
    return `~${n} chars`;
  }
  if (n >= 1000) return `约 ${(n / 1000).toFixed(1)}k 字`;
  return `约 ${n} 字`;
}

function CollapsibleMarkdown({
  text,
  maxHeight,
  surface,
  defaultExpanded = false,
  expandLabel,
}: {
  text: string;
  maxHeight: number;
  surface: 'subtle' | 'canvas';
  defaultExpanded?: boolean;
  expandLabel?: string;
}) {
  const { isEn, bi } = useI18n();
  const labelText = expandLabel ?? bi('展开全文', 'Show full');
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [overflows, setOverflows] = useState(false);
  const innerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [text, defaultExpanded]);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const measure = () => {
      // Allow a small 20px grace margin so we never clip just 1 line
      setOverflows(el.scrollHeight > maxHeight + 20);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [text, maxHeight]);

  const isCollapsed = overflows && !expanded;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div
        style={{
          position: 'relative',
          maxHeight: isCollapsed ? maxHeight : undefined,
          overflow: isCollapsed ? 'hidden' : 'visible',
        }}
      >
        <div ref={innerRef}>
          <MarkdownView text={text} compact />
        </div>
        {isCollapsed && (
          <div className={`collapse-fade ${surface === 'subtle' ? 'fade-subtle' : 'fade-canvas'}`} />
        )}
      </div>
      {overflows && (
        <button
          type="button"
          className="drawer-expand-btn"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? (
            <>
              <ChevronDown size={12.5} strokeWidth={1.7} style={{ transform: 'rotate(180deg)' }} />
              <span>{bi('收起', 'Collapse')}</span>
            </>
          ) : (
            <>
              <ChevronDown size={12.5} strokeWidth={1.7} />
              <span>
                {labelText}
                {isEn ? ` (${formatCharCount(text.length, true)})` : `（${formatCharCount(text.length, false)}）`}
              </span>
            </>
          )}
        </button>
      )}
    </div>
  );
}

function CollapsibleToolCalls({
  tools,
}: {
  tools: NonNullable<SessionReadResponse['turns'][number]['tools']>;
}) {
  const { bi } = useI18n();
  const [open, setOpen] = useState(false);
  const distinctNames = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of tools.calls) {
      if (!seen.has(c.name)) {
        seen.add(c.name);
        out.push(c.name);
        if (out.length >= 4) break;
      }
    }
    return out;
  }, [tools.calls]);

  return (
    <div className="drawer-tools-box">
      <button
        type="button"
        className="drawer-tools-toggle"
        onClick={() => setOpen((v) => !v)}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          {open ? <ChevronDown size={13} strokeWidth={1.7} /> : <ChevronRight size={13} strokeWidth={1.7} />}
          <Wrench size={12} strokeWidth={1.6} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
          <span className="num" style={{ fontWeight: 500, color: 'var(--ink-2)' }}>
            {bi(`${tools.total} 次工具调用`, `${tools.total} tool ${tools.total === 1 ? 'call' : 'calls'}`)}
          </span>
          {distinctNames.length > 0 && (
            <span className="truncate mono" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
              {bi(`（${distinctNames.join(' · ')}）`, `(${distinctNames.join(' · ')})`)}
            </span>
          )}
        </span>
        <span className="num" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11.5, flexShrink: 0 }}>
          {tools.failed > 0 && <span style={{ color: 'var(--c-rose)' }}>{bi(`${tools.failed} 失败`, `${tools.failed} failed`)}</span>}
          {tools.approvedByHuman > 0 && (
            <span style={{ color: 'var(--ink-3)' }}>{bi(`${tools.approvedByHuman} 手动批准`, `${tools.approvedByHuman} approved`)}</span>
          )}
        </span>
      </button>

      {open && (
        <div className="hair-t" style={{ padding: '6px 10px 8px', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {tools.calls.map((tc, ci) => (
            <div
              key={ci}
              className="mono"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '3px 2px',
                fontSize: 11.5,
                minWidth: 0,
              }}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: '50%',
                  flexShrink: 0,
                  background:
                    tc.ok === false
                      ? 'var(--c-rose)'
                      : tc.ok === true
                        ? 'var(--c-green)'
                        : 'var(--ink-3)',
                }}
              />
              <span style={{ fontWeight: 500, flexShrink: 0, color: 'var(--ink)' }}>{tc.name}</span>
              {tc.target && (
                <span className="truncate" style={{ color: 'var(--ink-2)' }} title={tc.target}>
                  {tc.target}
                </span>
              )}
            </div>
          ))}
          {tools.notListed && tools.notListed > 0 && (
            <div className="num" style={{ fontSize: 11, color: 'var(--ink-3)', paddingTop: 2 }}>
              {bi(`其余 ${tools.notListed} 次调用已省略`, `${tools.notListed} more calls omitted`)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function SessionDrawer({
  drawer,
  allTopics,
  demoMode = false,
  onClose,
  onOpenSession,
  onAssignTopic,
  onDataChanged,
  onToast,
}: SessionDrawerProps) {
  const { lang, bi, manualBadge, fmtDuration, fmtMonthDay } = useI18n();
  const [readMode, setReadMode] = useState<ReadMode>('dialogue');
  const [wide, setWide] = useState<boolean>(loadWidePref);
  const [data, setData] = useState<SessionReadResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [savingScope, setSavingScope] = useState(false);
  const [savingIgnore, setSavingIgnore] = useState(false);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const lastSessionIdRef = useRef<string | null>(null);

  const sessionId = drawer?.kind === 'session' ? drawer.sessionId : null;
  const highlightTurnId = drawer?.kind === 'session' ? drawer.highlightTurnId : null;

  useEffect(() => {
    if (!sessionId) {
      setData(null);
      setErrorMsg(null);
      lastSessionIdRef.current = null;
      return;
    }
    let alive = true;
    if (lastSessionIdRef.current !== sessionId) {
      lastSessionIdRef.current = sessionId;
      setData(null);
    }
    setErrorMsg(null);
    setLoading(true);
    api
      .session(sessionId, readMode)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: Error) => {
        if (alive) {
          setErrorMsg(err.message || bi('读取对话失败', 'Failed to load session'));
          onToast(bi(`读取对话失败：${err.message}`, `Failed to load session: ${err.message}`));
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId, readMode, onToast, bi]);

  useEffect(() => {
    if (highlightTurnId && highlightRef.current) {
      highlightRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightTurnId, data]);

  const toggleWide = () => {
    setWide((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(WIDE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  if (!drawer) return null;

  const topicMap = new Map(allTopics.map((t) => [t.id, t]));
  const topicOptionLabel = (t: Topic): string => {
    const parent = t.parentId ? topicMap.get(t.parentId) : null;
    return parent ? `${parent.name} / ${t.name}` : t.name;
  };

  const loadMore = async () => {
    if (!sessionId || !data?.nextTurnId || loadingMore) return;
    setLoadingMore(true);
    try {
      const more = await api.session(sessionId, readMode, data.nextTurnId);
      setData((prev) => (prev ? { ...more, turns: [...prev.turns, ...more.turns] } : more));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleAssign = async (nextTopicId: string) => {
    if (!sessionId) return;
    if (demoMode) {
      onToast(
        bi(
          'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
          'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
        ),
      );
      return;
    }
    await onAssignTopic(sessionId, nextTopicId || null);
    try {
      const refreshed = await api.session(sessionId, readMode);
      setData(refreshed);
    } catch {
      // ignore
    }
  };

  const handleScopeChange = async (val: string) => {
    if (!sessionId || savingScope) return;
    if (demoMode) {
      onToast(
        bi(
          'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
          'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
        ),
      );
      return;
    }
    const nextScope: WorkScope | null = val === 'work' || val === 'personal' ? val : null;
    setSavingScope(true);
    try {
      await api.setSessionScope(sessionId, nextScope);
      const refreshed = await api.session(sessionId, readMode);
      setData(refreshed);
      onDataChanged?.();
      onToast(
        nextScope === 'work'
          ? bi('已将本场对话标记为「工作」', 'Marked session as Work')
          : nextScope === 'personal'
            ? bi('已将本场对话标记为「个人」', 'Marked session as Personal')
            : bi('已恢复自动判定本场对话归属', 'Reset session scope to Auto'),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSavingScope(false);
    }
  };

  const scopeOriginTitle = (() => {
    const rs = data?.session.resolvedScope;
    if (!rs || !rs.scope || rs.origin === 'none') {
      return bi('标记本场对话为工作或个人', 'Mark this session as Work or Personal');
    }
    const label = rs.scope === 'personal' ? bi('个人', 'Personal') : bi('工作', 'Work');
    if (rs.origin === 'manual') return bi(`当前：${label}（手动指定）`, `Current: ${label} (manual)`);
    if (rs.origin === 'topic') {
      return bi(
        `当前：${label}（来自事情「${rs.reason ?? ''}」）`,
        `Current: ${label} (from topic "${rs.reason ?? ''}")`,
      );
    }
    if (rs.origin === 'rule_repo' || rs.origin === 'rule_cwd' || rs.origin === 'rule_host') {
      return bi(
        `当前：${label}（命中规则 ${rs.reason ?? ''}）`,
        `Current: ${label} (matched rule ${rs.reason ?? ''})`,
      );
    }
    return bi(`当前：${label}（跟随默认设置）`, `Current: ${label} (default setting)`);
  })();

  const handleToggleIgnore = async (nextIgnored: boolean) => {
    if (!sessionId || savingIgnore) return;
    if (demoMode) {
      onToast(
        bi(
          'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
          'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
        ),
      );
      return;
    }
    setSavingIgnore(true);
    try {
      await api.setSessionIgnore(sessionId, nextIgnored);
      const refreshed = await api.session(sessionId, readMode);
      setData(refreshed);
      onDataChanged?.();
      onToast(
        nextIgnored
          ? bi(
              '已忽略此对话，随时可在「设置 → 隐私与分组」中恢复',
              'Session ignored — restore anytime in Settings → Privacy & Scope',
            )
          : bi('已恢复显示此对话', 'Session restored'),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSavingIgnore(false);
    }
  };

  const handleUnlockSessionLinks = async () => {
    if (!sessionId || unlocking) return;
    if (demoMode) {
      onToast(
        bi(
          'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
          'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
        ),
      );
      return;
    }
    setUnlocking(true);
    try {
      await api.unlockSessionTopicLinks(sessionId);
      const refreshed = await api.session(sessionId, readMode);
      setData(refreshed);
      onDataChanged?.();
      onToast(manualBadge.restoredToast);
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setUnlocking(false);
    }
  };

  const copyHandoff = () => {
    if (!data) return;
    const text = buildSessionHandoff(data, { lang });
    void navigator.clipboard
      .writeText(text)
      .then(() => onToast(bi('已复制完整交接文档', 'Full handoff copied')))
      .catch(() => onToast(bi('复制失败', 'Copy failed')));
  };

  const currentTopicId = data?.topicLinks?.[0]?.topicId ?? '';
  const isLockedByUser = data?.topicLinks?.[0]?.source === 'user';
  const resolvedAgent =
    data?.session?.agent || (data?.session?.id ? data.session.id.split(':')[0] : '') || 'agent';
  const resolvedHost = data?.session?.host || '';

  // Session-level summary & outcome from annotations
  const sessionSummary = (() => {
    const hit = data?.annotations?.find(
      (a) => a.kind === 'summary' && !a.startTurnId && !a.endTurnId && typeof a.value?.text === 'string',
    );
    return hit ? stripMarkdown(String(hit.value.text)) : null;
  })();
  const sessionOutcome = (() => {
    const hit = data?.annotations?.find(
      (a) => a.kind === 'outcome' && !a.startTurnId && !a.endTurnId && typeof a.value?.state === 'string',
    );
    if (!hit) return null;
    return {
      state: String(hit.value.state),
      note: typeof hit.value.note === 'string' ? stripMarkdown(hit.value.note) : '',
    };
  })();

  const isSessionDrawer = drawer.kind === 'session';

  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <aside className={`right-drawer-panel ${isSessionDrawer && wide ? 'wide' : ''}`}>
        {drawer.kind === 'daylist' ? (
          <>
            <div
              className="hair-b"
              style={{
                padding: '16px 24px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{drawer.title}</h3>
              <button type="button" className="mac-icon-btn" onClick={onClose} title={bi('关闭', 'Close')}>
                <X size={15} strokeWidth={1.6} />
              </button>
            </div>
            <div className="thin-scroll" style={{ flex: 1, overflowY: 'auto', padding: '12px 16px' }}>
              {drawer.items.map((s, idx) => (
                <div
                  key={s.id}
                  onClick={() => onOpenSession(s.id)}
                  className={`paper-row ${idx > 0 ? 'hair-t' : ''}`}
                  style={{
                    padding: '12px 12px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div className="truncate" style={{ fontSize: 14, fontWeight: 500 }}>
                      {sessionDisplayTitle(s)}
                    </div>
                    <div
                      className="num"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: 'var(--ink-2)',
                        marginTop: 3,
                      }}
                    >
                      <AgentMark agent={s.agent} size={11} />
                      <span>
                        {getAgentMeta(s.agent).short}
                        {s.focusTimeMs > 0 || s.agentTimeMs > 0
                          ? ` · ${fmtDuration(s.focusTimeMs || s.agentTimeMs)}`
                          : ''}
                      </span>
                    </div>
                  </div>
                  <ChevronRight size={14} strokeWidth={1.6} style={{ color: 'var(--ink-3)', flexShrink: 0 }} />
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            {/* Session Header with Wide-Reading Toggle */}
            <div
              className="hair-b"
              style={{
                padding: '16px 24px',
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {data && (
                  <div
                    className="num"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      fontSize: 12,
                      color: 'var(--ink-2)',
                      flexWrap: 'wrap',
                    }}
                  >
                    <AgentMark agent={resolvedAgent} size={12} />
                    <span>
                      {getAgentMeta(resolvedAgent).name}
                      {resolvedHost ? ` · ${resolvedHost}` : ''}
                      {data.session.project ? ` · ${shortProject(data.session.project)}` : ''}
                    </span>
                  </div>
                )}
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, letterSpacing: '-0.015em', lineHeight: 1.35 }}>
                  {data
                    ? sessionDisplayTitle({
                        title: data.session.title,
                        firstInput: data.turns[0]?.input ?? null,
                        id: data.session.id,
                      })
                    : bi('读取对话中…', 'Loading session…')}
                </h3>
              </div>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                {data && (
                  <button
                    type="button"
                    data-testid="session-ignore-btn"
                    className={data.session.ignored ? 'mac-btn' : 'mac-btn-ghost'}
                    disabled={savingIgnore}
                    onClick={() => void handleToggleIgnore(!data.session.ignored)}
                    title={
                      data.session.ignored
                        ? bi('恢复在总览、统计与报告中显示此对话', 'Restore this session to views, stats, and reports')
                        : bi('从总览、统计与报告中隐藏此对话（不删除原文件，随时可恢复）', 'Hide from views, stats, and reports (reversible anytime)')
                    }
                    style={{
                      height: 26,
                      padding: '0 8px',
                      fontSize: 11.5,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      color: data.session.ignored ? 'var(--c-green)' : 'var(--ink-3)',
                    }}
                  >
                    {data.session.ignored ? (
                      <>
                        <Eye size={13} strokeWidth={1.6} />
                        <span>{bi('恢复显示', 'Restore')}</span>
                      </>
                    ) : (
                      <>
                        <EyeOff size={13} strokeWidth={1.6} />
                        <span>{bi('忽略此对话', 'Ignore')}</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className="mac-icon-btn desk-only"
                  onClick={toggleWide}
                  title={wide ? bi('还原抽屉宽度（620px）', 'Default width (620px)') : bi('宽屏阅读（880px）', 'Wide reading (880px)')}
                  aria-label={wide ? bi('还原宽度', 'Default width') : bi('宽屏阅读', 'Wide reading')}
                >
                  {wide ? <Minimize2 size={14} strokeWidth={1.6} /> : <Maximize2 size={14} strokeWidth={1.6} />}
                </button>
                <button type="button" className="mac-icon-btn" onClick={onClose} title={bi('关闭', 'Close')}>
                  <X size={15} strokeWidth={1.6} />
                </button>
              </div>
            </div>

            {/* Topic Reassign + Handoff Bar */}
            <div
              className="hair-b"
              style={{
                padding: '10px 24px',
                background: 'var(--subtle)',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <MacSelect
                  style={{ height: 28, maxWidth: 240, minWidth: 140 }}
                  menuMinWidth={220}
                  value={currentTopicId}
                  onChange={(val) => void handleAssign(val)}
                  ariaLabel={bi('归类到事情', 'Assign topic')}
                  options={[
                    {
                      value: '',
                      label: data?.session.topicsReviewed
                        ? bi('临时对话', 'Ad-hoc')
                        : bi('待归类', 'Unclassified'),
                    },
                    ...allTopics.map((t) => ({ value: t.id, label: topicOptionLabel(t) })),
                  ]}
                />
                <MacSelect
                  style={{ height: 28, fontSize: 12 }}
                  menuMinWidth={132}
                  disabled={!data || savingScope}
                  value={data?.session.manualScope ?? ''}
                  onChange={(val) => void handleScopeChange(val)}
                  ariaLabel={bi('工作或个人归属', 'Work or Personal scope')}
                  title={scopeOriginTitle}
                  options={[
                    {
                      value: '',
                      label:
                        data?.session.resolvedScope?.scope && data.session.resolvedScope.origin !== 'manual'
                          ? bi(
                              `自动（${data.session.resolvedScope.scope === 'personal' ? '个人' : '工作'}）`,
                              `Auto (${data.session.resolvedScope.scope === 'personal' ? 'Personal' : 'Work'})`,
                            )
                          : bi('自动', 'Auto'),
                    },
                    { value: 'work', label: bi('工作', 'Work') },
                    { value: 'personal', label: bi('个人', 'Personal') },
                  ]}
                />
                {isLockedByUser && (
                  <button
                    type="button"
                    className="manual-protect-pill"
                    disabled={unlocking}
                    onClick={() => void handleUnlockSessionLinks()}
                    title={manualBadge.tooltip}
                  >
                    <span className="manual-idle-label">{manualBadge.label}</span>
                    <span className="manual-hover-label">{manualBadge.restoreLabel}</span>
                  </button>
                )}
              </div>

              <button type="button" className="mac-btn" onClick={copyHandoff} disabled={!data}>
                <Copy size={13} strokeWidth={1.6} />
                <span>{bi('复制交接', 'Copy Handoff')}</span>
              </button>
            </div>

            {/* Read Mode Segmented Control */}
            <div
              className="hair-b"
              style={{
                padding: '9px 24px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div className="mac-seg">
                {(
                  [
                    ['human_only', bi('仅我说的', 'My Prompts')],
                    ['dialogue', bi('对话', 'Dialogue')],
                    ['full_progress', bi('含工具', 'With Tools')],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    className={`mac-seg-btn ${readMode === m ? 'on' : ''}`}
                    onClick={() => setReadMode(m)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {data && (
                <span className="num" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                  {bi(`${data.turns.length} 轮`, `${data.turns.length} ${data.turns.length === 1 ? 'turn' : 'turns'}`)}
                </span>
              )}
            </div>

            {/* Turns Reading Canvas */}
            <div
              className="thin-scroll modal-scroll-body"
              style={{
                padding: '18px 24px 32px',
                gap: 22,
              }}
            >
              {/* Quiet Session Summary & Outcome Strip (scrolls naturally with content) */}
              {(sessionSummary || (sessionOutcome && (sessionOutcome.state === 'done' || sessionOutcome.state === 'stalled'))) && (
                <div className="drawer-summary-strip">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: sessionSummary ? 4 : 0 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-3)' }}>
                      {bi('本场小结', 'Session Summary')}
                    </span>
                    {sessionOutcome?.state === 'done' && (
                      <span className="outcome-pill outcome-done" title={sessionOutcome.note || bi('已完成', 'Done')}>
                        <Check size={10.5} strokeWidth={2.2} />
                        <span>{bi('已完成', 'Done')}</span>
                      </span>
                    )}
                    {sessionOutcome?.state === 'stalled' && (
                      <span className="outcome-pill outcome-stalled" title={sessionOutcome.note || bi('已搁置', 'Stalled')}>
                        <Clock size={10.5} strokeWidth={1.8} />
                        <span>{bi('已搁置', 'Stalled')}</span>
                      </span>
                    )}
                  </div>
                  {sessionSummary && (
                    <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--ink-2)' }}>{sessionSummary}</div>
                  )}
                  {!sessionSummary && sessionOutcome?.note && (
                    <div style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--ink-2)' }}>{sessionOutcome.note}</div>
                  )}
                </div>
              )}
              {loading && !data ? (
                <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>{bi('加载对话原文中…', 'Loading transcript…')}</div>
              ) : errorMsg && !data ? (
                <div style={{ fontSize: 13.5, color: 'var(--c-rose)' }}>
                  {bi('读取对话失败：', 'Failed to load session: ')}
                  {errorMsg}
                </div>
              ) : data && data.turns.length === 0 ? (
                <div style={{ fontSize: 13.5, color: 'var(--ink-2)' }}>
                  {bi('该对话暂无可展示的回合正文。', 'No displayable turns in this session.')}
                </div>
              ) : (
                data?.turns.map((t, idx) => {
                  const isHit = highlightTurnId !== null && t.id === highlightTurnId;
                  const noText = t.input === null && !t.conclusion;
                  return (
                    <div
                      key={t.id}
                      ref={isHit ? highlightRef : null}
                      className={`${idx > 0 ? 'hair-t' : ''} ${isHit ? 'turn-hit' : ''}`}
                      style={{
                        paddingTop: idx > 0 ? 20 : 0,
                        padding: isHit ? 14 : undefined,
                        margin: isHit ? '0 -14px' : undefined,
                        borderRadius: isHit ? 10 : undefined,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 12,
                      }}
                    >
                      {/* Turn Meta Row */}
                      <div
                        className="num"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          fontSize: 12,
                          color: 'var(--ink-3)',
                        }}
                      >
                        <span>
                          {bi(`第 ${idx + 1} 轮`, `Turn ${idx + 1}`)} · {fmtMonthDay(t.startedAt)} {formatLocalTime(t.startedAt)}
                          {!t.own ? bi(' · 继承自源会话', ' · inherited') : ''}
                        </span>
                        {t.status === 'interrupted' && (
                          <span style={{ color: 'var(--c-amber)' }}>{bi('中途中断', 'Interrupted')}</span>
                        )}
                        {t.status === 'failed' && (
                          <span style={{ color: 'var(--c-rose)' }}>{bi('执行失败', 'Failed')}</span>
                        )}
                      </div>

                      {noText ? (
                        <div style={{ fontSize: 13, color: 'var(--ink-3)' }}>
                          {bi('该项目已设为仅统计，正文未落库。', 'Stats-only project: text is not stored.')}
                        </div>
                      ) : (
                        <>
                          {/* User Prompt Box */}
                          {t.input && (
                            <div className="drawer-user-box">
                              <div className="drawer-role-row">
                                <span style={{ fontWeight: 600, color: 'var(--ink-2)' }}>{bi('我', 'Me')}</span>
                                {t.input.length > 180 && (
                                  <span className="num" style={{ color: 'var(--ink-3)' }}>
                                    {bi(`${t.input.length.toLocaleString()} 字`, `${t.input.length.toLocaleString()} chars`)}
                                  </span>
                                )}
                              </div>
                              <CollapsibleMarkdown
                                text={t.input}
                                maxHeight={168}
                                surface="subtle"
                                defaultExpanded={isHit}
                                expandLabel={bi('展开全文', 'Show full prompt')}
                              />
                            </div>
                          )}

                          {/* Compact Collapsible Tool Calls */}
                          {readMode === 'full_progress' && t.tools && t.tools.calls.length > 0 && (
                            <CollapsibleToolCalls tools={t.tools} />
                          )}

                          {/* AI Reply Area */}
                          {readMode !== 'human_only' && t.conclusion && (
                            <div className="drawer-ai-box">
                              <div className="drawer-role-row">
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--ink-2)', fontWeight: 500 }}>
                                  <AgentMark agent={resolvedAgent} size={11.5} />
                                  <span>{getAgentMeta(resolvedAgent).name}</span>
                                </span>
                              </div>
                              <CollapsibleMarkdown
                                text={t.conclusion}
                                maxHeight={420}
                                surface="canvas"
                                defaultExpanded={isHit}
                                expandLabel={bi('展开完整回复', 'Expand reply')}
                              />
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
              )}

              {data?.nextTurnId && (
                <button type="button" className="mac-btn" onClick={() => void loadMore()} disabled={loadingMore}>
                  {loadingMore ? bi('加载中…', 'Loading…') : bi('加载更多回合', 'Load more turns')}
                </button>
              )}
            </div>
          </>
        )}
      </aside>
    </>
  );
}
