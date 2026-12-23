import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { parseConfig, saveConfig } from '../src/config.ts';
import { installSkills, listPlugins } from '../src/core/plugins.ts';
import {
  buildAutoClassifyBatchBriefing,
  detectCliRunners,
  formatMcpToolPhase,
  hasEmbeddedAgyEffort,
  listOtherCodexMcpServers,
  MAX_AUTO_CLASSIFY_BATCH_BRIEFING_CHARS,
  parseAgyModelsOutput,
  parseCliStreamEvent,
  parseOpenCodeModelsOutput,
  parsePiModelsOutput,
  resolveJobDisplayName,
} from '../src/core/runner.ts';
import {
  countDirtySessions,
  hasNewTopicChangesForConsolidate,
  isAutoScheduleDue,
  isAutoScheduleOverdue,
  isWeeklyConsolidateDue,
  isWeeklyConsolidateOverdue,
  lastAutoScheduleSlot,
  lastWeeklyConsolidateSlot,
  ServerScheduler,
} from '../src/core/scheduler.ts';
import {
  ADHOC_GROUP_ID,
  calendarView,
  dashboardOverview,
  pendingAutoClassifyIds,
  unclassifiedSessions,
} from '../src/core/web.ts';
import {
  deleteTopic,
  getTopicProgress,
  listTopicsCatalog,
  mergeTopics,
  setTopicLinks,
  undoRun,
  upsertTopic,
  writeTopicProgress,
} from '../src/core/write.ts';
import { createMcpServer } from '../src/mcp.ts';
import { ingestSession, INTERNAL_RUN_MARKER } from '../src/ingest.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { cleanAntigravityUserInput } from '../src/sources/antigravity.ts';
import { formatLocal, parseTime } from '../src/time.ts';
import { seed, turn } from './helpers.ts';

// WHATWG Fetch blocks a small set of ports (e.g. 6000, 6665-6669, 10080) that Windows ephemeral allocation can occasionally pick.
const FETCH_BAD_PORTS = new Set([5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
async function listenOnSafePort(server: ReturnType<typeof createHttpServer>['server']): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    if (!FETCH_BAD_PORTS.has(port)) return port;
    await new Promise<void>((r) => server.close(() => r()));
  }
  throw new Error('Could not bind to a fetch-safe ephemeral port');
}

function seedSession(db: ReturnType<typeof openDatabase>, nativeId: string, startedAt: number, repoUrl: string): string {
  return seed(
    db,
    nativeId,
    [
      turn(`${nativeId}-t1`, 0, 120, {
        startedAt,
        endedAt: startedAt + 120_000,
        inputText: 'Implement feature and verify tests',
        conclusionText: 'Done.',
      }),
    ],
    { title: `Session ${nativeId}`, cwd: '/work/demo', repoUrl },
  );
}

