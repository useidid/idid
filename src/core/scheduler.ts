import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AutoClassifySchedule, Config, ScheduleConfig } from '../config.ts';
import { resolvedRunnerConfig, resolvedScheduleConfig } from '../config.ts';
import { get } from '../schema.ts';
import { formatLocal } from '../time.ts';
import type { PromptPlugin } from './plugins.ts';
import type { JobManager } from './runner.ts';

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
  lastWeeklyConsolidateCheckAt: number | null;
  lastWeeklyConsolidateTriggeredAt: number | null;
  lastWeeklyConsolidateSkippedReason: string | null;
  lastDailyReportCheckAt: number | null;
  lastDailyReportTriggeredAt: number | null;
  lastDailyReportSkippedReason: string | null;
  lastWeeklyReportCheckAt: number | null;
  lastWeeklyReportTriggeredAt: number | null;
  lastWeeklyReportSkippedReason: string | null;
  lastDailyPlanCheckAt: number | null;
  lastDailyPlanTriggeredAt: number | null;
  lastDailyPlanSkippedReason: string | null;
}

/**
 * Counts main sessions that either have no topic links or whose fingerprint
 * changed since the last 'topics' analyzer run. Used as the strict 0-token dirty
 * gate before scheduled auto-classification consumes any model quota.
 */
export function countDirtySessions(db: DatabaseSync): {
  unclassified: number;
  stale: number;
} {
  const row = get<{ unclassified: number; stale: number }>(
    db,
    `SELECT
       COALESCE(SUM(CASE
         WHEN NOT EXISTS (SELECT 1 FROM topic_links l WHERE l.session_id = s.id)
          AND NOT EXISTS (
            SELECT 1 FROM runs r
             WHERE r.session_id = s.id AND r.analyzer = 'topics'
               AND r.input_fingerprint IS NOT NULL AND r.input_fingerprint = o.fingerprint
          )
         THEN 1 ELSE 0 END), 0) AS unclassified,
       COALESCE(SUM(CASE
         WHEN NOT EXISTS (
           SELECT 1 FROM runs r
            WHERE r.session_id = s.id AND r.analyzer = 'topics'
              AND r.input_fingerprint IS NOT NULL AND r.input_fingerprint = o.fingerprint
         )
         AND (
           NOT EXISTS (SELECT 1 FROM topic_links l WHERE l.session_id = s.id)
           OR EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics')
           OR o.last_active_at > COALESCE((SELECT MAX(l.created_at) FROM topic_links l WHERE l.session_id = s.id), 0)
         )
         THEN 1 ELSE 0 END), 0) AS stale
      FROM sessions s
      JOIN session_overview o ON o.session_id = s.id
     WHERE s.kind = 'main' AND s.ignored = 0`,
  );
  return {
    unclassified: Number(row?.unclassified ?? 0),
    stale: Number(row?.stale ?? 0),
  };
}

export function isAutoScheduleDue(
  mode: AutoClassifySchedule,
  nowMs: number,
  lastCheckAt: number | null,
  timezone: string,
): boolean {
  if (mode === 'off') return false;
  if (mode === 'every_6h') {
    return lastCheckAt === null || nowMs - lastCheckAt >= 6 * 3_600_000;
  }
  const localStr = formatLocal(nowMs, timezone);
  const today = localStr.slice(0, 10);
  const hour = Number(localStr.slice(11, 13));
  const lastDay = lastCheckAt !== null ? formatLocal(lastCheckAt, timezone).slice(0, 10) : null;
  if (mode === 'daily_22') {
    return hour >= 22 && lastDay !== today;
  }
  if (mode === 'weekly_fri_18') {
    // Determine weekday in target timezone using local date (YYYY-MM-DD)
    const [y, m, d] = today.split('-').map(Number);
    const weekday = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay(); // 5 = Friday
    return weekday === 5 && hour >= 18 && lastDay !== today;
  }
  return false;
}

export function isWeeklyConsolidateDue(
  enabled: boolean,
  nowMs: number,
  lastCheckAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  const localStr = formatLocal(nowMs, timezone);
  const today = localStr.slice(0, 10);
  const hour = Number(localStr.slice(11, 13));
  const lastDay = lastCheckAt !== null ? formatLocal(lastCheckAt, timezone).slice(0, 10) : null;
  const [y, m, d] = today.split('-').map(Number);
  const weekday = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay(); // 0 = Sunday
  return weekday === 0 && hour >= 20 && lastDay !== today;
}

export function isDailyReportDue(
  enabled: boolean,
  nowMs: number,
  lastCheckAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  const localStr = formatLocal(nowMs, timezone);
  const today = localStr.slice(0, 10);
  const hour = Number(localStr.slice(11, 13));
  const lastDay = lastCheckAt !== null ? formatLocal(lastCheckAt, timezone).slice(0, 10) : null;
  return hour >= 21 && lastDay !== today;
}

