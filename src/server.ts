import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openBrowserUrl } from './browser.ts';
import {
  AGENTS,
  CLI_RUNNERS,
  defaultConfigPath,
  hostsToSync,
  ididHome,
  loadConfig,
  normalizePrivacyCwd,
  resolvedRunnerConfig,
  resolvedScheduleConfig,
  resolvedScopeConfig,
  resolvedUpdateCheck,
  saveConfig,
} from './config.ts';
import type {
  CliRunnerId,
  CliRunnerKind,
  Config,
  Host,
  PrivacyRule,
  RunnerConfig,
  ScheduleConfig,
  ScopeConfig,
  ScopeRule,
} from './config.ts';
import { installSkills, listPlugins, preparePluginRun } from './core/plugins.ts';
import { overview, readSession } from './core/read.ts';
import { JobManager } from './core/runner.ts';
import type { DetectedRunner, JobManagerOptions } from './core/runner.ts';
import { ServerScheduler } from './core/scheduler.ts';
import { UpdateManager, readPackageVersion } from './core/updater.ts';
import type { UpdateManagerOptions } from './core/updater.ts';
import {
  annualHighlights,
  calendarView,
  dashboardOverview,
  getInsightById,
  heatmapStats,
  recentRuns,
  searchMemory,
  sourcesStatus,
  todayPulse,
  topicDetail,
  topicTree,
  unclassifiedSessions,
} from './core/web.ts';
import {
  clearHostAgent,
  deleteTopic,
  dismissStalledTopic,
  listInsights,
  mergeTopics,
  setSessionIgnored,
  setSessionManualScope,
  setTopicLinks,
  undoRun,
  unlockSessionTopicLinks,
  unlockTopic,
  unlockTopicProgress,
  upsertTopic,
  writeInsight,
  writeTopicProgress,
} from './core/write.ts';
import { InputError } from './errors.ts';
import { enforcePrivacy } from './privacy.ts';
import { redact } from './redact.ts';
import { all } from './schema.ts';
import { createScopeResolver, hasScopeConfigConfigured, parseScopeFilter, parseWorkScope } from './scope.ts';
import { syncHosts } from './sync/run.ts';
import { parseTime } from './time.ts';
import type { Agent, Insight, InsightBasis, Ms, TopicStatus } from './types.ts';
import { ALL_INSIGHT_KINDS, WRITABLE_INSIGHT_KINDS } from './types.ts';

const SSH_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9@._-]*$/;
const HOST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface SyncProgressState {
  running: boolean;
  initial: boolean;
  currentHost: string | null;
  currentAgent: Agent | null;
  scannedSessions: number;
  agentsDone: { agent: Agent; sessions: number }[];
  logs: string[];
  startedAt: number | null;
  finishedAt: number | null;
}

export interface InitialSyncCallbacks {
  onAgentDone?: (info: { agent: Agent; sessions: number; elapsedMs?: number }) => void;
  onComplete?: (totalSessions: number, elapsedMs: number) => void;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DAY_MS = 86_400_000;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

export interface HttpServerOptions {
  db: DatabaseSync;
  dbPath: string;
  configPath?: string;
  mirrorsDir?: string;
  skillsDir?: string;
  userPluginsDir?: string;
  staticDir?: string;
  sshConfigPath?: string;
  repoDir?: string;
  timezone?: string;
  enableScheduler?: boolean;
  demoMode?: boolean;
  desktop?: boolean;
  openUrlFn?: (url: string) => void;
  demoDbs?: { en: DatabaseSync; zh: DatabaseSync };
  runnerOptions?: Pick<JobManagerOptions, 'spawnFn' | 'detectFn' | 'home'>;
  onExitForUpdate?: () => void;
  updaterOptions?: Partial<UpdateManagerOptions>;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isLocalOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buf);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new InputError('invalid JSON body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InputError('request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function parseInstant(raw: string | null, timezone: string): Ms | undefined {
  if (raw === null || raw === '') return undefined;
  if (/^\d{10,15}$/.test(raw)) return Number(raw);
  return parseTime(raw, timezone);
}

function parsePositiveInt(raw: string | null, fallback: number, max = 1000): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new InputError(`expected a positive number, got "${raw}"`);
  return Math.min(Math.floor(n), max);
}

function nonEmpty(value: string | null): string | undefined {
  return value === null || value === '' ? undefined : value;
}

function decodeParam(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new InputError(`malformed path segment: ${segment}`);
  }
}

const STATIC_ASSET_EXT = /\.(?:js|mjs|css|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|json|txt|xml)$/i;

function serveStaticFile(staticDir: string, pathname: string, res: ServerResponse): boolean {
  if (!existsSync(staticDir)) return false;
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const root = resolve(staticDir);
  let target = resolve(root, `.${cleanPath}`);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!target.startsWith(rootPrefix) && target !== root) return false;
  if (!existsSync(target) || statSync(target).isDirectory()) {
    // SPA fallback for client routes (only 404 genuine missing static asset files)
    if (cleanPath.startsWith('/assets/') || STATIC_ASSET_EXT.test(cleanPath)) return false;
    target = join(root, 'index.html');
    if (!existsSync(target)) return false;
  }
  const content = readFileSync(target);
  const mime = MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': content.length,
    'Cache-Control': target.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
  });
  res.end(content);
  return true;
}

function loadServerConfig(path: string | undefined): Config {
  if (path !== undefined && !existsSync(path)) return { hosts: null, privacy: [] };
  return loadConfig(path);
}

