import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_SCHEDULE_CONFIG, parseConfig } from '../src/config.ts';
import { listPlugins, preparePluginRun } from '../src/core/plugins.ts';
import { resolveJobDisplayName } from '../src/core/runner.ts';
import {
  ServerScheduler,
  isDailyPlanDue,
  isDailyPlanOverdue,
  lastDailyPlanSlot,
} from '../src/core/scheduler.ts';
import { dashboardOverview, topicTree } from '../src/core/web.ts';
import { listInsights, setTopicLinks, upsertTopic, writeInsight, writeTopicProgress } from '../src/core/write.ts';
import { createMcpServer } from '../src/mcp.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { seed, turn } from './helpers.ts';

function seedSimpleSession(
  db: ReturnType<typeof openDatabase>,
  nativeId: string,
  startedAt: number,
  opts: { title?: string; input?: string; conclusion?: string } = {},
): string {
  return seed(
    db,
    nativeId,
    [
      turn(`${nativeId}-t1`, 0, 300, {
        startedAt,
        endedAt: startedAt + 300_000,
        inputText: opts.input ?? `Work on ${nativeId}`,
        conclusionText: opts.conclusion ?? `Finished ${nativeId}`,
      }),
    ],
    {
      host: 'macbook',
      cwd: '/Users/dev/app',
      repoUrl: 'https://github.com/acme/app',
      title: opts.title ?? `Session ${nativeId}`,
    },
  );
}

