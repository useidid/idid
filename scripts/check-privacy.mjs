#!/usr/bin/env node
/**
 * Open-source privacy & leak guard (`npm run check:privacy`).
 *
 * Scans tracked/source text files for corporate domains, internal host aliases,
 * personal home paths, non-placeholder emails, and raw API key tokens.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-pages', '.git', '.tmp', 'coverage', 'mirrors', 'target', 'resources', 'binaries']);
const TEXT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.yml',
  '.yaml',
  '.css',
  '.html',
  '.sh',
  '.sql',
  '.txt',
  '.rs',
  '.toml',
  '.plist',
]);

// Assemble internal-leak patterns dynamically so this script remains safe for open-source distribution.
const joinParts = (...parts) => parts.join('');
const FORBIDDEN_PATTERNS = [
  {
    name: 'internal-company-domain',
    regex: new RegExp(
      [
        joinParts('byte', 'dance'),
        joinParts('byte', 'd\\.org'),
        joinParts('byte', 'intl'),
        joinParts('feishu', '\\.cn'),
        joinParts('lark', 'office\\.com'),
      ].join('|'),
      'i',
    ),
  },
  {
    name: 'internal-host-or-user',
    regex: new RegExp(
      [
        joinParts('\\bssh', 'sg\\b'),
        joinParts('herdr', '-mac'),
        joinParts('ma', 'jiahao'),
        joinParts('\\/data', '00\\/home\\/'),
        joinParts('10\\.37\\.'),
        joinParts('trae', 'cli'),
        joinParts('\\btrae', 'x\\b'),
      ].join('|'),
      'i',
    ),
  },
  {
    name: 'non-placeholder-email',
    regex: /\b[a-z0-9._%+-]+@(?!example\.(?:com|org|net)|users\.noreply\.github\.com|localhost\b)[a-z0-9.-]+\.(?!example\b|internal\b|local\b|test\b|png\b|jpg\b|jpeg\b|webp\b|svg\b)[a-z]{2,}\b/i,
    allowLine: (line, relPath) =>
      relPath === 'test/redact.test.ts' ||
      relPath === 'src/redact.ts' ||
      line.includes('noreply@') ||
      line.includes('test@') ||
      line.includes('user@'),
  },
  {
    name: 'personal-home-path',
    regex: /\/(?:Users|home)\/(?!alice\b|bob\b|dev\b|user\b|you\b|runner\b|ubuntu\b|vscode\b|me\b|name\b|<|\[|\$\{)[a-zA-Z0-9._-]{2,}\//,
    allowLine: (_line, relPath) => relPath === 'test/redact.test.ts',
  },
  {
    name: 'live-secret-token',
    regex: /\b(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-proj-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,})\b/,
    allowLine: (line, relPath) =>
      relPath === 'test/redact.test.ts' ||
      relPath === 'src/redact.ts' ||
      /demoSecretValue|abcdefghijk/i.test(line),
  },
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (TEXT_EXTS.has(ext) || entry.name === 'Dockerfile' || entry.name === '.gitignore' || entry.name === 'LICENSE') {
        try {
          if (statSync(full).size <= 2 * 1024 * 1024) out.push(full);
        } catch {
          // ignore
        }
      }
    }
  }
  return out;
}

const files = walk(rootDir);
const violations = [];

// Also ensure no unexpected screenshots/images are accidentally left outside docs/assets/preview-*.png
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
function walkImages(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkImages(full, out);
    else if (entry.isFile() && IMAGE_EXTS.has(extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}
const ALLOWED_ASSET =
  /^(?:docs\/assets\/(?:(?:zh\/)?preview-[a-z0-9-]+\.(?:png|webp)|icon-(?:light|dark)\.(?:png|webp|svg)|(?:zh\/)?social-preview\.png)|desktop\/src-tauri\/icons\/(?:icon|32x32|128x128|128x128@2x)\.png)$/;
const images = walkImages(rootDir);
for (const img of images) {
  const relPath = relative(rootDir, img).replace(/\\/g, '/');
  if (!ALLOWED_ASSET.test(relPath)) {
    violations.push({
      file: relPath,
      line: 1,
      rule: 'unexpected-image-asset',
      excerpt: 'Only curated synthetic docs/assets/preview-*.png|webp assets are allowed in repo',
    });
  }
}

for (const file of files) {
  const relPath = relative(rootDir, file).replace(/\\/g, '/');
  if (relPath === 'scripts/check-privacy.mjs') continue;
  const content = readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(line)) {
        if (rule.allowLine && rule.allowLine(line, relPath)) continue;
        violations.push({ file: relPath, line: i + 1, rule: rule.name, excerpt: line.trim().slice(0, 120) });
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`PRIVACY_CHECK: FAIL (${violations.length} violation(s) across ${files.length} files)`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.excerpt}`);
  }
  process.exit(1);
}

console.log(`PRIVACY_CHECK: PASS (${files.length} files scanned, 0 violations)`);
