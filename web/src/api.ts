declare global {
  interface ImportMetaEnv {
    readonly VITE_STATIC_DEMO?: string;
    BASE_URL: string;
  }
  interface ImportMeta {
    readonly env: ImportMetaEnv;
  }
}

export type Agent = 'claude-code' | 'codex' | 'antigravity' | 'opencode' | 'dsh' | 'pi' | string;
export type TopicStatus = 'planned' | 'active' | 'done' | 'stalled' | 'archived';
export type WorkScope = 'work' | 'personal';
export type ScopeFilter = 'all' | WorkScope;
export type DefaultWorkScope = 'none' | WorkScope;
export type ScopeOrigin = 'manual' | 'topic' | 'rule_repo' | 'rule_cwd' | 'rule_host' | 'default' | 'none';
export type ScopeRule = { scope: WorkScope } & ({ host: string } | { cwd: string } | { repoUrl: string });
export interface ScopeConfig {
  enabled?: boolean;
  defaultScope: DefaultWorkScope;
  rules: ScopeRule[];
}
export interface ResolvedSessionScope {
  scope: WorkScope | null;
  origin: ScopeOrigin;
  reason: string | null;
}
export type Source = 'rule' | 'model' | 'user';
export type ReadMode = 'human_only' | 'dialogue' | 'full_progress';
export type CliRunnerId = 'codex' | 'claude' | 'agy' | 'opencode' | 'pi' | 'dsh';
export type CliRunnerKind = 'auto' | CliRunnerId;
export type AutoClassifySchedule = 'off' | 'every_6h' | 'daily_22' | 'weekly_fri_18';
export type ReflectionInsightKind =
  | 'insight:double-loop'
  | 'insight:drucker'
  | 'insight:munger'
  | 'insight:aar';
export type InsightKind =
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'yearly'
  | 'daily-plan'
  | 'self-mirror'
  | 'topic-progress'
  | ReflectionInsightKind;
export type InsightRangePreset = '7d' | '30d' | '90d' | 'all';
export type ReportPeriodPreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'last_week'
  | 'this_month'
  | 'last_month'
  | 'this_year'
  | 'last_year'
  | 'custom';

export type ReportGranularity = 'day' | 'week' | 'month' | 'year' | 'custom';

export interface ReportPeriodRange {
  from: string;
  to: string;
  endInclusive: string;
  days: number;
  kind: 'daily' | 'weekly' | 'monthly' | 'yearly';
  valid: boolean;
}

export interface TopicProgressMilestone {
  date: string;
  title: string;
  detail: string;
  sessionId?: string | null;
  turnId?: string | null;
}

export interface TopicProgressRecord {
  id: string;
  topicId: string;
  summary: string;
  nextStep: string | null;
  milestones: TopicProgressMilestone[];
  source: 'model' | 'user';
  runId: string | null;
  createdAt: number;
}

export interface TodayHourBucket {
  hour: number;
  sessions: number;
  turns: number;
  focusTimeMs: number;
  titles: string[];
}

export interface TodayAgentItem {
  agent: Agent;
  sessions: number;
  focusTimeMs: number;
}

export interface TodayPulseResponse {
  todayDate: string;
  todayFocusTimeMs: number;
  todaySessions: number;
  todayTurns: number;
  todayHosts?: string[];
  todayAgents?: TodayAgentItem[];
  hours: TodayHourBucket[];
  topicProgress: Record<
    string,
    {
      summary: string;
      nextStep: string | null;
      milestonesCount: number;
      source: 'model' | 'user';
      updatedAt: number;
    }
  >;
}

export interface Topic {
  id: string;
  parentId: string | null;
  name: string;
  status: TopicStatus;
  scope?: WorkScope | null;
  effectiveScope?: WorkScope | null;
  inheritedScopeFrom?: string | null;
  source: Source;
  createdAt: number;
  directSessions?: number;
  totalSessions?: number;
  totalAgentTimeMs?: number;
  lastActiveAt?: number | null;
  nextStep?: string | null;
  progressSummary?: string | null;
}

export interface TopicTreeNode extends Topic {
  effectiveScope?: WorkScope | null;
  inheritedScopeFrom?: string | null;
  depth: number;
  directSessions: number;
  totalSessions: number;
  totalAgentTimeMs: number;
  lastActiveAt: number | null;
  nextStep?: string | null;
  progressSummary?: string | null;
  children: TopicTreeNode[];
}

export interface DashboardGroup {
  id: string | null;
  name: string;
  focusTimeMs: number;
  focusShare: number;
  agentTimeMs: number;
  sessions: number;
  turns: number;
  humanInputs: number;
}

export interface AgentBreakdownItem {
  agent: string;
  sessions: number;
  turns: number;
  focusTimeMs: number;
  share: number;
}

export type StalledReason = 'stalled' | 'interrupted' | 'failed' | 'outcome_stalled';

export interface StalledTopicItem {
  id: string;
  name: string;
  parentId: string | null;
  reason: StalledReason;
  lastActiveAt: number;
  idleDays: number;
  sessionCount: number;
  latestSessionId: string;
  latestTitle: string | null;
  latestSummary: string | null;
  latestConclusion: string | null;
  nextStep?: string | null;
  handoffText: string;
}

export interface OverviewResponse {
  stats: {
    from: number;
    to: number;
    timezone: string;
    sessions: { main: number; subagent: number; system: number };
    turns: number;
    humanInputs: number;
    tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    agent: { timeMs: number; maxIdleGapMinutes: number; uncappedTimeMs: number };
    focus: { timeMs: number; presenceGapMinutes: number; actions: number };
    byDay: { date: string; focusTimeMs: number; agentTimeMs: number; humanInputs: number; turns: number }[];
    byHour: { hour: number; focusTimeMs: number; humanInputs: number }[];
    byAgent: { agent: string; sessions: number; turns: number }[];
  };
  groupBy: 'topic' | 'repo';
  validSessions: number;
  filteredNoiseSessions: number;
  unclassifiedCount: number;
  totalUnclassifiedCount: number;
  activeHosts: number;
  agentBreakdown: AgentBreakdownItem[];
  pureThinking: { sessions: number; totalMainSessions: number; ratio: number };
  groups: DashboardGroup[];
  stalledTopics: StalledTopicItem[];
}

