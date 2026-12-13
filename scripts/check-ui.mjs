#!/usr/bin/env node
/**
 * Static UI & copy quality guard (`npm run check:ui`).
 *
 * Enforces:
 * - Zero native `<select>` elements in web/src (must use MacSelect)
 * - Zero `Sparkles` icons in web/src
 * - Zero banned / legacy copy (`美军`, corporate buzzwords in insight skills)
 * - Zero `<pre>` in AboutMePage.tsx (action checklists must render via MarkdownView)
 * - Zero raw `(unknown)` UI leakage outside isUnknownRepo()
 * - Bilingual `bi(zh, en)` sanity checks (no empty fallback strings)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walkFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, exts, out);
    else if (entry.isFile() && exts.has(extname(entry.name))) out.push(full);
  }
  return out;
}

const webFiles = walkFiles(join(rootDir, 'web', 'src'), new Set(['.ts', '.tsx', '.css']));
const skillFiles = walkFiles(join(rootDir, 'skills'), new Set(['.md']));
const srcFiles = walkFiles(join(rootDir, 'src'), new Set(['.ts']));

const issues = [];
const report = (file, line, rule, text) => {
  issues.push({
    file: relative(rootDir, file).replace(/\\/g, '/'),
    line,
    rule,
    text: text.trim().slice(0, 120),
  });
};

// 1. Web UI checks
for (const file of webFiles) {
  const rel = relative(rootDir, file).replace(/\\/g, '/');
  const content = readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/<select\b/.test(line)) {
      report(file, ln, 'no-native-select', line);
    }
    if (/\bSparkles\b/.test(line)) {
      report(file, ln, 'no-sparkles-icon', line);
    }
    if (/美军/.test(line)) {
      report(file, ln, 'no-legacy-military-copy', line);
    }
    if (/事情树|分类树/.test(line)) {
      report(file, ln, 'no-jargon-topic-tree', line);
    }
    if (/进展档案|当前进展与脉络|时间与杠杆|决策与逆向|卡点与节律/.test(line)) {
      report(file, ln, 'no-legacy-ui-jargon', line);
    }
    if (rel === 'web/src/components/AboutMePage.tsx' && /<pre\b/.test(line)) {
      report(file, ln, 'no-raw-pre-in-insights', line);
    }
    if (
      rel !== 'web/src/api.ts' &&
      /['"`]\(unknown\)['"`]/.test(line)
    ) {
      report(file, ln, 'no-raw-unknown-repo-string', line);
    }
    // Flag obviously empty English fallback in bi('...', '')
    if (/\bbi\(\s*['"`][^'"`]+['"`]\s*,\s*['"`]\s*['"`]\s*\)/.test(line)) {
      report(file, ln, 'empty-en-i18n', line);
    }
  });
}

// 2. Backend & Skills copy checks
for (const file of [...srcFiles, ...skillFiles]) {
  const rel = relative(rootDir, file).replace(/\\/g, '/');
  const content = readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);
  const isInsightSkill = rel.startsWith('skills/insight-');

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/美军/.test(line)) {
      report(file, ln, 'no-legacy-military-copy', line);
    }
    if (/事情树|分类树/.test(line)) {
      report(file, ln, 'no-jargon-topic-tree', line);
    }
    if (/进展档案|当前进展与脉络|时间与杠杆|决策与逆向|卡点与节律/.test(line)) {
      report(file, ln, 'no-legacy-ui-jargon', line);
    }
    if (isInsightSkill && /(?:锁死口径|耗时头牌|主线白名单锁|熔断机制)/.test(line)) {
      report(file, ln, 'no-jargon-in-insight-skill', line);
    }
  });
}

if (issues.length > 0) {
  console.error(`UI_CHECK: FAIL (${issues.length} issue(s))`);
  for (const it of issues) {
    console.error(`  ${it.file}:${it.line} [${it.rule}] ${it.text}`);
  }
  process.exit(1);
}

console.log(
  `UI_CHECK: PASS (${webFiles.length} web files, ${skillFiles.length} skills, ${srcFiles.length} src files; 0 native <select>, 0 Sparkles, 0 banned copy)`,
);
