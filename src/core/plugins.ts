import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { ididHome, isEphemeralNpxPath, isNodeModulesPath } from '../config.ts';
import type { ScopeConfig } from '../config.ts';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { InputError } from '../errors.ts';
import { createScopeResolver } from '../scope.ts';
import type { ScopeFilter } from '../types.ts';
import {
  buildDailyPlanBriefing,
  buildInsightBriefing,
  buildYearlyReportBriefing,
  isInsightBriefingPlugin,
} from './insight-briefing.ts';

export interface PromptPlugin {
  id: string;
  name: string;
  description: string;
  readMode: 'overview' | 'human_only' | 'dialogue' | 'full_progress';
  source: 'builtin' | 'user';
  path: string;
  body: string;
}

export interface PluginRunResult {
  pluginId: string;
  name: string;
  mode: 'mcp_prompt';
  readMode: PromptPlugin['readMode'];
  prompt: string;
  mcpCommand: string;
}

export interface SkillInstallEntry {
  target: 'agents' | 'claude' | 'codex';
  skillId: string;
  dest: string;
  method: 'symlink' | 'copy';
}

const VALID_MODES = new Set(['overview', 'human_only', 'dialogue', 'full_progress']);

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized.trim() };
  const end = normalized.indexOf('\n---\n', 4);
  if (end === -1) return { meta: {}, body: normalized.trim() };
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  const meta: Record<string, string> = {};
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (key) meta[key] = value;
  }
  return { meta, body };
}

function collectMarkdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const skillFile = join(full, 'SKILL.md');
      if (existsSync(skillFile)) results.push(skillFile);
      else results.push(...collectMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results.sort();
}

function slugOf(filePath: string): string {
  const base = basename(filePath, '.md');
  return (base.toUpperCase() === 'SKILL' ? basename(dirname(filePath)) : base)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
}

function inferReadMode(meta: Record<string, string>, body: string): PromptPlugin['readMode'] {
  const declared = meta.readMode ?? meta.read_mode;
  if (declared && VALID_MODES.has(declared)) return declared as PromptPlugin['readMode'];
  if (body.includes('human_only') || body.includes('read_human_inputs')) return 'human_only';
  if (body.includes('full_progress')) return 'full_progress';
  if (body.includes('dialogue')) return 'dialogue';
  return 'overview';
}

/**
 * Discovers Markdown prompt plugins from the repository's `skills/` folder and
 * the user's `~/.idid/plugins/` folder. User plugins override built-in ones on id clash.
 */
