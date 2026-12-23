import { useCallback, useEffect, useRef, useState } from 'react';
import { Moon, PanelLeft, Search, Sun } from 'lucide-react';
import { api, formatLocalDate } from './api.ts';
import type {
  CliRunnerId,
  InsightItem,
  OverviewResponse,
  PromptPlugin,
  RunBatchMode,
  RunnerJob,
  ScopeFilter,
  StopMode,
  SyncProgressState,
  SyncTaskState,
  Topic,
  TopicTreeNode,
  UpdateStatusResponse,
} from './api.ts';
import { AboutMePage } from './components/AboutMePage.tsx';
import { CommandSearch } from './components/CommandSearch.tsx';
import { DailyPlanDrawer, findTodayDailyPlan } from './components/DailyPlanDrawer.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { JobDock } from './components/JobDock.tsx';
import { ReportsPage } from './components/ReportsPage.tsx';
import { ReviewPage } from './components/ReviewPage.tsx';
import type { ReviewTab } from './components/ReviewPage.tsx';
import { RunConfirmModal } from './components/RunConfirmModal.tsx';
import type { RunRequest } from './components/RunConfirmModal.tsx';
import { SessionDrawer } from './components/SessionDrawer.tsx';
import type { DrawerState } from './components/SessionDrawer.tsx';
import { SettingsModal } from './components/SettingsModal.tsx';
import { ShareCardModal } from './components/ShareCardModal.tsx';
import type { ShareCardPeriod } from './components/ShareCardModal.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import type { SpaceRoute } from './components/Sidebar.tsx';
import { TodayPage } from './components/TodayPage.tsx';
import { TopicDetailPage } from './components/TopicDetailPage.tsx';
import { TopicsOverviewPage } from './components/TopicsOverviewPage.tsx';
import { UpdateModal } from './components/UpdateModal.tsx';
import { useI18n } from './i18n.ts';
import { IS_STATIC_DEMO, currentBrowserUrl, formatBrowserUrl, readLocationState } from './router.ts';
import type { UrlState } from './router.ts';

const THEME_KEY = 'idid_theme_v1';
const SIDEBAR_KEY = 'idid_sidebar_collapsed_v1';
const GAP_KEY = 'idid_focus_gap_v1';
const WORK_SCOPE_KEY = 'idid_work_scope_v1';

function loadWorkScope(): ScopeFilter {
  try {
    const saved = localStorage.getItem(WORK_SCOPE_KEY);
    if (saved === 'work' || saved === 'personal' || saved === 'all') return saved;
  } catch {
    // ignore
  }
  return 'all';
}

