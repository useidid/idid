import { useEffect, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy, RefreshCw, X } from 'lucide-react';
import {
  api,
  computeReportPeriodRange,
  computeSteppedReportRange,
  formatLocalDate,
  mapPresetToGranularityOffset,
  startOfLocalWeekMonday,
} from '../api.ts';
import type {
  CliRunnerId,
  DetectedRunner,
  InsightRangePreset,
  ModelOption,
  PromptPlugin,
  ReportGranularity,
  ReportPeriodPreset,
  RunBatchMode,
  RunnerJob,
  ScopeFilter,
  UnclassifiedRangeCounts,
} from '../api.ts';
import { useI18n } from '../i18n.ts';
import { AgentMark } from './AgentBadge.tsx';
import { MacSelect } from './MacSelect.tsx';

export type ClassifyRangePreset = '7d' | '30d' | 'all';

const INSIGHT_PLUGIN_OPTIONS = [
  {
    id: 'insight-double-loop',
    zhLabel: '习惯与规则',
    enLabel: 'Habits & Rules',
    zhDesc: '从反复返工的对话里，总结出可以直接写进 AGENTS.md 的协作规则。',
    enDesc: 'Spot recurring rework habits and turn them into rules for AGENTS.md.',
  },
  {
    id: 'insight-drucker',
    zhLabel: '时间与投入',
    enLabel: 'Time & Focus',
    zhDesc: '看清时间花在主线还是杂活上，找出最值得投入的事。',
    enDesc: 'See whether your time goes to core work or distractions, and spot what pays off most.',
  },
  {
    id: 'insight-munger',
    zhLabel: '决策与取舍',
    enLabel: 'Decisions & Trade-offs',
    zhDesc: '回顾关键方案的改动和弯路，看看哪些早点做减法更好。',
    enDesc: 'Review key design pivots and detours to see where simplifying earlier would have helped.',
  },
  {
    id: 'insight-aar',
    zhLabel: '卡点与作息',
    enLabel: 'Blockers & Habits',
    zhDesc: '找出经常卡住、报错中断和深夜加班的原因。',
    enDesc: 'Find what triggers stuck loops, tool errors, and late-night sessions.',
  },
] as const;

type InsightPluginId = (typeof INSIGHT_PLUGIN_OPTIONS)[number]['id'];

function isInsightPlugin(id: string | undefined): boolean {
  return id === 'self-mirror' || INSIGHT_PLUGIN_OPTIONS.some((o) => o.id === id);
}

function normalizeInsightPluginId(id: string | undefined): InsightPluginId {
  const hit = INSIGHT_PLUGIN_OPTIONS.find((o) => o.id === id);
  return hit ? hit.id : 'insight-double-loop';
}

export interface RunRequest {
  pluginId: string;
  from?: string;
  to?: string;
  rangeLabel?: string;
  initialRange?: ClassifyRangePreset;
  initialInsightRange?: InsightRangePreset;
  initialReportPreset?: ReportPeriodPreset;
  topicId?: string;
  topicName?: string;
  hasManualProgress?: boolean;
}

type RunnerChoice = CliRunnerId | 'copy';

interface SavedModelPref {
  model: string;
  custom: boolean;
  effort: string;
}

type ModelPrefMap = Partial<Record<CliRunnerId, SavedModelPref>>;

interface RunnerModelCache {
  models: ModelOption[];
  loading: boolean;
}

const LAST_CHOICE_KEY = 'idid_last_confirmed_runner_v1';
const MODEL_PREFS_KEY = 'idid_runner_model_prefs_v1';
const CUSTOM_MODEL_SENTINEL = '__custom__';
const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const VALID_CLI_IDS = new Set<string>(['codex', 'claude', 'agy', 'opencode', 'pi', 'dsh']);

function loadSavedChoice(): RunnerChoice | null {
  try {
    const v = localStorage.getItem(LAST_CHOICE_KEY);
    if (v === 'copy' || (v !== null && VALID_CLI_IDS.has(v))) return v as RunnerChoice;
    return null;
  } catch {
    return null;
  }
}

function saveChoice(choice: RunnerChoice): void {
  try {
    localStorage.setItem(LAST_CHOICE_KEY, choice);
  } catch {
    // ignore storage errors
  }
}

function loadModelPrefs(): ModelPrefMap {
  try {
    const raw = localStorage.getItem(MODEL_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as ModelPrefMap) : {};
  } catch {
    return {};
  }
}

