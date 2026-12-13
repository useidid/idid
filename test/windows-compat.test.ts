import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isAbsoluteAnyPath, normalizePrivacyCwd, parseConfig, resolveDefaultAgentRoot } from '../src/config.ts';
import { findBinary, resolveSpawnTarget } from '../src/core/runner.ts';
import { privacyLevel } from '../src/privacy.ts';
import { fileUriToPath } from '../src/sync/antigravity.ts';
import { sshTarRemoteCommand } from '../src/sync/remote.ts';

test('Windows path validation and case-insensitive privacy matching', () => {
  assert.equal(isAbsoluteAnyPath('/work/app'), true);
  assert.equal(isAbsoluteAnyPath('C:\\work\\secret'), true);
  assert.equal(isAbsoluteAnyPath('d:/repos/demo'), true);
  assert.equal(isAbsoluteAnyPath('\\\\fileserver\\share\\repo'), true);
  assert.equal(isAbsoluteAnyPath('relative/path'), false);

  assert.equal(normalizePrivacyCwd('C:\\work\\secret\\'), 'C:/work/secret');
  assert.equal(normalizePrivacyCwd('C:\\'), 'C:/');

  const cfg = parseConfig({
    privacy: [
      { level: 'ignore', cwd: 'C:\\work\\Secret\\' },
      { level: 'stats_only', cwd: 'D:/Work/Client' },
    ],
  });
  assert.equal(cfg.privacy.length, 2);
  assert.equal(privacyLevel(cfg.privacy, { cwd: 'c:\\work\\secret\\nested', repoUrl: null }), 'ignore');
  assert.equal(privacyLevel(cfg.privacy, { cwd: 'C:/work/SecretOther', repoUrl: null }), null);
  assert.equal(privacyLevel(cfg.privacy, { cwd: 'd:\\work\\client\\app', repoUrl: null }), 'stats_only');
});

test('Antigravity fileUriToPath decodes both POSIX and Windows file URIs cleanly', () => {
  const posix = fileUriToPath('file:///work/my%20repo');
  assert.ok(posix !== null && posix.endsWith('/work/my repo'), `unexpected posix decode: ${posix}`);
  assert.equal(fileUriToPath('https://example.com'), null);
  if (process.platform === 'win32') {
    assert.equal(fileUriToPath('file:///C:/work/app'), 'C:\\work\\app');
  }
});

test('Windows findBinary uses ; PATH delimiter, prefers .exe/.cmd, and resolves npm .cmd shims to node', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-win-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binDir = join(dir, 'bin');
  const npmDir = join(dir, 'npm');
  const scriptDir = join(npmDir, 'node_modules', '@openai', 'codex', 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(scriptDir, { recursive: true });

  // Extensionless POSIX shim next to .exe -> .exe must win on win32
  writeFileSync(join(binDir, 'claude'), '#!/bin/sh\n');
  writeFileSync(join(binDir, 'claude.exe'), 'MZ');
  const foundClaude = findBinary('claude', `${binDir};${npmDir}`, dir, 'win32', { APPDATA: dir, LOCALAPPDATA: dir });
  assert.equal(foundClaude, join(binDir, 'claude.exe'));

  // npm-generated codex.cmd -> unwrapped directly to `node <script.js>` with shell: false
  const targetJs = join(scriptDir, 'codex.js');
  writeFileSync(targetJs, 'console.log("ok");\n');
  const codexCmd = join(npmDir, 'codex.cmd');
  writeFileSync(
    codexCmd,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  const foundCodex = findBinary('codex', `${binDir};${npmDir}`, dir, 'win32', { APPDATA: dir, LOCALAPPDATA: dir });
  assert.equal(foundCodex, codexCmd);

  const unwrapped = resolveSpawnTarget(codexCmd, ['exec', '--json'], 'win32', 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(unwrapped.shell, false);
  assert.equal(unwrapped.cmd, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(unwrapped.args, [targetJs, 'exec', '--json']);

  // npm native .exe shim (like @anthropic-ai/claude-code or opencode-ai) -> unwrapped straight to .exe with shell: false
  const nativeExe = join(npmDir, 'node_modules', 'demo-cli', 'bin', 'demo.exe');
  mkdirSync(join(npmDir, 'node_modules', 'demo-cli', 'bin'), { recursive: true });
  writeFileSync(nativeExe, 'MZ');
  const nativeCmd = join(npmDir, 'demo.cmd');
  writeFileSync(nativeCmd, '@ECHO off\r\n"%dp0%\\node_modules\\demo-cli\\bin\\demo.exe" %*\r\n');
  const unwrappedExe = resolveSpawnTarget(nativeCmd, ['--version'], 'win32');
  assert.equal(unwrappedExe.shell, false);
  assert.equal(unwrappedExe.cmd, nativeExe);
  assert.deepEqual(unwrappedExe.args, ['--version']);

  // Non-Node .bat falls back to shell: true
  const customBat = join(binDir, 'agentapi.bat');
  writeFileSync(customBat, '@echo off\r\necho hi\r\n');
  const batTarget = resolveSpawnTarget(customBat, ['--help'], 'win32');
  assert.equal(batTarget.shell, true);
  assert.equal(batTarget.cmd, customBat);
});

test('resolveDefaultAgentRoot checks Windows LOCALAPPDATA / APPDATA fallbacks for opencode and dsh', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-win-roots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeHome = join(dir, 'home');
  const localAppData = join(dir, 'LocalAppData');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(join(localAppData, 'opencode'), { recursive: true });
  writeFileSync(join(localAppData, 'opencode', 'opencode.db'), '');

  const oc = resolveDefaultAgentRoot('opencode', fakeHome, { LOCALAPPDATA: localAppData });
  assert.equal(oc.detected, true);
  assert.equal(oc.path, join(localAppData, 'opencode'));
});

test('sshTarRemoteCommand generates safe read-only remote tar command for Windows rsync fallback', () => {
  const cmd = sshTarRemoteCommand('claude-code', '.claude');
  assert.ok(cmd.includes("[ -d \"$d\" ] || exit 23"));
  assert.ok(cmd.includes("'./projects/*/*.jsonl'"));
  assert.ok(cmd.includes('tar -cf - -T -'));
});