export interface AnnualMonthBucket {
  month: number;
  focusTimeMs: number;
  sessions: number;
  topName: string | null;
}

export type AnnualPersonaId =
  | 'midnight_architect'
  | 'early_bird_builder'
  | 'deep_thinker'
  | 'multi_agent_conductor'
  | 'parallel_multiplier'
  | 'steady_shipper';

export interface AnnualPersona {
  id: AnnualPersonaId;
  zhTitle: string;
  enTitle: string;
  zhReason: string;
  enReason: string;
}

export interface AnnualSummaryResponse {
  year: number;
  from: number;
  to: number;
  timezone: string;
  groupBy: 'topic' | 'repo';
  availableYears: number[];
  focusTimeMs: number;
  agentTimeMs: number;
  agentWorkdays: number;
  sessions: number;
  activeDays: number;
  activeHosts: number;
  totalTokens: number;
  pureThinkingRatio: number;
  byMonth: AnnualMonthBucket[];
  peakMonth: { month: number; focusTimeMs: number } | null;
  peakDay: { date: string; focusTimeMs: number; sessions: number } | null;
  longestStreakDays: number;
  latestNight: { date: string; time: string; minutesAfterMidnight: number } | null;
  persona: AnnualPersona;
  topGroups: DashboardGroup[];
  agentBreakdown: AgentBreakdownItem[];
  overview?: OverviewResponse;
}

export interface HeatmapDay {
  date: string;
  focusTimeMs: number;
  sessions: number;
  turns: number;
  humanInputs: number;
  level: 0 | 1 | 2 | 3 | 4;
  future: boolean;
}

export interface HeatmapResponse {
  weeks: number;
  timezone: string;
  fromDate: string;
  toDate: string;
  activeDays: number;
  days: HeatmapDay[];
}

export const ADHOC_GROUP_ID = '__adhoc__';

export interface CalendarSessionItem {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  project: string | null;
  cwd: string | null;
  repoUrl: string | null;
  gitBranch: string | null;
  startedAt: number;
  lastActiveAt: number;
  startDate: string;
  endDate: string;
  isMultiDay: boolean;
  ownTurns: number;
  inheritedTurns: number;
  humanTurns: number;
  agentTimeMs: number;
  periodAgentTimeMs?: number;
  periodLastActiveAt?: number;
  periodTurns?: number;
  focusTimeMs: number;
  firstInput: string | null;
  lastConclusion: string | null;
  lastStatus: string;
  summary: string | null;
  outcome: { state: string; note?: string } | null;
  topicLinks: { topicId: string; topicName: string; parentId: string | null; source: Source; reason: string | null }[];
  linkSource: Source | null;
  topicsReviewed?: boolean;
}

export interface CalendarTopicSpan {
  topicId: string;
  name: string;
  parentId: string | null;
  status: TopicStatus;
  startedAt: number;
  lastActiveAt: number;
  startDate: string;
  endDate: string;
  isMultiDay: boolean;
  sessionCount: number;
  agentTimeMs: number;
  focusTimeMs: number;
}

export interface CalendarRepoSpan {
  repoKey: string | null;
  name: string;
  startedAt: number;
  lastActiveAt: number;
  startDate: string;
  endDate: string;
  isMultiDay: boolean;
  sessionCount: number;
  agentTimeMs: number;
  focusTimeMs: number;
}

export interface CalendarDayHeat {
  date: string;
  sessionCount: number;
  focusTimeMs: number;
  agentTimeMs: number;
}

export interface CalendarResponse {
  view: 'day' | 'week' | 'month';
  from: number;
  to: number;
  timezone: string;
  groupBy: 'topic' | 'repo';
  topics: Topic[];
  repos: string[];
  allRepos: string[];
  allAgents?: string[];
  unclassifiedCount: number;
  dayHeat: CalendarDayHeat[];
  topicSpans: CalendarTopicSpan[];
  repoSpans?: CalendarRepoSpan[];
  sessions: CalendarSessionItem[];
}

export interface UnclassifiedRangeCounts {
  days7: number;
  days30: number;
  all: number;
}

export interface UnclassifiedSessionItem {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  project: string | null;
  gitBranch: string | null;
  startedAt: number;
  lastActiveAt: number;
  ownTurns: number;
  humanTurns: number;
  agentTimeMs: number;
  firstInput: string | null;
  lastConclusion: string | null;
  lastStatus: string;
}

export interface UnclassifiedResponse {
  total: number;
  counts: UnclassifiedRangeCounts;
  updatedCounts?: UnclassifiedRangeCounts;
  pendingCounts?: UnclassifiedRangeCounts;
  sessions: UnclassifiedSessionItem[];
}

export interface TopicDetailResponse {
  topic: Topic;
  effectiveScope?: WorkScope | null;
  inheritedScopeFrom?: string | null;
  breadcrumbs: { id: string; name: string }[];
  progress: TopicProgressRecord | null;
  children: {
    id: string;
    name: string;
    status: TopicStatus;
    totalSessions: number;
    totalAgentTimeMs: number;
    lastActiveAt: number | null;
  }[];
  sessions: {
    id: string;
    title: string | null;
    agent: Agent;
    host: string;
    project: string | null;
    gitBranch: string | null;
    startedAt: number;
    lastActiveAt: number;
    ownTurns: number;
    humanTurns: number;
    agentTimeMs: number;
    firstInput: string | null;
    lastConclusion: string | null;
    lastStatus: string;
    summary: string | null;
    outcome: { state: string; note?: string } | null;
    viaTopicId: string;
    viaTopicName: string;
    linkSource: Source;
    linkReason: string | null;
  }[];
  hosts: { host: string; sessions: number }[];
  repos: { project: string; sessions: number }[];
  modifiedFiles: { path: string; edits: number; lastEditedAt: number | null }[];
  totalAgentTimeMs: number;
  totalSessions: number;
  lastActiveAt: number | null;
}