test('config parses and persists runner & schedule strictly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-cfg-test-'));
  try {
    const file = join(dir, 'config.json');
    const saved = saveConfig(file, {
      hosts: [{ name: 'local', ssh: null, agents: ['codex'], roots: {} }],
      privacy: [],
      runner: { cli: 'codex', model: 'gpt-5', effort: 'high' },
      schedule: { syncEnabled: true, localSyncMinutes: 5, remoteSyncMinutes: 30, autoClassify: 'daily_22' },
    });
    assert.equal(saved.runner?.cli, 'codex');
    assert.equal(saved.runner?.model, 'gpt-5');
    assert.equal(saved.runner?.effort, 'high');
    assert.equal(saved.schedule?.autoClassify, 'daily_22');
    assert.throws(() => parseConfig({ privacy: [], runner: { cli: 'unknown' } }));
    assert.throws(() => parseConfig({ privacy: [], runner: { cli: 'codex', effort: 123 } }));
    assert.throws(() => parseConfig({ privacy: [], schedule: { autoClassify: 'every_1m' } }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installSkills links built-in skills to agents, claude, and codex directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-skills-test-'));
  try {
    const skillsDir = join(dir, 'repo-skills');
    const fakeHome = join(dir, 'home');
    mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
    mkdirSync(join(skillsDir, 'weekly-report'), { recursive: true });
    writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nbody\n');
    writeFileSync(join(skillsDir, 'weekly-report', 'SKILL.md'), '---\nname: weekly-report\n---\nbody\n');

    const res = installSkills({ skillsDir, home: fakeHome });
    assert.equal(res.installed.length, 6);
    assert.ok(existsSync(join(fakeHome, '.agents', 'skills', 'auto-classify', 'SKILL.md')));
    assert.ok(existsSync(join(fakeHome, '.claude', 'skills', 'auto-classify', 'SKILL.md')));
    assert.ok(existsSync(join(fakeHome, '.codex', 'skills', 'weekly-report', 'SKILL.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI Runner executes plugin, reports exact DB summary via SSE, and cleanly undoes via undoRun', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-runner-test-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');

  const db = openDatabase(dbPath);
  const now = Date.now();
  const sessionId = seedSession(db, 's1', now - 3600_000, 'https://github.com/demo/app');

  const fakeSpawn = (() => {
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, {
      stdout,
      stderr,
      stdin,
      kill: () => {
        proc.emit('close', 143);
        return true;
      },
    });
    setTimeout(() => {
      stdout.write(`${JSON.stringify({ type: 'thread.started' })}\n`);
      stdout.write(
        `${JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'link_topics' } })}\n`,
      );
      // Simulate MCP tool writes performed by the spawned CLI agent
      const created = upsertTopic(db, { name: 'Web 升级', parentId: null, source: 'model' });
      setTopicLinks(db, {
        sessions: [{ sessionId, links: [{ topicId: created.id, reason: 'auto' }] }],
        source: 'model',
        engine: 'mcp:codex',
      });
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 30);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    skillsDir,
    runnerOptions: {
      spawnFn: fakeSpawn,
      detectFn: () => [
        {
          id: 'codex',
          name: 'Codex CLI',
          installed: true,
          path: '/usr/bin/codex',
          status: 'installed',
          statusNote: '已安装',
          loginCommand: 'codex login',
          defaultModel: null,
          defaultModelLabel: 'Codex 默认模型',
          defaultEffort: null,
          effortSupported: true,
          allowCustomModel: true,
        },
        {
          id: 'claude',
          name: 'Claude Code CLI',
          installed: false,
          path: null,
          status: 'not_installed',
          statusNote: '未安装',
          loginCommand: 'claude login',
          defaultModel: null,
          defaultModelLabel: 'Claude 默认模型',
          defaultEffort: null,
          effortSupported: true,
          allowCustomModel: true,
        },
      ],
    },
  });

  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Check unclassified endpoint before run
    const beforeUnclass = await (await fetch(`${base}/api/unclassified`)).json();
    assert.equal(beforeUnclass.total, 1);

    // 2. Settings PATCH persists runner & schedule
    const setRes = await fetch(`${base}/api/config/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runner: { cli: 'codex', model: 'o4-mini' },
        schedule: { syncEnabled: true, localSyncMinutes: 5, remoteSyncMinutes: 20, autoClassify: 'every_6h' },
      }),
    });
    assert.equal(setRes.status, 200);
    const setData = await setRes.json();
    assert.equal(setData.runner.cli, 'codex');
    assert.equal(setData.schedule.config.autoClassify, 'every_6h');

    // 3. Execute auto-classify plugin
    const execRes = await fetch(`${base}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(execRes.status, 202);
    const { job } = await execRes.json();
    assert.equal(job.status, 'running');

    // 4. Consume SSE events until completion
    const sseText = await (await fetch(`${base}/api/jobs/${job.id}/events`)).text();
    assert.ok(sseText.includes('"status":"completed"'));

    const doneJob = (await (await fetch(`${base}/api/jobs/${job.id}`)).json()).job;
    assert.equal(doneJob.status, 'completed');
    assert.equal(doneJob.summary.topicsCreated, 1);
    assert.equal(doneJob.summary.linksAdded, 1);
    assert.equal(doneJob.runIds.length, 1);

    const midUnclass = await (await fetch(`${base}/api/unclassified`)).json();
    assert.equal(midUnclass.total, 0);

    // 5. Undo the job and confirm links + auto-created orphan topic are reverted
    const undoRes = await fetch(`${base}/api/jobs/${job.id}/undo`, { method: 'POST', body: '{}' });
    assert.equal(undoRes.status, 200);
    const undoData = await undoRes.json();
    assert.equal(undoData.undoneRuns, 1);
    assert.equal(undoData.topicLinks, 1);
    assert.equal(undoData.topicsRemoved, 1);

    const afterUnclass = await (await fetch(`${base}/api/unclassified`)).json();
    assert.equal(afterUnclass.total, 1);

    // 6. Calendar exposes dayHeat, allRepos, and unclassifiedCount
    const cal = await (await fetch(`${base}/api/calendar?view=month&groupBy=repo`)).json();
    assert.equal(cal.unclassifiedCount, 1);
    assert.ok(Array.isArray(cal.dayHeat) && cal.dayHeat.length >= 1);
    assert.ok(cal.allRepos.includes('https://github.com/demo/app'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduler dirty-check gate skips auto-classify with 0 quota when nothing changed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-sched-test-'));
  const dbPath = join(dir, 'idid.db');
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');

  const db = openDatabase(dbPath);
  try {
    // Empty DB => dirty count is 0
    assert.deepEqual(countDirtySessions(db), { unclassified: 0, stale: 0 });
    assert.equal(isAutoScheduleDue('off', Date.now(), null, 'Asia/Shanghai'), false);
    assert.equal(isAutoScheduleDue('every_6h', Date.now(), null, 'Asia/Shanghai'), true);

    let started = 0;
    const fakeJobs = {
      runningJob: () => undefined,
      start: () => {
        started += 1;
        return { id: 'j1' };
      },
    } as unknown as import('../src/core/runner.ts').JobManager;

    const scheduler = new ServerScheduler({
      db,
      timezone: 'Asia/Shanghai',
      getConfig: () => ({
        hosts: null,
        privacy: [],
        schedule: { syncEnabled: false, localSyncMinutes: 5, remoteSyncMinutes: 20, autoClassify: 'every_6h' },
      }),
      listPlugins: () => listPlugins({ skillsDir }),
      runSync: async () => {},
      isSyncing: () => false,
      jobs: fakeJobs,
    });

    await scheduler.tick(Date.now());
    assert.equal(started, 0);
    assert.ok(scheduler.status().lastAutoSkippedReason?.includes('0 消耗'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI Runner marks job failed when stream reports turn.failed even with exit code 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-runner-err-'));
  const dbPath = join(dir, 'idid.db');
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');
  const db = openDatabase(dbPath);

  const failingSpawn = (() => {
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
    setTimeout(() => {
      stdout.write(`${JSON.stringify({ type: 'turn.failed', error: { message: 'OAuth token expired' } })}\n`);
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 20);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: {
      spawnFn: failingSpawn,
      detectFn: () => [
        {
          id: 'codex',
          name: 'Codex CLI',
          installed: true,
          path: '/usr/bin/codex',
          status: 'installed',
          statusNote: '已安装',
          loginCommand: 'codex login',
          defaultModel: null,
          defaultModelLabel: 'Codex 默认模型',
          defaultEffort: null,
          effortSupported: true,
          allowCustomModel: true,
        },
      ],
    },
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const { job } = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, { method: 'POST', body: '{}' })
    ).json();
    await (await fetch(`${base}/api/jobs/${job.id}/events`)).text();
    const finalJob = (await (await fetch(`${base}/api/jobs/${job.id}`)).json()).job;
    assert.equal(finalJob.status, 'failed');
    assert.ok(finalJob.error?.includes('OAuth token expired'));
    assert.ok(finalJob.error?.includes('codex login'), `expected login hint in error, got: ${finalJob.error}`);

    // Runner detection stays strictly binary (installed) and never locks out retries
    const runnersAfter = await (await fetch(`${base}/api/runners`)).json();
    assert.equal(runnersAfter.detected[0].status, 'installed');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy and claude auth detection, stream parsing, and INTERNAL_RUN_MARKER system filtering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-cli-agy-'));
  const fakeBin = join(dir, 'bin');
  const fakeHome = join(dir, 'home');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  mkdirSync(join(fakeHome, '.gemini'), { recursive: true });

  // Create executable stubs for codex and agy
  const makeExe = (name: string) => {
    const p = join(fakeBin, name);
    writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  };
  makeExe('codex');
  makeExe('agy');

  const now = Date.now();
  // Detection relies solely on binary presence (zero fragile auth-file guessing)
  const detected = detectCliRunners({ envPath: fakeBin, home: fakeHome });
  const codex = detected.find((r) => r.id === 'codex');
  const agy = detected.find((r) => r.id === 'agy');
  assert.equal(codex?.status, 'installed');
  assert.equal(agy?.status, 'installed');

  // Installed/ready CLIs are sorted ahead of uninstalled ones
  const firstUninstalledIdx = detected.findIndex((r) => !r.installed);
  if (firstUninstalledIdx >= 0) {
    assert.ok(detected.slice(0, firstUninstalledIdx).every((r) => r.installed));
  }

  // Config accepts codex & agy
  assert.equal(parseConfig({ privacy: [], runner: { cli: 'codex' } }).runner?.cli, 'codex');
  assert.equal(parseConfig({ privacy: [], runner: { cli: 'agy' } }).runner?.cli, 'agy');

  // INTERNAL_RUN_MARKER automatically classifies persisted internal sessions as 'system'
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  try {
    const internalId = seed(
      db,
      'internal-agy-1',
      [
        turn('t-int', 0, 60, {
          startedAt: now - 60_000,
          endedAt: now,
          inputText: `${INTERNAL_RUN_MARKER}\n请使用已接入的 idid MCP 工具执行自动归类`,
        }),
      ],
      { agent: 'antigravity', title: 'auto-classify' },
    );
    const row = db.prepare('SELECT kind FROM sessions WHERE id = ?').get(internalId) as { kind: string };
    assert.equal(row.kind, 'system');

    // Verify agy stream-json event handling through HTTP server
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
    writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');

    let capturedArgs: string[] = [];
    const agySpawn = ((_cmd: string, args: string[]) => {
      capturedArgs = args;
      const proc = new EventEmitter() as ChildProcess;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
      setTimeout(() => {
        stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'c1' })}\n`);
        stdout.write(
          `${JSON.stringify({
            event: 'step_update',
            step_update: {
              step_type: 'tool',
              state: 'ACTIVE',
              tool_name: 'call_mcp_tool',
              tool_info: { parameters: { ServerName: 'idid', ToolName: 'link_topics' } },
            },
          })}\n`,
        );
        stdout.write(`${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } })}\n`);
        stdout.end();
        stderr.end();
        proc.emit('close', 0);
      }, 20);
      return proc;
    }) as unknown as typeof import('node:child_process').spawn;

    const { server } = createHttpServer({
      db,
      dbPath,
      configPath: join(dir, 'config.json'),
      skillsDir,
      runnerOptions: {
        spawnFn: agySpawn,
        detectFn: () => [
          {
            id: 'agy',
            name: 'Antigravity CLI',
            installed: true,
            path: join(fakeBin, 'agy'),
            status: 'installed',
            statusNote: '已安装',
            loginCommand: 'agy login',
            defaultModel: 'Gemini 4 Neon (XHigh)',
            defaultModelLabel: 'Gemini 4 Neon (XHigh)',
            defaultEffort: 'xhigh',
            effortSupported: true,
            allowCustomModel: true,
          },
        ],
      },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const { job } = await (
        await fetch(`${base}/api/plugins/auto-classify/execute`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cli: 'agy' }),
        })
      ).json();
      await (await fetch(`${base}/api/jobs/${job.id}/events`)).text();
      const finalJob = (await (await fetch(`${base}/api/jobs/${job.id}`)).json()).job;
      assert.equal(finalJob.status, 'completed');
      assert.equal(finalJob.cli, 'agy');
      assert.ok(capturedArgs.includes('-p'));
      assert.ok(capturedArgs.some((a) => a.includes(INTERNAL_RUN_MARKER)));
      assert.ok(finalJob.logs.some((l: string) => l.includes('正在保存对话归属')));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner model discovery, effort passthrough, agy embedded-effort guard, and runs.engine provenance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-models-test-'));
  const fakeBin = join(dir, 'bin');
  const fakeHome = join(dir, 'home');
  const dbPath = join(dir, 'idid.db');
  const skillsDir = join(dir, 'skills');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');

  for (const bin of ['codex', 'agy', 'claude']) {
    writeFileSync(join(fakeBin, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }

  const now = Date.now();
  writeFileSync(
    join(fakeHome, '.codex', 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'tok' } }),
  );
  writeFileSync(
    join(fakeHome, '.codex', 'config.toml'),
    'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "max"\n',
  );
  writeFileSync(
    join(fakeHome, '.codex', 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT 6.2 Sol',
          visibility: 'list',
          default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }],
        },
        {
          slug: 'internal-hidden',
          display_name: 'Hidden',
          visibility: 'hide',
          default_reasoning_level: 'low',
          supported_reasoning_levels: ['low'],
        },
      ],
    }),
  );

  writeFileSync(
    join(fakeHome, '.gemini', 'jetski-standalone-oauth-token'),
    JSON.stringify({ token: { access_token: 'tok', refresh_token: 'ref' } }),
  );
  writeFileSync(
    join(fakeHome, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }),
  );

  writeFileSync(
    join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({ model: 'opus[1m]', effortLevel: 'high' }),
  );

  const detected = detectCliRunners({ envPath: fakeBin, home: fakeHome });
  const codexDef = detected.find((r) => r.id === 'codex')!;
  const agyDef = detected.find((r) => r.id === 'agy')!;
  const claudeDef = detected.find((r) => r.id === 'claude')!;
  assert.equal(codexDef.defaultModel, 'gpt-6.2-sol');
  assert.equal(codexDef.defaultModelLabel, 'gpt-6.2-sol');
  assert.equal(codexDef.defaultEffort, 'max');
  assert.equal(agyDef.defaultModel, 'Gemini 4 Neon (XHigh)');
  assert.equal(agyDef.defaultEffort, 'xhigh');
  assert.equal(claudeDef.defaultModel, 'opus[1m]');
  assert.equal(claudeDef.defaultEffort, 'high');

  const parsedAgy = parseAgyModelsOutput(
    [
      'Fetching available models...',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gemini-pro-orchestrator\tGemini Pro Orchestrator',
    ].join('\n'),
  );
  assert.equal(parsedAgy.length, 2);
  assert.equal(parsedAgy[0]!.effortEmbedded, true);
  assert.equal(parsedAgy[0]!.defaultEffort, 'xhigh');
  assert.deepEqual(parsedAgy[0]!.supportedEfforts, []);
  assert.equal(parsedAgy[1]!.effortEmbedded, false);
  assert.ok(parsedAgy[1]!.supportedEfforts.includes('high'));
  assert.equal(hasEmbeddedAgyEffort('Gemini 4 Neon (XHigh)'), true);
  assert.equal(hasEmbeddedAgyEffort('gemini-pro-orchestrator'), false);

  const db = openDatabase(dbPath);
  const sessionId = seedSession(db, 'ms1', now - 3600_000, 'https://github.com/demo/app');
  const spawnCalls: { cmd: string; args: string[] }[] = [];

  const mockSpawn = ((cmd: string, args: string[]) => {
    spawnCalls.push({ cmd, args });
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
    setTimeout(() => {
      const topic = upsertTopic(db, { name: `Topic-${spawnCalls.length}`, parentId: null, source: 'model' });
      setTopicLinks(db, {
        sessions: [{ sessionId, links: [{ topicId: topic.id, reason: 'test' }] }],
        source: 'model',
        engine: 'mcp:external',
      });
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 15);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: {
      home: fakeHome,
      spawnFn: mockSpawn,
      detectFn: () => detected,
    },
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    const codexModels = await (await fetch(`${base}/api/runners/codex/models`)).json();
    assert.deepEqual(
      codexModels.models.map((m: { id: string }) => m.id),
      ['gpt-6.2-sol'],
    );
    assert.deepEqual(codexModels.models[0].supportedEfforts, ['low', 'high', 'max']);

    const claudeModels = await (await fetch(`${base}/api/runners/claude/models`)).json();
    assert.equal(claudeModels.models[0].id, 'opus[1m]');

    // Execute codex with explicit model + effort
    const run1 = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', model: 'gpt-6.2-sol', effort: 'high' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${run1.job.id}/events`)).text();
    const job1 = (await (await fetch(`${base}/api/jobs/${run1.job.id}`)).json()).job;
    assert.equal(job1.status, 'completed');
    assert.equal(job1.model, 'gpt-6.2-sol');
    assert.equal(job1.effort, 'high');
    assert.ok(spawnCalls[0]!.args.includes('-m'));
    assert.ok(spawnCalls[0]!.args.includes('gpt-6.2-sol'));
    assert.ok(spawnCalls[0]!.args.includes('model_reasoning_effort="high"'));
    const eng1 = db.prepare('SELECT engine FROM runs WHERE id = ?').get(job1.runIds[0]) as { engine: string };
    assert.equal(eng1.engine, 'cli:codex:gpt-6.2-sol:high');

    // Execute agy with embedded-effort model + conflicting effort => --effort MUST be skipped
    const run2 = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'agy', model: 'gemini-4-neon-xhigh', effort: 'low' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${run2.job.id}/events`)).text();
    const job2 = (await (await fetch(`${base}/api/jobs/${run2.job.id}`)).json()).job;
    assert.equal(job2.status, 'completed');
    assert.ok(spawnCalls[1]!.args.includes('--model'));
    assert.ok(spawnCalls[1]!.args.includes('gemini-4-neon-xhigh'));
    assert.equal(spawnCalls[1]!.args.includes('--effort'), false);
    const eng2 = db.prepare('SELECT engine FROM runs WHERE id = ?').get(job2.runIds[0]) as { engine: string };
    assert.equal(eng2.engine, 'cli:agy:gemini-4-neon-xhigh');

    // Execute agy with non-embedded model + effort => --effort MUST be passed
    const run3 = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'agy', model: 'gemini-pro-orchestrator', effort: 'high' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${run3.job.id}/events`)).text();
    const job3 = (await (await fetch(`${base}/api/jobs/${run3.job.id}`)).json()).job;
    assert.equal(job3.status, 'completed');
    assert.ok(spawnCalls[2]!.args.includes('--effort'));
    assert.ok(spawnCalls[2]!.args.includes('high'));
    const eng3 = db.prepare('SELECT engine FROM runs WHERE id = ?').get(job3.runIds[0]) as { engine: string };
    assert.equal(eng3.engine, 'cli:agy:gemini-pro-orchestrator:high');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('heatmap, overview agentBreakdown/activeHosts, recent runs, self-mirror insight, and hostToggle work end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-v2-api-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const db = openDatabase(dbPath);
  const now = Date.now();
  const s1 = seed(
    db,
    'hm-1',
    [
      turn('hm-1-t1', 0, 120, { startedAt: now - 3600_000, endedAt: now - 3480_000 }),
      turn('hm-1-t2', 1, 120, { startedAt: now - 3300_000, endedAt: now - 3180_000 }),
    ],
    { agent: 'claude-code', host: 'laptop', repoUrl: 'https://github.com/demo/one' },
  );
  seed(
    db,
    'hm-2',
    [
      turn('hm-2-t1', 0, 120, { startedAt: now - 1800_000, endedAt: now - 1680_000 }),
      turn('hm-2-t2', 1, 120, { startedAt: now - 1500_000, endedAt: now - 1380_000 }),
    ],
    { agent: 'codex', host: 'dev-box', repoUrl: 'https://github.com/demo/two' },
  );

  saveConfig(configPath, {
    hosts: [
      { name: 'laptop', ssh: null, agents: ['claude-code', 'codex'], roots: {} },
      { name: 'dev-box', ssh: 'dev-box', agents: ['codex'], roots: {} },
    ],
    privacy: [],
  });

  const { server } = createHttpServer({ db, dbPath, configPath });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Overview exposes activeHosts and agentBreakdown
    const ov = await (
      await fetch(`${base}/api/overview?from=${now - 7 * 86_400_000}&to=${now + 60_000}&gap=10&groupBy=topic`)
    ).json();
    assert.equal(ov.activeHosts, 2);
    assert.equal(ov.agentBreakdown.length, 2);
    assert.equal(
      ov.agentBreakdown.reduce((acc: number, a: { share: number }) => acc + a.share, 0),
      100,
    );

    // 2. Heatmap returns 12 * 7 = 84 days with activeDays >= 1
    const hm = await (await fetch(`${base}/api/stats/heatmap?weeks=12&gap=10&tz=Asia/Shanghai`)).json();
    assert.equal(hm.weeks, 12);
    assert.equal(hm.days.length, 84);
    assert.ok(hm.activeDays >= 1);

    // 3. self-mirror insight can be created & queried
    const insRes = await fetch(`${base}/api/insights`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'self-mirror',
        periodStart: now - 30 * 86_400_000,
        periodEnd: now,
        body: '## 思考与习惯观察\n\n### 先看根因\n你喜欢先定位根因。\n\n## 可沉淀为个人规则\n1. 先查证再改代码。',
        basis: {
          spans: [{ sessionId: s1, startTurnId: null, endTurnId: null }],
          stats: { timezone: 'Asia/Shanghai', presenceGapMinutes: 10 },
        },
      }),
    });
    assert.equal(insRes.status, 201);
    const listMirror = await (await fetch(`${base}/api/insights?kind=self-mirror`)).json();
    assert.equal(listMirror.insights.length, 1);
    assert.equal(listMirror.insights[0].kind, 'self-mirror');

    // 4. Recent runs endpoint returns persisted runs
    const topic = upsertTopic(db, { name: 'Demo', parentId: null, source: 'model' });
    setTopicLinks(db, {
      sessions: [{ sessionId: s1, links: [{ topicId: topic.id, reason: 'r' }] }],
      source: 'model',
      engine: 'cli:codex:gpt-5.3-codex',
    });
    const runsRes = await (await fetch(`${base}/api/runs?limit=10`)).json();
    assert.ok(runsRes.runs.length >= 1);
    assert.equal(runsRes.runs[0].engine, 'cli:codex:gpt-5.3-codex');
    assert.equal(runsRes.runs[0].topicLinks, 1);

    // 5. hostToggle pauses a host in config.json
    const togRes = await fetch(`${base}/api/config/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostToggle: { name: 'dev-box', enabled: false } }),
    });
    assert.equal(togRes.status, 200);
    const togData = await togRes.json();
    const devBox = togData.config.hosts.find((h: { name: string }) => h.name === 'dev-box');
    assert.equal(devBox.enabled, false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanAntigravityUserInput strips XML wrappers and ingestSession overwrites input_text on re-parse', () => {
  assert.equal(
    cleanAntigravityUserInput(
      '<USER_REQUEST>\n帮我看下今天的报错日志\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOS: macOS\n</ADDITIONAL_METADATA>',
    ),
    '帮我看下今天的报错日志',
  );
  assert.equal(
    cleanAntigravityUserInput('<USER_REQUEST>\n被截断的开头请求'),
    '被截断的开头请求',
  );
  assert.equal(
    cleanAntigravityUserInput('普通文本\n<ADDITIONAL_METADATA>ignored'),
    '普通文本',
  );
  assert.equal(
    cleanAntigravityUserInput(`${INTERNAL_RUN_MARKER}\n请整理最近会话`),
    `${INTERNAL_RUN_MARKER}\n请整理最近会话`,
  );

  const db = openDatabase(':memory:');
  try {
    const now = Date.now();
    const makeParsed = (inputText: string | null) => ({
      agent: 'antigravity' as const,
      nativeId: 'ag-clean-1',
      kind: 'main' as const,
      cwd: '/work/demo',
      repoUrl: null,
      gitBranch: null,
      title: null,
      extra: null,
      history: ['ag-clean-1:0'],
      turns: [
        {
          nativeId: 'ag-clean-1:0',
          startedAt: now - 60_000,
          endedAt: now - 50_000,
          initiator: 'human' as const,
          initiatorRaw: 'USER_EXPLICIT',
          inputText,
          conclusionText: 'OK',
          commentaryText: null,
          status: 'completed' as const,
          model: null,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          extra: null,
          toolCalls: [],
        },
      ],
    });
    ingestSession(db, {
      host: 'mac',
      session: makeParsed('<USER_REQUEST>\n原始带标签\n</USER_REQUEST>'),
      parentId: null,
      repoUrl: null,
      statsOnly: false,
    });
    const before = db
      .prepare('SELECT input_text FROM turns WHERE id = ?')
      .get('antigravity:ag-clean-1:0') as { input_text: string };
    assert.equal(before.input_text, '<USER_REQUEST>\n原始带标签\n</USER_REQUEST>');

    ingestSession(db, {
      host: 'mac',
      session: makeParsed(cleanAntigravityUserInput('<USER_REQUEST>\n原始带标签\n</USER_REQUEST>')),
      parentId: null,
      repoUrl: null,
      statsOnly: false,
    });
    const after = db
      .prepare('SELECT input_text FROM turns WHERE id = ?')
      .get('antigravity:ag-clean-1:0') as { input_text: string };
    assert.equal(after.input_text, '原始带标签');
  } finally {
    db.close();
  }
});

test('unclassified API unifies stale definition (excludes reviewed skips) and exposes 7d/30d/all counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-unclass-test-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  const now = Date.now();
  const DAY = 86_400_000;

  const s1 = seedSession(db, 'u-fresh-1d', now - 1 * DAY, 'https://github.com/demo/app');
  const s2 = seedSession(db, 'u-skip-2d', now - 2 * DAY, 'https://github.com/demo/app');
  seedSession(db, 'u-old-15d', now - 15 * DAY, 'https://github.com/demo/app');
  seedSession(db, 'u-ancient-45d', now - 45 * DAY, 'https://github.com/demo/app');

  // Model reviewed s2 and deliberately skipped it (links: [])
  setTopicLinks(db, {
    sessions: [{ sessionId: s2, links: [] }],
    source: 'model',
    engine: 'cli:agy:test',
  });

  const { server } = createHttpServer({ db, dbPath, configPath: join(dir, 'config.json') });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    // Default (7d + staleOnly=true): s2 is excluded!
    const res7 = await (await fetch(`${base}/api/unclassified?limit=50`)).json();
    assert.equal(res7.total, 1);
    assert.deepEqual(
      res7.sessions.map((s: { id: string }) => s.id),
      [s1],
    );
    assert.deepEqual(res7.counts, { days7: 1, days30: 2, all: 3 });

    // Opt-out staleOnly=0 includes s2 again
    const resRaw = await (await fetch(`${base}/api/unclassified?staleOnly=0&limit=50`)).json();
    assert.equal(resRaw.total, 2);

    // Adding a brand new turn to s2 changes its fingerprint -> automatically re-enters stale unclassified
    db.prepare(
      `INSERT INTO turns (id, session_id, idx, started_at, ended_at, initiator, input_text, conclusion_text, status)
       VALUES (?, ?, 1, ?, ?, 'human', 'Follow-up turn', 'Sure', 'completed')`,
    ).run('codex:u-skip-2d-t2', s2, now - 10_000, now - 5_000);

    const resAfterNewTurn = await (await fetch(`${base}/api/unclassified?limit=50`)).json();
    assert.equal(resAfterNewTurn.total, 2);
    assert.deepEqual(resAfterNewTurn.counts, { days7: 2, days30: 3, all: 4 });

    // POST /api/sync returns addedSessions field
    const syncRes = await (
      await fetch(`${base}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'remote' }),
      })
    ).json();
    assert.equal(syncRes.ok, true);
    assert.equal(typeof syncRes.addedSessions, 'number');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('continuous multi-batch runner loops to completion, guards against spin, and supports graceful + force stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-batch-test-'));
  const dbPath = join(dir, 'idid.db');
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'auto-classify', 'SKILL.md'),
    `---\nname: 自动归类\ndescription: 归类测试\nreadMode: dialogue\n---\n归类 {{from}} 到 {{to}}\n`,
  );

  const db = openDatabase(dbPath);
  const now = Date.now();
  const detectedStub = [
    {
      id: 'codex' as const,
      name: 'Codex CLI',
      installed: true,
      path: '/usr/bin/codex',
      status: 'installed' as const,
      statusNote: '已安装',
      loginCommand: 'codex login',
      defaultModel: null,
      defaultModelLabel: '默认',
      defaultEffort: null,
      effortSupported: true,
      allowCustomModel: true,
    },
  ];

  // Mode controls mock behavior across sub-cases
  let mockBehavior: 'classify-two' | 'noop' | 'graceful-slow' | 'force-on-second' = 'classify-two';
  let spawnCount = 0;
  const killedSignals: string[] = [];
  let secondBatchStarted!: () => void;
  let secondBatchReady = new Promise<void>((r) => {
    secondBatchStarted = r;
  });

  const classifyNext = (limit: number) => {
    const stale = db
      .prepare(
        `SELECT s.id FROM sessions s
          WHERE s.kind = 'main'
            AND NOT EXISTS (SELECT 1 FROM topic_links tl WHERE tl.session_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics')
          ORDER BY s.id ASC LIMIT ?`,
      )
      .all(limit) as { id: string }[];
    if (stale.length === 0) return;
    const topic = upsertTopic(db, { name: 'BatchTopic', parentId: null, source: 'model' });
    setTopicLinks(db, {
      sessions: stale.map((r) => ({ sessionId: r.id, links: [{ topicId: topic.id, reason: 'batch' }] })),
      source: 'model',
      engine: 'mcp:external',
    });
  };

  const mockSpawn = (() => {
    spawnCount += 1;
    const callNum = spawnCount;
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    let closed = false;
    const finish = (code: number | null) => {
      if (closed) return;
      closed = true;
      stdout.end();
      stderr.end();
      proc.emit('close', code);
    };
    Object.assign(proc, {
      stdout,
      stderr,
      stdin,
      kill: (sig?: string) => {
        killedSignals.push(String(sig ?? 'SIGTERM'));
        setTimeout(() => finish(null), 5);
        return true;
      },
    });

    if (mockBehavior === 'classify-two') {
      setTimeout(() => {
        classifyNext(2);
        finish(0);
      }, 10);
    } else if (mockBehavior === 'noop') {
      setTimeout(() => finish(0), 10);
    } else if (mockBehavior === 'graceful-slow') {
      setTimeout(() => {
        classifyNext(2);
        finish(0);
      }, 60);
    } else if (mockBehavior === 'force-on-second') {
      if (callNum === 1) {
        setTimeout(() => {
          classifyNext(2);
          finish(0);
        }, 10);
      } else {
        setTimeout(() => secondBatchStarted(), 10);
        // Stay alive until killed by force stop
      }
    }
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: { spawnFn: mockSpawn, detectFn: () => detectedStub },
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    // Case A: 5 sessions, batchSize=2 -> 3 consecutive batches -> completed
    for (let i = 1; i <= 5; i += 1) {
      seedSession(db, `ba-${i}`, now - i * 3600_000, 'https://github.com/demo/app');
    }
    mockBehavior = 'classify-two';
    spawnCount = 0;
    const runA = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${runA.job.id}/events`)).text();
    const jobA = (await (await fetch(`${base}/api/jobs/${runA.job.id}`)).json()).job;
    assert.equal(spawnCount, 3);
    assert.equal(jobA.status, 'completed');
    assert.equal(jobA.batchIndex, 3);
    assert.equal(jobA.processedCount, 5);
    assert.equal(jobA.remainingCount, 0);
    assert.equal(jobA.runIds.length, 5);

    // Case B: Anti-spin hard guard stops after 1 noop batch
    for (let i = 1; i <= 3; i += 1) {
      seedSession(db, `bb-${i}`, now - i * 3600_000, 'https://github.com/demo/app');
    }
    mockBehavior = 'noop';
    spawnCount = 0;
    const runB = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${runB.job.id}/events`)).text();
    const jobB = (await (await fetch(`${base}/api/jobs/${runB.job.id}`)).json()).job;
    assert.equal(spawnCount, 1);
    assert.equal(jobB.status, 'stopped');
    assert.ok(jobB.phase.includes('无新增进展'));
    assert.equal(jobB.remainingCount, 3);

    // Case C: Graceful stop completes batch 1 cleanly then stops before batch 2
    mockBehavior = 'graceful-slow';
    spawnCount = 0;
    const runC = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
      })
    ).json();
    const stopGraceful = await (
      await fetch(`${base}/api/jobs/${runC.job.id}/stop?mode=graceful`, { method: 'POST', body: '{}' })
    ).json();
    assert.equal(stopGraceful.job.status, 'running');
    assert.equal(stopGraceful.job.stopRequested, 'graceful');
    await (await fetch(`${base}/api/jobs/${runC.job.id}/events`)).text();
    const jobC = (await (await fetch(`${base}/api/jobs/${runC.job.id}`)).json()).job;
    assert.equal(spawnCount, 1);
    assert.equal(jobC.status, 'stopped');
    assert.equal(jobC.runIds.length, 2);
    assert.equal(jobC.remainingCount, 1);

    // Case D: Force stop during batch 2 kills child immediately & preserves batch 1 results + undo works
    for (let i = 1; i <= 4; i += 1) {
      seedSession(db, `bd-${i}`, now - i * 3600_000, 'https://github.com/demo/app');
    }
    mockBehavior = 'force-on-second';
    spawnCount = 0;
    killedSignals.length = 0;
    secondBatchReady = new Promise<void>((r) => {
      secondBatchStarted = r;
    });
    const runD = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
      })
    ).json();
    await secondBatchReady;
    const stopForce = await (
      await fetch(`${base}/api/jobs/${runD.job.id}/stop?mode=force`, { method: 'POST', body: '{}' })
    ).json();
    assert.equal(stopForce.job.status, 'stopped');
    assert.equal(stopForce.job.stopRequested, 'force');
    assert.ok(killedSignals.includes('SIGTERM'));
    assert.equal(stopForce.job.runIds.length, 2);

    // Undo on stopped job cleanly rolls back batch 1
    const undoRes = await (
      await fetch(`${base}/api/jobs/${runD.job.id}/undo`, { method: 'POST', body: '{}' })
    ).json();
    assert.equal(undoRes.undoneRuns, 2);
    assert.equal(undoRes.topicLinks, 2);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/sessions/:id includes agent/host/kind metadata and SPA fallback serves index.html on client routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-spa-session-'));
  const dbPath = join(dir, 'idid.db');
  const staticDir = join(dir, 'dist');
  mkdirSync(join(staticDir, 'assets'), { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>IDID_SPA</body></html>');
  writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log("ok");');

  const db = openDatabase(dbPath);
  const sid = seedSession(db, 'meta-1', Date.now() - 10_000, 'https://github.com/demo/app');
  const { server } = createHttpServer({ db, dbPath, configPath: join(dir, 'config.json'), staticDir });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    const sessRes = await fetch(`${base}/api/sessions/${encodeURIComponent(sid)}?mode=dialogue`);
    assert.equal(sessRes.status, 200);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.session.id, sid);
    assert.equal(sessJson.session.agent, 'claude-code');
    assert.equal(typeof sessJson.session.host, 'string');
    assert.ok(sessJson.session.host.length > 0);
    assert.equal(sessJson.session.kind, 'main');

    for (const path of ['/today', '/review?tab=week&date=2026-12-12', '/me', '/topics/abc-123', '/topics/v1.0']) {
      const r = await fetch(`${base}${path}`);
      assert.equal(r.status, 200, `SPA fallback should return 200 for ${path}`);
      assert.ok((await r.text()).includes('IDID_SPA'));
    }

    const assetOk = await fetch(`${base}/assets/app.js`);
    assert.equal(assetOk.status, 200);
    const assetMissing = await fetch(`${base}/assets/missing.js`);
    assert.equal(assetMissing.status, 404);
    const apiMissing = await fetch(`${base}/api/does-not-exist`);
    assert.equal(apiMissing.status, 404);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeTopics, deleteTopic, <=3 depth guard, topic-progress archive + undo, today-pulse, MCP tools, and weeklyConsolidate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-up3-test-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const db = openDatabase(dbPath);
  const now = Date.now();
  const shanghaiMidnight = parseTime(formatLocal(now, 'Asia/Shanghai').slice(0, 10), 'Asia/Shanghai');
  const s1Ts = Math.max(shanghaiMidnight + 5 * 60_000, now - 2 * 3600_000);
  const s2Ts = Math.max(shanghaiMidnight + 6 * 60_000, now - 1 * 3600_000);

  const s1 = seedSession(db, 'up3-s1', s1Ts, 'https://github.com/demo/app');
  const s2 = seedSession(db, 'up3-s2', s2Ts, 'https://github.com/demo/app');

  const l1 = upsertTopic(db, { name: '工作领域', source: 'user' });
  const l2a = upsertTopic(db, { name: '告警治理', parentId: l1.id, source: 'model' });
  const l2b = upsertTopic(db, { name: '告警排查', parentId: l1.id, source: 'model' });
  const l3 = upsertTopic(db, { name: '规则调优', parentId: l2a.id, source: 'model' });

  // 1. Depth <= 3 guard
  assert.throws(
    () => upsertTopic(db, { name: '第四级非法', parentId: l3.id, source: 'user' }),
    /at most 3 levels/,
  );

  // Link s1 to BOTH l2a (model) and l2b (user), and s2 to l2b (model)
  setTopicLinks(db, {
    sessions: [{ sessionId: s1, links: [{ topicId: l2a.id, reason: 'auto' }] }],
    source: 'model',
    engine: 'cli:test',
  });
  // Add a user link on l2b for s1 and a model link on l2b for s2
  db.prepare(
    `INSERT INTO topic_links (id, topic_id, session_id, start_turn_id, end_turn_id, reason, source, run_id, created_at)
     VALUES (?, ?, ?, NULL, NULL, 'user pick', 'user', NULL, ?)`,
  ).run('ul-s1-l2b', l2b.id, s1, now);
  setTopicLinks(db, {
    sessions: [{ sessionId: s2, links: [{ topicId: l2b.id, reason: 's2 auto' }] }],
    source: 'model',
    engine: 'cli:test',
  });

  // Cycle check: cannot merge parent l1 into child l2a
  assert.throws(
    () => mergeTopics(db, { sourceTopicId: l1.id, targetTopicId: l2a.id, source: 'user', engine: 'web' }),
    /subtopics/,
  );
  // Protect user-owned topic from automatic model merge
  assert.throws(
    () => mergeTopics(db, { sourceTopicId: l1.id, targetTopicId: l2b.id, source: 'model', engine: 'mcp:test' }),
    /set by the user/,
  );

  // Merge duplicate l2b into l2a: s1 deduplicated & upgraded to user, s2 migrated, l2b removed
  const merged = mergeTopics(db, {
    sourceTopicId: l2b.id,
    targetTopicId: l2a.id,
    source: 'model',
    engine: 'mcp:test',
  });
  assert.equal(merged.deduplicatedLinks, 1);
  assert.equal(merged.movedLinks, 1);
  assert.ok(merged.runId);
  const s1Link = db
    .prepare('SELECT topic_id, source FROM topic_links WHERE session_id = ?')
    .all(s1) as { topic_id: string; source: string }[];
  assert.equal(s1Link.length, 1);
  assert.equal(s1Link[0]!.topic_id, l2a.id);
  assert.equal(s1Link[0]!.source, 'user');

  // 2. Topic progress archive: model write -> readable -> undoRun removes it -> user write blocks model override
  const wp1 = writeTopicProgress(db, {
    topicId: l2a.id,
    summary: '告警降噪已完成第一阶段，噪音下降 60%。',
    nextStep: '下周清理剩余旧规则。',
    milestones: [{ date: '2026-12-12', title: '完成降噪', detail: '合并重复策略', sessionId: s1 }],
    source: 'model',
    engine: 'cli:test',
  });
  assert.ok(wp1.id && wp1.runId);
  const readProg1 = getTopicProgress(db, l2a.id);
  assert.equal(readProg1?.summary, '告警降噪已完成第一阶段，噪音下降 60%。');
  assert.equal(readProg1?.nextStep, '下周清理剩余旧规则。');
  assert.equal(readProg1?.milestones.length, 1);

  const undone = undoRun(db, wp1.runId!);
  assert.equal(undone.insights, 1);
  assert.equal(getTopicProgress(db, l2a.id), null);

  // Catalog includes recent session titles
  const catalog = listTopicsCatalog(db);
  assert.ok(catalog.some((c) => c.id === l2a.id && c.recentSessions.length >= 2));

  // 3. HTTP routes: PATCH stalled, PUT progress, GET topicDetail, GET today-pulse, POST merge, DELETE topic, weeklyConsolidate
  const { server } = createHttpServer({ db, dbPath, configPath });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    const patchRes = await fetch(`${base}/api/topics/${l2a.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'stalled', name: '告警专项治理' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.topic.status, 'stalled');
    assert.equal(patched.topic.name, '告警专项治理');

    const putProg = await fetch(`${base}/api/topics/${l2a.id}/progress`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        summary: '人工确认：核心告警策略已稳定。',
        nextStep: '验证线上灰度观察 3 天',
        milestones: [{ date: '2026-12-12', title: '线上灰度', detail: '已发布', sessionId: s2 }],
      }),
    });
    assert.equal(putProg.status, 200);
    // Automatic model write must not overwrite user-authored progress
    const blockedModelProg = writeTopicProgress(db, {
      topicId: l2a.id,
      summary: '模型试图覆盖',
      source: 'model',
      engine: 'mcp:test',
    });
    assert.ok(blockedModelProg.skipped);

    const det = await (await fetch(`${base}/api/topics/${l2a.id}`)).json();
    assert.equal(det.progress.summary, '人工确认：核心告警策略已稳定。');
    assert.equal(det.progress.nextStep, '验证线上灰度观察 3 天');

    const pulseRes = await (await fetch(`${base}/api/today-pulse?gap=10&tz=Asia/Shanghai`)).json();
    assert.equal(pulseRes.hours.length, 24);
    assert.ok(pulseRes.todaySessions >= 2);
    assert.equal(pulseRes.topicProgress[l2a.id].nextStep, '验证线上灰度观察 3 天');

    // Non-empty delete fails without force, succeeds with force=1 and promotes children
    const delFail = await fetch(`${base}/api/topics/${l2a.id}?force=0`, { method: 'DELETE', body: '{}' });
    assert.equal(delFail.status, 400);
    const delOk = await fetch(`${base}/api/topics/${l2a.id}?force=1`, { method: 'DELETE', body: '{}' });
    assert.equal(delOk.status, 200);
    const delJson = await delOk.json();
    assert.equal(delJson.reparentedChildren, 1);

    // MCP server exposes merge_topics, delete_topic, write_topic_progress, get_topic_detail
    const mcp = createMcpServer(db, { timezone: 'Asia/Shanghai' });
    mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test' } } });
    const listTools = mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) as {
      result: { tools: { name: string }[] };
    };
    const toolNames = new Set(listTools.result.tools.map((t) => t.name));
    assert.ok(toolNames.has('merge_topics'));
    assert.ok(toolNames.has('delete_topic'));
    assert.ok(toolNames.has('write_topic_progress'));
    assert.ok(toolNames.has('get_topic_detail'));

    // Weekly consolidate setting persistence & due check (Sunday 20:00 Asia/Shanghai)
    const setSched = await fetch(`${base}/api/config/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schedule: { weeklyConsolidate: true } }),
    });
    assert.equal(setSched.status, 200);
    const setSchedJson = await setSched.json();
    assert.equal(setSchedJson.schedule.config.weeklyConsolidate, true);

    const sun20 = Date.parse('2026-12-13T12:30:00Z'); // Sunday 20:30 Asia/Shanghai
    assert.equal(isWeeklyConsolidateDue(true, sun20, null, 'Asia/Shanghai'), true);
    assert.equal(isWeeklyConsolidateDue(true, sun20, sun20 - 60_000, 'Asia/Shanghai'), false);
    assert.equal(isWeeklyConsolidateDue(false, sun20, null, 'Asia/Shanghai'), false);
    assert.equal(typeof hasNewTopicChangesForConsolidate(db), 'boolean');

    // Empty delete helper works directly
    const emptyT = upsertTopic(db, { name: '空测试事项', source: 'model' });
    const directDel = deleteTopic(db, { id: emptyT.id, source: 'model' });
    assert.equal(directDel.id, emptyT.id);

    // MCP upsert_topic allows model to transition concrete topic active -> done -> stalled -> active,
    // while strictly refusing to overwrite a user-owned topic's status.
    const modelTask = upsertTopic(db, { name: '一次性修复任务', source: 'model' });
    const doneCall = mcp.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'upsert_topic', arguments: { id: modelTask.id, status: 'done' } },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(doneCall.result.isError, false);
    assert.equal(JSON.parse(doneCall.result.content[0]!.text).status, 'done');

    const userTask = upsertTopic(db, { name: '用户锁定事项', source: 'user' });
    const blockedDone = mcp.handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'upsert_topic', arguments: { id: userTask.id, status: 'done' } },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(blockedDone.result.isError, true);
    assert.ok(blockedDone.result.content[0]!.text.includes('user'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-classify continuous hardening: skipped links:[] marks reviewed, snapshot isolates concurrent sync, and strong circuit breaker stops 1-item/progress-only spin loops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-spin-guard-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');

  const now = Date.now();
  // 1. Verify link_topics(sessionId, []) marks BOTH completed AND open-ended sessions as reviewed
  const sSkippedDone = seedSession(db, 'skip-done', now - 20_000, 'https://github.com/demo/app');
  const sSkippedOpen = seed(db, 'skip-open', [
    turn('skip-open-t1', 100, null, { status: 'open', conclusionText: null }),
  ]);
  assert.ok(pendingAutoClassifyIds(db).includes(sSkippedDone));
  assert.ok(pendingAutoClassifyIds(db).includes(sSkippedOpen));
  setTopicLinks(db, {
    sessions: [
      { sessionId: sSkippedDone, links: [] },
      { sessionId: sSkippedOpen, links: [] },
    ],
    source: 'model',
    engine: 'mcp:external',
  });
  assert.equal(pendingAutoClassifyIds(db).includes(sSkippedDone), false, 'completed skipped session must not be re-fetched');
  assert.equal(pendingAutoClassifyIds(db).includes(sSkippedOpen), false, 'open skipped session reviewed after lastActiveAt must not spin');
  assert.equal(unclassifiedSessions(db, { staleOnly: true }).total, 0);

  // 2. Test locked target snapshot against concurrent sync + circuit breaker against progress-only & 1-item/batch spin
  const detectedStub = [
    {
      id: 'codex' as const,
      name: 'Codex CLI',
      installed: true,
      path: '/usr/bin/codex',
      status: 'installed' as const,
      statusNote: '已安装',
      loginCommand: 'codex login',
      defaultModel: 'gpt-5.3-codex',
      defaultModelLabel: 'gpt-5.3-codex',
      defaultEffort: 'medium',
      effortSupported: true,
      allowCustomModel: true,
    },
  ];

  let spawnCount = 0;
  let scenario: 'concurrent-sync' | 'progress-only-spin' | 'one-item-spin' = 'concurrent-sync';
  const existingTopic = upsertTopic(db, { name: 'SpinGuardTopic', parentId: null, source: 'model' });

  const mockSpawn = (() => {
    spawnCount += 1;
    const callIdx = spawnCount;
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });

    setTimeout(() => {
      if (scenario === 'concurrent-sync') {
        // Mid-run, a concurrent background sync inserts 5 brand-new sessions!
        if (callIdx === 1) {
          for (let k = 1; k <= 5; k += 1) {
            seedSession(db, `concurrent-new-${k}`, now - k * 1000, 'https://github.com/demo/app');
          }
        }
        // Classify ONLY the initial snapshot sessions (snap-1..snap-4)
        const pendingSnap = db
          .prepare(
            `SELECT s.id FROM sessions s
              WHERE s.id LIKE 'claude-code:snap-%'
                AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics')
              ORDER BY s.id ASC LIMIT 2`,
          )
          .all() as { id: string }[];
        if (pendingSnap.length > 0) {
          setTopicLinks(db, {
            sessions: pendingSnap.map((r) => ({ sessionId: r.id, links: [{ topicId: existingTopic.id }] })),
            source: 'model',
            engine: 'mcp:external',
          });
        }
      } else if (scenario === 'progress-only-spin') {
        // Writes a run row (topic-progress) WITHOUT shrinking remaining sessions -> old `&&` guard missed this!
        writeTopicProgress(db, {
          topicId: existingTopic.id,
          summary: `Batch ${callIdx} progress rewrite`,
          nextStep: null,
          milestones: [],
          source: 'model',
          engine: 'mcp:external',
          timezone: 'UTC',
        });
      } else if (scenario === 'one-item-spin') {
        // With default batchSize=45, classifying only 1 session out of 10 must trip the tiny-progress breaker immediately!
        const one = db
          .prepare(
            `SELECT s.id FROM sessions s
              WHERE s.id LIKE 'claude-code:tiny-%'
                AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id AND r.analyzer = 'topics')
              ORDER BY s.id ASC LIMIT 1`,
          )
          .all() as { id: string }[];
        if (one.length > 0) {
          setTopicLinks(db, {
            sessions: [{ sessionId: one[0]!.id, links: [{ topicId: existingTopic.id }] }],
            source: 'model',
            engine: 'mcp:external',
          });
        }
      }
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 10);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: { spawnFn: mockSpawn, detectFn: () => detectedStub },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Scenario A: Snapshot lock ignores concurrent new sessions inserted during batch 1
    for (let i = 1; i <= 4; i += 1) {
      seedSession(db, `snap-${i}`, now - (100 + i) * 1000, 'https://github.com/demo/app');
    }
    scenario = 'concurrent-sync';
    spawnCount = 0;
    const resA = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${resA.job.id}/events`)).text();
    const jobA = (await (await fetch(`${base}/api/jobs/${resA.job.id}`)).json()).job;
    assert.equal(spawnCount, 2, 'Snapshot lock must finish after 2 batches of original 4 sessions, ignoring 5 concurrent arrivals');
    assert.equal(jobA.status, 'completed');
    assert.equal(jobA.remainingCount, 0);
    assert.equal(jobA.processedCount, 4);

    // Scenario B: Batch writes a non-empty run (topic-progress) while remaining count stays flat -> stops after 1 batch!
    scenario = 'progress-only-spin';
    spawnCount = 0;
    const resB = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 45 }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${resB.job.id}/events`)).text();
    const jobB = (await (await fetch(`${base}/api/jobs/${resB.job.id}`)).json()).job;
    assert.equal(spawnCount, 1, 'Progress-only batch with zero drop in remaining must trip breaker immediately');
    assert.equal(jobB.status, 'stopped');
    assert.ok(jobB.phase.includes('无新增进展'));

    // Scenario C: Batch processes only 1 item out of many with default batchSize=45 -> trips tiny-progress breaker immediately!
    for (let i = 1; i <= 6; i += 1) {
      seedSession(db, `tiny-${i}`, now - (200 + i) * 1000, 'https://github.com/demo/app');
    }
    scenario = 'one-item-spin';
    spawnCount = 0;
    const resC = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', mode: 'continuous' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${resC.job.id}/events`)).text();
    const jobC = (await (await fetch(`${base}/api/jobs/${resC.job.id}`)).json()).job;
    assert.equal(jobC.batchSize, 45, 'Default batchSize should be 45');
    assert.equal(spawnCount, 1, '1-item/batch spin loop must be stopped after batch 1');
    assert.equal(jobC.status, 'stopped');
    assert.ok(jobC.phase.includes('推进过慢'), `Expected slow-progress stop message, got: ${jobC.phase}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('opencode, pi, and dsh runners: detection, model discovery, MCP injection & cleanup, stream/usage/error parsing, and anti-pollution', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-new-runners-'));
  const fakeBin = join(dir, 'bin');
  const fakeHome = join(dir, 'home');
  const dbPath = join(dir, 'idid.db');
  const skillsDir = join(dir, 'skills');
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(fakeHome, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true });
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');

  for (const bin of ['opencode', 'pi', 'dsh']) {
    writeFileSync(join(fakeBin, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  // OpenCode JSONC config with comment + trailing comma
  writeFileSync(
    join(fakeHome, '.config', 'opencode', 'opencode.jsonc'),
    `{\n  // user default\n  "model": "anthropic/claude-sonnet-4-5",\n}\n`,
  );
  // Pi settings.json + custom models.json
  writeFileSync(
    join(fakeHome, '.pi', 'agent', 'settings.json'),
    JSON.stringify({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-6', defaultThinkingLevel: 'high' }),
  );
  writeFileSync(
    join(fakeHome, '.pi', 'agent', 'models.json'),
    JSON.stringify({
      providers: {
        ollama: { models: [{ id: 'qwen2.5-coder:7b', name: 'Qwen Coder', reasoning: false }] },
      },
    }),
  );

  // Temporarily clear XDG_CONFIG_HOME / PI_CODING_AGENT_DIR so defaults read from fakeHome
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.PI_CODING_AGENT_DIR;

  const db = openDatabase(dbPath);
  t.after(() => {
    if (prevXdg !== undefined) process.env.XDG_CONFIG_HOME = prevXdg;
    else delete process.env.XDG_CONFIG_HOME;
    if (prevPiDir !== undefined) process.env.PI_CODING_AGENT_DIR = prevPiDir;
    else delete process.env.PI_CODING_AGENT_DIR;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Detection + config acceptance + default inspection
  const detected = detectCliRunners({ envPath: fakeBin, home: fakeHome });
  const oc = detected.find((r) => r.id === 'opencode')!;
  const pi = detected.find((r) => r.id === 'pi')!;
  const dsh = detected.find((r) => r.id === 'dsh')!;
  assert.equal(oc.installed, true);
  assert.equal(oc.defaultModel, 'anthropic/claude-sonnet-4-5');
  assert.equal(pi.installed, true);
  assert.equal(pi.defaultModel, 'anthropic/claude-sonnet-4-6');
  assert.equal(pi.defaultEffort, 'high');
  assert.equal(dsh.installed, true);
  assert.equal(dsh.effortSupported, false);
  assert.equal(dsh.allowCustomModel, false);

  assert.equal(parseConfig({ privacy: [], runner: { cli: 'opencode' } }).runner?.cli, 'opencode');
  assert.equal(parseConfig({ privacy: [], runner: { cli: 'pi' } }).runner?.cli, 'pi');
  assert.equal(parseConfig({ privacy: [], runner: { cli: 'dsh' } }).runner?.cli, 'dsh');

  // 2. Model list parsers for OpenCode & Pi
  const ocModels = parseOpenCodeModelsOutput(
    ['Database migration complete.', 'opencode/big-pickle', 'anthropic/claude-sonnet-4-5', 'invalid line'].join('\n'),
  );
  assert.deepEqual(
    ocModels.map((m) => m.id),
    ['opencode/big-pickle', 'anthropic/claude-sonnet-4-5'],
  );
  const piModels = parsePiModelsOutput(
    [
      'provider    model                context  max-out  thinking  images',
      'anthropic   claude-sonnet-4-6    200k     16k      yes       yes',
      'ollama      qwen2.5-coder:7b     32k      4k       no        no',
    ].join('\n'),
  );
  assert.deepEqual(
    piModels.map((m) => ({ id: m.id, hasThinking: m.supportedEfforts.length > 0 })),
    [
      { id: 'anthropic/claude-sonnet-4-6', hasThinking: true },
      { id: 'ollama/qwen2.5-coder:7b', hasThinking: false },
    ],
  );

  // 3. Stream event parsing (phase, MCP tool prefix normalization, usage/cost, fatal errors)
  assert.equal(formatMcpToolPhase('idid_link_topics'), '正在保存对话归属…');

  const ocTool = parseCliStreamEvent('opencode', JSON.stringify({ type: 'tool_use', part: { tool: 'idid_list_topics' } }));
  assert.equal(ocTool.phase, '正在查看已有事情列表…');
  const ocUsage = parseCliStreamEvent(
    'opencode',
    JSON.stringify({
      type: 'step_finish',
      part: { tokens: { input: 200, output: 150, reasoning: 50, cache: { read: 1000, write: 20 }, total: 1420 }, cost: 0.012 },
    }),
  );
  assert.deepEqual(ocUsage.usage, {
    mode: 'add',
    inputTokens: 200,
    outputTokens: 200,
    cacheReadTokens: 1000,
    cacheWriteTokens: 20,
    totalTokens: 1420,
    costUsd: 0.012,
  });
  const ocErr = parseCliStreamEvent(
    'opencode',
    JSON.stringify({ type: 'error', error: { name: 'APIError', data: { message: 'Model is unavailable.' } } }),
  );
  assert.equal(ocErr.fatalError, 'Model is unavailable.');

  const piTool = parseCliStreamEvent('pi', JSON.stringify({ type: 'tool_execution_start', toolName: 'mcp__idid__overview' }));
  assert.equal(piTool.phase, '正在浏览待整理对话…');
  const piEnd = parseCliStreamEvent(
    'pi',
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Classified 3 sessions.' }],
        stopReason: 'stop',
        usage: { input: 500, output: 120, cacheRead: 300, cacheWrite: 0, totalTokens: 920, cost: { total: 0.008 } },
      },
    }),
  );
  assert.equal(piEnd.phase, 'Classified 3 sessions.');
  assert.equal(piEnd.usage?.totalTokens, 920);
  assert.equal(piEnd.usage?.costUsd, 0.008);
  const piErr = parseCliStreamEvent(
    'pi',
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '401 unauthorized' } }),
  );
  assert.equal(piErr.fatalError, '401 unauthorized');

  const dshTool = parseCliStreamEvent('dsh', JSON.stringify({ type: 'tool_call', tool: 'mcp__idid__write_annotation' }));
  assert.equal(dshTool.phase, '正在写入对话小结…');
  const dshStep = parseCliStreamEvent(
    'dsh',
    JSON.stringify({
      type: 'status',
      phase: 'step_end',
      usage: { inputTokens: 800, outputTokens: 250, cacheReadTokens: 400, totalTokens: 1450 },
    }),
  );
  assert.equal(dshStep.usage?.totalTokens, 1450);
  assert.equal(dshStep.usage?.cacheReadTokens, 400);
  const dshErr = parseCliStreamEvent(
    'dsh',
    JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'error', error: { code: 'AUTH', message: 'Missing DEEPSEEK_API_KEY' } } }),
  );
  assert.equal(dshErr.fatalError, 'Missing DEEPSEEK_API_KEY');

  // 4. Anti-self-pollution: INTERNAL_RUN_MARKER tags internal runs as 'system' for opencode, pi, and dsh
  const now = Date.now();
  for (const agent of ['opencode', 'pi', 'dsh'] as const) {
    const sid = seed(
      db,
      `internal-${agent}-1`,
      [
        turn(`t-${agent}`, 0, 30, {
          startedAt: now - 30_000,
          endedAt: now,
          inputText: `${INTERNAL_RUN_MARKER}\nauto-classify run`,
        }),
      ],
      { agent },
    );
    const row = db.prepare('SELECT kind FROM sessions WHERE id = ?').get(sid) as { kind: string };
    assert.equal(row.kind, 'system', `${agent} internal run must be classified as system`);
  }

  // 5. End-to-end spawn verification via HTTP server: MCP injection, stdin prompt, usage aggregation, & temp cleanup
  const captured: {
    cli: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin: string;
    piMcpJson?: Record<string, unknown>;
    dshPatchText?: string;
    tempPath?: string;
  }[] = [];

  const mockSpawn = ((cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
    const cli = cmd.endsWith('opencode') ? 'opencode' : cmd.endsWith('pi') ? 'pi' : 'dsh';
    const rec: (typeof captured)[number] = { cli, args: [...args], cwd: opts.cwd, env: { ...opts.env }, stdin: '' };
    if (cli === 'pi') {
      const mcpPath = join(opts.cwd, '.pi', 'mcp.json');
      rec.piMcpJson = JSON.parse(readFileSync(mcpPath, 'utf8')) as Record<string, unknown>;
      rec.tempPath = opts.cwd;
    } else if (cli === 'dsh') {
      const patchIdx = args.indexOf('--patch');
      const patchPath = patchIdx >= 0 ? args[patchIdx + 1]! : '';
      rec.dshPatchText = readFileSync(patchPath, 'utf8');
      rec.tempPath = patchPath;
    }
    captured.push(rec);

    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdin.on('data', (chunk) => {
      rec.stdin += String(chunk);
    });
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });

    setTimeout(() => {
      if (cli === 'opencode') {
        stdout.write(`${JSON.stringify({ type: 'tool_use', part: { tool: 'idid_overview' } })}\n`);
        stdout.write(`${JSON.stringify({ type: 'step_finish', part: { tokens: { input: 100, output: 50, total: 150 }, cost: 0.002 } })}\n`);
      } else if (cli === 'pi') {
        stdout.write(`${JSON.stringify({ type: 'session', version: 3, id: 'p1' })}\n`);
        stdout.write(`${JSON.stringify({ type: 'tool_execution_start', toolName: 'mcp__idid__link_topics' })}\n`);
        stdout.write(`${JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }], usage: { input: 120, output: 40, totalTokens: 160 } } })}\n`);
      } else {
        stdout.write(`${JSON.stringify({ type: 'session', sessionId: 'session-1', cwd: opts.cwd })}\n`);
        stdout.write(`${JSON.stringify({ type: 'tool_call', tool: 'mcp__idid__upsert_topic' })}\n`);
        stdout.write(`${JSON.stringify({ type: 'status', phase: 'step_end', usage: { inputTokens: 90, outputTokens: 30, totalTokens: 120 } })}\n`);
        stdout.write(`${JSON.stringify({ type: 'final', sessionId: 'session-1', reason: { kind: 'completed' }, text: 'done' })}\n`);
      }
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 15);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: { home: fakeHome, spawnFn: mockSpawn, detectFn: () => detected },
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    // Check /api/runners/pi/models returns local default + models.json entries
    const piModelsRes = await (await fetch(`${base}/api/runners/pi/models`)).json();
    assert.ok(piModelsRes.models.some((m: { id: string }) => m.id === 'anthropic/claude-sonnet-4-6'));
    assert.ok(piModelsRes.models.some((m: { id: string }) => m.id === 'ollama/qwen2.5-coder:7b'));

    // Run OpenCode
    const ocRun = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'opencode', model: 'anthropic/claude-sonnet-4-5', effort: 'high' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${ocRun.job.id}/events`)).text();
    const ocFinal = (await (await fetch(`${base}/api/jobs/${ocRun.job.id}`)).json()).job;
    assert.equal(ocFinal.status, 'completed');
    assert.equal(ocFinal.tokenUsage?.totalTokens, 150);

    // Run Pi
    const piRun = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'pi', model: 'anthropic/claude-sonnet-4-6', effort: 'medium' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${piRun.job.id}/events`)).text();
    const piFinal = (await (await fetch(`${base}/api/jobs/${piRun.job.id}`)).json()).job;
    assert.equal(piFinal.status, 'completed');
    assert.equal(piFinal.tokenUsage?.totalTokens, 160);

    // Run DSH
    const dshRun = await (
      await fetch(`${base}/api/plugins/auto-classify/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'dsh' }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${dshRun.job.id}/events`)).text();
    const dshFinal = (await (await fetch(`${base}/api/jobs/${dshRun.job.id}`)).json()).job;
    assert.equal(dshFinal.status, 'completed');
    assert.equal(dshFinal.tokenUsage?.totalTokens, 120);

    // Verify captured spawn specs & cleanup
    const [capOc, capPi, capDsh] = captured;
    assert.ok(capOc!.args.includes('--format') && capOc!.args.includes('json'));
    assert.ok(capOc!.args.includes('-m') && capOc!.args.includes('anthropic/claude-sonnet-4-5'));
    assert.ok(capOc!.args.includes('--variant') && capOc!.args.includes('high'));
    const ocInjected = JSON.parse(capOc!.env.OPENCODE_CONFIG_CONTENT!) as { mcp: { idid: { type: string; command: string[] } } };
    assert.equal(ocInjected.mcp.idid.type, 'local');
    assert.ok(ocInjected.mcp.idid.command.includes(dbPath));
    assert.ok(capOc!.stdin.startsWith(INTERNAL_RUN_MARKER));

    assert.ok(capPi!.args.includes('--no-session') && capPi!.args.includes('--approve'));
    assert.ok(capPi!.args.includes('--no-extensions') && capPi!.args.includes('builtin:mcp'));
    assert.ok(capPi!.args.includes('--tools') && capPi!.args.includes('mcp__idid__*'));
    assert.ok(capPi!.args.includes('--thinking') && capPi!.args.includes('medium'));
    assert.equal(
      ((capPi!.piMcpJson as { mcpServers: { idid: { exposure: string } } }).mcpServers.idid.exposure),
      'direct',
    );
    assert.ok(capPi!.stdin.startsWith(INTERNAL_RUN_MARKER));
    assert.equal(existsSync(capPi!.tempPath!), false, 'Pi temp workdir must be cleaned up on close');

    assert.ok(capDsh!.args.includes('--profile') && capDsh!.args.includes('headless'));
    assert.ok(capDsh!.args.includes('--json') && capDsh!.args.includes('--approval-policy'));
    assert.ok(capDsh!.dshPatchText!.includes('@deepseek-ai/dsh-mcp-client'));
    assert.ok(capDsh!.dshPatchText!.includes(JSON.stringify(dbPath)));
    assert.ok(capDsh!.stdin.startsWith(INTERNAL_RUN_MARKER));
    assert.equal(existsSync(capDsh!.tempPath!), false, 'DSH temp patch file must be cleaned up on close');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('desktop startup catch-up: overdue schedule slots, persisted state, disabled no-op, 0-token gate, and /api/health', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-desktop-catchup-'));
  const dbPath = join(dir, 'idid.db');
  const statePath = join(dir, 'scheduler-state.json');
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  mkdirSync(join(skillsDir, 'topic-consolidate'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nclassify\n');
  writeFileSync(join(skillsDir, 'topic-consolidate', 'SKILL.md'), '---\nname: topic-consolidate\n---\nconsolidate\n');

  const db = openDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Pure timezone-aware overdue slot math (Asia/Shanghai = UTC+8)
  // Mon 2026-06-15 09:30 Asia/Shanghai = 2026-06-15T01:30:00Z
  const monMorning = Date.UTC(2026, 5, 15, 1, 30, 0);
  // Previous daily_22 slot = Sun 2026-06-14 22:00 Asia/Shanghai = 2026-06-14T14:00:00Z
  const sun22 = Date.UTC(2026, 5, 14, 14, 0, 0);
  // Previous weekly_fri_18 slot = Fri 2026-06-12 18:00 Asia/Shanghai = 2026-06-12T10:00:00Z
  const fri18 = Date.UTC(2026, 5, 12, 10, 0, 0);
  // Previous Sunday 20:00 consolidate slot = Sun 2026-06-14 20:00 Asia/Shanghai = 2026-06-14T12:00:00Z
  const sun20 = Date.UTC(2026, 5, 14, 12, 0, 0);

  assert.equal(lastAutoScheduleSlot('off', monMorning, 'Asia/Shanghai'), null);
  assert.equal(lastAutoScheduleSlot('daily_22', monMorning, 'Asia/Shanghai'), sun22);
  assert.equal(lastAutoScheduleSlot('weekly_fri_18', monMorning, 'Asia/Shanghai'), fri18);
  assert.equal(lastWeeklyConsolidateSlot(monMorning, 'Asia/Shanghai'), sun20);

  assert.equal(isAutoScheduleOverdue('off', monMorning, null, 'Asia/Shanghai'), false);
  assert.equal(isAutoScheduleOverdue('daily_22', monMorning, sun22 - 60_000, 'Asia/Shanghai'), true);
  assert.equal(isAutoScheduleOverdue('daily_22', monMorning, sun22 + 60_000, 'Asia/Shanghai'), false);
  assert.equal(isAutoScheduleOverdue('weekly_fri_18', monMorning, fri18 - 60_000, 'Asia/Shanghai'), true);
  assert.equal(isAutoScheduleOverdue('weekly_fri_18', monMorning, fri18 + 60_000, 'Asia/Shanghai'), false);
  assert.equal(isWeeklyConsolidateOverdue(false, monMorning, null, 'Asia/Shanghai'), false);
  assert.equal(isWeeklyConsolidateOverdue(true, monMorning, sun20 - 60_000, 'Asia/Shanghai'), true);
  assert.equal(isWeeklyConsolidateOverdue(true, monMorning, sun20 + 60_000, 'Asia/Shanghai'), false);

  // 2. Startup catch-up behavior with disabled schedule vs overdue enabled schedule + persisted state
  seedSession(db, 'desktop-s1', monMorning - 3600_000, 'https://github.com/demo/app');

  let syncCalls = 0;
  const startedPlugins: string[] = [];
  const fakeJobs = {
    hasConflict: () => false,
    runningJob: () => undefined,
    start(opts: { pluginId: string }) {
      startedPlugins.push(opts.pluginId);
      return { id: `job-${startedPlugins.length}` };
    },
  };

  let cfg = parseConfig({
    privacy: [],
    schedule: { syncEnabled: true, localSyncMinutes: 5, remoteSyncMinutes: 20, autoClassify: 'off', weeklyConsolidate: false },
  });

  const makeScheduler = () =>
    new ServerScheduler({
      db,
      timezone: 'Asia/Shanghai',
      getConfig: () => cfg,
      listPlugins: () => listPlugins({ skillsDir, userPluginsDir: join(dir, 'none') }),
      runSync: async () => {
        syncCalls += 1;
      },
      isSyncing: () => false,
      jobs: fakeJobs as unknown as import('../src/core/runner.ts').JobManager,
      statePath,
    });

  // Case A: schedules OFF -> only syncs, starts ZERO AI jobs
  const sOff = makeScheduler();
  const resOff = await sOff.runStartupCatchUp({ nowMs: monMorning });
  assert.deepEqual(resOff, {
    synced: true,
    triggeredAutoClassify: false,
    triggeredWeeklyConsolidate: false,
    triggeredDailyReport: false,
    triggeredWeeklyReport: false,
    triggeredDailyPlan: false,
  });
  assert.equal(syncCalls, 1);
  assert.deepEqual(startedPlugins, []);

  // Case B: daily_22 enabled & overdue + dirty session -> catches up ONCE and persists state
  cfg = parseConfig({
    privacy: [],
    schedule: { syncEnabled: true, localSyncMinutes: 5, remoteSyncMinutes: 20, autoClassify: 'daily_22', weeklyConsolidate: false },
  });
  const sDue = makeScheduler();
  const resDue = await sDue.runStartupCatchUp({ nowMs: monMorning });
  assert.equal(resDue.synced, true);
  assert.equal(resDue.triggeredAutoClassify, true);
  assert.equal(resDue.triggeredWeeklyConsolidate, false);
  assert.deepEqual(startedPlugins, ['auto-classify']);
  assert.equal(existsSync(statePath), true);

  // Case C: Restarting app 30 minutes later reloads persisted state -> does NOT re-trigger
  const sReloaded = makeScheduler();
  const resReloaded = await sReloaded.runStartupCatchUp({ nowMs: monMorning + 30 * 60_000 });
  assert.equal(resReloaded.triggeredAutoClassify, false);
  assert.deepEqual(startedPlugins, ['auto-classify']);

  // Case D: weeklyConsolidate enabled & overdue + new topic activity -> triggers once
  const topic = upsertTopic(db, { name: 'Desktop App', source: 'user' });
  setTopicLinks(db, {
    sessions: [{ sessionId: 'claude-code:desktop-s1', links: [{ topicId: topic.id }] }],
    source: 'user',
    engine: 'test',
  });
  cfg = parseConfig({
    privacy: [],
    schedule: { syncEnabled: true, localSyncMinutes: 5, remoteSyncMinutes: 20, autoClassify: 'off', weeklyConsolidate: true },
  });
  const sWeekly = makeScheduler();
  const resWeekly = await sWeekly.runStartupCatchUp({ nowMs: monMorning + 60 * 60_000 });
  assert.equal(resWeekly.triggeredWeeklyConsolidate, true);
  assert.deepEqual(startedPlugins, ['auto-classify', 'topic-consolidate']);

  // 3. GET /api/health returns { ok: true }
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
  });
  const port = await listenOnSafePort(server);
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.ok, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('topicsReviewed splits unlinked sessions into 待归类 (null) and 临时对话 (__adhoc__) across calendarView, dashboardOverview, and GET /api/sessions/:id', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-adhoc-split-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const dayStart = Date.UTC(2026, 5, 15, 0, 0, 0);
  const sTopic = seed(db, 'topic-sess', [
    turn('ts-1', 0, 120, { startedAt: dayStart + 1 * 3600_000, endedAt: dayStart + 1 * 3600_000 + 180_000 }),
  ]);
  const sAdhoc = seed(db, 'adhoc-sess', [
    turn('as-1', 0, 120, { startedAt: dayStart + 2 * 3600_000, endedAt: dayStart + 2 * 3600_000 + 180_000 }),
  ]);
  const sPending = seed(db, 'pending-sess', [
    turn('ps-1', 0, 120, { startedAt: dayStart + 3 * 3600_000, endedAt: dayStart + 3 * 3600_000 + 180_000 }),
  ]);

  const t1 = upsertTopic(db, { name: '核心研发', source: 'user' });
  setTopicLinks(db, {
    sessions: [
      { sessionId: sTopic, links: [{ topicId: t1.id, reason: 'main work' }] },
      { sessionId: sAdhoc, links: [] },
    ],
    source: 'model',
    engine: 'cli:test',
  });

  // 1. calendarView exposes accurate topicsReviewed flag
  const cal = calendarView(db, {
    view: 'day',
    from: dayStart,
    to: dayStart + 86_400_000,
    timezone: 'UTC',
    groupBy: 'topic',
  });
  const byId = new Map(cal.sessions.map((s) => [s.id, s]));
  assert.equal(byId.get(sTopic)?.topicsReviewed, true);
  assert.equal(byId.get(sAdhoc)?.topicsReviewed, true);
  assert.equal(byId.get(sAdhoc)?.topicLinks.length, 0);
  assert.equal(byId.get(sPending)?.topicsReviewed, false);
  assert.equal(byId.get(sPending)?.topicLinks.length, 0);

  // 2. dashboardOverview splits unlinked into 待归类 (id: null) + 临时对话 (id: __adhoc__)
  const ovBoth = dashboardOverview(db, {
    from: dayStart,
    to: dayStart + 86_400_000,
    timezone: 'UTC',
    groupBy: 'topic',
    now: dayStart + 5 * 3600_000,
  });
  const gTopic = ovBoth.groups.find((g) => g.id === t1.id);
  const gPending = ovBoth.groups.find((g) => g.id === null);
  const gAdhoc = ovBoth.groups.find((g) => g.id === ADHOC_GROUP_ID);
  assert.ok(gTopic && gTopic.sessions === 1);
  assert.ok(gPending && gPending.name === '待归类' && gPending.sessions === 1);
  assert.ok(gAdhoc && gAdhoc.name === '临时对话' && gAdhoc.sessions === 1);

  // 3. GET /api/sessions/:id reports topicsReviewed accurately
  const { server } = createHttpServer({ db, dbPath, configPath: join(dir, 'config.json') });
  const port = await listenOnSafePort(server);
  try {
    const adhocDetail = await (await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sAdhoc)}`)).json();
    const pendingDetail = await (
      await fetch(`http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sPending)}`)
    ).json();
    assert.equal(adhocDetail.session.topicsReviewed, true);
    assert.equal(pendingDetail.session.topicsReviewed, false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // 4. Once all unlinked sessions are reviewed as ad-hoc, no empty 待归类 bucket is emitted
  setTopicLinks(db, {
    sessions: [{ sessionId: sPending, links: [] }],
    source: 'model',
    engine: 'cli:test',
  });
  const ovAdhocOnly = dashboardOverview(db, {
    from: dayStart,
    to: dayStart + 86_400_000,
    timezone: 'UTC',
    groupBy: 'topic',
    now: dayStart + 5 * 3600_000,
  });
  assert.equal(ovAdhocOnly.groups.find((g) => g.id === null), undefined);
  const gAdhocAll = ovAdhocOnly.groups.find((g) => g.id === ADHOC_GROUP_ID);
  assert.ok(gAdhocAll && gAdhocAll.name === '临时对话' && gAdhocAll.sessions === 2);
});

test('codex runner reads user config.toml, omits --ignore-user-config, sets approval_policy=never, and disables only safe non-idid MCPs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-codex-cfg-'));
  const fakeHome = join(dir, 'home');
  const emptyHome = join(dir, 'empty-home');
  const fakeBin = join(dir, 'bin');
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'auto-classify', 'SKILL.md'),
    '---\nname: auto-classify\ndescription: classify\n---\nClassify.',
  );

  const codexBinName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const codexBin = join(fakeBin, codexBinName);
  writeFileSync(codexBin, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const configTomlPath = join(fakeHome, '.codex', 'config.toml');
  writeFileSync(
    configTomlPath,
    [
      'model_provider = "relay"',
      'model = "gpt-5.4-relay"',
      'model_reasoning_effort = "high"',
      'approval_policy = "on-request"',
      '',
      '[model_providers.relay]',
      'name = "relay"',
      'base_url = "https://relay.example.com/v1"',
      'env_key = "RELAY_API_KEY"',
      '',
      '# [mcp_servers.commented-out]',
      '# command = "noop"',
      '',
      '[mcp_servers.github]',
      'command = "npx"',
      '',
      '[mcp_servers.my-mcp]',
      'command = "node"',
      '',
      '[mcp_servers.my-mcp.env]',
      'FOO = "bar"',
      '',
      '[mcp_servers."a.b"]',
      'command = "node"',
      '',
      '[mcp_servers.idid]',
      'command = "idid"',
    ].join('\n'),
  );

  // 1. listOtherCodexMcpServers parses safe names, deduplicates subtables, skips comments, idid, and dotted keys
  assert.deepEqual(listOtherCodexMcpServers(configTomlPath), ['github', 'my-mcp']);

  // 2. inspectDefaults reads model & reasoning effort from config.toml, and falls back cleanly when absent
  const detected = detectCliRunners({ envPath: fakeBin, home: fakeHome });
  const codexDef = detected.find((r) => r.id === 'codex')!;
  assert.equal(codexDef.defaultModel, 'gpt-5.4-relay');
  assert.equal(codexDef.defaultModelLabel, 'gpt-5.4-relay');
  assert.equal(codexDef.defaultEffort, 'high');

  const detectedEmpty = detectCliRunners({ envPath: fakeBin, home: emptyHome });
  const codexEmpty = detectedEmpty.find((r) => r.id === 'codex')!;
  assert.equal(codexEmpty.defaultModel, null);
  assert.equal(codexEmpty.defaultModelLabel, 'Codex 默认模型');
  assert.equal(codexEmpty.defaultEffort, null);

  // 3. buildSpawn omits --ignore-user-config, sets approval_policy="never", disables github & my-mcp once, preserves idid MCP
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const dayStart = Date.UTC(2026, 5, 15, 0, 0, 0);
  seed(db, 'codex-relay-s1', [
    turn('cr-1', 0, 120, { startedAt: dayStart + 3600_000, endedAt: dayStart + 3720_000 }),
  ]);

  const spawnArgsList: string[][] = [];
  const mockSpawn = ((_cmd: string, args: string[]) => {
    spawnArgsList.push(args);
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
    setTimeout(() => {
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 10);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: {
      home: fakeHome,
      spawnFn: mockSpawn,
      detectFn: () => detected,
    },
  });
  const port = await listenOnSafePort(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex' }),
    });
    assert.equal(res.status, 202);
    const { job } = (await res.json()) as { job: { id: string } };
    await (await fetch(`http://127.0.0.1:${port}/api/jobs/${job.id}/events`)).text();
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  assert.equal(spawnArgsList.length, 1);
  const args = spawnArgsList[0]!;
  assert.equal(args.includes('--ignore-user-config'), false);
  assert.ok(args.includes('approval_policy="never"'));
  assert.equal(args.filter((a) => a === 'mcp_servers.github.enabled=false').length, 1);
  assert.equal(args.filter((a) => a === 'mcp_servers.my-mcp.enabled=false').length, 1);
  assert.equal(args.some((a) => a.includes('a.b')), false);
  assert.equal(args.some((a) => a.includes('commented-out')), false);
  assert.equal(args.includes('mcp_servers.idid.enabled=false'), false);
  assert.ok(args.includes('mcp_servers.idid.enabled=true'));
  assert.ok(args.some((a) => a.startsWith('mcp_servers.idid.command=')));
});

