#!/usr/bin/env node
/**
 * Unified zero-config launcher for `idid` (`npm start`, `npm run demo`, `npm run sync`, etc.).
 *
 * - Enforces Node >= 22.16 and automatically enables `--experimental-strip-types` on 22.16–22.17.
 * - For web-serving commands (`start`, `serve`, `demo`), automatically installs `web/node_modules`
 *   and builds `web/dist` on first run if missing so strangers can run `git clone && npm install && npm start`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [major, minor] = process.versions.node.split('.').map(Number);

if ((major ?? 0) < 22 || ((major ?? 0) === 22 && (minor ?? 0) < 16)) {
  console.error(
    `idid requires Node.js >= 22.16 (found v${process.versions.node}) for built-in node:sqlite & TypeScript support.`,
  );
  process.exit(1);
}

const rawArgs = process.argv.slice(2);
const cmd = rawArgs[0] ?? 'serve';
const mappedArgs = cmd === 'start' ? ['serve', ...rawArgs.slice(1)] : rawArgs.length === 0 ? ['serve'] : rawArgs;

function ensureWebBuilt(showSteps) {
  const distIndex = join(rootDir, 'web', 'dist', 'index.html');
  if (existsSync(distIndex)) {
    if (showSteps) console.log('[1/3] Web UI ready');
    return;
  }

  const isWin = process.platform === 'win32';
  const npmCmd = isWin ? 'npm.cmd' : 'npm';
  const webNodeModules = join(rootDir, 'web', 'node_modules');
  if (!existsSync(webNodeModules)) {
    console.log(
      showSteps
        ? '[1/3] Preparing web UI — installing frontend dependencies (first run only)...'
        : 'Installing web UI dependencies (first run only)...',
    );
    const installRes = spawnSync(npmCmd, ['--prefix', 'web', 'install', '--no-audit', '--no-fund'], {
      cwd: rootDir,
      stdio: 'inherit',
      shell: isWin,
      windowsHide: true,
    });
    if (installRes.status !== 0) {
      console.error('Failed to install web UI dependencies.');
      process.exit(installRes.status ?? 1);
    }
  }

  console.log(
    showSteps
      ? '[1/3] Preparing web UI — building frontend bundle (first run only)...'
      : 'Building web UI bundle (first run only)...',
  );
  const buildRes = spawnSync(npmCmd, ['--prefix', 'web', 'run', 'build'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: isWin,
    windowsHide: true,
  });
  if (buildRes.status !== 0) {
    console.error('Failed to build web UI bundle.');
    process.exit(buildRes.status ?? 1);
  }
}

const isServe = mappedArgs[0] === 'serve';
const isDemo = mappedArgs[0] === 'demo';
if (isServe || isDemo) {
  ensureWebBuilt(isServe);
}

const needsStripFlag = major === 22 && (minor ?? 0) < 18;
const nodeArgs = [
  ...(needsStripFlag ? ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'] : []),
  join(rootDir, 'src', 'cli.ts'),
  ...mappedArgs,
];

const child = spawn(process.execPath, nodeArgs, {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env, IDID_LAUNCHER: '1' },
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
