import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig, parseConfig, resolvedUpdateCheck, saveConfig } from '../src/config.ts';
import {
  buildMacOsSwapScript,
  buildWindowsPortableSwapScript,
  cleanupPendingUpdateArtifacts,
  compareSemver,
  detectInstallContext,
  GITHUB_RELEASES_LATEST_URL,
  isAllowedDownloadUrl,
  isNewerVersion,
  isSafeCleanupPath,
  NPM_LATEST_URL,
  parseReleaseManifest,
  UPDATE_MANIFEST_URL,
  UpdateManager,
  writeUpdateCleanupMarker,
} from '../src/core/updater.ts';
import { InputError } from '../src/errors.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeStreamResponse(body: Buffer, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const mid = Math.max(1, Math.floor(body.length / 2));
      controller.enqueue(new Uint8Array(body.subarray(0, mid)));
      if (mid < body.length) controller.enqueue(new Uint8Array(body.subarray(mid)));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-length': String(body.length) },
  });
}

test('semver comparison handles releases, v-prefix, prereleases, and invalid inputs', () => {
  assert.equal(compareSemver('0.2.5', '0.2.4'), 1);
  assert.equal(compareSemver('0.10.0', '0.2.9'), 1);
  assert.equal(compareSemver('v0.2.5', '0.2.5'), 0);
  assert.equal(compareSemver('0.2.4', '0.2.5'), -1);
  assert.equal(compareSemver('0.2.5', '0.2.5-beta.1'), 1);
  assert.equal(compareSemver('0.2.5-beta.10', '0.2.5-beta.2'), 1);
  assert.equal(compareSemver('not-a-version', '0.2.4'), null);
  assert.equal(isNewerVersion('0.2.5', '0.2.4'), true);
  assert.equal(isNewerVersion('0.2.4', '0.2.4'), false);
  assert.equal(isNewerVersion(null, '0.2.4'), false);
});

test('download URL allowlist permits only official useidid/idid release downloads', () => {
  assert.equal(
    isAllowedDownloadUrl('https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_aarch64.dmg'),
    true,
  );
  assert.equal(
    isAllowedDownloadUrl('https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_x64-portable.zip'),
    true,
  );
  assert.equal(
    isAllowedDownloadUrl('http://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_aarch64.dmg'),
    false,
  );
  assert.equal(
    isAllowedDownloadUrl('https://github.com/other/idid/releases/download/v0.2.5/idid.dmg'),
    false,
  );
  assert.equal(
    isAllowedDownloadUrl('https://example.com/useidid/idid/releases/download/v0.2.5/idid.dmg'),
    false,
  );
  const urlWithCreds = new URL('https://github.com/useidid/idid/releases/download/v0.2.5/idid.dmg');
  urlWithCreds.username = 'alice';
  urlWithCreds.password = 'secret';
  assert.equal(isAllowedDownloadUrl(urlWithCreds.toString()), false);
  assert.equal(
    isAllowedDownloadUrl('https://github.com/useidid/idid/releases/download/v0.2.5/../evil.dmg'),
    false,
  );
  assert.equal(isAllowedDownloadUrl('https://github.com/useidid/idid/releases/tag/v0.2.5'), false);
});

test('parseReleaseManifest validates fields and drops malformed or disallowed assets', () => {
  const validSha = sha256Hex('demo-payload');
  const parsed = parseReleaseManifest({
    version: '0.2.5',
    tag: 'v0.2.5',
    publishedAt: '2026-04-01T00:00:00Z',
    releaseUrl: 'https://github.com/useidid/idid/releases/tag/v0.2.5',
    assets: {
      'macos-arm64': {
        name: 'idid_0.2.5_aarch64.dmg',
        url: 'https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_aarch64.dmg',
        size: 123456,
        sha256: validSha.toUpperCase(),
      },
      'macos-x64': {
        name: 'bad.dmg',
        url: 'https://example.com/bad.dmg',
        size: 100,
        sha256: validSha,
      },
      'windows-x64-portable': {
        name: '../escape.zip',
        url: 'https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_x64-portable.zip',
        size: 100,
        sha256: validSha,
      },
      'windows-x64-setup': {
        name: 'idid_0.2.5_x64-setup.exe',
        url: 'https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_x64-setup.exe',
        size: 98765,
        sha256: 'short-sha',
      },
    },
  });

  assert.ok(parsed);
  assert.equal(parsed.version, '0.2.5');
  assert.equal(parsed.assets['macos-arm64']?.sha256, validSha);
  assert.equal(parsed.assets['macos-x64'], undefined);
  assert.equal(parsed.assets['windows-x64-portable'], undefined);
  assert.equal(parsed.assets['windows-x64-setup'], undefined);
  assert.equal(parseReleaseManifest({ version: 'bad' }), null);
});

