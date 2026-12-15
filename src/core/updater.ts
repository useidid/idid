import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

export const UPDATE_MANIFEST_URL = 'https://github.com/useidid/idid/releases/latest/download/release-manifest.json';
export const GITHUB_RELEASES_LATEST_URL = 'https://github.com/useidid/idid/releases/latest';
export const NPM_LATEST_URL = 'https://registry.npmjs.org/useidid/latest';
export const EXIT_FOR_UPDATE_MARKER = 'IDID_DESKTOP_EXIT_FOR_UPDATE';
export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 8_000;

export type UpdateInstallKind = 'macos-app' | 'windows-portable' | 'windows-nsis' | 'cli';
export type UpdateAssetKey = 'macos-arm64' | 'macos-x64' | 'windows-x64-portable' | 'windows-x64-setup';
export type UpdateStage = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'applying' | 'error';

export const UPDATE_ASSET_KEYS: readonly UpdateAssetKey[] = [
  'macos-arm64',
  'macos-x64',
  'windows-x64-portable',
  'windows-x64-setup',
];

export interface ReleaseAssetInfo {
  name: string;
  url: string;
  size: number;
  sha256: string;
}

export interface ReleaseManifest {
  version: string;
  tag: string;
  publishedAt: string | null;
  releaseUrl: string;
  assets: Partial<Record<UpdateAssetKey, ReleaseAssetInfo>>;
}

export interface InstallContext {
  isDesktop: boolean;
  installKind: UpdateInstallKind;
  platform: NodeJS.Platform;
  arch: string;
  assetKey: UpdateAssetKey | null;
  desktopExe: string | null;
  desktopPid: number | null;
  targetPath: string | null;
  canAutoApply: boolean;
  blockedReason: { zh: string; en: string } | null;
}

export interface UpdateProgressState {
  stage: UpdateStage;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  error: string | null;
}

export interface UpdateStatusPayload {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  isDesktop: boolean;
  installKind: UpdateInstallKind;
  canAutoApply: boolean;
  blockedReason: { zh: string; en: string } | null;
  asset: ReleaseAssetInfo | null;
  updateCheckEnabled: boolean;
  checkedAt: number | null;
  checkError: string | null;
  demoMode?: boolean;
  progress: UpdateProgressState;
}

interface CachedUpdateCheck {
  checkedAt: number;
  latestVersion: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
  manifest: ReleaseManifest | null;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const BACKUP_BASENAME_RE = /\.idid-update-backup(?:-[A-Za-z0-9._-]+)?$/;

export function readPackageVersion(repoDir: string): string {
  try {
    const raw = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof raw.version === 'string' && raw.version.trim()) return raw.version.trim();
  } catch {
    // fallback below
  }
  return '0.0.0';
}

export function parseSemver(raw: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

/** Compares two semver strings: returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is invalid. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  for (const [x, y] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ] as const) {
    if (x !== y) return x > y ? 1 : -1;
  }

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

export function isNewerVersion(candidate: string | null, current: string): boolean {
  if (!candidate) return false;
  return compareSemver(candidate, current) === 1;
}

/** Strict download URL allowlist: only official GitHub release asset downloads for useidid/idid. */
export function isAllowedDownloadUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.hostname.toLowerCase() !== 'github.com') return false;
  if (u.username || u.password) return false;
  if (!u.pathname.startsWith('/useidid/idid/releases/download/')) return false;
  if (u.pathname.includes('..') || u.pathname.includes('\\')) return false;
  const segments = u.pathname.split('/').filter(Boolean);
  // /useidid/idid/releases/download/<tag>/<filename>
  return segments.length === 6 && segments[4]!.length > 0 && segments[5]!.length > 0;
}

function isAllowedReleaseUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return (
      u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'github.com' &&
      !u.username &&
      !u.password &&
      u.pathname.startsWith('/useidid/idid/releases/')
    );
  } catch {
    return false;
  }
}

export function parseReleaseManifest(raw: unknown): ReleaseManifest | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'string' ? obj.version.trim().replace(/^v/, '') : '';
  if (!version || parseSemver(version) === null) return null;
  const tag = typeof obj.tag === 'string' && obj.tag.trim() ? obj.tag.trim() : `v${version}`;
  const publishedAt = typeof obj.publishedAt === 'string' && obj.publishedAt.trim() ? obj.publishedAt.trim() : null;
  const rawReleaseUrl = typeof obj.releaseUrl === 'string' ? obj.releaseUrl.trim() : '';
  const releaseUrl = isAllowedReleaseUrl(rawReleaseUrl)
    ? rawReleaseUrl
    : `https://github.com/useidid/idid/releases/tag/${encodeURIComponent(tag)}`;

  const assets: Partial<Record<UpdateAssetKey, ReleaseAssetInfo>> = {};
  if (typeof obj.assets === 'object' && obj.assets !== null && !Array.isArray(obj.assets)) {
    const rawAssets = obj.assets as Record<string, unknown>;
    for (const key of UPDATE_ASSET_KEYS) {
      const entry = rawAssets[key];
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      const name = typeof e.name === 'string' ? e.name.trim() : '';
      const url = typeof e.url === 'string' ? e.url.trim() : '';
      const size = typeof e.size === 'number' ? e.size : Number.NaN;
      const sha256 = typeof e.sha256 === 'string' ? e.sha256.trim().toLowerCase() : '';
      if (
        !SAFE_ASSET_NAME_RE.test(name) ||
        !isAllowedDownloadUrl(url) ||
        !Number.isInteger(size) ||
        size <= 0 ||
        !SHA256_RE.test(sha256)
      ) {
        continue;
      }
      assets[key] = { name, url, size, sha256 };
    }
  }

  return { version, tag, publishedAt, releaseUrl, assets };
}

