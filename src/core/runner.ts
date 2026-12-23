import { randomUUID } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { resolveCliEntry } from '../config.ts';
import type { CliRunnerId, CliRunnerKind, RunnerConfig, ScopeConfig } from '../config.ts';
import { InputError } from '../errors.ts';
import { INTERNAL_RUN_MARKER } from '../ingest.ts';
import { all } from '../schema.ts';
import { createScopeResolver } from '../scope.ts';
import { formatLocal } from '../time.ts';
import type { ScopeFilter } from '../types.ts';
import type { PromptPlugin } from './plugins.ts';
import { preparePluginRun, resolveReportKind } from './plugins.ts';
import { overview } from './read.ts';
import type { SessionSummary } from './read.ts';
import { pendingAutoClassifyIds } from './web.ts';
import { setRunMeta, undoRun } from './write.ts';

export type RunnerStatus = 'installed' | 'not_installed';

export interface ModelOption {
  id: string;
  label: string;
  defaultEffort: string | null;
  supportedEfforts: string[];
  effortEmbedded?: boolean;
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

export interface RunnerModelsResponse {
  runnerId: CliRunnerId;
  models: ModelOption[];
  loading: boolean;
  cached: boolean;
}

export interface JobTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd?: number | null;
}

export interface JobSummary {
  topicsCreated: number;
  linksAdded: number;
  annotationsAdded: number;
  insightsAdded: number;
  message: string;
}

export type JobStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'cancelled';
export type RunBatchMode = 'single' | 'continuous';
export type StopMode = 'graceful' | 'force';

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
  targetKey: string;
  tokenUsage: JobTokenUsage | null;
  summary: JobSummary | null;
  undone: boolean;
  error: string | null;
}

export const MAX_CONCURRENT_JOBS = 4;

export function jobConflictProfile(pluginId: string, topicId?: string, scope?: ScopeFilter): {
  lockDomain: string | null;
  targetKey: string;
} {
  if (pluginId === 'auto-classify' || pluginId === 'topic-consolidate') {
    return { lockDomain: 'topic-tree', targetKey: 'topic-tree' };
  }
  if (pluginId === 'topic-progress') {
    return { lockDomain: null, targetKey: `topic-progress:${topicId ?? 'all'}` };
  }
  const suffix = scope && scope !== 'all' ? `:${scope}` : '';
  return { lockDomain: null, targetKey: `${pluginId}${suffix}` };
}

function allowedAnalyzersForPlugin(pluginId: string): Set<string> | null {
  switch (pluginId) {
    case 'auto-classify':
      return new Set(['topics', 'summary', 'outcome', 'topic-progress', 'topic-update']);
    case 'topic-consolidate':
      return new Set(['topic-merge', 'topic-delete', 'topic-update', 'topic-progress', 'topics', 'summary', 'outcome']);
    case 'topic-progress':
      return new Set(['topic-progress']);
    case 'insight-double-loop':
      return new Set(['insight:double-loop']);
    case 'insight-drucker':
      return new Set(['insight:drucker']);
    case 'insight-munger':
      return new Set(['insight:munger']);
    case 'insight-aar':
      return new Set(['insight:aar']);
    case 'self-mirror':
      return new Set(['self-mirror']);
    case 'weekly-report':
      return new Set(['daily', 'weekly', 'monthly', 'yearly']);
    case 'daily-plan':
      return new Set(['daily-plan']);
    default:
      return null;
  }
}

function pluginMayCreateTopics(pluginId: string): boolean {
  return pluginId === 'auto-classify' || pluginId === 'topic-consolidate' || allowedAnalyzersForPlugin(pluginId) === null;
}

type JobListener = (job: RunnerJob) => void;

interface DefaultsResult {
  defaultModel: string | null;
  defaultModelLabel: string;
  defaultEffort: string | null;
}

interface SpawnSpec {
  cmd: string;
  args: string[];
  stdinText: string | null;
  cleanupFiles: string[];
  cleanupDirs?: string[];
  env?: NodeJS.ProcessEnv;
  cwd: string;
}

export interface ParsedUsageDelta {
  mode: 'add' | 'replace';
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd?: number | null;
}

export interface ParsedStreamEvent {
  phase: string | null;
  fatalError?: string;
  usage?: ParsedUsageDelta;
}

interface RunnerSpec {
  id: CliRunnerId;
  name: string;
  binaries: string[];
  loginCommand: string;
  effortSupported: boolean;
  allowCustomModel: boolean;
  inspectDefaults: (home: string) => DefaultsResult;
  listLocalModels: (home: string) => ModelOption[];
  listAsyncModels?: () => { args: string[]; parse: (stdout: string) => ModelOption[] };
  buildSpawn: (ctx: {
    binaryPath: string;
    model: string | null;
    effort: string | null;
    defaultModel: string | null;
    prompt: string;
    cliTsPath: string;
    dbPath: string;
    jobId: string;
    repoDir: string;
    home: string;
    allowSideEffects: boolean;
  }) => SpawnSpec;
  parseEvent: (line: string) => ParsedStreamEvent;
}

const MAX_JOBS = 20;
const MAX_LOGS = 80;
const MODELS_TTL_MS = 10 * 60_000;

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const OPENCODE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'max'];
const PI_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function hasEmbeddedAgyEffort(model: string | null | undefined): boolean {
  if (!model) return false;
  return /(?:-(?:none|low|medium|high|xhigh|max)|\((?:None|Low|Medium|High|XHigh|Max)\))$/i.test(model.trim());
}

function extractEmbeddedAgyEffort(model: string | null | undefined): string | null {
  if (!model) return null;
  const match = /(?:-(none|low|medium|high|xhigh|max)|\((None|Low|Medium|High|XHigh|Max)\))$/i.exec(model.trim());
  return (match?.[1] ?? match?.[2])?.toLowerCase() ?? null;
}

function isExecutable(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseNodeVersionTuple(name: string): [number, number, number] | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

function listNvmNodeBins(home: string): string[] {
  const nvmDir = join(home, '.nvm', 'versions', 'node');
  try {
    const entries = readdirSync(nvmDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => {
        const va = parseNodeVersionTuple(a);
        const vb = parseNodeVersionTuple(b);
        if (va && vb) {
          if (va[0] !== vb[0]) return vb[0] - va[0];
          if (va[1] !== vb[1]) return vb[1] - va[1];
          if (va[2] !== vb[2]) return vb[2] - va[2];
        }
        return b.localeCompare(a);
      });
    return entries.map((name) => join(nvmDir, name, 'bin'));
  } catch {
    return [];
  }
}

export function expandWindowsEnvVars(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') lowerMap.set(k.toLowerCase(), v);
  }
  return raw.replace(/%([^%]+)%/g, (match, name: string) => lowerMap.get(name.toLowerCase()) ?? match);
}

export function parseWindowsRegPathOutput(stdout: string, env: NodeJS.ProcessEnv = process.env): string {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (m?.[1]) {
      return expandWindowsEnvVars(m[1].trim(), env);
    }
  }
  return '';
}

export function mergeWindowsPaths(paths: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const chunk of paths) {
    for (const part of chunk.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = trimmed.replace(/^"|"$/g, '').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out.join(';');
}

function queryWindowsRegistryPathKey(regKey: string, env: NodeJS.ProcessEnv): string {
  try {
    const res = spawnSync('reg', ['query', regKey, '/v', 'Path'], {
      encoding: 'utf8',
      timeout: 1000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return '';
    return parseWindowsRegPathOutput(res.stdout, env);
  } catch {
    return '';
  }
}

function readWindowsRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform !== 'win32') return '';
  const hkcu = queryWindowsRegistryPathKey('HKCU\\Environment', env);
  const hklm = queryWindowsRegistryPathKey(
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    env,
  );
  return mergeWindowsPaths([hkcu, hklm]);
}

export function envWithBinaryDir(
  binaryPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const binDir = dirname(binaryPath);
  if (!binDir || binDir === '.' || binDir === binaryPath) return baseEnv;
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey =
    platform === 'win32'
      ? Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
      : 'PATH';
  const current = baseEnv[pathKey] ?? '';
  const parts = current.split(sep).filter(Boolean);
  const exists = parts.some((p) => {
    const clean = p.replace(/^"|"$/g, '');
    return platform === 'win32' ? clean.toLowerCase() === binDir.toLowerCase() : clean === binDir;
  });
  if (exists) return baseEnv;
  return {
    ...baseEnv,
    [pathKey]: current ? `${binDir}${sep}${current}` : binDir,
  };
}

export function findBinary(
  name: string,
  envPath = process.env.PATH ?? '',
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathSep = platform === 'win32' ? ';' : ':';
  const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const programData = env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData';
  const extraDirs =
    platform === 'win32'
      ? [
          join(home, '.local', 'bin'),
          join(appData, 'npm'),
          join(localAppData, 'agy', 'bin'),
          join(localAppData, 'Programs', 'Antigravity', 'bin'),
          join(home, '.gemini', 'antigravity', 'bin'),
          join(home, 'scoop', 'shims'),
          join(programData, 'chocolatey', 'bin'),
          join(localAppData, 'pnpm'),
          join(localAppData, 'Volta', 'bin'),
          join(home, '.opencode', 'bin'),
          join(home, '.bun', 'bin'),
          join(home, '.cargo', 'bin'),
          join(localAppData, 'Programs'),
        ]
      : [
          join(home, '.local', 'bin'),
          join(home, '.local', 'bin', 'node', 'bin'),
          join(home, '.opencode', 'bin'),
          join(home, '.npm-global', 'bin'),
          join(home, '.volta', 'bin'),
          join(home, '.bun', 'bin'),
          join(home, '.cargo', 'bin'),
          join(home, '.local', 'share', 'mise', 'shims'),
          join(home, '.asdf', 'shims'),
          ...(platform === 'darwin'
            ? [
                join(home, 'Library', 'pnpm'),
                join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'),
              ]
            : []),
          join(home, '.local', 'share', 'pnpm'),
          join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
          ...listNvmNodeBins(home),
          ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : []),
          '/usr/local/bin',
          '/usr/bin',
        ];
  const dirs = [...envPath.split(pathSep).filter(Boolean), ...extraDirs];
  const hasExt = extname(name).length > 0;
  // On Windows, prefer native executables and npm shims (.exe > .cmd > .bat) over extensionless POSIX shell scripts.
  const candidates =
    platform === 'win32' && !hasExt ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const cleanDir = dir.replace(/^"|"$/g, '');
    if (!cleanDir) continue;
    const key = platform === 'win32' ? cleanDir.toLowerCase() : cleanDir;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const candidate of candidates) {
      const full = join(cleanDir, candidate);
      if (isExecutable(full, platform)) return full;
    }
  }
  return null;
}

/**
 * Unwraps npm-generated Windows `.cmd` shims straight to `node <script.js>` so `spawn` avoids
 * `cmd.exe` (CVE-2024-27980 `EINVAL`, argument quoting bugs, and 8 KB command-line limits).
 * Non-Node `.cmd`/`.bat` scripts fall back cleanly to `shell: true`.
 */
export function resolveSpawnTarget(
  cmd: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  nodeExecPath = process.execPath,
): { cmd: string; args: string[]; shell: boolean } {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(cmd)) {
    return { cmd, args, shell: false };
  }
  try {
    const content = readFileSync(cmd, 'utf8');
    // Match both npm JS shims (`"%dp0%\...\cli.js"`) and native binary shims (`"%dp0%\...\claude.exe"`).
    const jsMatch = /"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+\.(?:[cm]?js))"/i.exec(content);
    if (jsMatch?.[1]) {
      const scriptPath = resolve(dirname(cmd), jsMatch[1].replace(/\\/g, '/'));
      if (existsSync(scriptPath)) {
        return { cmd: nodeExecPath, args: [scriptPath, ...args], shell: false };
      }
    }
    const exeMatch = /"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+\.exe)"/i.exec(content);
    if (exeMatch?.[1]) {
      const exePath = resolve(dirname(cmd), exeMatch[1].replace(/\\/g, '/'));
      if (existsSync(exePath)) {
        return { cmd: exePath, args, shell: false };
      }
    }
  } catch {
    // fall through to shell execution
  }
  return { cmd, args, shell: true };
}

function terminateChildProcess(proc: ChildProcess, force: boolean): void {
  if (process.platform === 'win32' && force && typeof proc.pid === 'number') {
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    } catch {
      // fall back to proc.kill
    }
  }
  try {
    proc.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // already exited
  }
}

function findAnyBinary(names: string[], envPath: string, home: string): string | null {
  for (const name of names) {
    const hit = findBinary(name, envPath, home);
    if (hit) return hit;
  }
  return null;
}