export function listPlugins(opts: {
  skillsDir: string;
  userPluginsDir?: string;
}): PromptPlugin[] {
  const userDir = opts.userPluginsDir ?? join(ididHome(), 'plugins');
  const byId = new Map<string, PromptPlugin>();
  const scan = (dir: string, source: PromptPlugin['source']) => {
    for (const filePath of collectMarkdownFiles(dir)) {
      const raw = readFileSync(filePath, 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      const id = slugOf(filePath);
      byId.set(id, {
        id,
        name: meta.name ?? id,
        description: meta.description ?? '',
        readMode: inferReadMode(meta, body),
        source,
        path: filePath,
        body,
      });
    }
  };
  scan(opts.skillsDir, 'builtin');
  scan(userDir, 'user');
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export type ReportPeriodKind = 'daily' | 'weekly' | 'monthly' | 'yearly';

/**
 * Resolves daily / weekly / monthly / yearly report kind from half-open [from, to) YYYY-MM-DD dates:
 * <= 1 day -> daily, 2..10 days -> weekly, 11..180 days -> monthly, > 180 days or full calendar year -> yearly.
 */
export function resolveReportKind(from?: string, to?: string): ReportPeriodKind {
  if (!from || !to) return 'weekly';
  const parseYmd = (raw: string): { y: number; m: number; d: number; utc: number } | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    return { y, m: mo, d, utc: Date.UTC(y, mo - 1, d) };
  };
  const f = parseYmd(from);
  const t = parseYmd(to);
  if (!f || !t || t.utc <= f.utc) return 'weekly';
  const isFullCalendarYear = f.m === 1 && f.d === 1 && t.m === 1 && t.d === 1 && t.y === f.y + 1;
  const days = Math.round((t.utc - f.utc) / 86_400_000);
  if (days <= 1) return 'daily';
  if (days <= 10) return 'weekly';
  if (isFullCalendarYear || days > 180) return 'yearly';
  return 'monthly';
}

/**
 * Builds a ready-to-paste MCP trigger prompt for a Markdown plugin without
 * executing arbitrary shell commands or embedding a model SDK.
 */
export function preparePluginRun(
  plugins: PromptPlugin[],
  id: string,
  params: {
    from?: string;
    to?: string;
    fromMs?: number;
    toMs?: number;
    topicId?: string;
    topicName?: string;
    focus?: string;
    dbPath?: string;
    db?: DatabaseSync;
    timezone?: string;
    lang?: 'zh' | 'en';
    force?: boolean;
    scope?: ScopeFilter;
    scopeConfig?: ScopeConfig;
  } = {},
): PluginRunResult {
  const plugin = plugins.find((p) => p.id === id);
  if (!plugin) throw new InputError(`plugin not found: ${id}`);

  const isEn = params.lang === 'en';
  const contextLines: string[] = [];
  if (params.lang === 'en') {
    contextLines.push(
      'Output language: Respond strictly in concise, natural English for all generated topic names, summaries, progress summaries, milestones, reports, and self-mirror insights.',
    );
  } else if (params.lang === 'zh') {
    contextLines.push(
      '输出语言：请全部使用自然、简洁的中文撰写事情名、摘要、进展总结、阶段节点、周期报告与自我洞察。',
    );
  }
  if (params.from || params.to) {
    contextLines.push(
      isEn
        ? `Time range: ${params.from ?? 'any'} to ${params.to ?? 'now'}`
        : `时间范围：${params.from ?? '不限'} 至 ${params.to ?? '当前'}`,
    );
  }
  const activeScope: ScopeFilter = params.scope ?? 'all';
  if (plugin.id === 'weekly-report' && (params.from || params.to)) {
    const reportKind = resolveReportKind(params.from, params.to);
    contextLines.push(
      isEn
        ? `Report kind: ${reportKind} (pass exact kind: "${reportKind}", periodStart: "${params.from ?? ''}", periodEnd: "${params.to ?? ''}", scope: "${activeScope}" to write_insight)`
        : `报告类型：${reportKind}（调用 write_insight 时请严格传入 kind: "${reportKind}"、periodStart: "${params.from ?? ''}"、periodEnd: "${params.to ?? ''}"、scope: "${activeScope}"）`,
    );
  }
  if (plugin.id === 'daily-plan' && (params.from || params.to)) {
    contextLines.push(
      isEn
        ? `Plan target: pass exact kind: "daily-plan", periodStart: "${params.from ?? ''}", periodEnd: "${params.to ?? ''}", scope: "${activeScope}" to write_insight.`
        : `今日计划写入参数：调用 write_insight 时请严格传入 kind: "daily-plan"、periodStart: "${params.from ?? ''}"、periodEnd: "${params.to ?? ''}"、scope: "${activeScope}"。`,
    );
  }
  if (
    activeScope !== 'all' &&
    (plugin.id === 'weekly-report' || plugin.id === 'daily-plan' || isInsightBriefingPlugin(plugin.id))
  ) {
    const zhLabel = activeScope === 'work' ? '仅工作会话' : '仅个人会话';
    contextLines.push(
      isEn
        ? `Scope filter: ${activeScope} ONLY. Pass scope: "${activeScope}" to every stats, overview, read_human_inputs, list_topics, list_insights, and write_insight call. Do not include out-of-scope sessions.`
        : `内容范围：${zhLabel}（scope: "${activeScope}"）。调用 stats、overview、read_human_inputs、list_topics、list_insights 和 write_insight 时务必传入 scope: "${activeScope}"，严禁混入范围外的对话。`,
    );
  }
  const scopeSeparationEnabled = params.db
    ? createScopeResolver(params.db, params.scopeConfig).hasScopeConfig
    : params.scopeConfig?.enabled === true;
  if (plugin.id === 'auto-classify' && scopeSeparationEnabled) {
    contextLines.push(
      isEn
        ? 'Work/Personal separation is enabled: every concrete topic must have an explicit scope ("work" or "personal") via upsert_topic — a mixed parent bucket (e.g. Dev Tooling) may stay neutral (scope: null), but every child topic under it must be explicitly tagged "work" or "personal" so no subtree falls through the cracks (strictly preserve source === "user"). Keep casual/personal chats (shopping, travel, movies, life chit-chat) out of work domains and leave one-off casual chats unlinked (links: []) so they naturally land in personal. Only set ignore: true in link_topics for unmistakable empty/broken 1-turn noise or 10-second single-flag lookups.'
        : '当前已开启「工作 / 个人」区分：调用 upsert_topic 新建事情时，每个具体/子事情都必须明确标上 scope: "work" 或 "personal"（像「AI 工具与开发环境」这类混杂父大类可以留空，但下面的每个子事情必须逐个标清 work 或 personal，不要整棵子树都留空；严禁覆盖 source === "user" 的手动设定）。挑商品、查攻略、聊电影、生活闲聊等摸鱼/个人探索对话不要塞进工作大类，一次性闲聊也不用单独建事情（传 links: [] 即可自然落入个人）。仅对非常确定的 1 轮报错秒退/空回复或 10 秒查单条参数的纯杂音才在 link_topics 传 ignore: true，务必极度克制。',
    );
  } else if (plugin.id === 'topic-consolidate' && scopeSeparationEnabled) {
    contextLines.push(
      isEn
        ? 'Work/Personal separation is enabled: audit existing topics (source !== "user") and eliminate unscoped leaf topics — mixed parent domains (e.g. Dev Tooling) may stay neutral (scope: null), but every child topic under them must be explicitly tagged scope: "work" or "personal" via upsert_topic based on topic name, repos, and linked sessions (strictly preserve source === "user"). Split mixed work/personal subtopics into matching domains and never merge across opposite scopes.'
        : '当前已开启「工作 / 个人」区分：整理全部事情时，请过一遍尚未标归属的历史事情（source !== "user"），批量补标 scope: "work" 或 "personal"；遇到「AI 工具与开发环境」这类混杂大类，父大类可以保持中性，但下面的每个子事情都必须明确标上 work 或 personal（或按主体直接归到一侧），避免整棵子树停在未标状态（严禁改动 source === "user" 的手动设定）；混杂的子事情请拆开归位，不要合并跨归属事情。',
    );
  }
  if (params.topicId) {
    contextLines.push(isEn ? `Target topic ID: ${params.topicId}` : `目标事项 ID：${params.topicId}`);
  }
  if (params.topicName) {
    contextLines.push(isEn ? `Focus topic: ${params.topicName}` : `聚焦事项：${params.topicName}`);
  }
  if (params.force) {
    contextLines.push(
      isEn
        ? 'Manual progress override confirmed by user: pass force: true when calling write_topic_progress (the update stays undoable via runId).'
        : '用户已主动确认替换手动编辑的进展：调用 write_topic_progress 时请传入 force: true（本次更新仍保留 runId，随时可撤销）。',
    );
  }
  if (params.focus) {
    contextLines.push(isEn ? `Additional guidance: ${params.focus}` : `补充要求：${params.focus}`);
  }

  let prepackedBriefing: string | null = null;
  if (params.db && isInsightBriefingPlugin(plugin.id)) {
    const briefing = buildInsightBriefing(params.db, {
      pluginId: plugin.id,
      from: params.from,
      to: params.to,
      fromMs: params.fromMs,
      toMs: params.toMs,
      timezone: params.timezone,
      lang: params.lang,
      scope: activeScope,
      scopeConfig: params.scopeConfig,
    });
    prepackedBriefing = briefing.markdown;
  } else if (
    params.db &&
    plugin.id === 'weekly-report' &&
    resolveReportKind(params.from, params.to) === 'yearly'
  ) {
    const yearlyBriefing = buildYearlyReportBriefing(params.db, {
      from: params.from,
      to: params.to,
      fromMs: params.fromMs,
      toMs: params.toMs,
      timezone: params.timezone,
      lang: params.lang,
      scope: activeScope,
      scopeConfig: params.scopeConfig,
    });
    prepackedBriefing = yearlyBriefing.markdown;
  } else if (params.db && plugin.id === 'daily-plan') {
    const planBriefing = buildDailyPlanBriefing(params.db, {
      from: params.from,
      to: params.to,
      timezone: params.timezone,
      lang: params.lang,
      scope: activeScope,
      scopeConfig: params.scopeConfig,
    });
    prepackedBriefing = planBriefing.markdown;
  }

  const prompt = [
    isEn
      ? `Use the connected idid MCP tools to run "${plugin.name}" following these instructions:`
      : `请使用已接入的 idid MCP 工具，严格按以下分析说明执行「${plugin.name}」：`,
    ...(contextLines.length > 0 ? ['', ...contextLines] : []),
    '',
    '---',
    plugin.body,
    ...(prepackedBriefing ? ['', '---', prepackedBriefing] : []),
  ].join('\n');

  const cliRel = import.meta.url.endsWith('.js') ? 'dist/cli.js' : 'src/cli.ts';
  const mcpCommand = params.dbPath
    ? `node ${cliRel} mcp --db ${params.dbPath}`
    : `node ${cliRel} mcp`;

  return {
    pluginId: plugin.id,
    name: plugin.name,
    mode: 'mcp_prompt',
    readMode: plugin.readMode,
    prompt,
    mcpCommand,
  };
}

/**
 * Links (or copies if symlink is unsupported) built-in `skills/<dir>` folders into
 * `~/.agents/skills/`, `~/.claude/skills/`, and `~/.codex/skills/` so users can invoke idid from terminal agents.
 */
export function installSkills(opts: {
  skillsDir: string;
  home?: string;
  targets?: ('agents' | 'claude' | 'codex')[];
}): { installed: SkillInstallEntry[] } {
  const home = opts.home ?? homedir();
  const targets = opts.targets ?? ['agents', 'claude', 'codex'];
  if (!existsSync(opts.skillsDir)) return { installed: [] };

  const skillDirs = readdirSync(opts.skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(opts.skillsDir, d.name, 'SKILL.md')))
    .map((d) => ({ id: d.name, src: resolve(opts.skillsDir, d.name) }));

  const forceCopy = isEphemeralNpxPath(opts.skillsDir) || isNodeModulesPath(opts.skillsDir);
  const installed: SkillInstallEntry[] = [];
  for (const target of targets) {
    const dirName = target === 'agents' ? '.agents' : target === 'claude' ? '.claude' : '.codex';
    const destRoot = join(home, dirName, 'skills');
    mkdirSync(destRoot, { recursive: true });
    for (const skill of skillDirs) {
      const dest = join(destRoot, skill.id);
      // Do NOT guard with existsSync() or rely on rmSync({ recursive: true, force: true }) for symlinks:
      // - existsSync() follows symlinks and returns false for dangling symlinks.
      // - On macOS + Node 24, rmSync({ recursive: true, force: true }) silently skips dangling symlinks,
      //   leaving EEXIST and causing cpSync() fallback to abort with SIGABRT.
      // Always inspect with lstatSync() and remove symlinks/files via unlinkSync().
      try {
        const st = lstatSync(dest);
        if (st.isSymbolicLink() || st.isFile()) {
          unlinkSync(dest);
        } else if (st.isDirectory()) {
          rmSync(dest, { recursive: true, force: true });
        }
      } catch {
        // dest does not exist (ENOENT)
      }
      let method: 'symlink' | 'copy' = 'symlink';
      if (forceCopy) {
        cpSync(skill.src, dest, { recursive: true });
        method = 'copy';
      } else {
        try {
          symlinkSync(skill.src, dest, 'dir');
        } catch {
          cpSync(skill.src, dest, { recursive: true });
          method = 'copy';
        }
      }
      installed.push({ target, skillId: skill.id, dest, method });
    }
  }
  return { installed };
}