test('detectInstallContext distinguishes cli, macos-app, read-only DMG, windows-portable, and windows-nsis', () => {
  const cliCtx = detectInstallContext({ env: {}, platform: 'darwin', arch: 'arm64' });
  assert.equal(cliCtx.installKind, 'cli');
  assert.equal(cliCtx.isDesktop, false);
  assert.equal(cliCtx.canAutoApply, false);

  const macWritable = detectInstallContext({
    env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: '/Applications/idid.app/Contents/MacOS/idid', IDID_DESKTOP_PID: '4321' },
    platform: 'darwin',
    arch: 'arm64',
    isDirWritableFn: () => true,
  });
  assert.equal(macWritable.installKind, 'macos-app');
  assert.equal(macWritable.assetKey, 'macos-arm64');
  assert.equal(macWritable.targetPath, '/Applications/idid.app');
  assert.equal(macWritable.desktopPid, 4321);
  assert.equal(macWritable.canAutoApply, true);

  const macDmg = detectInstallContext({
    env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: '/Volumes/idid/idid.app/Contents/MacOS/idid' },
    platform: 'darwin',
    arch: 'x64',
    isDirWritableFn: () => true,
  });
  assert.equal(macDmg.installKind, 'macos-app');
  assert.equal(macDmg.assetKey, 'macos-x64');
  assert.equal(macDmg.canAutoApply, false);
  assert.ok(macDmg.blockedReason?.en.includes('/Applications'));

  const winPortable = detectInstallContext({
    env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: 'C:\\Users\\alice\\Apps\\idid\\idid.exe', IDID_DESKTOP_PID: '9001' },
    platform: 'win32',
    arch: 'x64',
    existsFn: () => false,
    isDirWritableFn: () => true,
  });
  assert.equal(winPortable.installKind, 'windows-portable');
  assert.equal(winPortable.assetKey, 'windows-x64-portable');
  assert.equal(winPortable.targetPath, 'C:\\Users\\alice\\Apps\\idid');
  assert.equal(winPortable.canAutoApply, true);

  const winPortableLocked = detectInstallContext({
    env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: 'C:\\Program Files\\idid\\idid.exe' },
    platform: 'win32',
    arch: 'x64',
    existsFn: () => false,
    isDirWritableFn: () => false,
  });
  assert.equal(winPortableLocked.installKind, 'windows-portable');
  assert.equal(winPortableLocked.canAutoApply, false);
  assert.ok(winPortableLocked.blockedReason);

  const winNsis = detectInstallContext({
    env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: 'C:\\Users\\alice\\AppData\\Local\\idid\\idid.exe' },
    platform: 'win32',
    arch: 'x64',
    existsFn: (p) => p.toLowerCase().endsWith('\\uninstall.exe'),
    isDirWritableFn: () => false,
  });
  assert.equal(winNsis.installKind, 'windows-nsis');
  assert.equal(winNsis.assetKey, 'windows-x64-setup');
  assert.equal(winNsis.canAutoApply, true);
});

