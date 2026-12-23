import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from './errors.ts';
import type { Agent, DefaultWorkScope, WorkScope } from './types.ts';

export const AGENTS: Agent[] = ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'];

/**
 * Directory for idid's own state (`idid.db`, `config.json`, `mirrors/`, `plugins/`).
 * Overridable via `IDID_HOME` without changing `$HOME`, so local agent discovery
 * (`~/.claude`, `~/.codex`, etc.) still reads the real home directory.
 */
export function ididHome(): string {
  const override = process.env.IDID_HOME?.trim();
  return override ? resolve(override) : join(homedir(), '.idid');
}

export function defaultConfigPath(): string {
  return join(ididHome(), 'config.json');
}

/**
 * Resolves the active CLI entrypoint (`dist/cli.js` in packaged npm builds, `src/cli.ts` in source checkouts).
 */
export function resolveCliEntry(repoDir: string): string {
  const currentFile = fileURLToPath(import.meta.url);
  const distCli = join(repoDir, 'dist', 'cli.js');
  const srcCli = join(repoDir, 'src', 'cli.ts');
  if (currentFile.endsWith('.js') && existsSync(distCli)) return distCli;
  if (existsSync(srcCli)) return srcCli;
  return distCli;
}

/** True when executing out of npm's temporary `_npx` cache directory (which npm may purge at any time). */
export function isEphemeralNpxPath(p: string): boolean {
  return /[\\/]_npx[\\/]/.test(p);
}

/** True when `p` is an absolute POSIX (`/foo`), Windows drive (`C:\foo` or `C:/foo`), or UNC (`\\server\share`) path. */
export function isAbsoluteAnyPath(p: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(p);
}

/** Normalizes a privacy rule `cwd` path across POSIX and Windows (preserving root `/` or drive root `C:/`). */
export function normalizePrivacyCwd(p: string): string {
  if (p.startsWith('\\\\')) {
    return p.replace(/[\\/]+$/, '');
  }
  const unified = p.replace(/\\/g, '/');
  if (unified === '/') return '/';
  if (/^[A-Za-z]:\/+$/.test(unified)) return `${unified[0]}:/`;
  return unified.replace(/\/+$/, '');
}

const DEFAULT_AGENT_DATA_SUBPATH: Record<Agent, { remoteHome: string; data: string }> = {
  'claude-code': { remoteHome: '.claude', data: 'projects' },
  codex: { remoteHome: '.codex', data: 'sessions' },
  antigravity: { remoteHome: '.gemini/antigravity', data: 'brain' },
  opencode: { remoteHome: '.local/share/opencode', data: 'opencode.db' },
  dsh: { remoteHome: '.dsh', data: 'sessions' },
  pi: { remoteHome: '.pi/agent', data: 'sessions' },
};

/**
 * Resolves the default local data root for an agent, checking OS-specific fallback locations
 * (such as `%LOCALAPPDATA%` / `%APPDATA%` on Windows for OpenCode and DSH) so both local sync
 * and `sourcesStatus` stay strictly consistent.
 */
export function resolveDefaultAgentRoot(
  agent: Agent,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): { path: string; data: string; detected: boolean } {
  const info = DEFAULT_AGENT_DATA_SUBPATH[agent];
  if (agent === 'pi' && env.PI_CODING_AGENT_SESSION_DIR?.trim()) {
    const dir = resolve(env.PI_CODING_AGENT_SESSION_DIR.trim());
    return { path: dir, data: info.data, detected: existsSync(join(dir, info.data)) || existsSync(dir) };
  }
  const candidates: string[] = [resolve(home, info.remoteHome)];
  if (agent === 'opencode') {
    if (env.XDG_DATA_HOME?.trim()) candidates.push(resolve(env.XDG_DATA_HOME.trim(), 'opencode'));
    if (env.LOCALAPPDATA?.trim()) candidates.push(resolve(env.LOCALAPPDATA.trim(), 'opencode'));
    if (env.APPDATA?.trim()) candidates.push(resolve(env.APPDATA.trim(), 'opencode'));
  } else if (agent === 'dsh') {
    candidates.push(resolve(home, '.local', 'share', 'dsh'));
    if (env.XDG_DATA_HOME?.trim()) candidates.push(resolve(env.XDG_DATA_HOME.trim(), 'dsh'));
    if (env.LOCALAPPDATA?.trim()) candidates.push(resolve(env.LOCALAPPDATA.trim(), 'dsh'));
  }
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (existsSync(join(dir, info.data))) {
      return { path: dir, data: info.data, detected: true };
    }
  }
  return { path: candidates[0]!, data: info.data, detected: false };
}

