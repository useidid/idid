import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { isAbsoluteAnyPath, normalizePrivacyCwd, parseConfig, resolveDefaultAgentRoot } from '../src/config.ts';
import {
  envWithBinaryDir,
  findBinary,
  mergeWindowsPaths,
  parseWindowsRegPathOutput,
  resolveSpawnTarget,
} from '../src/core/runner.ts';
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

test('Windows findBinary discovers agy, scoop, Volta, and registry PATH binaries when PATH is empty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-win-default-dirs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeHome = join(dir, 'home');
  const localAppData = join(dir, 'LocalAppData');
  const agyBinDir = join(localAppData, 'agy', 'bin');
  const scoopShimsDir = join(fakeHome, 'scoop', 'shims');
  const voltaBinDir = join(localAppData, 'Volta', 'bin');
  mkdirSync(agyBinDir, { recursive: true });
  mkdirSync(scoopShimsDir, { recursive: true });
  mkdirSync(voltaBinDir, { recursive: true });

  const agyExe = join(agyBinDir, 'agy.exe');
  const opencodeCmd = join(scoopShimsDir, 'opencode.cmd');
  const piCmd = join(voltaBinDir, 'pi.cmd');
  writeFileSync(agyExe, 'MZ');
  writeFileSync(opencodeCmd, '@ECHO off\r\n');
  writeFileSync(piCmd, '@ECHO off\r\n');

  assert.equal(findBinary('agy', '', fakeHome, 'win32', { LOCALAPPDATA: localAppData }), agyExe);
  assert.equal(findBinary('opencode', '', fakeHome, 'win32', { LOCALAPPDATA: localAppData }), opencodeCmd);
  assert.equal(findBinary('pi', '', fakeHome, 'win32', { LOCALAPPDATA: localAppData }), piCmd);

  // Registry HKCU + HKLM Path parsing, %VAR% expansion, and deduplicated merging
  const hkcuStdout = [
    '',
    'HKEY_CURRENT_USER\\Environment',
    '    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\agy\\bin;%USERPROFILE%\\scoop\\shims',
    '',
  ].join('\r\n');
  const hklmStdout = [
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    '    Path    REG_EXPAND_SZ    %ProgramData%\\chocolatey\\bin;%LOCALAPPDATA%\\agy\\bin',
    '',
  ].join('\r\n');
  const fakeEnv = {
    LOCALAPPDATA: localAppData,
    USERPROFILE: fakeHome,
    ProgramData: 'C:\\ProgramData',
  };
  const parsedHkcu = parseWindowsRegPathOutput(hkcuStdout, fakeEnv);
  const parsedHklm = parseWindowsRegPathOutput(hklmStdout, fakeEnv);
  assert.equal(parsedHkcu, `${localAppData}\\agy\\bin;${fakeHome}\\scoop\\shims`);
  assert.equal(
    mergeWindowsPaths([parsedHkcu, parsedHklm]),
    `${localAppData}\\agy\\bin;${fakeHome}\\scoop\\shims;C:\\ProgramData\\chocolatey\\bin`,
  );

  // Child env PATH prepending preserves Windows case-insensitive `Path` key
  const updatedWinEnv = envWithBinaryDir(agyExe, { Path: 'C:\\Windows\\System32' }, 'win32');
  assert.equal(updatedWinEnv.Path, `${agyBinDir};C:\\Windows\\System32`);
  assert.equal(updatedWinEnv.PATH, undefined);
});

test('macOS findBinary discovers ~/.opencode/bin, newest nvm bin, and ~/Library/pnpm when PATH is empty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-macos-default-dirs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeHome = join(dir, 'home');
  const opencodeDir = join(fakeHome, '.opencode', 'bin');
  const nvmOldDir = join(fakeHome, '.nvm', 'versions', 'node', 'v20.18.0', 'bin');
  const nvmNewDir = join(fakeHome, '.nvm', 'versions', 'node', 'v22.24.0', 'bin');
  const pnpmDir = join(fakeHome, 'Library', 'pnpm');
  mkdirSync(opencodeDir, { recursive: true });
  mkdirSync(nvmOldDir, { recursive: true });
  mkdirSync(nvmNewDir, { recursive: true });
  mkdirSync(pnpmDir, { recursive: true });

  const opencodeBin = join(opencodeDir, 'opencode');
  const codexOld = join(nvmOldDir, 'codex');
  const codexNew = join(nvmNewDir, 'codex');
  const piBin = join(pnpmDir, 'pi');
  for (const bin of [opencodeBin, codexOld, codexNew, piBin]) {
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
  }

  assert.equal(findBinary('opencode', '', fakeHome, 'darwin', {}), opencodeBin);
  assert.equal(findBinary('codex', '', fakeHome, 'darwin', {}), codexNew);
  assert.equal(findBinary('pi', '', fakeHome, 'darwin', {}), piBin);

  const updatedPosixEnv = envWithBinaryDir(opencodeBin, { PATH: '/usr/bin:/bin' }, 'darwin');
  assert.equal(updatedPosixEnv.PATH, `${opencodeDir}:/usr/bin:/bin`);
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

test('Windows npm.cmd spawns in scripts/idid.mjs and scripts/build-static-demo.mjs enable shell on win32', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['scripts/idid.mjs', 'scripts/build-static-demo.mjs']) {
    const src = readFileSync(join(rootDir, rel), 'utf8');
    const calls = [...src.matchAll(/spawnSync\([\s\S]*?\}\s*\);/g)]
      .map((m) => m[0])
      .filter((block) => /npm(?:\.cmd|Cmd)/.test(block));
    assert.ok(calls.length > 0, `expected at least one npm spawnSync call in ${rel}`);
    for (const call of calls) {
      assert.match(
        call,
        /shell:\s*(?:isWin|process\.platform === 'win32')/,
        `missing win32 shell option in ${rel}:\n${call}`,
      );
    }
  }
});