test('cleanupPendingUpdateArtifacts deletes allowed temp/backup paths and refuses out-of-bounds paths', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idid-updater-cleanup-test-'));
  const fakeHome = join(root, 'home');
  const fakeTmp = join(root, 'tmp');
  const allowedTemp = join(fakeTmp, 'idid-update-0.2.5-abcd');
  const allowedBackup = join(root, 'apps', 'idid.app.idid-update-backup-1710000000');
  const forbiddenFile = join(fakeHome, 'idid.db');
  const forbiddenTmpDir = join(fakeTmp, 'other-tool-dir');

  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  mkdirSync(allowedTemp, { recursive: true });
  writeFileSync(join(allowedTemp, 'temp.dmg'), 'dmg');
  mkdirSync(allowedBackup, { recursive: true });
  writeFileSync(join(allowedBackup, 'old.txt'), 'old');
  mkdirSync(fakeHome, { recursive: true });
  writeFileSync(forbiddenFile, 'precious-db');
  mkdirSync(forbiddenTmpDir, { recursive: true });

  assert.equal(isSafeCleanupPath(allowedTemp, fakeTmp), true);
  assert.equal(isSafeCleanupPath(allowedBackup, fakeTmp), true);
  assert.equal(isSafeCleanupPath(forbiddenFile, fakeTmp), false);
  assert.equal(isSafeCleanupPath(forbiddenTmpDir, fakeTmp), false);
  assert.equal(isSafeCleanupPath('/', fakeTmp), false);
  assert.equal(isSafeCleanupPath(`${allowedTemp}/../other-tool-dir`, fakeTmp), false);

  const markerPath = writeUpdateCleanupMarker(fakeHome, [
    allowedTemp,
    allowedBackup,
    forbiddenFile,
    forbiddenTmpDir,
  ]);
  assert.equal(existsSync(markerPath), true);

  const result = cleanupPendingUpdateArtifacts(fakeHome, { tmpRoot: fakeTmp });
  assert.deepEqual(result.cleaned.sort(), [allowedBackup, allowedTemp].sort());
  assert.deepEqual(result.rejected.sort(), [forbiddenFile, forbiddenTmpDir].sort());
  assert.deepEqual(result.remaining, []);

  assert.equal(existsSync(allowedTemp), false);
  assert.equal(existsSync(allowedBackup), false);
  assert.equal(existsSync(markerPath), false);
  assert.equal(existsSync(forbiddenFile), true);
  assert.equal(existsSync(forbiddenTmpDir), true);
});

test('swap script builders include process wait, rollback, relaunch, and full cleanup', () => {
  const macScript = buildMacOsSwapScript({
    targetApp: "/Applications/Alice's idid.app",
    stagedApp: '/tmp/idid-update-0.2.5/stage/idid.app',
    backupApp: "/Applications/Alice's idid.app.idid-update-backup-123",
    tempDir: '/tmp/idid-update-0.2.5',
    desktopPid: 5555,
  });
  assert.ok(macScript.includes("TARGET_APP='/Applications/Alice'\\''s idid.app'"));
  assert.ok(macScript.includes('kill -0 "$DESKTOP_PID"'));
  assert.ok(macScript.includes('mv "$TARGET_APP" "$BACKUP_APP"'));
  assert.ok(macScript.includes('mv "$STAGED_APP" "$TARGET_APP"'));
  assert.ok(macScript.includes('mv "$BACKUP_APP" "$TARGET_APP"'));
  assert.ok(macScript.includes('open "$TARGET_APP" >/dev/null 2>&1 || true'));
  assert.equal(macScript.includes('open -n'), false);
  assert.ok(macScript.includes('rm -rf "$BACKUP_APP" "$TEMP_DIR"'));

  const winScript = buildWindowsPortableSwapScript({
    targetDir: "C:\\Users\\O'Brien\\idid",
    stagedDir: 'C:\\Temp\\idid-update-0.2.5\\extract',
    backupDir: "C:\\Users\\O'Brien\\idid\\.idid-update-backup-123",
    tempDir: 'C:\\Temp\\idid-update-0.2.5',
    desktopPid: 7777,
  });
  assert.ok(winScript.includes("$targetDir = 'C:\\Users\\O''Brien\\idid'"));
  assert.ok(winScript.includes("$items = @('idid.exe', 'idid-node.exe', 'resources')"));
  assert.ok(winScript.includes("Get-Process -Name 'idid-node'"));
  assert.ok(winScript.includes('Start-Process -FilePath $newExe'));
  assert.ok(winScript.includes('Remove-Item -LiteralPath $backupDir -Recurse -Force'));
  assert.ok(winScript.includes('Remove-Item -LiteralPath $tempDir -Recurse -Force'));
});