/** True when executing out of an installed `node_modules` directory (global or local npm install). */
export function isNodeModulesPath(p: string): boolean {
  return /[\\/]node_modules[\\/]/.test(p);
}

export const DEFAULT_CONFIG = defaultConfigPath();

/**
 * ignore: the session is not stored at all. stats_only: its turns, times,
 * tokens and tool calls are stored, and none of its text.
 */
export type PrivacyLevel = 'ignore' | 'stats_only';

/** Applies to sessions run in `cwd` or below it, or in a repository whose URL starts with `repoUrl`. */
export type PrivacyRule = { level: PrivacyLevel } & ({ cwd: string } | { repoUrl: string });

/** Assigns a work/personal scope to sessions matching a host, directory prefix, or repoUrl prefix. */
export type ScopeRule = { scope: WorkScope } & ({ host: string } | { cwd: string } | { repoUrl: string });

export interface ScopeConfig {
  /** Explicit master toggle for Work / Personal separation. Omitted in legacy configs (auto-inferred from rules/tags). */
  enabled?: boolean;
  /** Fallback scope when no manual override, topic tag, or host/path/repo rule matches. */
  defaultScope: DefaultWorkScope;
  rules: ScopeRule[];
}

export const DEFAULT_SCOPE_CONFIG: ScopeConfig = {
  defaultScope: 'none',
  rules: [],
};

export interface Host {
  /** The label its sessions are stored under. */
  name: string;
  /** What `ssh` is given to reach it. null: this machine. */
  ssh: string | null;
  agents: Agent[];
  /** Where an agent keeps its data when not in the usual place: absolute, or relative to the home directory. */
  roots: Partial<Record<Agent, string>>;
  /** Defaults to true when omitted. Set false to pause syncing this host. */
  enabled?: boolean;
}

export const CLI_RUNNERS = ['codex', 'claude', 'agy', 'opencode', 'pi', 'dsh'] as const;
export type CliRunnerId = (typeof CLI_RUNNERS)[number];
export type CliRunnerKind = 'auto' | CliRunnerId;
export type AutoClassifySchedule = 'off' | 'every_6h' | 'daily_22' | 'weekly_fri_18';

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

export const DEFAULT_RUNNER_CONFIG: RunnerConfig = {
  cli: 'auto',
  model: null,
  effort: null,
};

export const DEFAULT_SCHEDULE_CONFIG: ScheduleConfig = {
  syncEnabled: true,
  localSyncMinutes: 5,
  remoteSyncMinutes: 20,
  autoClassify: 'off',
  weeklyConsolidate: false,
  autoDailyReport: false,
  autoWeeklyReport: false,
  autoDailyPlan: false,
};

export interface Config {
  /** null: none configured, which means this machine alone. */
  hosts: Host[] | null;
  privacy: PrivacyRule[];
  scope?: ScopeConfig;
  runner?: RunnerConfig;
  schedule?: ScheduleConfig;
  /** Whether to check for newer releases in the background (defaults to true). */
  updateCheck?: boolean;
}

export function resolvedUpdateCheck(config: Config): boolean {
  return config.updateCheck !== false;
}

export function resolvedScopeConfig(config: Config): ScopeConfig {
  if (!config.scope) return { defaultScope: 'none', rules: [] };
  return {
    ...(config.scope.enabled !== undefined ? { enabled: config.scope.enabled } : {}),
    defaultScope: config.scope.defaultScope ?? 'none',
    rules: [...config.scope.rules],
  };
}

export function resolvedRunnerConfig(config: Config): RunnerConfig {
  return config.runner ? { ...DEFAULT_RUNNER_CONFIG, ...config.runner } : { ...DEFAULT_RUNNER_CONFIG };
}