export function isWeeklyReportDue(
  enabled: boolean,
  nowMs: number,
  lastCheckAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  const localStr = formatLocal(nowMs, timezone);
  const today = localStr.slice(0, 10);
  const hour = Number(localStr.slice(11, 13));
  const lastDay = lastCheckAt !== null ? formatLocal(lastCheckAt, timezone).slice(0, 10) : null;
  const [y, m, d] = today.split('-').map(Number);
  const weekday = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay(); // 5 = Friday
  return weekday === 5 && hour >= 18 && lastDay !== today;
}

export function isDailyPlanDue(
  enabled: boolean,
  nowMs: number,
  lastCheckAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  const localStr = formatLocal(nowMs, timezone);
  const today = localStr.slice(0, 10);
  const hour = Number(localStr.slice(11, 13));
  const lastDay = lastCheckAt !== null ? formatLocal(lastCheckAt, timezone).slice(0, 10) : null;
  return hour >= 6 && lastDay !== today;
}

function shiftYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function parseLocalAsUtcMs(localStr: string): number {
  const [y, m, d] = localStr.slice(0, 10).split('-').map(Number);
  const hh = Number(localStr.slice(11, 13));
  const mi = Number(localStr.slice(14, 16));
  return Date.UTC(y!, m! - 1, d!, hh, mi, 0, 0);
}