function defaultCheckDirWritable(dir: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(dir, fsConstants.W_OK);
  } catch {
    return false;
  }
  if (platform === 'win32') {
    const probe = join(dir, `.idid-write-probe-${process.pid}-${randomBytes(3).toString('hex')}`);
    try {
      writeFileSync(probe, '');
      rmSync(probe, { force: true });
      return true;
    } catch {
      try {
        rmSync(probe, { force: true });
      } catch {
        // ignore
      }
      return false;
    }
  }
  return true;
}

function findMacOsAppBundle(exePath: string): string | null {
  let cur = exePath.replace(/\/+$/, '');
  while (cur && cur !== '/') {
    if (cur.toLowerCase().endsWith('.app')) return cur;
    const parent = posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export interface DetectInstallOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  existsFn?: (p: string) => boolean;
  isDirWritableFn?: (dir: string) => boolean;
}

export function detectInstallContext(opts: DetectInstallOptions = {}): InstallContext {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const existsFn = opts.existsFn ?? existsSync;
  const isDirWritableFn = opts.isDirWritableFn ?? ((dir) => defaultCheckDirWritable(dir, platform));

  const isDesktop = env.IDID_DESKTOP === '1';
  const desktopExe = env.IDID_DESKTOP_EXE?.trim() || null;
  const rawPid = env.IDID_DESKTOP_PID?.trim();
  const parsedPid = rawPid && /^\d+$/.test(rawPid) ? Number(rawPid) : null;
  const desktopPid = parsedPid && parsedPid > 0 ? parsedPid : null;

  if (!isDesktop) {
    return {
      isDesktop: false,
      installKind: 'cli',
      platform,
      arch,
      assetKey: null,
      desktopExe: null,
      desktopPid: null,
      targetPath: null,
      canAutoApply: false,
      blockedReason: null,
    };
  }

  if (platform === 'darwin') {
    const assetKey: UpdateAssetKey = arch === 'arm64' ? 'macos-arm64' : 'macos-x64';
    const appPath = desktopExe ? findMacOsAppBundle(desktopExe) : null;
    if (!appPath) {
      return {
        isDesktop: true,
        installKind: 'macos-app',
        platform,
        arch,
        assetKey,
        desktopExe,
        desktopPid,
        targetPath: null,
        canAutoApply: false,
        blockedReason: {
          zh: '未识别到当前 .app 应用包路径，请直接从 GitHub 手动下载新版 DMG 安装。',
          en: 'Could not determine the current .app bundle location. Download the new DMG from GitHub manually.',
        },
      };
    }

    const parentDir = posix.dirname(appPath);
    if (appPath.startsWith('/Volumes/') || !isDirWritableFn(parentDir)) {
      return {
        isDesktop: true,
        installKind: 'macos-app',
        platform,
        arch,
        assetKey,
        desktopExe,
        desktopPid,
        targetPath: appPath,
        canAutoApply: false,
        blockedReason: {
          zh: '当前正从只读磁盘镜像或无写入权限的目录运行。请先将 idid.app 移入「应用程序 (/Applications)」文件夹后再一键更新，或手动下载新版 DMG。',
          en: 'Running from a read-only disk image or unwritable folder. Move idid.app to /Applications to enable one-click updates, or download the new DMG manually.',
        },
      };
    }

    return {
      isDesktop: true,
      installKind: 'macos-app',
      platform,
      arch,
      assetKey,
      desktopExe,
      desktopPid,
      targetPath: appPath,
      canAutoApply: true,
      blockedReason: null,
    };
  }

  if (platform === 'win32') {
    const appDir = desktopExe ? win32.dirname(desktopExe) : null;
    if (!appDir) {
      return {
        isDesktop: true,
        installKind: 'windows-portable',
        platform,
        arch,
        assetKey: 'windows-x64-portable',
        desktopExe,
        desktopPid,
        targetPath: null,
        canAutoApply: false,
        blockedReason: {
          zh: '未识别到当前程序目录，请从 GitHub 手动下载最新版本。',
          en: 'Could not determine the current application directory. Download the latest release from GitHub manually.',
        },
      };
    }

    const hasUninstaller =
      existsFn(win32.join(appDir, 'uninstall.exe')) || existsFn(win32.join(appDir, 'Uninstall.exe'));
    if (hasUninstaller) {
      return {
        isDesktop: true,
        installKind: 'windows-nsis',
        platform,
        arch,
        assetKey: 'windows-x64-setup',
        desktopExe,
        desktopPid,
        targetPath: appDir,
        canAutoApply: true,
        blockedReason: null,
      };
    }

    if (!isDirWritableFn(appDir)) {
      return {
        isDesktop: true,
        installKind: 'windows-portable',
        platform,
        arch,
        assetKey: 'windows-x64-portable',
        desktopExe,
        desktopPid,
        targetPath: appDir,
        canAutoApply: false,
        blockedReason: {
          zh: '当前便携版所在目录没有写入权限，无法原地替换文件。请将程序移至可写目录（如桌面或文档目录），或手动下载新版压缩包。',
          en: 'The current portable folder is not writable. Move idid to a writable folder or download the new portable zip manually.',
        },
      };
    }

    return {
      isDesktop: true,
      installKind: 'windows-portable',
      platform,
      arch,
      assetKey: 'windows-x64-portable',
      desktopExe,
      desktopPid,
      targetPath: appDir,
      canAutoApply: true,
      blockedReason: null,
    };
  }

  return {
    isDesktop: true,
    installKind: 'cli',
    platform,
    arch,
    assetKey: null,
    desktopExe,
    desktopPid,
    targetPath: null,
    canAutoApply: false,
    blockedReason: null,
  };
}

/**
 * Strictly validates that a cleanup path is EITHER:
 * 1) inside `tmpRoot` under a directory starting with `idid-update-`, OR
 * 2) a sibling backup whose basename ends with `.idid-update-backup*`.
 */
export function isSafeCleanupPath(candidate: string, tmpRoot = tmpdir()): boolean {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  if (candidate.includes('\0')) return false;
  const trimmed = candidate.trim();
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;

  const abs = resolve(trimmed);
  const parent = dirname(abs);
  if (parent === abs) return false; // never allow filesystem root

  const absTmp = resolve(tmpRoot);
  const rel = relative(absTmp, abs);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    const firstSeg = rel.split(/[\\/]/)[0] ?? '';
    if (firstSeg.startsWith('idid-update-')) return true;
  }

  const base = trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? basename(abs);
  if (BACKUP_BASENAME_RE.test(base)) return true;

  return false;
}