export function resolvedScheduleConfig(config: Config): ScheduleConfig {
  return config.schedule ? { ...DEFAULT_SCHEDULE_CONFIG, ...config.schedule } : { ...DEFAULT_SCHEDULE_CONFIG };
}

type Json = Record<string, unknown>;

function object(value: unknown, at: string, known: string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InputError(`${at}: expected an object`);
  }
  // A misspelt setting must not pass for one that was left out: a privacy rule would silently not apply.
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) throw new InputError(`${at}.${key}: unknown setting`);
  }
  return value as Json;
}

function list(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) throw new InputError(`${at}: expected a list`);
  return value;
}

function text(value: unknown, at: string, pattern?: RegExp): string {
  if (typeof value !== 'string' || value === '') throw new InputError(`${at}: expected a non-empty string`);
  if (pattern && !pattern.test(value)) throw new InputError(`${at}: "${value}" is not allowed here`);
  return value;
}

function oneOf<T extends string>(value: unknown, at: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new InputError(`${at}: expected one of ${allowed.join(', ')}`);
  return value as T;
}

function bool(value: unknown, at: string): boolean {
  if (typeof value !== 'boolean') throw new InputError(`${at}: expected a boolean`);
  return value;
}

function minutes(value: unknown, at: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new InputError(`${at}: expected a number between ${min} and ${max}`);
  }
  return Math.floor(value);
}

// A host name becomes a directory name, and an ssh destination a command argument.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SSH = /^[A-Za-z0-9][A-Za-z0-9@._-]*$/;

function host(value: unknown, at: string): Host {
  const given = object(value, at, ['name', 'ssh', 'agents', 'roots', 'enabled']);
  const ssh = given.ssh === undefined ? null : text(given.ssh, `${at}.ssh`, SSH);
  // What another machine has cannot be seen from here, so it is said.
  if (ssh !== null && given.agents === undefined) {
    throw new InputError(`${at}.agents: required for a host reached over ssh`);
  }
  const roots = object(given.roots ?? {}, `${at}.roots`, AGENTS);
  const enabled = given.enabled === undefined ? undefined : bool(given.enabled, `${at}.enabled`);
  return {
    name: text(given.name, `${at}.name`, NAME),
    ssh,
    agents:
      given.agents === undefined
        ? [...AGENTS]
        : list(given.agents, `${at}.agents`).map((agent, i) => oneOf(agent, `${at}.agents[${i}]`, AGENTS)),
    roots: Object.fromEntries(
      Object.entries(roots).map(([agent, root]) => [agent, text(root, `${at}.roots.${agent}`, /^[^-]/)]),
    ),
    ...(enabled === false ? { enabled: false } : {}),
  };
}

function privacyRule(value: unknown, at: string): PrivacyRule {
  const given = object(value, at, ['level', 'cwd', 'repoUrl']);
  const level = oneOf(given.level, `${at}.level`, ['ignore', 'stats_only'] as const);
  if ((given.cwd === undefined) === (given.repoUrl === undefined)) {
    throw new InputError(`${at}: give either cwd or repoUrl`);
  }
  if (given.repoUrl !== undefined) return { level, repoUrl: text(given.repoUrl, `${at}.repoUrl`) };
  const rawCwd = text(given.cwd, `${at}.cwd`);
  if (!isAbsoluteAnyPath(rawCwd)) {
    throw new InputError(`${at}.cwd: "${rawCwd}" is not allowed here`);
  }
  return { level, cwd: normalizePrivacyCwd(rawCwd) };
}

function runnerConfig(value: unknown, at: string): RunnerConfig {
  const given = object(value, at, ['cli', 'model', 'effort']);
  const cli =
    given.cli === undefined
      ? 'auto'
      : oneOf(given.cli, `${at}.cli`, ['auto', ...CLI_RUNNERS] as readonly CliRunnerKind[]);
  const model =
    given.model === undefined || given.model === null || given.model === ''
      ? null
      : text(given.model, `${at}.model`);
  const effort =
    given.effort === undefined || given.effort === null || given.effort === ''
      ? null
      : text(given.effort, `${at}.effort`);
  return { cli, model, ...(effort !== null ? { effort } : {}) };
}

