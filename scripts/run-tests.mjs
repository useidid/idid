#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testDir = join(rootDir, 'test');

const testFiles = readdirSync(testDir)
  .filter((name) => !name.startsWith('.') && name.endsWith('.test.ts'))
  .sort()
  .map((name) => join(testDir, name));

const [major = 22, minor = 0] = process.versions.node.split('.').map(Number);
const env = { ...process.env };
if (major === 22 && minor < 18) {
  const extra = '--experimental-strip-types --disable-warning=ExperimentalWarning';
  env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${extra}` : extra;
}

const res = spawnSync(process.execPath, ['--test', ...testFiles], {
  cwd: rootDir,
  stdio: 'inherit',
  env,
});

process.exit(res.status ?? 1);