export function createHttpServer(opts: HttpServerOptions): {
  server: Server;
  handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  jobs: JobManager;
  scheduler: ServerScheduler;
  startInitialLocalSync: (callbacks?: InitialSyncCallbacks) => Promise<void>;
} {
  const defaultTz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isDesktop = opts.desktop ?? process.env.IDID_DESKTOP === '1';
  const openExternalUrl = opts.openUrlFn ?? openBrowserUrl;
  const repoDir = opts.repoDir ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const skillsDir = opts.skillsDir ?? join(repoDir, 'skills');
  const staticDir = opts.staticDir ?? join(repoDir, 'web', 'dist');
  const mirrorsDir = opts.mirrorsDir ?? join(dirname(opts.dbPath), 'mirrors');
  let syncing = false;
  let syncState: SyncProgressState = {
    running: false,
    initial: false,
    currentHost: null,
    currentAgent: null,
    scannedSessions: 0,
    agentsDone: [],
    logs: [],
    startedAt: null,
    finishedAt: null,
  };
  let readCacheVersion = 0;
  const readCache = new Map<string, string>();
  const MAX_READ_CACHE = 64;

  const bumpReadCache = () => {
    readCacheVersion += 1;
    readCache.clear();
  };

  const fileStamp = (filePath: string): string => {
    try {
      const st = statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '0:0';
    }
  };

  const dbStamp = (): string => `${readCacheVersion}|${fileStamp(opts.dbPath)}|${fileStamp(`${opts.dbPath}-wal`)}`;

  const getCachedJson = (key: string, compute: () => unknown): string => {
    const fullKey = `${dbStamp()}|${key}`;
    const hit = readCache.get(fullKey);
    if (hit !== undefined) {
      readCache.delete(fullKey);
      readCache.set(fullKey, hit);
      return hit;
    }
    const serialized = JSON.stringify(compute());
    readCache.set(fullKey, serialized);
    if (readCache.size > MAX_READ_CACHE) {
      const oldest = readCache.keys().next().value;
      if (oldest !== undefined) readCache.delete(oldest);
    }
    return serialized;
  };

  const sendRawJson = (res: ServerResponse, status: number, body: string): void => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  };

  const demoDetectFn = (): DetectedRunner[] => [
    {
      id: 'claude',
      name: 'Claude Code CLI',
      installed: true,
      path: '/usr/local/bin/claude',
      status: 'installed',
      statusNote: '已安装',
      loginCommand: 'claude login',
      defaultModel: 'claude-sonnet-4-6',
      defaultModelLabel: 'claude-sonnet-4-6',
      defaultEffort: 'medium',
      effortSupported: true,
      allowCustomModel: true,
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      installed: true,
      path: '/usr/local/bin/codex',
      status: 'installed',
      statusNote: '已安装',
      loginCommand: 'codex login',
      defaultModel: 'gpt-5.3-codex',
      defaultModelLabel: 'gpt-5.3-codex',
      defaultEffort: 'medium',
      effortSupported: true,
      allowCustomModel: true,
    },
  ];

  const jobs = new JobManager({
    db: opts.db,
    dbPath: opts.dbPath,
    repoDir,
    timezone: defaultTz,
    ...(opts.demoMode && !opts.runnerOptions?.detectFn ? { detectFn: demoDetectFn } : {}),
    ...opts.runnerOptions,
  });

  const performSync = async (
    scope: 'all' | 'local' | 'remote',
    hostFilter?: string,
    logFn?: (line: string) => void,
    syncOpts?: { initial?: boolean; onAgentDone?: InitialSyncCallbacks['onAgentDone'] },
  ): Promise<boolean> => {
    const config = loadServerConfig(opts.configPath);
    let hosts = hostsToSync(config, { host: hostFilter, roots: {} });
    if (!hostFilter && scope === 'local') hosts = hosts.filter((h) => h.ssh === null);
    if (!hostFilter && scope === 'remote') hosts = hosts.filter((h) => h.ssh !== null);
    if (hosts.length === 0) return true;
    syncing = true;
    const appendSyncLog = (line: string) => {
      if (!line) return;
      const next = [...syncState.logs, line];
      syncState = { ...syncState, logs: next.length > 80 ? next.slice(-80) : next };
    };
    syncState = {
      running: true,
      initial: Boolean(syncOpts?.initial),
      currentHost: null,
      currentAgent: null,
      scannedSessions: 0,
      agentsDone: [],
      logs: [`开始同步 ${hosts.map((h) => h.name).join('、')}…`],
      startedAt: Date.now(),
      finishedAt: null,
    };
    const doneMap = new Map<Agent, number>();
    try {
      const ok = await syncHosts(opts.db, {
        hosts,
        privacy: config.privacy,
        mirrors: mirrorsDir,
        log: (line) => {
          appendSyncLog(line);
          logFn?.(line);
        },
        onProgress: (ev) => {
          if (ev.phase === 'start') {
            syncState = { ...syncState, currentHost: ev.host, currentAgent: ev.agent };
            appendSyncLog(`正在读取 ${ev.host} · ${ev.agent}…`);
          } else if (ev.phase === 'skip') {
            if (syncState.currentHost === ev.host && syncState.currentAgent === ev.agent) {
              syncState = { ...syncState, currentHost: null, currentAgent: null };
            }
          } else if (ev.phase === 'done') {
            const count = ev.sessions ?? 0;
            doneMap.set(ev.agent, (doneMap.get(ev.agent) ?? 0) + count);
            const agentsDone = [...doneMap.entries()].map(([agent, sessions]) => ({ agent, sessions }));
            const scannedSessions = Number(
              (
                opts.db
                  .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main' AND ignored = 0`)
                  .get() as { n: number } | undefined
              )?.n ?? 0,
            );
            syncState = { ...syncState, currentHost: null, currentAgent: null, scannedSessions, agentsDone };
            bumpReadCache();
            syncOpts?.onAgentDone?.({ agent: ev.agent, sessions: count, elapsedMs: ev.elapsedMs });
          }
        },
      });
      scheduler.noteSyncCompleted(hostFilter ? 'all' : scope);
      bumpReadCache();
      return ok;
    } finally {
      syncing = false;
      const finalCount = Number(
        (
          opts.db
            .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main' AND ignored = 0`)
            .get() as { n: number } | undefined
        )?.n ?? syncState.scannedSessions,
      );
      syncState = {
        ...syncState,
        running: false,
        currentHost: null,
        currentAgent: null,
        scannedSessions: finalCount,
        finishedAt: Date.now(),
      };
    }
  };

  const startInitialLocalSync = async (callbacks?: InitialSyncCallbacks): Promise<void> => {
    const started = Date.now();
    try {
      await performSync('local', undefined, undefined, {
        initial: true,
        onAgentDone: callbacks?.onAgentDone,
      });
    } catch {
      // keep server alive even if a local source fails
    }
    const totalSessions = Number(
      (
        opts.db
          .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main' AND ignored = 0`)
          .get() as { n: number } | undefined
      )?.n ?? 0,
    );
    callbacks?.onComplete?.(totalSessions, Date.now() - started);
  };

  const scheduler = new ServerScheduler({
    db: opts.db,
    timezone: defaultTz,
    getConfig: () => loadServerConfig(opts.configPath),
    listPlugins: () => listPlugins({ skillsDir, userPluginsDir: opts.userPluginsDir }),
    runSync: async (scope) => {
      await performSync(scope);
    },
    isSyncing: () => syncing,
    jobs,
    statePath: opts.dbPath !== ':memory:' ? join(dirname(opts.dbPath), 'scheduler-state.json') : undefined,
  });

  const packageVersion = readPackageVersion(repoDir);
  const updateHomeDir = opts.dbPath !== ':memory:' ? dirname(opts.dbPath) : ididHome();
  const updater = new UpdateManager({
    currentVersion: packageVersion,
    homeDir: updateHomeDir,
    getUpdateCheckEnabled: () => resolvedUpdateCheck(loadServerConfig(opts.configPath)),
    demoMode: opts.demoMode,
    onExitForUpdate: opts.onExitForUpdate,
    ...opts.updaterOptions,
  });

  const applyHostAgentToggle = (
    currentHosts: Host[] | null,
    hostName: string,
    agent: Agent,
    enabled: boolean,
  ): Host[] => {
    if (!hostName || !HOST_NAME_RE.test(hostName)) {
      throw new InputError('host must be a valid host name');
    }
    if (!AGENTS.includes(agent)) {
      throw new InputError(`unknown agent: ${String(agent)}`);
    }
    const defaultAgents = enabled ? [...AGENTS] : AGENTS.filter((a) => a !== agent);
    if (currentHosts === null) {
      return [{ name: hostName, ssh: null, agents: defaultAgents, roots: {} }];
    }
    const existing = currentHosts.find((h) => h.name === hostName);
    if (existing) {
      const nextSet = new Set<Agent>(existing.agents);
      if (enabled) nextSet.add(agent);
      else nextSet.delete(agent);
      const ordered = AGENTS.filter((a) => nextSet.has(a));
      return currentHosts.map((h) => (h.name === hostName ? { ...h, agents: ordered } : h));
    }
    if (!currentHosts.some((h) => h.ssh === null)) {
      return [{ name: hostName, ssh: null, agents: defaultAgents, roots: {} }, ...currentHosts];
    }
    throw new InputError(`host not found: ${hostName}`);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = req.headers.origin;
    if (isLocalOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin!);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Idid-Lang');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const pathname = url.pathname;
    const qs = url.searchParams;
    const tz = nonEmpty(qs.get('tz')) ?? defaultTz;
    const rawLangHeader = typeof req.headers['x-idid-lang'] === 'string' ? req.headers['x-idid-lang'].toLowerCase() : '';
    const rawLangQs = (qs.get('lang') ?? '').toLowerCase();
    const demoLang: 'en' | 'zh' | null = opts.demoDbs
      ? rawLangQs === 'zh' || rawLangHeader === 'zh'
        ? 'zh'
        : rawLangQs === 'en' || rawLangHeader === 'en'
          ? 'en'
          : null
      : null;
    const reqDb = demoLang && opts.demoDbs ? opts.demoDbs[demoLang] : opts.db;
    const getCachedForReq = (key: string, compute: () => unknown): string =>
      getCachedJson(demoLang ? `demo:${demoLang}|${key}` : key, compute);

    try {
      if (method !== 'GET' && method !== 'HEAD') {
        // Hard read-only barrier in Demo mode: never mutate demo DB/config or spawn real CLIs/SSH.
        const allowedInDemo =
          pathname === '/api/sync' ||
          pathname === '/api/redact/preview' ||
          /^\/api\/plugins\/[^/]+\/run$/.test(pathname);
        if (opts.demoMode && !allowedInDemo) {
          const isEn = rawLangQs === 'en' || rawLangHeader === 'en';
          sendJson(res, 403, {
            demoReadOnly: true,
            error: isEn
              ? 'Demo mode is read-only. Run "npx useidid" (or "idid") to use this on your own sessions.'
              : 'Demo 演示模式仅用于预览，运行 npx useidid（或 idid）即可在真实数据上使用',
          });
          return;
        }
        res.once('finish', () => {
          if (res.statusCode >= 200 && res.statusCode < 400) bumpReadCache();
        });
      }

      const liveScopeConfig = (): ScopeConfig =>
        opts.demoMode ? { defaultScope: 'none', rules: [] } : resolvedScopeConfig(loadServerConfig(opts.configPath));

      // 0. GET /api/health
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, desktop: isDesktop });
        return;
      }

      if (method === 'POST' && pathname === '/api/open-url') {
        if (origin && !isLocalOrigin(origin)) {
          throw new HttpError(403, 'forbidden origin');
        }
        if (opts.demoMode || !isDesktop) {
          throw new HttpError(403, 'open-url is only available in desktop mode');
        }
        const body = await readJsonBody(req);
        const rawUrl = body.url;
        if (
          typeof rawUrl !== 'string' ||
          rawUrl.length === 0 ||
          rawUrl.length > 2048 ||
          /[\x00-\x1f\x7f<>"{}|\\^`;]/.test(rawUrl)
        ) {
          throw new InputError('url must be a valid http(s) URL without control or shell characters');
        }
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          throw new InputError('url must be a valid http(s) URL');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new InputError('url protocol must be http or https');
        }
        openExternalUrl(parsed.toString());
        sendJson(res, 200, { ok: true });
        return;
      }

      // 0b. Desktop / CLI update check, apply, and cancel
      if (method === 'GET' && pathname === '/api/update/status') {
        const force = qs.get('force') === '1' || qs.get('force') === 'true';
        const status = await updater.check(force);
        sendJson(res, 200, status);
        return;
      }

      if (method === 'POST' && pathname === '/api/update/apply') {
        try {
          const status = await updater.startApply();
          sendJson(res, 202, status);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/update/cancel') {
        const status = updater.cancelApply();
        sendJson(res, 200, status);
        return;
      }

      // 1. GET /api/overview
      if (method === 'GET' && pathname === '/api/overview') {
        const now = Date.now();
        const to = parseInstant(qs.get('to'), tz) ?? now;
        const rawFrom = nonEmpty(qs.get('from'));
        let from: Ms;
        if (rawFrom === 'all' || rawFrom === '0') {
          const earliestRow = reqDb
            .prepare(`SELECT MIN(started_at) AS earliest FROM turns`)
            .get() as { earliest: number | null } | undefined;
          from = earliestRow?.earliest ?? to - 30 * DAY_MS;
        } else {
          from = parseInstant(rawFrom ?? null, tz) ?? to - 30 * DAY_MS;
        }
        const gap = parsePositiveInt(qs.get('gap'), 10, 120);
        const staleDays = parsePositiveInt(qs.get('staleDays'), 7, 365);
        const compact = qs.get('compact') === '1' || qs.get('compact') === 'true';
        const rawGroupBy = nonEmpty(qs.get('groupBy')) ?? 'topic';
        if (rawGroupBy !== 'topic' && rawGroupBy !== 'repo') {
          throw new InputError(`groupBy must be topic or repo, got "${rawGroupBy}"`);
        }
        const agent = nonEmpty(qs.get('agent'));
        const host = nonEmpty(qs.get('host'));
        const scope = parseScopeFilter(qs.get('scope'));
        const scopeConfig = liveScopeConfig();
        const cacheKey = `overview|${from}|${to}|${tz}|${gap}|${staleDays}|${compact ? 1 : 0}|${rawGroupBy}|${agent ?? ''}|${host ?? ''}|${scope}`;
        const raw = getCachedForReq(cacheKey, () =>
          dashboardOverview(reqDb, {
            from,
            to,
            timezone: tz,
            presenceGapMinutes: gap,
            groupBy: rawGroupBy,
            agent,
            host,
            scope,
            scopeConfig,
            staleDays,
            compact,
          }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      // 1b. GET /api/annual-summary
      if (method === 'GET' && pathname === '/api/annual-summary') {
        const rawYear = nonEmpty(qs.get('year'));
        const year = rawYear !== undefined ? Number(rawYear) : undefined;
        if (year !== undefined && (!Number.isInteger(year) || year < 2000 || year > 2100)) {
          throw new InputError(`year must be an integer between 2000 and 2100, got "${rawYear}"`);
        }
        const gap = parsePositiveInt(qs.get('gap'), 10, 120);
        const rawGroupBy = nonEmpty(qs.get('groupBy')) ?? 'topic';
        if (rawGroupBy !== 'topic' && rawGroupBy !== 'repo') {
          throw new InputError(`groupBy must be topic or repo, got "${rawGroupBy}"`);
        }
        const scope = parseScopeFilter(qs.get('scope'));
        const includeOverview = qs.get('includeOverview') === '1' || qs.get('includeOverview') === 'true';
        const scopeConfig = liveScopeConfig();
        const cacheKey = `annual|${year ?? 'cur'}|${tz}|${gap}|${rawGroupBy}|${scope}|${includeOverview ? 1 : 0}`;
        const raw = getCachedForReq(cacheKey, () =>
          annualHighlights(reqDb, {
            year,
            timezone: tz,
            presenceGapMinutes: gap,
            groupBy: rawGroupBy,
            scope,
            scopeConfig,
            includeOverview,
          }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      // 1b. GET /api/stats/heatmap
      if (method === 'GET' && pathname === '/api/stats/heatmap') {
        const weeks = parsePositiveInt(qs.get('weeks'), 12, 52);
        const gap = parsePositiveInt(qs.get('gap'), 10, 120);
        const agent = nonEmpty(qs.get('agent'));
        const host = nonEmpty(qs.get('host'));
        const scope = parseScopeFilter(qs.get('scope'));
        const scopeConfig = liveScopeConfig();
        const todayKey = new Date().toISOString().slice(0, 13);
        const cacheKey = `heatmap|${todayKey}|${weeks}|${tz}|${gap}|${agent ?? ''}|${host ?? ''}|${scope}`;
        const raw = getCachedForReq(cacheKey, () =>
          heatmapStats(reqDb, {
            weeks,
            timezone: tz,
            presenceGapMinutes: gap,
            agent,
            host,
            scope,
            scopeConfig,
          }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      // 1b. GET /api/today-pulse
      if (method === 'GET' && pathname === '/api/today-pulse') {
        const gap = parsePositiveInt(qs.get('gap'), 10, 120);
        const scope = parseScopeFilter(qs.get('scope'));
        const scopeConfig = liveScopeConfig();
        const now = Date.now();
        // Bucket cache key by minute so live ticks refresh smoothly without thrashing DB
        const minuteBucket = Math.floor(now / 60_000);
        const cacheKey = `today-pulse|${tz}|${gap}|${minuteBucket}|${scope}`;
        const raw = getCachedForReq(cacheKey, () =>
          todayPulse(reqDb, { now, timezone: tz, presenceGapMinutes: gap, scope, scopeConfig }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      // 2. GET /api/calendar
      if (method === 'GET' && pathname === '/api/calendar') {
        const rawView = nonEmpty(qs.get('view')) ?? 'week';
        if (rawView !== 'day' && rawView !== 'week' && rawView !== 'month') {
          throw new InputError(`view must be day, week, or month, got "${rawView}"`);
        }
        const rawGroupBy = nonEmpty(qs.get('groupBy')) ?? 'topic';
        if (rawGroupBy !== 'topic' && rawGroupBy !== 'repo') {
          throw new InputError(`groupBy must be topic or repo, got "${rawGroupBy}"`);
        }
        const now = Date.now();
        const defaultSpanDays = rawView === 'day' ? 1 : rawView === 'month' ? 31 : 7;
        const to = parseInstant(qs.get('to'), tz) ?? now;
        const from = parseInstant(qs.get('from'), tz) ?? to - defaultSpanDays * DAY_MS;
        const gap = parsePositiveInt(qs.get('gap'), 10, 120);
        const agent = nonEmpty(qs.get('agent'));
        const host = nonEmpty(qs.get('host'));
        const scope = parseScopeFilter(qs.get('scope'));
        const scopeConfig = liveScopeConfig();
        const cacheKey = `calendar|${rawView}|${from}|${to}|${tz}|${gap}|${rawGroupBy}|${agent ?? ''}|${host ?? ''}|${scope}`;
        const raw = getCachedForReq(cacheKey, () =>
          calendarView(reqDb, {
            view: rawView,
            from,
            to,
            timezone: tz,
            groupBy: rawGroupBy,
            agent,
            host,
            scope,
            scopeConfig,
            presenceGapMinutes: gap,
          }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      // 2b. GET /api/unclassified
      if (method === 'GET' && pathname === '/api/unclassified') {
        const now = Date.now();
        const isAll = qs.get('all') === '1' || qs.get('all') === 'true';
        const staleOnly = qs.get('staleOnly') !== '0' && qs.get('staleOnly') !== 'false';
        const rawTo = parseInstant(qs.get('to'), tz);
        const rawFrom = parseInstant(qs.get('from'), tz);
        const to = rawTo ?? now;
        const from = isAll ? undefined : (rawFrom ?? to - 7 * DAY_MS);
        const limit = parsePositiveInt(qs.get('limit'), 80, 300);
        const agent = nonEmpty(qs.get('agent'));
        const host = nonEmpty(qs.get('host'));
        const toKey = rawTo ?? Math.floor(now / 15_000);
        const fromKey = isAll ? 'all' : (rawFrom ?? `rel:${toKey}`);
        const cacheKey = `unclassified|${fromKey}|${toKey}|${staleOnly ? 1 : 0}|${limit}|${agent ?? ''}|${host ?? ''}`;
        const raw = getCachedForReq(cacheKey, () =>
          unclassifiedSessions(reqDb, {
            from,
            to,
            agent,
            host,
            limit,
            staleOnly,
          }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      // 3. Topics: GET/POST /api/topics, GET/PATCH/DELETE /api/topics/:id, POST /api/topics/:id/merge, PUT /api/topics/:id/progress
      const validTopicStatus = (s: unknown): s is TopicStatus =>
        s === 'planned' || s === 'active' || s === 'done' || s === 'stalled' || s === 'archived';

      if (method === 'GET' && pathname === '/api/topics') {
        const rawStatus = nonEmpty(qs.get('status'));
        if (rawStatus !== undefined && !validTopicStatus(rawStatus)) {
          throw new InputError(`status must be planned, active, done, stalled, or archived`);
        }
        const from = parseInstant(qs.get('from'), tz);
        const to = parseInstant(qs.get('to'), tz);
        const scope = parseScopeFilter(qs.get('scope'));
        const scopeConfig = liveScopeConfig();
        const lite = qs.get('lite') === '1' || qs.get('lite') === 'true';
        const cacheKey = `topics|${rawStatus ?? ''}|${from ?? ''}|${to ?? ''}|${scope}|${lite ? 1 : 0}|${JSON.stringify(scopeConfig)}`;
        const raw = getCachedForReq(cacheKey, () =>
          topicTree(reqDb, {
            status: rawStatus as TopicStatus | undefined,
            from,
            to,
            scope,
            scopeConfig,
            includeAgentTime: !lite,
          }),
        );
        sendRawJson(res, 200, raw);
        return;
      }

      if (method === 'POST' && pathname === '/api/topics') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw new InputError('topic name is required');
        const parentId =
          body.parentId === undefined || body.parentId === null || body.parentId === ''
            ? null
            : String(body.parentId);
        const status = body.status as TopicStatus | undefined;
        if (status !== undefined && !validTopicStatus(status)) {
          throw new InputError(`invalid status: ${String(status)}`);
        }
        const scope = body.scope === undefined ? undefined : parseWorkScope(body.scope);
        const created = upsertTopic(reqDb, { name, parentId, status, ...(scope !== undefined ? { scope } : {}), source: 'user' });
        sendJson(res, 201, { topic: created });
        return;
      }

      const topicMergeMatch = /^\/api\/topics\/([^/]+)\/merge$/.exec(pathname);
      if (topicMergeMatch && method === 'POST') {
        const sourceTopicId = decodeParam(topicMergeMatch[1]!);
        const body = await readJsonBody(req);
        const targetTopicId = typeof body.targetTopicId === 'string' ? body.targetTopicId.trim() : '';
        if (!targetTopicId) throw new InputError('targetTopicId is required');
        const result = mergeTopics(reqDb, {
          sourceTopicId,
          targetTopicId,
          source: 'user',
          engine: 'web',
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/sources/clear-agent') {
        if (opts.demoMode) {
          throw new InputError('Demo 模式使用内置演示数据，不支持永久清除真实索引');
        }
        if (syncing) {
          throw new HttpError(409, '正在同步中，请稍后再清除');
        }
        const body = await readJsonBody(req);
        const targetHost = typeof body.host === 'string' ? body.host.trim() : '';
        const targetAgent = typeof body.agent === 'string' ? (body.agent.trim() as Agent) : ('' as Agent);
        if (!targetHost) throw new InputError('host is required');
        if (!AGENTS.includes(targetAgent)) {
          throw new InputError(`agent must be one of ${AGENTS.join(', ')}`);
        }
        const disableSync = body.disableSync === true;
        const cleared = clearHostAgent(reqDb, {
          host: targetHost,
          agent: targetAgent,
          mirrorsDir,
        });
        let disabledSync = false;
        if (disableSync && HOST_NAME_RE.test(targetHost)) {
          const current = loadServerConfig(opts.configPath);
          try {
            const nextHosts = applyHostAgentToggle(current.hosts, targetHost, targetAgent, false);
            saveConfig(opts.configPath, { ...current, hosts: nextHosts });
            disabledSync = true;
          } catch {
            // Host may exist only in historical DB rows and not in config.hosts
          }
        }
        bumpReadCache();
        sendJson(res, 200, {
          ok: true,
          host: targetHost,
          agent: targetAgent,
          ...cleared,
          disabledSync,
        });
        return;
      }

      const topicDismissMatch = /^\/api\/topics\/([^/]+)\/dismiss-stalled$/.exec(pathname);
      if (topicDismissMatch && method === 'POST') {
        const topicId = decodeParam(topicDismissMatch[1]!);
        const result = dismissStalledTopic(reqDb, topicId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const topicProgressMatch = /^\/api\/topics\/([^/]+)\/progress$/.exec(pathname);
      if (topicProgressMatch && method === 'PUT') {
        const topicId = decodeParam(topicProgressMatch[1]!);
        const body = await readJsonBody(req);
        const summary = typeof body.summary === 'string' ? body.summary : '';
        const nextStep = typeof body.nextStep === 'string' ? body.nextStep : null;
        const milestones = Array.isArray(body.milestones) ? body.milestones : [];
        const written = writeTopicProgress(reqDb, {
          topicId,
          summary,
          nextStep,
          milestones,
          source: 'user',
          engine: 'web',
          timezone: tz,
        });
        sendJson(res, 200, { ...written, progress: topicDetail(reqDb, topicId).progress });
        return;
      }
      if (topicProgressMatch && method === 'PATCH') {
        const topicId = decodeParam(topicProgressMatch[1]!);
        const body = await readJsonBody(req);
        if (body.unlock === true || body.source === 'model') {
          const result = unlockTopicProgress(reqDb, topicId);
          sendJson(res, 200, result);
          return;
        }
        throw new InputError('provide unlock: true or source: "model"');
      }

      const topicMatch = /^\/api\/topics\/([^/]+)$/.exec(pathname);
      if (topicMatch) {
        const id = decodeParam(topicMatch[1]!);
        if (method === 'GET') {
          const scope = parseScopeFilter(qs.get('scope'));
          const scopeConfig = liveScopeConfig();
          const cacheKey = `topic|${id}|${scope}|${JSON.stringify(scopeConfig)}`;
          const raw = getCachedForReq(cacheKey, () => topicDetail(reqDb, id, { scope, scopeConfig }));
          sendRawJson(res, 200, raw);
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const name = body.name === undefined ? undefined : String(body.name).trim();
          if (name === '') throw new InputError('topic name cannot be empty');
          const parentId =
            body.parentId === undefined
              ? undefined
              : body.parentId === null || body.parentId === ''
                ? null
                : String(body.parentId);
          const status = body.status as TopicStatus | undefined;
          if (status !== undefined && !validTopicStatus(status)) {
            throw new InputError(`invalid status: ${String(status)}`);
          }
          const scope = body.scope === undefined ? undefined : parseWorkScope(body.scope);
          const wantsUnlock = body.unlock === true || body.source === 'model';
          if (wantsUnlock && name === undefined && parentId === undefined && status === undefined && scope === undefined) {
            const updated = unlockTopic(reqDb, id);
            sendJson(res, 200, { topic: updated });
            return;
          }
          const updated = upsertTopic(reqDb, {
            id,
            name,
            parentId,
            status,
            ...(scope !== undefined ? { scope } : {}),
            source: 'user',
          });
          const finalTopic = wantsUnlock ? unlockTopic(reqDb, id) : updated;
          sendJson(res, 200, { topic: finalTopic });
          return;
        }
        if (method === 'DELETE') {
          const body = await readJsonBody(req);
          const forceUnlink =
            qs.get('force') === '1' ||
            qs.get('force') === 'true' ||
            body.force === true ||
            body.forceUnlink === true;
          const deleted = deleteTopic(reqDb, { id, forceUnlink, source: 'user' });
          sendJson(res, 200, deleted);
          return;
        }
      }

      // 4. Sessions: GET /api/sessions/:id & PUT/PATCH /api/sessions/:id/topic
      const sessionTopicMatch = /^\/api\/sessions\/([^/]+)\/topic$/.exec(pathname);
      if (sessionTopicMatch && method === 'PATCH') {
        const sessionId = decodeParam(sessionTopicMatch[1]!);
        const body = await readJsonBody(req);
        if (body.unlock === true || body.source === 'model') {
          const result = unlockSessionTopicLinks(reqDb, sessionId);
          sendJson(res, 200, result);
          return;
        }
        throw new InputError('provide unlock: true or source: "model"');
      }
      if (sessionTopicMatch && method === 'PUT') {
        const sessionId = decodeParam(sessionTopicMatch[1]!);
        const body = await readJsonBody(req);
        let links: { topicId: string; startTurnId?: string | null; endTurnId?: string | null; reason?: string }[];
        if (Array.isArray(body.links)) {
          links = body.links.map((item) => {
            if (typeof item !== 'object' || item === null) throw new InputError('each link must be an object');
            const rec = item as Record<string, unknown>;
            if (typeof rec.topicId !== 'string' || !rec.topicId) throw new InputError('link.topicId is required');
            return {
              topicId: rec.topicId,
              startTurnId: typeof rec.startTurnId === 'string' ? rec.startTurnId : null,
              endTurnId: typeof rec.endTurnId === 'string' ? rec.endTurnId : null,
              reason: typeof rec.reason === 'string' ? rec.reason : undefined,
            };
          });
        } else if ('topicId' in body) {
          links =
            body.topicId === null || body.topicId === ''
              ? []
              : [
                  {
                    topicId: String(body.topicId),
                    startTurnId: typeof body.startTurnId === 'string' ? body.startTurnId : null,
                    endTurnId: typeof body.endTurnId === 'string' ? body.endTurnId : null,
                    reason: typeof body.reason === 'string' ? body.reason : undefined,
                  },
                ];
        } else {
          throw new InputError('provide topicId or links');
        }
        const [result] = setTopicLinks(reqDb, {
          sessions: [{ sessionId, links }],
          source: 'user',
          engine: 'web',
        });
        sendJson(res, 200, { result });
        return;
      }

      const sessionScopeMatch = /^\/api\/sessions\/([^/]+)\/scope$/.exec(pathname);
      if (sessionScopeMatch && method === 'PUT') {
        const sessionId = decodeParam(sessionScopeMatch[1]!);
        const body = await readJsonBody(req);
        const manualScope = parseWorkScope(body.scope);
        setSessionManualScope(reqDb, sessionId, manualScope);
        const resolver = createScopeResolver(reqDb, liveScopeConfig());
        sendJson(res, 200, {
          sessionId,
          manualScope,
          resolvedScope: resolver.resolveSession(sessionId),
          hasScopeConfig: resolver.hasScopeConfig,
        });
        return;
      }

      const sessionIgnoreMatch = /^\/api\/sessions\/([^/]+)\/ignore$/.exec(pathname);
      if (sessionIgnoreMatch && method === 'PUT') {
        const sessionId = decodeParam(sessionIgnoreMatch[1]!);
        const body = await readJsonBody(req);
        if (typeof body.ignored !== 'boolean') {
          throw new InputError('ignored must be a boolean');
        }
        const result = setSessionIgnored(reqDb, sessionId, { ignored: body.ignored, source: 'user' });
        sendJson(res, 200, result);
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch && method === 'GET') {
        const sessionId = decodeParam(sessionMatch[1]!);
        const mode = nonEmpty(qs.get('mode')) ?? 'dialogue';
        if (mode === 'overview') {
          const list = overview(reqDb, { limit: 1000 });
          const summary = list.sessions.find((s) => s.id === sessionId);
          if (!summary) throw new HttpError(404, `session not found: ${sessionId}`);
          sendJson(res, 200, { mode: 'overview', session: summary });
          return;
        }
        if (mode !== 'human_only' && mode !== 'dialogue' && mode !== 'full_progress') {
          throw new InputError(`mode must be overview, human_only, dialogue, or full_progress`);
        }
        const data = readSession(reqDb, {
          sessionId,
          mode,
          startTurnId: nonEmpty(qs.get('startTurnId')) ?? null,
          endTurnId: nonEmpty(qs.get('endTurnId')) ?? null,
          ownOnly: qs.get('ownOnly') === 'true',
          textLimit: qs.get('textLimit') ? parsePositiveInt(qs.get('textLimit'), 8000, 100_000) : undefined,
          toolLimit: qs.get('toolLimit') ? parsePositiveInt(qs.get('toolLimit'), 30, 500) : 50,
          budget: qs.get('budget') ? parsePositiveInt(qs.get('budget'), 120_000, 1_000_000) : 120_000,
        });
        const topicLinks = all<{
          id: string;
          topicId: string;
          topicName: string;
          parentId: string | null;
          startTurnId: string | null;
          endTurnId: string | null;
          source: string;
          reason: string | null;
        }>(
          reqDb,
          `SELECT l.id, l.topic_id AS topicId, t.name AS topicName, t.parent_id AS parentId,
                  l.start_turn_id AS startTurnId, l.end_turn_id AS endTurnId, l.source, l.reason
             FROM topic_links l JOIN topics t ON t.id = l.topic_id
            WHERE l.session_id = ? ORDER BY l.source = 'user' DESC, t.name`,
          sessionId,
        );
        const annotations = all<{
          id: string;
          kind: string;
          startTurnId: string | null;
          endTurnId: string | null;
          value: string;
          source: string;
          createdAt: number;
        }>(
          reqDb,
          `SELECT id, kind, start_turn_id AS startTurnId, end_turn_id AS endTurnId, value, source, created_at AS createdAt
             FROM annotations WHERE session_id = ? ORDER BY source = 'user' DESC, created_at DESC`,
          sessionId,
        ).map((row) => ({
          ...row,
          value: JSON.parse(row.value),
        }));
        const meta = reqDb
          .prepare(
            `SELECT agent, host, kind, manual_scope AS manualScope, ignored, ignored_source AS ignoredSource, ignored_at AS ignoredAt,
                    CASE WHEN EXISTS (SELECT 1 FROM runs r WHERE r.session_id = sessions.id AND r.analyzer = 'topics') THEN 1 ELSE 0 END AS topicsReviewed
               FROM sessions WHERE id = ?`,
          )
          .get(sessionId) as
          | {
              agent: string;
              host: string;
              kind: string;
              manualScope: string | null;
              ignored: number;
              ignoredSource: string | null;
              ignoredAt: number | null;
              topicsReviewed: number;
            }
          | undefined;
        const scopeResolver = createScopeResolver(reqDb, liveScopeConfig());
        const resolvedScope = scopeResolver.resolveSession(sessionId);
        const modifiedFiles = all<{ path: string; edits: number }>(
          reqDb,
          `SELECT c.target AS path, COUNT(*) AS edits
             FROM tool_calls c
             JOIN turns t ON t.id = c.turn_id
            WHERE t.session_id = ?
              AND c.category = 'file_edit'
              AND c.target IS NOT NULL AND c.target <> ''
            GROUP BY c.target
            ORDER BY edits DESC, c.target
            LIMIT 12`,
          sessionId,
        );
        const sessionWithMeta = {
          ...data.session,
          agent: meta?.agent ?? sessionId.split(':')[0] ?? 'agent',
          host: meta?.host ?? '',
          kind: meta?.kind ?? 'main',
          manualScope: meta?.manualScope === 'work' || meta?.manualScope === 'personal' ? meta.manualScope : null,
          resolvedScope,
          ignored: Boolean(meta?.ignored),
          ignoredSource: meta?.ignoredSource ?? null,
          ignoredAt: meta?.ignoredAt ?? null,
          topicsReviewed: Boolean(meta?.topicsReviewed),
        };
        sendJson(res, 200, { mode, ...data, session: sessionWithMeta, topicLinks, annotations, modifiedFiles });
        return;
      }

      // 5. GET /api/search
      if (method === 'GET' && pathname === '/api/search') {
        const q = qs.get('q') ?? '';
        const limit = parsePositiveInt(qs.get('limit'), 30, 100);
        const scope = parseScopeFilter(qs.get('scope'));
        const scopeConfig = liveScopeConfig();
        const data = searchMemory(reqDb, {
          q,
          limit,
          agent: nonEmpty(qs.get('agent')),
          host: nonEmpty(qs.get('host')),
          scope,
          scopeConfig,
        });
        sendJson(res, 200, data);
        return;
      }

      // 6. Insights: GET/POST /api/insights & PUT /api/insights/:id
      if (method === 'GET' && pathname === '/api/insights') {
        const rawKind = nonEmpty(qs.get('kind'));
        if (rawKind !== undefined && !(ALL_INSIGHT_KINDS as readonly string[]).includes(rawKind)) {
          throw new InputError(`kind must be one of ${ALL_INSIGHT_KINDS.join(', ')}`);
        }
        const scope = parseScopeFilter(qs.get('scope'));
        const from = parseInstant(qs.get('from'), tz);
        const to = parseInstant(qs.get('to'), tz);
        const limit = qs.get('limit') ? parsePositiveInt(qs.get('limit'), 50, 200) : undefined;
        const cacheKey = `insights|${rawKind ?? ''}|${scope}|${from ?? ''}|${to ?? ''}|${limit ?? ''}`;
        const raw = getCachedForReq(cacheKey, () => {
          const rawInsights = listInsights(reqDb, {
            kind: rawKind as Insight['kind'] | undefined,
            scope,
            from,
            to,
            limit,
          });
          const spanSessionIds = [
            ...new Set(rawInsights.flatMap((ins) => (ins.basis?.spans ?? []).map((sp) => sp.sessionId))),
          ];
          const titleBySession = new Map<string, string>();
          if (spanSessionIds.length > 0) {
            const rows = all<{ id: string; title: string | null; firstInput: string | null }>(
              reqDb,
              `SELECT s.id, s.title,
                      SUBSTR((SELECT input_text FROM turns WHERE session_id = s.id AND initiator = 'human' ORDER BY idx ASC LIMIT 1), 1, 90) AS firstInput
                 FROM sessions s
                WHERE s.id IN (SELECT value FROM json_each(?))`,
              JSON.stringify(spanSessionIds),
            );
            for (const r of rows) {
              const label = (r.title?.trim() || r.firstInput?.trim() || '').replace(/\s+/g, ' ');
              if (label) titleBySession.set(r.id, label);
            }
          }
          const insights = rawInsights.map((ins) => ({
            ...ins,
            basis: {
              ...ins.basis,
              spans: (ins.basis?.spans ?? []).map((sp) => ({
                ...sp,
                sessionTitle: titleBySession.get(sp.sessionId) ?? null,
              })),
            },
          }));
          return { insights };
        });
        sendRawJson(res, 200, raw);
        return;
      }

      if (method === 'POST' && pathname === '/api/insights') {
        const body = await readJsonBody(req);
        const kind = body.kind as Insight['kind'];
        if (!(WRITABLE_INSIGHT_KINDS as readonly string[]).includes(String(kind))) {
          throw new InputError(`kind must be one of ${WRITABLE_INSIGHT_KINDS.join(', ')}`);
        }
        const periodStart =
          typeof body.periodStart === 'number'
            ? body.periodStart
            : parseInstant(typeof body.periodStart === 'string' ? body.periodStart : null, tz);
        const periodEnd =
          typeof body.periodEnd === 'number'
            ? body.periodEnd
            : parseInstant(typeof body.periodEnd === 'string' ? body.periodEnd : null, tz);
        if (periodStart === undefined || periodEnd === undefined || periodEnd <= periodStart) {
          throw new InputError('valid periodStart and periodEnd are required');
        }
        const text = typeof body.body === 'string' ? body.body : '';
        if (!text.trim()) throw new InputError('body is required');
        const basis: InsightBasis = (body.basis as InsightBasis | undefined) ?? {
          spans: [],
          stats: { timezone: tz, presenceGapMinutes: 10 },
        };
        const scope = parseScopeFilter(body.scope);
        const written = writeInsight(reqDb, {
          kind,
          scope,
          periodStart,
          periodEnd,
          body: text,
          basis,
          source: 'user',
          engine: 'web',
        });
        sendJson(res, 201, { insight: getInsightById(reqDb, written.id) });
        return;
      }

      const insightMatch = /^\/api\/insights\/([^/]+)$/.exec(pathname);
      if (insightMatch && method === 'PUT') {
        const id = decodeParam(insightMatch[1]!);
        const existing = getInsightById(reqDb, id);
        if (!existing) throw new HttpError(404, `insight not found: ${id}`);
        const body = await readJsonBody(req);
        const text = typeof body.body === 'string' ? body.body : '';
        if (!text.trim()) throw new InputError('body is required');
        const basis = (body.basis as InsightBasis | undefined) ?? existing.basis;
        const written = writeInsight(reqDb, {
          kind: existing.kind,
          scope: existing.scope,
          periodStart: existing.periodStart,
          periodEnd: existing.periodEnd,
          body: text,
          basis,
          source: 'user',
          engine: 'web',
        });
        sendJson(res, 200, { insight: getInsightById(reqDb, written.id) });
        return;
      }

      // 7. Plugins & CLI Runner Jobs & Undo
      if (method === 'GET' && pathname === '/api/plugins') {
        const plugins = listPlugins({ skillsDir, userPluginsDir: opts.userPluginsDir });
        sendJson(res, 200, { plugins });
        return;
      }

      const pluginRunMatch = /^\/api\/plugins\/([^/]+)\/run$/.exec(pathname);
      if (pluginRunMatch && method === 'POST') {
        const id = decodeParam(pluginRunMatch[1]!);
        const body = await readJsonBody(req);
        const plugins = listPlugins({ skillsDir, userPluginsDir: opts.userPluginsDir });
        const lang = body.lang === 'en' ? 'en' : body.lang === 'zh' ? 'zh' : undefined;
        const fromStr = typeof body.from === 'string' && body.from ? body.from : undefined;
        const toStr = typeof body.to === 'string' && body.to ? body.to : undefined;
        const scope = parseScopeFilter(body.scope);
        const scopeConfig = liveScopeConfig();
        const result = preparePluginRun(plugins, id, {
          from: fromStr,
          to: toStr,
          fromMs: fromStr ? parseInstant(fromStr, tz) : undefined,
          toMs: toStr ? parseInstant(toStr, tz) : undefined,
          topicId: typeof body.topicId === 'string' ? body.topicId : undefined,
          topicName: typeof body.topicName === 'string' ? body.topicName : undefined,
          focus: typeof body.focus === 'string' ? body.focus : undefined,
          lang,
          force: body.force === true,
          scope,
          scopeConfig,
          dbPath: opts.dbPath,
          db: reqDb,
          timezone: tz,
        });
        sendJson(res, 200, {
          ...result,
          ...(typeof body.model === 'string' && body.model ? { model: body.model } : {}),
          ...(typeof body.effort === 'string' && body.effort ? { effort: body.effort } : {}),
        });
        return;
      }

      const pluginExecMatch = /^\/api\/plugins\/([^/]+)\/execute$/.exec(pathname);
      if (pluginExecMatch && method === 'POST') {
        const id = decodeParam(pluginExecMatch[1]!);
        const body = await readJsonBody(req);
        const config = loadServerConfig(opts.configPath);
        const plugins = listPlugins({ skillsDir, userPluginsDir: opts.userPluginsDir });
        const cliOverride =
          body.cli === 'auto' || (typeof body.cli === 'string' && (CLI_RUNNERS as readonly string[]).includes(body.cli))
            ? (body.cli as CliRunnerKind)
            : undefined;
        const modelOverride =
          body.model === null || body.model === ''
            ? null
            : typeof body.model === 'string'
              ? body.model
              : undefined;
        const effortOverride =
          body.effort === null || body.effort === ''
            ? null
            : typeof body.effort === 'string'
              ? body.effort
              : undefined;
        const mode = body.mode === 'continuous' ? 'continuous' : 'single';
        const batchSize =
          typeof body.batchSize === 'number' && Number.isFinite(body.batchSize) ? body.batchSize : undefined;
        const fromStr = typeof body.from === 'string' && body.from ? body.from : undefined;
        const toStr = typeof body.to === 'string' && body.to ? body.to : undefined;
        const fromMs = fromStr ? parseInstant(fromStr, tz) : undefined;
        const toMs = toStr ? parseInstant(toStr, tz) : undefined;
        const lang = body.lang === 'en' ? 'en' : body.lang === 'zh' ? 'zh' : undefined;
        const scope = parseScopeFilter(body.scope);
        const scopeConfig = resolvedScopeConfig(config);
        const job = jobs.start({
          plugins,
          pluginId: id,
          runnerConfig: resolvedRunnerConfig(config),
          cliOverride,
          modelOverride,
          effortOverride,
          from: fromStr,
          to: toStr,
          fromMs,
          toMs,
          topicId: typeof body.topicId === 'string' ? body.topicId : undefined,
          topicName: typeof body.topicName === 'string' ? body.topicName : undefined,
          focus: typeof body.focus === 'string' ? body.focus : undefined,
          lang,
          force: body.force === true,
          scope,
          scopeConfig,
          trigger: 'manual',
          mode,
          batchSize,
        });
        sendJson(res, 202, { job });
        return;
      }

      const runnerModelsMatch = /^\/api\/runners\/([^/]+)\/models$/.exec(pathname);
      if (runnerModelsMatch && method === 'GET') {
        const id = decodeParam(runnerModelsMatch[1]!);
        if (!(CLI_RUNNERS as readonly string[]).includes(id)) {
          throw new InputError(`unknown runner: ${id}`);
        }
        const fast = qs.get('fast') === '1' || qs.get('fast') === 'true';
        const data = await jobs.listModels(id as CliRunnerId, { fast });
        sendJson(res, 200, data);
        return;
      }

      if (method === 'GET' && pathname === '/api/runners') {
        const config = loadServerConfig(opts.configPath);
        const totalRow = reqDb
          .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main' AND ignored = 0`)
          .get() as { n: number } | undefined;
        const classifiedRow = reqDb
          .prepare(
            `SELECT COUNT(DISTINCT l.session_id) AS n
               FROM topic_links l JOIN sessions s ON s.id = l.session_id
              WHERE s.kind = 'main' AND s.ignored = 0`,
          )
          .get() as { n: number } | undefined;
        const scopeConfig = liveScopeConfig();
        sendJson(res, 200, {
          detected: jobs.detect(),
          config: resolvedRunnerConfig(config),
          schedule: scheduler.status(),
          jobs: jobs.list(),
          demoMode: Boolean(opts.demoMode),
          desktop: isDesktop,
          totalSessions: Number(totalRow?.n ?? 0),
          classifiedSessions: Number(classifiedRow?.n ?? 0),
          syncState,
          scope: scopeConfig,
          hasScopeConfig: hasScopeConfigConfigured(reqDb, scopeConfig),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/jobs') {
        sendJson(res, 200, { jobs: jobs.list() });
        return;
      }

      const jobEventsMatch = /^\/api\/jobs\/([^/]+)\/events$/.exec(pathname);
      if (jobEventsMatch && method === 'GET') {
        const id = decodeParam(jobEventsMatch[1]!);
        const job = jobs.get(id);
        if (!job) throw new HttpError(404, `job not found: ${id}`);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const send = (snapshot: unknown) => {
          res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
        };
        send(job);
        if (job.status !== 'running') {
          res.end();
          return;
        }
        const unsubscribe = jobs.subscribe(id, (next) => {
          send(next);
          if (next.status !== 'running') {
            unsubscribe();
            res.end();
          }
        });
        req.on('close', () => {
          unsubscribe();
        });
        return;
      }

      const jobStopMatch = /^\/api\/jobs\/([^/]+)\/stop$/.exec(pathname);
      if (jobStopMatch && method === 'POST') {
        const id = decodeParam(jobStopMatch[1]!);
        const body = await readJsonBody(req);
        const rawMode = qs.get('mode') ?? (typeof body.mode === 'string' ? body.mode : 'graceful');
        if (rawMode !== 'graceful' && rawMode !== 'force') {
          throw new InputError(`mode must be graceful or force, got "${rawMode}"`);
        }
        sendJson(res, 200, { job: jobs.stop(id, rawMode) });
        return;
      }

      const jobCancelMatch = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(pathname);
      if (jobCancelMatch && method === 'POST') {
        const id = decodeParam(jobCancelMatch[1]!);
        sendJson(res, 200, { job: jobs.cancel(id) });
        return;
      }

      const jobUndoMatch = /^\/api\/jobs\/([^/]+)\/undo$/.exec(pathname);
      if (jobUndoMatch && method === 'POST') {
        const id = decodeParam(jobUndoMatch[1]!);
        sendJson(res, 200, jobs.undo(id));
        return;
      }

      const jobGetMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
      if (jobGetMatch && method === 'GET') {
        const id = decodeParam(jobGetMatch[1]!);
        const job = jobs.get(id);
        if (!job) throw new HttpError(404, `job not found: ${id}`);
        sendJson(res, 200, { job });
        return;
      }

      if (method === 'GET' && pathname === '/api/runs') {
        const limit = parsePositiveInt(qs.get('limit'), 20, 100);
        const raw = getCachedForReq(`runs|${limit}`, () => ({ runs: recentRuns(reqDb, limit) }));
        sendRawJson(res, 200, raw);
        return;
      }

      const runUndoMatch = /^\/api\/runs\/([^/]+)\/undo$/.exec(pathname);
      if (runUndoMatch && method === 'POST') {
        const id = decodeParam(runUndoMatch[1]!);
        sendJson(res, 200, undoRun(reqDb, id));
        return;
      }

      if (method === 'POST' && pathname === '/api/skills/install') {
        const resInstalled = installSkills({ skillsDir });
        sendJson(res, 200, resInstalled);
        return;
      }

      // 8. Sources, Sync, Privacy, Settings & Redact Preview
      if (method === 'GET' && pathname === '/api/sources') {
        const cfgPath = opts.configPath ?? defaultConfigPath();
        const sshPath = opts.sshConfigPath ?? join(homedir(), '.ssh', 'config');
        const cacheKey = `sources|${fileStamp(cfgPath)}|${fileStamp(sshPath)}|${syncing ? 1 : 0}|${syncState.startedAt ?? 0}|${syncState.finishedAt ?? 0}|${syncState.scannedSessions}|${syncState.agentsDone.length}|${opts.demoMode ? 1 : 0}`;
        const raw = getCachedForReq(cacheKey, () => {
          const config = loadServerConfig(opts.configPath);
          const data = sourcesStatus(reqDb, {
            configPath: cfgPath,
            config,
            dbPath: opts.dbPath,
            repoDir,
            sshConfigPath: opts.sshConfigPath,
          });
          return {
            ...data,
            repoDir,
            version: packageVersion,
            updateCheck: resolvedUpdateCheck(config),
            syncing,
            syncState,
            demoMode: Boolean(opts.demoMode),
            runner: resolvedRunnerConfig(config),
            detectedRunners: jobs.detect(),
            schedule: scheduler.status(),
          };
        });
        sendRawJson(res, 200, raw);
        return;
      }

      if (method === 'POST' && pathname === '/api/sources/test-ssh') {
        const body = await readJsonBody(req);
        const target = typeof body.ssh === 'string' ? body.ssh.trim() : '';
        if (!target || !SSH_TARGET_RE.test(target)) {
          throw new InputError('ssh target must be a valid host alias or user@host (letters, digits, @ . _ -)');
        }
        const startedAt = Date.now();
        // Lightweight read-only probe: verifies connectivity and discovers installed agent dirs in one round-trip.
        const probeCmd =
          'for d in claude-code:.claude codex:.codex antigravity:.gemini/antigravity opencode:.local/share/opencode dsh:.dsh pi:.pi/agent; do k=${d%%:*}; p=${d#*:}; [ -e "$HOME/$p" ] && printf "%s\\n" "$k"; done';
        const result = await new Promise<{
          ok: boolean;
          latencyMs: number;
          detectedAgents?: Agent[];
          error?: string;
        }>((resolveTest) => {
          execFile(
            'ssh',
            ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', target, probeCmd],
            { timeout: 8000, encoding: 'utf8', windowsHide: true },
            (err, stdout, stderr) => {
              const latencyMs = Date.now() - startedAt;
              if (!err) {
                const detectedAgents = (stdout || '')
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter((l): l is Agent => AGENTS.includes(l as Agent));
                resolveTest({ ok: true, latencyMs, detectedAgents: [...new Set(detectedAgents)] });
              } else {
                const detail = (stderr || err.message || 'SSH connection failed')
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter(Boolean)
                  .slice(0, 2)
                  .join(' — ');
                resolveTest({ ok: false, latencyMs, error: detail });
              }
            },
          );
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/sync') {
        if (opts.demoMode) {
          sendJson(res, 200, {
            ok: true,
            demoMode: true,
            addedSessions: 0,
            logs: ['Demo mode runs on built-in synthetic data (~/.idid/idid.db is untouched).'],
          });
          return;
        }
        if (syncing) throw new HttpError(409, 'sync already in progress');
        const body = await readJsonBody(req);
        const hostFilter = typeof body.host === 'string' && body.host ? body.host : undefined;
        const rawScope = body.scope;
        const scope: 'all' | 'local' | 'remote' =
          rawScope === 'local' || rawScope === 'remote' ? rawScope : 'all';
        const ifStaleSeconds =
          typeof body.ifStaleSeconds === 'number' && body.ifStaleSeconds > 0 ? body.ifStaleSeconds : 0;

        if (ifStaleSeconds > 0) {
          const st = scheduler.status();
          const last = scope === 'remote' ? st.lastRemoteSyncAt : st.lastLocalSyncAt;
          if (last !== null && Date.now() - last < ifStaleSeconds * 1000) {
            sendJson(res, 200, { ok: true, skipped: true, durationMs: 0, logs: [] });
            return;
          }
        }

        const logs: string[] = [];
        const startedAt = Date.now();
        const beforeMain =
          (reqDb.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main' AND ignored = 0").get() as { n: number } | undefined)
            ?.n ?? 0;
        const allWell = await performSync(scope, hostFilter, (line) => logs.push(line));
        const afterMain =
          (reqDb.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main' AND ignored = 0").get() as { n: number } | undefined)
            ?.n ?? 0;
        const addedSessions = Math.max(0, afterMain - beforeMain);
        sendJson(res, 200, {
          ok: allWell,
          skipped: false,
          durationMs: Date.now() - startedAt,
          addedSessions,
          logs,
        });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config/settings') {
        const body = await readJsonBody(req);
        const current = loadServerConfig(opts.configPath);
        let nextRunner: RunnerConfig | undefined = current.runner;
        let nextSchedule: ScheduleConfig | undefined = current.schedule;
        let nextUpdateCheck: boolean | undefined = current.updateCheck;

        if (body.updateCheck !== undefined) {
          if (typeof body.updateCheck !== 'boolean') {
            throw new InputError('updateCheck must be a boolean');
          }
          nextUpdateCheck = body.updateCheck;
        }

        if (body.runner !== undefined) {
          if (typeof body.runner !== 'object' || body.runner === null) {
            throw new InputError('runner must be an object');
          }
          nextRunner = {
            ...resolvedRunnerConfig(current),
            ...(body.runner as Partial<RunnerConfig>),
          };
        }
        if (body.schedule !== undefined) {
          if (typeof body.schedule !== 'object' || body.schedule === null) {
            throw new InputError('schedule must be an object');
          }
          nextSchedule = {
            ...resolvedScheduleConfig(current),
            ...(body.schedule as Partial<ScheduleConfig>),
          };
        }

        let nextHosts = current.hosts;
        const ensureLocalInHosts = () => {
          if (nextHosts !== null) return nextHosts;
          return [
            {
              name: 'local',
              ssh: null,
              agents: [...AGENTS],
              roots: {},
            },
          ];
        };

        if (body.hostUpsert !== undefined) {
          if (typeof body.hostUpsert !== 'object' || body.hostUpsert === null) {
            throw new InputError('hostUpsert must be an object');
          }
          const raw = body.hostUpsert as { name?: unknown; ssh?: unknown; agents?: unknown; enabled?: unknown };
          const name = typeof raw.name === 'string' ? raw.name.trim() : '';
          const ssh = typeof raw.ssh === 'string' ? raw.ssh.trim() : '';
          if (!name || !HOST_NAME_RE.test(name)) {
            throw new InputError('host name must start with a letter/digit and use only letters, digits, . _ -');
          }
          if (!ssh || !SSH_TARGET_RE.test(ssh)) {
            throw new InputError('ssh target must be a valid alias or user@host');
          }
          const agentsList = Array.isArray(raw.agents)
            ? raw.agents.filter((a): a is Agent => typeof a === 'string' && AGENTS.includes(a as Agent))
            : [];
          if (agentsList.length === 0) {
            throw new InputError('select at least one agent to collect from this SSH host');
          }
          const base = ensureLocalInHosts();
          const existing = base.find((h) => h.name === name);
          if (existing && existing.ssh === null) {
            throw new InputError(`"${name}" is the local machine and cannot be overwritten as an SSH host`);
          }
          const entry = {
            name,
            ssh,
            agents: [...new Set(agentsList)],
            roots: existing?.roots ?? {},
            ...(raw.enabled === false ? { enabled: false } : {}),
          };
          nextHosts = existing ? base.map((h) => (h.name === name ? entry : h)) : [...base, entry];
        }

        if (body.hostDelete !== undefined) {
          const targetName = typeof body.hostDelete === 'string' ? body.hostDelete.trim() : '';
          if (!targetName) throw new InputError('hostDelete must be a non-empty host name');
          if (nextHosts !== null) {
            const targetHost = nextHosts.find((h) => h.name === targetName);
            if (!targetHost) throw new InputError(`host not found: ${targetName}`);
            if (targetHost.ssh === null) throw new InputError('cannot delete the local machine');
            nextHosts = nextHosts.filter((h) => h.name !== targetName);
          }
        }

        if (body.hostToggle !== undefined) {
          if (
            typeof body.hostToggle !== 'object' ||
            body.hostToggle === null ||
            typeof (body.hostToggle as { name?: unknown }).name !== 'string' ||
            typeof (body.hostToggle as { enabled?: unknown }).enabled !== 'boolean'
          ) {
            throw new InputError('hostToggle must provide name (string) and enabled (boolean)');
          }
          const toggle = body.hostToggle as { name: string; enabled: boolean };
          if (nextHosts === null) {
            nextHosts = [
              {
                name: toggle.name,
                ssh: null,
                agents: [...AGENTS],
                roots: {},
                ...(toggle.enabled ? {} : { enabled: false }),
              },
            ];
          } else {
            nextHosts = nextHosts.map((h) =>
              h.name === toggle.name ? { ...h, ...(toggle.enabled ? { enabled: undefined } : { enabled: false }) } : h,
            );
          }
        }

        if (body.hostAgentToggle !== undefined) {
          if (
            typeof body.hostAgentToggle !== 'object' ||
            body.hostAgentToggle === null ||
            typeof (body.hostAgentToggle as { host?: unknown }).host !== 'string' ||
            typeof (body.hostAgentToggle as { agent?: unknown }).agent !== 'string' ||
            typeof (body.hostAgentToggle as { enabled?: unknown }).enabled !== 'boolean'
          ) {
            throw new InputError('hostAgentToggle must provide host (string), agent (Agent), and enabled (boolean)');
          }
          const t = body.hostAgentToggle as { host: string; agent: Agent; enabled: boolean };
          nextHosts = applyHostAgentToggle(nextHosts, t.host.trim(), t.agent, t.enabled);
        }

        const saved = saveConfig(opts.configPath, {
          ...current,
          hosts: nextHosts,
          ...(nextRunner !== undefined ? { runner: nextRunner } : {}),
          ...(nextSchedule !== undefined ? { schedule: nextSchedule } : {}),
          ...(nextUpdateCheck !== undefined ? { updateCheck: nextUpdateCheck } : {}),
        });
        sendJson(res, 200, {
          config: saved,
          runner: resolvedRunnerConfig(saved),
          schedule: scheduler.status(),
          updateCheck: resolvedUpdateCheck(saved),
        });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config/scope') {
        const body = await readJsonBody(req);
        const current = loadServerConfig(opts.configPath);
        const curScope = resolvedScopeConfig(current);
        let nextEnabled: boolean | undefined = curScope.enabled;
        let nextDefault = curScope.defaultScope;
        let nextRules: ScopeRule[] = [...curScope.rules];

        if (body.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') {
            throw new InputError('enabled must be a boolean');
          }
          nextEnabled = body.enabled;
          if (body.enabled === true && body.defaultScope === undefined && nextDefault === 'none') {
            nextDefault = 'personal';
          }
        }
        if (body.defaultScope !== undefined) {
          if (body.defaultScope !== 'none' && body.defaultScope !== 'work' && body.defaultScope !== 'personal') {
            throw new InputError(`defaultScope must be none, work, or personal`);
          }
          nextDefault = body.defaultScope;
        }
        if (Array.isArray(body.rules)) {
          nextRules = body.rules as ScopeRule[];
        } else if (body.rule && typeof body.rule === 'object') {
          const incoming = body.rule as Record<string, unknown>;
          const key = incoming.host !== undefined ? 'host' : incoming.repoUrl !== undefined ? 'repoUrl' : 'cwd';
          const rawVal = incoming[key];
          if (typeof rawVal !== 'string' || !rawVal.trim()) {
            throw new InputError('rule must provide host, cwd, or repoUrl');
          }
          const targetVal = key === 'cwd' ? normalizePrivacyCwd(rawVal.trim()) : rawVal.trim();
          const filtered = nextRules.filter((r) => {
            if (key === 'host') return !('host' in r && r.host === targetVal);
            if (key === 'repoUrl') return !('repoUrl' in r && r.repoUrl === targetVal);
            return !('cwd' in r && normalizePrivacyCwd(r.cwd) === targetVal);
          });
          if (incoming.scope === 'default' || incoming.scope === 'none' || incoming.scope === null || incoming.scope === '') {
            nextRules = filtered;
          } else {
            const sc = parseWorkScope(incoming.scope);
            if (!sc) throw new InputError('rule.scope must be work, personal, or null');
            nextRules = [
              ...filtered,
              (key === 'host'
                ? { scope: sc, host: targetVal }
                : key === 'repoUrl'
                  ? { scope: sc, repoUrl: targetVal }
                  : { scope: sc, cwd: targetVal }) as ScopeRule,
            ];
          }
        }
        const saved = saveConfig(opts.configPath, {
          ...current,
          scope: {
            ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
            defaultScope: nextDefault,
            rules: nextRules,
          },
        });
        const nextResolved = resolvedScopeConfig(saved);
        const resolver = createScopeResolver(reqDb, nextResolved);
        sendJson(res, 200, { config: saved, scope: nextResolved, hasScopeConfig: resolver.hasScopeConfig });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config/privacy') {
        const body = await readJsonBody(req);
        const current = loadServerConfig(opts.configPath);
        let nextRules: PrivacyRule[];
        if (Array.isArray(body.privacy)) {
          nextRules = body.privacy as PrivacyRule[];
        } else if (body.rule && typeof body.rule === 'object') {
          const incoming = body.rule as Record<string, unknown>;
          const key = incoming.repoUrl !== undefined ? 'repoUrl' : 'cwd';
          const targetVal = incoming[key];
          if (typeof targetVal !== 'string' || !targetVal) {
            throw new InputError('rule must provide cwd or repoUrl');
          }
          const filtered = current.privacy.filter((r) => (key === 'repoUrl' ? !('repoUrl' in r && r.repoUrl === targetVal) : !('cwd' in r && r.cwd === targetVal)));
          if (incoming.level === 'full' || incoming.level === null) {
            nextRules = filtered;
          } else {
            nextRules = [
              ...filtered,
              (key === 'repoUrl'
                ? { level: incoming.level, repoUrl: targetVal }
                : { level: incoming.level, cwd: targetVal }) as PrivacyRule,
            ];
          }
        } else {
          throw new InputError('provide privacy array or single rule');
        }
        const saved = saveConfig(opts.configPath, { ...current, privacy: nextRules });
        const enforced = enforcePrivacy(reqDb, saved.privacy);
        sendJson(res, 200, { config: saved, ...enforced });
        return;
      }

      if (method === 'POST' && pathname === '/api/redact/preview') {
        const body = await readJsonBody(req);
        if (typeof body.text !== 'string') throw new InputError('text must be a string');
        const redacted = redact(body.text);
        sendJson(res, 200, { redacted, changed: redacted !== body.text });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: `unknown endpoint: ${method} ${pathname}` });
        return;
      }

      // Static Web UI
      if (method === 'GET' && serveStaticFile(staticDir, pathname, res)) return;
      sendJson(res, 404, {
        error: 'Web UI bundle not found. Run `npm --prefix web run build` or use Vite dev server during development.',
      });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message });
      } else if (error instanceof InputError) {
        sendJson(res, 400, { error: error.message });
      } else {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  if (opts.enableScheduler) {
    server.on('close', () => scheduler.stop());
  }

  return { server, handleRequest, jobs, scheduler, startInitialLocalSync };
}