function scheduleConfig(value: unknown, at: string): ScheduleConfig {
  const given = object(value, at, [
    'syncEnabled',
    'localSyncMinutes',
    'remoteSyncMinutes',
    'autoClassify',
    'weeklyConsolidate',
    'autoDailyReport',
    'autoWeeklyReport',
    'autoDailyPlan',
  ]);
  return {
    syncEnabled: given.syncEnabled === undefined ? DEFAULT_SCHEDULE_CONFIG.syncEnabled : bool(given.syncEnabled, `${at}.syncEnabled`),
    localSyncMinutes:
      given.localSyncMinutes === undefined
        ? DEFAULT_SCHEDULE_CONFIG.localSyncMinutes
        : minutes(given.localSyncMinutes, `${at}.localSyncMinutes`, 1, 1440),
    remoteSyncMinutes:
      given.remoteSyncMinutes === undefined
        ? DEFAULT_SCHEDULE_CONFIG.remoteSyncMinutes
        : minutes(given.remoteSyncMinutes, `${at}.remoteSyncMinutes`, 1, 1440),
    autoClassify:
      given.autoClassify === undefined
        ? DEFAULT_SCHEDULE_CONFIG.autoClassify
        : oneOf(given.autoClassify, `${at}.autoClassify`, ['off', 'every_6h', 'daily_22', 'weekly_fri_18'] as const),
    weeklyConsolidate:
      given.weeklyConsolidate === undefined
        ? Boolean(DEFAULT_SCHEDULE_CONFIG.weeklyConsolidate)
        : bool(given.weeklyConsolidate, `${at}.weeklyConsolidate`),
    autoDailyReport:
      given.autoDailyReport === undefined
        ? Boolean(DEFAULT_SCHEDULE_CONFIG.autoDailyReport)
        : bool(given.autoDailyReport, `${at}.autoDailyReport`),
    autoWeeklyReport:
      given.autoWeeklyReport === undefined
        ? Boolean(DEFAULT_SCHEDULE_CONFIG.autoWeeklyReport)
        : bool(given.autoWeeklyReport, `${at}.autoWeeklyReport`),
    autoDailyPlan:
      given.autoDailyPlan === undefined
        ? Boolean(DEFAULT_SCHEDULE_CONFIG.autoDailyPlan)
        : bool(given.autoDailyPlan, `${at}.autoDailyPlan`),
  };
}

function scopeRule(value: unknown, at: string): ScopeRule {
  const given = object(value, at, ['scope', 'host', 'cwd', 'repoUrl']);
  const scope = oneOf(given.scope, `${at}.scope`, ['work', 'personal'] as const);
  const count = Number(given.host !== undefined) + Number(given.cwd !== undefined) + Number(given.repoUrl !== undefined);
  if (count !== 1) {
    throw new InputError(`${at}: give exactly one of host, cwd, or repoUrl`);
  }
  if (given.host !== undefined) return { scope, host: text(given.host, `${at}.host`, NAME) };
  if (given.repoUrl !== undefined) return { scope, repoUrl: text(given.repoUrl, `${at}.repoUrl`) };
  const rawCwd = text(given.cwd, `${at}.cwd`);
  if (!isAbsoluteAnyPath(rawCwd)) {
    throw new InputError(`${at}.cwd: "${rawCwd}" is not allowed here`);
  }
  return { scope, cwd: normalizePrivacyCwd(rawCwd) };
}

function scopeConfig(value: unknown, at: string): ScopeConfig {
  const given = object(value, at, ['enabled', 'defaultScope', 'rules']);
  const enabled = given.enabled === undefined ? undefined : bool(given.enabled, `${at}.enabled`);
  const defaultScope =
    given.defaultScope === undefined
      ? 'none'
      : oneOf(given.defaultScope, `${at}.defaultScope`, ['none', 'work', 'personal'] as const);
  const rules = list(given.rules ?? [], `${at}.rules`).map((each, i) => scopeRule(each, `${at}.rules[${i}]`));
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    defaultScope,
    rules,
  };
}