test('auto-classify deterministic batching: >10 batches without cap, strict slice ordering in continuous & single modes, concurrent sync isolation, partial-skip completion, and tiny-progress breaker', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-det-batch-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nClassify pending sessions.\n');

  const detectedStub = [
    {
      id: 'codex' as const,
      name: 'Codex CLI',
      installed: true,
      path: '/usr/bin/codex',
      status: 'installed' as const,
      statusNote: '已安装',
      loginCommand: 'codex login',
      defaultModel: 'gpt-5.3-codex',
      defaultModelLabel: 'gpt-5.3-codex',
      defaultEffort: 'medium',
      effortSupported: true,
      allowCustomModel: true,
    },
  ];

  const topic = upsertTopic(db, { name: 'DeterministicBatchTopic', parentId: null, source: 'model' });
  const promptsByCall: string[] = [];
  let spawnCount = 0;
  let modeHandler: (promptText: string, callNum: number) => void = () => {};

  const extractPromptSessionIds = (promptText: string): string[] => {
    const out: string[] = [];
    for (const m of promptText.matchAll(/^\d+\.\s+`([^`]+)`/gm)) {
      if (m[1]) out.push(m[1]);
    }
    return out;
  };

  const mockSpawn = (() => {
    spawnCount += 1;
    const callNum = spawnCount;
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    let stdinBuf = '';
    stdin.on('data', (chunk: Buffer | string) => {
      stdinBuf += String(chunk);
    });
    stdin.on('end', () => {
      promptsByCall.push(stdinBuf);
      setTimeout(() => {
        modeHandler(stdinBuf, callNum);
        stdout.end();
        stderr.end();
        proc.emit('close', 0);
      }, 5);
    });
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: { spawnFn: mockSpawn, detectFn: () => detectedStub },
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const baseMs = Date.UTC(2026, 6, 1, 12, 0, 0);

  // 1. >10 batches: 24 sessions with batchSize=2 -> runs all 12 batches (1/12..12/12), never capped at 10, estimatedBatches stays 12
  const ids24: string[] = [];
  for (let i = 1; i <= 24; i += 1) {
    // Newer sessions have larger i so descending lastActiveAt order is deterministic
    ids24.push(seedSession(db, `big-${String(i).padStart(2, '0')}`, baseMs + i * 60_000, 'https://github.com/demo/app'));
  }
  const expectedDesc24 = [...ids24].reverse();
  assert.deepEqual(pendingAutoClassifyIds(db), expectedDesc24, 'pendingAutoClassifyIds must be sorted by lastActiveAt DESC');

  spawnCount = 0;
  promptsByCall.length = 0;
  const observedEstimated12 = new Set<number>();
  modeHandler = (promptText) => {
    const sids = extractPromptSessionIds(promptText);
    assert.equal(sids.length, 2, 'Each batch prompt must embed exactly 2 sessions');
    setTopicLinks(db, {
      sessions: sids.map((sessionId) => ({ sessionId, links: [{ topicId: topic.id, reason: 'batch' }] })),
      source: 'model',
      engine: 'mcp:external',
    });
  };
  const res12 = await (
    await fetch(`${base}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
    })
  ).json();
  observedEstimated12.add(res12.job.estimatedBatches);
  const sse12 = await (await fetch(`${base}/api/jobs/${res12.job.id}/events`)).text();
  for (const line of sse12.split('\n')) {
    if (line.startsWith('data: ')) {
      const parsed = JSON.parse(line.slice(6)) as { estimatedBatches?: number };
      if (parsed.estimatedBatches !== undefined) observedEstimated12.add(parsed.estimatedBatches);
    }
  }
  const job12 = (await (await fetch(`${base}/api/jobs/${res12.job.id}`)).json()).job;
  assert.equal(spawnCount, 12, 'Must run all 12 batches without hardcoded 10-batch cap');
  assert.deepEqual([...observedEstimated12], [12], 'estimatedBatches must stay fixed at 12 throughout');
  assert.equal(job12.batchIndex, 12);
  assert.equal(job12.status, 'completed');
  assert.equal(job12.processedCount, 24);
  assert.equal(job12.remainingCount, 0);
  // Every batch prompt got its exact non-overlapping slice in descending order
  for (let b = 0; b < 12; b += 1) {
    assert.deepEqual(
      extractPromptSessionIds(promptsByCall[b]!),
      expectedDesc24.slice(b * 2, b * 2 + 2),
      `Batch ${b + 1} must receive only its exact deterministic slice`,
    );
    assert.ok(promptsByCall[b]!.includes('不要调用 overview'));
  }

  // 2. Single mode also pre-packs only slice 1 in lastActiveAt DESC order (and preserves updated_pool open sessions)
  const singleIds: string[] = [];
  for (let i = 1; i <= 5; i += 1) {
    singleIds.push(seedSession(db, `single-${i}`, baseMs + 10_000_000 + i * 60_000, 'https://github.com/demo/app'));
  }
  // Seed an open session that was previously classified and then updated (enters updated_pool, not stale_pool)
  const updatedOpenId = seed(db, 'single-updated-open', [
    turn('suo-t1', 0, 10, { startedAt: baseMs + 20_000_000, endedAt: baseMs + 20_010_000 }),
  ]);
  setTopicLinks(db, {
    sessions: [{ sessionId: updatedOpenId, links: [{ topicId: topic.id }] }],
    source: 'model',
    engine: 'mcp:external',
  });
  db.prepare(`UPDATE runs SET created_at = ? WHERE session_id = ?`).run(baseMs + 20_050_000, updatedOpenId);
  // Add a newer open turn after the review run so updated_pool catches it (while staying in the past vs Date.now())
  seed(
    db,
    'single-updated-open',
    [
      turn('suo-t1', 0, 10, { startedAt: baseMs + 20_000_000, endedAt: baseMs + 20_010_000 }),
      turn('suo-t2', 1, 20, {
        startedAt: baseMs + 25_000_000,
        endedAt: null,
        status: 'open',
        conclusionText: null,
        inputText: 'Continue investigating retry loop',
      }),
    ],
    {
      host: 'mac',
      repoUrl: 'https://github.com/demo/app',
      title: 'Updated open session',
    },
  );
  spawnCount = 0;
  promptsByCall.length = 0;
  modeHandler = (promptText) => {
    const sids = extractPromptSessionIds(promptText);
    setTopicLinks(db, {
      sessions: sids.map((sessionId) => ({ sessionId, links: [{ topicId: topic.id }] })),
      source: 'model',
      engine: 'mcp:external',
    });
  };
  const resSingle = await (
    await fetch(`${base}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex', mode: 'single', batchSize: 2 }),
    })
  ).json();
  await (await fetch(`${base}/api/jobs/${resSingle.job.id}/events`)).text();
  const jobSingle = (await (await fetch(`${base}/api/jobs/${resSingle.job.id}`)).json()).job;
  assert.equal(spawnCount, 1);
  assert.equal(jobSingle.status, 'completed');
  assert.deepEqual(
    extractPromptSessionIds(promptsByCall[0]!),
    [updatedOpenId, singleIds[4]!],
    'Single mode must pre-pack the 2 newest pending sessions including updated_pool open sessions',
  );
  // Clean up remaining 4 single-* sessions before next case
  setTopicLinks(db, {
    sessions: singleIds.slice(0, 4).map((sessionId) => ({ sessionId, links: [] })),
    source: 'model',
    engine: 'mcp:external',
  });

  // 3. Concurrent sync inserting new sessions mid-run does not change fixed batch count or slice 2 contents
  const syncOrig: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    syncOrig.push(seedSession(db, `sync-orig-${i}`, baseMs + 30_000_000 + i * 60_000, 'https://github.com/demo/app'));
  }
  const syncDesc = [...syncOrig].reverse();
  const newlySyncedIds: string[] = [];
  spawnCount = 0;
  promptsByCall.length = 0;
  modeHandler = (promptText, callNum) => {
    if (callNum === 1) {
      for (let k = 1; k <= 6; k += 1) {
        newlySyncedIds.push(
          seedSession(db, `sync-mid-${k}`, baseMs + 40_000_000 + k * 60_000, 'https://github.com/demo/app'),
        );
      }
    }
    const sids = extractPromptSessionIds(promptText);
    setTopicLinks(db, {
      sessions: sids.map((sessionId) => ({ sessionId, links: [{ topicId: topic.id }] })),
      source: 'model',
      engine: 'mcp:external',
    });
  };
  const resSync = await (
    await fetch(`${base}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 2 }),
    })
  ).json();
  await (await fetch(`${base}/api/jobs/${resSync.job.id}/events`)).text();
  const jobSync = (await (await fetch(`${base}/api/jobs/${resSync.job.id}`)).json()).job;
  assert.equal(spawnCount, 2);
  assert.equal(jobSync.estimatedBatches, 2);
  assert.equal(jobSync.status, 'completed');
  assert.equal(jobSync.processedCount, 4);
  assert.equal(jobSync.remainingCount, 0);
  assert.deepEqual(extractPromptSessionIds(promptsByCall[1]!), syncDesc.slice(2, 4));
  // Mark newly synced sessions reviewed before next case
  setTopicLinks(db, {
    sessions: newlySyncedIds.map((sessionId) => ({ sessionId, links: [] })),
    source: 'model',
    engine: 'mcp:external',
  });

  // 4. Partial skip above threshold: 8 sessions in 2 batches of 4; batch 1 skips 1, batch 2 finishes all 4 -> completes cleanly without inflating estimatedBatches
  for (let i = 1; i <= 8; i += 1) {
    seedSession(db, `partial-${i}`, baseMs + 50_000_000 + i * 60_000, 'https://github.com/demo/app');
  }
  spawnCount = 0;
  promptsByCall.length = 0;
  const observedPartialEstimated = new Set<number>();
  modeHandler = (promptText, callNum) => {
    const sids = extractPromptSessionIds(promptText);
    const toProcess = callNum === 1 ? sids.slice(0, 3) : sids;
    setTopicLinks(db, {
      sessions: toProcess.map((sessionId) => ({ sessionId, links: [{ topicId: topic.id }] })),
      source: 'model',
      engine: 'mcp:external',
    });
  };
  const resPartial = await (
    await fetch(`${base}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 4 }),
    })
  ).json();
  observedPartialEstimated.add(resPartial.job.estimatedBatches);
  const ssePartial = await (await fetch(`${base}/api/jobs/${resPartial.job.id}/events`)).text();
  for (const line of ssePartial.split('\n')) {
    if (line.startsWith('data: ')) {
      const parsed = JSON.parse(line.slice(6)) as { estimatedBatches?: number };
      if (parsed.estimatedBatches !== undefined) observedPartialEstimated.add(parsed.estimatedBatches);
    }
  }
  const jobPartial = (await (await fetch(`${base}/api/jobs/${resPartial.job.id}`)).json()).job;
  assert.equal(spawnCount, 2, 'Must finish after the 2 fixed batches even when batch 1 skipped 1 item');
  assert.deepEqual([...observedPartialEstimated], [2], 'estimatedBatches must never inflate from 2 to 3');
  assert.equal(jobPartial.status, 'completed');
  assert.equal(jobPartial.processedCount, 7);
  assert.equal(jobPartial.remainingCount, 1);
  assert.ok(jobPartial.phase.includes('另有 1 条留待下次整理'));
  // Clean up the 1 skipped session
  for (const leftover of pendingAutoClassifyIds(db)) {
    setTopicLinks(db, { sessions: [{ sessionId: leftover, links: [] }], source: 'model', engine: 'mcp:external' });
  }

  // 5. Tiny progress circuit breaker on multi-batch (>=10 per batch, <3 processed) stops immediately
  for (let i = 1; i <= 24; i += 1) {
    seedSession(db, `breaker-${String(i).padStart(2, '0')}`, baseMs + 60_000_000 + i * 60_000, 'https://github.com/demo/app');
  }
  spawnCount = 0;
  promptsByCall.length = 0;
  modeHandler = (promptText) => {
    const sids = extractPromptSessionIds(promptText);
    assert.equal(sids.length, 12);
    // Process only 2 out of 12 (< minMeaningfulProgress of 3)
    setTopicLinks(db, {
      sessions: sids.slice(0, 2).map((sessionId) => ({ sessionId, links: [{ topicId: topic.id }] })),
      source: 'model',
      engine: 'mcp:external',
    });
  };
  const resTiny = await (
    await fetch(`${base}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'codex', mode: 'continuous', batchSize: 12 }),
    })
  ).json();
  await (await fetch(`${base}/api/jobs/${resTiny.job.id}/events`)).text();
  const jobTiny = (await (await fetch(`${base}/api/jobs/${resTiny.job.id}`)).json()).job;
  assert.equal(spawnCount, 1, 'Tiny progress (<3 on batchSize=12) must trip circuit breaker after batch 1');
  assert.equal(jobTiny.status, 'stopped');
  assert.ok(jobTiny.phase.includes('推进过慢'));
  assert.equal(jobTiny.remainingCount, 22);
});

