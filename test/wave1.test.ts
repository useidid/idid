import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SCHEDULE_CONFIG, parseConfig } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import type { PromptPlugin } from '../src/core/plugins.ts';
import { formatMcpToolPhase } from '../src/core/runner.ts';
import type { JobManager } from '../src/core/runner.ts';
import { ServerScheduler, isDailyReportDue, isWeeklyReportDue } from '../src/core/scheduler.ts';
import { setTopicLinks, upsertTopic, writeTopicProgress } from '../src/core/write.ts';
import { createMcpServer } from '../src/mcp.ts';
import { resolveTopicMatch } from '../src/present.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { seed, turn } from './helpers.ts';

const REPO_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

const MCP_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'wave1-test', version: '1.0' },
};

async function startTempServer(opts: { desktop?: boolean; demoMode?: boolean; openUrlFn?: (url: string) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'idid-wave1-srv-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ privacy: [] }));
  const db = openDatabase(dbPath);
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    enableScheduler: false,
    desktop: opts.desktop,
    demoMode: opts.demoMode,
    openUrlFn: opts.openUrlFn,
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = (server.address() as { port: number }).port;
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    try {
      db.close();
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { base: `http://127.0.0.1:${port}`, close };
}

test('POST /api/open-url enforces desktop mode, demo mode, origin, and URL validation', async (t) => {
  const opened: string[] = [];
  const desktopSrv = await startTempServer({ desktop: true, openUrlFn: (u) => opened.push(u) });
  const browserSrv = await startTempServer({ desktop: false, openUrlFn: (u) => opened.push(u) });
  const demoSrv = await startTempServer({ desktop: true, demoMode: true, openUrlFn: (u) => opened.push(u) });
  t.after(async () => {
    await desktopSrv.close();
    await browserSrv.close();
    await demoSrv.close();
  });

  const desktopRunners = (await (await fetch(`${desktopSrv.base}/api/runners`)).json()) as { desktop?: boolean };
  const browserRunners = (await (await fetch(`${browserSrv.base}/api/runners`)).json()) as { desktop?: boolean };
  assert.equal(desktopRunners.desktop, true);
  assert.equal(browserRunners.desktop, false);

  const okRes = await fetch(`${desktopSrv.base}/api/open-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: desktopSrv.base },
    body: JSON.stringify({ url: 'https://github.com/useidid/idid/releases/tag/v0.2.8?tab=1&x=2' }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true });
  assert.deepEqual(opened, ['https://github.com/useidid/idid/releases/tag/v0.2.8?tab=1&x=2']);

  // Non-desktop, demo mode, and cross-origin return 403.
  const nonDesktop = await fetch(`${browserSrv.base}/api/open-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com' }),
  });
  assert.equal(nonDesktop.status, 403);

  const inDemo = await fetch(`${demoSrv.base}/api/open-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com' }),
  });
  assert.equal(inDemo.status, 403);

  const badOrigin = await fetch(`${desktopSrv.base}/api/open-url`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ url: 'https://example.com' }),
  });
  assert.equal(badOrigin.status, 403);

  // Invalid protocols and shell/control characters return 400.
  const badUrls: unknown[] = [
    '',
    123,
    `https://example.com/${'a'.repeat(2040)}`,
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://example.com/?a=1;rm',
    'https://example.com/?a=1|id',
    'https://example.com/\nfoo',
    'https://example.com/<tag>',
    'https://example.com/`whoami`',
    'not-a-url',
  ];
  for (const url of badUrls) {
    const res = await fetch(`${desktopSrv.base}/api/open-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(url)}`);
  }
  assert.equal(opened.length, 1);
});

test('MCP search_sessions hits topic/session/turn, rejects empty q, and applies scope filter', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const workTopic = upsertTopic(db, { name: 'Zeppelin Gateway', scope: 'work', source: 'user' });
  const personalTopic = upsertTopic(db, { name: 'Weekend Recipe', scope: 'personal', source: 'user' });

  const sWork = seed(
    db,
    'sw',
    [turn('tw-1', 10, 20, { inputText: 'debug zeppelin timeout', conclusionText: 'fixed retry loop' })],
    { title: 'Gateway hotfix', host: 'mac-work', agent: 'claude-code' },
  );
  const sPersonal = seed(
    db,
    'sp',
    [turn('tp-1', 30, 40, { inputText: 'bake zeppelin bread', conclusionText: 'ready to eat' })],
    { title: 'Kitchen notes', host: 'mac-home', agent: 'codex' },
  );
  setTopicLinks(db, {
    source: 'user',
    engine: 'test',
    sessions: [
      { sessionId: sWork, links: [{ topicId: workTopic.id }] },
      { sessionId: sPersonal, links: [{ topicId: personalTopic.id }] },
    ],
  });

  const mcp = createMcpServer(db, {
    timezone: 'UTC',
    scopeConfig: { enabled: true, defaultScope: 'none', rules: [] },
  });
  const callTool = (args: Record<string, unknown>) =>
    mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_sessions', arguments: args, _meta: MCP_META },
    }) as { result: { isError: boolean; content: { text: string }[] } };

  const allRes = callTool({ q: 'zeppelin' });
  assert.equal(allRes.result.isError, false);
  const allData = JSON.parse(allRes.result.content[0]!.text) as {
    hits: { kind: string; sessionId?: string; topicId?: string }[];
  };
  assert.ok(allData.hits.some((h) => h.kind === 'topic' && h.topicId === workTopic.id));
  assert.ok(allData.hits.some((h) => h.kind === 'turn' && h.sessionId === sWork));
  assert.ok(allData.hits.some((h) => h.kind === 'turn' && h.sessionId === sPersonal));

  const sessionHitRes = callTool({ q: 'hotfix' });
  const sessionHitData = JSON.parse(sessionHitRes.result.content[0]!.text) as {
    hits: { kind: string; sessionId?: string }[];
  };
  assert.ok(sessionHitData.hits.some((h) => h.kind === 'session' && h.sessionId === sWork));

  const workOnly = JSON.parse(callTool({ q: 'zeppelin', scope: 'work' }).result.content[0]!.text) as {
    hits: { sessionId?: string }[];
  };
  assert.ok(workOnly.hits.every((h) => h.sessionId !== sPersonal));

  const emptyRes = callTool({ q: '   ' });
  assert.equal(emptyRes.result.isError, true);
  assert.match(emptyRes.result.content[0]!.text, /empty/i);

  assert.equal(formatMcpToolPhase('search_sessions'), '正在检索历史对话…');
});