function saveModelPref(cli: CliRunnerId, pref: SavedModelPref): void {
  try {
    const next = { ...loadModelPrefs(), [cli]: pref };
    localStorage.setItem(MODEL_PREFS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function extractEmbeddedAgyEffort(model: string | null | undefined): string | null {
  if (!model) return null;
  const match = /(?:-(none|low|medium|high|xhigh|max)|\((None|Low|Medium|High|XHigh|Max)\))$/i.exec(model.trim());
  return (match?.[1] ?? match?.[2])?.toLowerCase() ?? null;
}

const BATCH_LIMIT = 45;
const MAX_CONCURRENT_JOBS = 4;

function modalJobConflict(
  runningJobs: RunnerJob[],
  pluginId: string,
  topicId?: string,
  scope?: ScopeFilter,
  bi?: (zh: string, en: string) => string,
): string | null {
  const t = bi ?? ((zh: string) => zh);
  if (runningJobs.length >= MAX_CONCURRENT_JOBS) {
    return t(
      `当前已有 ${runningJobs.length} 个任务并行运行（上限 ${MAX_CONCURRENT_JOBS} 个），请等一个完成后再启动`,
      `${runningJobs.length} jobs are already running (max ${MAX_CONCURRENT_JOBS}). Wait for one to finish.`,
    );
  }
  const isTree = (id: string) => id === 'auto-classify' || id === 'topic-consolidate';
  const scopeSuffix = scope && scope !== 'all' ? `:${scope}` : '';
  const wantKey =
    isTree(pluginId)
      ? 'topic-tree'
      : pluginId === 'topic-progress'
        ? `topic-progress:${topicId ?? 'all'}`
        : `${pluginId}${scopeSuffix}`;
  for (const j of runningJobs) {
    if (isTree(pluginId) && isTree(j.pluginId)) {
      return t(
        `「${j.pluginName}」正在整理全部事情，避免冲突请等它完成后再启动`,
        `"${j.pluginName}" is updating your topics. Wait for it to finish first.`,
      );
    }
    const existingKey =
      j.targetKey ??
      (isTree(j.pluginId) ? 'topic-tree' : j.pluginId);
    if (existingKey === wantKey) {
      return t(
        `「${j.pluginName}」正在运行中，请等它完成或先停止`,
        `"${j.pluginName}" is already running.`,
      );
    }
  }
  return null;
}

function formatSyncAgo(lastSyncAt: number | null | undefined, bi: (zh: string, en: string) => string): string {
  if (!lastSyncAt) return bi('尚未同步', 'Not synced yet');
  const diffSec = Math.max(0, Math.floor((Date.now() - lastSyncAt) / 1000));
  if (diffSec < 60) return bi('刚刚同步', 'Synced just now');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return bi(`上次同步于 ${mins} 分钟前`, `Last synced ${mins}m ago`);
  const hrs = Math.floor(mins / 60);
  return bi(`上次同步于 ${hrs} 小时前`, `Last synced ${hrs}h ago`);
}

interface RunConfirmModalProps {
  request: RunRequest | null;
  plugins: PromptPlugin[];
  runningJobs: RunnerJob[];
  workScope?: ScopeFilter;
  hasScopeConfig?: boolean;
  syncing?: boolean;
  lastSyncAt?: number | null;
  onSyncNow?: () => Promise<void>;
  onClose: () => void;
  onConfirmCli: (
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
  ) => Promise<void>;
  onConfirmCopy: (
    pluginId: string,
    opts: {
      from?: string;
      to?: string;
      topicId?: string;
      topicName?: string;
      force?: boolean;
      scope?: ScopeFilter;
    },
  ) => Promise<void>;
}

export function RunConfirmModal({
  request,
  plugins,
  runningJobs,
  workScope = 'all',
  hasScopeConfig = false,
  syncing = false,
  lastSyncAt = null,
  onSyncNow,
  onClose,
  onConfirmCli,
  onConfirmCopy,
}: RunConfirmModalProps) {
  const { bi, fmtMonthDay, pluginCopy } = useI18n();
  const [runners, setRunners] = useState<DetectedRunner[]>([]);
  const [loading, setLoading] = useState(false);
  const [choice, setChoice] = useState<RunnerChoice | null>(null);
  const [modelCache, setModelCache] = useState<Partial<Record<CliRunnerId, RunnerModelCache>>>({});
  const [modelSelect, setModelSelect] = useState<string>('');
  const [customModel, setCustomModel] = useState<string>('');
  const [effortSelect, setEffortSelect] = useState<string>('');
  const [classifyRange, setClassifyRange] = useState<ClassifyRangePreset>('7d');
  const [insightRange, setInsightRange] = useState<InsightRangePreset>('7d');
  const [insightTab, setInsightTab] = useState<InsightPluginId>('insight-double-loop');
  const [insightScope, setInsightScope] = useState<'single' | 'all'>('single');
  const [reportGranularity, setReportGranularity] = useState<ReportGranularity>('week');
  const [reportOffset, setReportOffset] = useState<number>(0);
  const [customStart, setCustomStart] = useState<string>(() =>
    formatLocalDate(startOfLocalWeekMonday(Date.now())),
  );
  const [customEnd, setCustomEnd] = useState<string>(() => formatLocalDate(Date.now()));
  const [rangeCounts, setRangeCounts] = useState<UnclassifiedRangeCounts | null>(null);
  const [updatedCounts, setUpdatedCounts] = useState<UnclassifiedRangeCounts | null>(null);
  const [syncingInline, setSyncingInline] = useState(false);
  const [batchMode, setBatchMode] = useState<RunBatchMode>('single');
  const [organizeTab, setOrganizeTab] = useState<'auto-classify' | 'topic-consolidate'>('auto-classify');
  const [selectedScope, setSelectedScope] = useState<ScopeFilter>(workScope);
  const [runnerHasScopeConfig, setRunnerHasScopeConfig] = useState(hasScopeConfig);
  const [runnerPickerOpen, setRunnerPickerOpen] = useState(false);
  const [showUninstalledRunners, setShowUninstalledRunners] = useState(false);
  const [copiedMcpInstall, setCopiedMcpInstall] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const isOrganizeModal =
    request?.pluginId === 'auto-classify' || request?.pluginId === 'topic-consolidate';
  const isInsightModal = isInsightPlugin(request?.pluginId);
  const isReportModal = request?.pluginId === 'weekly-report';
  const isDailyPlan = request?.pluginId === 'daily-plan';
  const activePluginId = isOrganizeModal
    ? organizeTab
    : isInsightModal
      ? insightTab
      : (request?.pluginId ?? '');
  const plugin = activePluginId ? plugins.find((p) => p.id === activePluginId) ?? null : null;
  const isClassify = activePluginId === 'auto-classify';
  const isConsolidate = activePluginId === 'topic-consolidate';
  const isTopicProgress = activePluginId === 'topic-progress';
  const isMirror = isInsightModal;

  const applySavedModelPref = (cli: CliRunnerId) => {
    const pref = loadModelPrefs()[cli];
    if (!pref) {
      setModelSelect('');
      setCustomModel('');
      setEffortSelect('');
      return;
    }
    if (pref.custom) {
      setModelSelect(CUSTOM_MODEL_SENTINEL);
      setCustomModel(pref.model);
    } else {
      setModelSelect(pref.model);
      setCustomModel('');
    }
    setEffortSelect(pref.effort);
  };

  useEffect(() => {
    if (!request) return;
    let alive = true;
    setLoading(true);
    setChoice(null);
    setModelSelect('');
    setCustomModel('');
    setEffortSelect('');
    setClassifyRange(request.initialRange ?? '7d');
    setInsightRange(request.initialInsightRange ?? '7d');
    setInsightTab(normalizeInsightPluginId(request.pluginId));
    setInsightScope('single');
    const mappedReport = mapPresetToGranularityOffset(request.initialReportPreset ?? 'this_week');
    setReportGranularity(mappedReport.granularity);
    setReportOffset(mappedReport.offset);
    setCustomStart(formatLocalDate(startOfLocalWeekMonday(Date.now())));
    setCustomEnd(formatLocalDate(Date.now()));
    setRangeCounts(null);
    setUpdatedCounts(null);
    setBatchMode('single');
    setOrganizeTab(request.pluginId === 'topic-consolidate' ? 'topic-consolidate' : 'auto-classify');
    setSelectedScope(workScope);
    setRunnerHasScopeConfig(hasScopeConfig);
    setRunnerPickerOpen(false);
    setShowUninstalledRunners(false);

    const fetchers: Promise<unknown>[] = [
      api.runners().then((res) => {
        if (!alive) return;
        setRunners(res.detected);
        if (typeof res.hasScopeConfig === 'boolean') setRunnerHasScopeConfig(res.hasScopeConfig);
        const saved = loadSavedChoice();
        let restored = false;
        if (saved === 'copy') {
          setChoice('copy');
          restored = true;
        } else if (saved !== null) {
          const found = res.detected.find((r) => r.id === saved);
          if (found && found.installed) {
            setChoice(saved);
            applySavedModelPref(saved);
            restored = true;
          }
        }
        setRunnerPickerOpen(!restored);
      }),
    ];

    if (request.pluginId === 'auto-classify' || request.pluginId === 'topic-consolidate') {
      fetchers.push(
        api
          .unclassified({ days: 7, limit: 1 })
          .then((res) => {
            if (alive) {
              setRangeCounts(res.counts ?? { days7: res.total, days30: res.total, all: res.total });
              setUpdatedCounts(res.updatedCounts ?? { days7: 0, days30: 0, all: 0 });
            }
          })
          .catch(() => {
            if (alive) {
              setRangeCounts(null);
              setUpdatedCounts(null);
            }
          }),
      );
    }

    Promise.all(fetchers).finally(() => {
      if (alive) setLoading(false);
    });

    return () => {
      alive = false;
    };
  }, [request]);

  // Non-blocking model discovery for chosen CLI (supports instant fallback + async refresh for agy/opencode/pi)
  useEffect(() => {
    if (!request || !choice || choice === 'copy') return;
    const cli = choice;
    let alive = true;

    api
      .runnerModels(cli, { fast: true })
      .then((fastRes) => {
        if (!alive) return;
        setModelCache((prev) => ({
          ...prev,
          [cli]: { models: fastRes.models, loading: fastRes.loading },
        }));
        if (fastRes.loading) {
          api
            .runnerModels(cli)
            .then((fullRes) => {
              if (!alive) return;
              setModelCache((prev) => ({
                ...prev,
                [cli]: { models: fullRes.models, loading: false },
              }));
            })
            .catch(() => {
              if (!alive) return;
              setModelCache((prev) => ({
                ...prev,
                [cli]: { models: prev[cli]?.models ?? fastRes.models, loading: false },
              }));
            });
        }
      })
      .catch(() => {});

    return () => {
      alive = false;
    };
  }, [request, choice]);

  if (!request) return null;

  const title = isOrganizeModal
    ? isConsolidate
      ? bi('整理全部事情', 'Reorganize Topics')
      : bi('归类新对话', 'Classify New')
    : isTopicProgress
      ? bi(`更新「${request.topicName ?? '事情'}」进展总结`, `Refresh "${request.topicName ?? 'Topic'}" Progress`)
      : request.pluginId === 'weekly-report'
        ? bi('生成周期报告', 'Generate Report')
        : isDailyPlan
          ? bi('生成今日计划', 'Generate Daily Plan')
          : isMirror
            ? bi('生成深度洞察', 'Generate Insight')
            : plugin
              ? pluginCopy(plugin).name
              : request.pluginId;

  const pickRange = (counts: UnclassifiedRangeCounts | null): number | null => {
    if (!counts) return null;
    return classifyRange === '7d' ? counts.days7 : classifyRange === '30d' ? counts.days30 : counts.all;
  };
  const selectedUnclassified = isClassify ? pickRange(rangeCounts) : null;
  const selectedUpdated = isClassify ? (pickRange(updatedCounts) ?? 0) : 0;
  const selectedCount = selectedUnclassified !== null ? selectedUnclassified + selectedUpdated : null;
  const totalForRange = (key: 'days7' | 'days30' | 'all'): number | undefined => {
    if (!rangeCounts) return undefined;
    return rangeCounts[key] + (updatedCounts?.[key] ?? 0);
  };
  const isInsightAll = isInsightModal && insightScope === 'all' && choice !== 'copy';
  const conflictReason = (() => {
    if (isInsightAll) {
      if (runningJobs.length >= MAX_CONCURRENT_JOBS) {
        return bi(
          `当前已有 ${runningJobs.length} 个任务并行运行（上限 ${MAX_CONCURRENT_JOBS} 个），请等一个完成后再启动`,
          `${runningJobs.length} jobs are already running (max ${MAX_CONCURRENT_JOBS}). Wait for one to finish.`,
        );
      }
      const scopeSuffix = selectedScope !== 'all' ? `:${selectedScope}` : '';
      const runnable = INSIGHT_PLUGIN_OPTIONS.filter(
        (opt) => !runningJobs.some((j) => (j.targetKey ?? j.pluginId) === `${opt.id}${scopeSuffix}`),
      );
      if (runnable.length === 0) {
        return bi('全部 4 个洞察视角已在运行中', 'All 4 insight perspectives are already running.');
      }
      return null;
    }
    return modalJobConflict(
      runningJobs,
      activePluginId,
      request.topicId,
      isReportModal || isMirror || isDailyPlan ? selectedScope : undefined,
      bi,
    );
  })();

  const handleInlineSync = async () => {
    if (!onSyncNow || syncing || syncingInline) return;
    setSyncingInline(true);
    try {
      await onSyncNow();
      const res = await api.unclassified({ days: 7, limit: 1 });
      setRangeCounts(res.counts ?? { days7: res.total, days30: res.total, all: res.total });
      setUpdatedCounts(res.updatedCounts ?? { days7: 0, days30: 0, all: 0 });
    } catch {
      // toast handled by App
    } finally {
      setSyncingInline(false);
    }
  };

  const showBatchModePicker = isClassify && selectedCount !== null && selectedCount > BATCH_LIMIT;
  const effectiveBatchMode: RunBatchMode = showBatchModePicker ? batchMode : 'single';
  const estimatedBatches =
    selectedCount !== null && selectedCount > BATCH_LIMIT ? Math.ceil(selectedCount / BATCH_LIMIT) : 1;

  const steppedReportRange =
    isReportModal && reportGranularity !== 'custom'
      ? computeSteppedReportRange(reportGranularity, reportOffset)
      : null;
  const reportRange = isReportModal
    ? reportGranularity === 'custom'
      ? computeReportPeriodRange('custom', { customStart, customEnd })
      : steppedReportRange
    : null;
  const reportInvalid = Boolean(isReportModal && reportRange && !reportRange.valid);
  const reportKindLabel = reportRange
    ? reportRange.kind === 'daily'
      ? bi('日报', 'Daily')
      : reportRange.kind === 'monthly'
        ? bi('月报', 'Monthly')
        : reportRange.kind === 'yearly'
          ? bi('年报', 'Annual')
          : bi('周报', 'Weekly')
    : '';

  const reportStepperLabel = (() => {
    if (!steppedReportRange || reportGranularity === 'custom') return '';
    const EN_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    if (reportGranularity === 'day') {
      const prefix =
        reportOffset === 0
          ? bi('今天', 'Today')
          : reportOffset === -1
            ? bi('昨天', 'Yesterday')
            : reportOffset === -2
              ? bi('前天', '2 days ago')
              : bi(`${Math.abs(reportOffset)} 天前`, `${Math.abs(reportOffset)}d ago`);
      return `${prefix} · ${steppedReportRange.from}`;
    }
    if (reportGranularity === 'week') {
      const span = `${fmtMonthDay(steppedReportRange.from)} – ${fmtMonthDay(steppedReportRange.endInclusive)}`;
      const prefix =
        reportOffset === 0
          ? bi('本周', 'This week')
          : reportOffset === -1
            ? bi('上周', 'Last week')
            : bi(`${Math.abs(reportOffset)} 周前`, `${Math.abs(reportOffset)}w ago`);
      return `${prefix} · ${span}`;
    }
    if (reportGranularity === 'month') {
      const monthStr = bi(
        `${steppedReportRange.year} 年 ${steppedReportRange.month} 月`,
        `${EN_MON[steppedReportRange.month - 1] ?? steppedReportRange.month} ${steppedReportRange.year}`,
      );
      if (reportOffset === 0) return `${bi('本月', 'This month')} · ${monthStr}`;
      if (reportOffset === -1) return `${bi('上月', 'Last month')} · ${monthStr}`;
      return monthStr;
    }
    const yearStr = bi(`${steppedReportRange.year} 年`, `${steppedReportRange.year}`);
    if (reportOffset === 0) return `${bi('今年', 'This year')} · ${yearStr}`;
    if (reportOffset === -1) return `${bi('去年', 'Last year')} · ${yearStr}`;
    return yearStr;
  })();

  const computeEffectiveRange = (): { from?: string; to?: string; label: string } => {
    if (isReportModal && reportRange) {
      if (!reportRange.valid) {
        return { from: undefined, to: undefined, label: bi('请选择有效日期区间', 'select a valid date range') };
      }
      const label =
        reportRange.days === 1
          ? reportRange.from
          : bi(`${reportRange.from} 至 ${reportRange.endInclusive}`, `${reportRange.from} to ${reportRange.endInclusive}`);
      return { from: reportRange.from, to: reportRange.to, label };
    }
    if (isInsightModal) {
      if (insightRange === 'all') {
        return { from: undefined, to: undefined, label: bi('全部历史', 'all history') };
      }
      const now = Date.now();
      const days = insightRange === '90d' ? 90 : insightRange === '30d' ? 30 : 7;
      const from = formatLocalDate(now - days * 86_400_000);
      const to = formatLocalDate(now + 86_400_000);
      return { from, to, label: bi(`近 ${days} 天`, `last ${days} days`) };
    }
    if (!isClassify) {
      return {
        from: request.from,
        to: request.to,
        label:
          request.rangeLabel ??
          (request.from || request.to
            ? `${request.from ?? bi('不限', 'any')} – ${request.to ?? bi('当前', 'now')}`
            : bi('默认周期', 'default period')),
      };
    }
    if (classifyRange === 'all') {
      return { from: undefined, to: undefined, label: bi('全部历史', 'all history') };
    }
    const now = Date.now();
    const days = classifyRange === '30d' ? 30 : 7;
    const from = formatLocalDate(now - days * 86_400_000);
    const to = formatLocalDate(now + 86_400_000);
    return { from, to, label: bi(`近 ${days} 天`, `last ${days} days`) };
  };

  const effectiveRange = computeEffectiveRange();
  const rangeText = effectiveRange.label;
  const forceProgress = Boolean(isTopicProgress && request.hasManualProgress);
  const activeInsightOpt = INSIGHT_PLUGIN_OPTIONS.find((o) => o.id === insightTab) ?? INSIGHT_PLUGIN_OPTIONS[0];

  const selectedScopeTag =
    selectedScope === 'work'
      ? bi('（仅工作）', ' (Work only)')
      : selectedScope === 'personal'
        ? bi('（仅个人）', ' (Personal only)')
        : '';

  const scopeDesc = isClassify
    ? selectedCount !== null
      ? selectedCount === 0
        ? bi(
            `${rangeText}内暂无待归类对话，可扩大范围或切到「整理全部事情」。`,
            `No pending sessions in ${rangeText}. Choose a wider range or switch to Reorganize Topics.`,
          )
        : selectedUpdated > 0
          ? bi(
              `将整理 ${rangeText} 内 ${selectedUnclassified ?? 0} 条新对话与 ${selectedUpdated} 条有新进展的对话。`,
              `Will classify ${selectedUnclassified ?? 0} new and ${selectedUpdated} updated sessions from ${rangeText}.`,
            )
          : bi(
              `将整理 ${rangeText} 内 ${selectedCount} 条待归类对话。`,
              `Will classify ${selectedCount} pending sessions from ${rangeText}.`,
            )
      : bi(
          `将整理 ${rangeText} 内的待归类对话。`,
          `Will classify pending sessions from ${rangeText}.`,
        )
    : isConsolidate
      ? bi(
          '整理已有事情：合并重复、调整层级并刷新进展。',
          'Reorganizes existing topics: merges duplicates, tidies hierarchy, and refreshes progress.',
        )
      : isTopicProgress
        ? bi(
            `基于「${request.topicName ?? '当前事情'}」的关联对话更新现状、下一步与关键节点。`,
            `Updates status, next step, and milestones from sessions linked to "${request.topicName ?? 'this topic'}".`,
          )
        : isMirror
          ? insightScope === 'all'
            ? bi(
                `范围：${rangeText}${selectedScopeTag}，并行生成全部 4 个复盘视角。`,
                `Range: ${rangeText}${selectedScopeTag}. Runs all 4 review perspectives in parallel.`,
              )
            : bi(
                `分析范围：${rangeText}${selectedScopeTag}。${activeInsightOpt.zhDesc}`,
                `Range: ${rangeText}${selectedScopeTag}. ${activeInsightOpt.enDesc}`,
              )
          : isReportModal && reportRange
            ? reportRange.valid
              ? bi(
                  `将汇总 ${rangeText}${selectedScopeTag}（共 ${reportRange.days} 天）的对话与统计，生成「${reportKindLabel}」。`,
                  `Will summarize sessions and stats from ${rangeText}${selectedScopeTag} (${reportRange.days} ${reportRange.days === 1 ? 'day' : 'days'}) into a ${reportKindLabel} report.`,
                )
              : bi(
                  '请先调整开始和结束日期，确保开始日期不晚于结束日期。',
                  'Please adjust start and end dates so the start date is on or before the end date.',
                )
            : isDailyPlan
              ? bi(
                  `结合昨日对话尾声与当前进行中、搁置和待开始的事情${selectedScopeTag}，整理 3–5 条今日优先项。`,
                  `Combines yesterday’s closing turns with active, stalled, and planned topics${selectedScopeTag} into 3–5 priorities for today.`,
                )
              : bi(
                  `将基于 ${rangeText} 的有效对话运行该分析。`,
                  `Will run this analysis over sessions from ${rangeText}.`,
                );

  const selectedRunner = choice && choice !== 'copy' ? runners.find((r) => r.id === choice) ?? null : null;
  const activeModelsState = selectedRunner ? modelCache[selectedRunner.id] : undefined;
  const discoveredModels = activeModelsState?.models ?? [];
  const modelsLoading = activeModelsState?.loading ?? false;

  const isCustomModel = modelSelect === CUSTOM_MODEL_SENTINEL;
  const explicitModel = isCustomModel ? customModel.trim() : modelSelect;
  const effectiveModelId = explicitModel || selectedRunner?.defaultModel || null;
  const activeModelOpt = effectiveModelId
    ? discoveredModels.find((m) => m.id === effectiveModelId || m.label === effectiveModelId) ?? null
    : null;

  const agyEmbeddedTier =
    selectedRunner?.id === 'agy' ? extractEmbeddedAgyEffort(activeModelOpt?.id ?? effectiveModelId) : null;
  const isEffortEmbedded = Boolean(activeModelOpt?.effortEmbedded || agyEmbeddedTier);

  let effortMode: 'embedded' | 'unsupported' | 'selectable' = 'selectable';
  let supportedEfforts: string[] = [];
  let defaultEffortHint: string | null = null;

  if (selectedRunner) {
    if (!selectedRunner.effortSupported) {
      effortMode = 'unsupported';
    } else if (isEffortEmbedded) {
      effortMode = 'embedded';
      defaultEffortHint = activeModelOpt?.defaultEffort ?? agyEmbeddedTier;
    } else if (activeModelOpt) {
      defaultEffortHint = activeModelOpt.defaultEffort;
      if (activeModelOpt.supportedEfforts.length === 0) {
        effortMode = 'unsupported';
      } else {
        effortMode = 'selectable';
        supportedEfforts = activeModelOpt.supportedEfforts;
      }
    } else {
      effortMode = 'selectable';
      supportedEfforts = FALLBACK_EFFORTS;
      defaultEffortHint = explicitModel ? null : selectedRunner.defaultEffort;
    }
  }

  const applicableEffort =
    effortMode === 'selectable' && effortSelect && supportedEfforts.includes(effortSelect) ? effortSelect : '';

  const customModelMissing = selectedRunner !== null && isCustomModel && !explicitModel;
  const effectiveModelBtnText = selectedRunner
    ? explicitModel || selectedRunner.defaultModel || bi('默认模型', 'default')
    : '';
  const confirmLabel =
    choice === 'copy'
      ? bi('复制指令', 'Copy Prompt')
      : selectedRunner
        ? customModelMissing
          ? bi('请输入自定义模型名', 'Enter model name')
          : bi(
              `确认开始（${selectedRunner.id} · ${effectiveModelBtnText}${applicableEffort ? ` · ${applicableEffort}` : ''}）`,
              `Run (${selectedRunner.id} · ${effectiveModelBtnText}${applicableEffort ? ` · ${applicableEffort}` : ''})`,
            )
        : bi('请选择 CLI', 'Choose CLI');

  const handleSelectCli = (cli: CliRunnerId) => {
    setChoice(cli);
    applySavedModelPref(cli);
    setRunnerPickerOpen(false);
  };

  const handleModelSelectChange = (nextVal: string) => {
    setModelSelect(nextVal);
    if (nextVal !== CUSTOM_MODEL_SENTINEL) setCustomModel('');
    if (selectedRunner && effortSelect) {
      const targetId = nextVal && nextVal !== CUSTOM_MODEL_SENTINEL ? nextVal : selectedRunner.defaultModel;
      const opt = targetId
        ? discoveredModels.find((m) => m.id === targetId || m.label === targetId) ?? null
        : null;
      const embedded = Boolean(
        opt?.effortEmbedded || (selectedRunner.id === 'agy' && extractEmbeddedAgyEffort(targetId)),
      );
      if (embedded || (opt && !opt.supportedEfforts.includes(effortSelect))) {
        setEffortSelect('');
      }
    }
  };

  const handleConfirm = async () => {
    if (!choice || submitting || customModelMissing || reportInvalid) return;
    if (isClassify && selectedCount === 0 && choice !== 'copy') return;
    setSubmitting(true);
    try {
      saveChoice(choice);
      const baseOpts = {
        from: isConsolidate || isTopicProgress ? undefined : effectiveRange.from,
        to: isConsolidate || isTopicProgress ? undefined : effectiveRange.to,
        ...(request.topicId ? { topicId: request.topicId } : {}),
        ...(request.topicName ? { topicName: request.topicName } : {}),
        ...(forceProgress ? { force: true } : {}),
        ...(isReportModal || isMirror || isDailyPlan ? { scope: selectedScope } : {}),
      };
      if (choice === 'copy') {
        await onConfirmCopy(activePluginId, baseOpts);
        onClose();
      } else {
        saveModelPref(choice, {
          model: explicitModel,
          custom: isCustomModel,
          effort: applicableEffort,
        });
        const targetPlugins: string | string[] =
          isInsightModal && insightScope === 'all'
            ? INSIGHT_PLUGIN_OPTIONS.map((o) => o.id)
            : activePluginId;
        await onConfirmCli(targetPlugins, choice, {
          ...baseOpts,
          model: explicitModel || null,
          effort: applicableEffort || null,
          ...(isClassify ? { mode: effectiveBatchMode, batchSize: BATCH_LIMIT } : {}),
        });
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const showSavedOutsideList =
    Boolean(modelSelect) &&
    !isCustomModel &&
    !discoveredModels.some((m) => m.id === modelSelect);

  return (
    <div className="overlay-mask" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div
          className="hair-b"
          style={{
            padding: '14px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{title}</h3>
          <button type="button" className="mac-icon-btn" onClick={onClose}>
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        <div
          className="thin-scroll modal-scroll-body"
          style={{ padding: 20, gap: 18 }}
        >
          {isOrganizeModal && (
            <div className="mac-seg" style={{ width: '100%' }}>
              <button
                type="button"
                className={`mac-seg-btn ${organizeTab === 'auto-classify' ? 'on' : ''}`}
                style={{ flex: 1, height: 28 }}
                onClick={() => setOrganizeTab('auto-classify')}
              >
                {bi('归类新对话', 'Classify New')}
              </button>
              <button
                type="button"
                className={`mac-seg-btn ${organizeTab === 'topic-consolidate' ? 'on' : ''}`}
                style={{ flex: 1, height: 28 }}
                onClick={() => setOrganizeTab('topic-consolidate')}
              >
                {bi('整理全部事情', 'Reorganize Topics')}
              </button>
            </div>
          )}

          {isInsightModal && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('复盘视角', 'Perspective')}</div>
                  <div className="mac-seg" data-testid="insight-scope-toggle">
                    <button
                      type="button"
                      className={`mac-seg-btn ${insightScope === 'single' ? 'on' : ''}`}
                      style={{ height: 24, fontSize: 11.5, padding: '0 9px' }}
                      onClick={() => setInsightScope('single')}
                    >
                      {bi('当前视角', 'Current')}
                    </button>
                    <button
                      type="button"
                      className={`mac-seg-btn ${insightScope === 'all' ? 'on' : ''}`}
                      style={{ height: 24, fontSize: 11.5, padding: '0 9px' }}
                      onClick={() => setInsightScope('all')}
                    >
                      {bi('全部 4 个视角', 'All 4 Perspectives')}
                    </button>
                  </div>
                </div>
                {insightScope === 'single' ? (
                  <div className="mac-seg" style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
                    {INSIGHT_PLUGIN_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`mac-seg-btn ${insightTab === opt.id ? 'on' : ''}`}
                        style={{ height: 28 }}
                        onClick={() => setInsightTab(opt.id)}
                      >
                        {bi(opt.zhLabel, opt.enLabel)}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div
                    data-testid="insight-all-lenses-summary"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 6,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: 'var(--subtle)',
                      border: '1px solid var(--line)',
                      fontSize: 12,
                      color: 'var(--ink-2)',
                    }}
                  >
                    {INSIGHT_PLUGIN_OPTIONS.map((opt) => (
                      <div key={opt.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Check size={12} strokeWidth={2.2} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        <span>{bi(opt.zhLabel, opt.enLabel)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('分析范围', 'Time Range')}</div>
                <div className="mac-seg" style={{ width: '100%' }}>
                  {(
                    [
                      ['7d', bi('近 7 天', '7D')],
                      ['30d', bi('近 30 天', '30D')],
                      ['90d', bi('近 90 天', '90D')],
                      ['all', bi('全部', 'All')],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`mac-seg-btn ${insightRange === val ? 'on' : ''}`}
                      style={{ flex: 1, height: 28 }}
                      onClick={() => setInsightRange(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {isReportModal && reportRange && (
            <div data-testid="report-period-picker" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('报告周期', 'Report Period')}</div>
                {reportRange.valid && (
                  <span
                    data-testid="report-period-badge"
                    className="num"
                    style={{
                      fontSize: 11.5,
                      color: 'var(--ink-2)',
                      background: 'var(--subtle)',
                      padding: '2px 8px',
                      borderRadius: 999,
                      border: '1px solid var(--line)',
                    }}
                  >
                    {reportKindLabel} · {bi(`共 ${reportRange.days} 天`, `${reportRange.days}d`)}
                  </span>
                )}
              </div>

              {/* Single-row 5-slot granularity bar */}
              <div
                className="mac-seg"
                role="tablist"
                aria-label={bi('选择报告类型', 'Select report type')}
                style={{ width: '100%', display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' }}
              >
                {(
                  [
                    ['day', bi('日报', 'Daily')],
                    ['week', bi('周报', 'Weekly')],
                    ['month', bi('月报', 'Monthly')],
                    ['year', bi('年报', 'Annual')],
                    ['custom', bi('自定义', 'Custom')],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    role="tab"
                    aria-selected={reportGranularity === val}
                    data-report-granularity={val}
                    className={`mac-seg-btn ${reportGranularity === val ? 'on' : ''}`}
                    style={{ height: 28, padding: '0 4px', fontSize: 12.5 }}
                    onClick={() => {
                      setReportGranularity(val);
                      setReportOffset(0);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Stepper bar for Daily / Weekly / Monthly / Annual, or custom start/end inputs */}
              {reportGranularity === 'custom' ? (
                <div
                  data-testid="report-custom-range"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
                    alignItems: 'end',
                    gap: 8,
                    padding: '10px 12px',
                    borderRadius: 8,
                    background: 'var(--subtle)',
                    border: '1px solid var(--line)',
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--ink-2)' }}>{bi('开始日期', 'Start Date')}</span>
                    <input
                      type="date"
                      data-testid="report-custom-start"
                      className="mac-input mono"
                      style={{ height: 32, fontSize: 12.5, padding: '4px 8px' }}
                      value={customStart}
                      onChange={(e) => setCustomStart(e.target.value)}
                    />
                  </label>
                  <span style={{ paddingBottom: 7, fontSize: 12.5, color: 'var(--ink-3)', userSelect: 'none' }}>→</span>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--ink-2)' }}>{bi('结束日期', 'End Date')}</span>
                    <input
                      type="date"
                      data-testid="report-custom-end"
                      className="mac-input mono"
                      style={{ height: 32, fontSize: 12.5, padding: '4px 8px' }}
                      value={customEnd}
                      onChange={(e) => setCustomEnd(e.target.value)}
                    />
                  </label>
                </div>
              ) : (
                <div
                  data-testid="report-date-stepper"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '5px 8px',
                    borderRadius: 8,
                    background: 'var(--subtle)',
                    border: '1px solid var(--line)',
                  }}
                >
                  <button
                    type="button"
                    data-testid="report-step-prev"
                    className="mac-icon-btn"
                    style={{ width: 28, height: 28 }}
                    title={bi('上一个周期', 'Previous period')}
                    onClick={() => setReportOffset((n) => n - 1)}
                  >
                    <ChevronLeft size={15} strokeWidth={1.7} />
                  </button>
                  <span
                    data-testid="report-stepper-label"
                    className="num truncate"
                    style={{ fontSize: 13, fontWeight: 500, color: 'var(--ink)', textAlign: 'center', flex: 1 }}
                  >
                    {reportStepperLabel}
                  </span>
                  <button
                    type="button"
                    data-testid="report-step-next"
                    className="mac-icon-btn"
                    style={{ width: 28, height: 28 }}
                    disabled={reportOffset >= 0}
                    title={bi('下一个周期', 'Next period')}
                    onClick={() => setReportOffset((n) => Math.min(0, n + 1))}
                  >
                    <ChevronRight size={15} strokeWidth={1.7} />
                  </button>
                </div>
              )}

              {reportRange.valid ? (
                <div data-testid="report-period-summary" className="num" style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                  {reportGranularity === 'custom'
                    ? reportRange.days === 1
                      ? bi(`${reportRange.from} · 1 天 · 自动归为日报`, `${reportRange.from} · 1 day · Daily report`)
                      : bi(
                          `${reportRange.from} 至 ${reportRange.endInclusive} · ${reportRange.days} 天 · 自动归为${reportKindLabel}`,
                          `${reportRange.from} to ${reportRange.endInclusive} · ${reportRange.days} days · ${reportKindLabel} report`,
                        )
                    : reportRange.days === 1
                      ? bi(`${reportRange.from} · 1 天`, `${reportRange.from} · 1 day`)
                      : bi(
                          `${reportRange.from} 至 ${reportRange.endInclusive} · ${reportRange.days} 天`,
                          `${reportRange.from} to ${reportRange.endInclusive} · ${reportRange.days} days`,
                        )}
                </div>
              ) : (
                <div data-testid="report-period-error" style={{ fontSize: 12, color: 'var(--c-rose)' }}>
                  {bi('开始日期不能晚于结束日期', 'Start date must be on or before end date')}
                </div>
              )}
            </div>
          )}

          {(isReportModal || isMirror) && (hasScopeConfig || runnerHasScopeConfig || workScope !== 'all') && (
            <div data-testid="run-scope-picker" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
                {bi('对话范围', 'Session Scope')}
              </div>
              <div className="mac-seg" style={{ width: '100%' }}>
                {(
                  [
                    ['all', bi('全部', 'All')],
                    ['work', bi('仅工作', 'Work only')],
                    ['personal', bi('仅个人', 'Personal only')],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mac-seg-btn ${selectedScope === val ? 'on' : ''}`}
                    style={{ flex: 1, height: 28 }}
                    onClick={() => setSelectedScope(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.65, color: 'var(--ink-2)' }}>{scopeDesc}</p>

          {/* Explicit Force-Override Notice when user refreshes a manually edited topic progress */}
          {forceProgress && (
            <div
              className="hair-all"
              style={{
                borderRadius: 8,
                padding: '9px 12px',
                background: 'color-mix(in srgb, var(--c-amber) 9%, var(--subtle))',
                fontSize: 12.5,
                lineHeight: 1.55,
                color: 'var(--ink)',
              }}
            >
              {bi(
                '将替换你手动编辑的进展，跑完可随时撤销。',
                'This will replace your manual progress summary. You can undo it anytime after it finishes.',
              )}
            </div>
          )}

          {/* Range Picker & Continuous Batch Mode for Auto-Classify */}
          {isClassify && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('整理范围', 'Range')}</div>
                  {onSyncNow && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-3)' }}>
                      <span>{formatSyncAgo(lastSyncAt, bi)}</span>
                      <span>·</span>
                      <button
                        type="button"
                        onClick={() => void handleInlineSync()}
                        disabled={syncing || syncingInline}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          color: 'var(--accent)',
                          fontSize: 11.5,
                          fontWeight: 500,
                          cursor: syncing || syncingInline ? 'default' : 'pointer',
                          opacity: syncing || syncingInline ? 0.55 : 1,
                        }}
                      >
                        <RefreshCw size={10.5} strokeWidth={1.8} />
                        <span>{syncing || syncingInline ? bi('同步中…', 'Syncing…') : bi('立即同步', 'Sync Now')}</span>
                      </button>
                    </div>
                  )}
                </div>
                <div className="mac-seg" style={{ width: '100%' }}>
                  {(
                    [
                      ['7d', bi('近 7 天（推荐）', '7 Days'), totalForRange('days7')],
                      ['30d', bi('近 30 天', '30 Days'), totalForRange('days30')],
                      ['all', bi('全部历史', 'All'), totalForRange('all')],
                    ] as const
                  ).map(([val, label, cnt]) => (
                    <button
                      key={val}
                      type="button"
                      className={`mac-seg-btn num ${classifyRange === val ? 'on' : ''}`}
                      style={{ flex: 1, height: 28 }}
                      onClick={() => setClassifyRange(val)}
                    >
                      {label}
                      {cnt !== undefined ? ` · ${cnt}` : ''}
                    </button>
                  ))}
                </div>
                {rangeCounts && selectedUnclassified !== null && (
                  <div className="num" style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                    {bi(
                      `${rangeText}：${selectedUnclassified} 条未归类 · ${selectedUpdated} 条有新进展`,
                      `${rangeText}: ${selectedUnclassified} unclassified · ${selectedUpdated} updated`,
                    )}
                  </div>
                )}
                {syncing && selectedCount !== null && selectedCount > 0 && (
                  <div
                    data-testid="classify-syncing-note"
                    className="num"
                    style={{
                      fontSize: 11.5,
                      color: 'var(--ink-2)',
                      padding: '6px 10px',
                      borderRadius: 7,
                      background: 'var(--subtle)',
                      border: '1px solid var(--line)',
                    }}
                  >
                    {bi(
                      `有机器正在同步，本轮仅整理已入库的 ${selectedCount} 条`,
                      `A machine is currently syncing — this run will only classify the ${selectedCount} sessions already indexed.`,
                    )}
                  </div>
                )}
              </div>

              {showBatchModePicker && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('整理方式', 'Mode')}</div>
                  <div className="hair-all" style={{ borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}>
                    {(
                      [
                        [
                          'single',
                          bi(`单批整理（最新 ${BATCH_LIMIT} 条，推荐）`, `Single batch (latest ${BATCH_LIMIT}, recommended)`),
                          bi('先快速整理最近一屏，消耗较少 Token', 'Quick pass over the newest sessions with low token usage'),
                        ],
                        [
                          'continuous',
                          bi(`连续分批整理（每批 ${BATCH_LIMIT} 条，跑完所选范围）`, `Continuous batches (${BATCH_LIMIT} each, full range)`),
                          bi(
                            `共 ${estimatedBatches} 批，每批完成即入库`,
                            `${estimatedBatches} batches · saves after each`,
                          ),
                        ],
                      ] as const
                    ).map(([modeVal, titleText, subText], idx) => {
                      const sel = effectiveBatchMode === modeVal;
                      return (
                        <button
                          key={modeVal}
                          type="button"
                          className={`runner-row-btn ${idx > 0 ? 'hair-t' : ''}`}
                          onClick={() => setBatchMode(modeVal)}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                            <span
                              style={{
                                width: 16,
                                height: 16,
                                borderRadius: '50%',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                                background: sel ? 'var(--accent)' : 'transparent',
                                color: '#fff',
                                border: sel ? 'none' : '1.5px solid var(--line-strong)',
                              }}
                            >
                              {sel && <Check size={11} strokeWidth={2.4} />}
                            </span>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, fontWeight: 500 }}>{titleText}</div>
                              <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 1 }}>{subText}</div>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>{bi('CLI', 'CLI')}</div>
              {!loading && runnerPickerOpen && choice !== null && (
                <button
                  type="button"
                  onClick={() => setRunnerPickerOpen(false)}
                  style={{
                    fontSize: 11.5,
                    color: 'var(--ink-3)',
                    background: 'transparent',
                    border: 'none',
                    padding: '0 2px',
                    cursor: 'pointer',
                  }}
                >
                  {bi('收起 ▴', 'Hide ▴')}
                </button>
              )}
            </div>

            {loading ? (
              <div style={{ fontSize: 13, color: 'var(--ink-3)', padding: '10px 0' }}>
                {bi('正在探测本机 CLI…', 'Detecting local CLIs…')}
              </div>
            ) : (
              <div className="hair-all" style={{ borderRadius: 9, overflow: 'hidden', flexShrink: 0 }}>
                {(() => {
                  const renderMcpInstallBar = () => (
                    <div
                      className="hair-t"
                      style={{
                        padding: '8px 14px',
                        background: 'var(--subtle)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        fontSize: 11.5,
                        color: 'var(--ink-2)',
                      }}
                    >
                      <div style={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span>{bi('桌面端还没接 MCP？终端运行：', 'MCP not connected yet? Run:')}</span>
                        <code className="mono" style={{ fontSize: 11, color: 'var(--ink)' }}>
                          npx -y add-mcp &quot;idid mcp&quot; -n idid -g
                        </code>
                      </div>
                      <button
                        type="button"
                        className="mac-btn"
                        style={{ height: 24, fontSize: 11.5, flexShrink: 0 }}
                        onClick={() => {
                          void navigator.clipboard
                            .writeText('npx -y add-mcp "idid mcp" -n idid -g')
                            .then(() => {
                              setCopiedMcpInstall(true);
                              setTimeout(() => setCopiedMcpInstall(false), 1800);
                            })
                            .catch(() => {});
                        }}
                      >
                        {copiedMcpInstall ? <Check size={11} strokeWidth={2.2} /> : <Copy size={11} strokeWidth={1.6} />}
                        <span>{copiedMcpInstall ? bi('已复制', 'Copied') : bi('复制', 'Copy')}</span>
                      </button>
                    </div>
                  );

                  if (!runnerPickerOpen && (choice === 'copy' || selectedRunner !== null)) {
                    return (
                      <>
                        <button
                          type="button"
                          data-testid="runner-collapsed-row"
                          className="runner-row-btn"
                          style={{ padding: '9px 12px' }}
                          onClick={() => setRunnerPickerOpen(true)}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            {selectedRunner ? (
                              <AgentMark agent={selectedRunner.id} size={13} />
                            ) : (
                              <Copy size={13} strokeWidth={1.7} style={{ color: 'var(--ink-2)', flexShrink: 0 }} />
                            )}
                            <span className="truncate" style={{ fontSize: 13.5, fontWeight: 500 }}>
                              {selectedRunner ? selectedRunner.name : bi('仅复制指令', 'Copy Prompt Only')}
                            </span>
                          </div>
                          <span style={{ fontSize: 12, color: 'var(--ink-2)', flexShrink: 0 }}>
                            {bi('切换 ▾', 'Change ▾')}
                          </span>
                        </button>
                        {choice === 'copy' && renderMcpInstallBar()}
                      </>
                    );
                  }

                  const installed = runners.filter((r) => r.installed);
                  const uninstalled = runners.filter((r) => !r.installed);
                  const renderRow = (r: DetectedRunner, idx: number, addTopBorder: boolean) => {
                    const selectable = r.installed;
                    const sel = choice === r.id;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        disabled={!selectable}
                        data-runner-id={r.id}
                        className={`runner-row-btn ${addTopBorder || idx > 0 ? 'hair-t' : ''}`}
                        onClick={() => selectable && handleSelectCli(r.id)}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                          <span
                            style={{
                              width: 16,
                              height: 16,
                              borderRadius: '50%',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                              background: sel ? 'var(--accent)' : 'transparent',
                              color: '#fff',
                              border: sel ? 'none' : '1.5px solid var(--line-strong)',
                            }}
                          >
                            {sel && <Check size={11} strokeWidth={2.4} />}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13.5, fontWeight: 500 }}>
                              <AgentMark agent={r.id} size={12} />
                              <span>{r.name}</span>
                            </div>
                            <div className="truncate" style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 1 }}>
                              {r.installed ? (
                                <>
                                  {bi('默认 ', 'Default ')}
                                  {r.defaultModelLabel}
                                  {r.defaultEffort && !extractEmbeddedAgyEffort(r.defaultModelLabel)
                                    ? ` · ${r.defaultEffort}`
                                    : ''}
                                </>
                              ) : (
                                r.statusNote
                              )}
                            </div>
                          </div>
                        </div>
                        {!r.installed && (
                          <span style={{ fontSize: 12, color: 'var(--ink-3)', flexShrink: 0 }}>
                            {bi('未安装', 'Not installed')}
                          </span>
                        )}
                      </button>
                    );
                  };

                  return (
                    <>
                      {installed.map((r, idx) => renderRow(r, idx, false))}

                      <button
                        type="button"
                        className={`runner-row-btn ${installed.length > 0 ? 'hair-t' : ''}`}
                        onClick={() => {
                          setChoice('copy');
                          if (insightScope === 'all') setInsightScope('single');
                          setRunnerPickerOpen(false);
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                          <span
                            style={{
                              width: 16,
                              height: 16,
                              borderRadius: '50%',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                              background: choice === 'copy' ? 'var(--accent)' : 'transparent',
                              color: '#fff',
                              border: choice === 'copy' ? 'none' : '1.5px solid var(--line-strong)',
                            }}
                          >
                            {choice === 'copy' && <Check size={11} strokeWidth={2.4} />}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 13.5, fontWeight: 500 }}>{bi('仅复制指令', 'Copy Prompt Only')}</div>
                            <div style={{ fontSize: 12, color: 'var(--ink-2)', marginTop: 1 }}>
                              {bi('手动发给任意已接入 idid MCP 的客户端', 'Paste into any client connected to idid MCP')}
                            </div>
                          </div>
                        </div>
                        <span style={{ fontSize: 12, color: 'var(--c-green)', flexShrink: 0 }}>
                          {bi('始终可用', 'Always ready')}
                        </span>
                      </button>

                      {choice === 'copy' && renderMcpInstallBar()}

                      {uninstalled.length > 0 && (
                        <>
                          <button
                            type="button"
                            data-testid="toggle-uninstalled-runners"
                            className="hair-t"
                            onClick={() => setShowUninstalledRunners((v) => !v)}
                            style={{
                              width: '100%',
                              padding: '7px 14px',
                              fontSize: 11.5,
                              color: 'var(--ink-3)',
                              background: 'var(--subtle)',
                              textAlign: 'left',
                              cursor: 'pointer',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                            }}
                          >
                            <span>
                              {showUninstalledRunners
                                ? bi('收起未安装的本机 CLI', 'Hide uninstalled CLIs')
                                : bi(
                                    `另有 ${uninstalled.length} 个未安装的 CLI（${uninstalled.map((u) => u.name.replace(' CLI', '')).join('、')}）`,
                                    `${uninstalled.length} uninstalled (${uninstalled.map((u) => u.name.replace(' CLI', '')).join(', ')})`,
                                  )}
                            </span>
                            <span>{showUninstalledRunners ? '▴' : '▾'}</span>
                          </button>
                          {showUninstalledRunners &&
                            uninstalled.map((r, idx) => renderRow(r, idx, true))}
                        </>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </div>

          {/* Model + Reasoning Effort Row */}
          {selectedRunner && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="runner-params-grid">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12 }}>
                    <label style={{ fontWeight: 500, color: 'var(--ink-2)' }}>{bi('模型', 'Model')}</label>
                    {modelsLoading && (
                      <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>{bi('拉取完整列表…', 'Loading models…')}</span>
                    )}
                  </div>
                  <MacSelect
                    style={{ width: '100%', height: 32 }}
                    value={modelSelect}
                    onChange={handleModelSelectChange}
                    ariaLabel={bi('选择模型', 'Select model')}
                    options={[
                      {
                        value: '',
                        label: bi(
                          `默认（${selectedRunner.defaultModelLabel}）`,
                          `Default (${selectedRunner.defaultModelLabel})`,
                        ),
                      },
                      ...(showSavedOutsideList ? [{ value: modelSelect, label: modelSelect }] : []),
                      ...discoveredModels.map((m) => ({ value: m.id, label: m.label })),
                      ...(selectedRunner.allowCustomModel
                        ? [{ value: CUSTOM_MODEL_SENTINEL, label: bi('手动输入模型…', 'Custom model…') }]
                        : []),
                    ]}
                  />
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
                  <label style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
                    {bi('思考级别', 'Reasoning Effort')}
                  </label>
                  {effortMode === 'embedded' ? (
                    <MacSelect
                      style={{ width: '100%', height: 32 }}
                      disabled
                      value=""
                      onChange={() => {}}
                      title={bi('该模型已内置思考档位，不会重复传 --effort', 'Effort is embedded in this model')}
                      ariaLabel={bi('思考级别', 'Reasoning Effort')}
                      options={[
                        {
                          value: '',
                          label: `${bi('内置于模型', 'Built-in')}${defaultEffortHint ? ` (${defaultEffortHint})` : ''}`,
                        },
                      ]}
                    />
                  ) : effortMode === 'unsupported' ? (
                    <MacSelect
                      style={{ width: '100%', height: 32 }}
                      disabled
                      value=""
                      onChange={() => {}}
                      title={bi('当前模型不支持单独调节思考级别', 'This model does not support custom reasoning effort')}
                      ariaLabel={bi('思考级别', 'Reasoning Effort')}
                      options={[
                        {
                          value: '',
                          label: `${bi('默认', 'Default')}${defaultEffortHint ? ` (${defaultEffortHint})` : ''}`,
                        },
                      ]}
                    />
                  ) : (
                    <MacSelect
                      style={{ width: '100%', height: 32 }}
                      value={applicableEffort}
                      onChange={setEffortSelect}
                      ariaLabel={bi('思考级别', 'Reasoning Effort')}
                      options={[
                        {
                          value: '',
                          label: `${bi('默认', 'Default')}${defaultEffortHint ? ` (${defaultEffortHint})` : ''}`,
                        },
                        ...supportedEfforts.map((lvl) => ({ value: lvl, label: lvl })),
                      ]}
                    />
                  )}
                </div>
              </div>

              {isCustomModel && (
                <input
                  className="mac-input mono"
                  style={{ fontSize: 12.5 }}
                  placeholder={bi(`输入 ${selectedRunner.name} 支持的模型名`, `Enter a ${selectedRunner.name} model id`)}
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  autoFocus
                />
              )}
            </div>
          )}
        </div>

        {conflictReason && choice !== 'copy' && (
          <div
            className="hair-t"
            style={{
              padding: '8px 20px',
              background: 'color-mix(in srgb, var(--c-amber) 10%, var(--subtle))',
              fontSize: 12,
              color: 'var(--ink-2)',
            }}
          >
            {conflictReason}
          </div>
        )}

        <div
          className="hair-t"
          style={{
            padding: '12px 20px',
            background: 'var(--subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
          }}
        >
          <button type="button" className="mac-btn" onClick={onClose} disabled={submitting}>
            {bi('取消', 'Cancel')}
          </button>
          <button
            type="button"
            className="mac-btn-primary"
            disabled={
              !choice ||
              submitting ||
              customModelMissing ||
              reportInvalid ||
              (choice !== 'copy' && conflictReason !== null) ||
              (isClassify && selectedCount === 0 && choice !== 'copy')
            }
            onClick={() => void handleConfirm()}
          >
            {submitting ? bi('处理中…', 'Starting…') : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