function parseTomlTopString(filePath: string, key: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const text = readFileSync(filePath, 'utf8');
    const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`);
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) break; // stop at first TOML section
      const m = re.exec(trimmed);
      if (m?.[1]) return m[1];
    }
    return null;
  } catch {
    return null;
  }
}

const SAFE_CODEX_MCP_NAME = /^[A-Za-z0-9_-]+$/;

function codexHomeDir(home: string): string {
  const override = process.env.CODEX_HOME?.trim();
  if (override && resolve(home) === resolve(homedir())) {
    return resolve(override);
  }
  return join(home, '.codex');
}

/**
 * Extracts non-`idid` MCP server names from a Codex `config.toml` that are safe to disable via
 * `-c mcp_servers.<name>.enabled=false`. Server names containing dots or other special characters
 * are skipped because Codex's `-c` path parser splits on `.` and rejects quoted dotted keys.
 */
export function listOtherCodexMcpServers(configTomlPath: string): string[] {
  if (!existsSync(configTomlPath)) return [];
  try {
    const text = readFileSync(configTomlPath, 'utf8');
    const found = new Set<string>();
    let inMcpServersTable = false;

    const record = (rawName: string) => {
      const name = rawName.trim();
      if (!name || name === 'idid') return;
      if (SAFE_CODEX_MCP_NAME.test(name)) found.add(name);
    };

    const extractFirstKey = (expr: string): string | null => {
      const s = expr.trim();
      if (!s) return null;
      if (s.startsWith('"')) {
        const m = /^"([^"]+)"(?:\s*(?:\.|=|$))/.exec(s);
        return m?.[1] ?? null;
      }
      if (s.startsWith("'")) {
        const m = /^'([^']+)'(?:\s*(?:\.|=|$))/.exec(s);
        return m?.[1] ?? null;
      }
      const m = /^([^\s.=]+)/.exec(s);
      return m?.[1] ?? null;
    };

    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (trimmed.startsWith('[')) {
        if (trimmed.startsWith('[[')) {
          inMcpServersTable = false;
          continue;
        }
        const headerMatch = /^\[\s*([^\]]+?)\s*\](?:\s*#.*)?$/.exec(trimmed);
        if (!headerMatch?.[1]) {
          inMcpServersTable = false;
          continue;
        }
        const header = headerMatch[1].trim();
        if (header === 'mcp_servers') {
          inMcpServersTable = true;
        } else if (header.startsWith('mcp_servers.')) {
          inMcpServersTable = false;
          const name = extractFirstKey(header.slice('mcp_servers.'.length));
          if (name) record(name);
        } else {
          inMcpServersTable = false;
        }
        continue;
      }

      if (inMcpServersTable) {
        const name = extractFirstKey(trimmed);
        if (name) record(name);
      }
    }

    return [...found];
  } catch {
    return [];
  }
}

function readModelsCache(filePath: string): ModelOption[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as
      | {
          models?: {
            slug?: string;
            display_name?: string;
            default_reasoning_level?: string | null;
            supported_reasoning_levels?: (string | { effort?: string })[];
            visibility?: string;
          }[];
        }
      | {
          slug?: string;
          display_name?: string;
          default_reasoning_level?: string | null;
          supported_reasoning_levels?: (string | { effort?: string })[];
          visibility?: string;
        }[];
    const items = Array.isArray(parsed) ? parsed : (parsed.models ?? []);
    const out: ModelOption[] = [];
    const seen = new Set<string>();
    for (const m of items) {
      if (!m?.slug || m.visibility === 'hide' || seen.has(m.slug)) continue;
      seen.add(m.slug);
      const supported = (m.supported_reasoning_levels ?? [])
        .map((x) => (typeof x === 'string' ? x : x?.effort))
        .filter((x): x is string => typeof x === 'string' && x.length > 0);
      out.push({
        id: m.slug,
        label: m.display_name && m.display_name !== m.slug ? `${m.display_name} (${m.slug})` : m.slug,
        defaultEffort: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
        supportedEfforts: supported,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching') || line.startsWith('Error')) continue;
    const parts = line.split(/\t+/);
    const id = parts[0]?.trim();
    const label = parts[1]?.trim() || id;
    if (!id || seen.has(id) || /\s/.test(id)) continue;
    seen.add(id);
    const embedded = hasEmbeddedAgyEffort(id) || hasEmbeddedAgyEffort(label);
    out.push({
      id,
      label: label!,
      defaultEffort: extractEmbeddedAgyEffort(id) ?? extractEmbeddedAgyEffort(label),
      supportedEfforts: embedded ? [] : [...AGY_EFFORTS],
      effortEmbedded: embedded,
    });
  }
  return out;
}

export function parseOpenCodeModelsOutput(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /\s/.test(line) || !line.includes('/')) continue;
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:@/-]+$/.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push({
      id: line,
      label: line,
      defaultEffort: null,
      supportedEfforts: [...OPENCODE_EFFORTS],
    });
  }
  return out;
}

export function parsePiModelsOutput(stdout: string): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('-') || /^no models\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    const provider = cols[0]!;
    const model = cols[1]!;
    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') continue;
    if (!/^[A-Za-z0-9._-]+$/.test(provider) || !/^[A-Za-z0-9._:@/-]+$/.test(model)) continue;
    const id = `${provider}/${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // `pi --list-models` emits: provider  model  context  max-out  thinking  images
    const thinkingCol = cols[4]?.toLowerCase();
    const supportsThinking = thinkingCol === undefined ? true : thinkingCol === 'yes';
    out.push({
      id,
      label: id,
      defaultEffort: null,
      supportedEfforts: supportsThinking ? [...PI_EFFORTS] : [],
    });
  }
  return out;
}

function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readOpenCodeDefaultModel(home: string): string | null {
  const baseDir = process.env.XDG_CONFIG_HOME?.trim()
    ? join(resolve(process.env.XDG_CONFIG_HOME.trim()), 'opencode')
    : join(home, '.config', 'opencode');
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const file = join(baseDir, name);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(file, 'utf8'))) as { model?: unknown };
      if (typeof parsed.model === 'string' && parsed.model.trim()) return parsed.model.trim();
    } catch {
      // ignore invalid config
    }
  }
  return null;
}

function piAgentDir(home: string): string {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  return override ? resolve(override) : join(home, '.pi', 'agent');
}

function readPiDefaults(home: string): { defaultModel: string | null; defaultEffort: string | null } {
  const settingsPath = join(piAgentDir(home), 'settings.json');
  if (!existsSync(settingsPath)) return { defaultModel: null, defaultEffort: null };
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
      defaultThinkingLevel?: unknown;
    };
    const provider = typeof raw.defaultProvider === 'string' ? raw.defaultProvider.trim() : '';
    const model = typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : '';
    const defaultModel = model ? (provider && !model.includes('/') ? `${provider}/${model}` : model) : null;
    const defaultEffort =
      typeof raw.defaultThinkingLevel === 'string' && raw.defaultThinkingLevel.trim()
        ? raw.defaultThinkingLevel.trim()
        : null;
    return { defaultModel, defaultEffort };
  } catch {
    return { defaultModel: null, defaultEffort: null };
  }
}

function readPiLocalModels(home: string): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  const defs = readPiDefaults(home);
  if (defs.defaultModel) {
    seen.add(defs.defaultModel);
    out.push({
      id: defs.defaultModel,
      label: `${defs.defaultModel}（当前默认）`,
      defaultEffort: defs.defaultEffort,
      supportedEfforts: [...PI_EFFORTS],
    });
  }
  const modelsPath = join(piAgentDir(home), 'models.json');
  if (!existsSync(modelsPath)) return out;
  try {
    const raw = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
      providers?: Record<string, { models?: { id?: unknown; name?: unknown; reasoning?: unknown }[] }>;
    };
    for (const [provider, cfg] of Object.entries(raw.providers ?? {})) {
      for (const m of cfg?.models ?? []) {
        const mid = typeof m?.id === 'string' ? m.id.trim() : '';
        if (!mid) continue;
        const id = mid.includes('/') ? mid : `${provider}/${mid}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const supportsThinking = m.reasoning !== false;
        out.push({
          id,
          label: typeof m.name === 'string' && m.name.trim() && m.name.trim() !== mid ? `${m.name.trim()} (${id})` : id,
          defaultEffort: null,
          supportedEfforts: supportsThinking ? [...PI_EFFORTS] : [],
        });
      }
    }
  } catch {
    // ignore invalid models.json
  }
  return out;
}

function isAuthFailureMessage(msg: string): boolean {
  return /oauth|unauthoriz|authenticat|401|refresh token|sign in again|login_expired|not logged in/i.test(msg);
}

function needsStripTypesFlag(nodeVersion = process.versions.node): boolean {
  const parts = nodeVersion.split('.').map(Number);
  const major = parts[0] ?? 22;
  const minor = parts[1] ?? 0;
  return major === 22 && minor < 18;
}

function mcpArgs(cliTsPath: string, dbPath: string): string[] {
  const prefix =
    cliTsPath.endsWith('.ts') && needsStripTypesFlag()
      ? ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']
      : [];
  return [...prefix, cliTsPath, 'mcp', '--db', dbPath];
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function numField(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function addTokenUsage(base: JobTokenUsage | null, delta: JobTokenUsage | null): JobTokenUsage | null {
  if (!base && !delta) return null;
  if (!base) return delta ? { ...delta } : null;
  if (!delta) return { ...base };
  const inputTokens = base.inputTokens + delta.inputTokens;
  const outputTokens = base.outputTokens + delta.outputTokens;
  const cacheReadTokens = (base.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0);
  const cacheWriteTokens = (base.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0);
  const totalTokens = base.totalTokens + delta.totalTokens;
  const costUsd =
    typeof base.costUsd === 'number' || typeof delta.costUsd === 'number'
      ? (base.costUsd ?? 0) + (delta.costUsd ?? 0)
      : null;
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    totalTokens,
    ...(costUsd !== null ? { costUsd } : {}),
  };
}

function applyUsageDelta(current: JobTokenUsage | null, delta: ParsedUsageDelta): JobTokenUsage {
  const next: JobTokenUsage = {
    inputTokens: delta.inputTokens,
    outputTokens: delta.outputTokens,
    ...(delta.cacheReadTokens ? { cacheReadTokens: delta.cacheReadTokens } : {}),
    ...(delta.cacheWriteTokens ? { cacheWriteTokens: delta.cacheWriteTokens } : {}),
    totalTokens: delta.totalTokens,
    ...(typeof delta.costUsd === 'number' ? { costUsd: delta.costUsd } : {}),
  };
  if (delta.mode === 'replace') return next;
  return addTokenUsage(current, next)!;
}

const MCP_TOOL_PHASE_LABELS: Record<string, string> = {
  list_topics: '正在查看已有事情列表…',
  overview: '正在浏览待整理对话…',
  search_sessions: '正在检索历史对话…',
  stats: '正在读取时长与分布统计…',
  read_session: '正在细读关键对话原话…',
  read_human_inputs: '正在细读关键对话原话…',
  upsert_topic: '正在创建或更新事情…',
  link_topics: '正在保存对话归属…',
  merge_topics: '正在整理合并事情…',
  delete_topic: '正在整理合并事情…',
  write_annotation: '正在写入对话小结…',
  write_topic_progress: '正在更新事情进展…',
  write_insight: '正在写入分析报告…',
  get_topic_detail: '正在查看事情详情…',
  list_insights: '正在查看历史报告与洞察…',
  undo_run: '正在撤销上一次写入…',
};

/** Maps any raw MCP tool name (with optional `mcp__idid__` / `idid_` / `idid.` / `idid:` prefix) to a plain human-friendly phase message. */
export function formatMcpToolPhase(rawToolName: string): string {
  const cleaned = rawToolName
    .trim()
    .replace(/^mcp__[^_]+__/, '')
    .replace(/^idid[._:/]+/, '')
    .toLowerCase();
  return MCP_TOOL_PHASE_LABELS[cleaned] ?? `正在调用工具：${cleaned || rawToolName}`;
}

function parseCodexLikeEvent(label: string, line: string): ParsedStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { phase: null };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'thread.started') return { phase: `已连接 ${label}，开始分析…` };
    if (type === 'turn.started') return { phase: '正在读取会话与事项上下文…' };
    if (type === 'turn.completed') {
      const u = obj.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const inputTokens = numField(u.input_tokens);
        const outputTokens = numField(u.output_tokens);
        const cacheReadTokens = numField(u.cached_input_tokens ?? u.cache_read_input_tokens);
        const cacheWriteTokens = numField(u.cache_creation_input_tokens ?? u.cache_write_tokens);
        const explicitTotal = numField(u.total_tokens);
        const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
        if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
          return {
            phase: null,
            usage: {
              mode: 'add',
              inputTokens,
              outputTokens,
              ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
              totalTokens,
            },
          };
        }
      }
      return { phase: null };
    }
    if (type === 'turn.failed') {
      const errObj = obj.error as Record<string, unknown> | undefined;
      const msg = String(errObj?.message ?? obj.message ?? `${label} turn failed`);
      return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg };
    }
    if (type === 'error' && typeof obj.message === 'string') {
      return { phase: `执行错误：${obj.message.slice(0, 140)}`, fatalError: obj.message };
    }
    const item = obj.item as Record<string, unknown> | undefined;
    if (item && typeof item === 'object') {
      const itemType = String(item.type ?? '');
      if (itemType === 'mcp_tool_call') {
        const tool = String(item.tool ?? item.name ?? 'idid');
        return { phase: formatMcpToolPhase(tool) };
      }
      if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        return { phase: item.text.trim().slice(0, 120) };
      }
    }
    return { phase: null };
  } catch {
    return { phase: trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 140)}…` };
  }
}