export interface SessionReadResponse {
  mode: ReadMode;
  session: {
    id: string;
    agent: string;
    host: string;
    kind: string;
    title: string | null;
    project: string | null;
    gitBranch: string | null;
    manualScope?: WorkScope | null;
    resolvedScope?: ResolvedSessionScope;
    ignored?: boolean;
    ignoredSource?: Source | null;
    ignoredAt?: number | null;
    topicsReviewed?: boolean;
  };
  turns: {
    id: string;
    own: boolean;
    startedAt: number;
    endedAt?: number | null;
    initiator?: string;
    status?: string;
    input: string | null;
    conclusion?: string | null;
    commentary?: string | null;
    tools?: {
      total: number;
      failed: number;
      approvedByHuman: number;
      byCategory: Record<string, number>;
      calls: { name: string; target: string | null; ok: boolean | null }[];
      notListed?: number;
    };
  }[];
  nextTurnId: string | null;
  topicLinks: { id: string; topicId: string; topicName: string; source: Source; reason: string | null }[];
  annotations: {
    id: string;
    kind: string;
    startTurnId?: string | null;
    endTurnId?: string | null;
    value: Record<string, unknown>;
    source: Source;
    createdAt: number;
  }[];
  modifiedFiles?: { path: string; edits: number }[];
}

export interface SearchHit {
  kind: 'topic' | 'session' | 'turn';
  topicId: string | null;
  sessionId: string | null;
  turnId: string | null;
  title: string | null;
  project: string | null;
  agent: string | null;
  host: string | null;
  timestamp: number | null;
  matchedIn: string;
  excerpt: string;
}

export interface InsightItem {
  id: string;
  kind: InsightKind;
  scope?: ScopeFilter;
  periodStart: number;
  periodEnd: number;
  body: string;
  basis: {
    spans: { sessionId: string; startTurnId: string | null; endTurnId: string | null; sessionTitle?: string | null }[];
    stats: { timezone: string; presenceGapMinutes: number };
  };
  source: 'model' | 'user';
  runId: string | null;
  createdAt: number;
}

export interface PromptPlugin {
  id: string;
  name: string;
  description: string;
  readMode: string;
  source: 'builtin' | 'user';
  path: string;
  body: string;
}

export type RunnerStatus = 'installed' | 'not_installed';

export interface ModelOption {
  id: string;
  label: string;
  defaultEffort: string | null;
  supportedEfforts: string[];
  effortEmbedded?: boolean;
}

export interface RunnerModelsResponse {
  runnerId: CliRunnerId;
  models: ModelOption[];
  loading: boolean;
  cached: boolean;
}

export interface DetectedRunner {
  id: CliRunnerId;
  name: string;
  installed: boolean;
  path: string | null;
  status: RunnerStatus;
  statusNote: string;
  loginCommand: string;
  defaultModel: string | null;
  defaultModelLabel: string;
  defaultEffort: string | null;
  effortSupported: boolean;
  allowCustomModel: boolean;
}

export interface RunnerConfig {
  cli: CliRunnerKind;
  model: string | null;
  effort?: string | null;
}

export interface ScheduleConfig {
  syncEnabled: boolean;
  localSyncMinutes: number;
  remoteSyncMinutes: number;
  autoClassify: AutoClassifySchedule;
  weeklyConsolidate?: boolean;
  autoDailyReport?: boolean;
  autoWeeklyReport?: boolean;
  autoDailyPlan?: boolean;
}

export interface SchedulerStatus {
  config: ScheduleConfig;
  lastLocalSyncAt: number | null;
  lastRemoteSyncAt: number | null;
  lastSyncError: string | null;
  lastAutoCheckAt: number | null;
  lastAutoTriggeredAt: number | null;
  lastAutoSkippedReason: string | null;
  lastAutoJobId: string | null;
  nextAutoCheckHint: string;
  lastWeeklyConsolidateCheckAt?: number | null;
  lastWeeklyConsolidateTriggeredAt?: number | null;
  lastWeeklyConsolidateSkippedReason?: string | null;
  lastDailyReportCheckAt?: number | null;
  lastDailyReportTriggeredAt?: number | null;
  lastDailyReportSkippedReason?: string | null;
  lastWeeklyReportCheckAt?: number | null;
  lastWeeklyReportTriggeredAt?: number | null;
  lastWeeklyReportSkippedReason?: string | null;
  lastDailyPlanCheckAt?: number | null;
  lastDailyPlanTriggeredAt?: number | null;
  lastDailyPlanSkippedReason?: string | null;
}

export type JobStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'cancelled';
export type RunBatchMode = 'single' | 'continuous';
export type StopMode = 'graceful' | 'force';

export interface JobTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd?: number | null;
}

export interface RunnerJob {
  id: string;
  pluginId: string;
  pluginName: string;
  cli: CliRunnerId;
  model: string | null;
  effort: string | null;
  trigger: 'manual' | 'schedule';
  mode: RunBatchMode;
  batchSize: number;
  batchIndex: number;
  estimatedBatches: number;
  processedCount: number;
  remainingCount: number | null;
  stopRequested: StopMode | null;
  status: JobStatus;
  phase: string;
  startedAt: number;
  endedAt: number | null;
  logs: string[];
  runIds: string[];
  createdTopicIds: string[];
  targetKey?: string;
  tokenUsage?: JobTokenUsage | null;
  summary: {
    topicsCreated: number;
    linksAdded: number;
    annotationsAdded: number;
    insightsAdded: number;
    message: string;
  } | null;
  undone: boolean;
  error: string | null;
}

export interface SyncTaskState {
  id: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  endedAt: number | null;
  addedSessions: number;
  durationMs: number;
  currentHost?: string | null;
  currentAgent?: Agent | null;
  logs: string[];
  error: string | null;
}

export interface RecentRunItem {
  id: string;
  analyzer: string;
  engine: string;
  sessionId: string | null;
  createdAt: number;
  topicLinks: number;
  annotations: number;
  insights: number;
}

