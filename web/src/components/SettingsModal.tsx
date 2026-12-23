import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import {
  api,
  formatLocalDate,
  formatLocalTime,
  sessionDisplayTitle,
  shortProject,
} from '../api.ts';
import type {
  Agent,
  AutoClassifySchedule,
  CliRunnerKind,
  RecentRunItem,
  ScopeConfig,
  ScopeFilter,
  SourcesResponse,
  UpdateStatusResponse,
  WorkScope,
} from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark, getAgentMeta } from './AgentBadge.tsx';
import { MacSelect } from './MacSelect.tsx';

const ALL_SYNC_AGENTS: Agent[] = ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'];

export type SettingsTab = 'sources' | 'privacy' | 'schedule' | 'mcp';

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  gap: number;
  workScope?: ScopeFilter;
  hasScopeConfig?: boolean;
  refreshKey: number;
  syncing: boolean;
  demoMode?: boolean;
  updateStatus?: UpdateStatusResponse | null;
  onUpdateStatusChange?: (next: UpdateStatusResponse) => void;
  onOpenUpdateModal?: () => void;
  onChangeGap: (gap: number) => void;
  onChangeWorkScope?: (scope: ScopeFilter) => void;
  onTriggerSync: () => void;
  onRequestConsolidate?: () => void;
  onClose: () => void;
  onDataChanged: () => void;
  onToast: (msg: string) => void;
}