function extractClaudeUsage(obj: Record<string, unknown>): ParsedUsageDelta | undefined {
  const u = obj.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') return undefined;
  const inputTokens = numField(u.input_tokens);
  const outputTokens = numField(u.output_tokens);
  const cacheReadTokens = numField(u.cache_read_input_tokens ?? u.cached_input_tokens);
  const cacheWriteTokens = numField(u.cache_creation_input_tokens ?? u.cache_write_tokens);
  const explicitTotal = numField(u.total_tokens);
  const totalTokens =
    explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (totalTokens <= 0) return undefined;
  const costUsd = typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd) ? obj.total_cost_usd : null;
  return {
    mode: 'replace',
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    totalTokens,
    ...(costUsd !== null ? { costUsd } : {}),
  };
}

function parseClaudeEvent(line: string): ParsedStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { phase: null };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'system') return { phase: '已连接 Claude Code，开始分析…' };
    if (type === 'result') {
      const usage = extractClaudeUsage(obj);
      if (obj.is_error === true) {
        const msg =
          typeof obj.result === 'string' && obj.result.trim() ? obj.result.trim() : 'Claude Code returned an error';
        return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg, ...(usage ? { usage } : {}) };
      }
      const phase = typeof obj.result === 'string' && obj.result.trim() ? obj.result.trim().slice(0, 140) : null;
      return { phase, ...(usage ? { usage } : {}) };
    }
    if (type === 'assistant') {
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const part of content) {
        if (typeof part === 'object' && part !== null) {
          const rec = part as Record<string, unknown>;
          if (rec.type === 'tool_use' && typeof rec.name === 'string') {
            return { phase: formatMcpToolPhase(rec.name) };
          }
          if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
            const textVal = rec.text.trim();
            if (obj.is_api_error_message === true) {
              return { phase: `执行失败：${textVal.slice(0, 140)}`, fatalError: textVal };
            }
            return { phase: textVal.slice(0, 120) };
          }
        }
      }
    }
    return { phase: null };
  } catch {
    return { phase: trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 140)}…` };
  }
}

function parseAgyEvent(line: string): ParsedStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { phase: null };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const event = String(obj.event ?? '');
    if (event === 'init') return { phase: '已连接 Antigravity CLI，开始分析…' };
    if (event === 'step_update') {
      const step = obj.step_update as Record<string, unknown> | undefined;
      if (step && typeof step === 'object') {
        const stepType = String(step.step_type ?? '');
        if (stepType === 'tool' && step.state === 'ACTIVE') {
          const info = step.tool_info as Record<string, unknown> | undefined;
          const params = info?.parameters as Record<string, unknown> | undefined;
          if (step.tool_name === 'call_mcp_tool' && typeof params?.ToolName === 'string') {
            return { phase: formatMcpToolPhase(params.ToolName) };
          }
          if (typeof step.tool_name === 'string') {
            return { phase: formatMcpToolPhase(step.tool_name) };
          }
        }
        if (stepType === 'agent_response' && step.state === 'DONE' && typeof step.text_delta === 'string') {
          const t = step.text_delta.trim();
          if (t) return { phase: t.slice(0, 120) };
        }
      }
      return { phase: null };
    }
    if (event === 'result') {
      const res = obj.result as Record<string, unknown> | undefined;
      if (res && typeof res === 'object') {
        const u = res.usage as Record<string, unknown> | undefined;
        let usage: ParsedUsageDelta | undefined;
        if (u && typeof u === 'object') {
          const inputTokens = numField(u.input_tokens);
          const outputTokens = numField(u.output_tokens);
          const cacheReadTokens = numField(u.cache_read_tokens ?? u.cached_input_tokens);
          const cacheWriteTokens = numField(u.cache_write_tokens);
          const explicitTotal = numField(u.total_tokens);
          const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
          if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
            usage = {
              mode: 'replace',
              inputTokens,
              outputTokens,
              ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
              totalTokens,
            };
          }
        }
        const status = String(res.status ?? '');
        if (status && status !== 'SUCCESS') {
          const msg = String(res.error ?? res.response ?? `Antigravity ended with ${status}`);
          return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg, ...(usage ? { usage } : {}) };
        }
        if (typeof res.response === 'string' && res.response.trim()) {
          return { phase: res.response.trim().slice(0, 140), ...(usage ? { usage } : {}) };
        }
        return { phase: null, ...(usage ? { usage } : {}) };
      }
      return { phase: null };
    }
    if (event === 'error' && typeof obj.error === 'string') {
      return { phase: `执行失败：${obj.error.slice(0, 140)}`, fatalError: obj.error };
    }
    return { phase: null };
  } catch {
    if (/^error:/i.test(trimmed)) return { phase: trimmed.slice(0, 140), fatalError: trimmed };
    return { phase: trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 140)}…` };
  }
}

function parseOpenCodeEvent(line: string): ParsedStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { phase: null };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    const part = obj.part as Record<string, unknown> | undefined;

    if (type === 'step_start') return { phase: '正在读取会话与事项上下文…' };
    if (type === 'tool_use') {
      const tool = String(part?.tool ?? obj.tool ?? obj.name ?? 'idid');
      return { phase: formatMcpToolPhase(tool) };
    }
    if (type === 'text') {
      const txt = typeof part?.text === 'string' ? part.text.trim() : typeof obj.text === 'string' ? obj.text.trim() : '';
      return { phase: txt ? txt.slice(0, 120) : null };
    }
    if (type === 'step_finish') {
      const tok = (part?.tokens ?? obj.tokens) as Record<string, unknown> | undefined;
      if (tok && typeof tok === 'object') {
        const cache = tok.cache as Record<string, unknown> | undefined;
        const inputTokens = numField(tok.input);
        const outputTokens = numField(tok.output) + numField(tok.reasoning);
        const cacheReadTokens = numField(cache?.read);
        const cacheWriteTokens = numField(cache?.write);
        const explicitTotal = numField(tok.total);
        const totalTokens =
          explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        const rawCost = part?.cost ?? obj.cost;
        const costUsd = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
        if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
          return {
            phase: null,
            usage: {
              mode: 'add',
              inputTokens,
              outputTokens,
              ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
              totalTokens,
              ...(costUsd !== null ? { costUsd } : {}),
            },
          };
        }
      }
      return { phase: null };
    }
    if (type === 'error') {
      const errObj = obj.error as Record<string, unknown> | undefined;
      const errData = errObj?.data as Record<string, unknown> | undefined;
      const msg = String(
        errData?.message ?? errObj?.message ?? errObj?.name ?? obj.message ?? 'OpenCode returned an error',
      );
      return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg };
    }
    return { phase: null };
  } catch {
    return { phase: trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 140)}…` };
  }
}

function parsePiEvent(line: string): ParsedStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { phase: null };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'session' || type === 'agent_start') return { phase: '已连接 Pi CLI，开始分析…' };
    if (type === 'turn_start') return { phase: '正在读取会话与事项上下文…' };
    if (type === 'tool_execution_start') {
      const tool = String(obj.toolName ?? obj.tool ?? 'idid');
      return { phase: formatMcpToolPhase(tool) };
    }
    if (type === 'message_end') {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (!msg || msg.role !== 'assistant') return { phase: null };
      let usage: ParsedUsageDelta | undefined;
      const u = msg.usage as Record<string, unknown> | undefined;
      if (u && typeof u === 'object') {
        const inputTokens = numField(u.input ?? u.inputTokens);
        const outputTokens = numField(u.output ?? u.outputTokens);
        const cacheReadTokens = numField(u.cacheRead ?? u.cache_read);
        const cacheWriteTokens = numField(u.cacheWrite ?? u.cache_write);
        const explicitTotal = numField(u.totalTokens ?? u.total);
        const totalTokens =
          explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
        const costObj = u.cost as Record<string, unknown> | number | undefined;
        const rawCost = typeof costObj === 'number' ? costObj : costObj?.total;
        const costUsd = typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
        if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
          usage = {
            mode: 'add',
            inputTokens,
            outputTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
            totalTokens,
            ...(costUsd !== null ? { costUsd } : {}),
          };
        }
      }
      const stopReason = String(msg.stopReason ?? '');
      if (stopReason === 'error' || stopReason === 'aborted') {
        const errMsg =
          typeof msg.errorMessage === 'string' && msg.errorMessage.trim()
            ? msg.errorMessage.trim()
            : `Pi run ended with ${stopReason}`;
        return { phase: `执行失败：${errMsg.slice(0, 140)}`, fatalError: errMsg, ...(usage ? { usage } : {}) };
      }
      let textSnippet: string | null = null;
      if (typeof msg.content === 'string' && msg.content.trim()) {
        textSnippet = msg.content.trim().slice(0, 120);
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (typeof part === 'object' && part !== null) {
            const rec = part as Record<string, unknown>;
            if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
              textSnippet = rec.text.trim().slice(0, 120);
              break;
            }
          }
        }
      }
      return { phase: textSnippet, ...(usage ? { usage } : {}) };
    }
    if (type === 'auto_retry_end' && obj.success === false) {
      const errMsg = String(obj.finalError ?? 'Pi auto-retry failed');
      return { phase: `执行失败：${errMsg.slice(0, 140)}`, fatalError: errMsg };
    }
    if (type === 'agent_settled' && obj.aborted === true) {
      return { phase: '执行失败：Pi run aborted', fatalError: 'Pi run aborted' };
    }
    if (type === 'error') {
      const errMsg = String(obj.message ?? obj.error ?? 'Pi returned an error');
      return { phase: `执行失败：${errMsg.slice(0, 140)}`, fatalError: errMsg };
    }
    return { phase: null };
  } catch {
    return { phase: trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 140)}…` };
  }
}

function parseDshEvent(line: string): ParsedStreamEvent {
  const trimmed = line.trim();
  if (!trimmed) return { phase: null };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'session') return { phase: '已连接 DeepSeek Harness，开始分析…' };
    if (type === 'status') {
      const phase = String(obj.phase ?? '');
      if (phase === 'turn_start') return { phase: '正在读取会话与事项上下文…' };
      if (phase === 'step_end') {
        const u = obj.usage as Record<string, unknown> | undefined;
        if (u && typeof u === 'object') {
          const inputTokens = numField(u.inputTokens ?? u.input_tokens);
          const outputTokens = numField(u.outputTokens ?? u.output_tokens);
          const cacheReadTokens = numField(u.cacheReadTokens ?? u.cache_read_tokens);
          const cacheWriteTokens = numField(u.cacheWriteTokens ?? u.cache_write_tokens);
          const explicitTotal = numField(u.totalTokens ?? u.total_tokens);
          const totalTokens =
            explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
          if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
            return {
              phase: null,
              usage: {
                mode: 'add',
                inputTokens,
                outputTokens,
                ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
                ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
                totalTokens,
              },
            };
          }
        }
        return { phase: null };
      }
      if (phase === 'turn_end') {
        const reason = obj.reason as Record<string, unknown> | undefined;
        const kind = String(reason?.kind ?? '');
        if (kind === 'error') {
          const errObj = reason?.error as Record<string, unknown> | undefined;
          const msg = String(errObj?.message ?? errObj?.code ?? 'DSH turn failed');
          return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg };
        }
        if (kind === 'cancelled' || kind === 'canceled' || kind === 'aborted') {
          return { phase: '执行失败：DSH turn cancelled', fatalError: 'DSH turn cancelled' };
        }
      }
      return { phase: null };
    }
    if (type === 'tool_call') {
      const tool = String(obj.tool ?? obj.name ?? 'idid');
      return { phase: formatMcpToolPhase(tool) };
    }
    if (type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
      return { phase: obj.text.trim().slice(0, 120) };
    }
    if (type === 'final') {
      const reason = obj.reason as Record<string, unknown> | undefined;
      if (reason?.kind === 'error') {
        const errObj = reason.error as Record<string, unknown> | undefined;
        const msg = String(errObj?.message ?? errObj?.code ?? 'DSH run failed');
        return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg };
      }
      const txt = typeof obj.text === 'string' ? obj.text.trim() : '';
      return { phase: txt ? txt.slice(0, 140) : null };
    }
    if (type === 'error') {
      const msg = String(obj.message ?? obj.error ?? 'DSH returned an error');
      return { phase: `执行失败：${msg.slice(0, 140)}`, fatalError: msg };
    }
    return { phase: null };
  } catch {
    return { phase: trimmed.length <= 140 ? trimmed : `${trimmed.slice(0, 140)}…` };
  }
}