export interface SyncProgressState {
  running: boolean;
  initial: boolean;
  currentHost?: string | null;
  currentAgent: Agent | null;
  scannedSessions: number;
  agentsDone: { agent: Agent; sessions: number }[];
  logs?: string[];
  startedAt: number | null;
  finishedAt: number | null;
}

export interface IgnoredSessionItem {
  id: string;
  title: string | null;
  agent: Agent;
  host: string;
  project: string | null;
  startedAt: number;
  lastActiveAt: number;
  ownTurns: number;
  firstInput: string | null;
  ignoredSource: Source | null;
  ignoredAt: number | null;
}

export interface SourcesResponse {
  configPath: string;
  repoDir?: string;
  version?: string;
  updateCheck?: boolean;
  config: {
    hosts: { name: string; ssh: string | null; agents: Agent[]; roots: Record<string, string>; enabled?: boolean }[] | null;
    privacy: ({ level: 'ignore' | 'stats_only'; cwd: string } | { level: 'ignore' | 'stats_only'; repoUrl: string })[];
  };
  localAgents: { agent: Agent; path: string; detected: boolean }[];
  dbSources: {
    host: string;
    agent: Agent;
    mainSessions: number;
    subagentSessions: number;
    systemSessions: number;
    filteredNoise: number;
    turns: number;
    lastSyncedAt: number | null;
  }[];
  sshAliases: string[];
  projects: { project: string; cwd: string | null; repoUrl: string | null; sessions: number; textStored: boolean }[];
  ignoredSessions?: IgnoredSessionItem[];
  scope?: ScopeConfig;
  hasScopeConfig?: boolean;
  mcpInstallCommand?: string;
  mcpConfigExample: Record<string, unknown>;
  syncing: boolean;
  syncState?: SyncProgressState;
  demoMode?: boolean;
  runner: RunnerConfig;
  detectedRunners: DetectedRunner[];
  schedule: SchedulerStatus;
}

export type UpdateInstallKind = 'macos-app' | 'windows-portable' | 'windows-nsis' | 'cli';
export type UpdateStage = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'applying' | 'error';

export interface UpdateProgressState {
  stage: UpdateStage;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  error: string | null;
}

export interface UpdateStatusResponse {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  isDesktop: boolean;
  installKind: UpdateInstallKind;
  canAutoApply: boolean;
  blockedReason: { zh: string; en: string } | null;
  asset: { name: string; url: string; size: number; sha256: string } | null;
  updateCheckEnabled: boolean;
  checkedAt: number | null;
  checkError: string | null;
  demoMode?: boolean;
  progress: UpdateProgressState;
}