test('buildAutoClassifyBatchBriefing strips wrapper metadata, preserves all 45 sessionIds, attaches workScope, and stays safely under Windows 32KB argv limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-briefing-cap-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: auto-classify\n---\nClassify these sessions.\n');

  const metaNoise = `<ADDITIONAL_METADATA>\n${'workspace-context=demo-project-long-metadata-payload '.repeat(35)}\n</ADDITIONAL_METADATA>\n`;
  const baseMs = Date.UTC(2026, 7, 1, 8, 0, 0);
  const ids45: string[] = [];
  for (let i = 1; i <= 45; i += 1) {
    const slug = `verbose-${String(i).padStart(2, '0')}`;
    const id = seed(
      db,
      slug,
      [
        turn(`${slug}-t1`, 0, 60, {
          startedAt: baseMs + i * 60_000,
          endedAt: baseMs + i * 60_000 + 30_000,
          inputText: `${metaNoise}<USER_REQUEST>Fix latency spike #${i} when processing concurrent batch workers ${'detail '.repeat(60)}</USER_REQUEST>`,
          conclusionText: `Resolved worker queue contention #${i} and added regression coverage ${'summary '.repeat(60)}`,
        }),
        turn(`${slug}-t2`, 1, 60, {
          startedAt: baseMs + i * 60_000 + 40_000,
          endedAt: baseMs + i * 60_000 + 55_000,
          inputText: `${metaNoise}<USER_REQUEST>Also check timeout threshold #${i} across retries ${'extra '.repeat(50)}</USER_REQUEST>`,
          conclusionText: `Verified timeout guard #${i} across all retry paths ${'verified '.repeat(50)}`,
        }),
      ],
      {
        host: 'macbook-pro',
        cwd: `/work/demo/service-module-${i}/packages/core-engine`,
        repoUrl: `https://github.com/demo/very-long-repository-name-for-batch-budget-${i}`,
        title: `Investigate distributed retry pipeline and batch telemetry regression case #${i} in production`,
      },
    );
    ids45.push(id);
  }

  const briefing = buildAutoClassifyBatchBriefing(db, {
    sessionIds: ids45,
    timezone: 'UTC',
    scopeConfig: { enabled: true, defaultScope: 'work', rules: [] },
    lang: 'en',
  });
  assert.equal(briefing.count, 45);
  assert.ok(
    briefing.markdown.length <= MAX_AUTO_CLASSIFY_BATCH_BRIEFING_CHARS,
    `Briefing length ${briefing.markdown.length} exceeded ceiling ${MAX_AUTO_CLASSIFY_BATCH_BRIEFING_CHARS}`,
  );
  assert.equal(briefing.markdown.includes('<ADDITIONAL_METADATA>'), false, 'Must strip <ADDITIONAL_METADATA> blocks');
  assert.equal(briefing.markdown.includes('<USER_REQUEST>'), false, 'Must strip <USER_REQUEST> wrapper tags');
  assert.ok(briefing.markdown.includes('scope=work'), 'Must include resolved workScope when enabled');
  for (const sid of ids45) {
    assert.ok(briefing.markdown.includes(`\`${sid}\``), `Missing sessionId ${sid} in compacted briefing`);
  }

  // Also verify actual `agy -p <prompt>` argv length stays well below Windows CreateProcess 32KB ceiling
  let capturedPromptArg = '';
  const agyDetected = [
    {
      id: 'agy' as const,
      name: 'Antigravity CLI',
      installed: true,
      path: '/usr/bin/agy',
      status: 'installed' as const,
      statusNote: '已安装',
      loginCommand: 'agy login',
      defaultModel: 'gemini-4-neon-medium',
      defaultModelLabel: 'Gemini 4 Neon (Medium)',
      defaultEffort: 'medium',
      effortSupported: true,
      allowCustomModel: true,
    },
  ];
  const mockSpawn = ((_cmd: string, args: string[]) => {
    const pIdx = args.indexOf('-p');
    capturedPromptArg = pIdx >= 0 ? (args[pIdx + 1] ?? '') : '';
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
    setTimeout(() => {
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 5);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: { spawnFn: mockSpawn, detectFn: () => agyDetected },
  });
  const port = await listenOnSafePort(server);
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const res = await (
    await fetch(`http://127.0.0.1:${port}/api/plugins/auto-classify/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cli: 'agy', mode: 'single', batchSize: 45 }),
    })
  ).json();
  await (await fetch(`http://127.0.0.1:${port}/api/jobs/${res.job.id}/events`)).text();

  assert.ok(capturedPromptArg.length > 0, 'Expected agy -p prompt arg to be populated');
  assert.ok(
    capturedPromptArg.length < 24_000,
    `Full agy -p prompt length ${capturedPromptArg.length} must stay safely below Windows 32KB argv limit`,
  );
  for (const sid of ids45) {
    assert.ok(capturedPromptArg.includes(`\`${sid}\``), `Missing sessionId ${sid} in agy -p prompt`);
  }
});

test('resolveJobDisplayName and JobManager.start expose friendly localized pluginName while keeping pluginId slug', async (t) => {
  assert.equal(resolveJobDisplayName('weekly-report', 'weekly-report', { from: '2026-01-01', to: '2026-12-31' }), '生成年报');
  assert.equal(
    resolveJobDisplayName('weekly-report', 'weekly-report', { from: '2026-01-01', to: '2026-12-31', lang: 'en' }),
    'Annual Report',
  );
  assert.equal(resolveJobDisplayName('weekly-report', 'weekly-report', { from: '2026-05-04', to: '2026-05-11' }), '生成周报');
  assert.equal(resolveJobDisplayName('weekly-report', 'weekly-report', { from: '2026-05-01', to: '2026-06-01' }), '生成月报');
  assert.equal(resolveJobDisplayName('weekly-report', 'weekly-report', { from: '2026-05-04', to: '2026-05-05' }), '生成日报');
  assert.equal(resolveJobDisplayName('auto-classify', 'auto-classify'), '归类新对话');
  assert.equal(resolveJobDisplayName('auto-classify', 'auto-classify', { lang: 'en' }), 'Classify New');
  assert.equal(resolveJobDisplayName('topic-consolidate', 'topic-consolidate'), '整理全部事情');
  assert.equal(resolveJobDisplayName('topic-progress', 'topic-progress', { topicName: 'API 改造' }), '更新「API 改造」进展');
  assert.equal(
    resolveJobDisplayName('topic-progress', 'topic-progress', { topicName: 'API', lang: 'en' }),
    'Refresh "API"',
  );
  assert.equal(resolveJobDisplayName('topic-progress', 'topic-progress'), '更新事情进展');
  assert.equal(resolveJobDisplayName('self-mirror', 'self-mirror'), '协作习惯复盘');
  assert.equal(resolveJobDisplayName('insight-double-loop', 'insight-double-loop'), '复盘习惯与规则');
  assert.equal(resolveJobDisplayName('insight-drucker', 'insight-drucker'), '复盘时间与投入');
  assert.equal(resolveJobDisplayName('insight-munger', 'insight-munger'), '复盘决策与取舍');
  assert.equal(resolveJobDisplayName('insight-aar', 'insight-aar'), '复盘卡点与作息');
  assert.equal(resolveJobDisplayName('idid', 'idid'), '通用回顾助手');
  assert.equal(resolveJobDisplayName('custom-plugin', 'My Custom Skill'), 'My Custom Skill');

  const dir = mkdtempSync(join(tmpdir(), 'idid-job-display-name-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  const skillsDir = join(dir, 'skills');
  for (const slug of ['weekly-report', 'auto-classify']) {
    mkdirSync(join(skillsDir, slug), { recursive: true });
    writeFileSync(join(skillsDir, slug, 'SKILL.md'), `---\nname: ${slug}\n---\nRun ${slug}.\n`);
  }

  const detectedStub = [
    {
      id: 'codex' as const,
      name: 'Codex CLI',
      installed: true,
      path: '/usr/bin/codex',
      status: 'installed' as const,
      statusNote: '已安装',
      loginCommand: 'codex login',
      defaultModel: 'gpt-5.3-codex',
      defaultModelLabel: 'gpt-5.3-codex',
      defaultEffort: 'medium',
      effortSupported: true,
      allowCustomModel: true,
    },
  ];
  const mockSpawn = (() => {
    const proc = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true });
    setTimeout(() => {
      stdout.end();
      stderr.end();
      proc.emit('close', 0);
    }, 5);
    return proc;
  }) as unknown as typeof import('node:child_process').spawn;

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(dir, 'config.json'),
    skillsDir,
    runnerOptions: { spawnFn: mockSpawn, detectFn: () => detectedStub },
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const runJob = async (pluginId: string, body: Record<string, unknown>) => {
    const res = await (
      await fetch(`${base}/api/plugins/${pluginId}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cli: 'codex', ...body }),
      })
    ).json();
    await (await fetch(`${base}/api/jobs/${res.job.id}/events`)).text();
    return (await (await fetch(`${base}/api/jobs/${res.job.id}`)).json()).job as {
      pluginId: string;
      pluginName: string;
      phase: string;
      summary: { message: string } | null;
    };
  };

  const annualZh = await runJob('weekly-report', { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(annualZh.pluginId, 'weekly-report');
  assert.equal(annualZh.pluginName, '生成年报');
  assert.ok(annualZh.phase.includes('生成年报'));
  assert.ok(annualZh.summary?.message.includes('生成年报'));

  const annualEn = await runJob('weekly-report', { from: '2026-01-01', to: '2026-12-31', lang: 'en' });
  assert.equal(annualEn.pluginId, 'weekly-report');
  assert.equal(annualEn.pluginName, 'Annual Report');

  const weeklyZh = await runJob('weekly-report', { from: '2026-05-04', to: '2026-05-10' });
  assert.equal(weeklyZh.pluginId, 'weekly-report');
  assert.equal(weeklyZh.pluginName, '生成周报');

  const classifyZh = await runJob('auto-classify', {});
  assert.equal(classifyZh.pluginId, 'auto-classify');
  assert.equal(classifyZh.pluginName, '归类新对话');
});