/** Public stream-event parser helper for tests and diagnostics. */
export function parseCliStreamEvent(cli: CliRunnerId, line: string): ParsedStreamEvent {
  if (cli === 'claude') return parseClaudeEvent(line);
  if (cli === 'agy') return parseAgyEvent(line);
  if (cli === 'opencode') return parseOpenCodeEvent(line);
  if (cli === 'pi') return parsePiEvent(line);
  if (cli === 'dsh') return parseDshEvent(line);
  return parseCodexLikeEvent('Codex', line);
}

const cliHelpCache = new Map<string, string | null>();
function cliSupportsFlag(binaryPath: string, helpArgs: string[], flag: string, fallbackWhenUnavailable = true): boolean {
  const key = `${binaryPath}\0${helpArgs.join(' ')}`;
  let helpText = cliHelpCache.get(key);
  if (helpText === undefined) {
    try {
      const target = resolveSpawnTarget(binaryPath, helpArgs);
      const res = spawnSync(target.cmd, target.args, {
        encoding: 'utf8',
        env: envWithBinaryDir(binaryPath),
        timeout: 5000,
        shell: target.shell,
        windowsHide: true,
      });
      helpText = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    } catch {
      helpText = null;
    }
    cliHelpCache.set(key, helpText);
  }
  return helpText === null ? fallbackWhenUnavailable : helpText.includes(flag);
}

function claudeSupportsFlag(binaryPath: string, flag: string): boolean {
  return cliSupportsFlag(binaryPath, ['--help'], flag, true);
}

function opencodeRunSupportsFlag(binaryPath: string, flag: string): boolean {
  return cliSupportsFlag(binaryPath, ['run', '--help'], flag, false);
}

function piSupportsFlag(binaryPath: string, flag: string): boolean {
  return cliSupportsFlag(binaryPath, ['--help'], flag, false);
}

function ensureAgyIdidMcp(binaryPath: string, nodeBin: string, argsForMcp: string[], home: string): void {
  const mcpConfigPath = join(home, '.gemini', 'config', 'mcp_config.json');
  if (existsSync(mcpConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(mcpConfigPath, 'utf8')) as {
        mcpServers?: Record<string, { command?: string; args?: string[]; disabled?: boolean }>;
      };
      const existing = parsed.mcpServers?.idid;
      if (
        existing &&
        !existing.disabled &&
        existing.command === nodeBin &&
        JSON.stringify(existing.args ?? []) === JSON.stringify(argsForMcp)
      ) {
        return;
      }
    } catch {
      // fall through to agy mcp add
    }
  }
  const target = resolveSpawnTarget(binaryPath, ['mcp', 'add', 'idid', '--', nodeBin, ...argsForMcp]);
  const done = spawnSync(target.cmd, target.args, {
    encoding: 'utf8',
    env: envWithBinaryDir(binaryPath),
    stdio: ['ignore', 'ignore', 'pipe'],
    shell: target.shell,
    windowsHide: true,
  });
  if (done.status !== 0) {
    throw new InputError(`无法为 agy 自动挂载 idid MCP：${done.stderr.trim() || `exit ${done.status}`}`);
  }
}