test('scheduler autoDailyReport and autoWeeklyReport default off and enforce 0-token dirty gate', async (t) => {
  assert.equal(DEFAULT_SCHEDULE_CONFIG.autoDailyReport, false);
  assert.equal(DEFAULT_SCHEDULE_CONFIG.autoWeeklyReport, false);
  const parsedDefault = parseConfig({ privacy: [], schedule: {} });
  assert.equal(parsedDefault.schedule?.autoDailyReport, false);
  assert.equal(parsedDefault.schedule?.autoWeeklyReport, false);

  // 2026-05-08 is a Friday.
  const fri1759 = Date.parse('2026-05-08T17:59:00Z');
  const fri1800 = Date.parse('2026-05-08T18:00:00Z');
  const fri2059 = Date.parse('2026-05-08T20:59:00Z');
  const fri2100 = Date.parse('2026-05-08T21:00:00Z');
  const thu1900 = Date.parse('2026-05-07T19:00:00Z');
  assert.equal(isDailyReportDue(true, fri2059, null, 'UTC'), false);
  assert.equal(isDailyReportDue(true, fri2100, null, 'UTC'), true);
  assert.equal(isDailyReportDue(true, fri2100 + 60_000, fri2100, 'UTC'), false);
  assert.equal(isWeeklyReportDue(true, thu1900, null, 'UTC'), false);
  assert.equal(isWeeklyReportDue(true, fri1759, null, 'UTC'), false);
  assert.equal(isWeeklyReportDue(true, fri1800, null, 'UTC'), true);
  assert.equal(isWeeklyReportDue(true, fri1800 + 60_000, fri1800, 'UTC'), false);

  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const started: { pluginId: string; from?: string; to?: string; fromMs?: number; toMs?: number; trigger?: string }[] =
    [];
  let conflict = false;
  const fakeJobs = {
    hasConflict: () => conflict,
    runningJob: () => null,
    start: (opts: { pluginId: string; from?: string; to?: string; fromMs?: number; toMs?: number; trigger?: string }) => {
      started.push(opts);
      return { id: `job-${started.length}` };
    },
  } as unknown as JobManager;
  const fakePlugins = [{ id: 'weekly-report' }] as PromptPlugin[];

  let cfg: Config = parseConfig({
    privacy: [],
    schedule: { syncEnabled: false, autoClassify: 'off', autoDailyReport: true, autoWeeklyReport: false },
  });
  const makeScheduler = () =>
    new ServerScheduler({
      db,
      timezone: 'UTC',
      getConfig: () => cfg,
      listPlugins: () => fakePlugins,
      runSync: async () => {},
      isSyncing: () => false,
      jobs: fakeJobs,
    });

  // 1. No turns today -> 0-token skip.
  const s1 = makeScheduler();
  await s1.tick(fri2100 + 60_000);
  assert.equal(started.length, 0);
  assert.match(s1.status().lastDailyReportSkippedReason ?? '', /0 消耗/);

  // 2. Add a main turn today -> triggers weekly-report for [2026-05-08, 2026-05-09).
  const turnStart = Date.parse('2026-05-08T10:00:00Z');
  seed(db, 'day-1', [
    turn('dt-1', 0, 10, { startedAt: turnStart, endedAt: turnStart + 60_000 }),
  ]);
  const s2 = makeScheduler();
  await s2.tick(fri2100 + 60_000);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], {
    plugins: fakePlugins,
    pluginId: 'weekly-report',
    runnerConfig: { cli: 'auto', model: null, effort: null },
    from: '2026-05-08',
    to: '2026-05-09',
    fromMs: Date.parse('2026-05-08T00:00:00Z'),
    toMs: Date.parse('2026-05-09T00:00:00Z'),
    trigger: 'schedule',
  });
  assert.equal(s2.status().lastDailyReportSkippedReason, null);

  // 3. Fresh daily insight already exists for the exact period -> 0-token skip.
  db.prepare(
    `INSERT INTO insights (id, kind, period_start, period_end, body, basis, source, created_at, scope)
     VALUES ('ins-d', 'daily', ?, ?, 'done', '{"spans":[],"stats":{"timezone":"UTC","presenceGapMinutes":10}}', 'model', ?, 'all')`,
  ).run(Date.parse('2026-05-08T00:00:00Z'), Date.parse('2026-05-09T00:00:00Z'), turnStart + 1000);
  const s3 = makeScheduler();
  await s3.tick(fri2100 + 60_000);
  assert.equal(started.length, 1);
  assert.match(s3.status().lastDailyReportSkippedReason ?? '', /0 消耗/);

  // 4. Weekly report on Friday 18:30 covers Monday 2026-05-04 .. Monday 2026-05-11; respects hasConflict.
  cfg = parseConfig({
    privacy: [],
    schedule: { syncEnabled: false, autoClassify: 'off', autoDailyReport: false, autoWeeklyReport: true },
  });
  conflict = true;
  const sConflict = makeScheduler();
  await sConflict.tick(fri1800 + 1800_000);
  assert.equal(started.length, 1);

  conflict = false;
  await sConflict.tick(fri1800 + 1800_000);
  assert.equal(started.length, 2);
  assert.equal(started[1]!.from, '2026-05-04');
  assert.equal(started[1]!.to, '2026-05-11');
  assert.equal(started[1]!.fromMs, Date.parse('2026-05-04T00:00:00Z'));
  assert.equal(started[1]!.toMs, Date.parse('2026-05-11T00:00:00Z'));
});