/** Resolves a local `YYYY-MM-DD HH:00` wall-clock instant in `timezone` to UTC ms. */
function localHourToUtcMs(ymd: string, hour: number, timezone: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const targetWallMs = Date.UTC(y!, m! - 1, d!, hour, 0, 0, 0);
  let guess = targetWallMs;
  for (let i = 0; i < 3; i += 1) {
    const shownWallMs = parseLocalAsUtcMs(formatLocal(guess, timezone));
    const diff = shownWallMs - targetWallMs;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

/** Most recent scheduled slot at or before `nowMs` for `autoClassify`, or null when off. */
export function lastAutoScheduleSlot(
  mode: AutoClassifySchedule,
  nowMs: number,
  timezone: string,
): number | null {
  if (mode === 'off') return null;
  if (mode === 'every_6h') return nowMs - 6 * 3_600_000;
  const today = formatLocal(nowMs, timezone).slice(0, 10);
  if (mode === 'daily_22') {
    const todaySlot = localHourToUtcMs(today, 22, timezone);
    return todaySlot <= nowMs ? todaySlot : localHourToUtcMs(shiftYmd(today, -1), 22, timezone);
  }
  if (mode === 'weekly_fri_18') {
    for (let back = 0; back <= 7; back += 1) {
      const candidate = shiftYmd(today, -back);
      const [y, m, d] = candidate.split('-').map(Number);
      if (new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() !== 5) continue;
      const slot = localHourToUtcMs(candidate, 18, timezone);
      if (slot <= nowMs) return slot;
    }
  }
  return null;
}

/** Most recent Sunday 20:00 local slot at or before `nowMs`. */
export function lastWeeklyConsolidateSlot(nowMs: number, timezone: string): number {
  const today = formatLocal(nowMs, timezone).slice(0, 10);
  for (let back = 0; back <= 7; back += 1) {
    const candidate = shiftYmd(today, -back);
    const [y, m, d] = candidate.split('-').map(Number);
    if (new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() !== 0) continue;
    const slot = localHourToUtcMs(candidate, 20, timezone);
    if (slot <= nowMs) return slot;
  }
  return nowMs - 7 * 86_400_000;
}

/** True when `autoClassify` is enabled and has missed at least one scheduled cycle. */
export function isAutoScheduleOverdue(
  mode: AutoClassifySchedule,
  nowMs: number,
  lastAt: number | null,
  timezone: string,
): boolean {
  const slot = lastAutoScheduleSlot(mode, nowMs, timezone);
  if (slot === null) return false;
  return lastAt === null || lastAt < slot;
}

/** True when `weeklyConsolidate` is enabled and has missed the most recent Sunday 20:00 slot. */
export function isWeeklyConsolidateOverdue(
  enabled: boolean,
  nowMs: number,
  lastAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  const slot = lastWeeklyConsolidateSlot(nowMs, timezone);
  return lastAt === null || lastAt < slot;
}

/** Most recent 21:00 local slot at or before `nowMs`. */
export function lastDailyReportSlot(nowMs: number, timezone: string): number {
  const today = formatLocal(nowMs, timezone).slice(0, 10);
  const todaySlot = localHourToUtcMs(today, 21, timezone);
  return todaySlot <= nowMs ? todaySlot : localHourToUtcMs(shiftYmd(today, -1), 21, timezone);
}

/** Most recent Friday 18:00 local slot at or before `nowMs`. */
export function lastWeeklyReportSlot(nowMs: number, timezone: string): number {
  const today = formatLocal(nowMs, timezone).slice(0, 10);
  for (let back = 0; back <= 7; back += 1) {
    const candidate = shiftYmd(today, -back);
    const [y, m, d] = candidate.split('-').map(Number);
    if (new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() !== 5) continue;
    const slot = localHourToUtcMs(candidate, 18, timezone);
    if (slot <= nowMs) return slot;
  }
  return nowMs - 7 * 86_400_000;
}

export function isDailyReportOverdue(
  enabled: boolean,
  nowMs: number,
  lastAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  return lastAt === null || lastAt < lastDailyReportSlot(nowMs, timezone);
}

export function isWeeklyReportOverdue(
  enabled: boolean,
  nowMs: number,
  lastAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  return lastAt === null || lastAt < lastWeeklyReportSlot(nowMs, timezone);
}

/** Most recent 06:00 local slot at or before `nowMs`. */
export function lastDailyPlanSlot(nowMs: number, timezone: string): number {
  const today = formatLocal(nowMs, timezone).slice(0, 10);
  const todaySlot = localHourToUtcMs(today, 6, timezone);
  return todaySlot <= nowMs ? todaySlot : localHourToUtcMs(shiftYmd(today, -1), 6, timezone);
}

export function isDailyPlanOverdue(
  enabled: boolean,
  nowMs: number,
  lastAt: number | null,
  timezone: string,
): boolean {
  if (!enabled) return false;
  return lastAt === null || lastAt < lastDailyPlanSlot(nowMs, timezone);
}

function reportPeriodRange(
  kind: 'daily' | 'weekly',
  nowMs: number,
  timezone: string,
): { fromYmd: string; toYmd: string; fromMs: number; toMs: number } {
  const todayYmd = formatLocal(nowMs, timezone).slice(0, 10);
  if (kind === 'daily') {
    const toYmd = shiftYmd(todayYmd, 1);
    return {
      fromYmd: todayYmd,
      toYmd,
      fromMs: localHourToUtcMs(todayYmd, 0, timezone),
      toMs: localHourToUtcMs(toYmd, 0, timezone),
    };
  }
  const [y, m, d] = todayYmd.split('-').map(Number);
  const weekday = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  const mondayYmd = shiftYmd(todayYmd, -((weekday + 6) % 7));
  const nextMondayYmd = shiftYmd(mondayYmd, 7);
  return {
    fromYmd: mondayYmd,
    toYmd: nextMondayYmd,
    fromMs: localHourToUtcMs(mondayYmd, 0, timezone),
    toMs: localHourToUtcMs(nextMondayYmd, 0, timezone),
  };
}

/** 0-token gate: true only when new topic links or topics were added since the last consolidation pass. */
export function hasNewTopicChangesForConsolidate(db: DatabaseSync): boolean {
  const topicCount = Number(get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM topics')?.n ?? 0);
  if (topicCount === 0) return false;
  const lastCons = Number(
    get<{ t: number | null }>(
      db,
      `SELECT MAX(created_at) AS t FROM runs WHERE analyzer IN ('topic-merge', 'topic-progress')`,
    )?.t ?? 0,
  );
  const latestActivity = Number(
    get<{ t: number | null }>(
      db,
      `SELECT MAX(ts) AS t FROM (
         SELECT MAX(created_at) AS ts FROM topic_links
         UNION ALL
         SELECT MAX(created_at) AS ts FROM topics
       )`,
    )?.t ?? 0,
  );
  return latestActivity > lastCons;
}

function nextHint(mode: AutoClassifySchedule): string {
  if (mode === 'off') return '已关闭（仅手动触发）';
  if (mode === 'every_6h') return '每 6 小时检查变动后自动归类';
  if (mode === 'daily_22') return '每天 22:00 检查变动后自动归类';
  return '每周五 18:00 检查变动后自动归类';
}

export interface ServerSchedulerOptions {
  db: DatabaseSync;
  timezone: string;
  getConfig: () => Config;
  listPlugins: () => PromptPlugin[];
  runSync: (scope: 'local' | 'remote' | 'all') => Promise<void>;
  isSyncing: () => boolean;
  jobs: JobManager;
  /** Optional JSON file storing last check/trigger timestamps for desktop startup catch-up. */
  statePath?: string;
}

interface PersistedSchedulerState {
  lastAutoCheckAt?: number | null;
  lastAutoTriggeredAt?: number | null;
  lastWeeklyConsolidateCheckAt?: number | null;
  lastWeeklyConsolidateTriggeredAt?: number | null;
  lastDailyReportCheckAt?: number | null;
  lastDailyReportTriggeredAt?: number | null;
  lastWeeklyReportCheckAt?: number | null;
  lastWeeklyReportTriggeredAt?: number | null;
  lastDailyPlanCheckAt?: number | null;
  lastDailyPlanTriggeredAt?: number | null;
}

function readNumOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

export class ServerScheduler {
  private readonly opts: ServerSchedulerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastLocalSyncAt: number | null = null;
  private lastRemoteSyncAt: number | null = null;
  private lastSyncError: string | null = null;
  private lastAutoCheckAt: number | null = null;
  private lastAutoTriggeredAt: number | null = null;
  private lastAutoSkippedReason: string | null = null;
  private lastAutoJobId: string | null = null;
  private lastWeeklyConsolidateCheckAt: number | null = null;
  private lastWeeklyConsolidateTriggeredAt: number | null = null;
  private lastWeeklyConsolidateSkippedReason: string | null = null;
  private lastDailyReportCheckAt: number | null = null;
  private lastDailyReportTriggeredAt: number | null = null;
  private lastDailyReportSkippedReason: string | null = null;
  private lastWeeklyReportCheckAt: number | null = null;
  private lastWeeklyReportTriggeredAt: number | null = null;
  private lastWeeklyReportSkippedReason: string | null = null;
  private lastDailyPlanCheckAt: number | null = null;
  private lastDailyPlanTriggeredAt: number | null = null;
  private lastDailyPlanSkippedReason: string | null = null;

  constructor(opts: ServerSchedulerOptions) {
    this.opts = opts;
    this.loadPersistedState();
  }

  private loadPersistedState(): void {
    const file = this.opts.statePath;
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as PersistedSchedulerState;
      this.lastAutoCheckAt = readNumOrNull(raw.lastAutoCheckAt);
      this.lastAutoTriggeredAt = readNumOrNull(raw.lastAutoTriggeredAt);
      this.lastWeeklyConsolidateCheckAt = readNumOrNull(raw.lastWeeklyConsolidateCheckAt);
      this.lastWeeklyConsolidateTriggeredAt = readNumOrNull(raw.lastWeeklyConsolidateTriggeredAt);
      this.lastDailyReportCheckAt = readNumOrNull(raw.lastDailyReportCheckAt);
      this.lastDailyReportTriggeredAt = readNumOrNull(raw.lastDailyReportTriggeredAt);
      this.lastWeeklyReportCheckAt = readNumOrNull(raw.lastWeeklyReportCheckAt);
      this.lastWeeklyReportTriggeredAt = readNumOrNull(raw.lastWeeklyReportTriggeredAt);
      this.lastDailyPlanCheckAt = readNumOrNull(raw.lastDailyPlanCheckAt);
      this.lastDailyPlanTriggeredAt = readNumOrNull(raw.lastDailyPlanTriggeredAt);
    } catch {
      // ignore corrupted state file
    }
  }

  private savePersistedState(): void {
    const file = this.opts.statePath;
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const payload: PersistedSchedulerState = {
        lastAutoCheckAt: this.lastAutoCheckAt,
        lastAutoTriggeredAt: this.lastAutoTriggeredAt,
        lastWeeklyConsolidateCheckAt: this.lastWeeklyConsolidateCheckAt,
        lastWeeklyConsolidateTriggeredAt: this.lastWeeklyConsolidateTriggeredAt,
        lastDailyReportCheckAt: this.lastDailyReportCheckAt,
        lastDailyReportTriggeredAt: this.lastDailyReportTriggeredAt,
        lastWeeklyReportCheckAt: this.lastWeeklyReportCheckAt,
        lastWeeklyReportTriggeredAt: this.lastWeeklyReportTriggeredAt,
        lastDailyPlanCheckAt: this.lastDailyPlanCheckAt,
        lastDailyPlanTriggeredAt: this.lastDailyPlanTriggeredAt,
      };
      writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // best-effort persistence
    }
  }

  private latestDbRunAt(analyzers: string[]): number | null {
    const placeholders = analyzers.map(() => '?').join(',');
    const row = get<{ t: number | null }>(
      this.opts.db,
      `SELECT MAX(created_at) AS t FROM runs WHERE analyzer IN (${placeholders})`,
      ...analyzers,
    );
    return readNumOrNull(row?.t);
  }

  private runAutoClassifyPass(nowMs: number, fullConfig: Config): boolean {
    this.lastAutoCheckAt = nowMs;
    const dirty = countDirtySessions(this.opts.db);
    if (dirty.unclassified === 0 && dirty.stale === 0) {
      this.lastAutoSkippedReason = '无未归类或新增变动会话，跳过（0 消耗）';
      this.savePersistedState();
      return false;
    }
    const plugins = this.opts.listPlugins();
    const targetPlugin = plugins.find((p) => p.id === 'auto-classify') ? 'auto-classify' : 'idid';
    try {
      const job = this.opts.jobs.start({
        plugins,
        pluginId: targetPlugin,
        runnerConfig: resolvedRunnerConfig(fullConfig),
        trigger: 'schedule',
      });
      this.lastAutoTriggeredAt = nowMs;
      this.lastAutoSkippedReason = null;
      this.lastAutoJobId = job.id;
      this.savePersistedState();
      return true;
    } catch (err) {
      this.lastAutoSkippedReason = (err as Error).message;
      this.savePersistedState();
      return false;
    }
  }

  private runWeeklyConsolidatePass(nowMs: number, fullConfig: Config): boolean {
    this.lastWeeklyConsolidateCheckAt = nowMs;
    if (!hasNewTopicChangesForConsolidate(this.opts.db)) {
      this.lastWeeklyConsolidateSkippedReason = '本周无新增归类变动，跳过整理（0 消耗）';
      this.savePersistedState();
      return false;
    }
    const plugins = this.opts.listPlugins();
    if (!plugins.some((p) => p.id === 'topic-consolidate')) {
      this.lastWeeklyConsolidateSkippedReason = '未找到 topic-consolidate 技能';
      this.savePersistedState();
      return false;
    }
    try {
      this.opts.jobs.start({
        plugins,
        pluginId: 'topic-consolidate',
        runnerConfig: resolvedRunnerConfig(fullConfig),
        trigger: 'schedule',
      });
      this.lastWeeklyConsolidateTriggeredAt = nowMs;
      this.lastWeeklyConsolidateSkippedReason = null;
      this.savePersistedState();
      return true;
    } catch (err) {
      this.lastWeeklyConsolidateSkippedReason = (err as Error).message;
      this.savePersistedState();
      return false;
    }
  }

  private latestInsightAt(kind: 'daily' | 'weekly' | 'daily-plan'): number | null {
    const row = get<{ t: number | null }>(
      this.opts.db,
      'SELECT MAX(created_at) AS t FROM insights WHERE kind = ?',
      kind,
    );
    return readNumOrNull(row?.t);
  }

  private isReportBusy(): boolean {
    return typeof this.opts.jobs.hasConflict === 'function'
      ? this.opts.jobs.hasConflict('weekly-report')
      : Boolean(this.opts.jobs.runningJob());
  }

  private isDailyPlanBusy(): boolean {
    return typeof this.opts.jobs.hasConflict === 'function'
      ? this.opts.jobs.hasConflict('daily-plan')
      : Boolean(this.opts.jobs.runningJob());
  }

  private runReportPass(kind: 'daily' | 'weekly', nowMs: number, fullConfig: Config): boolean {
    const setCheck = (at: number) => {
      if (kind === 'daily') this.lastDailyReportCheckAt = at;
      else this.lastWeeklyReportCheckAt = at;
    };
    const setTriggered = (at: number) => {
      if (kind === 'daily') {
        this.lastDailyReportTriggeredAt = at;
        this.lastDailyReportSkippedReason = null;
      } else {
        this.lastWeeklyReportTriggeredAt = at;
        this.lastWeeklyReportSkippedReason = null;
      }
    };
    const setSkipped = (reason: string) => {
      if (kind === 'daily') this.lastDailyReportSkippedReason = reason;
      else this.lastWeeklyReportSkippedReason = reason;
    };
    const label = kind === 'daily' ? '日报' : '周报';
    const scopeText = kind === 'daily' ? '今日' : '本周';

    setCheck(nowMs);
    const { fromYmd, toYmd, fromMs, toMs } = reportPeriodRange(kind, nowMs, this.opts.timezone);
    const latestTurnAt = readNumOrNull(
      get<{ latest: number | null }>(
        this.opts.db,
        `SELECT MAX(t.started_at) AS latest
           FROM turns t JOIN sessions s ON s.id = t.session_id
          WHERE s.kind = 'main' AND s.ignored = 0 AND t.started_at >= ? AND t.started_at < ?`,
        fromMs,
        toMs,
      )?.latest,
    );
    if (latestTurnAt === null) {
      setSkipped(`${scopeText}无对话记录，跳过${label}（0 消耗）`);
      this.savePersistedState();
      return false;
    }
    const fresh = get<{ ok: number }>(
      this.opts.db,
      `SELECT 1 AS ok FROM insights
        WHERE kind = ? AND period_start = ? AND period_end = ? AND created_at >= ?
        LIMIT 1`,
      kind,
      fromMs,
      toMs,
      latestTurnAt,
    );
    if (fresh) {
      setSkipped(`${scopeText}${label}已是最新，跳过（0 消耗）`);
      this.savePersistedState();
      return false;
    }
    if (this.isReportBusy()) {
      setSkipped(`已有报告任务运行中，跳过${label}`);
      this.savePersistedState();
      return false;
    }
    const plugins = this.opts.listPlugins();
    if (!plugins.some((p) => p.id === 'weekly-report')) {
      setSkipped('未找到 weekly-report 技能');
      this.savePersistedState();
      return false;
    }
    try {
      this.opts.jobs.start({
        plugins,
        pluginId: 'weekly-report',
        runnerConfig: resolvedRunnerConfig(fullConfig),
        from: fromYmd,
        to: toYmd,
        fromMs,
        toMs,
        trigger: 'schedule',
      });
      setTriggered(nowMs);
      this.savePersistedState();
      return true;
    } catch (err) {
      setSkipped((err as Error).message);
      this.savePersistedState();
      return false;
    }
  }

  private runDailyPlanPass(nowMs: number, fullConfig: Config): boolean {
    this.lastDailyPlanCheckAt = nowMs;
    const { fromYmd, toYmd, fromMs, toMs } = reportPeriodRange('daily', nowMs, this.opts.timezone);
    const existing = get<{ ok: number }>(
      this.opts.db,
      `SELECT 1 AS ok FROM insights
        WHERE kind = 'daily-plan' AND period_start = ? AND period_end = ?
        LIMIT 1`,
      fromMs,
      toMs,
    );
    if (existing) {
      this.lastDailyPlanSkippedReason = '今日计划已生成，跳过（0 消耗）';
      this.savePersistedState();
      return false;
    }

    const hasRecentTurns = Boolean(
      get<{ ok: number }>(
        this.opts.db,
        `SELECT 1 AS ok
           FROM turns t JOIN sessions s ON s.id = t.session_id
          WHERE s.kind = 'main' AND s.ignored = 0 AND t.started_at >= ?
          LIMIT 1`,
        fromMs - 7 * 86_400_000,
      ),
    );
    const hasOpenTopics = Boolean(
      get<{ ok: number }>(
        this.opts.db,
        `SELECT 1 AS ok FROM topics WHERE status IN ('active', 'stalled') LIMIT 1`,
      ),
    );
    if (!hasRecentTurns && !hasOpenTopics) {
      this.lastDailyPlanSkippedReason = '近 7 天无对话且无进行中或搁置事情，跳过今日计划（0 消耗）';
      this.savePersistedState();
      return false;
    }
    if (this.isDailyPlanBusy()) {
      this.lastDailyPlanSkippedReason = '已有今日计划任务运行中，跳过';
      this.savePersistedState();
      return false;
    }
    const plugins = this.opts.listPlugins();
    if (!plugins.some((p) => p.id === 'daily-plan')) {
      this.lastDailyPlanSkippedReason = '未找到 daily-plan 技能';
      this.savePersistedState();
      return false;
    }
    try {
      this.opts.jobs.start({
        plugins,
        pluginId: 'daily-plan',
        runnerConfig: resolvedRunnerConfig(fullConfig),
        from: fromYmd,
        to: toYmd,
        fromMs,
        toMs,
        trigger: 'schedule',
      });
      this.lastDailyPlanTriggeredAt = nowMs;
      this.lastDailyPlanSkippedReason = null;
      this.savePersistedState();
      return true;
    } catch (err) {
      this.lastDailyPlanSkippedReason = (err as Error).message;
      this.savePersistedState();
      return false;
    }
  }

  /**
   * Desktop startup cycle (zero background daemon):
   * 1. Runs one incremental sync on open (unless `skipSync` is set after initial cold scan).
   * 2. If scheduled auto-classify or weekly topic cleanup is enabled AND overdue since the last
   *    recorded check/run, runs one catch-up pass behind the 0-token dirty gate. Disabled schedules stay idle.
   */
  async runStartupCatchUp(opts: { nowMs?: number; skipSync?: boolean } = {}): Promise<{
    synced: boolean;
    triggeredAutoClassify: boolean;
    triggeredWeeklyConsolidate: boolean;
    triggeredDailyReport: boolean;
    triggeredWeeklyReport: boolean;
    triggeredDailyPlan: boolean;
  }> {
    const nowMs = opts.nowMs ?? Date.now();
    const fullConfig = this.opts.getConfig();
    const sched = resolvedScheduleConfig(fullConfig);

    let synced = false;
    if (!opts.skipSync && sched.syncEnabled && !this.opts.isSyncing()) {
      const hasRemote = fullConfig.hosts?.some((h) => h.ssh !== null && h.enabled !== false) ?? false;
      const scope: 'local' | 'all' = hasRemote ? 'all' : 'local';
      try {
        await this.opts.runSync(scope);
        this.noteSyncCompleted(scope, nowMs);
        synced = true;
      } catch (err) {
        this.lastSyncError = (err as Error).message;
      }
    }

    let triggeredAutoClassify = false;
    let triggeredWeeklyConsolidate = false;
    let triggeredDailyReport = false;
    let triggeredWeeklyReport = false;
    let triggeredDailyPlan = false;

    const lastAutoKnown = Math.max(
      this.lastAutoCheckAt ?? 0,
      this.lastAutoTriggeredAt ?? 0,
      this.latestDbRunAt(['topics']) ?? 0,
    );
    const effectiveLastAuto = lastAutoKnown > 0 ? lastAutoKnown : null;
    const classifyBusy =
      typeof this.opts.jobs.hasConflict === 'function'
        ? this.opts.jobs.hasConflict('auto-classify')
        : Boolean(this.opts.jobs.runningJob());
    if (
      sched.autoClassify !== 'off' &&
      !classifyBusy &&
      isAutoScheduleOverdue(sched.autoClassify, nowMs, effectiveLastAuto, this.opts.timezone)
    ) {
      triggeredAutoClassify = this.runAutoClassifyPass(nowMs, fullConfig);
    }

    const lastConsKnown = Math.max(
      this.lastWeeklyConsolidateCheckAt ?? 0,
      this.lastWeeklyConsolidateTriggeredAt ?? 0,
      this.latestDbRunAt(['topic-merge', 'topic-progress']) ?? 0,
    );
    const effectiveLastCons = lastConsKnown > 0 ? lastConsKnown : null;
    const consolidateBusy =
      typeof this.opts.jobs.hasConflict === 'function'
        ? this.opts.jobs.hasConflict('topic-consolidate')
        : Boolean(this.opts.jobs.runningJob());
    if (
      Boolean(sched.weeklyConsolidate) &&
      !consolidateBusy &&
      isWeeklyConsolidateOverdue(true, nowMs, effectiveLastCons, this.opts.timezone)
    ) {
      triggeredWeeklyConsolidate = this.runWeeklyConsolidatePass(nowMs, fullConfig);
    }

    const lastDailyKnown = Math.max(
      this.lastDailyReportCheckAt ?? 0,
      this.lastDailyReportTriggeredAt ?? 0,
      this.latestInsightAt('daily') ?? 0,
    );
    if (
      Boolean(sched.autoDailyReport) &&
      !this.isReportBusy() &&
      isDailyReportOverdue(true, nowMs, lastDailyKnown > 0 ? lastDailyKnown : null, this.opts.timezone)
    ) {
      triggeredDailyReport = this.runReportPass('daily', nowMs, fullConfig);
    }

    const lastWeeklyKnown = Math.max(
      this.lastWeeklyReportCheckAt ?? 0,
      this.lastWeeklyReportTriggeredAt ?? 0,
      this.latestInsightAt('weekly') ?? 0,
    );
    if (
      Boolean(sched.autoWeeklyReport) &&
      !this.isReportBusy() &&
      isWeeklyReportOverdue(true, nowMs, lastWeeklyKnown > 0 ? lastWeeklyKnown : null, this.opts.timezone)
    ) {
      triggeredWeeklyReport = this.runReportPass('weekly', nowMs, fullConfig);
    }

    const lastPlanKnown = Math.max(
      this.lastDailyPlanCheckAt ?? 0,
      this.lastDailyPlanTriggeredAt ?? 0,
      this.latestInsightAt('daily-plan') ?? 0,
    );
    if (
      Boolean(sched.autoDailyPlan) &&
      !this.isDailyPlanBusy() &&
      isDailyPlanOverdue(true, nowMs, lastPlanKnown > 0 ? lastPlanKnown : null, this.opts.timezone)
    ) {
      triggeredDailyPlan = this.runDailyPlanPass(nowMs, fullConfig);
    }

    return {
      synced,
      triggeredAutoClassify,
      triggeredWeeklyConsolidate,
      triggeredDailyReport,
      triggeredWeeklyReport,
      triggeredDailyPlan,
    };
  }

  noteSyncCompleted(scope: 'local' | 'remote' | 'all', at = Date.now()): void {
    if (scope === 'local' || scope === 'all') this.lastLocalSyncAt = at;
    if (scope === 'remote' || scope === 'all') this.lastRemoteSyncAt = at;
    this.lastSyncError = null;
  }

  start(): void {
    if (this.timer) return;
    // Check once per minute; cheap no-op unless interval elapsed.
    this.timer = setInterval(() => {
      void this.tick();
    }, 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  status(): SchedulerStatus {
    const cfg = resolvedScheduleConfig(this.opts.getConfig());
    return {
      config: cfg,
      lastLocalSyncAt: this.lastLocalSyncAt,
      lastRemoteSyncAt: this.lastRemoteSyncAt,
      lastSyncError: this.lastSyncError,
      lastAutoCheckAt: this.lastAutoCheckAt,
      lastAutoTriggeredAt: this.lastAutoTriggeredAt,
      lastAutoSkippedReason: this.lastAutoSkippedReason,
      lastAutoJobId: this.lastAutoJobId,
      nextAutoCheckHint: nextHint(cfg.autoClassify),
      lastWeeklyConsolidateCheckAt: this.lastWeeklyConsolidateCheckAt,
      lastWeeklyConsolidateTriggeredAt: this.lastWeeklyConsolidateTriggeredAt,
      lastWeeklyConsolidateSkippedReason: this.lastWeeklyConsolidateSkippedReason,
      lastDailyReportCheckAt: this.lastDailyReportCheckAt,
      lastDailyReportTriggeredAt: this.lastDailyReportTriggeredAt,
      lastDailyReportSkippedReason: this.lastDailyReportSkippedReason,
      lastWeeklyReportCheckAt: this.lastWeeklyReportCheckAt,
      lastWeeklyReportTriggeredAt: this.lastWeeklyReportTriggeredAt,
      lastWeeklyReportSkippedReason: this.lastWeeklyReportSkippedReason,
      lastDailyPlanCheckAt: this.lastDailyPlanCheckAt,
      lastDailyPlanTriggeredAt: this.lastDailyPlanTriggeredAt,
      lastDailyPlanSkippedReason: this.lastDailyPlanSkippedReason,
    };
  }

  async tick(nowMs = Date.now()): Promise<void> {
    const fullConfig = this.opts.getConfig();
    const sched = resolvedScheduleConfig(fullConfig);

    // Layer 1: 0-token background sync
    if (sched.syncEnabled && !this.opts.isSyncing()) {
      const localDue =
        this.lastLocalSyncAt === null || nowMs - this.lastLocalSyncAt >= sched.localSyncMinutes * 60_000;
      const hasRemote = fullConfig.hosts?.some((h) => h.ssh !== null) ?? false;
      const remoteDue =
        hasRemote &&
        (this.lastRemoteSyncAt === null || nowMs - this.lastRemoteSyncAt >= sched.remoteSyncMinutes * 60_000);

      if (localDue || remoteDue) {
        const scope = localDue && remoteDue ? 'all' : remoteDue ? 'remote' : 'local';
        try {
          await this.opts.runSync(scope);
          this.noteSyncCompleted(scope, nowMs);
        } catch (err) {
          this.lastSyncError = (err as Error).message;
        }
      }
    }

    // Layer 2: Scheduled auto-classify (strict dirty-check gate before spending any quota)
    const classifyBusy =
      typeof this.opts.jobs.hasConflict === 'function'
        ? this.opts.jobs.hasConflict('auto-classify')
        : Boolean(this.opts.jobs.runningJob());
    if (
      sched.autoClassify !== 'off' &&
      !classifyBusy &&
      isAutoScheduleDue(sched.autoClassify, nowMs, this.lastAutoCheckAt, this.opts.timezone)
    ) {
      if (!this.opts.isSyncing()) {
        try {
          await this.opts.runSync('all');
          this.noteSyncCompleted('all', nowMs);
        } catch (err) {
          this.lastSyncError = (err as Error).message;
        }
      }
      if (!this.runAutoClassifyPass(nowMs, fullConfig)) return;
    }

    // Layer 3: Optional weekly topic tree consolidation (strict 0-token dirty gate)
    const consolidateBusy =
      typeof this.opts.jobs.hasConflict === 'function'
        ? this.opts.jobs.hasConflict('topic-consolidate')
        : Boolean(this.opts.jobs.runningJob());
    if (
      Boolean(sched.weeklyConsolidate) &&
      !consolidateBusy &&
      isWeeklyConsolidateDue(true, nowMs, this.lastWeeklyConsolidateCheckAt, this.opts.timezone)
    ) {
      this.runWeeklyConsolidatePass(nowMs, fullConfig);
    }

    // Layer 4: Optional auto daily/weekly reports (strict 0-token dirty gate)
    if (
      Boolean(sched.autoDailyReport) &&
      !this.isReportBusy() &&
      isDailyReportDue(true, nowMs, this.lastDailyReportCheckAt, this.opts.timezone)
    ) {
      this.runReportPass('daily', nowMs, fullConfig);
    }
    if (
      Boolean(sched.autoWeeklyReport) &&
      !this.isReportBusy() &&
      isWeeklyReportDue(true, nowMs, this.lastWeeklyReportCheckAt, this.opts.timezone)
    ) {
      this.runReportPass('weekly', nowMs, fullConfig);
    }

    // Layer 5: Optional morning daily plan (strict 0-token dirty gate)
    if (
      Boolean(sched.autoDailyPlan) &&
      !this.isDailyPlanBusy() &&
      isDailyPlanDue(true, nowMs, this.lastDailyPlanCheckAt, this.opts.timezone)
    ) {
      this.runDailyPlanPass(nowMs, fullConfig);
    }
  }
}