function readAgyDefaultModel(home: string): string | null {
  const settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  if (!existsSync(settingsPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as { model?: string };
    return typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Declarative registry of supported local agent CLIs.
 * Adding future runners (opencode, pi, dsh, ...) only requires adding an entry here.
 */
const RUNNER_SPECS: readonly RunnerSpec[] = [
  {
    id: 'codex',
    name: 'Codex CLI',
    binaries: ['codex'],
    loginCommand: 'codex login',
    effortSupported: true,
    allowCustomModel: true,
    inspectDefaults(home) {
      const configPath = join(codexHomeDir(home), 'config.toml');
      const cfgModel = parseTomlTopString(configPath, 'model');
      const cfgEffort = parseTomlTopString(configPath, 'model_reasoning_effort');
      return {
        defaultModel: cfgModel,
        defaultModelLabel: cfgModel ?? 'Codex 默认模型',
        defaultEffort: cfgEffort,
      };
    },
    listLocalModels(home) {
      const codexDir = codexHomeDir(home);
      const configPath = join(codexDir, 'config.toml');
      const models = readModelsCache(join(codexDir, 'models_cache.json'));
      const cfgModel = parseTomlTopString(configPath, 'model');
      if (cfgModel && !models.some((m) => m.id === cfgModel)) {
        models.unshift({
          id: cfgModel,
          label: `${cfgModel}（~/.codex/config.toml）`,
          defaultEffort: parseTomlTopString(configPath, 'model_reasoning_effort'),
          supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        });
      }
      return models;
    },
    buildSpawn(ctx) {
      const argsForMcp = mcpArgs(ctx.cliTsPath, ctx.dbPath);
      const tomlArgs = `[${argsForMcp.map(tomlString).join(',')}]`;
      const configPath = join(codexHomeDir(ctx.home), 'config.toml');
      const otherMcps = listOtherCodexMcpServers(configPath);
      const args = [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '--json',
        '-c',
        'approval_policy="never"',
        ...otherMcps.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
        '-c',
        `mcp_servers.idid.command=${tomlString(process.execPath)}`,
        '-c',
        `mcp_servers.idid.args=${tomlArgs}`,
        '-c',
        'mcp_servers.idid.enabled=true',
        '-c',
        'mcp_servers.idid.startup_timeout_sec=20',
        '-c',
        'mcp_servers.idid.tool_timeout_sec=120',
      ];
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.effort) args.push('-c', `model_reasoning_effort=${tomlString(ctx.effort)}`);
      args.push('-');
      return { cmd: ctx.binaryPath, args, stdinText: ctx.prompt, cleanupFiles: [], cwd: ctx.repoDir };
    },
    parseEvent: (line) => parseCodexLikeEvent('Codex', line),
  },
  {
    id: 'agy',
    name: 'Antigravity CLI',
    binaries: ['agy'],
    loginCommand: 'agy login',
    effortSupported: true,
    allowCustomModel: true,
    inspectDefaults(home) {
      const model = readAgyDefaultModel(home);
      return {
        defaultModel: model,
        defaultModelLabel: model ?? 'Antigravity 默认模型',
        defaultEffort: extractEmbeddedAgyEffort(model),
      };
    },
    listLocalModels(home) {
      // Instant seed list shown before async `agy models` resolves
      const def = readAgyDefaultModel(home);
      const seed: ModelOption[] = [
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)', defaultEffort: 'low', supportedEfforts: [], effortEmbedded: true },
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', defaultEffort: 'medium', supportedEfforts: [], effortEmbedded: true },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', defaultEffort: 'high', supportedEfforts: [], effortEmbedded: true },
        { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', defaultEffort: 'xhigh', supportedEfforts: [], effortEmbedded: true },
        { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)', defaultEffort: 'medium', supportedEfforts: [], effortEmbedded: true },
        { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)', defaultEffort: 'medium', supportedEfforts: [], effortEmbedded: true },
      ];
      if (def && !seed.some((m) => m.id === def || m.label === def)) {
        const embedded = hasEmbeddedAgyEffort(def);
        seed.unshift({
          id: def,
          label: def,
          defaultEffort: extractEmbeddedAgyEffort(def),
          supportedEfforts: embedded ? [] : [...AGY_EFFORTS],
          effortEmbedded: embedded,
        });
      }
      return seed;
    },
    listAsyncModels: () => ({ args: ['models'], parse: parseAgyModelsOutput }),
    buildSpawn(ctx) {
      const argsForMcp = mcpArgs(ctx.cliTsPath, ctx.dbPath);
      if (ctx.allowSideEffects) {
        ensureAgyIdidMcp(ctx.binaryPath, process.execPath, argsForMcp, ctx.home);
      }
      const args = [
        '--output-format',
        'stream-json',
        '--disable-slash-commands',
        '--dangerously-skip-permissions',
      ];
      if (ctx.model) args.push('--model', ctx.model);
      // Avoid passing conflicting --effort when the chosen/effective agy model already embeds a tier suffix.
      const effectiveModel = ctx.model ?? ctx.defaultModel;
      if (ctx.effort && !hasEmbeddedAgyEffort(effectiveModel)) {
        args.push('--effort', ctx.effort);
      }
      // agy requires prompt as the value of -p
      args.push('-p', ctx.prompt);
      return { cmd: ctx.binaryPath, args, stdinText: null, cleanupFiles: [], cwd: ctx.repoDir };
    },
    parseEvent: parseAgyEvent,
  },
  {
    id: 'claude',
    name: 'Claude Code CLI',
    binaries: ['claude'],
    loginCommand: 'claude login',
    effortSupported: true,
    allowCustomModel: true,
    inspectDefaults(home) {
      const settingsPath = join(home, '.claude', 'settings.json');
      let model: string | null = null;
      let effort: string | null = null;
      if (existsSync(settingsPath)) {
        try {
          const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as { model?: string; effortLevel?: string };
          if (typeof raw.model === 'string' && raw.model.trim()) model = raw.model.trim();
          if (typeof raw.effortLevel === 'string' && raw.effortLevel.trim()) effort = raw.effortLevel.trim();
        } catch {
          // ignore
        }
      }
      return {
        defaultModel: model,
        defaultModelLabel: model ?? 'Claude 默认模型',
        defaultEffort: effort,
      };
    },
    listLocalModels(home) {
      const defs = this.inspectDefaults(home);
      const list: ModelOption[] = [
        { id: 'haiku', label: 'haiku（轻量极速）', defaultEffort: defs.defaultEffort, supportedEfforts: [...CLAUDE_EFFORTS] },
        { id: 'sonnet', label: 'sonnet（均衡）', defaultEffort: defs.defaultEffort, supportedEfforts: [...CLAUDE_EFFORTS] },
        { id: 'opus', label: 'opus（高推理）', defaultEffort: defs.defaultEffort, supportedEfforts: [...CLAUDE_EFFORTS] },
      ];
      if (defs.defaultModel && !list.some((m) => m.id === defs.defaultModel)) {
        list.unshift({
          id: defs.defaultModel,
          label: `${defs.defaultModel}（当前默认）`,
          defaultEffort: defs.defaultEffort,
          supportedEfforts: [...CLAUDE_EFFORTS],
        });
      }
      return list;
    },
    buildSpawn(ctx) {
      const argsForMcp = mcpArgs(ctx.cliTsPath, ctx.dbPath);
      const tmpMcpFile = join(tmpdir(), `idid-mcp-${ctx.jobId}.json`);
      writeFileSync(
        tmpMcpFile,
        JSON.stringify({ mcpServers: { idid: { command: process.execPath, args: argsForMcp } } }),
        { mode: 0o600 },
      );
      const args = ['-p'];
      if (!ctx.allowSideEffects || claudeSupportsFlag(ctx.binaryPath, '--no-session-persistence')) {
        args.push('--no-session-persistence');
      }
      args.push(
        '--strict-mcp-config',
        '--mcp-config',
        tmpMcpFile,
        '--allowedTools',
        'mcp__idid__*',
        '--output-format',
        'stream-json',
        '--verbose',
      );
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.effort && (!ctx.allowSideEffects || claudeSupportsFlag(ctx.binaryPath, '--effort'))) {
        args.push('--effort', ctx.effort);
      }
      return { cmd: ctx.binaryPath, args, stdinText: ctx.prompt, cleanupFiles: [tmpMcpFile], cwd: ctx.repoDir };
    },
    parseEvent: parseClaudeEvent,
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    binaries: ['opencode'],
    loginCommand: 'opencode auth login',
    effortSupported: true,
    allowCustomModel: true,
    inspectDefaults(home) {
      const model = readOpenCodeDefaultModel(home);
      return {
        defaultModel: model,
        defaultModelLabel: model ?? 'OpenCode 默认模型',
        defaultEffort: null,
      };
    },
    listLocalModels(home) {
      const def = readOpenCodeDefaultModel(home);
      if (!def) return [];
      return [
        {
          id: def,
          label: `${def}（当前默认）`,
          defaultEffort: null,
          supportedEfforts: [...OPENCODE_EFFORTS],
        },
      ];
    },
    listAsyncModels: () => ({ args: ['models'], parse: parseOpenCodeModelsOutput }),
    buildSpawn(ctx) {
      const argsForMcp = mcpArgs(ctx.cliTsPath, ctx.dbPath);
      const inlineConfig = JSON.stringify({
        mcp: {
          idid: {
            type: 'local',
            command: [process.execPath, ...argsForMcp],
            enabled: true,
          },
        },
      });
      const args = ['run', '--format', 'json'];
      if (!ctx.allowSideEffects) {
        args.push('--auto', '--pure');
      } else {
        // OpenCode 1.19.6+ added `--auto`; older 1.15.x uses `--dangerously-skip-permissions`.
        if (opencodeRunSupportsFlag(ctx.binaryPath, '--auto')) {
          args.push('--auto');
        } else if (opencodeRunSupportsFlag(ctx.binaryPath, '--dangerously-skip-permissions')) {
          args.push('--dangerously-skip-permissions');
        }
        if (opencodeRunSupportsFlag(ctx.binaryPath, '--pure')) {
          args.push('--pure');
        }
      }
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.effort) args.push('--variant', ctx.effort);
      return {
        cmd: ctx.binaryPath,
        args,
        stdinText: ctx.prompt,
        cleanupFiles: [],
        env: { OPENCODE_CONFIG_CONTENT: inlineConfig },
        cwd: ctx.repoDir,
      };
    },
    parseEvent: parseOpenCodeEvent,
  },
  {
    id: 'pi',
    name: 'Pi CLI',
    binaries: ['pi'],
    loginCommand: 'pi auth login',
    effortSupported: true,
    allowCustomModel: true,
    inspectDefaults(home) {
      const defs = readPiDefaults(home);
      return {
        defaultModel: defs.defaultModel,
        defaultModelLabel: defs.defaultModel ?? 'Pi 默认模型',
        defaultEffort: defs.defaultEffort,
      };
    },
    listLocalModels(home) {
      return readPiLocalModels(home);
    },
    listAsyncModels: () => ({ args: ['--list-models'], parse: parsePiModelsOutput }),
    buildSpawn(ctx) {
      const argsForMcp = mcpArgs(ctx.cliTsPath, ctx.dbPath);
      const tmpWorkDir = join(tmpdir(), `idid-pi-${ctx.jobId}`);
      const piDir = join(tmpWorkDir, '.pi');
      mkdirSync(piDir, { recursive: true });
      writeFileSync(
        join(piDir, 'mcp.json'),
        JSON.stringify(
          {
            mcpServers: {
              idid: {
                command: process.execPath,
                args: argsForMcp,
                exposure: 'direct',
                timeout: 120,
              },
            },
            autoEnableCodemode: false,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      // Probe modern `@earendil-works/pi-coding-agent` native MCP flags; fall back safely on legacy Pi.
      const hasApprove = !ctx.allowSideEffects || piSupportsFlag(ctx.binaryPath, '--approve');
      const hasNoExtensions = !ctx.allowSideEffects || piSupportsFlag(ctx.binaryPath, '--no-extensions');
      const hasNoSkills = !ctx.allowSideEffects || piSupportsFlag(ctx.binaryPath, '--no-skills');
      const hasNoContext = !ctx.allowSideEffects || piSupportsFlag(ctx.binaryPath, '--no-context-files');
      const hasTools = !ctx.allowSideEffects || piSupportsFlag(ctx.binaryPath, '--tools');

      const args = ['-p', '--mode', 'json', '--no-session'];
      if (hasApprove) args.push('--approve');
      // Isolate from broken user extensions in `~/.pi/agent/extensions/` while keeping Pi's built-in MCP loader.
      if (hasApprove && hasNoExtensions) args.push('--no-extensions', '-e', 'builtin:mcp');
      if (hasNoSkills) args.push('--no-skills');
      if (hasNoContext) args.push('--no-context-files');
      if (hasApprove && hasTools) args.push('--tools', 'mcp__idid__*');
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.effort) args.push('--thinking', ctx.effort);
      return {
        cmd: ctx.binaryPath,
        args,
        stdinText: ctx.prompt,
        cleanupFiles: [],
        cleanupDirs: [tmpWorkDir],
        cwd: tmpWorkDir,
      };
    },
    parseEvent: parsePiEvent,
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    binaries: ['dsh'],
    loginCommand: 'export DEEPSEEK_API_KEY=...',
    effortSupported: false,
    allowCustomModel: false,
    inspectDefaults() {
      return {
        defaultModel: null,
        defaultModelLabel: 'DSH headless 配置（需 DEEPSEEK_API_KEY 或 .env）',
        defaultEffort: null,
      };
    },
    listLocalModels() {
      return [];
    },
    buildSpawn(ctx) {
      const argsForMcp = mcpArgs(ctx.cliTsPath, ctx.dbPath);
      const tmpPatchFile = join(tmpdir(), `idid-dsh-patch-${ctx.jobId}.yml`);
      const patchYaml = [
        '- insert:',
        '    - id: mcp-idid',
        '      name: "@deepseek-ai/dsh-mcp-client"',
        '      config:',
        '        serverName: "idid"',
        '        transport: "stdio"',
        `        command: ${JSON.stringify(process.execPath)}`,
        `        args: ${JSON.stringify(argsForMcp)}`,
        '        toolCallTimeoutMs: 120000',
        '        startupTimeoutMs: 20000',
        '        failOnStartupError: true',
        '        toolLoading: "eager"',
        '',
      ].join('\n');
      writeFileSync(tmpPatchFile, patchYaml, { mode: 0o600 });
      const args = [
        '--profile',
        'headless',
        '--patch',
        tmpPatchFile,
        '--json',
        '--approval-policy',
        'never',
        '-',
      ];
      return {
        cmd: ctx.binaryPath,
        args,
        stdinText: ctx.prompt,
        cleanupFiles: [tmpPatchFile],
        cwd: ctx.repoDir,
      };
    },
    parseEvent: parseDshEvent,
  },
];

const SPEC_BY_ID = new Map<CliRunnerId, RunnerSpec>(RUNNER_SPECS.map((s) => [s.id, s]));

export function detectCliRunners(opts: { envPath?: string; home?: string } = {}): DetectedRunner[] {
  const home = opts.home ?? homedir();
  let envPath = opts.envPath ?? process.env.PATH ?? '';
  if (opts.envPath === undefined && process.platform === 'win32') {
    const regPath = readWindowsRegistryPath(process.env);
    if (regPath) {
      envPath = envPath ? `${envPath};${regPath}` : regPath;
    }
  }

  return RUNNER_SPECS.map((spec): DetectedRunner => {
    const binPath = findAnyBinary(spec.binaries, envPath, home);
    const defaults = spec.inspectDefaults(home);
    return {
      id: spec.id,
      name: spec.name,
      installed: binPath !== null,
      path: binPath,
      status: binPath !== null ? 'installed' : 'not_installed',
      statusNote: binPath !== null ? '已安装' : `未检测到 ${spec.binaries[0]} 可执行文件`,
      loginCommand: spec.loginCommand,
      defaultModel: defaults.defaultModel,
      defaultModelLabel: defaults.defaultModelLabel,
      defaultEffort: defaults.defaultEffort,
      effortSupported: spec.effortSupported,
      allowCustomModel: spec.allowCustomModel,
    };
  }).sort((a, b) => Number(b.installed) - Number(a.installed));
}

export function resolveRunner(preferred: CliRunnerKind, detected: DetectedRunner[]): DetectedRunner | null {
  if (preferred !== 'auto') {
    const picked = detected.find((r) => r.id === preferred);
    return picked && picked.installed ? picked : null;
  }
  return detected.find((r) => r.installed) ?? null;
}

function summarizeChanges(
  db: DatabaseSync,
  beforeRunIds: Set<string>,
  beforeTopicIds: Set<string>,
  pluginId: string,
  pluginName: string,
  provenanceEngine: string,
  claimedRunIds: Set<string>,
  tokenUsage: JobTokenUsage | null,
  topicIdFilter?: string,
): { runIds: string[]; createdTopicIds: string[]; summary: JobSummary } {
  const allowedAnalyzers = allowedAnalyzersForPlugin(pluginId);
  const candidates = all<{ id: string; analyzer: string }>(
    db,
    'SELECT id, analyzer FROM runs ORDER BY created_at ASC, rowid ASC',
  ).filter((r) => !beforeRunIds.has(r.id) && !claimedRunIds.has(r.id));

  const filtered = candidates.filter((r) => {
    if (allowedAnalyzers && !allowedAnalyzers.has(r.analyzer)) return false;
    if (pluginId === 'topic-progress' && topicIdFilter) {
      const hit = all<{ c: number }>(
        db,
        `SELECT COUNT(*) AS c FROM insights WHERE run_id = ? AND json_extract(basis, '$.topicId') = ?`,
        r.id,
        topicIdFilter,
      )[0];
      if (!hit || Number(hit.c) === 0) return false;
    }
    return true;
  });

  const runIds = filtered.map((r) => r.id);
  for (const rid of runIds) claimedRunIds.add(rid);

  // Stamp exact CLI runner + model + effort into runs.engine for provenance and persist real tokenUsage if reported.
  if (runIds.length > 0) {
    const placeholders = runIds.map(() => '?').join(',');
    db.prepare(`UPDATE runs SET engine = ? WHERE id IN (${placeholders})`).run(provenanceEngine, ...runIds);
    if (tokenUsage && tokenUsage.totalTokens > 0) {
      for (const rid of runIds) {
        setRunMeta(db, rid, { tokenUsage });
      }
    }
  }

  const createdTopicIds = pluginMayCreateTopics(pluginId)
    ? all<{ id: string }>(db, "SELECT id FROM topics WHERE source <> 'user'")
        .filter((t) => !beforeTopicIds.has(t.id))
        .map((t) => t.id)
    : [];

  return {
    runIds,
    createdTopicIds,
    summary: buildJobSummary(db, runIds, createdTopicIds, pluginName),
  };
}

function buildJobSummary(
  db: DatabaseSync,
  runIds: string[],
  createdTopicIds: string[],
  pluginName: string,
): JobSummary {
  let linksAdded = 0;
  let annotationsAdded = 0;
  let insightsAdded = 0;
  let progressAdded = 0;
  let mergesDone = 0;
  let deletesDone = 0;
  let updatesDone = 0;
  if (runIds.length > 0) {
    const placeholders = runIds.map(() => '?').join(',');
    linksAdded = Number(
      all<{ c: number }>(db, `SELECT COUNT(*) AS c FROM topic_links WHERE run_id IN (${placeholders})`, ...runIds)[0]
        ?.c ?? 0,
    );
    annotationsAdded = Number(
      all<{ c: number }>(db, `SELECT COUNT(*) AS c FROM annotations WHERE run_id IN (${placeholders})`, ...runIds)[0]
        ?.c ?? 0,
    );
    insightsAdded = Number(
      all<{ c: number }>(
        db,
        `SELECT COUNT(*) AS c FROM insights WHERE run_id IN (${placeholders}) AND kind <> 'topic-progress'`,
        ...runIds,
      )[0]?.c ?? 0,
    );
    progressAdded = Number(
      all<{ c: number }>(
        db,
        `SELECT COUNT(*) AS c FROM insights WHERE run_id IN (${placeholders}) AND kind = 'topic-progress'`,
        ...runIds,
      )[0]?.c ?? 0,
    );
    mergesDone = Number(
      all<{ c: number }>(
        db,
        `SELECT COUNT(*) AS c FROM runs WHERE id IN (${placeholders}) AND analyzer = 'topic-merge'`,
        ...runIds,
      )[0]?.c ?? 0,
    );
    deletesDone = Number(
      all<{ c: number }>(
        db,
        `SELECT COUNT(*) AS c FROM runs WHERE id IN (${placeholders}) AND analyzer = 'topic-delete'`,
        ...runIds,
      )[0]?.c ?? 0,
    );
    updatesDone = Number(
      all<{ c: number }>(
        db,
        `SELECT COUNT(*) AS c FROM runs WHERE id IN (${placeholders}) AND analyzer = 'topic-update'`,
        ...runIds,
      )[0]?.c ?? 0,
    );
  }

  const parts: string[] = [];
  if (mergesDone > 0) parts.push(`合并 ${mergesDone} 组事项`);
  if (deletesDone > 0) parts.push(`清理 ${deletesDone} 个空壳/噪点事项`);
  if (updatesDone > 0) parts.push(`调整 ${updatesDone} 个事项`);
  if (createdTopicIds.length > 0) parts.push(`新建 ${createdTopicIds.length} 个事项`);
  if (linksAdded > 0) parts.push(`关联 ${linksAdded} 条会话`);
  if (annotationsAdded > 0) parts.push(`补充 ${annotationsAdded} 条小结/状态`);
  if (progressAdded > 0) parts.push(`更新 ${progressAdded} 份进展总结`);
  if (insightsAdded > 0) parts.push(`生成 ${insightsAdded} 份报告`);

  const message =
    parts.length > 0
      ? `已完成「${pluginName}」：${parts.join('、')}`
      : `已完成「${pluginName}」，当前没有需要新写入的变更`;

  return {
    topicsCreated: createdTopicIds.length,
    linksAdded,
    annotationsAdded,
    insightsAdded: insightsAdded + progressAdded,
    message,
  };
}

export function resolveJobDisplayName(
  pluginId: string,
  fallbackName: string,
  opts: { from?: string; to?: string; lang?: 'zh' | 'en'; topicName?: string } = {},
): string {
  const isEn = opts.lang === 'en';
  if (pluginId === 'weekly-report') {
    const kind = resolveReportKind(opts.from, opts.to);
    if (kind === 'daily') return isEn ? 'Daily Report' : '生成日报';
    if (kind === 'monthly') return isEn ? 'Monthly Report' : '生成月报';
    if (kind === 'yearly') return isEn ? 'Annual Report' : '生成年报';
    return isEn ? 'Weekly Report' : '生成周报';
  }
  if (pluginId === 'topic-progress') {
    const name = opts.topicName?.trim();
    if (name) return isEn ? `Refresh "${name}"` : `更新「${name}」进展`;
    return isEn ? 'Refresh Topic Progress' : '更新事情进展';
  }
  switch (pluginId) {
    case 'auto-classify':
      return isEn ? 'Classify New' : '归类新对话';
    case 'daily-plan':
      return isEn ? 'Daily Plan' : '生成今日计划';
    case 'topic-consolidate':
      return isEn ? 'Reorganize Topics' : '整理全部事情';
    case 'self-mirror':
      return isEn ? 'Collaboration Review' : '协作习惯复盘';
    case 'insight-double-loop':
      return isEn ? 'Habits & Rules Review' : '复盘习惯与规则';
    case 'insight-drucker':
      return isEn ? 'Time & Focus Review' : '复盘时间与投入';
    case 'insight-munger':
      return isEn ? 'Decisions & Trade-offs Review' : '复盘决策与取舍';
    case 'insight-aar':
      return isEn ? 'Blockers & Habits Review' : '复盘卡点与作息';
    case 'idid':
      return isEn ? 'Review Assistant' : '通用回顾助手';
    default:
      return fallbackName;
  }
}

/**
 * Safety ceiling for the pre-packed per-batch session list embedded in auto-classify prompts.
 * Keeps total prompt argv (skill + note + batch list) safely below Windows CreateProcess's 32KB limit
 * for CLI runners like `agy -p`.
 */
export const MAX_AUTO_CLASSIFY_BATCH_BRIEFING_CHARS = 18_000;

export interface AutoClassifyBatchBriefing {
  markdown: string;
  sessionIds: string[];
  count: number;
}

function stripPromptWrappers(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/gi, ' ')
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/… \[\+\d+ chars\]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

function trimText(text: string | null, maxLen: number): string | null {
  if (!text || maxLen <= 0) return null;
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

/**
 * Builds a compact, deterministic Markdown briefing for an exact slice of pending
 * auto-classify session IDs so the model can classify them directly without calling `overview`.
 */
export function buildAutoClassifyBatchBriefing(
  db: DatabaseSync,
  opts: {
    sessionIds: string[];
    timezone?: string;
    scopeConfig?: ScopeConfig;
    lang?: 'zh' | 'en';
    maxChars?: number;
  },
): AutoClassifyBatchBriefing {
  if (opts.sessionIds.length === 0) {
    return { markdown: '', sessionIds: [], count: 0 };
  }

  // Fetch exact batch IDs WITHOUT `only: 'stale'` so updated_pool open sessions are preserved,
  // and pass an explicit `limit` to override overview()'s default of 30.
  const { sessions } = overview(db, {
    sessionIds: opts.sessionIds,
    limit: opts.sessionIds.length,
    textLimit: 8000,
  });
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const ordered: SessionSummary[] = [];
  for (const sid of opts.sessionIds) {
    const item = byId.get(sid);
    if (item) ordered.push(item);
  }
  if (ordered.length === 0) {
    return { markdown: '', sessionIds: [], count: 0 };
  }

  const resolver = createScopeResolver(db, opts.scopeConfig);
  const timezone = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isEn = opts.lang === 'en';
  const maxChars = opts.maxChars ?? MAX_AUTO_CLASSIFY_BATCH_BRIEFING_CHARS;

  const rows = ordered.map((s) => {
    const first = stripPromptWrappers(s.firstInput);
    const lastRaw = stripPromptWrappers(s.lastInput);
    const last = lastRaw && lastRaw !== first ? lastRaw : null;
    const conclusion = stripPromptWrappers(s.lastConclusion);
    const workScope = resolver.hasScopeConfig ? resolver.resolveSession(s.id).scope : null;
    return {
      id: s.id,
      time: formatLocal(s.lastActiveAt, timezone).slice(0, 16).replace('T', ' '),
      source: `${s.agent}@${s.host}`,
      turns: `${s.ownTurns}(${s.humanTurns}h)`,
      status: s.lastStatus,
      workScope,
      project: stripPromptWrappers(s.project),
      title: stripPromptWrappers(s.title),
      topics: s.topics.map((t) => t.name),
      summary: stripPromptWrappers(s.summary),
      first,
      last,
      conclusion,
    };
  });

  const header = isEn
    ? `### Assigned Sessions for This Batch (${rows.length})`
    : `### 本批待整理会话清单（共 ${rows.length} 条）`;

  const profiles = [
    { snippetMax: 100, summaryMax: 100, titleMax: 80, projectMax: 80, includeLastInput: true, includeSummary: true, includeConclusion: true },
    { snippetMax: 60, summaryMax: 60, titleMax: 60, projectMax: 60, includeLastInput: true, includeSummary: true, includeConclusion: true },
    { snippetMax: 45, summaryMax: 0, titleMax: 50, projectMax: 50, includeLastInput: false, includeSummary: false, includeConclusion: true },
    { snippetMax: 30, summaryMax: 0, titleMax: 40, projectMax: 40, includeLastInput: false, includeSummary: false, includeConclusion: false },
    { snippetMax: 0, summaryMax: 0, titleMax: 32, projectMax: 32, includeLastInput: false, includeSummary: false, includeConclusion: false },
  ];

  const renderWithProfile = (p: (typeof profiles)[number]): string => {
    const lines: string[] = [header];
    rows.forEach((r, idx) => {
      const meta: string[] = [
        `${idx + 1}. \`${r.id}\``,
        r.time,
        r.source,
        `turns=${r.turns}`,
        r.status,
      ];
      if (r.workScope) meta.push(`scope=${r.workScope}`);
      const proj = trimText(r.project, p.projectMax);
      if (proj) meta.push(`proj=${proj}`);
      const title = trimText(r.title, p.titleMax);
      if (title) meta.push(`title=${title}`);
      if (r.topics.length > 0) meta.push(`topics=[${r.topics.join(', ')}]`);
      lines.push(meta.join(' | '));

      if (p.includeSummary && r.summary) {
        const s = trimText(r.summary, p.summaryMax);
        if (s) lines.push(`   - summary: ${s}`);
      }
      if (p.snippetMax > 0) {
        const first = trimText(r.first, p.snippetMax);
        if (first) lines.push(`   - first: ${first}`);
        if (p.includeLastInput) {
          const last = trimText(r.last, p.snippetMax);
          if (last) lines.push(`   - last: ${last}`);
        }
        if (p.includeConclusion) {
          const reply = trimText(r.conclusion, p.snippetMax);
          if (reply) lines.push(`   - reply: ${reply}`);
        }
      }
    });
    return lines.join('\n');
  };

  let markdown = '';
  for (const profile of profiles) {
    const candidate = renderWithProfile(profile);
    markdown = candidate;
    if (candidate.length <= maxChars) {
      return { markdown, sessionIds: rows.map((r) => r.id), count: rows.length };
    }
  }

  // Ultimate compact fallback: always keep every sessionId + core fields within budget
  const minimalLines: string[] = [header];
  rows.forEach((r, idx) => {
    const parts = [`${idx + 1}. \`${r.id}\``, r.time, r.source, r.status];
    if (r.workScope) parts.push(`scope=${r.workScope}`);
    minimalLines.push(parts.join(' | '));
  });
  markdown = minimalLines.join('\n');
  return { markdown, sessionIds: rows.map((r) => r.id), count: rows.length };
}

export interface JobManagerOptions {
  db: DatabaseSync;
  dbPath: string;
  repoDir: string;
  timezone?: string;
  home?: string;
  /** Optional custom spawner for tests. */
  spawnFn?: typeof spawn;
  /** Optional runner detector override for tests. */
  detectFn?: () => DetectedRunner[];
}

export class JobManager {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly repoDir: string;
  private readonly timezone: string;
  private readonly home: string;
  private readonly spawnFn: typeof spawn;
  private readonly isMockSpawn: boolean;
  private readonly detectFn: () => DetectedRunner[];
  private readonly jobs = new Map<string, RunnerJob>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly killTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Map<string, Set<JobListener>>();
  private readonly claimedRunIds = new Set<string>();
  private readonly modelsCache = new Map<CliRunnerId, { fetchedAt: number; models: ModelOption[] }>();
  private readonly modelsInflight = new Map<CliRunnerId, Promise<ModelOption[]>>();

  constructor(opts: JobManagerOptions) {
    this.db = opts.db;
    this.dbPath = opts.dbPath;
    this.repoDir = opts.repoDir;
    this.timezone = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.home = opts.home ?? homedir();
    this.spawnFn = opts.spawnFn ?? spawn;
    this.isMockSpawn = opts.spawnFn !== undefined;
    this.detectFn = opts.detectFn ?? (() => detectCliRunners({ home: this.home }));
  }

  detect(): DetectedRunner[] {
    return this.detectFn();
  }

  private refreshModelsAsync(
    id: CliRunnerId,
    binaryPath: string,
    spec: RunnerSpec,
    asyncSpec: { args: string[]; parse: (stdout: string) => ModelOption[] },
  ): Promise<ModelOption[]> {
    const existing = this.modelsInflight.get(id);
    if (existing) return existing;
    const promise = new Promise<ModelOption[]>((resolvePromise) => {
      const target = resolveSpawnTarget(binaryPath, asyncSpec.args);
      execFile(
        target.cmd,
        target.args,
        { env: envWithBinaryDir(binaryPath), timeout: 25_000, maxBuffer: 1024 * 1024, shell: target.shell, windowsHide: true },
        (err, stdout) => {
          this.modelsInflight.delete(id);
          if (!err && stdout) {
            const parsed = asyncSpec.parse(stdout);
            if (parsed.length > 0) {
              this.modelsCache.set(id, { fetchedAt: Date.now(), models: parsed });
              resolvePromise(parsed);
              return;
            }
          }
          resolvePromise(this.modelsCache.get(id)?.models ?? spec.listLocalModels(this.home));
        },
      );
    });
    this.modelsInflight.set(id, promise);
    return promise;
  }

  async listModels(id: CliRunnerId, opts: { fast?: boolean } = {}): Promise<RunnerModelsResponse> {
    const spec = SPEC_BY_ID.get(id);
    if (!spec) throw new InputError(`unknown runner: ${id}`);

    const asyncSpec = spec.listAsyncModels?.();
    if (!asyncSpec) {
      return {
        runnerId: id,
        models: spec.listLocalModels(this.home),
        loading: false,
        cached: true,
      };
    }

    const now = Date.now();
    const cached = this.modelsCache.get(id);
    if (cached && now - cached.fetchedAt < MODELS_TTL_MS) {
      return { runnerId: id, models: cached.models, loading: false, cached: true };
    }

    const detected = this.detect().find((r) => r.id === id);
    const fallback = spec.listLocalModels(this.home);
    if (!detected?.installed || !detected.path || this.isMockSpawn) {
      return { runnerId: id, models: fallback, loading: false, cached: false };
    }

    const inflight = this.refreshModelsAsync(id, detected.path, spec, asyncSpec);
    if (opts.fast) {
      return { runnerId: id, models: fallback, loading: true, cached: false };
    }
    const fetched = await inflight;
    return { runnerId: id, models: fetched, loading: false, cached: this.modelsCache.has(id) };
  }

  list(): RunnerJob[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): RunnerJob | undefined {
    return this.jobs.get(id);
  }

  runningJobs(): RunnerJob[] {
    return [...this.jobs.values()].filter((j) => j.status === 'running');
  }

  runningJob(): RunnerJob | undefined {
    return this.runningJobs()[0];
  }

  findConflict(pluginId: string, topicId?: string, scope?: ScopeFilter): { reason: string; job?: RunnerJob } | null {
    const running = this.runningJobs();
    if (running.length >= MAX_CONCURRENT_JOBS) {
      return {
        reason: `当前已有 ${running.length} 个任务并行运行（上限 ${MAX_CONCURRENT_JOBS} 个），请等待其中一个完成后再启动`,
      };
    }
    const profile = jobConflictProfile(pluginId, topicId, scope);
    for (const active of running) {
      const activeProfile = jobConflictProfile(active.pluginId, active.targetKey.startsWith('topic-progress:') ? active.targetKey.slice('topic-progress:'.length) : undefined);
      if (profile.lockDomain && activeProfile.lockDomain === profile.lockDomain) {
        return {
          reason: `已有「${active.pluginName}」正在整理全部事情，请等它完成或先停止后再启动`,
          job: active,
        };
      }
      if (active.targetKey === profile.targetKey) {
        return {
          reason: `「${active.pluginName}」已在运行中，请等待它完成或先停止`,
          job: active,
        };
      }
    }
    return null;
  }

  hasConflict(pluginId: string, topicId?: string): boolean {
    return this.findConflict(pluginId, topicId) !== null;
  }

  subscribe(id: string, fn: JobListener): () => void {
    const set = this.listeners.get(id) ?? new Set<JobListener>();
    set.add(fn);
    this.listeners.set(id, set);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  private emit(job: RunnerJob): void {
    const set = this.listeners.get(job.id);
    if (!set) return;
    for (const fn of set) fn(job);
  }

  private pushLog(job: RunnerJob, line: string): void {
    job.logs.push(line);
    if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
  }

  start(opts: {
    plugins: PromptPlugin[];
    pluginId: string;
    runnerConfig: RunnerConfig;
    cliOverride?: CliRunnerKind;
    modelOverride?: string | null;
    effortOverride?: string | null;
    from?: string;
    to?: string;
    fromMs?: number;
    toMs?: number;
    topicId?: string;
    topicName?: string;
    focus?: string;
    lang?: 'zh' | 'en';
    force?: boolean;
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
    trigger?: 'manual' | 'schedule';
    mode?: RunBatchMode;
    batchSize?: number;
  }): RunnerJob {
    const conflict = this.findConflict(opts.pluginId, opts.topicId, opts.scope);
    if (conflict) {
      throw new InputError(conflict.reason);
    }
    const profile = jobConflictProfile(opts.pluginId, opts.topicId, opts.scope);

    const detected = this.detect();
    const preferred = opts.cliOverride ?? opts.runnerConfig.cli;
    const runner = resolveRunner(preferred, detected);
    if (!runner) {
      throw new InputError(
        preferred === 'auto'
          ? '本机暂未检测到已安装的 Agent CLI，请先安装或改用「仅复制指令」'
          : `本机未检测到已安装的 ${preferred} CLI，请先安装或改用「仅复制指令」`,
      );
    }

    const spec = SPEC_BY_ID.get(runner.id)!;
    const rawModel = opts.modelOverride !== undefined ? opts.modelOverride : opts.runnerConfig.model;
    const model = rawModel && rawModel.trim() ? rawModel.trim() : null;
    const rawEffort = opts.effortOverride !== undefined ? opts.effortOverride : (opts.runnerConfig.effort ?? null);
    const effort = rawEffort && rawEffort.trim() ? rawEffort.trim() : null;

    const mode: RunBatchMode = opts.pluginId === 'auto-classify' && opts.mode === 'continuous' ? 'continuous' : 'single';
    const batchSize = Math.max(1, Math.min(100, Math.round(opts.batchSize ?? 45)));

    const prepared = preparePluginRun(opts.plugins, opts.pluginId, {
      from: opts.from,
      to: opts.to,
      fromMs: opts.fromMs,
      toMs: opts.toMs,
      topicId: opts.topicId,
      topicName: opts.topicName,
      focus: opts.focus,
      lang: opts.lang,
      force: opts.force,
      scope: opts.scope,
      scopeConfig: opts.scopeConfig,
      dbPath: this.dbPath,
      db: this.db,
      timezone: this.timezone,
    });

    // Lock the exact ordered pending session IDs at launch and slice deterministically
    // into fixed batches so concurrent background syncs never hijack or inflate counts mid-run.
    const orderedPendingIds =
      opts.pluginId === 'auto-classify'
        ? pendingAutoClassifyIds(this.db, { from: opts.fromMs, to: opts.toMs })
        : [];
    const snapshotIds: Set<string> | null =
      opts.pluginId === 'auto-classify' ? new Set(orderedPendingIds) : null;

    const batches: string[][] = [];
    if (opts.pluginId === 'auto-classify' && orderedPendingIds.length > 0) {
      if (mode === 'continuous') {
        for (let i = 0; i < orderedPendingIds.length; i += batchSize) {
          batches.push(orderedPendingIds.slice(i, i + batchSize));
        }
      } else {
        batches.push(orderedPendingIds.slice(0, batchSize));
      }
    }

    const getCurrentPendingSet = (): Set<string> => {
      if (!snapshotIds) return new Set();
      return new Set(
        pendingAutoClassifyIds(this.db, {
          from: opts.fromMs,
          to: opts.toMs,
        }),
      );
    };

    const countRemainingInSnapshot = (pending: Set<string>): number => {
      if (!snapshotIds) return 0;
      let count = 0;
      for (const sid of snapshotIds) {
        if (pending.has(sid)) count += 1;
      }
      return count;
    };

    const initialRemaining = snapshotIds ? snapshotIds.size : null;
    const totalBatches = Math.max(1, batches.length);
    const minMeaningfulProgress = batchSize >= 10 ? 3 : 1;
    const estimatedBatches = mode === 'continuous' ? totalBatches : 1;

    const effectiveModelName = model ?? runner.defaultModel ?? 'default';
    const effectiveEffortLabel =
      runner.id === 'agy' && hasEmbeddedAgyEffort(model ?? runner.defaultModel) ? null : effort;
    const provenanceEngine = [
      'cli',
      runner.id,
      effectiveModelName,
      ...(effectiveEffortLabel ? [effectiveEffortLabel] : []),
    ].join(':');

    const displayName = resolveJobDisplayName(prepared.pluginId, prepared.name, {
      from: opts.from,
      to: opts.to,
      lang: opts.lang,
      topicName: opts.topicName,
    });

    const id = randomUUID();
    const job: RunnerJob = {
      id,
      pluginId: prepared.pluginId,
      pluginName: displayName,
      cli: runner.id,
      model: model ?? runner.defaultModel,
      effort: effectiveEffortLabel ?? (model === null || model === runner.defaultModel ? runner.defaultEffort : null),
      trigger: opts.trigger ?? 'manual',
      mode,
      batchSize,
      batchIndex: 1,
      estimatedBatches,
      processedCount: 0,
      remainingCount: initialRemaining,
      stopRequested: null,
      status: 'running',
      phase:
        mode === 'continuous'
          ? `正在启动第 1/${estimatedBatches} 批（剩余 ${initialRemaining ?? 0} 条）…`
          : `正在启动 ${runner.name}（${model ?? runner.defaultModelLabel}）…`,
      startedAt: Date.now(),
      endedAt: null,
      logs: [
        `启动 CLI：${runner.name}（${runner.path}）· 模型：${model ?? runner.defaultModelLabel}${effectiveEffortLabel ? ` · 思考：${effectiveEffortLabel}` : ''}${mode === 'continuous' ? ` · 连续分批（共 ${estimatedBatches} 批，待整理 ${initialRemaining ?? 0} 条）` : ''}`,
      ],
      runIds: [],
      createdTopicIds: [],
      targetKey: profile.targetKey,
      tokenUsage: null,
      summary: null,
      undone: false,
      error: null,
    };

    this.jobs.set(id, job);
    if (this.jobs.size > MAX_JOBS) {
      const oldest = [...this.jobs.values()]
        .filter((j) => j.status !== 'running')
        .sort((a, b) => a.startedAt - b.startedAt)[0];
      if (oldest) this.jobs.delete(oldest.id);
    }

    const jobTopicIdsBefore = new Set(all<{ id: string }>(this.db, 'SELECT id FROM topics').map((t) => t.id));
    const cliTsPath = resolveCliEntry(this.repoDir);
    let completedBatchesUsage: JobTokenUsage | null = null;
    const isEn = opts.lang === 'en';

    const launchBatch = (batchNum: number) => {
      if (job.status !== 'running') return;
      const batchRunIdsBefore = new Set(all<{ id: string }>(this.db, 'SELECT id FROM runs').map((r) => r.id));
      const pendingBefore = opts.pluginId === 'auto-classify' ? getCurrentPendingSet() : null;
      const batchRemainingBefore = pendingBefore ? countRemainingInSnapshot(pendingBefore) : null;
      const batchIds = opts.pluginId === 'auto-classify' ? (batches[batchNum - 1] ?? []) : [];
      const targetBatchIds =
        pendingBefore && batchIds.length > 0 ? batchIds.filter((sid) => pendingBefore.has(sid)) : [];
      let batchUsage: JobTokenUsage | null = null;

      // In continuous mode, if every session in this fixed slice has already been handled,
      // skip spawning a CLI process and move straight to the next slice (or finish).
      if (mode === 'continuous' && batchIds.length > 0 && targetBatchIds.length === 0) {
        const remainingNow = batchRemainingBefore ?? 0;
        this.pushLog(job, `第 ${batchNum}/${totalBatches} 批目标会话已全部处理，跳过空批`);
        if (remainingNow === 0 || batchNum >= totalBatches) {
          job.status = 'completed';
          job.endedAt = Date.now();
          job.remainingCount = remainingNow;
          job.phase =
            remainingNow === 0
              ? (job.summary?.message ?? `已完成全部 ${totalBatches} 批「${displayName}」`)
              : `已完成全部 ${totalBatches} 批（本轮已处理 ${job.processedCount} 条，另有 ${remainingNow} 条留待下次整理）`;
          this.pushLog(
            job,
            remainingNow === 0
              ? `全部批次已完成（共 ${totalBatches} 批，已处理 ${job.processedCount} 条）`
              : job.phase,
          );
          this.emit(job);
          return;
        }
        job.batchIndex = batchNum + 1;
        job.phase = `第 ${batchNum}/${totalBatches} 批无需处理，开始第 ${job.batchIndex}/${totalBatches} 批（剩 ${remainingNow} 条）…`;
        this.emit(job);
        launchBatch(job.batchIndex);
        return;
      }

      let batchNote = '';
      if (opts.pluginId === 'auto-classify' && targetBatchIds.length > 0) {
        const briefing = buildAutoClassifyBatchBriefing(this.db, {
          sessionIds: targetBatchIds,
          timezone: this.timezone,
          scopeConfig: opts.scopeConfig,
          lang: opts.lang,
        });
        if (briefing.count > 0) {
          if (isEn) {
            const batchHeader =
              mode === 'continuous'
                ? `Batch ${batchNum}/${totalBatches}: the exact ${briefing.count} sessions assigned to this batch are attached below.`
                : `This batch contains the exact ${briefing.count} sessions attached below.`;
            batchNote = [
              '',
              '---',
              batchHeader,
              `Call list_topics first to inspect existing topics. Do NOT call overview to fetch or paginate — process ONLY these ${briefing.count} attached sessions.`,
              'For every attached session, complete classification via upsert_topic + link_topics (pass links: [] for one-off casual/unlinked chats so they are marked reviewed; use ignore: true only with extreme caution for unmistakable empty/broken 1-turn noise) and write_annotation for substantial sessions. Only call read_session(mode: "dialogue") when attached metadata is genuinely ambiguous. Stop immediately once this batch is saved.',
              '',
              briefing.markdown,
            ].join('\n');
          } else {
            const batchHeader =
              mode === 'continuous'
                ? `当前为连续分批第 ${batchNum}/${totalBatches} 批：本批指定的 ${briefing.count} 条待整理会话清单已直接附在下方。`
                : `本次待整理的 ${briefing.count} 条会话清单已直接附在下方。`;
            batchNote = [
              '',
              '---',
              batchHeader,
              `请先调用 list_topics 查看已有事情列表。不要调用 overview 重新拉取或翻页，直接且仅处理下方附带的这 ${briefing.count} 条会话。`,
              '每条会话都请完成归类与入库：按需 upsert_topic 后调用 link_topics（一次性闲聊或无需归类的会话也请传 links: [] 标记已审阅；仅对极度确定的 1 轮报错秒退或无意义单句杂音才极度克制地传 ignore: true），对有实质内容的会话补充 write_annotation；仅当下方摘要与首末句确实不足以判断时，才按需调用 read_session(mode: "dialogue")。处理完这批并入库后立即结束本次调用。',
              '',
              briefing.markdown,
            ].join('\n');
          }
        }
      }
      const markedPrompt = `${INTERNAL_RUN_MARKER}\n${prepared.prompt}${batchNote}`;

      const spawnSpec = spec.buildSpawn({
        binaryPath: runner.path!,
        model,
        effort: effectiveEffortLabel,
        defaultModel: runner.defaultModel,
        prompt: markedPrompt,
        cliTsPath,
        dbPath: this.dbPath,
        jobId: `${id}-b${batchNum}`,
        repoDir: this.repoDir,
        home: this.home,
        allowSideEffects: !this.isMockSpawn,
      });

      const resolvedSpawn = this.isMockSpawn
        ? { cmd: spawnSpec.cmd, args: spawnSpec.args, shell: false }
        : resolveSpawnTarget(spawnSpec.cmd, spawnSpec.args);
      const baseChildEnv = spawnSpec.env ? { ...process.env, ...spawnSpec.env } : process.env;
      const childEnv = envWithBinaryDir(runner.path!, baseChildEnv);
      const child = this.spawnFn(resolvedSpawn.cmd, resolvedSpawn.args, {
        cwd: spawnSpec.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(resolvedSpawn.shell ? { shell: true } : {}),
        windowsHide: true,
      });
      this.processes.set(id, child);

      const cleanup = () => {
        const timer = this.killTimers.get(id);
        if (timer) {
          clearTimeout(timer);
          this.killTimers.delete(id);
        }
        if (this.processes.get(id) === child) this.processes.delete(id);
        for (const file of spawnSpec.cleanupFiles) {
          try {
            unlinkSync(file);
          } catch {
            // ignore
          }
        }
        for (const dir of spawnSpec.cleanupDirs ?? []) {
          try {
            rmSync(dir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      };

      let stdoutBuf = '';
      let fatalError: string | null = null;
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const parsed = spec.parseEvent(line);
          if (parsed.fatalError) fatalError = parsed.fatalError;
          let changed = false;
          if (parsed.usage) {
            batchUsage = applyUsageDelta(batchUsage, parsed.usage);
            job.tokenUsage = addTokenUsage(completedBatchesUsage, batchUsage);
            changed = true;
          }
          if (parsed.phase) {
            if (job.stopRequested !== 'graceful') job.phase = parsed.phase;
            this.pushLog(job, parsed.phase);
            changed = true;
          }
          if (changed) this.emit(job);
        }
      });

      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = String(chunk).trim();
        if (!text) return;
        stderrTail = `${stderrTail}\n${text}`.slice(-1000);
        const firstLine = text.split('\n')[0]!;
        if (firstLine && !firstLine.includes('ExperimentalWarning')) {
          this.pushLog(job, `[stderr] ${firstLine.slice(0, 140)}`);
          this.emit(job);
        }
      });

      child.on('error', (err) => {
        cleanup();
        if (job.status === 'running') {
          job.status = 'failed';
          job.endedAt = Date.now();
          job.error = err.message;
          job.phase = `启动失败：${err.message}`;
          this.pushLog(job, job.phase);
          this.emit(job);
        }
      });

      child.on('close', (code) => {
        cleanup();
        // Force stop or cancel already finalized the job status
        if (job.status === 'cancelled' || job.status === 'stopped') {
          job.endedAt ??= Date.now();
          this.emit(job);
          return;
        }
        if (stdoutBuf.trim()) {
          const parsed = spec.parseEvent(stdoutBuf);
          if (parsed.fatalError) fatalError = parsed.fatalError;
          if (parsed.usage) {
            batchUsage = applyUsageDelta(batchUsage, parsed.usage);
            job.tokenUsage = addTokenUsage(completedBatchesUsage, batchUsage);
          }
          if (parsed.phase) this.pushLog(job, parsed.phase);
        }
        completedBatchesUsage = addTokenUsage(completedBatchesUsage, batchUsage);
        job.tokenUsage = completedBatchesUsage;

        let batchNewRunIds: string[] = [];
        try {
          const batchOutcome = summarizeChanges(
            this.db,
            batchRunIdsBefore,
            jobTopicIdsBefore,
            prepared.pluginId,
            displayName,
            provenanceEngine,
            this.claimedRunIds,
            job.tokenUsage,
            opts.topicId,
          );
          batchNewRunIds = batchOutcome.runIds;
          const runSet = new Set(job.runIds);
          for (const rid of batchOutcome.runIds) runSet.add(rid);
          job.runIds = [...runSet];
          job.createdTopicIds = batchOutcome.createdTopicIds;
          job.summary = buildJobSummary(this.db, job.runIds, job.createdTopicIds, displayName);
        } catch {
          // DB snapshot summary best-effort
        }

        if (code !== 0 || fatalError) {
          job.endedAt = Date.now();
          job.status = 'failed';
          const rawErr = fatalError || stderrTail.trim() || `${runner.name} exited with code ${code}`;
          if (isAuthFailureMessage(rawErr)) {
            job.error = `${rawErr}（请在终端运行 \`${runner.loginCommand}\` 登录，或切换其他已安装的 CLI 重试）`;
            job.phase = `认证失败：请运行 ${runner.loginCommand} 后重试`;
          } else {
            job.error = rawErr;
            job.phase = fatalError ? `执行失败：${fatalError.slice(0, 140)}` : `执行失败（退出码 ${code}）`;
          }
          this.pushLog(job, job.error);
          this.emit(job);
          return;
        }

        const pendingAfter = opts.pluginId === 'auto-classify' ? getCurrentPendingSet() : null;
        const afterRemaining = pendingAfter ? countRemainingInSnapshot(pendingAfter) : 0;
        const delta = batchRemainingBefore !== null ? Math.max(0, batchRemainingBefore - afterRemaining) : 0;
        let batchDoneCount = 0;
        if (pendingAfter && targetBatchIds.length > 0) {
          for (const sid of targetBatchIds) {
            if (!pendingAfter.has(sid)) batchDoneCount += 1;
          }
        }
        const effectiveProgress = Math.max(batchDoneCount, delta);
        if (batchRemainingBefore !== null) {
          job.processedCount += delta;
          job.remainingCount = afterRemaining;
        }

        // 1. Graceful stop requested during this batch
        if (job.stopRequested === 'graceful') {
          job.status = 'stopped';
          job.endedAt = Date.now();
          job.phase =
            mode === 'continuous'
              ? `已完成第 ${batchNum}/${totalBatches} 批并优雅停止，剩余 ${afterRemaining} 条`
              : `已完成第 ${batchNum} 批并优雅停止，剩余 ${afterRemaining} 条`;
          this.pushLog(job, job.phase);
          this.emit(job);
          return;
        }

        // 2. Single-batch mode finishes right here
        if (mode !== 'continuous') {
          job.status = 'completed';
          job.endedAt = Date.now();
          job.phase = job.summary?.message ?? `已完成「${displayName}」`;
          this.emit(job);
          return;
        }

        // 3. Continuous mode: check completion, strong anti-spin circuit breaker, or fixed batch exhaustion
        if (afterRemaining === 0) {
          job.status = 'completed';
          job.endedAt = Date.now();
          job.phase = job.summary?.message ?? `已完成全部 ${batchNum} 批「${displayName}」`;
          this.pushLog(job, `全部批次已完成（共 ${batchNum} 批，已处理 ${job.processedCount} 条）`);
          this.emit(job);
          return;
        }

        const noProgress = effectiveProgress === 0 && afterRemaining > 0;
        const tinyProgress =
          targetBatchIds.length >= 10 && effectiveProgress < minMeaningfulProgress && afterRemaining > 0;
        if (noProgress || tinyProgress || (batchNewRunIds.length === 0 && batchRemainingBefore === null)) {
          job.status = 'stopped';
          job.endedAt = Date.now();
          if (noProgress) {
            job.phase = `第 ${batchNum}/${totalBatches} 批无新增进展，已自动中止（剩余 ${afterRemaining} 条）`;
            this.pushLog(
              job,
              `防空转熔断：第 ${batchNum}/${totalBatches} 批未推进（本批目标 ${targetBatchIds.length} 条，快照剩余 ${batchRemainingBefore} -> ${afterRemaining}），已自动停止`,
            );
          } else {
            job.phase = `第 ${batchNum}/${totalBatches} 批推进过慢（仅处理 ${effectiveProgress} 条），已自动中止（剩余 ${afterRemaining} 条）`;
            this.pushLog(
              job,
              `防空转熔断：第 ${batchNum}/${totalBatches} 批仅推进 ${effectiveProgress} 条（阈值 ${minMeaningfulProgress}），避免逐条空转已自动停止`,
            );
          }
          this.emit(job);
          return;
        }

        if (batchNum >= totalBatches) {
          job.status = 'completed';
          job.endedAt = Date.now();
          job.phase = `已完成全部 ${totalBatches} 批（本轮已处理 ${job.processedCount} 条，另有 ${afterRemaining} 条留待下次整理）`;
          this.pushLog(job, job.phase);
          this.emit(job);
          return;
        }

        // 4. Advance to next fixed batch without mutating estimatedBatches
        job.batchIndex = batchNum + 1;
        job.phase = `第 ${batchNum}/${totalBatches} 批已入库，开始第 ${job.batchIndex}/${totalBatches} 批（剩 ${afterRemaining} 条）…`;
        this.pushLog(
          job,
          `--- 第 ${batchNum}/${totalBatches} 批完成，开始第 ${job.batchIndex}/${totalBatches} 批（剩余 ${afterRemaining} 条）---`,
        );
        this.emit(job);
        launchBatch(job.batchIndex);
      });

      if (spawnSpec.stdinText !== null) {
        child.stdin?.end(`${spawnSpec.stdinText}\n`);
      } else {
        child.stdin?.end();
      }
    };

    this.emit(job);
    launchBatch(1);
    return job;
  }

  stop(id: string, mode: StopMode = 'graceful'): RunnerJob {
    const job = this.jobs.get(id);
    if (!job) throw new InputError(`job not found: ${id}`);
    if (job.status !== 'running') return job;

    if (mode === 'graceful') {
      job.stopRequested = 'graceful';
      job.phase = '本批结束后停止…';
      this.pushLog(job, '已请求优雅停止：等待当前批次写完入库后结束');
      this.emit(job);
      return job;
    }

    job.stopRequested = 'force';
    job.status = 'stopped';
    job.endedAt = Date.now();
    job.phase =
      job.batchIndex > 1
        ? `已强制中断第 ${job.batchIndex} 批，前 ${job.batchIndex - 1} 批成果已保留`
        : '已强制终止当前任务';
    this.pushLog(job, job.phase);
    const proc = this.processes.get(id);
    if (proc) {
      terminateChildProcess(proc, false);
      const timer = setTimeout(() => {
        terminateChildProcess(proc, true);
      }, 3000);
      timer.unref?.();
      this.killTimers.set(id, timer);
    }
    this.emit(job);
    return job;
  }

  cancel(id: string): RunnerJob {
    const job = this.jobs.get(id);
    if (!job) throw new InputError(`job not found: ${id}`);
    if (job.status !== 'running') return job;
    job.stopRequested = 'force';
    job.status = 'cancelled';
    job.phase = '已手动取消';
    job.endedAt = Date.now();
    this.pushLog(job, '用户取消了任务');
    const proc = this.processes.get(id);
    if (proc) {
      terminateChildProcess(proc, process.platform === 'win32');
    }
    this.emit(job);
    return job;
  }

  undo(id: string): {
    job: RunnerJob;
    undoneRuns: number;
    topicLinks: number;
    annotations: number;
    insights: number;
    topicsRemoved: number;
  } {
    const job = this.jobs.get(id);
    if (!job) throw new InputError(`job not found: ${id}`);
    if (job.status === 'running') throw new InputError('任务仍在运行，请先取消再撤销');
    if (job.undone) {
      return { job, undoneRuns: 0, topicLinks: 0, annotations: 0, insights: 0, topicsRemoved: 0 };
    }

    let undoneRuns = 0;
    let topicLinks = 0;
    let annotations = 0;
    let insights = 0;
    for (const runId of [...job.runIds].reverse()) {
      try {
        const res = undoRun(this.db, runId);
        undoneRuns += 1;
        topicLinks += res.topicLinks;
        annotations += res.annotations;
        insights += res.insights;
      } catch {
        // run already undone
      }
    }

    let topicsRemoved = 0;
    for (const tid of [...job.createdTopicIds].reverse()) {
      const row = all<{ source: string; links: number; children: number }>(
        this.db,
        `SELECT t.source,
                (SELECT COUNT(*) FROM topic_links WHERE topic_id = t.id) AS links,
                (SELECT COUNT(*) FROM topics WHERE parent_id = t.id) AS children
           FROM topics t WHERE t.id = ?`,
        tid,
      )[0];
      if (row && row.source !== 'user' && Number(row.links) === 0 && Number(row.children) === 0) {
        this.db.prepare('DELETE FROM topics WHERE id = ?').run(tid);
        topicsRemoved += 1;
      }
    }

    job.undone = true;
    job.phase = `已撤销本次归类（恢复 ${topicLinks} 条归属、移除 ${topicsRemoved} 个新建事项）`;
    this.emit(job);
    return { job, undoneRuns, topicLinks, annotations, insights, topicsRemoved };
  }
}