function loadTheme(): 'light' | 'dark' {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // ignore
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function loadSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

function loadGap(): number {
  try {
    const v = Number(localStorage.getItem(GAP_KEY));
    if (v === 5 || v === 10 || v === 20) return v;
  } catch {
    // ignore
  }
  return 10;
}

export function App() {
  const { lang, bi } = useI18n();
  const initialUrlRef = useRef<UrlState | null>(null);
  if (initialUrlRef.current === null) {
    initialUrlRef.current = readLocationState();
  }
  const init = initialUrlRef.current;

  const [theme, setTheme] = useState<'light' | 'dark'>(loadTheme);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(loadSidebarCollapsed);
  const [sideDrawerOpen, setSideDrawerOpen] = useState(false);
  const [gap, setGap] = useState<number>(loadGap);
  const [workScope, setWorkScope] = useState<ScopeFilter>(loadWorkScope);
  const [hasScopeConfig, setHasScopeConfig] = useState<boolean>(false);

  const [route, setRoute] = useState<SpaceRoute>(init.route);
  const [reviewTab, setReviewTab] = useState<ReviewTab>(init.reviewTab);
  const [reviewAnchorMs, setReviewAnchorMs] = useState<number>(init.reviewAnchorMs);
  const [reviewGroupBy, setReviewGroupBy] = useState<'topic' | 'repo'>('topic');
  const [reviewGroupByPinned, setReviewGroupByPinned] = useState(false);
  const [agentFilter, setAgentFilter] = useState<string>(init.agentFilter);
  const [activeTopicId, setActiveTopicId] = useState<string | null>(init.topicId);

  const [topics, setTopics] = useState<TopicTreeNode[]>([]);
  const [flatTopics, setFlatTopics] = useState<Topic[]>([]);
  const [plugins, setPlugins] = useState<PromptPlugin[]>([]);
  const [unclassifiedCount, setUnclassifiedCount] = useState(0);

  const [jobs, setJobs] = useState<RunnerJob[]>([]);
  const [demoMode, setDemoMode] = useState(false);
  const [desktopFromServer, setDesktopFromServer] = useState(false);
  const [totalSessions, setTotalSessions] = useState<number | null>(null);
  const [classifiedSessions, setClassifiedSessions] = useState<number | null>(null);
  const [syncState, setSyncState] = useState<SyncProgressState | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const lastSyncAtRef = useRef<number | null>(null);
  const lastVisibilityCheckRef = useRef(0);
  const [syncTask, setSyncTask] = useState<SyncTaskState | null>(null);
  const [pendingRun, setPendingRun] = useState<RunRequest | null>(null);
  const [drawer, setDrawer] = useState<DrawerState>(() =>
    init.sessionId
      ? { kind: 'session', sessionId: init.sessionId, highlightTurnId: init.highlightTurnId }
      : null,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dailyPlanOpen, setDailyPlanOpen] = useState(false);
  const [todayPlan, setTodayPlan] = useState<InsightItem | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusResponse | null>(null);
  const updateCheckedRef = useRef(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shareState, setShareState] = useState<{
    open: boolean;
    overview: OverviewResponse | null;
    period: ShareCardPeriod;
    anchorMs: number;
    label: string;
  }>({
    open: false,
    overview: null,
    period: 'week',
    anchorMs: Date.now(),
    label: '',
  });

  const [refreshKey, setRefreshKey] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const lastForegroundSyncRef = useRef<number>(Date.now());
  const eventSourcesRef = useRef<Map<string, EventSource>>(new Map());
  const lastBatchSigRef = useRef<Map<string, string>>(new Map());

  // Keep latest URL-backed state in a ref for atomic History API transitions
  const navRef = useRef<UrlState>({
    route,
    topicId: activeTopicId,
    reviewTab,
    reviewAnchorMs,
    agentFilter,
    sessionId: drawer?.kind === 'session' ? drawer.sessionId : null,
    highlightTurnId: drawer?.kind === 'session' ? drawer.highlightTurnId : null,
  });
  navRef.current = {
    route,
    topicId: activeTopicId,
    reviewTab,
    reviewAnchorMs,
    agentFilter,
    sessionId: drawer?.kind === 'session' ? drawer.sessionId : null,
    highlightTurnId: drawer?.kind === 'session' ? drawer.highlightTurnId : null,
  };

  const applyUrlState = useCallback((next: UrlState) => {
    setRoute(next.route);
    setActiveTopicId(next.topicId);
    setReviewTab(next.reviewTab);
    setReviewAnchorMs(next.reviewAnchorMs);
    setAgentFilter(next.agentFilter);
    setDrawer(
      next.sessionId
        ? { kind: 'session', sessionId: next.sessionId, highlightTurnId: next.highlightTurnId }
        : null,
    );
  }, []);

  const navigate = useCallback(
    (
      patch: Partial<UrlState>,
      opts: { replace?: boolean; modal?: 'session' } = {},
    ) => {
      const next: UrlState = { ...navRef.current, ...patch };
      if (next.route !== 'topic') next.topicId = null;
      if (!next.sessionId) next.highlightTurnId = null;
      navRef.current = next;
      applyUrlState(next);

      const targetUrl = formatBrowserUrl(next);
      const currentUrl = currentBrowserUrl();
      if (targetUrl !== currentUrl) {
        const histState = opts.modal ? { ididModal: opts.modal } : { ididNav: true };
        if (opts.replace) {
          window.history.replaceState(histState, '', targetUrl);
        } else {
          window.history.pushState(histState, '', targetUrl);
        }
      }
    },
    [applyUrlState],
  );

  const openSession = useCallback(
    (sessionId: string, highlightTurnId: string | null = null) => {
      navigate({ sessionId, highlightTurnId }, { modal: 'session' });
    },
    [navigate],
  );

  const closeDrawer = useCallback(() => {
    const curSession = navRef.current.sessionId;
    if (!curSession) {
      setDrawer(null);
      return;
    }
    const st = window.history.state as { ididModal?: string } | null;
    if (st?.ididModal === 'session') {
      window.history.back();
    } else {
      navigate({ sessionId: null, highlightTurnId: null }, { replace: true });
    }
  }, [navigate]);

  // Normalize bare "/" (or empty hash in static demo) to "/today" on initial mount and sync on Back / Forward
  useEffect(() => {
    if (IS_STATIC_DEMO) {
      if (!window.location.hash || window.location.hash === '#' || window.location.hash === '#/') {
        window.history.replaceState(window.history.state, '', formatBrowserUrl(navRef.current));
      }
    } else if (window.location.pathname === '/' || window.location.pathname === '') {
      window.history.replaceState(window.history.state, '', formatBrowserUrl(navRef.current));
    }
    const onPop = () => {
      const parsed = readLocationState();
      navRef.current = parsed;
      applyUrlState(parsed);
      setSearchOpen(false);
      setPendingRun(null);
      setSettingsOpen(false);
      setDailyPlanOpen(false);
      setSideDrawerOpen(false);
    };
    window.addEventListener('popstate', onPop);
    if (IS_STATIC_DEMO) window.addEventListener('hashchange', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (IS_STATIC_DEMO) window.removeEventListener('hashchange', onPop);
    };
  }, [applyUrlState]);

  const showToast = useCallback((msg: string) => setToast(msg), []);
  const bump = useCallback(() => setRefreshKey((k) => k + 1), []);
  const demoReadOnlyMsg = useCallback(
    () =>
      bi(
        'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
        'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
      ),
    [bi],
  );
  const guardDemoWrite = useCallback((): boolean => {
    if (!demoMode) return false;
    showToast(demoReadOnlyMsg());
    return true;
  }, [demoMode, demoReadOnlyMsg, showToast]);
  const requestRun = useCallback(
    (req: RunRequest) => {
      if (guardDemoWrite()) return;
      setPendingRun(req);
    },
    [guardDemoWrite],
  );

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'light' ? 'dark' : 'light';
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const setCollapsedPersist = useCallback((next: boolean) => {
    setSidebarCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0');
    } catch {
      // ignore
    }
  }, []);

  const updateGap = useCallback((next: number) => {
    setGap(next);
    try {
      localStorage.setItem(GAP_KEY, String(next));
    } catch {
      // ignore
    }
  }, []);

  const updateWorkScope = useCallback((next: ScopeFilter) => {
    setWorkScope(next);
    try {
      localStorage.setItem(WORK_SCOPE_KEY, next);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // Load shared shell data
  const loadShellData = useCallback(async () => {
    try {
      const [topicRes, plugRes, unclassRes, runnersRes, planRes] = await Promise.all([
        api.topics(workScope, { lite: true }),
        api.plugins(),
        api.unclassified({ days: 7, limit: 1 }),
        api.runners(),
        api.insights('daily-plan', undefined, workScope).catch(() => ({ insights: [] as InsightItem[] })),
      ]);
      setTopics(topicRes.roots);
      setFlatTopics(topicRes.flat);
      setPlugins(plugRes.plugins);
      setUnclassifiedCount(unclassRes.total);
      setTodayPlan(findTodayDailyPlan(planRes.insights));
      setDemoMode(Boolean(runnersRes.demoMode));
      if (runnersRes.desktop !== undefined) setDesktopFromServer(Boolean(runnersRes.desktop));
      if (!runnersRes.demoMode && !updateCheckedRef.current) {
        updateCheckedRef.current = true;
        api
          .updateStatus(false)
          .then((st) => setUpdateStatus(st))
          .catch(() => {
            // silent failure when offline
          });
      }
      const scopeEnabled = Boolean(runnersRes.hasScopeConfig);
      setHasScopeConfig(scopeEnabled);
      if (!scopeEnabled && workScope !== 'all') {
        updateWorkScope('all');
      }
      if (typeof runnersRes.totalSessions === 'number') setTotalSessions(runnersRes.totalSessions);
      if (typeof runnersRes.classifiedSessions === 'number') setClassifiedSessions(runnersRes.classifiedSessions);
      if (runnersRes.syncState) setSyncState(runnersRes.syncState);
      const latestSync = Math.max(
        runnersRes.schedule?.lastLocalSyncAt ?? 0,
        runnersRes.schedule?.lastRemoteSyncAt ?? 0,
      );
      if (latestSync > 0) {
        setLastSyncAt((prev) => {
          const next = prev && prev > latestSync ? prev : latestSync;
          lastSyncAtRef.current = next;
          return next;
        });
      }
      const runningFromServer = runnersRes.jobs.filter((j) => j.status === 'running');
      if (runningFromServer.length > 0) {
        setJobs((prev) => {
          const map = new Map(prev.map((j) => [j.id, j]));
          for (const j of runningFromServer) map.set(j.id, j);
          return [...map.values()].sort((a, b) => b.startedAt - a.startedAt);
        });
      }
    } catch {
      // handled on active pages
    }
  }, [workScope, updateWorkScope]);

  useEffect(() => {
    void loadShellData();
  }, [loadShellData, refreshKey]);

  const isDesktop = desktopFromServer || Boolean(updateStatus?.installKind && updateStatus.installKind !== 'cli');

  // Tauri 2 WebView silently blocks target="_blank" windows; route external http(s) links through the local server.
  useEffect(() => {
    if (!isDesktop || demoMode) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const target = e.target as Element | null;
      const anchor = target?.closest?.('a[href][target="_blank"]') as HTMLAnchorElement | null;
      if (!anchor) return;
      let parsed: URL;
      try {
        parsed = new URL(anchor.href, window.location.href);
      } catch {
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      e.preventDefault();
      void api.openUrl(parsed.toString()).catch((err: Error) => {
        showToast(bi(`打开链接失败：${err.message}`, `Failed to open link: ${err.message}`));
      });
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [isDesktop, demoMode, showToast, bi]);

  // In Demo mode, switching UI language immediately switches EN/ZH demo datasets
  const prevDemoLangRef = useRef(lang);
  useEffect(() => {
    if (prevDemoLangRef.current !== lang) {
      prevDemoLangRef.current = lang;
      if (demoMode) setRefreshKey((k) => k + 1);
    }
  }, [lang, demoMode]);

  useEffect(() => {
    lastSyncAtRef.current = lastSyncAt;
  }, [lastSyncAt]);

  // Re-align with background sync when returning to the window/tab (throttled to 30s).
  useEffect(() => {
    if (demoMode) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastVisibilityCheckRef.current < 30_000) return;
      lastVisibilityCheckRef.current = now;
      api
        .runners()
        .then((res) => {
          if (typeof res.totalSessions === 'number') setTotalSessions(res.totalSessions);
          if (typeof res.classifiedSessions === 'number') setClassifiedSessions(res.classifiedSessions);
          if (res.syncState) setSyncState(res.syncState);
          if (res.syncState?.running) return;
          const latest = Math.max(
            res.schedule?.lastLocalSyncAt ?? 0,
            res.schedule?.lastRemoteSyncAt ?? 0,
            res.syncState?.finishedAt ?? 0,
          );
          if (latest > (lastSyncAtRef.current ?? 0)) {
            lastSyncAtRef.current = latest;
            setLastSyncAt(latest);
            setRefreshKey((k) => k + 1);
          }
        })
        .catch(() => {
          // ignore transient visibility probe failure
        });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [demoMode]);

  // Live sync progress polling: poll every 1s whenever initial local sync, startup sync,
  // background scheduled sync, or manual/SSH sync is running, and refresh the active view on completion.
  const anySyncRunning = Boolean(syncTask?.status === 'running' || syncState?.running);
  const initialSyncDoneCountRef = useRef(0);
  const wasServerSyncRunningRef = useRef(false);
  useEffect(() => {
    if (!anySyncRunning) return;
    initialSyncDoneCountRef.current = syncState?.agentsDone.length ?? 0;
    wasServerSyncRunningRef.current = Boolean(syncState?.running);
    const pollOnce = () => {
      api
        .runners()
        .then((res) => {
          if (typeof res.totalSessions === 'number') setTotalSessions(res.totalSessions);
          if (typeof res.classifiedSessions === 'number') setClassifiedSessions(res.classifiedSessions);
          const nextSync = res.syncState;
          if (nextSync) {
            setSyncState(nextSync);
            setSyncTask((prev) => {
              if (!prev || prev.status !== 'running') return prev;
              return {
                ...prev,
                currentHost: nextSync.currentHost ?? prev.currentHost ?? null,
                currentAgent: nextSync.currentAgent ?? null,
                logs: nextSync.logs && nextSync.logs.length > 0 ? nextSync.logs : prev.logs,
              };
            });
            if (nextSync.running) {
              wasServerSyncRunningRef.current = true;
              if (nextSync.initial) {
                const nextDone = nextSync.agentsDone.length;
                if (nextDone > initialSyncDoneCountRef.current) {
                  initialSyncDoneCountRef.current = nextDone;
                  setRefreshKey((k) => k + 1);
                }
              }
            } else if (wasServerSyncRunningRef.current) {
              wasServerSyncRunningRef.current = false;
              const finishedAt = Math.max(
                res.schedule?.lastLocalSyncAt ?? 0,
                res.schedule?.lastRemoteSyncAt ?? 0,
                nextSync.finishedAt ?? 0,
              );
              if (finishedAt > 0) {
                setLastSyncAt((prev) => {
                  const next = prev && prev > finishedAt ? prev : finishedAt;
                  lastSyncAtRef.current = next;
                  return next;
                });
              }
              setRefreshKey((k) => k + 1);
            }
          }
        })
        .catch(() => {
          // ignore transient poll failure
        });
    };
    const timer = setInterval(pollOnce, 1000);
    return () => clearInterval(timer);
  }, [anySyncRunning]);

  // Per-job SSE subscriptions for concurrent CLI runner jobs (up to 4)
  const runningJobIdsKey = jobs
    .filter((j) => j.status === 'running')
    .map((j) => j.id)
    .sort()
    .join(',');

  useEffect(() => {
    const runningIds = new Set(runningJobIdsKey ? runningJobIdsKey.split(',') : []);
    const activeMap = eventSourcesRef.current;

    for (const [jid, es] of activeMap.entries()) {
      if (!runningIds.has(jid)) {
        es.close();
        activeMap.delete(jid);
      }
    }

    for (const jid of runningIds) {
      if (activeMap.has(jid)) continue;
      const es = new EventSource(`/api/jobs/${encodeURIComponent(jid)}/events`);
      activeMap.set(jid, es);

      es.onmessage = (ev) => {
        try {
          const next = JSON.parse(ev.data) as RunnerJob;
          setJobs((prev) => {
            const exists = prev.some((j) => j.id === next.id);
            return exists ? prev.map((j) => (j.id === next.id ? next : j)) : [next, ...prev];
          });
          const batchSig = `${next.id}:${next.batchIndex}:${next.runIds.length}`;
          if (lastBatchSigRef.current.get(next.id) !== batchSig && next.runIds.length > 0) {
            lastBatchSigRef.current.set(next.id, batchSig);
            bump();
          }
          if (next.status !== 'running') {
            es.close();
            activeMap.delete(next.id);
            bump();
            if (next.status === 'completed') {
              showToast(next.summary?.message ?? bi(`已完成「${next.pluginName}」`, `Completed "${next.pluginName}"`));
            } else if (next.status === 'stopped') {
              showToast(next.phase || bi(`已停止「${next.pluginName}」`, `Stopped "${next.pluginName}"`));
            } else if (next.status === 'failed') {
              showToast(bi(`执行失败：${next.error ?? next.phase}`, `Failed: ${next.error ?? next.phase}`));
            }
          }
        } catch {
          // ignore malformed event
        }
      };
      es.onerror = () => {
        es.close();
        activeMap.delete(jid);
      };
    }
  }, [runningJobIdsKey, bump, showToast, bi]);

  useEffect(() => {
    return () => {
      for (const es of eventSourcesRef.current.values()) es.close();
      eventSourcesRef.current.clear();
    };
  }, []);

  // Silent foreground local sync when returning after > 2 minutes
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastForegroundSyncRef.current < 120_000) return;
      lastForegroundSyncRef.current = now;
      api
        .sync({ scope: 'local', ifStaleSeconds: 120 })
        .then((res) => {
          if (!res.skipped) bump();
        })
        .catch(() => {});
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [bump]);

  // Global keyboard shortcuts: Cmd+K (Spotlight), Cmd+\ (Toggle Desktop Sidebar), Esc (Close Overlays)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((prev) => {
          const next = !prev;
          try {
            localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0');
          } catch {
            // ignore
          }
          return next;
        });
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setPendingRun(null);
        setSettingsOpen(false);
        setDailyPlanOpen(false);
        setUpdateModalOpen((prev) => (prev && updateStatus?.progress.stage === 'applying' ? true : false));
        setShareState((s) => ({ ...s, open: false }));
        setSideDrawerOpen(false);
        closeDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeDrawer, updateStatus?.progress.stage]);

  const handleCreateTopic = async (name: string, parentId: string | null) => {
    if (guardDemoWrite()) return;
    try {
      const res = await api.createTopic({
        name,
        parentId,
        ...(!parentId && workScope !== 'all' ? { scope: workScope } : {}),
      });
      bump();
      navigate({ route: 'topic', topicId: res.topic.id, sessionId: null, highlightTurnId: null });
      showToast(bi(`已新建「${res.topic.name}」`, `Created "${res.topic.name}"`));
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleAssignTopic = async (sessionId: string, topicId: string | null) => {
    if (guardDemoWrite()) return;
    try {
      await api.assignSessionTopic(sessionId, topicId, bi('Web 手动调整', 'Manual update in Web'));
      bump();
      showToast(topicId ? bi('已更新归属', 'Topic updated') : bi('已移出事情', 'Removed from topic'));
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleConfirmCli = async (
    pluginId: string | string[],
    cli: CliRunnerId,
    opts: {
      from?: string;
      to?: string;
      topicId?: string;
      topicName?: string;
      force?: boolean;
      scope?: ScopeFilter;
      model?: string | null;
      effort?: string | null;
      mode?: RunBatchMode;
      batchSize?: number;
    },
  ) => {
    if (guardDemoWrite()) return;
    const ids = Array.isArray(pluginId) ? pluginId : [pluginId];
    const started: RunnerJob[] = [];
    const errors: string[] = [];
    for (const pid of ids) {
      try {
        const res = await api.executePlugin(pid, { ...opts, cli, lang });
        lastBatchSigRef.current.delete(res.job.id);
        started.push(res.job);
      } catch (err) {
        errors.push((err as Error).message);
      }
    }
    if (started.length > 0) {
      setJobs((prev) => {
        const startedIds = new Set(started.map((j) => j.id));
        return [...started, ...prev.filter((j) => !startedIds.has(j.id))];
      });
      if (ids.length > 1) {
        showToast(
          errors.length > 0
            ? bi(`已并行启动 ${started.length} 个洞察视角（${errors.length} 个跳过）`, `Started ${started.length} insight perspectives (${errors.length} skipped)`)
            : bi(`已并行启动全部 ${started.length} 个洞察视角`, `Started all ${started.length} insight perspectives in parallel`),
        );
      }
    } else if (errors.length > 0) {
      showToast(errors[0]!);
    }
  };

  const handleConfirmCopy = async (
    pluginId: string,
    opts: { from?: string; to?: string; topicId?: string; topicName?: string; force?: boolean; scope?: ScopeFilter },
  ) => {
    try {
      const res = await api.runPlugin(pluginId, { ...opts, lang });
      await navigator.clipboard.writeText(res.prompt);
      showToast(bi(`已复制「${res.name}」的 MCP 指令`, `Copied MCP prompt for "${res.name}"`));
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleStopJob = async (jobId: string, mode: StopMode) => {
    if (guardDemoWrite()) return;
    try {
      const res = await api.stopJob(jobId, mode);
      setJobs((prev) => prev.map((j) => (j.id === jobId ? res.job : j)));
      if (mode === 'graceful') {
        showToast(bi('将在当前批次完成后停止', 'Will stop after current batch'));
      } else {
        bump();
        showToast(res.job.phase || bi('已强制终止当前任务', 'Stopped task'));
      }
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleTriggerSync = useCallback(async () => {
    if (guardDemoWrite()) return;
    if (syncTask?.status === 'running') return;
    const id = `sync-${Date.now()}`;
    const startedAt = Date.now();
    setSyncTask({
      id,
      status: 'running',
      startedAt,
      endedAt: null,
      addedSessions: 0,
      durationMs: 0,
      currentHost: null,
      currentAgent: null,
      logs: [bi('正在同步本机与远程主机的新增对话…', 'Syncing local and remote sessions…')],
      error: null,
    });
    try {
      const res = await api.sync({});
      const doneAt = Date.now();
      setLastSyncAt(doneAt);
      setSyncTask({
        id,
        status: 'completed',
        startedAt,
        endedAt: doneAt,
        addedSessions: res.addedSessions ?? 0,
        durationMs: res.durationMs,
        currentHost: null,
        currentAgent: null,
        logs: res.logs.length > 0 ? res.logs : [bi('同步完成', 'Sync completed')],
        error: null,
      });
      bump();
    } catch (err) {
      setSyncTask((prev) => ({
        id,
        status: 'failed',
        startedAt,
        endedAt: Date.now(),
        addedSessions: 0,
        durationMs: Date.now() - startedAt,
        currentHost: null,
        currentAgent: null,
        logs: prev?.logs.length ? prev.logs : [bi('正在同步本机与远程主机的新增对话…', 'Syncing local and remote sessions…')],
        error: (err as Error).message,
      }));
    }
  }, [guardDemoWrite, syncTask?.status, bump, bi]);

  const handleGroupByChange = useCallback((next: 'topic' | 'repo', manual = false) => {
    setReviewGroupBy(next);
    if (manual) setReviewGroupByPinned(true);
  }, []);

  const handleDismissSync = useCallback(() => {
    setSyncTask(null);
  }, []);

  const handleDismissJob = useCallback((jobId: string) => {
    setJobs((prev) => prev.filter((j) => j.id !== jobId));
  }, []);

  const handleUndoJob = async (jobId: string) => {
    if (guardDemoWrite()) return;
    try {
      const res = await api.undoJob(jobId);
      setJobs((prev) => prev.map((j) => (j.id === jobId ? res.job : j)));
      bump();
      showToast(
        bi(
          `已撤销（归属 ${res.topicLinks} · 小结 ${res.annotations} · 报告 ${res.insights}）`,
          `Undone (links ${res.topicLinks} · notes ${res.annotations} · reports ${res.insights})`,
        ),
      );
    } catch (err) {
      showToast(bi(`撤销失败：${(err as Error).message}`, `Undo failed: ${(err as Error).message}`));
    }
  };

  const goAgentReview = (agent: string) => {
    navigate({ route: 'review', reviewTab: 'week', agentFilter: agent, sessionId: null, highlightTurnId: null });
  };

  const goDayInReview = (ymd: string) => {
    const [y, m, d] = ymd.split('-').map(Number);
    if (y && m && d) {
      navigate({
        route: 'review',
        reviewTab: 'day',
        reviewAnchorMs: new Date(y, m - 1, d, 12, 0, 0).getTime(),
        sessionId: null,
        highlightTurnId: null,
      });
    }
  };

  const runningJobs = jobs.filter((j) => j.status === 'running');
  const currentTitle =
    route === 'today'
      ? bi('今天', 'Today')
      : route === 'review'
        ? bi('日历', 'Calendar')
        : route === 'reports'
          ? bi('报告', 'Reports')
          : route === 'me'
            ? bi('洞察', 'Insights')
            : (flatTopics.find((t) => t.id === activeTopicId)?.name ?? bi('事情', 'Topic'));

  const sidebarProps = {
    route,
    activeTopicId,
    topics,
    unclassifiedCount,
    theme,
    demoMode,
    updateStatus,
    onGo: (next: SpaceRoute) => {
      navigate({
        route: next,
        topicId: next === 'topic' ? activeTopicId : null,
        sessionId: null,
        highlightTurnId: null,
      });
    },
    onSelectTopic: (id: string) => {
      navigate({ route: 'topic', topicId: id, sessionId: null, highlightTurnId: null });
    },
    onOpenSearch: () => setSearchOpen(true),
    onOpenSettings: () => setSettingsOpen(true),
    onOpenUpdate: () => setUpdateModalOpen(true),
    onToggleTheme: toggleTheme,
    onCreateTopic: handleCreateTopic,
    onDemoWriteBlocked: () => showToast(demoReadOnlyMsg()),
    onRequestConsolidate: () => requestRun({ pluginId: 'topic-consolidate' }),
    onDropSessionToTopic: (sid: string, tid: string) => void handleAssignTopic(sid, tid),
  };

  return (
    <div className={`mac-shell ${theme === 'light' ? 'mac-light' : 'mac-dark'}`}>
      {/* Desktop Sticky Sidebar (hidden when actively collapsed) */}
      {!sidebarCollapsed && (
        <aside className="desk-side">
          <Sidebar {...sidebarProps} onCollapseDesktop={() => setCollapsedPersist(true)} />
        </aside>
      )}

      {/* Narrow-Screen Slide-Over Navigation Drawer */}
      {sideDrawerOpen && (
        <>
          <div className="drawer-mask" onClick={() => setSideDrawerOpen(false)} />
          <aside className="side-drawer-panel">
            <Sidebar {...sidebarProps} isDrawer onCloseDrawer={() => setSideDrawerOpen(false)} />
          </aside>
        </>
      )}

      {/* Desktop Fixed Top-Left Sidebar Expand Button (when collapsed) */}
      {sidebarCollapsed && (
        <button
          type="button"
          className="desk-sidebar-expand"
          onClick={() => setCollapsedPersist(false)}
          title={bi('展开侧边栏 (⌘\\)', 'Expand Sidebar (⌘\\)')}
          aria-label={bi('展开侧边栏', 'Expand Sidebar')}
        >
          <PanelLeft size={16} strokeWidth={1.6} />
        </button>
      )}

      {/* Main Column (independent scroll container on desktop) */}
      <div className={`mac-main-col thin-scroll ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        {/* Narrow-Screen 46px Single-Line Header */}
        <header className="narrow-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <button
              type="button"
              className="mac-icon-btn"
              onClick={() => setSideDrawerOpen(true)}
              title={bi('打开导航', 'Open navigation')}
            >
              <PanelLeft size={16} strokeWidth={1.6} />
            </button>
            <span className="truncate" style={{ fontSize: 14.5, fontWeight: 600 }}>
              {currentTitle}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className="mac-icon-btn"
              onClick={() => setSearchOpen(true)}
              title={bi('查找（⌘K）', 'Search (⌘K)')}
            >
              <Search size={15} strokeWidth={1.6} />
            </button>
            <button
              type="button"
              className="mac-icon-btn"
              onClick={toggleTheme}
              title={bi('切换深浅色', 'Toggle appearance')}
            >
              {theme === 'light' ? <Moon size={15} strokeWidth={1.6} /> : <Sun size={15} strokeWidth={1.6} />}
            </button>
          </div>
        </header>

        {/* Active Space View */}
        <main className="mac-main">
          {route === 'today' && (
            <TodayPage
              gap={gap}
              workScope={workScope}
              refreshKey={refreshKey}
              flatTopics={flatTopics}
              demoMode={demoMode}
              totalSessions={totalSessions}
              classifiedSessions={classifiedSessions}
              syncState={syncState}
              todayPlan={todayPlan}
              onOpenDailyPlan={() => setDailyPlanOpen(true)}
              onOpenTopics={() => navigate({ route: 'topics', sessionId: null, highlightTurnId: null })}
              onSyncNow={() => void handleTriggerSync()}
              onOpenSettings={() => setSettingsOpen(true)}
              onOpenCalendar={() => navigate({ route: 'review', sessionId: null, highlightTurnId: null })}
              onOpenReports={() => navigate({ route: 'reports', sessionId: null, highlightTurnId: null })}
              onOpenInsights={() => navigate({ route: 'me', sessionId: null, highlightTurnId: null })}
              onOpenSession={(sid) => openSession(sid, null)}
              onSelectTopic={(tid) => {
                navigate({ route: 'topic', topicId: tid, sessionId: null, highlightTurnId: null });
              }}
              onOpenReviewYesterday={() => {
                navigate({
                  route: 'review',
                  reviewTab: 'day',
                  reviewAnchorMs: Date.now() - 86_400_000,
                  sessionId: null,
                  highlightTurnId: null,
                });
              }}
              onOpenWeekInReview={() => {
                navigate({
                  route: 'review',
                  reviewTab: 'week',
                  reviewAnchorMs: Date.now(),
                  sessionId: null,
                  highlightTurnId: null,
                });
              }}
              onFilterAgentInReview={goAgentReview}
              onRequestClassify={(opts) => requestRun({ pluginId: 'auto-classify', ...opts })}
              onRequestProgress={(opts) => requestRun({ pluginId: 'topic-progress', ...opts })}
              onTopicChanged={bump}
              onToast={showToast}
            />
          )}

          {route === 'review' && (
            <ReviewPage
              tab={reviewTab}
              anchorMs={reviewAnchorMs}
              groupBy={reviewGroupBy}
              groupByPinned={reviewGroupByPinned}
              agentFilter={agentFilter}
              workScope={workScope}
              gap={gap}
              refreshKey={refreshKey}
              onTabChange={(nextTab) => navigate({ route: 'review', reviewTab: nextTab, sessionId: null, highlightTurnId: null })}
              onAnchorChange={(ms) => navigate({ route: 'review', reviewAnchorMs: ms, sessionId: null, highlightTurnId: null })}
              onJumpToDay={(ms) =>
                navigate({ route: 'review', reviewTab: 'day', reviewAnchorMs: ms, sessionId: null, highlightTurnId: null })
              }
              onGroupByChange={handleGroupByChange}
              onAgentFilterChange={(ag) => navigate({ route: 'review', agentFilter: ag, sessionId: null, highlightTurnId: null })}
              onOpenSession={(sid, turnId) => openSession(sid, turnId ?? null)}
              onOpenCrowdedDay={(title, items) => setDrawer({ kind: 'daylist', title, items })}
              onSelectTopic={(tid) => {
                navigate({ route: 'topic', topicId: tid, sessionId: null, highlightTurnId: null });
              }}
              onAssignTopic={handleAssignTopic}
              onOpenShareCard={(ov, label, period = 'week', anchor = reviewAnchorMs) =>
                setShareState({ open: true, overview: ov, period, anchorMs: anchor, label })
              }
              onRequestClassify={(opts) => requestRun({ pluginId: 'auto-classify', ...opts })}
              onToast={showToast}
            />
          )}

          {route === 'reports' && (
            <ReportsPage
              refreshKey={refreshKey}
              gap={gap}
              workScope={workScope}
              demoMode={demoMode}
              defaultPreset={
                reviewTab === 'day' ? 'today' : reviewTab === 'month' ? 'this_month' : 'this_week'
              }
              onOpenSession={(sid, turnId) => openSession(sid, turnId ?? null)}
              onRequestReport={(opts) => requestRun({ pluginId: 'weekly-report', ...opts })}
              onToast={showToast}
            />
          )}

          {route === 'me' && (
            <AboutMePage
              gap={gap}
              workScope={workScope}
              refreshKey={refreshKey}
              onFilterAgentInReview={goAgentReview}
              onJumpDayInReview={goDayInReview}
              onOpenSession={(sid, turnId) => openSession(sid, turnId ?? null)}
              onRequestMirror={(opts) =>
                requestRun({
                  pluginId: opts.pluginId,
                  from: opts.from,
                  to: opts.to,
                  rangeLabel: opts.rangeLabel,
                  initialInsightRange: opts.initialInsightRange,
                })
              }
              onOpenShareCard={(ov, label, period = 'week', anchor = Date.now()) =>
                setShareState({ open: true, overview: ov, period, anchorMs: anchor, label })
              }
              onToast={showToast}
            />
          )}

          {route === 'topics' && (
            <TopicsOverviewPage
              topics={topics}
              flatTopics={flatTopics}
              gap={gap}
              workScope={workScope}
              refreshKey={refreshKey}
              demoMode={demoMode}
              onSelectTopic={(tid) => navigate({ route: 'topic', topicId: tid, sessionId: null, highlightTurnId: null })}
              onTopicChanged={bump}
              onToast={showToast}
            />
          )}

          {route === 'topic' && activeTopicId && (
            <TopicDetailPage
              topicId={activeTopicId}
              workScope={workScope}
              refreshKey={refreshKey}
              allTopics={flatTopics}
              demoMode={demoMode}
              onSelectTopic={(tid) => navigate({ route: 'topic', topicId: tid, sessionId: null, highlightTurnId: null })}
              onOpenSession={(sid, turnId) => openSession(sid, turnId ?? null)}
              onRequestProgress={(opts) => requestRun({ pluginId: 'topic-progress', ...opts })}
              onAssignTopic={handleAssignTopic}
              onMergedTopic={(targetId) =>
                navigate({ route: 'topic', topicId: targetId, sessionId: null, highlightTurnId: null }, { replace: true })
              }
              onDeletedTopic={(fallbackParentId) =>
                fallbackParentId
                  ? navigate(
                      { route: 'topic', topicId: fallbackParentId, sessionId: null, highlightTurnId: null },
                      { replace: true },
                    )
                  : navigate({ route: 'today', topicId: null, sessionId: null, highlightTurnId: null }, { replace: true })
              }
              onTopicChanged={bump}
              onToast={showToast}
            />
          )}
        </main>
      </div>

      {/* Right Slide-Over Daily Plan Drawer */}
      <DailyPlanDrawer
        open={dailyPlanOpen}
        plan={todayPlan}
        flatTopics={flatTopics}
        workScope={workScope}
        demoMode={demoMode}
        onClose={() => setDailyPlanOpen(false)}
        onPlanUpdated={(next) => setTodayPlan(next)}
        onRequestGenerate={() => {
          const today = formatLocalDate(Date.now());
          const tomorrow = formatLocalDate(Date.now() + 86_400_000);
          requestRun({
            pluginId: 'daily-plan',
            from: today,
            to: tomorrow,
            rangeLabel: bi(`今天 · ${today}`, `Today · ${today}`),
          });
        }}
        onSelectTopic={(tid) => navigate({ route: 'topic', topicId: tid, sessionId: null, highlightTurnId: null })}
        onOpenSession={(sid, turnId) => openSession(sid, turnId ?? null)}
        onToast={showToast}
      />

      {/* Right Slide-Over Drawer (Session Reading & Crowded Day List) guarded by ErrorBoundary */}
      <ErrorBoundary
        fallbackMode="drawer"
        resetKey={drawer?.kind === 'session' ? drawer.sessionId : drawer?.kind ?? 'closed'}
        onClose={closeDrawer}
      >
        <SessionDrawer
          drawer={drawer}
          allTopics={flatTopics}
          demoMode={demoMode}
          onClose={closeDrawer}
          onOpenSession={(sid) => openSession(sid, null)}
          onAssignTopic={handleAssignTopic}
          onDataChanged={bump}
          onToast={showToast}
        />
      </ErrorBoundary>

      {/* Run Confirmation Sheet (4-State CLI + Model & Effort) */}
      <RunConfirmModal
        request={pendingRun}
        plugins={plugins}
        runningJobs={runningJobs}
        workScope={workScope}
        hasScopeConfig={hasScopeConfig}
        syncing={anySyncRunning}
        lastSyncAt={lastSyncAt}
        onSyncNow={handleTriggerSync}
        onClose={() => setPendingRun(null)}
        onConfirmCli={handleConfirmCli}
        onConfirmCopy={handleConfirmCopy}
      />

      {/* 4-Tab Settings Sheet */}
      <SettingsModal
        open={settingsOpen}
        gap={gap}
        workScope={workScope}
        hasScopeConfig={hasScopeConfig}
        refreshKey={refreshKey}
        syncing={anySyncRunning}
        demoMode={demoMode}
        updateStatus={updateStatus}
        onUpdateStatusChange={setUpdateStatus}
        onOpenUpdateModal={() => setUpdateModalOpen(true)}
        onChangeGap={updateGap}
        onChangeWorkScope={updateWorkScope}
        onTriggerSync={() => void handleTriggerSync()}
        onRequestConsolidate={() => {
          setSettingsOpen(false);
          requestRun({ pluginId: 'topic-consolidate' });
        }}
        onClose={() => setSettingsOpen(false)}
        onDataChanged={bump}
        onToast={showToast}
      />

      {/* Desktop One-Click Update / CLI Upgrade Notice Modal */}
      <UpdateModal
        open={updateModalOpen}
        status={updateStatus}
        onStatusChange={setUpdateStatus}
        onClose={() => setUpdateModalOpen(false)}
        onToast={showToast}
      />

      {/* Dual-Theme Collectible Share Card PNG */}
      <ShareCardModal
        open={shareState.open}
        overview={shareState.overview}
        initialPeriod={shareState.period}
        anchorMs={shareState.anchorMs}
        customLabel={shareState.label}
        gap={gap}
        workScope={workScope}
        hasScopeConfig={hasScopeConfig}
        onClose={() => setShareState((s) => ({ ...s, open: false }))}
        onToast={showToast}
      />

      {/* Cmd+K Spotlight Search */}
      <CommandSearch
        open={searchOpen}
        workScope={workScope}
        onClose={() => setSearchOpen(false)}
        onSelectTopic={(tid) => {
          navigate({ route: 'topic', topicId: tid, sessionId: null, highlightTurnId: null });
        }}
        onOpenSession={(sid, turnId) => openSession(sid, turnId)}
      />

      {/* Bottom-Right Non-Blocking Floating Job & Sync Dock */}
      <JobDock
        jobs={jobs}
        syncTask={syncTask}
        onStopJob={handleStopJob}
        onUndoJob={handleUndoJob}
        onRequestConsolidate={() => setPendingRun({ pluginId: 'topic-consolidate' })}
        onDismissJob={handleDismissJob}
        onDismissSync={handleDismissSync}
        onToast={showToast}
      />

      {/* Quiet Toast */}
      {toast && <div className="mac-toast">{toast}</div>}
    </div>
  );
}