export function writeUpdateCleanupMarker(homeDir: string, paths: string[]): string {
  const markerPath = join(homeDir, 'update-cleanup.json');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const existing: string[] = [];
  if (existsSync(markerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { paths?: unknown };
      if (Array.isArray(parsed.paths)) {
        for (const item of parsed.paths) {
          if (typeof item === 'string' && item.trim()) existing.push(item.trim());
        }
      }
    } catch {
      // overwrite corrupt marker
    }
  }
  const merged = [...new Set([...existing, ...paths])];
  writeFileSync(markerPath, `${JSON.stringify({ paths: merged }, null, 2)}\n`, { mode: 0o600 });
  return markerPath;
}

/**
 * Deletes leftover temporary update directories and sibling backup bundles recorded in
 * `~/.idid/update-cleanup.json`. Rejects any path outside the strict allowlist.
 */
export function cleanupPendingUpdateArtifacts(
  homeDir: string,
  opts: { tmpRoot?: string } = {},
): { cleaned: string[]; rejected: string[]; remaining: string[] } {
  const markerPath = join(homeDir, 'update-cleanup.json');
  const tmpRoot = opts.tmpRoot ?? tmpdir();
  const cleaned: string[] = [];
  const rejected: string[] = [];
  const remaining: string[] = [];

  if (!existsSync(markerPath)) {
    return { cleaned, rejected, remaining };
  }

  let paths: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { paths?: unknown };
    if (Array.isArray(parsed.paths)) {
      paths = parsed.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
    }
  } catch {
    try {
      rmSync(markerPath, { force: true });
    } catch {
      // ignore
    }
    return { cleaned, rejected, remaining };
  }

  for (const rawPath of paths) {
    if (!isSafeCleanupPath(rawPath, tmpRoot)) {
      rejected.push(rawPath);
      continue;
    }
    if (!existsSync(rawPath)) {
      cleaned.push(rawPath);
      continue;
    }
    try {
      rmSync(rawPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      if (existsSync(rawPath)) remaining.push(rawPath);
      else cleaned.push(rawPath);
    } catch {
      remaining.push(rawPath);
    }
  }

  try {
    if (remaining.length === 0) {
      rmSync(markerPath, { force: true });
    } else {
      writeFileSync(markerPath, `${JSON.stringify({ paths: remaining }, null, 2)}\n`, { mode: 0o600 });
    }
  } catch {
    // ignore marker update failure
  }

  return { cleaned, rejected, remaining };
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildMacOsSwapScript(params: {
  targetApp: string;
  stagedApp: string;
  backupApp: string;
  tempDir: string;
  desktopPid: number | null;
}): string {
  const pid = params.desktopPid && params.desktopPid > 0 ? String(params.desktopPid) : '';
  return [
    '#!/bin/sh',
    'set -u',
    `TARGET_APP=${shQuote(params.targetApp)}`,
    `STAGED_APP=${shQuote(params.stagedApp)}`,
    `BACKUP_APP=${shQuote(params.backupApp)}`,
    `TEMP_DIR=${shQuote(params.tempDir)}`,
    `DESKTOP_PID=${shQuote(pid)}`,
    '',
    'if [ -n "$DESKTOP_PID" ]; then',
    '  i=0',
    '  while [ "$i" -lt 30 ]; do',
    '    if ! kill -0 "$DESKTOP_PID" 2>/dev/null; then',
    '      break',
    '    fi',
    '    sleep 0.5',
    '    i=$((i + 1))',
    '  done',
    'fi',
    '',
    'rm -rf "$BACKUP_APP" 2>/dev/null || true',
    'if mv "$TARGET_APP" "$BACKUP_APP"; then',
    '  if mv "$STAGED_APP" "$TARGET_APP"; then',
    '    open -n "$TARGET_APP" >/dev/null 2>&1 || open "$TARGET_APP" >/dev/null 2>&1 || true',
    '    rm -rf "$BACKUP_APP" "$TEMP_DIR" >/dev/null 2>&1 || true',
    '    exit 0',
    '  else',
    '    mv "$BACKUP_APP" "$TARGET_APP" >/dev/null 2>&1 || true',
    '    open -n "$TARGET_APP" >/dev/null 2>&1 || open "$TARGET_APP" >/dev/null 2>&1 || true',
    '    rm -rf "$TEMP_DIR" >/dev/null 2>&1 || true',
    '    exit 1',
    '  fi',
    'else',
    '  open -n "$TARGET_APP" >/dev/null 2>&1 || open "$TARGET_APP" >/dev/null 2>&1 || true',
    '  rm -rf "$TEMP_DIR" >/dev/null 2>&1 || true',
    '  exit 1',
    'fi',
    '',
  ].join('\n');
}

export function buildWindowsPortableSwapScript(params: {
  targetDir: string;
  stagedDir: string;
  backupDir: string;
  tempDir: string;
  desktopPid: number | null;
}): string {
  const pid = params.desktopPid && params.desktopPid > 0 ? String(params.desktopPid) : '0';
  return [
    "$ErrorActionPreference = 'Stop'",
    `$targetDir = ${psQuote(params.targetDir)}`,
    `$stagedDir = ${psQuote(params.stagedDir)}`,
    `$backupDir = ${psQuote(params.backupDir)}`,
    `$tempDir = ${psQuote(params.tempDir)}`,
    `$desktopPid = ${pid}`,
    "$items = @('idid.exe', 'idid-node.exe', 'resources')",
    '',
    'function Wait-ProcessesExit {',
    '  $deadline = (Get-Date).AddSeconds(20)',
    '  $normDir = $targetDir.TrimEnd("\\").ToLowerInvariant()',
    '  while ((Get-Date) -lt $deadline) {',
    '    $busy = $false',
    '    if ($desktopPid -gt 0 -and (Get-Process -Id $desktopPid -ErrorAction SilentlyContinue)) {',
    '      $busy = $true',
    '    }',
    '    if (-not $busy) {',
    "      $sidecars = Get-Process -Name 'idid-node' -ErrorAction SilentlyContinue | Where-Object {",
    '        try { $_.Path -and $_.Path.ToLowerInvariant().StartsWith($normDir) } catch { $false }',
    '      }',
    '      if ($sidecars) { $busy = $true }',
    '    }',
    '    if (-not $busy) { break }',
    '    Start-Sleep -Milliseconds 350',
    '  }',
    '}',
    '',
    'function Move-WithRetry([string]$src, [string]$dst) {',
    '  for ($attempt = 0; $attempt -lt 10; $attempt++) {',
    '    try {',
    '      Move-Item -LiteralPath $src -Destination $dst -Force',
    '      return',
    '    } catch {',
    '      if ($attempt -eq 9) { throw }',
    '      Start-Sleep -Milliseconds 300',
    '    }',
    '  }',
    '}',
    '',
    'Wait-ProcessesExit',
    'if (Test-Path -LiteralPath $backupDir) {',
    '  Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue',
    '}',
    'New-Item -ItemType Directory -Path $backupDir -Force | Out-Null',
    '$backedUp = @()',
    '$installed = @()',
    '',
    'try {',
    '  foreach ($item in $items) {',
    '    $src = Join-Path $targetDir $item',
    '    if (Test-Path -LiteralPath $src) {',
    '      Move-WithRetry $src (Join-Path $backupDir $item)',
    '      $backedUp += $item',
    '    }',
    '  }',
    '  foreach ($item in $items) {',
    '    $newSrc = Join-Path $stagedDir $item',
    '    $newDst = Join-Path $targetDir $item',
    '    Move-WithRetry $newSrc $newDst',
    '    $installed += $item',
    '  }',
    '} catch {',
    '  foreach ($item in $installed) {',
    '    $badDst = Join-Path $targetDir $item',
    '    if (Test-Path -LiteralPath $badDst) {',
    '      Remove-Item -LiteralPath $badDst -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '  }',
    '  foreach ($item in $backedUp) {',
    '    $bakSrc = Join-Path $backupDir $item',
    '    if (Test-Path -LiteralPath $bakSrc) {',
    '      try { Move-Item -LiteralPath $bakSrc -Destination (Join-Path $targetDir $item) -Force } catch {}',
    '    }',
    '  }',
    "  $oldExe = Join-Path $targetDir 'idid.exe'",
    '  if (Test-Path -LiteralPath $oldExe) {',
    '    Start-Process -FilePath $oldExe -WorkingDirectory $targetDir',
    '  }',
    '  Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue',
    '  Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue',
    '  exit 1',
    '}',
    '',
    "$newExe = Join-Path $targetDir 'idid.exe'",
    'Start-Process -FilePath $newExe -WorkingDirectory $targetDir',
    'Start-Sleep -Milliseconds 500',
    'Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue',
    'Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue',
    'exit 0',
    '',
  ].join('\r\n');
}