test('Wave 4: planned topic status works end-to-end across HTTP, topicTree nextStep, MCP, and CLI', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-wave4-planned-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const db = openDatabase(dbPath);
  const { server } = createHttpServer({ db, dbPath, configPath, timezone: 'UTC' });

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. POST /api/topics creates a planned topic
  const createRes = await fetch(`${base}/api/topics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'OpenAPI Spec Export', status: 'planned' }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { topic: { id: string; status: string; name: string } };
  assert.equal(created.topic.status, 'planned');

  // Attach progress nextStep and verify GET /api/topics exposes nextStep & progressSummary
  writeTopicProgress(db, {
    topicId: created.topic.id,
    summary: 'Plan to generate OpenAPI JSON from route handlers.',
    nextStep: 'Wire route extractor and drift check',
    milestones: [],
    source: 'user',
    engine: 'test',
    timezone: 'UTC',
  });

  const treeRes = await fetch(`${base}/api/topics?status=planned`);
  assert.equal(treeRes.status, 200);
  const tree = (await treeRes.json()) as {
    flat: { id: string; status: string; nextStep: string | null; progressSummary: string | null }[];
  };
  assert.equal(tree.flat.length, 1);
  assert.equal(tree.flat[0]!.status, 'planned');
  assert.equal(tree.flat[0]!.nextStep, 'Wire route extractor and drift check');
  assert.match(tree.flat[0]!.progressSummary ?? '', /OpenAPI JSON/);

  // Direct topicTree check + verify planned topics never enter auto-stalled detection
  const now = Date.now();
  const ov = dashboardOverview(db, { from: now - 7 * 86_400_000, to: now, timezone: 'UTC', now });
  assert.equal(ov.stalledTopics.some((s) => s.id === created.topic.id), false);

  // 2. MCP upsert_topic & list_topics accept status='planned'
  const mcp = createMcpServer(db, { timezone: 'UTC' });
  const rpc = (name: string, args: Record<string, unknown>) =>
    mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }) as { result?: { content?: { type: string; text: string }[]; isError?: boolean } };

  const upRes = rpc('upsert_topic', { name: 'Custom Skill Templates', status: 'planned', source: 'user' });
  assert.equal(upRes.result?.isError, false);
  const listRes = rpc('list_topics', { status: 'planned' });
  assert.equal(listRes.result?.isError, false);
  const parsedList = JSON.parse(listRes.result?.content?.[0]?.text ?? '{}') as {
    topics?: { name: string; status: string }[];
  };
  const plannedTopics = parsedList.topics ?? [];
  assert.equal(plannedTopics.length, 2);
  assert.ok(plannedTopics.every((x) => x.status === 'planned'));

  // 3. CLI `idid topics --status planned --json`
  const cliOut = execFileSync(
    process.execPath,
    ['src/cli.ts', 'topics', '--db', dbPath, '--status', 'planned', '--json'],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  const cliTopics = JSON.parse(cliOut) as { name: string; status: string }[];
  assert.equal(cliTopics.length, 2);
  assert.ok(cliTopics.every((x) => x.status === 'planned'));

  // 4. PATCH /api/topics/:id transitions planned -> active -> done
  const patchRes = await fetch(`${base}/api/topics/${encodeURIComponent(created.topic.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { topic: { status: string } };
  assert.equal(patched.topic.status, 'active');

  const fullTree = topicTree(db);
  const node = fullTree.flat.find((n) => n.id === created.topic.id);
  assert.equal(node?.status, 'active');
  assert.equal(node?.nextStep, 'Wire route extractor and drift check');
});

test('Wave 4: daily-plan insight persists edits via PUT and stays isolated from Reports and Reflections', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-wave4-plan-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const db = openDatabase(dbPath);
  const { server } = createHttpServer({ db, dbPath, configPath, timezone: 'UTC' });

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;

  const dayStart = Date.UTC(2026, 11, 23, 0, 0, 0);
  const dayEnd = dayStart + 86_400_000;
  const sid = seedSimpleSession(db, 'dp-s1', dayStart - 4 * 3_600_000, {
    title: 'Fix webhook retry',
    conclusion: 'Unique index added; run concurrent replay test tomorrow.',
  });

  // Seed a regular daily report and a reflection insight for isolation verification
  writeInsight(db, {
    kind: 'daily',
    periodStart: dayStart - 86_400_000,
    periodEnd: dayStart,
    body: 'Yesterday daily report',
    basis: { spans: [{ sessionId: sid, startTurnId: null, endTurnId: null }], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'test',
  });

  // Write daily-plan via MCP
  const mcp = createMcpServer(db, { timezone: 'UTC' });
  const mcpWrite = mcp.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'write_insight',
      arguments: {
        kind: 'daily-plan',
        periodStart: '2026-12-23',
        periodEnd: '2026-12-24',
        body: '- [ ] **Verify webhook replay tests** — Unique index landed yesterday.\n- [ ] **Check CSV cancel UX** — Finish support walkthrough.',
        spans: [{ sessionId: sid }],
      },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  }) as { result?: { isError?: boolean; structuredContent?: { id: string } } };
  assert.notEqual(mcpWrite.result?.isError, true);

  // GET /api/insights?kind=daily-plan returns the plan with resolved sessionTitle
  const getRes = await fetch(`${base}/api/insights?kind=daily-plan`);
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as {
    insights: { id: string; kind: string; body: string; basis: { spans: { sessionId: string; sessionTitle?: string | null }[] } }[];
  };
  assert.equal(getBody.insights.length, 1);
  assert.equal(getBody.insights[0]!.kind, 'daily-plan');
  assert.equal(getBody.insights[0]!.basis.spans[0]!.sessionTitle, 'Fix webhook retry');

  // Toggle first checkbox via PUT /api/insights/:id (user version wins)
  const toggledBody = getBody.insights[0]!.body.replace('- [ ] **Verify', '- [x] **Verify');
  const putRes = await fetch(`${base}/api/insights/${encodeURIComponent(getBody.insights[0]!.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: toggledBody }),
  });
  assert.equal(putRes.status, 200);
  const updated = (await putRes.json()) as { insight: { body: string; source: string } };
  assert.equal(updated.insight.source, 'user');
  assert.match(updated.insight.body, /^- \[x\] \*\*Verify/m);

  // Verify daily-plan does NOT leak into daily/weekly/monthly/yearly or reflection queries
  assert.equal(listInsights(db, { kind: 'daily' }).every((i) => i.kind === 'daily'), true);
  assert.equal(listInsights(db, { kind: 'weekly' }).length, 0);
  assert.equal(listInsights(db, { kind: 'insight:double-loop' }).length, 0);
  assert.equal(listInsights(db, { kind: 'daily-plan' }).length, 1);
  assert.equal(listInsights(db, { kind: 'daily-plan' })[0]!.periodStart, dayStart);
  assert.equal(listInsights(db, { kind: 'daily-plan' })[0]!.periodEnd, dayEnd);
});

test('Wave 4: autoDailyPlan config default, 06:00 schedule, and strict 0-token dirty gates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-wave4-sched-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'scheduler-state.json');
  const db = openDatabase(dbPath);
  const { server } = createHttpServer({ db, dbPath, configPath, timezone: 'UTC' });

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. Default config has autoDailyPlan=false; PATCH /api/config/settings persists autoDailyPlan=true
  assert.equal(DEFAULT_SCHEDULE_CONFIG.autoDailyPlan, false);
  const parsedDefault = parseConfig({ privacy: [] });
  assert.equal(parsedDefault.schedule, undefined);
  const parsedEnabled = parseConfig({ privacy: [], schedule: { autoDailyPlan: true } });
  assert.equal(parsedEnabled.schedule?.autoDailyPlan, true);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const patchRes = await fetch(`http://127.0.0.1:${addr.port}/api/config/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ schedule: { autoDailyPlan: true } }),
  });
  assert.equal(patchRes.status, 200);
  const patchedCfg = (await patchRes.json()) as { schedule: { config: { autoDailyPlan?: boolean } } };
  assert.equal(patchedCfg.schedule.config.autoDailyPlan, true);

  // 2. Time-window math (Asia/Shanghai 06:00)
  const sh0559 = Date.UTC(2026, 11, 22, 21, 59, 0); // 2026-12-23 05:59 +08:00
  const sh0600 = Date.UTC(2026, 11, 22, 22, 0, 0);  // 2026-12-23 06:00 +08:00
  const sh0930 = Date.UTC(2026, 11, 23, 1, 30, 0);  // 2026-12-23 09:30 +08:00
  assert.equal(isDailyPlanDue(false, sh0600, null, 'Asia/Shanghai'), false);
  assert.equal(isDailyPlanDue(true, sh0559, null, 'Asia/Shanghai'), false);
  assert.equal(isDailyPlanDue(true, sh0600, null, 'Asia/Shanghai'), true);
  assert.equal(isDailyPlanDue(true, sh0930, sh0600, 'Asia/Shanghai'), false);
  assert.equal(lastDailyPlanSlot(sh0930, 'Asia/Shanghai'), sh0600);
  assert.equal(isDailyPlanOverdue(true, sh0930, sh0559, 'Asia/Shanghai'), true);
  assert.equal(isDailyPlanOverdue(true, sh0930, sh0600, 'Asia/Shanghai'), false);

  // 3. Strict 0-token gates inside ServerScheduler
  const started: { pluginId: string; from?: string; to?: string }[] = [];
  let busyPlan = false;
  const fakeJobs = {
    hasConflict: (pid: string) => pid === 'daily-plan' && busyPlan,
    runningJob: () => undefined,
    start(opts: { pluginId: string; from?: string; to?: string }) {
      started.push({ pluginId: opts.pluginId, from: opts.from, to: opts.to });
      return { id: `plan-job-${started.length}` };
    },
  };
  const cfg = parseConfig({
    privacy: [],
    schedule: { syncEnabled: false, autoClassify: 'off', autoDailyPlan: true },
  });
  const skillsDir = join(process.cwd(), 'skills');
  const makeSched = () =>
    new ServerScheduler({
      db,
      timezone: 'UTC',
      getConfig: () => cfg,
      listPlugins: () => listPlugins({ skillsDir, userPluginsDir: join(dir, 'none') }),
      runSync: async () => {},
      isSyncing: () => false,
      jobs: fakeJobs as unknown as import('../src/core/runner.ts').JobManager,
      statePath,
    });

  const morning = Date.UTC(2026, 11, 23, 7, 0, 0);
  const dayStart = Date.UTC(2026, 11, 23, 0, 0, 0);

  // Gate A: Only planned/done topics & 0 recent turns -> 0-token skip!
  upsertTopic(db, { name: 'Future Idea', status: 'planned', source: 'user' });
  const s1 = makeSched();
  await s1.tick(morning);
  assert.equal(started.length, 0);
  assert.match(s1.status().lastDailyPlanSkippedReason ?? '', /0 消耗/);

  // Gate B: Active topic exists, but daily-plan job is busy -> skip without starting duplicate
  upsertTopic(db, { name: 'Active Feature', status: 'active', source: 'user' });
  busyPlan = true;
  const s2 = makeSched();
  await s2.tick(morning + 86_400_000);
  assert.equal(started.length, 0);
  busyPlan = false;

  // Gate C: Active topic exists & not busy -> triggers daily-plan once
  const s3 = makeSched();
  await s3.tick(morning + 2 * 86_400_000);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.pluginId, 'daily-plan');
  assert.equal(started[0]!.from, '2026-12-25');
  assert.equal(started[0]!.to, '2026-12-26');

  // Gate D: Today already has a daily-plan insight -> 0-token skip!
  writeInsight(db, {
    kind: 'daily-plan',
    periodStart: dayStart + 3 * 86_400_000,
    periodEnd: dayStart + 4 * 86_400_000,
    body: '- [ ] **Already drafted** — Existing plan.',
    basis: { spans: [], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'test',
  });
  const s4 = makeSched();
  await s4.tick(morning + 3 * 86_400_000);
  assert.equal(started.length, 1);
  assert.match(s4.status().lastDailyPlanSkippedReason ?? '', /已生成/);
});