export function SettingsModal({
  open,
  initialTab = 'sources',
  gap,
  workScope = 'all',
  hasScopeConfig = false,
  refreshKey,
  syncing,
  demoMode = false,
  updateStatus = null,
  onUpdateStatusChange,
  onOpenUpdateModal,
  onChangeGap,
  onChangeWorkScope,
  onTriggerSync,
  onRequestConsolidate,
  onClose,
  onDataChanged,
  onToast,
}: SettingsModalProps) {
  const { lang, setLang, bi } = useI18n();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [data, setData] = useState<SourcesResponse | null>(null);
  const [runs, setRuns] = useState<RecentRunItem[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const runsReqRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingSkills, setInstallingSkills] = useState(false);
  const [showManualMcpJson, setShowManualMcpJson] = useState(false);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [addingHost, setAddingHost] = useState(false);
  const addHostFormRef = useRef<HTMLDivElement | null>(null);
  const [newHostSsh, setNewHostSsh] = useState('');
  const [newHostName, setNewHostName] = useState('');
  const [newHostAgents, setNewHostAgents] = useState<Agent[]>(['claude-code', 'codex', 'antigravity']);
  const [probedRemoteAgents, setProbedRemoteAgents] = useState<Agent[] | null>(null);
  const [showUndetectedLocal, setShowUndetectedLocal] = useState(false);
  const [testingSsh, setTestingSsh] = useState(false);
  const [sshTestResult, setSshTestResult] = useState<{ ok: boolean; msg: string } | null>(null);
  const [agentPrompt, setAgentPrompt] = useState<
    | { kind: 'after-disable'; host: string; agent: Agent; sessions: number }
    | { kind: 'confirm-clear'; host: string; agent: Agent; sessions: number; agentEnabled: boolean }
    | null
  >(null);
  const [clearingAgent, setClearingAgent] = useState(false);
  const [ignoredExpanded, setIgnoredExpanded] = useState(false);
  const [restoringSessionId, setRestoringSessionId] = useState<string | null>(null);
  const [sampleText, setSampleText] = useState(
    'curl -H "Authorization: Bearer sk-proj-demoSecretValue1234567890" https://user:pass1234@example.internal/api?token=abc987654321',
  );
  const [redactedText, setRedactedText] = useState('');

  const loadSources = useCallback(async () => {
    try {
      const src = await api.sources();
      setData(src);
    } catch (err) {
      onToast(bi(`读取设置失败：${(err as Error).message}`, `Failed to load settings: ${(err as Error).message}`));
    }
  }, [onToast, bi]);

  const loadRuns = useCallback(async () => {
    const reqId = ++runsReqRef.current;
    setRunsLoading(true);
    try {
      const r = await api.runs(15);
      if (reqId === runsReqRef.current) setRuns(r.runs);
    } catch (err) {
      if (reqId === runsReqRef.current) {
        onToast(
          bi(`读取分析记录失败：${(err as Error).message}`, `Failed to load action history: ${(err as Error).message}`),
        );
      }
    } finally {
      if (reqId === runsReqRef.current) setRunsLoading(false);
    }
  }, [onToast, bi]);

  const loadAll = loadSources;

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    void loadSources();
  }, [open, refreshKey, loadSources]);

  useEffect(() => {
    if (!open || tab !== 'mcp') return;
    void loadRuns();
  }, [open, tab, refreshKey, loadRuns]);

  useEffect(() => {
    if (!open || tab !== 'privacy') return;
    const t = setTimeout(() => {
      api
        .redactPreview(sampleText)
        .then((res) => setRedactedText(res.redacted))
        .catch(() => {});
    }, 180);
    return () => clearTimeout(t);
  }, [open, tab, sampleText]);

  useEffect(() => {
    if (!addingHost) return;
    const raf = requestAnimationFrame(() => {
      addHostFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [addingHost]);

  if (!open) return null;

  const isDemo = Boolean(demoMode || data?.demoMode);
  const guardDemoWrite = (): boolean => {
    if (!isDemo) return false;
    onToast(
      bi(
        'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
        'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.',
      ),
    );
    return true;
  };

  const toggleHost = async (name: string, nextEnabled: boolean) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateSettings({ hostToggle: { name, enabled: nextEnabled } });
      await loadAll();
      onToast(
        nextEnabled
          ? bi(`已开启 ${name} 同步`, `Enabled sync for ${name}`)
          : bi(`已暂停 ${name} 同步`, `Paused sync for ${name}`),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const toggleHostAgent = async (host: string, agent: Agent, nextEnabled: boolean, storedSessions: number) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateSettings({ hostAgentToggle: { host, agent, enabled: nextEnabled } });
      await loadAll();
      const label = getAgentMeta(agent).name;
      if (!nextEnabled && storedSessions > 0 && !data?.demoMode) {
        setAgentPrompt({ kind: 'after-disable', host, agent, sessions: storedSessions });
      } else {
        setAgentPrompt(null);
      }
      onToast(
        nextEnabled
          ? bi(`已开启 ${host} 的 ${label} 同步`, `Enabled ${label} sync on ${host}`)
          : bi(`已停用 ${host} 的 ${label} 同步`, `Paused ${label} sync on ${host}`),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const executeClearAgent = async (host: string, agent: Agent, disableSync: boolean) => {
    if (guardDemoWrite()) return;
    setClearingAgent(true);
    try {
      const res = await api.clearAgent({ host, agent, disableSync });
      setAgentPrompt(null);
      await loadAll();
      onDataChanged();
      const label = getAgentMeta(agent).name;
      onToast(
        res.disabledSync
          ? bi(
              `已清除 ${label} 的 ${res.removedSessions} 条本地记录并停用同步`,
              `Cleared ${res.removedSessions} local ${label} sessions and paused sync`,
            )
          : bi(
              `已清除 ${label} 的 ${res.removedSessions} 条本地记录（未改动原软件文件）`,
              `Cleared ${res.removedSessions} local ${label} sessions (source files untouched)`,
            ),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setClearingAgent(false);
    }
  };

  const handleTestSsh = async () => {
    if (guardDemoWrite()) return;
    const target = newHostSsh.trim();
    if (!target) {
      setSshTestResult({ ok: false, msg: bi('请先填写 SSH 地址或别名', 'Enter an SSH alias or user@host first') });
      return;
    }
    setTestingSsh(true);
    setSshTestResult(null);
    setProbedRemoteAgents(null);
    try {
      const res = await api.testSsh(target);
      if (res.ok) {
        const detected = Array.isArray(res.detectedAgents) ? res.detectedAgents : [];
        setProbedRemoteAgents(detected);
        if (detected.length > 0) {
          setNewHostAgents(detected);
          const names = detected.map((a) => getAgentMeta(a).short).join('、');
          const namesEn = detected.map((a) => getAgentMeta(a).short).join(', ');
          setSshTestResult({
            ok: true,
            msg: bi(
              `免密连接成功（${res.latencyMs}ms）· 探测到：${names}`,
              `Connected cleanly (${res.latencyMs}ms) · Detected: ${namesEn}`,
            ),
          });
        } else {
          setSshTestResult({
            ok: true,
            msg: bi(
              `免密连接成功（${res.latencyMs}ms）· 未在默认目录探测到 Agent（可手动勾选）`,
              `Connected cleanly (${res.latencyMs}ms) · No default agent dirs found (select manually)`,
            ),
          });
        }
      } else {
        setSshTestResult({
          ok: false,
          msg: res.error || bi('连接失败，请检查 SSH 免密配置', 'SSH connection failed — check keys or ~/.ssh/config'),
        });
      }
    } catch (err) {
      setSshTestResult({ ok: false, msg: (err as Error).message });
    } finally {
      setTestingSsh(false);
    }
  };

  const handleSaveHost = async (andSync: boolean) => {
    if (guardDemoWrite()) return;
    const ssh = newHostSsh.trim();
    const rawName = newHostName.trim() || ssh.replace(/^.*@/, '').replace(/[^A-Za-z0-9._-]/g, '-');
    if (!ssh || !rawName) {
      onToast(bi('请填写有效的 SSH 地址与显示名称', 'Please enter a valid SSH target and name'));
      return;
    }
    if (newHostAgents.length === 0) {
      onToast(bi('请至少勾选 1 个要同步的 Agent', 'Select at least one agent to sync'));
      return;
    }
    setSaving(true);
    try {
      await api.updateSettings({
        hostUpsert: { name: rawName, ssh, agents: newHostAgents, enabled: true },
      });
      await loadAll();
      onDataChanged();
      setAddingHost(false);
      setNewHostSsh('');
      setNewHostName('');
      setProbedRemoteAgents(null);
      setSshTestResult(null);
      onToast(bi(`已添加远程主机 ${rawName}`, `Added SSH host ${rawName}`));
      if (andSync) onTriggerSync();
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteHost = async (name: string) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateSettings({ hostDelete: name });
      await loadAll();
      onDataChanged();
      onToast(bi(`已移除 SSH 主机 ${name}（历史对话保留）`, `Removed SSH host ${name} (history kept)`));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const updateSchedule = async (patch: {
    syncEnabled?: boolean;
    localSyncMinutes?: number;
    remoteSyncMinutes?: number;
    autoClassify?: AutoClassifySchedule;
    weeklyConsolidate?: boolean;
    autoDailyReport?: boolean;
    autoWeeklyReport?: boolean;
    autoDailyPlan?: boolean;
  }) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateSettings({ schedule: patch });
      await loadAll();
      onDataChanged();
      onToast(bi('已保存定时策略', 'Schedule saved'));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const updateRunnerCli = async (cli: CliRunnerKind) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateSettings({ runner: { cli } });
      await loadAll();
      onToast(bi('已更新默认 CLI', 'Default CLI updated'));
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const toggleUpdateCheck = async (nextEnabled: boolean) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateSettings({ updateCheck: nextEnabled });
      await loadAll();
      if (updateStatus) {
        onUpdateStatusChange?.({ ...updateStatus, updateCheckEnabled: nextEnabled });
      }
      onToast(
        nextEnabled
          ? bi('已开启自动检查更新', 'Automatic update checks enabled')
          : bi('已关闭自动检查更新（仍可随时手动检查）', 'Automatic update checks disabled (you can still check manually)'),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleCheckUpdates = async () => {
    if (guardDemoWrite()) return;
    setCheckingUpdate(true);
    try {
      const next = await api.updateStatus(true);
      onUpdateStatusChange?.(next);
      if (next.hasUpdate) {
        onClose();
        onOpenUpdateModal?.();
      } else if (next.checkError) {
        onToast(bi(`检查更新失败：${next.checkError}`, `Update check failed: ${next.checkError}`));
      } else {
        onToast(
          bi(
            `当前已是最新版本 (v${next.currentVersion})`,
            `You're up to date (v${next.currentVersion})`,
          ),
        );
      }
    } catch (err) {
      onToast(bi(`检查更新失败：${(err as Error).message}`, `Update check failed: ${(err as Error).message}`));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const privacyLevelOf = (proj: { cwd: string | null; repoUrl: string | null }): 'full' | 'stats_only' | 'ignore' => {
    if (!data) return 'full';
    const normCwd = (p: string) => {
      const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
      return /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
    };
    const projCwd = proj.cwd ? normCwd(proj.cwd) : null;
    for (const rule of data.config.privacy) {
      if ('repoUrl' in rule && proj.repoUrl && proj.repoUrl.startsWith(rule.repoUrl)) return rule.level;
      if ('cwd' in rule && projCwd) {
        const ruleCwd = normCwd(rule.cwd);
        if (projCwd === ruleCwd || projCwd.startsWith(ruleCwd === '/' ? '/' : `${ruleCwd}/`)) return rule.level;
      }
    }
    return 'full';
  };

  const updatePrivacy = async (
    proj: { cwd: string | null; repoUrl: string | null },
    level: 'full' | 'stats_only' | 'ignore',
  ) => {
    if (guardDemoWrite()) return;
    try {
      const rule = proj.repoUrl ? { repoUrl: proj.repoUrl, level } : { cwd: proj.cwd!, level };
      const res = await api.setPrivacyRule(rule);
      onDataChanged();
      await loadAll();
      onToast(
        bi(
          `隐私档已更新（移除 ${res.removed} · 清空正文 ${res.emptied}）`,
          `Privacy updated (removed ${res.removed} · cleared text ${res.emptied})`,
        ),
      );
    } catch (err) {
      onToast((err as Error).message);
    }
  };

  const scopeConfig: ScopeConfig = data?.scope ?? { defaultScope: 'none', rules: [] };

  const normPath = (p: string): string => {
    const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(s) ? s.toLowerCase() : s;
  };

  const hostScopeOf = (hostName: string): '' | WorkScope => {
    const rule = scopeConfig.rules.find((r) => 'host' in r && r.host === hostName);
    return rule ? rule.scope : '';
  };

  const projectScopeOf = (proj: { cwd: string | null; repoUrl: string | null }): '' | WorkScope => {
    if (proj.repoUrl) {
      const exactRepo = scopeConfig.rules.find((r) => 'repoUrl' in r && r.repoUrl === proj.repoUrl);
      if (exactRepo) return exactRepo.scope;
    }
    if (proj.cwd) {
      const target = normPath(proj.cwd);
      const exactCwd = scopeConfig.rules.find((r) => 'cwd' in r && normPath(r.cwd) === target);
      if (exactCwd) return exactCwd.scope;
    }
    return '';
  };

  const scopeEnabled = data ? Boolean(data.hasScopeConfig) : hasScopeConfig;

  const toggleScopeEnabled = async (nextEnabled: boolean) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateScopeConfig({ enabled: nextEnabled });
      if (!nextEnabled && workScope !== 'all') {
        onChangeWorkScope?.('all');
      }
      onDataChanged();
      await loadAll();
      onToast(
        nextEnabled
          ? bi('已开启「工作 / 个人」区分', 'Work & Personal separation turned on')
          : bi('已关闭「工作 / 个人」区分（已保存规则保留）', 'Work & Personal separation turned off (saved rules kept)'),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const updateDefaultScope = async (defaultScope: WorkScope) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateScopeConfig({ defaultScope });
      onDataChanged();
      await loadAll();
      onToast(
        defaultScope === 'work'
          ? bi('未命中规则和事情的对话将默认算「工作」', 'Unmatched sessions now default to Work')
          : bi('未命中规则和事情的对话将默认算「个人」', 'Unmatched sessions now default to Personal'),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreIgnored = async (sessionId: string) => {
    if (guardDemoWrite()) return;
    setRestoringSessionId(sessionId);
    try {
      await api.setSessionIgnore(sessionId, false);
      onDataChanged();
      await loadAll();
      onToast(
        bi(
          '已恢复显示该对话，AI 不会再次自动忽略它',
          'Session restored — AI will not auto-ignore it again',
        ),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setRestoringSessionId(null);
    }
  };

  const updateHostScope = async (host: string, next: '' | WorkScope) => {
    if (guardDemoWrite()) return;
    setSaving(true);
    try {
      await api.updateScopeConfig({ rule: { host, scope: next || null } });
      onDataChanged();
      await loadAll();
      onToast(
        next === 'work'
          ? bi(`${host} 的对话已设为「工作」`, `${host} set to Work`)
          : next === 'personal'
            ? bi(`${host} 的对话已设为「个人」`, `${host} set to Personal`)
            : bi(`${host} 已恢复跟随默认`, `${host} reset to default`),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const updateProjectScope = async (
    proj: { cwd: string | null; repoUrl: string | null },
    next: '' | WorkScope,
  ) => {
    if (guardDemoWrite()) return;
    const rule = proj.repoUrl
      ? { repoUrl: proj.repoUrl, scope: next || null }
      : proj.cwd
        ? { cwd: proj.cwd, scope: next || null }
        : null;
    if (!rule) return;
    setSaving(true);
    try {
      await api.updateScopeConfig({ rule });
      onDataChanged();
      await loadAll();
      onToast(
        next === 'work'
          ? bi('仓库归属已设为「工作」', 'Repository set to Work')
          : next === 'personal'
            ? bi('仓库归属已设为「个人」', 'Repository set to Personal')
            : bi('仓库归属已恢复跟随默认', 'Repository scope reset to default'),
      );
    } catch (err) {
      onToast((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleInstallSkills = async () => {
    if (guardDemoWrite()) return;
    setInstallingSkills(true);
    try {
      const res = await api.installSkills();
      onToast(bi(`已安装 ${res.installed.length} 个终端 Skill`, `Installed ${res.installed.length} CLI skills`));
    } catch (err) {
      onToast(bi(`安装失败：${(err as Error).message}`, `Install failed: ${(err as Error).message}`));
    } finally {
      setInstallingSkills(false);
    }
  };

  const handleUndoRun = async (runId: string) => {
    if (guardDemoWrite()) return;
    setUndoingId(runId);
    try {
      const res = await api.undoRunById(runId);
      onDataChanged();
      await Promise.all([loadSources(), loadRuns()]);
      onToast(
        bi(
          `已撤销（归属 ${res.topicLinks} · 小结 ${res.annotations} · 报告 ${res.insights}）`,
          `Undone (links ${res.topicLinks} · notes ${res.annotations} · reports ${res.insights})`,
        ),
      );
    } catch (err) {
      onToast(bi(`撤销失败：${(err as Error).message}`, `Undo failed: ${(err as Error).message}`));
    } finally {
      setUndoingId(null);
    }
  };

  const hostRows = (() => {
    if (!data) return [];
    const byName = new Map<
      string,
      {
        name: string;
        ssh: string | null;
        enabled: boolean;
        inConfig: boolean;
        enabledAgents: Set<Agent>;
        agentCounts: Map<Agent, { main: number; total: number }>;
        sessions: number;
        lastSyncedAt: number | null;
      }
    >();
    for (const h of data.config.hosts ?? []) {
      byName.set(h.name, {
        name: h.name,
        ssh: h.ssh,
        enabled: h.enabled !== false,
        inConfig: true,
        enabledAgents: new Set(h.agents),
        agentCounts: new Map(),
        sessions: 0,
        lastSyncedAt: null,
      });
    }
    for (const s of data.dbSources) {
      const cur = byName.get(s.host) ?? {
        name: s.host,
        ssh: s.host === 'local' ? null : s.host,
        enabled: true,
        inConfig: false,
        enabledAgents: new Set<Agent>(ALL_SYNC_AGENTS),
        agentCounts: new Map(),
        sessions: 0,
        lastSyncedAt: null,
      };
      const prev = cur.agentCounts.get(s.agent) ?? { main: 0, total: 0 };
      const total = s.mainSessions + s.subagentSessions + s.systemSessions;
      cur.agentCounts.set(s.agent, { main: prev.main + s.mainSessions, total: prev.total + total });
      cur.sessions += s.mainSessions;
      if (s.lastSyncedAt && (!cur.lastSyncedAt || s.lastSyncedAt > cur.lastSyncedAt)) {
        cur.lastSyncedAt = s.lastSyncedAt;
      }
      byName.set(s.host, cur);
    }
    if (byName.size === 0) {
      byName.set('local', {
        name: 'local',
        ssh: null,
        enabled: true,
        inConfig: false,
        enabledAgents: new Set<Agent>(ALL_SYNC_AGENTS),
        agentCounts: new Map(),
        sessions: 0,
        lastSyncedAt: null,
      });
    }
    return [...byName.values()];
  })();

  const latestSyncAt = hostRows.reduce<number | null>(
    (acc, h) => (h.lastSyncedAt && (!acc || h.lastSyncedAt > acc) ? h.lastSyncedAt : acc),
    null,
  );
  const mcpJson = data ? JSON.stringify(data.mcpConfigExample, null, 2) : '';
  const npxMcpCmd = data?.mcpInstallCommand || 'npx -y add-mcp "idid mcp" -n idid -g';
  const npxSkillsCmd = 'npx skills add useidid/idid';

  return (
    <div className="overlay-mask" onClick={onClose}>
      <div className="modal-sheet" style={{ maxWidth: 600 }} onClick={(e) => e.stopPropagation()}>
        {/* Header with Segmented Tabs */}
        <div
          className="hair-b"
          style={{
            padding: '13px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, flexShrink: 0 }}>{bi('设置', 'Settings')}</h3>
            <div className="mac-seg">
              {(
                [
                  ['sources', bi('数据源', 'Sources')],
                  ['privacy', bi('隐私与分组', 'Privacy & Scope')],
                  ['schedule', bi('定时', 'Schedule')],
                  ['mcp', 'MCP & Skills'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`mac-seg-btn ${tab === k ? 'on' : ''}`}
                  onClick={() => setTab(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <button type="button" className="mac-icon-btn" onClick={onClose} title={bi('关闭', 'Close')}>
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        {/* Always-Visible Prominent Language Switch Strip */}
        {data?.demoMode && (
          <div
            className="hair-b"
            style={{
              padding: '8px 20px',
              background: 'var(--accent-soft)',
              fontSize: 12,
              color: 'var(--ink-2)',
            }}
          >
            {bi(
              'Demo 演示模式：全部对话均为内置虚构数据，不会读取或改动你的本地 ~/.idid/idid.db。',
              'Demo mode active: all sessions are built-in synthetic sample data; your real ~/.idid/idid.db is untouched.',
            )}
          </div>
        )}
        <div
          className="hair-b"
          style={{
            padding: '10px 20px',
            background: 'var(--subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
            <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ink)' }}>{bi('界面与分析语言', 'Language')}</span>
            <span className="truncate" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
              {bi('同步影响 AI 归类与报告输出语种', 'Also sets AI summary & report language')}
            </span>
          </div>
          <div className="mac-seg" role="group" aria-label={bi('语言切换', 'Language selector')}>
            <button
              type="button"
              className={`mac-seg-btn ${lang === 'zh' ? 'on' : ''}`}
              onClick={() => {
                setLang('zh');
                onToast('已切换为中文');
              }}
            >
              中文
            </button>
            <button
              type="button"
              className={`mac-seg-btn ${lang === 'en' ? 'on' : ''}`}
              onClick={() => {
                setLang('en');
                onToast('Switched to English');
              }}
            >
              English
            </button>
          </div>
        </div>

        {/* Stealth Work/Personal View Switcher (visible inside Settings whenever separation is enabled) */}
        {scopeEnabled && onChangeWorkScope && (
          <div
            data-testid="settings-scope-strip"
            className="hair-b"
            style={{
              padding: '9px 20px',
              background: 'var(--subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--ink)' }}>{bi('当前视图', 'Current View')}</span>
              <span className="truncate" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                {bi('关闭设置后主界面不留痕迹，方便随时截图', 'Filters all views quietly; invisible outside Settings')}
              </span>
            </div>
            <div
              className="mac-seg"
              role="tablist"
              data-testid="settings-scope-switcher"
              aria-label={bi('切换当前视图', 'Switch current view')}
            >
              {(
                [
                  ['all', bi('全部', 'All')],
                  ['work', bi('仅工作', 'Work')],
                  ['personal', bi('仅个人', 'Personal')],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  role="tab"
                  aria-selected={workScope === val}
                  data-scope={val}
                  className={`mac-seg-btn ${workScope === val ? 'on' : ''}`}
                  onClick={() => {
                    onChangeWorkScope(val);
                    onToast(
                      val === 'work'
                        ? bi('当前视图已切至「仅工作」', 'Switched view to Work only')
                        : val === 'personal'
                          ? bi('当前视图已切至「仅个人」', 'Switched view to Personal only')
                          : bi('当前视图已切至「全部」', 'Switched view to All'),
                    );
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Body */}
        <div
          data-testid="settings-scroll-body"
          className="thin-scroll modal-scroll-body"
          style={{ padding: 20, gap: 16 }}
        >
          {!data ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="settings-loading">
              <div style={{ fontSize: 12.5, color: 'var(--ink-3)' }}>{bi('加载设置中…', 'Loading settings…')}</div>
              <div className="hair-all" style={{ borderRadius: 9, padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="skeleton-bar" style={{ width: '42%', height: 15, borderRadius: 4 }} />
                <div className="skeleton-bar" style={{ width: '84%', height: 12, borderRadius: 4 }} />
                <div className="skeleton-bar" style={{ width: '66%', height: 12, borderRadius: 4 }} />
              </div>
            </div>
          ) : tab === 'sources' ? (
            <>
              <div className="hair-all" style={{ borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}>
                {hostRows.map((h, i) => {
                  const promptForHost = agentPrompt && agentPrompt.host === h.name ? agentPrompt : null;
                  const canManageAgents = h.inConfig || h.ssh === null || data.config.hosts === null;
                  return (
                    <div
                      key={h.name}
                      className={i > 0 ? 'hair-t' : ''}
                      style={{
                        padding: '12px 16px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                            {h.name}
                            <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--ink-3)', marginLeft: 6 }}>
                              {h.ssh === null ? bi('本机', 'Local') : `SSH · ${h.ssh}`}
                            </span>
                          </div>
                          <div className="num" style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                            {bi(`${h.sessions} 场对话`, `${h.sessions} sessions`)}
                          </div>
                        </div>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="mac-btn"
                            disabled={saving || clearingAgent}
                            style={{ color: h.enabled ? 'var(--c-green)' : 'var(--ink-3)' }}
                            onClick={() => void toggleHost(h.name, !h.enabled)}
                          >
                            {h.enabled ? bi('已开启', 'Enabled') : bi('已暂停', 'Paused')}
                          </button>
                          {h.inConfig && h.ssh !== null && (
                            <button
                              type="button"
                              className="mac-icon-btn"
                              disabled={saving || clearingAgent}
                              title={bi('从配置中移除此 SSH 主机（不删除已有历史）', 'Remove SSH host from config (keeps synced history)')}
                              onClick={() => void handleDeleteHost(h.name)}
                            >
                              <Trash2 size={13.5} strokeWidth={1.6} />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Compact per-agent sync toggles & safe local-index clear */}
                      {(() => {
                        const detectedLocalSet = new Set(
                          data.localAgents.filter((a) => a.detected).map((a) => a.agent),
                        );
                        const isLocalHost = h.ssh === null;
                        const primaryAgents = isLocalHost
                          ? ALL_SYNC_AGENTS.filter(
                              (ag) => detectedLocalSet.has(ag) || (h.agentCounts.get(ag)?.total ?? 0) > 0,
                            )
                          : ALL_SYNC_AGENTS;
                        const shownAgents = primaryAgents.length > 0 ? primaryAgents : ALL_SYNC_AGENTS;
                        const hiddenAgents = isLocalHost
                          ? ALL_SYNC_AGENTS.filter((ag) => !shownAgents.includes(ag))
                          : [];
                        const renderAgentCard = (ag: Agent) => {
                          const agEnabled = h.enabledAgents.has(ag);
                          const cnt = h.agentCounts.get(ag) ?? { main: 0, total: 0 };
                          const displayCount = cnt.main > 0 ? cnt.main : cnt.total;
                          const meta = getAgentMeta(ag);
                          return (
                            <div
                              key={ag}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 6,
                                padding: '5px 8px',
                                borderRadius: 7,
                                border: '1px solid var(--line)',
                                background: agEnabled && h.enabled ? 'var(--canvas)' : 'var(--subtle)',
                                opacity: agEnabled && h.enabled ? 1 : 0.72,
                                minWidth: 0,
                              }}
                            >
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                <AgentMark agent={ag} size={11} />
                                <span className="truncate" style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink)' }}>
                                  {meta.short}
                                </span>
                                {displayCount > 0 && (
                                  <span className="num" style={{ fontSize: 11, color: 'var(--ink-3)', flexShrink: 0 }}>
                                    {displayCount}
                                  </span>
                                )}
                              </div>
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                                {cnt.total > 0 && !isDemo && (
                                  <button
                                    type="button"
                                    data-testid={`agent-clear-${h.name}-${ag}`}
                                    disabled={saving || clearingAgent}
                                    onClick={() =>
                                      setAgentPrompt({
                                        kind: 'confirm-clear',
                                        host: h.name,
                                        agent: ag,
                                        sessions: displayCount,
                                        agentEnabled: agEnabled,
                                      })
                                    }
                                    style={{
                                      fontSize: 11,
                                      color: 'var(--ink-3)',
                                      cursor: 'pointer',
                                      padding: '1px 3px',
                                    }}
                                    title={bi('仅清除 idid 本地索引，不动原软件文件', 'Clear idid local index only (source files untouched)')}
                                  >
                                    {bi('清除', 'Clear')}
                                  </button>
                                )}
                                {canManageAgents && (
                                  <button
                                    type="button"
                                    data-testid={`agent-toggle-${h.name}-${ag}`}
                                    disabled={saving || clearingAgent}
                                    onClick={() => void toggleHostAgent(h.name, ag, !agEnabled, displayCount)}
                                    style={{
                                      fontSize: 11,
                                      fontWeight: 500,
                                      padding: '2px 7px',
                                      borderRadius: 999,
                                      border: '1px solid var(--line)',
                                      background: agEnabled ? 'var(--canvas)' : 'transparent',
                                      color: agEnabled ? 'var(--c-green)' : 'var(--ink-3)',
                                      cursor: 'pointer',
                                    }}
                                  >
                                    {agEnabled ? bi('开启', 'On') : bi('停用', 'Off')}
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        };
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                                gap: 6,
                              }}
                            >
                              {shownAgents.map(renderAgentCard)}
                            </div>
                            {hiddenAgents.length > 0 && (
                              <>
                                <button
                                  type="button"
                                  data-testid="toggle-undetected-local-agents"
                                  onClick={() => setShowUndetectedLocal((v) => !v)}
                                  style={{
                                    alignSelf: 'flex-start',
                                    fontSize: 11.5,
                                    color: 'var(--ink-3)',
                                    cursor: 'pointer',
                                    padding: '2px 0',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                  }}
                                >
                                  <span>
                                    {showUndetectedLocal
                                      ? bi('收起未检测到的工具', 'Hide undetected agents')
                                      : bi(
                                          `未检测到：${hiddenAgents.map((ag) => getAgentMeta(ag).short).join('、')}`,
                                          `Not detected: ${hiddenAgents.map((ag) => getAgentMeta(ag).short).join(', ')}`,
                                        )}
                                  </span>
                                  <span>{showUndetectedLocal ? '▴' : '▾'}</span>
                                </button>
                                {showUndetectedLocal && (
                                  <div
                                    style={{
                                      display: 'grid',
                                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                                      gap: 6,
                                    }}
                                  >
                                    {hiddenAgents.map(renderAgentCard)}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })()}

                      {promptForHost && (
                        <div
                          data-testid="agent-clear-confirm"
                          style={{
                            padding: '9px 12px',
                            borderRadius: 8,
                            background: 'var(--subtle)',
                            border: '1px solid var(--line-strong)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                          }}
                        >
                          <div style={{ fontSize: 12, color: 'var(--ink)', lineHeight: 1.5 }}>
                            {promptForHost.kind === 'after-disable'
                              ? bi(
                                  `已停用 ${getAgentMeta(promptForHost.agent).name} 同步，是否清除 idid 中的 ${promptForHost.sessions} 场记录？（仅删本地索引，不动原软件数据）`,
                                  `Paused ${getAgentMeta(promptForHost.agent).name} sync. Also clear its ${promptForHost.sessions} indexed sessions from idid? (Local index only; source app files stay untouched.)`,
                                )
                              : bi(
                                  `确认清除 ${getAgentMeta(promptForHost.agent).name} 在 idid 中的 ${promptForHost.sessions} 场记录？（仅删本地索引，绝不动原软件文件）`,
                                  `Clear ${promptForHost.sessions} indexed ${getAgentMeta(promptForHost.agent).name} sessions from idid? (Local index only; source app files stay untouched.)`,
                                )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="mac-btn"
                              style={{ height: 26, fontSize: 12 }}
                              disabled={clearingAgent}
                              onClick={() => setAgentPrompt(null)}
                            >
                              {promptForHost.kind === 'after-disable' ? bi('保留记录', 'Keep Records') : bi('取消', 'Cancel')}
                            </button>
                            {promptForHost.kind === 'confirm-clear' && promptForHost.agentEnabled ? (
                              <>
                                <button
                                  type="button"
                                  className="mac-btn"
                                  data-testid="agent-clear-only-btn"
                                  style={{ height: 26, fontSize: 12 }}
                                  disabled={clearingAgent}
                                  onClick={() => void executeClearAgent(promptForHost.host, promptForHost.agent, false)}
                                >
                                  {bi('仅清除记录', 'Clear Only')}
                                </button>
                                <button
                                  type="button"
                                  className="mac-btn-primary"
                                  data-testid="agent-clear-and-disable-btn"
                                  style={{ height: 26, fontSize: 12, background: 'var(--c-rose)', borderColor: 'var(--c-rose)' }}
                                  disabled={clearingAgent}
                                  onClick={() => void executeClearAgent(promptForHost.host, promptForHost.agent, true)}
                                >
                                  {clearingAgent ? bi('清除中…', 'Clearing…') : bi('清除并停用同步', 'Clear & Pause Sync')}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="mac-btn-primary"
                                data-testid="agent-clear-confirm-btn"
                                style={{ height: 26, fontSize: 12, background: 'var(--c-rose)', borderColor: 'var(--c-rose)' }}
                                disabled={clearingAgent}
                                onClick={() => void executeClearAgent(promptForHost.host, promptForHost.agent, false)}
                              >
                                {clearingAgent
                                  ? bi('清除中…', 'Clearing…')
                                  : promptForHost.kind === 'after-disable'
                                    ? bi('一并清除', 'Clear Index')
                                    : bi('确认清除', 'Clear Index')}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {addingHost ? (
                  <div
                    ref={addHostFormRef}
                    data-testid="add-ssh-host-form"
                    className={hostRows.length > 0 ? 'hair-t' : ''}
                    style={{
                      padding: '14px 16px',
                      background: 'var(--subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontSize: 13, fontWeight: 600 }}>{bi('添加 SSH 远程主机', 'Add SSH Remote Host')}</span>
                      <button
                        type="button"
                        className="mac-icon-btn"
                        onClick={() => {
                          setAddingHost(false);
                          setSshTestResult(null);
                        }}
                      >
                        <X size={14} strokeWidth={1.6} />
                      </button>
                    </div>

                    {data.sshAliases.length > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--ink-2)' }}>
                        <span style={{ flexShrink: 0 }}>{bi('从 ~/.ssh/config 快选', 'Quick pick alias')}</span>
                        <MacSelect
                          value=""
                          onChange={(alias) => {
                            if (!alias) return;
                            setNewHostSsh(alias);
                            if (!newHostName.trim()) setNewHostName(alias);
                            setSshTestResult(null);
                          }}
                          placeholder={bi('选择已有 SSH 别名…', 'Select SSH alias…')}
                          ariaLabel={bi('选择 SSH 别名', 'Select SSH alias')}
                          style={{ height: 28, flex: 1 }}
                          options={data.sshAliases.map((a) => ({ value: a, label: a }))}
                        />
                      </div>
                    )}

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                        <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-2)' }}>
                          {bi('SSH 连接地址（别名或 user@host）', 'SSH Target (alias or user@host)')}
                        </span>
                        <input
                          data-testid="ssh-target-input"
                          className="mac-input mono"
                          style={{ fontSize: 12.5, height: 32 }}
                          placeholder={bi('例如 linux-vm 或 user@host', 'e.g. linux-vm or user@host')}
                          value={newHostSsh}
                          onChange={(e) => {
                            setNewHostSsh(e.target.value);
                            setSshTestResult(null);
                            setProbedRemoteAgents(null);
                          }}
                        />
                      </label>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                        <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--ink-2)' }}>
                          {bi('备注名称（展示用）', 'Display Name')}
                        </span>
                        <input
                          data-testid="ssh-name-input"
                          className="mac-input"
                          style={{ fontSize: 12.5, height: 32 }}
                          placeholder={bi('可选，默认同连接地址', 'Optional, defaults to target')}
                          value={newHostName}
                          onChange={(e) => setNewHostName(e.target.value)}
                        />
                      </label>
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {ALL_SYNC_AGENTS.map((ag) => {
                        const on = newHostAgents.includes(ag);
                        const detected = probedRemoteAgents?.includes(ag) ?? false;
                        return (
                          <button
                            key={ag}
                            type="button"
                            className="mac-btn"
                            style={{
                              height: 26,
                              padding: '0 8px',
                              fontSize: 12,
                              background: on ? 'var(--accent-soft)' : 'var(--canvas)',
                              borderColor: on ? 'var(--accent)' : 'var(--line-strong)',
                              color: on ? 'var(--ink)' : 'var(--ink-3)',
                            }}
                            onClick={() =>
                              setNewHostAgents((prev) =>
                                prev.includes(ag) ? prev.filter((x) => x !== ag) : [...prev, ag],
                              )
                            }
                          >
                            <AgentMark agent={ag} size={11} />
                            <span>{getAgentMeta(ag).short}</span>
                            {detected && (
                              <span
                                style={{ fontSize: 10.5, color: 'var(--c-green)', fontWeight: 600 }}
                                title={bi('已在远端探测到目录', 'Detected on remote host')}
                              >
                                ✓
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {sshTestResult && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 11.5,
                          color: sshTestResult.ok ? 'var(--c-green)' : 'var(--c-rose)',
                          wordBreak: 'break-word',
                        }}
                      >
                        {sshTestResult.ok ? '✓ ' : '✗ '}
                        {sshTestResult.msg}
                      </div>
                    )}

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
                      <button
                        type="button"
                        data-testid="ssh-test-btn"
                        className="mac-btn"
                        disabled={testingSsh || saving || !newHostSsh.trim()}
                        onClick={() => void handleTestSsh()}
                      >
                        {testingSsh ? bi('测试中…', 'Testing…') : bi('测试连接', 'Test Connection')}
                      </button>
                      <button
                        type="button"
                        data-testid="ssh-save-sync-btn"
                        className="mac-btn-primary"
                        disabled={saving || !newHostSsh.trim() || newHostAgents.length === 0}
                        onClick={() => void handleSaveHost(true)}
                      >
                        {bi('保存并同步', 'Save & Sync')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className={hostRows.length > 0 ? 'hair-t' : ''} style={{ padding: '10px 16px' }}>
                    <button
                      type="button"
                      data-testid="add-ssh-host-btn"
                      className="mac-btn-ghost"
                      style={{ fontSize: 12.5, color: 'var(--accent)', padding: '0 4px', height: 24 }}
                      onClick={() => {
                        if (guardDemoWrite()) return;
                        setAddingHost(true);
                      }}
                    >
                      <Plus size={13} strokeWidth={1.8} />
                      <span>{bi('添加 SSH 主机', 'Add SSH Host')}</span>
                    </button>
                  </div>
                )}
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  fontSize: 12,
                  color: 'var(--ink-3)',
                }}
              >
                <span className="num">
                  {bi('上次同步：', 'Last synced: ')}
                  {latestSyncAt
                    ? `${formatLocalDate(latestSyncAt)} ${formatLocalTime(latestSyncAt)}`
                    : bi('待同步', 'Never')}
                </span>
                <button
                  type="button"
                  className="mac-btn-primary"
                  disabled={syncing}
                  onClick={() => {
                    if (guardDemoWrite()) return;
                    onTriggerSync();
                  }}
                >
                  {syncing ? bi('同步中…', 'Syncing…') : bi('立即同步', 'Sync Now')}
                </button>
              </div>

              <div style={{ fontSize: 12, color: 'var(--ink-3)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div>
                  {bi('本机探测：', 'Local agents: ')}
                  {data.localAgents
                    .map((a) => `${getAgentMeta(a.agent).short}${a.detected ? ' ✓' : ' —'}`)
                    .join(' · ')}
                </div>
                {data.sshAliases.length > 0 && (
                  <div className="mono truncate">
                    {bi('SSH 别名：', 'SSH aliases: ')}
                    {data.sshAliases.join(', ')}
                  </div>
                )}
              </div>
            </>
          ) : tab === 'privacy' ? (
            <>
              {/* Work & Personal Scope Card */}
              <div
                data-testid="scope-settings-card"
                className="hair-all"
                style={{ borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}
              >
                <div
                  style={{
                    padding: '11px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>
                      {bi('区分工作与个人', 'Separate Work & Personal')}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 2, lineHeight: 1.5 }}>
                      {scopeEnabled
                        ? bi(
                            '可在上方切换视图；AI 自动判断归属，下方规则按需配置。',
                            'Switch views in the bar above. AI auto-tags topics; optional rules below override by host or repo.',
                          )
                        : bi(
                            '默认关闭。开启后可分开查看与汇报，AI 自动判断事情归属。',
                            'Off by default. Turn on to separate views and reports — AI will also auto-tag topics.',
                          )}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="scope-enabled-toggle"
                    className="mac-btn"
                    disabled={saving}
                    style={{
                      flexShrink: 0,
                      color: scopeEnabled ? 'var(--c-green)' : 'var(--ink-3)',
                    }}
                    onClick={() => void toggleScopeEnabled(!scopeEnabled)}
                  >
                    {scopeEnabled ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                  </button>
                </div>

                {scopeEnabled && (
                  <>
                    <div
                      className="hair-t"
                      style={{
                        padding: '8px 14px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink)' }}>
                          {bi('默认归属', 'Default Scope')}
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--ink-3)', marginLeft: 6 }}>
                          {bi('未命中规则时的默认归属', 'Default scope when no rule matches')}
                        </span>
                      </div>
                      <div
                        className="mac-seg"
                        data-testid="default-scope-seg"
                        role="group"
                        aria-label={bi('默认归属', 'Default scope')}
                        style={{ flexShrink: 0 }}
                      >
                        <button
                          type="button"
                          disabled={saving}
                          className={`mac-seg-btn ${scopeConfig.defaultScope !== 'work' ? 'on' : ''}`}
                          onClick={() => void updateDefaultScope('personal')}
                        >
                          {bi('默认算个人', 'Default: Personal')}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          className={`mac-seg-btn ${scopeConfig.defaultScope === 'work' ? 'on' : ''}`}
                          onClick={() => void updateDefaultScope('work')}
                        >
                          {bi('默认算工作', 'Default: Work')}
                        </button>
                      </div>
                    </div>

                    {hostRows.map((h) => {
                      const hs = hostScopeOf(h.name);
                      return (
                        <div
                          key={h.name}
                          className="hair-t"
                          style={{
                            padding: '8px 14px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                          }}
                        >
                          <div style={{ minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 6 }}>
                            <span className="truncate" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink)' }}>
                              {h.name}
                            </span>
                            <span className="truncate" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                              {h.ssh === null ? bi('本机', 'Local') : h.ssh}
                            </span>
                          </div>
                          <div className="mac-seg" role="group" aria-label={bi(`${h.name} 归属`, `${h.name} scope`)}>
                            {(
                              [
                                ['', bi('跟随默认', 'Default')],
                                ['work', bi('工作', 'Work')],
                                ['personal', bi('个人', 'Personal')],
                              ] as const
                            ).map(([val, label]) => (
                              <button
                                key={val || 'default'}
                                type="button"
                                disabled={saving}
                                className={`mac-seg-btn ${hs === val ? 'on' : ''}`}
                                onClick={() => void updateHostScope(h.name, val)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}

                    <div
                      className="hair-t"
                      style={{
                        padding: '8px 14px',
                        background: 'var(--subtle)',
                        fontSize: 11.5,
                        color: 'var(--ink-3)',
                        lineHeight: 1.55,
                      }}
                    >
                      {bi('机器与仓库规则立即生效；已归类的历史事情跑一次', 'Host & repo rules apply immediately. Run ')}
                      {onRequestConsolidate ? (
                        <button
                          type="button"
                          className="mac-btn-ghost"
                          style={{
                            display: 'inline',
                            height: 'auto',
                            padding: '0 2px',
                            fontSize: 11.5,
                            color: 'var(--accent)',
                            fontWeight: 500,
                            verticalAlign: 'baseline',
                          }}
                          onClick={() => {
                            if (guardDemoWrite()) return;
                            onRequestConsolidate();
                          }}
                        >
                          {bi('「整理全部事情」', 'Reorganize Topics')}
                        </button>
                      ) : (
                        <span>{bi('「整理全部事情」', 'Reorganize Topics')}</span>
                      )}
                      {bi('即可自动补标归属。', ' once to auto-tag existing topics.')}
                    </div>
                  </>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
                  {scopeEnabled
                    ? bi('按仓库设置分组与隐私', 'Per-Repository Scope & Privacy')
                    : bi('按仓库设置隐私', 'Per-Repository Privacy')}
                </div>
                <div className="hair-all" style={{ borderRadius: 9, overflowX: 'hidden', maxHeight: 240, overflowY: 'auto' }}>
                  {data.projects.length === 0 ? (
                    <div style={{ padding: '14px 16px', fontSize: 13, color: 'var(--ink-3)' }}>
                      {bi('同步后将列出全部仓库与目录。', 'Repositories and directories will appear after syncing.')}
                    </div>
                  ) : (
                    data.projects.slice(0, 30).map((p, i) => {
                      const lvl = privacyLevelOf(p);
                      const pScope = projectScopeOf(p);
                      return (
                        <div
                          key={p.project}
                          className={i > 0 ? 'hair-t' : ''}
                          style={{
                            padding: '9px 14px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div className="mono truncate" style={{ fontSize: 12.5 }}>
                              {shortProject(p.project)}
                            </div>
                            <div className="num" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                              {bi(`${p.sessions} 场`, `${p.sessions} sessions`)}
                            </div>
                          </div>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                            {scopeEnabled && (p.repoUrl || p.cwd) && (
                              <MacSelect
                                value={pScope}
                                onChange={(val) => void updateProjectScope(p, val as '' | WorkScope)}
                                disabled={saving}
                                ariaLabel={bi('仓库归属', 'Repository scope')}
                                align="right"
                                menuMinWidth={96}
                                style={{ height: 26, fontSize: 11.5, padding: '0 8px' }}
                                options={[
                                  { value: '', label: bi('默认', 'Default') },
                                  { value: 'work', label: bi('工作', 'Work') },
                                  { value: 'personal', label: bi('个人', 'Personal') },
                                ]}
                              />
                            )}
                            <div className="mac-seg">
                              {(
                                [
                                  ['full', bi('全量', 'Full')],
                                  ['stats_only', bi('仅统计', 'Stats')],
                                  ['ignore', bi('忽略', 'Ignore')],
                                ] as const
                              ).map(([val, label]) => (
                                <button
                                  key={val}
                                  type="button"
                                  className={`mac-seg-btn ${lvl === val ? 'on' : ''}`}
                                  onClick={() => void updatePrivacy(p, val)}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
                  {bi('敏感信息脱敏测试', 'Secret Redaction Test')}
                </div>
                <textarea
                  className="mac-textarea mono"
                  rows={2}
                  style={{ fontSize: 12 }}
                  value={sampleText}
                  onChange={(e) => setSampleText(e.target.value)}
                />
                <div
                  className="mono"
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    background: 'var(--subtle)',
                    color: 'var(--c-green)',
                    fontSize: 12,
                    wordBreak: 'break-all',
                  }}
                >
                  {redactedText || '…'}
                </div>
              </div>

              {(data.ignoredSessions?.length ?? 0) > 0 && (
                <div
                  data-testid="ignored-sessions-section"
                  className="hair-all"
                  style={{ borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}
                >
                  <button
                    type="button"
                    data-testid="ignored-sessions-toggle"
                    onClick={() => setIgnoredExpanded((v) => !v)}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      color: 'var(--ink)',
                      textAlign: 'left',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 500 }}>
                      {ignoredExpanded ? (
                        <ChevronDown size={13} strokeWidth={1.7} style={{ color: 'var(--ink-3)' }} />
                      ) : (
                        <ChevronRight size={13} strokeWidth={1.7} style={{ color: 'var(--ink-3)' }} />
                      )}
                      <span>
                        {bi(
                          `已忽略对话（${data.ignoredSessions!.length}）`,
                          `Ignored Sessions (${data.ignoredSessions!.length})`,
                        )}
                      </span>
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                      {bi('不计入统计与报告，随时可恢复', 'Excluded from stats & reports · reversible')}
                    </span>
                  </button>

                  {ignoredExpanded && (
                    <div
                      data-testid="ignored-sessions-list"
                      className="hair-t thin-scroll"
                      style={{ maxHeight: 240, overflowY: 'auto' }}
                    >
                      {data.ignoredSessions!.map((s, idx) => (
                        <div
                          key={s.id}
                          className={idx > 0 ? 'hair-t' : ''}
                          style={{
                            padding: '9px 14px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="truncate" style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink)' }}>
                              {sessionDisplayTitle({ title: s.title, firstInput: s.firstInput, id: s.id })}
                            </div>
                            <div
                              className="num"
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                fontSize: 11,
                                color: 'var(--ink-3)',
                                marginTop: 2,
                                flexWrap: 'wrap',
                              }}
                            >
                              <AgentMark agent={s.agent} size={10.5} />
                              <span>{getAgentMeta(s.agent).short}</span>
                              <span>·</span>
                              <span>{formatLocalDate(s.lastActiveAt || s.startedAt)}</span>
                              <span>·</span>
                              <span>
                                {s.ignoredSource === 'user'
                                  ? bi('手动忽略', 'Manual')
                                  : bi('AI 自动忽略', 'Auto')}
                              </span>
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid={`restore-ignored-${s.id}`}
                            className="mac-btn"
                            disabled={restoringSessionId === s.id}
                            style={{ flexShrink: 0, height: 26, padding: '0 10px', fontSize: 11.5 }}
                            onClick={() => void handleRestoreIgnored(s.id)}
                          >
                            {bi('恢复', 'Restore')}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : tab === 'schedule' ? (
            <div className="hair-all" style={{ borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}>
              <div
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('自动同步对话', 'Auto Sync')}</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {bi(
                      `本机每 ${data.schedule.config.localSyncMinutes} 分钟 · 远程 SSH 每 ${data.schedule.config.remoteSyncMinutes} 分钟`,
                      `Local every ${data.schedule.config.localSyncMinutes}m · Remote SSH every ${data.schedule.config.remoteSyncMinutes}m`,
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="mac-btn"
                  disabled={saving}
                  style={{ color: data.schedule.config.syncEnabled ? 'var(--c-green)' : 'var(--ink-3)' }}
                  onClick={() => void updateSchedule({ syncEnabled: !data.schedule.config.syncEnabled })}
                >
                  {data.schedule.config.syncEnabled ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                </button>
              </div>

              {data.schedule.config.syncEnabled && (
                <div
                  className="hair-t"
                  style={{
                    padding: '10px 16px',
                    background: 'var(--subtle)',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 14,
                    fontSize: 12,
                    color: 'var(--ink-2)',
                  }}
                >
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span>{bi('本机周期', 'Local interval')}</span>
                    <MacSelect
                      style={{ height: 26, minWidth: 96 }}
                      menuMinWidth={112}
                      disabled={saving}
                      value={String(data.schedule.config.localSyncMinutes)}
                      onChange={(val) => void updateSchedule({ localSyncMinutes: Number(val) })}
                      ariaLabel={bi('本机同步周期', 'Local sync interval')}
                      options={[3, 5, 10, 15, 30].map((m) => ({
                        value: String(m),
                        label: bi(`每 ${m} 分钟`, `Every ${m}m`),
                      }))}
                    />
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span>{bi('SSH 周期', 'SSH interval')}</span>
                    <MacSelect
                      style={{ height: 26, minWidth: 96 }}
                      menuMinWidth={112}
                      disabled={saving}
                      value={String(data.schedule.config.remoteSyncMinutes)}
                      onChange={(val) => void updateSchedule({ remoteSyncMinutes: Number(val) })}
                      ariaLabel={bi('SSH 同步周期', 'SSH sync interval')}
                      options={[10, 15, 20, 30, 60].map((m) => ({
                        value: String(m),
                        label: bi(`每 ${m} 分钟`, `Every ${m}m`),
                      }))}
                    />
                  </label>
                </div>
              )}

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('定时自动归类', 'Scheduled Auto-Classify')}</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {data.schedule.lastAutoSkippedReason ??
                      bi('仅在有新增对话时触发', 'Runs only when new sessions arrive')}
                  </div>
                </div>
                <MacSelect
                  disabled={saving}
                  value={data.schedule.config.autoClassify}
                  onChange={(val) => void updateSchedule({ autoClassify: val as AutoClassifySchedule })}
                  ariaLabel={bi('定时自动归类周期', 'Auto-classify schedule')}
                  align="right"
                  menuMinWidth={136}
                  options={[
                    { value: 'off', label: bi('关闭', 'Off') },
                    { value: 'every_6h', label: bi('每 6 小时', 'Every 6h') },
                    { value: 'daily_22', label: bi('每天 22:00', 'Daily 22:00') },
                    { value: 'weekly_fri_18', label: bi('每周五 18:00', 'Fri 18:00') },
                  ]}
                />
              </div>

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                    {bi('每周自动整理事情', 'Weekly Topic Cleanup')}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {data.schedule.lastWeeklyConsolidateSkippedReason ??
                      bi(
                        '每周日 20:00 有变动时自动整理',
                        'Runs Sundays at 20:00 when changes exist',
                      )}
                  </div>
                </div>
                <button
                  type="button"
                  className="mac-btn"
                  disabled={saving}
                  style={{ color: data.schedule.config.weeklyConsolidate ? 'var(--c-green)' : 'var(--ink-3)' }}
                  onClick={() => void updateSchedule({ weeklyConsolidate: !data.schedule.config.weeklyConsolidate })}
                >
                  {data.schedule.config.weeklyConsolidate ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                </button>
              </div>

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                    {bi('自动生成日报', 'Auto Daily Report')}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {data.schedule.lastDailyReportSkippedReason ??
                      bi(
                        '每天 21:00 后若今日有对话，自动生成今日小结',
                        'After 21:00 daily, summarize today if active',
                      )}
                  </div>
                </div>
                <button
                  type="button"
                  className="mac-btn"
                  disabled={saving}
                  style={{ color: data.schedule.config.autoDailyReport ? 'var(--c-green)' : 'var(--ink-3)' }}
                  onClick={() => void updateSchedule({ autoDailyReport: !data.schedule.config.autoDailyReport })}
                >
                  {data.schedule.config.autoDailyReport ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                </button>
              </div>

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                    {bi('自动生成周报', 'Auto Weekly Report')}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {data.schedule.lastWeeklyReportSkippedReason ??
                      bi(
                        '每周五 18:00 后若本周有对话，自动生成本周周报',
                        'After Fri 18:00, summarize this week if active',
                      )}
                  </div>
                </div>
                <button
                  type="button"
                  className="mac-btn"
                  disabled={saving}
                  style={{ color: data.schedule.config.autoWeeklyReport ? 'var(--c-green)' : 'var(--ink-3)' }}
                  onClick={() => void updateSchedule({ autoWeeklyReport: !data.schedule.config.autoWeeklyReport })}
                >
                  {data.schedule.config.autoWeeklyReport ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                </button>
              </div>

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                    {bi('自动生成今日计划', 'Auto Daily Plan')}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {data.schedule.lastDailyPlanSkippedReason ??
                      bi(
                        '每天 06:00 后有未完成事情或近期对话时自动生成',
                        'After 06:00, draft today’s plan when active topics or recent sessions exist',
                      )}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="toggle-auto-daily-plan"
                  className="mac-btn"
                  disabled={saving}
                  style={{ color: data.schedule.config.autoDailyPlan ? 'var(--c-green)' : 'var(--ink-3)' }}
                  onClick={() => void updateSchedule({ autoDailyPlan: !data.schedule.config.autoDailyPlan })}
                >
                  {data.schedule.config.autoDailyPlan ? bi('已开启', 'On') : bi('已关闭', 'Off')}
                </button>
              </div>

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('专注时长统计间隔', 'Focus Break Limit')}</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {bi('两次提问间隔不超过该时间，算作连续专注', 'Max pause between prompts counted as continuous focus')}
                  </div>
                </div>
                <div className="mac-seg mono">
                  {[5, 10, 20].map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={`mac-seg-btn ${gap === v ? 'on' : ''}`}
                      onClick={() => {
                        onChangeGap(v);
                        onToast(bi(`专注统计间隔已切换为 ${v} 分钟`, `Focus break limit set to ${v}m`));
                      }}
                    >
                      {v}m
                    </button>
                  ))}
                </div>
              </div>

              <div
                className="hair-t"
                style={{
                  padding: '12px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                }}
              >
                <div>
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('默认 CLI', 'Default CLI')}</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 2 }}>
                    {bi('定时任务默认使用的本机 CLI', 'Preferred local CLI for scheduled tasks')}
                  </div>
                </div>
                <MacSelect
                  disabled={saving}
                  value={data.runner.cli}
                  onChange={(val) => void updateRunnerCli(val as CliRunnerKind)}
                  ariaLabel={bi('默认 CLI', 'Default CLI')}
                  align="right"
                  menuMinWidth={150}
                  options={(() => {
                    const labelOf = (id: string) =>
                      id === 'claude'
                        ? 'Claude Code'
                        : id === 'codex'
                          ? 'Codex'
                          : id === 'agy'
                            ? 'Antigravity'
                            : id === 'opencode'
                              ? 'OpenCode'
                              : id === 'pi'
                                ? 'Pi'
                                : id === 'dsh'
                                  ? 'DeepSeek Harness'
                                  : id;
                    const installed = data.detectedRunners.filter((r) => r.installed);
                    const opts: { value: string; label: string }[] = [
                      { value: 'auto', label: bi('自动选择', 'Auto') },
                      ...installed.map((r) => ({ value: r.id, label: labelOf(r.id) })),
                    ];
                    if (
                      data.runner.cli !== 'auto' &&
                      !opts.some((o) => o.value === data.runner.cli)
                    ) {
                      opts.push({
                        value: data.runner.cli,
                        label: `${labelOf(data.runner.cli)} (${bi('未安装', 'Not installed')})`,
                      });
                    }
                    return opts;
                  })()}
                />
              </div>
            </div>
          ) : (
            <>
              {/* Local MCP Installation via add-mcp + manual JSON fallback */}
              <div className="hair-all" style={{ borderRadius: 9, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('接入本地 MCP', 'Connect Local MCP')}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 1 }}>
                      {bi(
                        '一条命令自动写入 Antigravity、Claude Code、Codex、Cursor、OpenCode 等 28+ 客户端',
                        'Auto-installs into Antigravity, Claude Code, Codex, Cursor, OpenCode, and 28+ clients',
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="mac-btn"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(npxMcpCmd)
                        .then(() => onToast(bi('已复制 MCP 安装命令', 'MCP install command copied')))
                        .catch(() => onToast(bi('复制失败', 'Copy failed')));
                    }}
                  >
                    <Copy size={13} strokeWidth={1.6} />
                    <span>{bi('复制命令', 'Copy')}</span>
                  </button>
                </div>

                <pre
                  className="mono hair-all"
                  style={{
                    margin: 0,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--subtle)',
                    color: 'var(--ink)',
                    fontSize: 12,
                    overflowX: 'auto',
                  }}
                >
                  {npxMcpCmd}
                </pre>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 11.5, color: 'var(--ink-3)' }}>
                  <button
                    type="button"
                    onClick={() => setShowManualMcpJson((v) => !v)}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      color: 'var(--ink-2)',
                      fontSize: 11.5,
                      cursor: 'pointer',
                    }}
                  >
                    {showManualMcpJson
                      ? bi('收起手动 JSON 配置 ▴', 'Hide manual JSON ▴')
                      : bi('或手动粘贴 JSON 配置 ▾', 'Or paste JSON manually ▾')}
                  </button>
                  <button
                    type="button"
                    className="mac-btn"
                    style={{ height: 26, fontSize: 12 }}
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(mcpJson)
                        .then(() => onToast(bi('已复制 MCP JSON 配置', 'MCP JSON copied')))
                        .catch(() => onToast(bi('复制失败', 'Copy failed')));
                    }}
                  >
                    <Copy size={12} strokeWidth={1.6} />
                    <span>{bi('复制 JSON', 'Copy JSON')}</span>
                  </button>
                </div>

                {showManualMcpJson && (
                  <pre
                    className="mono hair-all"
                    style={{
                      margin: 0,
                      padding: 10,
                      borderRadius: 7,
                      background: 'var(--subtle)',
                      color: 'var(--ink-2)',
                      fontSize: 11.5,
                      overflowX: 'auto',
                    }}
                  >
                    {mcpJson}
                  </pre>
                )}
              </div>

              {/* Agent Skills Installation via npx skills add + local fallback */}
              <div className="hair-all" style={{ borderRadius: 9, padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('安装 Agent Skills', 'Install Agent Skills')}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 1 }}>
                      {bi(
                        '兼容 Claude Code、Codex、Cursor、Antigravity、OpenCode 等 30+ 编程工具',
                        'Works with Claude Code, Codex, Cursor, Antigravity, OpenCode, and 30+ tools',
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="mac-btn"
                    onClick={() => {
                      void navigator.clipboard
                        .writeText(npxSkillsCmd)
                        .then(() => onToast(bi('已复制安装命令', 'Command copied')))
                        .catch(() => onToast(bi('复制失败', 'Copy failed')));
                    }}
                  >
                    <Copy size={13} strokeWidth={1.6} />
                    <span>{bi('复制命令', 'Copy')}</span>
                  </button>
                </div>

                <pre
                  className="mono hair-all"
                  style={{
                    margin: 0,
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--subtle)',
                    color: 'var(--ink)',
                    fontSize: 12,
                    overflowX: 'auto',
                  }}
                >
                  {npxSkillsCmd}
                </pre>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 11.5, color: 'var(--ink-3)' }}>
                  <span>{bi('或离线一键软链到 ~/.agents · ~/.claude · ~/.codex', 'Or symlink locally into ~/.agents · ~/.claude · ~/.codex')}</span>
                  <button
                    type="button"
                    className="mac-btn"
                    style={{ height: 26, fontSize: 12 }}
                    disabled={installingSkills}
                    onClick={() => void handleInstallSkills()}
                  >
                    {installingSkills ? bi('安装中…', 'Installing…') : bi('本机一键安装', 'Install Locally')}
                  </button>
                </div>
              </div>

              {/* Persisted Recent Runs with Undo */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
                  {bi('AI 自动整理记录（可撤销）', 'AI Action History')}
                </div>
                {runsLoading && runs.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: 'var(--ink-3)' }}>
                    {bi('加载分析记录中…', 'Loading action history…')}
                  </div>
                ) : runs.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: 'var(--ink-3)' }}>
                    {bi('暂无分析写入记录。', 'No analysis runs recorded yet.')}
                  </div>
                ) : (
                  <div className="hair-all" style={{ borderRadius: 9, overflowX: 'hidden', maxHeight: 200, overflowY: 'auto', flexShrink: 0 }}>
                    {runs.map((r, i) => {
                      const totalWrites = r.topicLinks + r.annotations + r.insights;
                      return (
                        <div
                          key={r.id}
                          className={i > 0 ? 'hair-t' : ''}
                          style={{
                            padding: '9px 14px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div className="mono truncate" style={{ fontSize: 12, fontWeight: 500 }}>
                              {r.analyzer} · {r.engine}
                            </div>
                            <div className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)', marginTop: 1 }}>
                              {formatLocalDate(r.createdAt)} {formatLocalTime(r.createdAt)} ·{' '}
                              {bi(
                                `归属 ${r.topicLinks} / 小结 ${r.annotations} / 报告 ${r.insights}`,
                                `links ${r.topicLinks} / notes ${r.annotations} / reports ${r.insights}`,
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="mac-btn"
                            disabled={totalWrites === 0 || undoingId === r.id}
                            onClick={() => void handleUndoRun(r.id)}
                            title={bi(
                              '仅撤回该次分析写入的记录，不删原始对话、不动手动修改',
                              'Reverts only rows written by this run; preserves raw sessions and manual edits',
                            )}
                          >
                            <RotateCcw size={12} strokeWidth={1.6} />
                            <span>
                              {totalWrites === 0
                                ? bi('已撤', 'Undone')
                                : undoingId === r.id
                                  ? bi('撤销中…', 'Undoing…')
                                  : bi('撤销', 'Undo')}
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Version & Updates Footer Strip */}
        <div
          className="hair-t"
          data-testid="settings-version-strip"
          style={{
            padding: '10px 20px',
            background: 'var(--subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="mono" style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
              {data?.version ?? updateStatus?.currentVersion
                ? `idid v${data?.version ?? updateStatus?.currentVersion}`
                : 'idid'}
            </span>
            {!isDemo && updateStatus?.hasUpdate && updateStatus.latestVersion && onOpenUpdateModal ? (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenUpdateModal();
                }}
                style={{
                  fontSize: 11.5,
                  fontWeight: 500,
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--line)',
                  cursor: 'pointer',
                }}
              >
                {bi(`发现新版 v${updateStatus.latestVersion}`, `New v${updateStatus.latestVersion}`)}
              </button>
            ) : !isDemo && updateStatus?.checkedAt && !updateStatus.checkError ? (
              <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                {bi('已是最新', 'Up to date')}
              </span>
            ) : null}
          </div>

          {!isDemo && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="mac-btn"
                style={{
                  height: 26,
                  fontSize: 12,
                  color: (data?.updateCheck ?? updateStatus?.updateCheckEnabled ?? true) ? 'var(--c-green)' : 'var(--ink-3)',
                }}
                disabled={saving}
                onClick={() =>
                  void toggleUpdateCheck(!(data?.updateCheck ?? updateStatus?.updateCheckEnabled ?? true))
                }
                title={bi('启动时后台静默检查是否有新版本（24 小时缓存）', 'Quietly check for updates on launch (24h cache)')}
              >
                {(data?.updateCheck ?? updateStatus?.updateCheckEnabled ?? true)
                  ? bi('自动检查：开', 'Auto-check: On')
                  : bi('自动检查：关', 'Auto-check: Off')}
              </button>
              <button
                type="button"
                className="mac-btn"
                style={{ height: 26, fontSize: 12 }}
                disabled={checkingUpdate}
                onClick={() => void handleCheckUpdates()}
              >
                {checkingUpdate ? bi('检查中…', 'Checking…') : bi('检查更新', 'Check for updates')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
