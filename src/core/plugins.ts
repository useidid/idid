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
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { InputError } from '../errors.ts';
import { buildInsightBriefing, isInsightBriefingPlugin } from './insight-briefing.ts';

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

export type ReportPeriodKind = 'daily' | 'weekly' | 'monthly';

/**
 * Resolves daily / weekly / monthly report kind from half-open [from, to) YYYY-MM-DD dates:
 * 1 day -> daily, 2..10 days -> weekly, > 10 days -> monthly.
 */
export function resolveReportKind(from?: string, to?: string): ReportPeriodKind {
  if (!from || !to) return 'weekly';
  const parseYmdUtc = (raw: string): number | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
    if (!m) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  };
  const fromUtc = parseYmdUtc(from);
  const toUtc = parseYmdUtc(to);
  if (fromUtc === null || toUtc === null || toUtc <= fromUtc) return 'weekly';
  const days = Math.round((toUtc - fromUtc) / 86_400_000);
  if (days <= 1) return 'daily';
  if (days <= 10) return 'weekly';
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
  if (plugin.id === 'weekly-report' && (params.from || params.to)) {
    const reportKind = resolveReportKind(params.from, params.to);
    contextLines.push(
      isEn
        ? `Report kind: ${reportKind} (pass exact kind: "${reportKind}", periodStart: "${params.from ?? ''}", periodEnd: "${params.to ?? ''}" to write_insight)`
        : `报告类型：${reportKind}（调用 write_insight 时请严格传入 kind: "${reportKind}"、periodStart: "${params.from ?? ''}"、periodEnd: "${params.to ?? ''}"）`,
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
    });
    prepackedBriefing = briefing.markdown;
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