export function parseConfig(value: unknown): Config {
  const given = object(value, 'config', ['hosts', 'privacy', 'scope', 'runner', 'schedule', 'updateCheck']);
  const hosts =
    given.hosts === undefined ? null : list(given.hosts, 'config.hosts').map((each, i) => host(each, `config.hosts[${i}]`));
  const names = hosts?.map((each) => each.name) ?? [];
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) throw new InputError(`config.hosts: two hosts are named "${twice}"`);
  const parsed: Config = {
    hosts,
    privacy: list(given.privacy ?? [], 'config.privacy').map((each, i) => privacyRule(each, `config.privacy[${i}]`)),
  };
  if (given.scope !== undefined) parsed.scope = scopeConfig(given.scope, 'config.scope');
  if (given.runner !== undefined) parsed.runner = runnerConfig(given.runner, 'config.runner');
  if (given.schedule !== undefined) parsed.schedule = scheduleConfig(given.schedule, 'config.schedule');
  if (given.updateCheck !== undefined) parsed.updateCheck = bool(given.updateCheck, 'config.updateCheck');
  return parsed;
}

/** Reads the config file. Without `path` the usual one is read, and it may be missing. */
export function loadConfig(path: string | undefined): Config {
  const def = defaultConfigPath();
  if (path === undefined && !existsSync(def)) return { hosts: null, privacy: [] };
  const file = path ?? def;
  if (!existsSync(file)) throw new InputError(`no config file at ${file}`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new InputError(`${file}: ${(error as Error).message}`);
  }
  return parseConfig(value);
}

/** Validates and writes a config file with owner-only permissions. */
export function saveConfig(path: string | undefined, config: Config): Config {
  const file = path ?? defaultConfigPath();
  const raw: Record<string, unknown> = { privacy: config.privacy };
  if (config.hosts !== null) {
    raw.hosts = config.hosts.map((h) => ({
      name: h.name,
      ...(h.ssh !== null ? { ssh: h.ssh } : {}),
      agents: h.agents,
      ...(Object.keys(h.roots).length > 0 ? { roots: h.roots } : {}),
      ...(h.enabled === false ? { enabled: false } : {}),
    }));
  }
  if (
    config.scope !== undefined &&
    (config.scope.enabled !== undefined || config.scope.defaultScope !== 'none' || config.scope.rules.length > 0)
  ) {
    raw.scope = {
      ...(config.scope.enabled !== undefined ? { enabled: config.scope.enabled } : {}),
      defaultScope: config.scope.defaultScope,
      rules: config.scope.rules,
    };
  }
  if (config.runner !== undefined) raw.runner = config.runner;
  if (config.schedule !== undefined) raw.schedule = config.schedule;
  if (config.updateCheck !== undefined) raw.updateCheck = config.updateCheck;
  const validated = parseConfig(raw);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  return validated;
}

/**
 * Lists non-wildcard Host aliases from ~/.ssh/config (read-only).
 * Never exposes keys, hostnames, or credentials — aliases only.
 */
export function readSshAliases(sshConfigPath = join(homedir(), '.ssh', 'config')): string[] {
  if (!existsSync(sshConfigPath)) return [];
  const aliases = new Set<string>();
  try {
    const content = readFileSync(sshConfigPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      const match = /^Host\s+(.+)$/i.exec(line);
      if (!match?.[1]) continue;
      for (const token of match[1].split(/\s+/)) {
        if (!token || /[*?!]/.test(token)) continue;
        if (SSH.test(token)) aliases.add(token);
      }
    }
  } catch {
    return [];
  }
  return [...aliases].sort();
}

/**
 * The hosts one run collects from. Roots given on the command line, or no hosts
 * in the config, mean this machine alone, under the label given. Otherwise the
 * label picks one of the configured hosts.
 */
export function hostsToSync(
  config: Config,
  flags: { host: string | undefined; roots: Partial<Record<Agent, string>> },
): Host[] {
  if (config.hosts === null || Object.keys(flags.roots).length > 0) {
    return [{ name: flags.host ?? 'local', ssh: null, agents: [...AGENTS], roots: flags.roots }];
  }
  if (flags.host === undefined) return config.hosts.filter((h) => h.enabled !== false);
  const picked = config.hosts.find((each) => each.name === flags.host);
  if (!picked) {
    throw new InputError(
      `no host named "${flags.host}" in the config, which has ${config.hosts.map((each) => each.name).join(', ')}`,
    );
  }
  return [picked];
}