function parseVersionFromReleaseRedirectUrl(finalUrl: string): { version: string; releaseUrl: string } | null {
  try {
    const u = new URL(finalUrl);
    if (u.hostname.toLowerCase() !== 'github.com') return null;
    const m = /\/useidid\/idid\/releases\/tag\/(v?[^/?#]+)/i.exec(u.pathname);
    if (!m?.[1]) return null;
    const tag = decodeURIComponent(m[1]);
    const version = tag.replace(/^v/i, '');
    if (parseSemver(version) === null) return null;
    return { version, releaseUrl: `https://github.com/useidid/idid/releases/tag/${encodeURIComponent(tag)}` };
  } catch {
    return null;
  }
}

function locateWindowsPortableRoot(extractDir: string): string | null {
  if (existsSync(join(extractDir, 'idid.exe'))) return extractDir;
  for (const entry of readdirSync(extractDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const candidate = join(extractDir, entry.name);
      if (existsSync(join(candidate, 'idid.exe'))) return candidate;
    }
  }
  return null;
}

export interface UpdateManagerOptions {
  currentVersion: string;
  homeDir: string;
  getUpdateCheckEnabled: () => boolean;
  demoMode?: boolean;
  tmpRoot?: string;
  installContext?: InstallContext;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  execFileFn?: (file: string, args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;
  spawnDetachedFn?: (command: string, args: string[], options?: { windowsHide?: boolean }) => void;
  onExitForUpdate?: () => void;
}

export class UpdateManager {
  private readonly currentVersion: string;
  private readonly homeDir: string;
  private readonly getUpdateCheckEnabled: () => boolean;
  private readonly demoMode: boolean;
  private readonly tmpRoot: string;
  private readonly installContext: InstallContext;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly execFileFn: (
    file: string,
    args: string[],
    options?: Record<string, unknown>,
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly spawnDetachedFn: (command: string, args: string[], options?: { windowsHide?: boolean }) => void;
  private readonly onExitForUpdate: () => void;

  private cached: CachedUpdateCheck | null = null;
  private lastCheckError: string | null = null;
  private inflightCheck: Promise<UpdateStatusPayload> | null = null;
  private abortController: AbortController | null = null;
  private activeTempDir: string | null = null;
  private cancelRequested = false;

  private progress: UpdateProgressState = {
    stage: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    error: null,
  };

  constructor(opts: UpdateManagerOptions) {
    this.currentVersion = opts.currentVersion;
    this.homeDir = opts.homeDir;
    this.getUpdateCheckEnabled = opts.getUpdateCheckEnabled;
    this.demoMode = Boolean(opts.demoMode);
    this.tmpRoot = opts.tmpRoot ?? tmpdir();
    this.installContext = opts.installContext ?? detectInstallContext();
    this.fetchFn = opts.fetchFn ?? fetch;
    this.nowFn = opts.nowFn ?? Date.now;
    this.execFileFn =
      opts.execFileFn ??
      (async (file, args, options) => {
        const res = await execFileAsync(file, args, { encoding: 'utf8', ...options });
        return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
      });
    this.spawnDetachedFn =
      opts.spawnDetachedFn ??
      ((command, args, options) => {
        const child = nodeSpawn(command, args, {
          detached: true,
          stdio: 'ignore',
          windowsHide: options?.windowsHide ?? true,
        });
        child.unref();
      });
    this.onExitForUpdate =
      opts.onExitForUpdate ??
      (() => {
        process.stdout.write(`${EXIT_FOR_UPDATE_MARKER}\n`);
      });

    if (!this.demoMode) {
      this.cached = this.readCacheFile();
    }
  }

  private cachePath(): string {
    return join(this.homeDir, 'update-check.json');
  }

  private readCacheFile(): CachedUpdateCheck | null {
    const file = this.cachePath();
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CachedUpdateCheck>;
      if (typeof parsed.checkedAt !== 'number' || !Number.isFinite(parsed.checkedAt)) return null;
      const manifest = parsed.manifest ? parseReleaseManifest(parsed.manifest) : null;
      return {
        checkedAt: parsed.checkedAt,
        latestVersion: typeof parsed.latestVersion === 'string' ? parsed.latestVersion : manifest?.version ?? null,
        releaseUrl: typeof parsed.releaseUrl === 'string' ? parsed.releaseUrl : manifest?.releaseUrl ?? null,
        publishedAt: typeof parsed.publishedAt === 'string' ? parsed.publishedAt : manifest?.publishedAt ?? null,
        manifest,
      };
    } catch {
      return null;
    }
  }

  private writeCacheFile(entry: CachedUpdateCheck): void {
    try {
      mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
      writeFileSync(this.cachePath(), `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // non-fatal cache write error
    }
  }

  public snapshot(): UpdateStatusPayload {
    const updateCheckEnabled = this.getUpdateCheckEnabled();
    if (this.demoMode) {
      return {
        currentVersion: this.currentVersion,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: null,
        publishedAt: null,
        isDesktop: false,
        installKind: 'cli',
        canAutoApply: false,
        blockedReason: null,
        asset: null,
        updateCheckEnabled,
        checkedAt: null,
        checkError: null,
        demoMode: true,
        progress: { stage: 'idle', downloadedBytes: 0, totalBytes: 0, percent: 0, error: null },
      };
    }

    const latestVersion = this.cached?.latestVersion ?? null;
    const hasUpdate = isNewerVersion(latestVersion, this.currentVersion);
    const assetKey = this.installContext.assetKey;
    const matchedAsset = assetKey && this.cached?.manifest?.assets[assetKey] ? this.cached.manifest.assets[assetKey]! : null;
    const canAutoApply = Boolean(hasUpdate && this.installContext.canAutoApply && matchedAsset !== null);

    let blockedReason = this.installContext.blockedReason;
    if (hasUpdate && this.installContext.isDesktop && this.installContext.canAutoApply && !matchedAsset) {
      blockedReason = {
        zh: '当前版本的自动更新清单暂不可用，请直接前往 GitHub Release 手动下载对应安装包。',
        en: 'The release manifest for this version is unavailable. Download the installer directly from GitHub Releases.',
      };
    }

    return {
      currentVersion: this.currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl: this.cached?.releaseUrl ?? null,
      publishedAt: this.cached?.publishedAt ?? null,
      isDesktop: this.installContext.isDesktop,
      installKind: this.installContext.installKind,
      canAutoApply,
      blockedReason: hasUpdate ? blockedReason : null,
      asset: matchedAsset,
      updateCheckEnabled,
      checkedAt: this.cached?.checkedAt ?? null,
      checkError: this.lastCheckError,
      progress: { ...this.progress },
    };
  }

  public async check(force = false): Promise<UpdateStatusPayload> {
    if (this.demoMode) return this.snapshot();

    // While an update download/apply is active, return live progress immediately without network check.
    if (
      this.progress.stage === 'downloading' ||
      this.progress.stage === 'verifying' ||
      this.progress.stage === 'extracting' ||
      this.progress.stage === 'applying'
    ) {
      return this.snapshot();
    }

    const updateCheckEnabled = this.getUpdateCheckEnabled();
    if (!force && !updateCheckEnabled) {
      return this.snapshot();
    }

    const now = this.nowFn();
    if (!force && this.cached && now - this.cached.checkedAt < UPDATE_CACHE_TTL_MS) {
      return this.snapshot();
    }

    if (this.inflightCheck) return this.inflightCheck;

    this.inflightCheck = this.fetchLatestRelease()
      .then((result) => {
        this.cached = result;
        this.lastCheckError = null;
        this.writeCacheFile(result);
        return this.snapshot();
      })
      .catch((err) => {
        this.lastCheckError = (err as Error)?.message || 'Failed to check for updates';
        return this.snapshot();
      })
      .finally(() => {
        this.inflightCheck = null;
      });

    return this.inflightCheck;
  }

  private async fetchLatestRelease(): Promise<CachedUpdateCheck> {
    const now = this.nowFn();
    const headers = { 'User-Agent': `idid/${this.currentVersion}`, Accept: 'application/json' };

    // 1. Primary: GitHub Release CDN manifest (zero API rate-limit issues)
    const manifestRes = await this.fetchFn(UPDATE_MANIFEST_URL, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (manifestRes.ok) {
      const json = (await manifestRes.json()) as unknown;
      const manifest = parseReleaseManifest(json);
      if (manifest) {
        return {
          checkedAt: now,
          latestVersion: manifest.version,
          releaseUrl: manifest.releaseUrl,
          publishedAt: manifest.publishedAt,
          manifest,
        };
      }
    }

    // 2. Fallback when release-manifest.json is 404 (e.g., older releases)
    if (manifestRes.status === 404) {
      if (this.installContext.isDesktop) {
        const latestRes = await this.fetchFn(GITHUB_RELEASES_LATEST_URL, {
          headers: { 'User-Agent': `idid/${this.currentVersion}` },
          redirect: 'follow',
          signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
        });
        if (latestRes.ok) {
          const parsed = parseVersionFromReleaseRedirectUrl(latestRes.url);
          if (parsed) {
            return {
              checkedAt: now,
              latestVersion: parsed.version,
              releaseUrl: parsed.releaseUrl,
              publishedAt: null,
              manifest: null,
            };
          }
        }
      } else {
        const npmRes = await this.fetchFn(NPM_LATEST_URL, {
          headers,
          signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
        });
        if (npmRes.ok) {
          const npmData = (await npmRes.json()) as { version?: unknown };
          const version = typeof npmData.version === 'string' ? npmData.version.trim() : '';
          if (version && parseSemver(version) !== null) {
            return {
              checkedAt: now,
              latestVersion: version,
              releaseUrl: `https://github.com/useidid/idid/releases/tag/v${encodeURIComponent(version)}`,
              publishedAt: null,
              manifest: null,
            };
          }
        }
      }
    }

    throw new Error(`Update check failed (HTTP ${manifestRes.status})`);
  }

  public async startApply(): Promise<UpdateStatusPayload> {
    if (this.demoMode) {
      throw new Error('Updates are unavailable in Demo mode.');
    }
    if (
      this.progress.stage === 'downloading' ||
      this.progress.stage === 'verifying' ||
      this.progress.stage === 'extracting' ||
      this.progress.stage === 'applying'
    ) {
      return this.snapshot();
    }

    // Ensure fresh status if not cached yet
    if (!this.cached) {
      await this.check(true);
    }

    const status = this.snapshot();
    if (!status.hasUpdate) {
      throw new Error('Already on the latest version.');
    }
    if (!status.canAutoApply || !status.asset) {
      throw new Error(status.blockedReason?.en || 'Automatic update is not supported for this installation.');
    }
    if (!isAllowedDownloadUrl(status.asset.url)) {
      throw new Error('Download URL rejected by security allowlist.');
    }

    const asset = status.asset;
    const version = status.latestVersion!;
    this.cancelRequested = false;
    this.progress = {
      stage: 'downloading',
      downloadedBytes: 0,
      totalBytes: asset.size,
      percent: 0,
      error: null,
    };

    const tempDir = join(this.tmpRoot, `idid-update-${version}-${randomBytes(4).toString('hex')}`);
    this.activeTempDir = tempDir;

    void this.runApplyPipeline(tempDir, asset);
    return this.snapshot();
  }

  public cancelApply(): UpdateStatusPayload {
    if (this.progress.stage !== 'downloading') {
      return this.snapshot();
    }
    this.cancelRequested = true;
    this.abortController?.abort();
    this.abortController = null;
    if (this.activeTempDir) {
      try {
        rmSync(this.activeTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // best-effort immediate cleanup
      }
      this.activeTempDir = null;
    }
    this.progress = { stage: 'idle', downloadedBytes: 0, totalBytes: 0, percent: 0, error: null };
    return this.snapshot();
  }

  /** Exposed for direct deterministic testing of the full download/verify/extract/apply pipeline. */
  public async runApplyPipeline(tempDir: string, asset: ReleaseAssetInfo): Promise<void> {
    const ac = new AbortController();
    this.abortController = ac;
    let shouldKeepTempDir = false;

    try {
      mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      const archivePath = join(tempDir, asset.name);

      // 1. Stream download + live SHA-256 hash
      const res = await this.fetchFn(asset.url, {
        headers: { 'User-Agent': `idid/${this.currentVersion}` },
        redirect: 'follow',
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`Download failed (HTTP ${res.status})`);
      }

      const contentLength = Number(res.headers.get('content-length') || 0);
      const totalBytes = contentLength > 0 ? contentLength : asset.size;
      this.progress = {
        stage: 'downloading',
        downloadedBytes: 0,
        totalBytes,
        percent: 0,
        error: null,
      };

      const hash = createHash('sha256');
      const out = createWriteStream(archivePath, { mode: 0o600 });
      let downloadedBytes = 0;

      try {
        const reader = res.body.getReader();
        while (true) {
          if (this.cancelRequested) {
            await reader.cancel().catch(() => {});
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            hash.update(value);
            downloadedBytes += value.byteLength;
            const okToContinue = out.write(value);
            if (!okToContinue) {
              await new Promise<void>((resDrain) => out.once('drain', resDrain));
            }
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
            this.progress = {
              stage: 'downloading',
              downloadedBytes,
              totalBytes,
              percent,
              error: null,
            };
          }
        }
        await new Promise<void>((resEnd, rejEnd) => {
          out.once('error', rejEnd);
          out.end(() => resEnd());
        });
      } catch (streamErr) {
        out.destroy();
        throw streamErr;
      }

      if (this.cancelRequested) {
        this.progress = { stage: 'idle', downloadedBytes: 0, totalBytes: 0, percent: 0, error: null };
        return;
      }

      // 2. Mandatory SHA-256 verification
      this.progress = {
        stage: 'verifying',
        downloadedBytes,
        totalBytes: Math.max(totalBytes, downloadedBytes),
        percent: 100,
        error: null,
      };
      const actualSha256 = hash.digest('hex').toLowerCase();
      if (actualSha256 !== asset.sha256.toLowerCase()) {
        throw new Error(`SHA-256 checksum mismatch (expected ${asset.sha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…)`);
      }

      // 3. Pre-flight extract & validate before touching existing app
      this.progress = {
        stage: 'extracting',
        downloadedBytes,
        totalBytes: Math.max(totalBytes, downloadedBytes),
        percent: 100,
        error: null,
      };

      const kind = this.installContext.installKind;
      const cleanupPaths: string[] = [tempDir];
      let launchSwap: () => void;

      if (kind === 'macos-app') {
        const targetApp = this.installContext.targetPath!;
        const mountDir = join(tempDir, 'mnt');
        const stageDir = join(tempDir, 'stage');
        mkdirSync(mountDir, { recursive: true, mode: 0o700 });
        mkdirSync(stageDir, { recursive: true, mode: 0o700 });
        const stagedApp = join(stageDir, 'idid.app');

        await this.execFileFn('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mountDir, archivePath]);
        try {
          const entries = readdirSync(mountDir);
          const appName = entries.find((e) => e === 'idid.app') ?? entries.find((e) => e.endsWith('.app'));
          if (!appName) {
            throw new Error('No .app bundle found inside downloaded DMG');
          }
          await this.execFileFn('ditto', [join(mountDir, appName), stagedApp]);
        } finally {
          await this.execFileFn('hdiutil', ['detach', mountDir, '-force']).catch(() => {});
        }

        // Delete downloaded DMG immediately after staging to free disk space
        rmSync(archivePath, { force: true });

        // Strip quarantine attribute and verify code signature strictly before swap
        await this.execFileFn('xattr', ['-dr', 'com.apple.quarantine', stagedApp]).catch(() => {});
        await this.execFileFn('codesign', ['--verify', '--deep', '--strict', stagedApp]);

        const backupApp = `${targetApp}.idid-update-backup-${this.nowFn()}`;
        cleanupPaths.push(backupApp);
        const scriptPath = join(tempDir, 'apply-update.sh');
        const script = buildMacOsSwapScript({
          targetApp,
          stagedApp,
          backupApp,
          tempDir,
          desktopPid: this.installContext.desktopPid,
        });
        writeFileSync(scriptPath, script, { mode: 0o700 });
        launchSwap = () => {
          this.spawnDetachedFn('/bin/sh', [scriptPath]);
        };
      } else if (kind === 'windows-portable') {
        const targetDir = this.installContext.targetPath!;
        const extractDir = join(tempDir, 'extract');
        mkdirSync(extractDir, { recursive: true });
        await this.execFileFn(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `Expand-Archive -LiteralPath ${psQuote(archivePath)} -DestinationPath ${psQuote(extractDir)} -Force`,
          ],
          { windowsHide: true },
        );

        const stagedDir = locateWindowsPortableRoot(extractDir);
        if (!stagedDir) {
          throw new Error('Extracted archive does not contain idid.exe');
        }
        const requiredFiles = [
          join(stagedDir, 'idid.exe'),
          join(stagedDir, 'idid-node.exe'),
          join(stagedDir, 'resources', 'app', 'dist', 'cli.js'),
          join(stagedDir, 'resources', 'app', 'web', 'dist', 'index.html'),
        ];
        for (const reqFile of requiredFiles) {
          if (!existsSync(reqFile)) {
            throw new Error(`Incomplete portable package: missing ${relative(stagedDir, reqFile)}`);
          }
        }

        // Delete downloaded ZIP immediately after extracting & validating
        rmSync(archivePath, { force: true });

        const backupDir = win32.join(targetDir, `.idid-update-backup-${this.nowFn()}`);
        cleanupPaths.push(backupDir);
        const scriptPath = join(tempDir, 'apply-update.ps1');
        const script = buildWindowsPortableSwapScript({
          targetDir,
          stagedDir,
          backupDir,
          tempDir,
          desktopPid: this.installContext.desktopPid,
        });
        // UTF-8 with BOM ensures Windows PowerShell 5.1 reads non-ASCII user paths reliably
        writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8');
        launchSwap = () => {
          this.spawnDetachedFn(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
            { windowsHide: true },
          );
        };
      } else if (kind === 'windows-nsis') {
        if (!existsSync(archivePath) || statSync(archivePath).size <= 0) {
          throw new Error('Downloaded installer file is missing or empty');
        }
        launchSwap = () => {
          this.spawnDetachedFn(archivePath, [], { windowsHide: false });
        };
      } else {
        throw new Error(`Unsupported automatic update kind: ${kind}`);
      }

      // 4. Record double-insurance cleanup marker BEFORE launching detached updater
      writeUpdateCleanupMarker(this.homeDir, cleanupPaths);
      shouldKeepTempDir = true;

      this.progress = {
        stage: 'applying',
        downloadedBytes,
        totalBytes: Math.max(totalBytes, downloadedBytes),
        percent: 100,
        error: null,
      };

      launchSwap();

      // Give the browser a brief window to poll `stage: 'applying'` before closing cleanly
      setTimeout(() => {
        this.onExitForUpdate();
      }, 250);
    } catch (err) {
      if (this.cancelRequested || (err as Error)?.name === 'AbortError') {
        this.progress = { stage: 'idle', downloadedBytes: 0, totalBytes: 0, percent: 0, error: null };
      } else {
        this.progress = {
          stage: 'error',
          downloadedBytes: this.progress.downloadedBytes,
          totalBytes: this.progress.totalBytes,
          percent: this.progress.percent,
          error: (err as Error)?.message || 'Update failed',
        };
      }
    } finally {
      this.abortController = null;
      if (!shouldKeepTempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // ignore
        }
        if (this.activeTempDir === tempDir) this.activeTempDir = null;
      }
    }
  }
}