test('config updateCheck defaults to true, persists false, and rejects non-boolean', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-updater-cfg-test-'));
  const cfgPath = join(dir, 'config.json');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  assert.equal(resolvedUpdateCheck({ hosts: null, privacy: [] }), true);
  saveConfig(cfgPath, { hosts: null, privacy: [], updateCheck: false });
  const loaded = loadConfig(cfgPath);
  assert.equal(loaded.updateCheck, false);
  assert.equal(resolvedUpdateCheck(loaded), false);
  assert.throws(() => parseConfig({ updateCheck: 'yes' }), InputError);
});

test('UpdateManager caches for 24h, respects updateCheck=false, and handles 404 fallbacks cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-updater-mgr-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  let now = Date.UTC(2026, 3, 10, 12, 0, 0);
  let enabled = true;
  let fetchCalls = 0;
  const payloadSha = sha256Hex('fake-dmg');

  const manager = new UpdateManager({
    currentVersion: '0.2.4',
    homeDir: dir,
    getUpdateCheckEnabled: () => enabled,
    nowFn: () => now,
    installContext: detectInstallContext({
      env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: '/Applications/idid.app/Contents/MacOS/idid', IDID_DESKTOP_PID: '111' },
      platform: 'darwin',
      arch: 'arm64',
      isDirWritableFn: () => true,
    }),
    fetchFn: async (input) => {
      fetchCalls += 1;
      assert.equal(String(input), UPDATE_MANIFEST_URL);
      return new Response(
        JSON.stringify({
          version: '0.2.5',
          tag: 'v0.2.5',
          publishedAt: '2026-04-10T10:00:00Z',
          releaseUrl: 'https://github.com/useidid/idid/releases/tag/v0.2.5',
          assets: {
            'macos-arm64': {
              name: 'idid_0.2.5_aarch64.dmg',
              url: 'https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_aarch64.dmg',
              size: 8,
              sha256: payloadSha,
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const first = await manager.check(false);
  assert.equal(fetchCalls, 1);
  assert.equal(first.hasUpdate, true);
  assert.equal(first.latestVersion, '0.2.5');
  assert.equal(first.canAutoApply, true);

  // Within 24h TTL: served from cache without hitting network
  now += 2 * 60 * 60 * 1000;
  const cached = await manager.check(false);
  assert.equal(fetchCalls, 1);
  assert.equal(cached.hasUpdate, true);

  // Disabled check skips network even after TTL unless forced
  now += 30 * 60 * 60 * 1000;
  enabled = false;
  await manager.check(false);
  assert.equal(fetchCalls, 1);

  // Force check bypasses updateCheck=false and cache
  await manager.check(true);
  assert.equal(fetchCalls, 2);

  // 404 manifest fallback for CLI -> npm registry
  const cliDir = join(dir, 'cli-home');
  const cliMgr = new UpdateManager({
    currentVersion: '0.2.4',
    homeDir: cliDir,
    getUpdateCheckEnabled: () => true,
    nowFn: () => now,
    installContext: detectInstallContext({ env: {}, platform: 'darwin', arch: 'arm64' }),
    fetchFn: async (input) => {
      const url = String(input);
      if (url === UPDATE_MANIFEST_URL) return new Response('not found', { status: 404 });
      if (url === NPM_LATEST_URL) {
        return new Response(JSON.stringify({ version: '0.3.0' }), { status: 200 });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const cliStatus = await cliMgr.check(true);
  assert.equal(cliStatus.hasUpdate, true);
  assert.equal(cliStatus.latestVersion, '0.3.0');
  assert.equal(cliStatus.canAutoApply, false);

  // 404 manifest fallback for desktop -> GitHub /releases/latest redirect
  const deskDir = join(dir, 'desk-home');
  const deskMgr = new UpdateManager({
    currentVersion: '0.2.4',
    homeDir: deskDir,
    getUpdateCheckEnabled: () => true,
    nowFn: () => now,
    installContext: detectInstallContext({
      env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: '/Applications/idid.app/Contents/MacOS/idid' },
      platform: 'darwin',
      arch: 'arm64',
      isDirWritableFn: () => true,
    }),
    fetchFn: async (input) => {
      const url = String(input);
      if (url === UPDATE_MANIFEST_URL) return new Response('not found', { status: 404 });
      if (url === GITHUB_RELEASES_LATEST_URL) {
        const res = new Response('', { status: 200 });
        Object.defineProperty(res, 'url', { value: 'https://github.com/useidid/idid/releases/tag/v0.2.9' });
        return res;
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const deskStatus = await deskMgr.check(true);
  assert.equal(deskStatus.hasUpdate, true);
  assert.equal(deskStatus.latestVersion, '0.2.9');
  assert.equal(deskStatus.canAutoApply, false);
  assert.ok(deskStatus.blockedReason);
});

test('runApplyPipeline verifies SHA-256 (cleaning up on mismatch) and completes macOS staging/swap handoff', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'idid-updater-apply-test-'));
  const homeDir = join(root, 'home');
  const tmpRoot = join(root, 'tmp');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(tmpRoot, { recursive: true });

  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const payload = Buffer.from('fake-macos-dmg-binary-contents');
  const goodSha = sha256Hex(payload);
  const badSha = sha256Hex('different-contents');

  // 1. Mismatch must fail with error and immediately delete tempDir
  const badTempDir = join(tmpRoot, 'idid-update-0.2.5-bad');
  const badMgr = new UpdateManager({
    currentVersion: '0.2.4',
    homeDir,
    tmpRoot,
    getUpdateCheckEnabled: () => true,
    installContext: detectInstallContext({
      env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: '/Applications/idid.app/Contents/MacOS/idid', IDID_DESKTOP_PID: '42' },
      platform: 'darwin',
      arch: 'arm64',
      isDirWritableFn: () => true,
    }),
    fetchFn: async () => makeStreamResponse(payload),
  });

  await badMgr.runApplyPipeline(badTempDir, {
    name: 'idid_0.2.5_aarch64.dmg',
    url: 'https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_aarch64.dmg',
    size: payload.length,
    sha256: badSha,
  });

  assert.equal(badMgr.snapshot().progress.stage, 'error');
  assert.match(badMgr.snapshot().progress.error ?? '', /SHA-256 checksum mismatch/);
  assert.equal(existsSync(badTempDir), false);

  // 2. Valid macOS flow: mounts DMG, stages app, deletes DMG, verifies codesign, writes cleanup marker, spawns /bin/sh
  const goodTempDir = join(tmpRoot, 'idid-update-0.2.5-good');
  const calls: string[] = [];
  const spawned: { cmd: string; args: string[] }[] = [];
  let exitSignalled = false;

  const goodMgr = new UpdateManager({
    currentVersion: '0.2.4',
    homeDir,
    tmpRoot,
    getUpdateCheckEnabled: () => true,
    nowFn: () => 1770000000000,
    installContext: detectInstallContext({
      env: { IDID_DESKTOP: '1', IDID_DESKTOP_EXE: '/Applications/idid.app/Contents/MacOS/idid', IDID_DESKTOP_PID: '42' },
      platform: 'darwin',
      arch: 'arm64',
      isDirWritableFn: () => true,
    }),
    fetchFn: async () => makeStreamResponse(payload),
    execFileFn: async (file, args) => {
      calls.push(`${file} ${args[0] ?? ''}`);
      if (file === 'hdiutil' && args[0] === 'attach') {
        const mnt = args[args.indexOf('-mountpoint') + 1]!;
        mkdirSync(join(mnt, 'idid.app'), { recursive: true });
      }
      if (file === 'ditto') {
        mkdirSync(args[1]!, { recursive: true });
      }
      return { stdout: '', stderr: '' };
    },
    spawnDetachedFn: (cmd, args) => {
      spawned.push({ cmd, args });
    },
    onExitForUpdate: () => {
      exitSignalled = true;
    },
  });

  await goodMgr.runApplyPipeline(goodTempDir, {
    name: 'idid_0.2.5_aarch64.dmg',
    url: 'https://github.com/useidid/idid/releases/download/v0.2.5/idid_0.2.5_aarch64.dmg',
    size: payload.length,
    sha256: goodSha,
  });

  assert.equal(goodMgr.snapshot().progress.stage, 'applying');
  assert.ok(calls.includes('hdiutil attach'));
  assert.ok(calls.includes('ditto ' + join(goodTempDir, 'mnt', 'idid.app')));
  assert.ok(calls.includes('hdiutil detach'));
  assert.ok(calls.includes('xattr -dr'));
  assert.ok(calls.includes('codesign --verify'));
  // Downloaded DMG must be deleted immediately after staging
  assert.equal(existsSync(join(goodTempDir, 'idid_0.2.5_aarch64.dmg')), false);
  // Cleanup marker must be written before exit
  assert.equal(existsSync(join(homeDir, 'update-cleanup.json')), true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]?.cmd, '/bin/sh');
  assert.ok(spawned[0]?.args[0]?.endsWith('apply-update.sh'));

  await new Promise((r) => setTimeout(r, 320));
  assert.equal(exitSignalled, true);
});

test('HTTP update endpoints support status, settings updateCheck toggle, and demo mode no-op', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-updater-http-test-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const db = openDatabase(dbPath);
  const demoDb = openDatabase(':memory:');
  let server: ReturnType<typeof createHttpServer>['server'] | null = null;
  let demoServer: ReturnType<typeof createHttpServer>['server'] | null = null;

  t.after(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await new Promise<void>((r) => (demoServer ? demoServer.close(() => r()) : r()));
    db.close();
    demoDb.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  let networkCalls = 0;
  const created = createHttpServer({
    db,
    dbPath,
    configPath,
    updaterOptions: {
      currentVersion: '0.2.4',
      installContext: detectInstallContext({ env: {}, platform: 'darwin', arch: 'arm64' }),
      fetchFn: async () => {
        networkCalls += 1;
        return new Response(
          JSON.stringify({
            version: '0.2.6',
            tag: 'v0.2.6',
            publishedAt: '2026-04-12T00:00:00Z',
            releaseUrl: 'https://github.com/useidid/idid/releases/tag/v0.2.6',
            assets: {},
          }),
          { status: 200 },
        );
      },
    },
  });
  server = created.server;
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  // Toggle updateCheck off via PATCH /api/config/settings
  const patchRes = await fetch(`${base}/api/config/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ updateCheck: false }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = (await patchRes.json()) as { updateCheck: boolean };
  assert.equal(patchJson.updateCheck, false);

  // Non-forced check skips network when updateCheck=false
  const skippedRes = await fetch(`${base}/api/update/status`);
  assert.equal(skippedRes.status, 200);
  const skippedJson = (await skippedRes.json()) as { hasUpdate: boolean; updateCheckEnabled: boolean };
  assert.equal(skippedJson.hasUpdate, false);
  assert.equal(skippedJson.updateCheckEnabled, false);
  assert.equal(networkCalls, 0);

  // Forced check fetches even when updateCheck=false
  const forcedRes = await fetch(`${base}/api/update/status?force=1`);
  assert.equal(forcedRes.status, 200);
  const forcedJson = (await forcedRes.json()) as { hasUpdate: boolean; latestVersion: string };
  assert.equal(forcedJson.hasUpdate, true);
  assert.equal(forcedJson.latestVersion, '0.2.6');
  assert.equal(networkCalls, 1);

  // Demo mode: never calls network and rejects apply with 403
  let demoNetworkCalls = 0;
  const demoCreated = createHttpServer({
    db: demoDb,
    dbPath: ':memory:',
    demoMode: true,
    updaterOptions: {
      currentVersion: '0.2.4',
      fetchFn: async () => {
        demoNetworkCalls += 1;
        return new Response('', { status: 500 });
      },
    },
  });
  demoServer = demoCreated.server;
  await new Promise<void>((r) => demoServer!.listen(0, '127.0.0.1', r));
  const demoPort = (demoServer.address() as { port: number }).port;
  const demoBase = `http://127.0.0.1:${demoPort}`;

  const demoStatusRes = await fetch(`${demoBase}/api/update/status?force=1`);
  assert.equal(demoStatusRes.status, 200);
  const demoStatusJson = (await demoStatusRes.json()) as { hasUpdate: boolean; demoMode: boolean };
  assert.equal(demoStatusJson.hasUpdate, false);
  assert.equal(demoStatusJson.demoMode, true);
  assert.equal(demoNetworkCalls, 0);

  const demoApplyRes = await fetch(`${demoBase}/api/update/apply`, { method: 'POST', body: '{}' });
  assert.equal(demoApplyRes.status, 403);
});