function currentUiLang(): 'zh' | 'en' {
  try {
    const saved = localStorage.getItem('idid_lang_v1');
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {
    // ignore
  }
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  return 'zh';
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  if (import.meta.env.VITE_STATIC_DEMO === '1') {
    const { staticDemoRequest } = await import('./static-demo.ts');
    return staticDemoRequest<T>(url, init, currentUiLang());
  }
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Idid-Lang': currentUiLang(),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const localTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const api = {
  overview: (
    params: {
      from: number | 'all';
      to: number;
      gap: number;
      groupBy: 'topic' | 'repo';
      agent?: string;
      scope?: ScopeFilter;
      compact?: boolean;
    },
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams({
      from: String(params.from),
      to: String(params.to),
      gap: String(params.gap),
      groupBy: params.groupBy,
      tz: localTz(),
    });
    if (params.agent) q.set('agent', params.agent);
    if (params.scope && params.scope !== 'all') q.set('scope', params.scope);
    if (params.compact) q.set('compact', '1');
    return request<OverviewResponse>(`/api/overview?${q}`, { signal });
  },
  annualSummary: (
    params: {
      year?: number;
      gap: number;
      groupBy: 'topic' | 'repo';
      scope?: ScopeFilter;
      includeOverview?: boolean;
    },
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams({
      gap: String(params.gap),
      groupBy: params.groupBy,
      tz: localTz(),
    });
    if (params.year !== undefined) q.set('year', String(params.year));
    if (params.scope && params.scope !== 'all') q.set('scope', params.scope);
    if (params.includeOverview) q.set('includeOverview', '1');
    return request<AnnualSummaryResponse>(`/api/annual-summary?${q}`, { signal });
  },
  heatmap: (
    params: { weeks?: number; gap: number; agent?: string; scope?: ScopeFilter } = { gap: 10 },
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams({
      weeks: String(params.weeks ?? 12),
      gap: String(params.gap),
      tz: localTz(),
    });
    if (params.agent) q.set('agent', params.agent);
    if (params.scope && params.scope !== 'all') q.set('scope', params.scope);
    return request<HeatmapResponse>(`/api/stats/heatmap?${q}`, { signal });
  },
  todayPulse: (gap: number, signal?: AbortSignal, scope?: ScopeFilter) => {
    const q = new URLSearchParams({ gap: String(gap), tz: localTz() });
    if (scope && scope !== 'all') q.set('scope', scope);
    return request<TodayPulseResponse>(`/api/today-pulse?${q}`, { signal });
  },
  calendar: (
    params: {
      view: 'day' | 'week' | 'month';
      from: number;
      to: number;
      gap: number;
      groupBy: 'topic' | 'repo';
      agent?: string;
      scope?: ScopeFilter;
    },
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams({
      view: params.view,
      from: String(params.from),
      to: String(params.to),
      gap: String(params.gap),
      groupBy: params.groupBy,
      tz: localTz(),
    });
    if (params.agent) q.set('agent', params.agent);
    if (params.scope && params.scope !== 'all') q.set('scope', params.scope);
    return request<CalendarResponse>(`/api/calendar?${q}`, { signal });
  },
  unclassified: (
    params: {
      days?: number;
      all?: boolean;
      from?: string | number;
      to?: string | number;
      agent?: string;
      limit?: number;
      staleOnly?: boolean;
    } = {},
  ) => {
    const now = Date.now();
    const to = params.to ?? now;
    const q = new URLSearchParams({
      to: String(to),
      limit: String(params.limit ?? 80),
      tz: localTz(),
    });
    if (params.all) {
      q.set('all', '1');
    } else {
      const from = params.from ?? now - (params.days ?? 7) * 86_400_000;
      q.set('from', String(from));
    }
    if (params.staleOnly === false) q.set('staleOnly', '0');
    if (params.agent) q.set('agent', params.agent);
    return request<UnclassifiedResponse>(`/api/unclassified?${q}`);
  },
  topics: (scope?: ScopeFilter, opts?: { lite?: boolean }) => {
    const q = new URLSearchParams();
    if (scope && scope !== 'all') q.set('scope', scope);
    if (opts?.lite) q.set('lite', '1');
    const qs = q.toString();
    return request<{ roots: TopicTreeNode[]; flat: Topic[] }>(`/api/topics${qs ? `?${qs}` : ''}`);
  },
  createTopic: (body: { name: string; parentId?: string | null; status?: TopicStatus; scope?: WorkScope | null }) =>
    request<{ topic: Topic }>('/api/topics', { method: 'POST', body: JSON.stringify(body) }),
  updateTopic: (
    id: string,
    body: {
      name?: string;
      parentId?: string | null;
      status?: TopicStatus;
      scope?: WorkScope | null;
      unlock?: boolean;
      source?: 'model' | 'user';
    },
  ) =>
    request<{ topic: Topic }>(`/api/topics/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  unlockTopic: (id: string) =>
    request<{ topic: Topic }>(`/api/topics/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ unlock: true }),
    }),
  dismissStalledTopic: (id: string) =>
    request<{ ok: boolean; topicId: string; dismissedLastActiveAt: number }>(
      `/api/topics/${encodeURIComponent(id)}/dismiss-stalled`,
      { method: 'POST', body: '{}' },
    ),
  mergeTopic: (sourceId: string, targetTopicId: string) =>
    request<{
      sourceTopicId: string;
      targetTopicId: string;
      movedLinks: number;
      deduplicatedLinks: number;
      movedChildren: number;
    }>(`/api/topics/${encodeURIComponent(sourceId)}/merge`, {
      method: 'POST',
      body: JSON.stringify({ targetTopicId }),
    }),
  deleteTopic: (id: string, force = true) =>
    request<{ id: string; unlinkedSessions: number; reparentedChildren: number }>(
      `/api/topics/${encodeURIComponent(id)}?force=${force ? '1' : '0'}`,
      { method: 'DELETE', body: JSON.stringify({ force }) },
    ),
  saveTopicProgress: (
    id: string,
    body: { summary: string; nextStep?: string | null; milestones?: TopicProgressMilestone[] },
  ) =>
    request<{ id: string; progress: TopicProgressRecord | null }>(`/api/topics/${encodeURIComponent(id)}/progress`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  unlockTopicProgress: (id: string) =>
    request<{ unlocked: boolean; progress: TopicProgressRecord | null }>(
      `/api/topics/${encodeURIComponent(id)}/progress`,
      { method: 'PATCH', body: JSON.stringify({ unlock: true }) },
    ),
  topicDetail: (id: string, scope?: ScopeFilter) => {
    const q = scope && scope !== 'all' ? `?scope=${scope}` : '';
    return request<TopicDetailResponse>(`/api/topics/${encodeURIComponent(id)}${q}`);
  },
  session: (id: string, mode: ReadMode, startTurnId?: string | null) => {
    const q = new URLSearchParams({ mode });
    if (startTurnId) q.set('startTurnId', startTurnId);
    return request<SessionReadResponse>(`/api/sessions/${encodeURIComponent(id)}?${q}`);
  },
  setSessionScope: (sessionId: string, scope: WorkScope | null) =>
    request<{
      sessionId: string;
      manualScope: WorkScope | null;
      resolvedScope: ResolvedSessionScope;
      hasScopeConfig: boolean;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/scope`, {
      method: 'PUT',
      body: JSON.stringify({ scope }),
    }),
  setSessionIgnore: (sessionId: string, ignored: boolean) =>
    request<{
      sessionId: string;
      ignored: boolean;
      ignoredSource: Source | null;
      ignoredAt: number | null;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/ignore`, {
      method: 'PUT',
      body: JSON.stringify({ ignored }),
    }),
  assignSessionTopic: (sessionId: string, topicId: string | null, reason?: string) =>
    request<{ result: unknown }>(`/api/sessions/${encodeURIComponent(sessionId)}/topic`, {
      method: 'PUT',
      body: JSON.stringify({ topicId, reason }),
    }),
  unlockSessionTopicLinks: (sessionId: string) =>
    request<{ sessionId: string; unlocked: number }>(`/api/sessions/${encodeURIComponent(sessionId)}/topic`, {
      method: 'PATCH',
      body: JSON.stringify({ unlock: true }),
    }),
  search: (q: string, scope?: ScopeFilter) => {
    const qs = new URLSearchParams({ q, limit: '25' });
    if (scope && scope !== 'all') qs.set('scope', scope);
    return request<{ query: string; hits: SearchHit[] }>(`/api/search?${qs}`);
  },
  insights: (kind?: InsightKind, signal?: AbortSignal, scope?: ScopeFilter) => {
    const qs = new URLSearchParams();
    if (kind) qs.set('kind', kind);
    if (scope && scope !== 'all') qs.set('scope', scope);
    const suffix = qs.toString();
    return request<{ insights: InsightItem[] }>(`/api/insights${suffix ? `?${suffix}` : ''}`, { signal });
  },
  saveInsightEdit: (id: string, body: string) =>
    request<{ insight: InsightItem }>(`/api/insights/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ body }),
    }),
  createInsight: (body: {
    kind: InsightKind;
    periodStart: number | string;
    periodEnd: number | string;
    body: string;
    scope?: ScopeFilter;
  }) =>
    request<{ insight: InsightItem }>('/api/insights', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  plugins: () => request<{ plugins: PromptPlugin[] }>('/api/plugins'),
  runPlugin: (
    id: string,
    body: {
      from?: string;
      to?: string;
      topicId?: string;
      topicName?: string;
      focus?: string;
      lang?: 'zh' | 'en';
      force?: boolean;
      scope?: ScopeFilter;
      model?: string | null;
      effort?: string | null;
    },
  ) =>
    request<{ pluginId: string; name: string; prompt: string; mcpCommand: string }>(
      `/api/plugins/${encodeURIComponent(id)}/run`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  executePlugin: (
    id: string,
    body: {
      from?: string;
      to?: string;
      topicId?: string;
      topicName?: string;
      focus?: string;
      lang?: 'zh' | 'en';
      force?: boolean;
      scope?: ScopeFilter;
      cli?: CliRunnerKind;
      model?: string | null;
      effort?: string | null;
      mode?: RunBatchMode;
      batchSize?: number;
    } = {},
  ) =>
    request<{ job: RunnerJob }>(`/api/plugins/${encodeURIComponent(id)}/execute`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  runners: () =>
    request<{
      detected: DetectedRunner[];
      config: RunnerConfig;
      schedule: SchedulerStatus;
      jobs: RunnerJob[];
      demoMode?: boolean;
      desktop?: boolean;
      totalSessions?: number;
      classifiedSessions?: number;
      syncState?: SyncProgressState;
      scope?: ScopeConfig;
      hasScopeConfig?: boolean;
    }>('/api/runners'),
  runnerModels: (id: CliRunnerId, opts?: { fast?: boolean }) =>
    request<RunnerModelsResponse>(
      `/api/runners/${encodeURIComponent(id)}/models${opts?.fast ? '?fast=1' : ''}`,
    ),
  runs: (limit = 20) => request<{ runs: RecentRunItem[] }>(`/api/runs?limit=${limit}`),
  undoRunById: (id: string) =>
    request<{ topicLinks: number; annotations: number; insights: number }>(
      `/api/runs/${encodeURIComponent(id)}/undo`,
      { method: 'POST', body: '{}' },
    ),
  job: (id: string) => request<{ job: RunnerJob }>(`/api/jobs/${encodeURIComponent(id)}`),
  stopJob: (id: string, mode: StopMode = 'graceful') =>
    request<{ job: RunnerJob }>(`/api/jobs/${encodeURIComponent(id)}/stop?mode=${encodeURIComponent(mode)}`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  cancelJob: (id: string) =>
    request<{ job: RunnerJob }>(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
  undoJob: (id: string) =>
    request<{
      job: RunnerJob;
      undoneRuns: number;
      topicLinks: number;
      annotations: number;
      insights: number;
      topicsRemoved: number;
    }>(`/api/jobs/${encodeURIComponent(id)}/undo`, { method: 'POST', body: '{}' }),
  installSkills: () =>
    request<{ installed: { target: string; skillId: string; dest: string; method: string }[] }>(
      '/api/skills/install',
      { method: 'POST', body: '{}' },
    ),
  updateSettings: (body: {
    runner?: Partial<RunnerConfig>;
    schedule?: Partial<ScheduleConfig>;
    updateCheck?: boolean;
    hostToggle?: { name: string; enabled: boolean };
    hostAgentToggle?: { host: string; agent: Agent; enabled: boolean };
    hostUpsert?: { name: string; ssh: string; agents: Agent[]; enabled?: boolean };
    hostDelete?: string;
  }) =>
    request<{ runner: RunnerConfig; schedule: SchedulerStatus; updateCheck?: boolean }>('/api/config/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  clearAgent: (body: { host: string; agent: Agent; disableSync?: boolean }) =>
    request<{
      ok: boolean;
      host: string;
      agent: Agent;
      removedSessions: number;
      removedTurns: number;
      removedCursors: number;
      removedMirror: boolean;
      disabledSync: boolean;
    }>('/api/sources/clear-agent', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  testSsh: (ssh: string) =>
    request<{ ok: boolean; latencyMs: number; detectedAgents?: Agent[]; error?: string }>('/api/sources/test-ssh', {
      method: 'POST',
      body: JSON.stringify({ ssh }),
    }),
  sources: () => request<SourcesResponse>('/api/sources'),
  sync: (body: { host?: string; scope?: 'all' | 'local' | 'remote'; ifStaleSeconds?: number } = {}) =>
    request<{ ok: boolean; skipped?: boolean; durationMs: number; addedSessions?: number; logs: string[] }>('/api/sync', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  setPrivacyRule: (rule: { cwd?: string; repoUrl?: string; level: 'full' | 'stats_only' | 'ignore' }) =>
    request<{ removed: number; emptied: number }>('/api/config/privacy', {
      method: 'PATCH',
      body: JSON.stringify({ rule }),
    }),
  updateScopeConfig: (body: {
    enabled?: boolean;
    defaultScope?: DefaultWorkScope;
    rules?: ScopeRule[];
    rule?: { host?: string; cwd?: string; repoUrl?: string; scope: WorkScope | 'default' | null };
  }) =>
    request<{ scope: ScopeConfig; hasScopeConfig: boolean }>('/api/config/scope', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  redactPreview: (text: string) =>
    request<{ redacted: string; changed: boolean }>('/api/redact/preview', {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
  updateStatus: (force = false) =>
    request<UpdateStatusResponse>(`/api/update/status${force ? '?force=1' : ''}`),
  updateApply: () =>
    request<UpdateStatusResponse>('/api/update/apply', { method: 'POST', body: '{}' }),
  updateCancel: () =>
    request<UpdateStatusResponse>('/api/update/cancel', { method: 'POST', body: '{}' }),
  openUrl: (url: string) =>
    request<{ ok: boolean }>('/api/open-url', { method: 'POST', body: JSON.stringify({ url }) }),
};

/* ================= SHARED FORMATTERS ================= */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatDuration(ms: number): string {
  if (!ms || ms < 30_000) return ms >= 1000 ? `${Math.round(ms / 1000)}s` : '0m';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatDurationLong(ms: number): string {
  if (!ms || ms < 30_000) return '0 分钟';
  const mins = Math.round(ms / 60_000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (!h) return `${m} 分钟`;
  if (!m) return `${h} 小时`;
  return `${h}h ${m}m`;
}

export function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatLocalTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatShortMonthDay(ymdOrMs: string | number): string {
  if (typeof ymdOrMs === 'number') {
    const d = new Date(ymdOrMs);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  const parts = ymdOrMs.split('-').map(Number);
  return `${parts[1]}/${parts[2]}`;
}

export function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function startOfLocalWeekMonday(ms: number): number {
  const d = new Date(ms);
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const offset = (dayStart.getDay() + 6) % 7;
  dayStart.setDate(dayStart.getDate() - offset);
  return dayStart.getTime();
}

export function startOfLocalMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

const YMD_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseYmdUtcMs(ymd: string): number | null {
  const m = YMD_PATTERN.exec(ymd.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  const utc = Date.UTC(y, mo - 1, da);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== da) return null;
  return utc;
}

function formatUtcYmd(utcMs: number): string {
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function addYmdDays(ymd: string, deltaDays: number): string {
  const utc = parseYmdUtcMs(ymd);
  if (utc === null) return ymd;
  return formatUtcYmd(utc + deltaDays * 86_400_000);
}

/** Maps legacy presets (`today`, `last_week`, `this_year`, etc.) to `{ granularity, offset }` for the stepper picker. */
export function mapPresetToGranularityOffset(
  preset: ReportPeriodPreset,
): { granularity: ReportGranularity; offset: number } {
  switch (preset) {
    case 'today':
      return { granularity: 'day', offset: 0 };
    case 'yesterday':
      return { granularity: 'day', offset: -1 };
    case 'this_week':
      return { granularity: 'week', offset: 0 };
    case 'last_week':
      return { granularity: 'week', offset: -1 };
    case 'this_month':
      return { granularity: 'month', offset: 0 };
    case 'last_month':
      return { granularity: 'month', offset: -1 };
    case 'this_year':
      return { granularity: 'year', offset: 0 };
    case 'last_year':
      return { granularity: 'year', offset: -1 };
    case 'custom':
      return { granularity: 'custom', offset: 0 };
  }
}

/**
 * Computes half-open [from, to) report bounds for any granularity and step offset
 * (`offset = 0` is current period, `-1` is previous, `-2` is 2 periods ago, clamped <= 0).
 */
export function computeSteppedReportRange(
  granularity: Exclude<ReportGranularity, 'custom'>,
  offset = 0,
  opts: { now?: number } = {},
): ReportPeriodRange & { year: number; month: number } {
  const step = Math.min(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
  const now = opts.now ?? Date.now();
  const d = new Date(now);
  const todayYmd = formatLocalDate(startOfLocalDay(now));

  if (granularity === 'day') {
    const target = addYmdDays(todayYmd, step);
    const [y, mo] = target.split('-').map(Number);
    return {
      from: target,
      to: addYmdDays(target, 1),
      endInclusive: target,
      days: 1,
      kind: 'daily',
      valid: true,
      year: y || d.getFullYear(),
      month: mo || d.getMonth() + 1,
    };
  }

  if (granularity === 'week') {
    const baseMon = formatLocalDate(startOfLocalWeekMonday(now));
    const targetMon = addYmdDays(baseMon, step * 7);
    const [y, mo] = targetMon.split('-').map(Number);
    return {
      from: targetMon,
      to: addYmdDays(targetMon, 7),
      endInclusive: addYmdDays(targetMon, 6),
      days: 7,
      kind: 'weekly',
      valid: true,
      year: y || d.getFullYear(),
      month: mo || d.getMonth() + 1,
    };
  }

  if (granularity === 'month') {
    const startDate = new Date(d.getFullYear(), d.getMonth() + step, 1);
    const nextDate = new Date(d.getFullYear(), d.getMonth() + step + 1, 1);
    const from = formatLocalDate(startDate.getTime());
    const to = formatLocalDate(nextDate.getTime());
    const fromUtc = parseYmdUtcMs(from)!;
    const toUtc = parseYmdUtcMs(to)!;
    return {
      from,
      to,
      endInclusive: addYmdDays(to, -1),
      days: Math.round((toUtc - fromUtc) / 86_400_000),
      kind: 'monthly',
      valid: true,
      year: startDate.getFullYear(),
      month: startDate.getMonth() + 1,
    };
  }

  const y = d.getFullYear() + step;
  const from = `${y}-01-01`;
  const to = `${y + 1}-01-01`;
  const days = Math.round((Date.UTC(y + 1, 0, 1) - Date.UTC(y, 0, 1)) / 86_400_000);
  return {
    from,
    to,
    endInclusive: `${y}-12-31`,
    days,
    kind: 'yearly',
    valid: true,
    year: y,
    month: 1,
  };
}

/**
 * Computes half-open [from, to) report bounds and auto-mapped report kind
 * (1 day -> daily, 2..10 days -> weekly, 11..180 days -> monthly, >180d or full year -> yearly).
 */
export function computeReportPeriodRange(
  preset: ReportPeriodPreset,
  opts: { now?: number; customStart?: string; customEnd?: string } = {},
): ReportPeriodRange {
  if (preset !== 'custom') {
    const { granularity, offset } = mapPresetToGranularityOffset(preset);
    if (granularity !== 'custom') {
      const r = computeSteppedReportRange(granularity, offset, { now: opts.now });
      return {
        from: r.from,
        to: r.to,
        endInclusive: r.endInclusive,
        days: r.days,
        kind: r.kind,
        valid: r.valid,
      };
    }
  }

  const start = (opts.customStart ?? '').trim();
  const end = (opts.customEnd ?? '').trim();
  const startUtc = parseYmdUtcMs(start);
  const endUtc = parseYmdUtcMs(end);
  if (startUtc === null || endUtc === null || startUtc > endUtc) {
    return {
      from: start,
      to: end,
      endInclusive: end,
      days: 0,
      kind: 'weekly',
      valid: false,
    };
  }
  const days = Math.round((endUtc - startUtc) / 86_400_000) + 1;
  const isFullYear =
    start.endsWith('-01-01') && end.endsWith('-12-31') && start.slice(0, 4) === end.slice(0, 4);
  const kind: 'daily' | 'weekly' | 'monthly' | 'yearly' =
    days <= 1 ? 'daily' : days <= 10 ? 'weekly' : isFullYear || days > 180 ? 'yearly' : 'monthly';
  return {
    from: start,
    to: addYmdDays(end, 1),
    endInclusive: end,
    days,
    kind,
    valid: true,
  };
}

export function isoWeekNumber(ms: number): number {
  const d = new Date(ms);
  const utc = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

export function isUnknownRepo(project: string | null | undefined): boolean {
  if (!project) return true;
  const trimmed = project.trim();
  return !trimmed || trimmed === '(no project)' || trimmed === '(unknown)';
}

export function shortProject(project: string | null): string {
  if (isUnknownRepo(project)) return '未识别仓库';
  let cleaned = project!.trim().replace(/\\/g, '/').replace(/\.git$/i, '').replace(/\/+$/, '');
  const codexWt = /(?:^|\/)\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/.*)?$/i.exec(cleaned);
  if (codexWt?.[1]) return codexWt[1];
  cleaned = cleaned
    .replace(/\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/i, '')
    .replace(/\/\.worktrees\/[^/]+(?:\/.*)?$/i, '')
    .replace(/\/worktrees\/[^/]+(?:\/.*)?$/i, '')
    .replace(/-worktrees(?:\/.*)?$/i, '')
    .replace(/-wt(?:\/.*)?$/i, '');
  const scp = /^[^/\s@]+@[^/\s:]+:(.+)$/.exec(cleaned);
  const tail = scp ? scp[1]! : cleaned;
  const parts = tail.split('/').filter(Boolean);
  return parts.at(-1) ?? cleaned;
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export const PALETTE_SIZE = 6;

export function colorSlot(key: string | null): number {
  if (!key) return 0;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return (hash % PALETTE_SIZE) + 1;
}

/**
 * Assigns color slots (1..6) for a Top-N ordered list so adjacent items (and top-6 items)
 * never collide on the same hue while staying deterministic when no collision occurs.
 */
export function assignDistinctSlots<T>(items: readonly T[], keyOf: (item: T) => string | null): number[] {
  const used = new Set<number>();
  const out: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const key = keyOf(items[i]!);
    if (!key) {
      out.push(0);
      continue;
    }
    const preferred = colorSlot(key);
    const prev = i > 0 ? out[i - 1]! : 0;
    let slot = preferred;
    if (used.has(slot) || slot === prev) {
      let picked = 0;
      for (let step = 1; step < PALETTE_SIZE; step += 1) {
        const cand = ((preferred - 1 + step) % PALETTE_SIZE) + 1;
        if (!used.has(cand) && cand !== prev) {
          picked = cand;
          break;
        }
      }
      if (!picked) {
        for (let step = 1; step < PALETTE_SIZE; step += 1) {
          const cand = ((preferred - 1 + step) % PALETTE_SIZE) + 1;
          if (cand !== prev) {
            picked = cand;
            break;
          }
        }
      }
      slot = picked || preferred;
    }
    used.add(slot);
    out.push(slot);
  }
  return out;
}

export function stripXmlWrappers(text: string | null | undefined): string {
  if (!text) return '';
  let s = text.trim();
  const closedReq = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (closedReq) {
    s = closedReq[1]!.trim();
  } else {
    s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, '');
    s = s.replace(/<\/?USER_REQUEST>/gi, '');
    s = s.trim();
  }
  return s;
}

/** Lightweight single-line plain-text sanitizer for list previews (preserves Markdown in detail drawers). */
export function stripMarkdown(text: string | null | undefined): string {
  let s = stripXmlWrappers(text);
  if (!s) return '';
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*$/g, '$1');
  s = s.replace(/<((?:https?|file):\/\/[^>]+)>/gi, '');
  s = s.replace(/\bfile:\/\/[^\s)\]]+/gi, '');
  s = s.replace(/```[a-zA-Z0-9_-]*\s*/g, ' ');
  s = s.replace(/`+/g, '');
  s = s.replace(/(^|\n)\s*[-*_]{3,}\s*(?=\n|$)/g, '$1');
  s = s.replace(/(^|\n)\s*#{1,6}(?:\s+|$)/g, '$1');
  s = s.replace(/(^|\n)\s*>\s*/g, '$1');
  s = s.replace(/(^|\n)\s*(?:[-*+]|\d+\.)\s+/g, '$1');
  s = s.replace(/\*\*([\s\S]*?)\*\*/g, '$1').replace(/\*\*/g, '');
  s = s.replace(/(^|[\s(（])__([^_\n]+)__(?=[\s)），。,.!?]|$)/g, '$1$2');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/\s+/g, ' ').replace(/\s*[-*_]{3,}\s*$/, '').replace(/\s+#{1,6}$/, '').trim();
  return s;
}

export function sessionDisplayTitle(s: { title: string | null; firstInput?: string | null; id?: string }): string {
  const title = stripMarkdown(s.title);
  if (title) return title;
  const first = stripMarkdown(s.firstInput);
  if (first) return first.slice(0, 64);
  return s.id ?? '未命名对话';
}

export function computePeakHours(byHour: { hour: number; humanInputs: number; focusTimeMs: number }[]): string {
  const ranked = [...byHour]
    .filter((h) => h.humanInputs > 0 || h.focusTimeMs > 0)
    .sort((a, b) => b.humanInputs - a.humanInputs || b.focusTimeMs - a.focusTimeMs);
  if (ranked.length === 0) return '暂无活跃高峰';
  const picks: number[] = [ranked[0]!.hour];
  const second = ranked.find((h) => Math.abs(h.hour - picks[0]!) >= 3);
  if (second) picks.push(second.hour);
  picks.sort((a, b) => a - b);
  return `高峰 ${picks.map((h) => `${String(h).padStart(2, '0')}:00`).join(' · ')}`;
}