test('CLI idid topics and idid topic format hierarchy, json, filtering, and matching rules', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-wave1-cli-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const root = upsertTopic(db, { name: 'Platform Core', source: 'user', status: 'active' });
  const child = upsertTopic(db, { name: 'Auth Proxy', parentId: root.id, source: 'user', status: 'active' });
  const done = upsertTopic(db, { name: 'Platform Legacy', source: 'user', status: 'done' });
  const sid = seed(db, 'cli-s1', [turn('ct-1', 0, 120)], { title: 'Harden proxy retries' });
  setTopicLinks(db, {
    source: 'user',
    engine: 'test',
    sessions: [{ sessionId: sid, links: [{ topicId: child.id }] }],
  });
  writeTopicProgress(db, {
    topicId: child.id,
    summary: 'Retry logic landed cleanly.',
    nextStep: 'Roll out to staging',
    milestones: [{ date: '2026-01-01', title: 'Initial patch', detail: 'Added retry backoff' }],
    source: 'user',
    engine: 'test',
  });
  db.close();

  // Pure matching helper checks.
  const list = [
    { id: root.id, name: root.name },
    { id: child.id, name: child.name },
    { id: done.id, name: done.name },
  ];
  assert.equal(resolveTopicMatch(list, root.id).id, root.id);
  assert.equal(resolveTopicMatch(list, 'auth proxy').id, child.id);
  assert.equal(resolveTopicMatch(list, 'PROXY').id, child.id);
  assert.throws(() => resolveTopicMatch(list, 'platform'), /multiple topics matched "platform"/);
  assert.throws(() => resolveTopicMatch(list, 'missing'), /topic not found: missing/);

  const runCli = (args: string[]) =>
    spawnSync(process.execPath, [join(REPO_DIR, 'src', 'cli.ts'), ...args, '--db', dbPath, '--tz', 'UTC'], {
      encoding: 'utf8',
      cwd: REPO_DIR,
    });

  const topicsTextRes = runCli(['topics']);
  assert.equal(topicsTextRes.status, 0, topicsTextRes.stderr);
  assert.match(topicsTextRes.stdout, /Platform Core\s+\[active\]/);
  assert.match(topicsTextRes.stdout, /  Auth Proxy\s+\[active\]\s+1 session/);
  assert.match(topicsTextRes.stdout, /summary: Retry logic landed cleanly\./);
  assert.match(topicsTextRes.stdout, /next: Roll out to staging/);

  const topicsJsonRes = runCli(['topics', '--status', 'done', '--json']);
  assert.equal(topicsJsonRes.status, 0, topicsJsonRes.stderr);
  const doneCatalog = JSON.parse(topicsJsonRes.stdout) as { id: string; status: string }[];
  assert.deepEqual(doneCatalog.map((c) => c.id), [done.id]);

  const badStatus = runCli(['topics', '--status', 'bogus']);
  assert.equal(badStatus.status, 2);
  assert.match(badStatus.stderr, /--status must be/);

  const detailTextRes = runCli(['topic', 'auth proxy']);
  assert.equal(detailTextRes.status, 0, detailTextRes.stderr);
  assert.match(detailTextRes.stdout, /Platform Core \/ Auth Proxy/);
  assert.match(detailTextRes.stdout, /Initial patch/);
  assert.match(detailTextRes.stdout, /Harden proxy retries/);

  const detailJsonRes = runCli(['topic', child.id, '--json']);
  assert.equal(detailJsonRes.status, 0, detailJsonRes.stderr);
  const parsedDetail = JSON.parse(detailJsonRes.stdout) as { topic: { id: string } };
  assert.equal(parsedDetail.topic.id, child.id);

  assert.equal(runCli(['topic']).status, 2);
  assert.equal(runCli(['topic', 'platform']).status, 2);
  assert.equal(runCli(['topic', 'nonexistent']).status, 2);
});

