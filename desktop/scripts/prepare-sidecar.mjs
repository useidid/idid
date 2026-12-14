#!/usr/bin/env node
/**
 * Stages the minimal idid runtime (`dist/`, `web/dist/`, `skills/`, `package.json`)
 * into `desktop/src-tauri/resources/app/` and a single stripped portable Node 22+
 * executable (SHA-256 verified against nodejs.org) into Tauri's `externalBin` path
 * `desktop/src-tauri/binaries/idid-node-<target-triple>[.exe]`.
 *
 * Usage:
 *   node desktop/scripts/prepare-sidecar.mjs [--target <rust-triple>] [--node-version 22.24.0]
 *   node desktop/scripts/prepare-sidecar.mjs --use-local-node
 *   node desktop/scripts/prepare-sidecar.mjs --node-path /path/to/node
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_NODE_VERSION = '22.24.0';

const TARGET_MAP = {
  'aarch64-apple-darwin': {
    nodePlatform: 'darwin',
    nodeArch: 'arm64',
    ext: 'tar.gz',
    binaryRelInArchive: 'bin/node',
    windows: false,
  },
  'x86_64-apple-darwin': {
    nodePlatform: 'darwin',
    nodeArch: 'x64',
    ext: 'tar.gz',
    binaryRelInArchive: 'bin/node',
    windows: false,
  },
  'x86_64-pc-windows-msvc': {
    nodePlatform: 'win',
    nodeArch: 'x64',
    ext: 'zip',
    binaryRelInArchive: 'node.exe',
    windows: true,
  },
};

function defaultTargetTriple() {
  if (process.platform === 'darwin') {
    return process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  }
  if (process.platform === 'win32') {
    return 'x86_64-pc-windows-msvc';
  }
  throw new Error(
    `Unsupported host platform "${process.platform}". Pass --target explicitly (${Object.keys(TARGET_MAP).join(', ')}).`,
  );
}

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(rawLine.trim());
    if (match?.[1] && match[2]) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function extractNodeBinary({ archivePath, extractDir, archivePrefix, targetSpec }) {
  const innerPath = `${archivePrefix}/${targetSpec.binaryRelInArchive}`;
  if (targetSpec.ext === 'tar.gz') {
    const res = spawnSync('tar', ['-xzf', archivePath, '-C', extractDir, innerPath], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`tar extract failed: ${res.stderr || res.stdout || `exit ${res.status}`}`);
    }
    return join(extractDir, archivePrefix, ...targetSpec.binaryRelInArchive.split('/'));
  }

  // .zip archive (Windows x64)
  if (process.platform === 'win32') {
    const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`;
    const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`PowerShell Expand-Archive failed: ${res.stderr || res.stdout || `exit ${res.status}`}`);
    }
  } else {
    const res = spawnSync('unzip', ['-q', archivePath, innerPath, '-d', extractDir], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`unzip failed: ${res.stderr || res.stdout || `exit ${res.status}`}`);
    }
  }
  return join(extractDir, archivePrefix, ...targetSpec.binaryRelInArchive.split('/'));
}

async function main() {
  const { values } = parseArgs({
    options: {
      target: { type: 'string' },
      'node-version': { type: 'string', default: DEFAULT_NODE_VERSION },
      'node-path': { type: 'string' },
      'use-local-node': { type: 'boolean', default: false },
    },
  });

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const desktopDir = resolve(scriptDir, '..');
  const repoRoot = resolve(desktopDir, '..');
  const resourcesDir = join(desktopDir, 'src-tauri', 'resources');
  const binariesDir = join(desktopDir, 'src-tauri', 'binaries');
  const appDestDir = join(resourcesDir, 'app');

  const targetTriple = values.target?.trim() || defaultTargetTriple();
  const targetSpec = TARGET_MAP[targetTriple];
  if (!targetSpec) {
    throw new Error(`Unsupported --target "${targetTriple}". Expected one of: ${Object.keys(TARGET_MAP).join(', ')}`);
  }

  const nodeVersion = (values['node-version'] || DEFAULT_NODE_VERSION).trim().replace(/^v/, '');
  const cliEntry = join(repoRoot, 'dist', 'cli.js');
  const webIndex = join(repoRoot, 'web', 'dist', 'index.html');
  if (!existsSync(cliEntry) || !existsSync(webIndex)) {
    throw new Error('Missing dist/cli.js or web/dist/index.html. Run "npm run build" in the repository root first.');
  }

  // Clean and stage minimal app runtime + Tauri externalBin directory
  rmSync(resourcesDir, { recursive: true, force: true });
  rmSync(binariesDir, { recursive: true, force: true });
  mkdirSync(appDestDir, { recursive: true });
  mkdirSync(binariesDir, { recursive: true });

  copyFileSync(join(repoRoot, 'package.json'), join(appDestDir, 'package.json'));
  cpSync(join(repoRoot, 'dist'), join(appDestDir, 'dist'), { recursive: true });
  cpSync(join(repoRoot, 'web', 'dist'), join(appDestDir, 'web', 'dist'), { recursive: true });
  cpSync(join(repoRoot, 'skills'), join(appDestDir, 'skills'), { recursive: true });

  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const externalBinName = `idid-node-${targetTriple}${targetSpec.windows ? '.exe' : ''}`;
  const destFile = join(binariesDir, externalBinName);
  let stagedNodePath = null;
  let bundledNodeVersion = null;

  if (values['node-path'] || values['use-local-node']) {
    const srcNode = resolve(values['node-path'] || process.execPath);
    if (!existsSync(srcNode)) {
      throw new Error(`--node-path does not exist: ${srcNode}`);
    }
    copyFileSync(srcNode, destFile);
    if (!targetSpec.windows) chmodSync(destFile, 0o755);
    stagedNodePath = destFile;
    bundledNodeVersion = values['use-local-node'] ? process.version : 'custom';
  } else {
    const archivePrefix = `node-v${nodeVersion}-${targetSpec.nodePlatform}-${targetSpec.nodeArch}`;
    const archiveName = `${archivePrefix}.${targetSpec.ext}`;
    const baseUrl = `https://nodejs.org/dist/v${nodeVersion}`;

    console.log(`[prepare-sidecar] Downloading ${archiveName} and SHASUMS256.txt...`);
    const [sumsBuf, archiveBuf] = await Promise.all([
      fetchBuffer(`${baseUrl}/SHASUMS256.txt`),
      fetchBuffer(`${baseUrl}/${archiveName}`),
    ]);

    const sums = parseSha256Sums(sumsBuf.toString('utf8'));
    const expectedHash = sums.get(archiveName);
    if (!expectedHash) {
      throw new Error(`Could not find ${archiveName} in ${baseUrl}/SHASUMS256.txt`);
    }
    const actualHash = sha256Hex(archiveBuf);
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedHash}, got ${actualHash}`);
    }
    console.log(`[prepare-sidecar] Verified SHA-256 for ${archiveName}`);

    const workTmp = mkdtempSync(join(tmpdir(), 'idid-node-stage-'));
    try {
      const archivePath = join(workTmp, archiveName);
      writeFileSync(archivePath, archiveBuf);
      const extracted = extractNodeBinary({
        archivePath,
        extractDir: workTmp,
        archivePrefix,
        targetSpec,
      });
      if (!existsSync(extracted)) {
        throw new Error(`Extracted Node binary not found at ${extracted}`);
      }
      copyFileSync(extracted, destFile);
      if (!targetSpec.windows) chmodSync(destFile, 0o755);
      stagedNodePath = destFile;
      bundledNodeVersion = `v${nodeVersion}`;
    } finally {
      rmSync(workTmp, { recursive: true, force: true });
    }
  }

  writeFileSync(
    join(resourcesDir, 'sidecar-manifest.json'),
    `${JSON.stringify(
      {
        ididVersion: pkg.version,
        target: targetTriple,
        externalBin: externalBinName,
        nodeVersion: bundledNodeVersion,
        stagedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );

  const nodeSizeMb = `${(statSync(stagedNodePath).size / (1024 * 1024)).toFixed(1)} MB`;
  console.log(
    `[prepare-sidecar] Ready: target=${targetTriple}, app=v${pkg.version}, bin=${externalBinName}, node=${bundledNodeVersion} (${nodeSizeMb})`,
  );
}

main().catch((err) => {
  console.error(`[prepare-sidecar] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