test('Wave 4: daily-plan skill discovery, pre-packed briefing, and display name resolution', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const skillsDir = join(process.cwd(), 'skills');
  const plugins = listPlugins({ skillsDir, userPluginsDir: join(tmpdir(), 'idid-none-w4') });
  const dp = plugins.find((p) => p.id === 'daily-plan');
  assert.ok(dp, 'daily-plan built-in skill must be discovered');
  assert.equal(dp.name, 'daily-plan');
  assert.equal(dp.readMode, 'dialogue');

  const now = Date.now();
  const yest = now - 20 * 3_600_000;
  const sid = seedSimpleSession(db, 'brief-s1', yest, {
    title: 'Optimize order query',
    conclusion: 'Added composite index; verify CSV export next.',
  });
  const tActive = upsertTopic(db, { name: 'Dashboard Speed', status: 'active', source: 'user' });
  const tPlanned = upsertTopic(db, { name: 'OpenAPI Export', status: 'planned', source: 'user' });
  setTopicLinks(db, {
    sessions: [{ sessionId: sid, links: [{ topicId: tActive.id }] }],
    source: 'user',
    engine: 'test',
  });
  writeTopicProgress(db, {
    topicId: tActive.id,
    summary: 'Cut latency to 180ms.',
    nextStep: 'Verify CSV cancel button',
    milestones: [],
    source: 'user',
    engine: 'test',
    timezone: 'UTC',
  });
  writeTopicProgress(db, {
    topicId: tPlanned.id,
    summary: 'Spec export planned.',
    nextStep: 'Generate OpenAPI JSON',
    milestones: [],
    source: 'user',
    engine: 'test',
    timezone: 'UTC',
  });

  const prepared = preparePluginRun(plugins, 'daily-plan', {
    db,
    timezone: 'UTC',
    lang: 'zh',
    from: '2026-12-23',
    to: '2026-12-24',
  });
  assert.match(prepared.prompt, /Optimize order query/);
  assert.match(prepared.prompt, /Dashboard Speed/);
  assert.match(prepared.prompt, /Verify CSV cancel button/);
  assert.match(prepared.prompt, /OpenAPI Export/);
  assert.match(prepared.prompt, /kind: "daily-plan"/);

  assert.equal(resolveJobDisplayName('daily-plan', 'daily-plan'), '生成今日计划');
  assert.equal(resolveJobDisplayName('daily-plan', 'daily-plan', { lang: 'en' }), 'Daily Plan');
});