test('scheduler initial tick triggers immediate sync on startup without running disabled AI tasks', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const syncScopes: string[] = [];
  const startedPlugins: string[] = [];
  const fakeJobs = {
    hasConflict: () => false,
    runningJob: () => null,
    start: (opts: { pluginId: string }) => {
      startedPlugins.push(opts.pluginId);
      return { id: 'job-1' };
    },
  } as unknown as JobManager;

  const cfg: Config = parseConfig({
    privacy: [],
    hosts: [
      { name: 'local', agents: ['claude-code'] },
      { name: 'dev-vm', ssh: 'dev-vm', agents: ['codex'] },
    ],
    schedule: {
      syncEnabled: true,
      localSyncMinutes: 5,
      remoteSyncMinutes: 20,
      autoClassify: 'off',
      weeklyConsolidate: false,
      autoDailyReport: false,
      autoWeeklyReport: false,
    },
  });

  const scheduler = new ServerScheduler({
    db,
    timezone: 'UTC',
    getConfig: () => cfg,
    listPlugins: () => [{ id: 'auto-classify' }, { id: 'weekly-report' }] as PromptPlugin[],
    runSync: async (scope) => {
      syncScopes.push(scope);
    },
    isSyncing: () => false,
    jobs: fakeJobs,
  });

  const t0 = Date.parse('2026-05-08T14:00:00Z');
  await scheduler.tick(t0);
  assert.deepEqual(syncScopes, ['all']);
  assert.equal(scheduler.status().lastLocalSyncAt, t0);
  assert.equal(scheduler.status().lastRemoteSyncAt, t0);
  assert.deepEqual(startedPlugins, []);

  // Second tick within localSyncMinutes does not re-sync.
  await scheduler.tick(t0 + 60_000);
  assert.deepEqual(syncScopes, ['all']);

  // After localSyncMinutes elapse (but before remoteSyncMinutes), only local syncs.
  await scheduler.tick(t0 + 6 * 60_000);
  assert.deepEqual(syncScopes, ['all', 'local']);
});
