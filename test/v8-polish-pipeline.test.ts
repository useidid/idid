import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { shouldAutoOpenBrowser } from '../src/browser.ts';
import {
  CLI_RUNNERS,
  defaultConfigPath,
  hostsToSync,
  ididHome,
  isEphemeralNpxPath,
  isNodeModulesPath,
  loadConfig,
} from '../src/config.ts';
import { installSkills, listPlugins, preparePluginRun, resolveReportKind } from '../src/core/plugins.ts';
import { buildInsightBriefing } from '../src/core/insight-briefing.ts';
import { seedDemoDatabase } from '../src/demo.ts';
import { formatMcpToolPhase, JobManager, MAX_CONCURRENT_JOBS, parseCliStreamEvent, resolveRunner } from '../src/core/runner.ts';
import type { DetectedRunner } from '../src/core/runner.ts';
import { countDirtySessions } from '../src/core/scheduler.ts';
import { stats } from '../src/core/stats.ts';
import { calendarView, dashboardOverview, sourcesStatus, unclassifiedSessions } from '../src/core/web.ts';
import { deleteTopic, listTopics, mergeTopics, setTopicLinks, undoRun, upsertTopic, writeInsight } from '../src/core/write.ts';
import { createMcpServer } from '../src/mcp.ts';
import { canonicalRepo, extractRepoName, stripWorktreePath } from '../src/repo.ts';
import { get, openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import { repoUrlOf } from '../src/sync/files.ts';
import { seed, turn } from './helpers.ts';

function makeMockChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: () => boolean;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {
    child.emit('close', 143);
    return true;
  };
  return child;
}

const READY_RUNNERS: DetectedRunner[] = [
  {
    id: 'codex',
    name: 'Codex CLI',
    installed: true,
    path: '/usr/bin/codex',
    status: 'installed',
    statusNote: '已安装',
    loginCommand: 'codex login',
    defaultModel: 'gpt-5',
    defaultModelLabel: 'gpt-5',
    defaultEffort: 'medium',
    effortSupported: true,
    allowCustomModel: true,
  },
  {
    id: 'claude',
    name: 'Claude Code CLI',
    installed: true,
    path: '/usr/bin/claude',
    status: 'installed',
    statusNote: '已安装',
    loginCommand: 'claude login',
    defaultModel: 'sonnet',
    defaultModelLabel: 'sonnet',
    defaultEffort: 'medium',
    effortSupported: true,
    allowCustomModel: true,
  },
  {
    id: 'agy',
    name: 'Antigravity CLI',
    installed: true,
    path: '/usr/bin/agy',
    status: 'installed',
    statusNote: '已安装',
    loginCommand: 'agy login',
    defaultModel: 'gemini-4-neon-medium',
    defaultModelLabel: 'gemini-4-neon-medium',
    defaultEffort: 'medium',
    effortSupported: true,
    allowCustomModel: true,
  },
];

// ---------------------------------------------------------------------------
// 1. Git Worktree & Cross-Machine Canonical Repo Normalization
// ---------------------------------------------------------------------------

test('canonicalRepo normalizes all worktree layouts and merges cross-machine repos without re-sync', (t) => {
  assert.deepEqual(stripWorktreePath('/Users/alice/.codex/worktrees/8a3f/idid'), { path: 'idid', stripped: true });
  assert.deepEqual(stripWorktreePath('/home/user/demos/app/.claude/worktrees/fix-1'), {
    path: '/home/user/demos/app',
    stripped: true,
  });
  assert.deepEqual(stripWorktreePath('/home/user/demos/app/.worktrees/wt-a'), {
    path: '/home/user/demos/app',
    stripped: true,
  });
  assert.deepEqual(stripWorktreePath('/home/user/demos/app/worktrees/wt-b'), {
    path: '/home/user/demos/app',
    stripped: true,
  });
  assert.deepEqual(stripWorktreePath('/home/user/projects/teamagent-wt/t32'), {
    path: '/home/user/projects/teamagent',
    stripped: true,
  });
  assert.deepEqual(stripWorktreePath('/home/user/projects/teamagent-worktrees/t99'), {
    path: '/home/user/projects/teamagent',
    stripped: true,
  });
  assert.equal(extractRepoName('git@example.org:org/customer-ticket-i18n.git'), 'customer-ticket-i18n');
  assert.equal(extractRepoName('/home/user/projects/customer-ticket-i18n'), 'customer-ticket-i18n');
  assert.equal(canonicalRepo(null, '/home/user/projects/teamagent-wt/t32')?.name, 'teamagent');

  // Verify real git worktree resolution via repoUrlOf when no origin remote exists
  const tmp = mkdtempSync(join(tmpdir(), 'idid-wt-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mainRepo = join(tmp, 'local-main-repo');
  const wtRepo = join(tmp, 'local-main-repo-wt', 'feat-1');
  mkdirSync(mainRepo, { recursive: true });
  execFileSync('git', ['-C', mainRepo, 'init', '-q']);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test User']);
  writeFileSync(join(mainRepo, 'README.md'), 'hi\n');
  execFileSync('git', ['-C', mainRepo, 'add', '.']);
  execFileSync('git', ['-C', mainRepo, 'commit', '-q', '-m', 'init']);
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-q', '-b', 'feat-1', wtRepo]);
  assert.equal(realpathSync.native(repoUrlOf(wtRepo)!), realpathSync.native(mainRepo));

  // Verify stats, dashboardOverview(groupBy='repo'), and calendarView merge existing DB rows immediately
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const baseMs = Date.parse('2026-04-10T02:00:00Z');
  const sec = (n: number) => Math.floor((baseMs + n * 1000) / 1000);
  const mkTurn = (id: string, offsetSec: number) => ({
    ...turn(id, 0, 60),
    startedAt: baseMs + offsetSec * 1000,
    endedAt: baseMs + (offsetSec + 60) * 1000,
  });
  void sec;

  seed(db, 'wt1', [mkTurn('wt1-t1', 0), mkTurn('wt1-t2', 180)], {
    cwd: '/home/user/projects/teamagent-wt/t32',
  });
  seed(db, 'main1', [mkTurn('main1-t1', 300)], {
    cwd: '/home/user/projects/teamagent',
  });
  seed(db, 'hostA', [mkTurn('hA-t1', 600)], {
    host: 'laptop',
    cwd: '/Users/alice/work/customer-ticket-i18n',
    repoUrl: 'git@example.org:org/customer-ticket-i18n.git',
  });
  seed(db, 'hostB', [mkTurn('hB-t1', 780)], {
    host: 'devbox',
    cwd: '/home/user/work/customer-ticket-i18n',
  });

  const from = Date.parse('2026-04-10T00:00:00Z');
  const to = Date.parse('2026-04-11T00:00:00Z');
  const st = stats(db, { from, to, timezone: 'UTC' });
  const projNames = st.byProject.map((p) => p.project).sort();
  assert.deepEqual(projNames, ['customer-ticket-i18n', 'teamagent']);
  assert.equal(st.byProject.find((p) => p.project === 'teamagent')?.sessions, 2);
  assert.equal(st.byProject.find((p) => p.project === 'customer-ticket-i18n')?.sessions, 2);

  const ov = dashboardOverview(db, { from, to, timezone: 'UTC', groupBy: 'repo' });
  assert.deepEqual(ov.groups.map((g) => g.name).sort(), ['customer-ticket-i18n', 'teamagent']);

  const cal = calendarView(db, { view: 'week', from, to, timezone: 'UTC', groupBy: 'repo' });
  assert.deepEqual(cal.repoSpans.map((r) => r.name).sort(), ['customer-ticket-i18n', 'teamagent']);
  assert.equal(cal.repoSpans.find((r) => r.name === 'teamagent')?.sessionCount, 2);
  assert.equal(cal.repoSpans.find((r) => r.name === 'customer-ticket-i18n')?.sessionCount, 2);
});

// ---------------------------------------------------------------------------
// 2. Unclassified + Updated (New Turns) Pending Counts & Scheduler Parity
// ---------------------------------------------------------------------------

test('unclassifiedSessions and countDirtySessions track both unclassified and classified-with-new-turns sessions', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const now = Date.now();
  const makeAt = (id: string, ts: number) =>
    seed(db, id, [
      {
        ...turn(`${id}-t1`, 0, 60),
        startedAt: ts - 60_000,
        endedAt: ts,
      },
    ]);

  const topic = upsertTopic(db, { name: 'Alpha Work', source: 'model' });
  const sUnclass = makeAt('s-unclass', now - 3600_000);
  const sSkipped = makeAt('s-skipped', now - 3500_000);
  const sCleanModel = makeAt('s-clean-model', now - 3400_000);
  const sUpdatedModel = makeAt('s-upd-model', now - 3300_000);
  const sCleanUser = makeAt('s-clean-user', now - 3200_000);
  const sUpdatedUser = makeAt('s-upd-user', now - 3100_000);

  // Reviewed skip (links: [])
  setTopicLinks(db, { sessions: [{ sessionId: sSkipped, links: [] }], source: 'model', engine: 'test' });
  // Clean model-classified & will-be-updated model-classified
  setTopicLinks(db, {
    sessions: [
      { sessionId: sCleanModel, links: [{ topicId: topic.id }] },
      { sessionId: sUpdatedModel, links: [{ topicId: topic.id }] },
    ],
    source: 'model',
    engine: 'test',
  });
  // User-linked sessions (no runs row)
  setTopicLinks(db, {
    sessions: [
      { sessionId: sCleanUser, links: [{ topicId: topic.id }] },
      { sessionId: sUpdatedUser, links: [{ topicId: topic.id }] },
    ],
    source: 'user',
    engine: 'web',
  });

  // Add a newer turn to sUpdatedModel and sUpdatedUser (strictly after link created_at)
  const newerTs = Date.now() + 5_000;
  db.prepare(
    `INSERT INTO turns (id, session_id, idx, started_at, ended_at, initiator, input_text, conclusion_text, status)
     VALUES (?, ?, 1, ?, ?, 'human', 'Follow-up', 'Done', 'completed')`,
  ).run('claude-code:s-upd-model-t2', sUpdatedModel, newerTs - 2000, newerTs);
  db.prepare(
    `INSERT INTO turns (id, session_id, idx, started_at, ended_at, initiator, input_text, conclusion_text, status)
     VALUES (?, ?, 1, ?, ?, 'human', 'User follow-up', 'Done', 'completed')`,
  ).run('claude-code:s-upd-user-t2', sUpdatedUser, newerTs - 2000, newerTs);

  const res = unclassifiedSessions(db, { from: now - 7 * 86_400_000, to: newerTs + 10_000, staleOnly: true });
  assert.equal(res.total, 1);
  assert.deepEqual(res.sessions.map((s) => s.id), [sUnclass]);
  assert.deepEqual(res.counts, { days7: 1, days30: 1, all: 1 });
  assert.deepEqual(res.updatedCounts, { days7: 2, days30: 2, all: 2 });
  assert.deepEqual(res.pendingCounts, { days7: 3, days30: 3, all: 3 });

  const dirty = countDirtySessions(db);
  assert.deepEqual(dirty, { unclassified: 1, stale: 3 });
});

// ---------------------------------------------------------------------------
// 3. Multi-Job Concurrency Locks, Max-4 Cap & Analyzer Run Isolation
// ---------------------------------------------------------------------------

test('JobManager allows up to 4 non-conflicting concurrent jobs, locks topic-tree, and isolates runs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-conc-test-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const skillsDir = join(dir, 'skills');
  for (const id of [
    'auto-classify',
    'topic-consolidate',
    'topic-progress',
    'insight-double-loop',
    'insight-drucker',
    'insight-munger',
    'insight-aar',
    'weekly-report',
  ]) {
    mkdirSync(join(skillsDir, id), { recursive: true });
    writeFileSync(join(skillsDir, id, 'SKILL.md'), `---\nname: ${id}\n---\nPrompt for ${id}\n`);
  }
  const plugins = listPlugins({ skillsDir });

  const spawned: ReturnType<typeof makeMockChild>[] = [];
  const jm = new JobManager({
    db,
    dbPath,
    repoDir: dir,
    detectFn: () => READY_RUNNERS,
    spawnFn: (() => {
      const ch = makeMockChild();
      spawned.push(ch);
      return ch;
    }) as unknown as typeof import('node:child_process').spawn,
  });

  const runnerConfig = { cli: 'codex' as const, model: null };

  // Start 4 distinct insight lenses concurrently
  const j1 = jm.start({ plugins, pluginId: 'insight-double-loop', runnerConfig });
  const j2 = jm.start({ plugins, pluginId: 'insight-drucker', runnerConfig });
  const j3 = jm.start({ plugins, pluginId: 'insight-munger', runnerConfig });
  const j4 = jm.start({ plugins, pluginId: 'insight-aar', runnerConfig });
  assert.equal(jm.runningJobs().length, MAX_CONCURRENT_JOBS);

  // 5th concurrent job rejected due to MAX_CONCURRENT_JOBS = 4
  assert.throws(() => jm.start({ plugins, pluginId: 'weekly-report', runnerConfig }), /上限 4/);

  // Write two distinct insights while both j2 & j3 are running; finish them and verify runIds are strictly isolated!
  const insDrucker = writeInsight(db, {
    kind: 'insight:drucker',
    periodStart: 1000,
    periodEnd: 2000,
    body: 'Drucker body',
    basis: { spans: [], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'mcp:codex',
  });
  const insMunger = writeInsight(db, {
    kind: 'insight:munger',
    periodStart: 1000,
    periodEnd: 2000,
    body: 'Munger body',
    basis: { spans: [], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'mcp:codex',
  });

  spawned[1]!.emit('close', 0); // j2 (drucker)
  spawned[2]!.emit('close', 0); // j3 (munger)
  assert.deepEqual(jm.get(j2.id)!.runIds, [insDrucker.runId!]);
  assert.deepEqual(jm.get(j3.id)!.runIds, [insMunger.runId!]);

  // Duplicate same lens blocked while j1 is still running
  assert.throws(() => jm.start({ plugins, pluginId: 'insight-double-loop', runnerConfig }), /已在运行中/);

  // auto-classify and topic-consolidate share the topic-tree lock
  const jc = jm.start({ plugins, pluginId: 'auto-classify', runnerConfig });
  assert.throws(() => jm.start({ plugins, pluginId: 'topic-consolidate', runnerConfig }), /整理全部事情/);

  // Cleanup remaining running mocks
  spawned[0]!.emit('close', 0);
  spawned[3]!.emit('close', 0);
  spawned[4]!.emit('close', 0);
  assert.equal(jm.runningJobs().length, 0);
  assert.equal(jm.get(j1.id)!.status, 'completed');
  assert.equal(jm.get(j4.id)!.status, 'completed');
  assert.equal(jm.get(jc.id)!.status, 'completed');

  // Distinct topic-progress targets can run in parallel; same topicId is deduplicated
  const tpA = jm.start({ plugins, pluginId: 'topic-progress', topicId: 'topic-A', runnerConfig });
  const tpB = jm.start({ plugins, pluginId: 'topic-progress', topicId: 'topic-B', runnerConfig });
  assert.throws(
    () => jm.start({ plugins, pluginId: 'topic-progress', topicId: 'topic-A', runnerConfig }),
    /已在运行中/,
  );
  spawned[5]!.emit('close', 0);
  spawned[6]!.emit('close', 0);
  assert.equal(jm.get(tpA.id)!.status, 'completed');
  assert.equal(jm.get(tpB.id)!.status, 'completed');
});

// ---------------------------------------------------------------------------
// 4. Real CLI Token Usage Parsing Across All 4 CLIs + Silent When Absent
// ---------------------------------------------------------------------------

test('parseCliStreamEvent and JobManager capture real token usage across all 4 CLIs and stay silent when absent', (t) => {
  // 1) codex turn.completed
  const codexEv = parseCliStreamEvent(
    'codex',
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12000, cached_input_tokens: 8000, output_tokens: 450 } }),
  );
  assert.equal(codexEv.usage?.mode, 'add');
  assert.equal(codexEv.usage?.inputTokens, 12000);
  assert.equal(codexEv.usage?.cacheReadTokens, 8000);
  assert.equal(codexEv.usage?.outputTokens, 450);
  assert.equal(codexEv.usage?.totalTokens, 12450);

  // 2) claude result.usage + cost
  const claudeEv = parseCliStreamEvent(
    'claude',
    JSON.stringify({
      type: 'result',
      result: 'Done',
      total_cost_usd: 0.0425,
      usage: { input_tokens: 100, cache_read_input_tokens: 15000, cache_creation_input_tokens: 2000, output_tokens: 400 },
    }),
  );
  assert.equal(claudeEv.usage?.mode, 'replace');
  assert.equal(claudeEv.usage?.totalTokens, 17500);
  assert.equal(claudeEv.usage?.costUsd, 0.0425);

  // 4) agy event=result usage
  const agyEv = parseCliStreamEvent(
    'agy',
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: 'All set',
        usage: { input_tokens: 19000, output_tokens: 600, cache_read_tokens: 14000, total_tokens: 19600 },
      },
    }),
  );
  assert.equal(agyEv.usage?.mode, 'replace');
  assert.equal(agyEv.usage?.totalTokens, 19600);
  assert.equal(agyEv.usage?.cacheReadTokens, 14000);

  // End-to-end JobManager accumulation & runs.meta persistence + silent fallback
  const dir = mkdtempSync(join(tmpdir(), 'idid-tok-test-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'insight-drucker'), { recursive: true });
  writeFileSync(join(skillsDir, 'insight-drucker', 'SKILL.md'), '---\nname: insight-drucker\n---\ntest\n');
  mkdirSync(join(skillsDir, 'insight-aar'), { recursive: true });
  writeFileSync(join(skillsDir, 'insight-aar', 'SKILL.md'), '---\nname: insight-aar\n---\ntest\n');
  const plugins = listPlugins({ skillsDir });

  const children: ReturnType<typeof makeMockChild>[] = [];
  const jm = new JobManager({
    db,
    dbPath,
    repoDir: dir,
    detectFn: () => READY_RUNNERS,
    spawnFn: (() => {
      const ch = makeMockChild();
      children.push(ch);
      return ch;
    }) as unknown as typeof import('node:child_process').spawn,
  });

  // Job with 2 Codex turns -> sums token usage and persists into runs.meta
  const jTok = jm.start({
    plugins,
    pluginId: 'insight-drucker',
    runnerConfig: { cli: 'codex', model: null },
  });
  const ins = writeInsight(db, {
    kind: 'insight:drucker',
    periodStart: 1000,
    periodEnd: 2000,
    body: 'Body',
    basis: { spans: [], stats: { timezone: 'UTC', presenceGapMinutes: 10 } },
    source: 'model',
    engine: 'mcp:codex',
  });
  children[0]!.stdout.write(
    `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, output_tokens: 200 } })}\n` +
      `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2500, output_tokens: 300 } })}\n`,
  );
  children[0]!.emit('close', 0);
  const doneTok = jm.get(jTok.id)!;
  assert.equal(doneTok.tokenUsage?.inputTokens, 3500);
  assert.equal(doneTok.tokenUsage?.outputTokens, 500);
  assert.equal(doneTok.tokenUsage?.totalTokens, 4000);
  const runRow = get<{ meta: string | null }>(db, 'SELECT meta FROM runs WHERE id = ?', ins.runId!);
  assert.equal(JSON.parse(runRow!.meta!).tokenUsage.totalTokens, 4000);

  // Silent job when CLI does not emit token usage -> tokenUsage stays strictly null
  const jSilent = jm.start({
    plugins,
    pluginId: 'insight-aar',
    runnerConfig: { cli: 'codex', model: null },
  });
  children[1]!.stdout.write(`${JSON.stringify({ type: 'thread.started' })}\n`);
  children[1]!.emit('close', 0);
  assert.equal(jm.get(jSilent.id)!.tokenUsage, null);
});

// ---------------------------------------------------------------------------
// 5. Undoable 5-Action Topic Operations (delete_topic, merge_topics, upsert_topic)
// ---------------------------------------------------------------------------

test('MCP delete_topic (reassign + forceUnlink), merge_topics, and upsert_topic are protected and fully undoable', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const mcp = createMcpServer(db, { timezone: 'UTC' });
  mcp.handle({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'test-agent' } },
  });

  const callTool = (name: string, args: Record<string, unknown>) => {
    const res = mcp.handle({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100000),
      method: 'tools/call',
      params: { name, arguments: args },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    return {
      isError: res.result.isError,
      data: res.result.isError ? res.result.content[0]!.text : JSON.parse(res.result.content[0]!.text),
    };
  };

  const s1 = seed(db, 's1', [turn('s1-t1', 0, 60)]);
  const s2 = seed(db, 's2', [turn('s2-t1', 120, 180)]);
  const mainT = upsertTopic(db, { name: 'Main Topic', source: 'model' });
  const junkT = upsertTopic(db, { name: 'Junk Shell', source: 'model' });
  const childT = upsertTopic(db, { name: 'Child Task', parentId: junkT.id, source: 'model' });
  const userT = upsertTopic(db, { name: 'User Locked', source: 'user' });

  setTopicLinks(db, {
    sessions: [
      { sessionId: s1, links: [{ topicId: junkT.id, reason: 'old link' }] },
      { sessionId: s2, links: [{ topicId: mainT.id, reason: 'main link' }] },
    ],
    source: 'model',
    engine: 'test',
  });

  // Refuses deleting user-set topic
  const delUser = callTool('delete_topic', { id: userT.id, forceUnlink: true });
  assert.equal(delUser.isError, true);

  // Delete with reassignToTopicId + forceUnlink (promotes childT, moves s1 -> mainT, preserves raw session s1)
  const delReassign = callTool('delete_topic', {
    id: junkT.id,
    reassignToTopicId: mainT.id,
    forceUnlink: true,
  });
  assert.equal(delReassign.isError, false);
  assert.equal(delReassign.data.reassignedSessions, 1);
  assert.equal(delReassign.data.reparentedChildren, 1);
  assert.ok(delReassign.data.runId);
  assert.equal(listTopics(db).some((x) => x.id === junkT.id), false);
  assert.equal(get<{ parent_id: string | null }>(db, 'SELECT parent_id FROM topics WHERE id = ?', childT.id)?.parent_id, null);
  assert.equal(get<{ topic_id: string }>(db, 'SELECT topic_id FROM topic_links WHERE session_id = ?', s1)?.topic_id, mainT.id);

  // Undo delete_topic -> restores junkT, restores childT.parent_id = junkT.id, moves s1 back to junkT!
  undoRun(db, delReassign.data.runId);
  assert.equal(listTopics(db).some((x) => x.id === junkT.id), true);
  assert.equal(
    get<{ parent_id: string | null }>(db, 'SELECT parent_id FROM topics WHERE id = ?', childT.id)?.parent_id,
    junkT.id,
  );
  assert.equal(get<{ topic_id: string }>(db, 'SELECT topic_id FROM topic_links WHERE session_id = ?', s1)?.topic_id, junkT.id);

  // Delete with forceUnlink only (unlinks s1 back to unclassified, raw session s1 still exists!) -> undo restores!
  const delUnlink = deleteTopic(db, { id: junkT.id, forceUnlink: true, source: 'model', engine: 'mcp:test' });
  assert.equal(delUnlink.unlinkedSessions, 1);
  assert.ok(get(db, 'SELECT 1 FROM sessions WHERE id = ?', s1)); // raw session untouched
  assert.equal(get(db, 'SELECT 1 FROM topic_links WHERE session_id = ?', s1), undefined);
  undoRun(db, delUnlink.runId!);
  assert.equal(get<{ topic_id: string }>(db, 'SELECT topic_id FROM topic_links WHERE session_id = ?', s1)?.topic_id, junkT.id);

  // Merge + Undo restores source topic, children, and link ownership!
  const merged = mergeTopics(db, {
    sourceTopicId: junkT.id,
    targetTopicId: mainT.id,
    source: 'model',
    engine: 'mcp:test',
  });
  assert.ok(merged.runId);
  assert.equal(listTopics(db).some((x) => x.id === junkT.id), false);
  undoRun(db, merged.runId!);
  assert.equal(listTopics(db).some((x) => x.id === junkT.id), true);
  assert.equal(get<{ topic_id: string }>(db, 'SELECT topic_id FROM topic_links WHERE session_id = ?', s1)?.topic_id, junkT.id);

  // Model rename via MCP upsert_topic -> undo restores original name!
  const renameRes = callTool('upsert_topic', { id: mainT.id, name: 'Renamed Topic', status: 'done' });
  assert.equal(renameRes.isError, false);
  assert.equal(renameRes.data.name, 'Renamed Topic');
  const updateRun = get<{ id: string }>(db, `SELECT id FROM runs WHERE analyzer = 'topic-update' ORDER BY created_at DESC LIMIT 1`);
  assert.ok(updateRun?.id);
  undoRun(db, updateRun!.id);
  const restoredMain = get<{ name: string; status: string }>(db, 'SELECT name, status FROM topics WHERE id = ?', mainT.id);
  assert.equal(restoredMain?.name, 'Main Topic');
  assert.equal(restoredMain?.status, 'active');
});

// ---------------------------------------------------------------------------
// 6. GET /api/insights Enriches basis.spans[].sessionTitle
// ---------------------------------------------------------------------------

test('GET /api/insights enriches basis.spans with real session titles (fallback to firstInput)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-ins-title-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  let server: ReturnType<typeof createHttpServer>['server'] | null = null;
  t.after(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server!.close(() => r()));
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sTitled = seed(db, 'titled', [turn('t1', 0, 60)], { title: 'Fix Auth Timeout' });
  const sFallback = seed(db, 'fallback', [{ ...turn('t2', 120, 180), inputText: 'Debug SQLite lock contention' }]);

  writeInsight(db, {
    kind: 'insight:double-loop',
    periodStart: 1000,
    periodEnd: 2000,
    body: '### Finding\nSummary\n## 可写入 AGENTS.md 的协作规则\n- Always verify',
    basis: {
      spans: [
        { sessionId: sTitled, startTurnId: null, endTurnId: null },
        { sessionId: sFallback, startTurnId: null, endTurnId: null },
      ],
      stats: { timezone: 'UTC', presenceGapMinutes: 10 },
    },
    source: 'model',
    engine: 'test',
  });

  ({ server } = createHttpServer({ db, dbPath, configPath: join(dir, 'config.json') }));
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  const port = (server!.address() as { port: number }).port;

  const res = await fetch(`http://127.0.0.1:${port}/api/insights`);
  assert.equal(res.status, 200);
  const json = (await res.json()) as {
    insights: { basis: { spans: { sessionId: string; sessionTitle?: string | null }[] } }[];
  };
  assert.equal(json.insights.length, 1);
  assert.equal(json.insights[0]!.basis.spans[0]!.sessionTitle, 'Fix Auth Timeout');
  assert.equal(json.insights[0]!.basis.spans[1]!.sessionTitle, 'Debug SQLite lock contention');
});

// ---------------------------------------------------------------------------
// 7. Local 50ms Layer-1 Pre-Packed Insight Briefing + Compact MCP Targeted Drill-Down
// ---------------------------------------------------------------------------

test('buildInsightBriefing generates compact lens-tailored Layer-1 briefings and preparePluginRun injects them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-brief-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const dayStart = Date.parse('2026-04-10T00:00:00Z');
  const HOUR = 3_600_000;
  const mkT = (id: string, startOffsetMs: number, durMs: number, over: Record<string, unknown> = {}) => ({
    ...turn(id, 0, 60),
    startedAt: dayStart + startOffsetMs,
    endedAt: dayStart + startOffsetMs + durMs,
    ...over,
  });

  const tMain = upsertTopic(db, { name: 'Core Delivery', source: 'model' });
  const sLate = seed(
    db,
    'late-night-1',
    [
      mkT('ln1', 2 * HOUR, 120_000, { inputText: 'Fix midnight deploy failure', status: 'interrupted' }),
      mkT('ln2', 2 * HOUR + 240_000, 120_000, { inputText: 'Retry after fixing env var', status: 'failed' }),
    ],
    { title: 'Midnight Deploy Outage', cwd: '/home/user/projects/teamagent-wt/hotfix' },
  );
  const sHeavy = seed(
    db,
    'heavy-1',
    [
      mkT('h1', 10 * HOUR, 120_000, { inputText: 'Design unified schema' }),
      mkT('h2', 10 * HOUR + 300_000, 120_000, { inputText: 'Refine concurrency locks' }),
      mkT('h3', 10 * HOUR + 600_000, 120_000, { inputText: 'Benchmark query latency' }),
      mkT('h4', 10 * HOUR + 900_000, 120_000, { inputText: 'Verify final test suite' }),
    ],
    { title: 'Architecture Redesign', cwd: '/home/user/projects/teamagent' },
  );
  setTopicLinks(db, {
    sessions: [
      { sessionId: sLate, links: [{ topicId: tMain.id }] },
      { sessionId: sHeavy, links: [{ topicId: tMain.id }] },
    ],
    source: 'model',
    engine: 'test',
  });

  const startedAt = Date.now();
  const aar = buildInsightBriefing(db, {
    pluginId: 'insight-aar',
    fromMs: dayStart,
    toMs: dayStart + 24 * HOUR,
    timezone: 'UTC',
    lang: 'zh',
  });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 500, `briefing generation should be sub-500ms, got ${elapsedMs}ms`);
  assert.ok(aar.markdown.length > 200 && aar.markdown.length <= 7800, `unexpected briefing size: ${aar.markdown.length}`);
  assert.equal(aar.periodStart, '2026-04-10');
  assert.equal(aar.periodEnd, '2026-04-11');
  assert.ok(aar.markdown.includes('深夜 00:00–05:00'), 'must summarize 00:00–05:00 late-night hours');
  assert.ok(aar.markdown.includes('teamagent'), 'must include canonicalized repo name');
  assert.ok(aar.markdown.includes(sLate), 'AAR candidates must include late-night/failed session');
  assert.equal(aar.candidateSessionIds[0], sLate, 'AAR should rank late-night/interrupted session #1');

  const dl = buildInsightBriefing(db, {
    pluginId: 'insight-double-loop',
    fromMs: dayStart,
    toMs: dayStart + 24 * HOUR,
    timezone: 'UTC',
    lang: 'en',
  });
  assert.ok(dl.markdown.includes('Pre-packed Layer-1 Briefing'));
  assert.ok(dl.candidateSessionIds.includes(sHeavy));

  // preparePluginRun injects briefing automatically for insight-* when db is provided, and skips non-insight skills
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'insight-drucker'), { recursive: true });
  writeFileSync(join(skillsDir, 'insight-drucker', 'SKILL.md'), '---\nname: Drucker\n---\nBody\n');
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(join(skillsDir, 'auto-classify', 'SKILL.md'), '---\nname: Classify\n---\nClassifyBody\n');
  const plugins = listPlugins({ skillsDir });

  const preparedInsight = preparePluginRun(plugins, 'insight-drucker', {
    db,
    fromMs: dayStart,
    toMs: dayStart + 24 * HOUR,
    timezone: 'UTC',
    lang: 'zh',
  });
  assert.ok(preparedInsight.prompt.includes('第一层大局简报'));

  const preparedClassify = preparePluginRun(plugins, 'auto-classify', { db, timezone: 'UTC', lang: 'zh' });
  assert.ok(!preparedClassify.prompt.includes('第一层大局简报'));
});

test('MCP read_human_inputs(sessionIds, maxChars) and read_session(maxChars) support targeted inline drill-down', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const mcp = createMcpServer(db, { timezone: 'UTC' });
  mcp.handle({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', clientInfo: { name: 'test-client' } },
  });

  const callTool = (name: string, args: Record<string, unknown>) => {
    const res = mcp.handle({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100000),
      method: 'tools/call',
      params: { name, arguments: args },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(res.result.isError, false, res.result.content[0]!.text);
    return { raw: res.result.content[0]!.text, data: JSON.parse(res.result.content[0]!.text) };
  };

  const s1 = seed(db, 'target-1', [
    { ...turn('t1', 0, 60), inputText: 'First targeted prompt '.repeat(40), conclusionText: 'Reply 1 '.repeat(300) },
    { ...turn('t2', 120, 180), inputText: 'Second targeted prompt '.repeat(40), conclusionText: 'Reply 2 '.repeat(300) },
  ]);
  const s2 = seed(db, 'target-2', [{ ...turn('t3', 240, 300), inputText: 'Third targeted prompt' }]);
  seed(db, 'other-noise', [{ ...turn('t4', 360, 420), inputText: 'Noise session that must be filtered out' }]);

  // Targeted read_human_inputs by sessionIds returns ONLY s1 and s2, excluding other-noise!
  const targeted = callTool('read_human_inputs', { sessionIds: [s1, s2], maxChars: 6000 });
  assert.equal(targeted.data.total, 3);
  const returnedIds = (targeted.data.sessions as { sessionId: string }[]).map((s) => s.sessionId).sort();
  assert.deepEqual(returnedIds, [s1, s2].sort());
  assert.ok(targeted.raw.length < 8000, `expected compact inline payload, got ${targeted.raw.length} chars`);

  // Huge maxChars request is safely capped at 14,000 budget so CLI won't spill huge outputs to disk
  const readCapped = callTool('read_session', { sessionId: s1, mode: 'dialogue', maxChars: 999999 });
  assert.ok(readCapped.raw.length <= 16_000, `read_session reply must stay compact inline, got ${readCapped.raw.length}`);
});

test('seedDemoDatabase builds realistic multi-host multi-agent dataset with 4 curated insights and stalled topic', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const fixedNow = Date.now();
  const res = seedDemoDatabase(db, { now: fixedNow, timezone: 'UTC', lang: 'en' });
  assert.ok(res.sessions >= 40, `expected rich 12-week demo dataset, got ${res.sessions} sessions`);
  assert.equal(res.topics, 9);
  assert.equal(res.insights, 7);

  const hosts = db.prepare('SELECT DISTINCT host FROM sessions ORDER BY host').all() as { host: string }[];
  assert.deepEqual(
    hosts.map((h) => h.host),
    ['linux-vm', 'macbook-pro'],
  );

  const agents = db.prepare('SELECT DISTINCT agent FROM sessions ORDER BY agent').all() as { agent: string }[];
  assert.deepEqual(
    agents.map((a) => a.agent),
    ['antigravity', 'claude-code', 'codex', 'dsh', 'opencode'],
  );

  const ov = dashboardOverview(db, { from: fixedNow - 30 * 86_400_000, to: fixedNow, timezone: 'UTC' });
  assert.ok(ov.stalledTopics.length >= 1, 'demo dataset should include at least 1 stalled topic');
  assert.ok(ov.stats.focus.timeMs > 0 && ov.stats.agent.timeMs > 0);
});

test('IDID_HOME redirects idid state directory without altering real $HOME agent discovery', (t) => {
  const prev = process.env.IDID_HOME;
  t.after(() => {
    if (prev === undefined) delete process.env.IDID_HOME;
    else process.env.IDID_HOME = prev;
  });
  const custom = join(tmpdir(), 'idid-home-override-test');
  process.env.IDID_HOME = custom;
  assert.equal(ididHome(), custom);
  assert.equal(defaultConfigPath(), join(custom, 'config.json'));
});

test('SSH remote host upsert/delete respects configPath and test-ssh blocks shell metacharacters', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-ssh-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const configPath = join(dir, 'config.json');

  const { server } = createHttpServer({ db, dbPath: ':memory:', configPath, timezone: 'UTC' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  // Upsert a remote SSH host
  const addRes = await fetch(`${base}/api/config/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hostUpsert: { name: 'dev-box', ssh: 'dev@devbox.internal', agents: ['claude-code', 'codex'] },
    }),
  });
  assert.equal(addRes.status, 200);
  const srcAfterAdd = (await (await fetch(`${base}/api/sources`)).json()) as {
    config: { hosts: { name: string; ssh: string | null; agents: string[] }[] };
  };
  assert.ok(srcAfterAdd.config.hosts.some((h) => h.name === 'dev-box' && h.ssh === 'dev@devbox.internal'));
  assert.ok(srcAfterAdd.config.hosts.some((h) => h.ssh === null), 'must preserve local host entry');

  // Reject unsafe SSH target containing shell injection characters
  const badSsh = await fetch(`${base}/api/sources/test-ssh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ssh: 'dev@host; id' }),
  });
  assert.equal(badSsh.status, 400);

  // Delete the remote SSH host cleanly
  const delRes = await fetch(`${base}/api/config/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostDelete: 'dev-box' }),
  });
  assert.equal(delRes.status, 200);
  const srcAfterDel = (await (await fetch(`${base}/api/sources`)).json()) as {
    config: { hosts: { name: string; ssh: string | null }[] };
  };
  assert.ok(!srcAfterDel.config.hosts.some((h) => h.name === 'dev-box'));
});

test('bilingual demoDbs switches EN and ZH datasets instantly via X-Idid-Lang header', async (t) => {
  const dbEn = openDatabase(':memory:');
  const dbZh = openDatabase(':memory:');
  t.after(() => {
    dbEn.close();
    dbZh.close();
  });
  const now = Date.now();
  seedDemoDatabase(dbEn, { now, timezone: 'UTC', lang: 'en' });
  seedDemoDatabase(dbZh, { now, timezone: 'UTC', lang: 'zh' });

  const { server } = createHttpServer({
    db: dbEn,
    dbPath: ':memory:',
    timezone: 'UTC',
    demoMode: true,
    demoDbs: { en: dbEn, zh: dbZh },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  const enTopics = (await (await fetch(`${base}/api/topics`, { headers: { 'X-Idid-Lang': 'en' } })).json()) as {
    flat: { id: string; name: string }[];
  };
  const zhTopics = (await (await fetch(`${base}/api/topics`, { headers: { 'X-Idid-Lang': 'zh' } })).json()) as {
    flat: { id: string; name: string }[];
  };
  assert.ok(enTopics.flat.some((x) => x.name === 'Checkout & Billing'));
  assert.ok(zhTopics.flat.some((x) => x.name === '订单与支付稳定性'));

  // Deterministic IDs: EN and ZH demo databases share identical topic, insight, and session IDs so language switch never 404s
  assert.deepEqual(
    enTopics.flat.map((x) => x.id).sort(),
    zhTopics.flat.map((x) => x.id).sort(),
    'EN and ZH demo topics must share exact deterministic IDs',
  );
  const enAllInsights = (dbEn.prepare('SELECT id FROM insights ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  const zhAllInsights = (dbZh.prepare('SELECT id FROM insights ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(enAllInsights, zhAllInsights, 'EN and ZH demo insights/reports/progress must share exact IDs');

  // Switching language directly on a topic detail page translates seamlessly with 200 OK
  const checkoutId = zhTopics.flat.find((x) => x.name === '订单与支付稳定性')!.id;
  const enCheckoutRes = await fetch(`${base}/api/topics/${encodeURIComponent(checkoutId)}`, {
    headers: { 'X-Idid-Lang': 'en' },
  });
  assert.equal(enCheckoutRes.status, 200);
  const enCheckoutDetail = (await enCheckoutRes.json()) as { topic: { id: string; name: string } };
  assert.equal(enCheckoutDetail.topic.name, 'Checkout & Billing');

  // Verify ZH reports stay pure natural Chinese (zero English topic leakage and zero corporate buzzwords)
  const zhInsights = (await (await fetch(`${base}/api/insights`, { headers: { 'X-Idid-Lang': 'zh' } })).json()) as {
    insights: { id: string; kind: string; body: string }[];
  };
  const zhReports = zhInsights.insights.filter((i) => i.kind === 'daily' || i.kind === 'weekly' || i.kind === 'monthly');
  assert.equal(zhReports.length, 2, 'Demo must pre-seed 2 reports (weekly + daily)');
  for (const r of zhInsights.insights) {
    assert.ok(!/收口|兜底|沉淀|dev-box/i.test(r.body), `ZH demo insight ${r.id} leaked buzzword/old host: ${r.body}`);
  }
  for (const r of zhReports) {
    assert.ok(!/API Gateway|SQLite Sync|Local Dev Tooling/i.test(r.body), 'ZH report must not leak English topic names');
  }

  // Demo mode exposes only clean public virtual CLIs (Claude Code + Codex), never host-private CLIs
  const demoRunners = (await (await fetch(`${base}/api/runners`)).json()) as {
    detected: { id: string; installed: boolean }[];
    classifiedSessions: number;
  };
  assert.deepEqual(demoRunners.detected.map((r) => r.id).sort(), ['claude', 'codex']);
  assert.ok(demoRunners.classifiedSessions > 0);
});

test('all 11 built-in skills have standard English frontmatter and installSkills links ~/.agents, ~/.claude, ~/.codex', (t) => {
  const skillsDir = join(process.cwd(), 'skills');
  const plugins = listPlugins({ skillsDir, userPluginsDir: join(tmpdir(), 'idid-no-user-plugins-xyz') });
  assert.equal(plugins.length, 11, `expected 11 built-in skills, got ${plugins.length}`);
  for (const p of plugins) {
    assert.equal(p.name, p.id, `skill ${p.id} frontmatter name must match folder slug`);
    assert.ok(p.description.length >= 25, `skill ${p.id} needs clear English description`);
    assert.ok(!/[\u4e00-\u9fff]/.test(p.description), `skill ${p.id} description must be pure English for npx skills add`);
    assert.ok(p.body.includes('Language & Tone Rule'), `skill ${p.id} must include bilingual Language & Tone Rule`);
  }

  const fakeHome = mkdtempSync(join(tmpdir(), 'idid-skill-home-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const res = installSkills({ skillsDir, home: fakeHome });
  const targets = new Set(res.installed.map((x) => x.target));
  assert.deepEqual([...targets].sort(), ['agents', 'claude', 'codex']);
  assert.equal(res.installed.length, 33);
});

test('resolveReportKind and preparePluginRun map daily / weekly / monthly ranges accurately for weekly-report', () => {
  assert.equal(resolveReportKind('2026-12-12', '2026-12-13'), 'daily');
  assert.equal(resolveReportKind('2026-12-11', '2026-12-12'), 'daily');
  assert.equal(resolveReportKind('2026-12-07', '2026-12-14'), 'weekly');
  assert.equal(resolveReportKind('2026-12-01', '2026-12-11'), 'weekly');
  assert.equal(resolveReportKind('2026-12-01', '2026-12-12'), 'monthly');
  assert.equal(resolveReportKind('2026-12-01', '2027-01-01'), 'monthly');
  assert.equal(resolveReportKind(undefined, undefined), 'weekly');
  assert.equal(resolveReportKind('2026-12-12', '2026-12-10'), 'weekly');

  const skillsDir = join(process.cwd(), 'skills');
  const plugins = listPlugins({ skillsDir, userPluginsDir: join(tmpdir(), 'idid-no-user-plugins-xyz') });

  const dailyZh = preparePluginRun(plugins, 'weekly-report', {
    from: '2026-12-12',
    to: '2026-12-13',
    lang: 'zh',
  });
  assert.ok(dailyZh.prompt.includes('报告类型：daily'));
  assert.ok(dailyZh.prompt.includes('periodStart: "2026-12-12"'));
  assert.ok(dailyZh.prompt.includes('periodEnd: "2026-12-13"'));

  const customMonthlyEn = preparePluginRun(plugins, 'weekly-report', {
    from: '2026-11-01',
    to: '2026-11-16',
    lang: 'en',
  });
  assert.ok(customMonthlyEn.prompt.includes('Report kind: monthly'));
  assert.ok(customMonthlyEn.prompt.includes('periodStart: "2026-11-01"'));
  assert.ok(customMonthlyEn.prompt.includes('periodEnd: "2026-11-16"'));
});

test('shouldAutoOpenBrowser allows local interactive loopback only and blocks SSH/CI/noOpen/non-loopback', () => {
  assert.equal(shouldAutoOpenBrowser({ bind: '127.0.0.1', noOpen: false, isTTY: true, env: {} }), true);
  assert.equal(shouldAutoOpenBrowser({ bind: 'localhost', noOpen: false, isTTY: true, env: {} }), true);
  assert.equal(shouldAutoOpenBrowser({ bind: '127.0.0.1', noOpen: true, isTTY: true, env: {} }), false);
  assert.equal(shouldAutoOpenBrowser({ bind: '0.0.0.0', noOpen: false, isTTY: true, env: {} }), false);
  assert.equal(shouldAutoOpenBrowser({ bind: '127.0.0.1', noOpen: false, isTTY: false, env: {} }), false);
  assert.equal(shouldAutoOpenBrowser({ bind: '127.0.0.1', noOpen: false, isTTY: true, env: { CI: 'true' } }), false);
  assert.equal(
    shouldAutoOpenBrowser({ bind: '127.0.0.1', noOpen: false, isTTY: true, env: { SSH_CONNECTION: '1 2 3 4' } }),
    false,
  );
  assert.equal(
    shouldAutoOpenBrowser({ bind: '127.0.0.1', noOpen: false, isTTY: true, env: { SSH_TTY: '/dev/pts/0' } }),
    false,
  );
  assert.deepEqual([...CLI_RUNNERS].sort(), ['agy', 'claude', 'codex', 'dsh', 'opencode', 'pi']);
});

test('resolveRunner uses pure binary installed/not_installed detection and weekly-report documents project fallback', () => {
  const installedClaude: DetectedRunner = { ...READY_RUNNERS[1]! };
  const missingCodex: DetectedRunner = {
    ...READY_RUNNERS[0]!,
    installed: false,
    path: null,
    status: 'not_installed',
    statusNote: '未检测到 codex 可执行文件',
  };
  const installedAgy: DetectedRunner = { ...READY_RUNNERS[2]! };

  assert.equal(resolveRunner('claude', [missingCodex, installedClaude])?.id, 'claude');
  assert.equal(resolveRunner('auto', [missingCodex, installedClaude, installedAgy])?.id, 'claude');
  assert.equal(resolveRunner('codex', [missingCodex, installedClaude]), null);

  // weekly-report skill documents zero-classification repository/project fallback
  const skillsDir = join(process.cwd(), 'skills');
  const plugins = listPlugins({ skillsDir, userPluginsDir: join(tmpdir(), 'idid-no-user-plugins-xyz') });
  const weekly = plugins.find((p) => p.id === 'weekly-report');
  assert.ok(weekly, 'weekly-report skill must exist');
  assert.ok(
    /byProject|repository\/project/i.test(weekly.body) && /never complain|未归类/i.test(weekly.body),
    'weekly-report skill must instruct falling back to repository/project without complaining about unclassified sessions',
  );
});

test('hostAgentToggle persists per-agent sync config and POST /api/sources/clear-agent safely clears only idid index + mirrors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-clear-agent-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const mirrorsDir = join(dir, 'mirrors');
  const externalSourceFile = join(dir, 'fake-opencode-app-data.json');
  writeFileSync(externalSourceFile, '{"mustStayUntouched":true}\n');
  mkdirSync(join(mirrorsDir, 'local', 'opencode'), { recursive: true });
  writeFileSync(join(mirrorsDir, 'local', 'opencode', 'cached.json'), '{}');

  const db = openDatabase(dbPath);
  const activeServers: ReturnType<typeof createHttpServer>['server'][] = [];
  t.after(async () => {
    for (const s of activeServers) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sOpen = seed(db, 'oc-1', [turn('oc-t1', 0, 60)], { host: 'local', agent: 'opencode', title: 'OpenCode chat' });
  const sClaude = seed(db, 'cc-1', [turn('cc-t1', 120, 180)], { host: 'local', agent: 'claude-code', title: 'Claude chat' });
  const top = upsertTopic(db, { name: 'Shared Topic', source: 'model' });
  setTopicLinks(db, {
    sessions: [
      { sessionId: sOpen, links: [{ topicId: top.id, reason: 'open' }] },
      { sessionId: sClaude, links: [{ topicId: top.id, reason: 'claude' }] },
    ],
    source: 'model',
    engine: 'test',
  });
  db.prepare(
    `INSERT INTO sync_cursors (host, agent, unit, path, file_size, file_mtime, cursor, parser_version, synced_at)
     VALUES ('local', 'opencode', 'oc-1', '/tmp/oc', 100, 100, '100', 1, 1000),
            ('local', 'claude-code', 'cc-1', '/tmp/cc', 100, 100, '100', 1, 1000)`,
  ).run();

  const { server } = createHttpServer({ db, dbPath, configPath, mirrorsDir, timezone: 'UTC' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  activeServers.push(server);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  // 1. Toggle opencode OFF on local -> writes local host into config.json excluding opencode
  const offRes = await fetch(`${base}/api/config/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostAgentToggle: { host: 'local', agent: 'opencode', enabled: false } }),
  });
  assert.equal(offRes.status, 200);
  const cfgAfterOff = loadConfig(configPath);
  const syncHostsAfterOff = hostsToSync(cfgAfterOff, { host: undefined, roots: {} });
  assert.equal(syncHostsAfterOff.length, 1);
  assert.equal(syncHostsAfterOff[0]!.name, 'local');
  assert.equal(syncHostsAfterOff[0]!.agents.includes('opencode'), false);
  assert.equal(syncHostsAfterOff[0]!.agents.includes('claude-code'), true);

  // 2. Clear opencode local index -> removes opencode sessions/turns/links/cursors + mirror cache, leaves claude-code & external files untouched
  const clrRes = await fetch(`${base}/api/sources/clear-agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'local', agent: 'opencode' }),
  });
  assert.equal(clrRes.status, 200);
  const clrJson = (await clrRes.json()) as {
    removedSessions: number;
    removedTurns: number;
    removedCursors: number;
    removedMirror: boolean;
  };
  assert.equal(clrJson.removedSessions, 1);
  assert.equal(clrJson.removedTurns, 1);
  assert.equal(clrJson.removedCursors, 1);
  assert.equal(clrJson.removedMirror, true);
  assert.equal(existsSync(join(mirrorsDir, 'local', 'opencode')), false);
  assert.equal(existsSync(externalSourceFile), true, 'source app files must NEVER be touched');
  assert.equal(get(db, 'SELECT 1 FROM sessions WHERE id = ?', sOpen), undefined);
  assert.ok(get(db, 'SELECT 1 FROM sessions WHERE id = ?', sClaude), 'other agents must remain intact');
  assert.equal(get(db, `SELECT 1 FROM sync_cursors WHERE host = 'local' AND agent = 'opencode'`), undefined);
  assert.ok(get(db, `SELECT 1 FROM sync_cursors WHERE host = 'local' AND agent = 'claude-code'`));

  // 3. Re-enable opencode cleanly
  const onRes = await fetch(`${base}/api/config/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostAgentToggle: { host: 'local', agent: 'opencode', enabled: true } }),
  });
  assert.equal(onRes.status, 200);
  assert.equal(loadConfig(configPath).hosts![0]!.agents.includes('opencode'), true);

  // 4. Demo mode read-only barrier blocks ALL write/CLI/SSH routes with 403 + friendly bilingual message, while allowing read-only routes
  const demoServer = createHttpServer({ db, dbPath: ':memory:', timezone: 'UTC', demoMode: true });
  await new Promise<void>((r) => demoServer.server.listen(0, '127.0.0.1', () => r()));
  activeServers.push(demoServer.server);
  const demoPort = (demoServer.server.address() as { port: number }).port;
  const demoBase = `http://127.0.0.1:${demoPort}`;

  const demoNow = Date.now();
  const blockedCases: [string, string, unknown][] = [
    ['POST', '/api/sources/clear-agent', { host: 'local', agent: 'claude-code' }],
    ['POST', '/api/sources/test-ssh', { ssh: 'linux-vm' }],
    ['POST', '/api/plugins/auto-classify/execute', { cli: 'codex' }],
    ['POST', '/api/topics', { name: 'Demo Blocked Topic' }],
    ['PATCH', `/api/topics/${encodeURIComponent(top.id)}`, { name: 'Nope' }],
    ['DELETE', `/api/topics/${encodeURIComponent(top.id)}`, {}],
    ['PUT', `/api/sessions/${encodeURIComponent(sClaude)}/topic`, { topicId: top.id }],
    ['POST', '/api/insights', { kind: 'daily', periodStart: demoNow - 86_400_000, periodEnd: demoNow, body: 'test' }],
    ['PATCH', '/api/config/settings', { runner: { cli: 'codex' } }],
    ['PATCH', '/api/config/privacy', { privacy: [] }],
    ['POST', '/api/skills/install', {}],
  ];
  for (const [method, path, payload] of blockedCases) {
    const zhRes = await fetch(`${demoBase}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Idid-Lang': 'zh' },
      body: JSON.stringify(payload),
    });
    assert.equal(zhRes.status, 403, `Demo ${method} ${path} should return 403`);
    const zhJson = (await zhRes.json()) as { demoReadOnly?: boolean; error?: string };
    assert.equal(zhJson.demoReadOnly, true);
    assert.ok(zhJson.error?.includes('Demo 演示模式'), `Expected ZH demo message, got: ${zhJson.error}`);
  }
  const enBlocked = await fetch(`${demoBase}/api/topics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Idid-Lang': 'en' },
    body: JSON.stringify({ name: 'Blocked EN' }),
  });
  assert.equal(enBlocked.status, 403);
  const enJson = (await enBlocked.json()) as { error?: string };
  assert.ok(enJson.error?.includes('read-only'), `Expected EN demo message, got: ${enJson.error}`);

  // Read-only endpoints still succeed in Demo mode
  const demoSync = await fetch(`${demoBase}/api/sync`, { method: 'POST', body: '{}' });
  assert.equal(demoSync.status, 200);
  const demoRedact = await fetch(`${demoBase}/api/redact/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Bearer sk-proj-demo1234567890' }),
  });
  assert.equal(demoRedact.status, 200);
});

test('formatMcpToolPhase and CLI stream parsers map all 15 idid MCP tools to friendly Chinese phases', () => {
  const expected: [string, string][] = [
    ['list_topics', '正在查看已有事情列表…'],
    ['mcp__idid__overview', '正在浏览待整理对话…'],
    ['idid.stats', '正在读取时长与分布统计…'],
    ['read_session', '正在细读关键对话原话…'],
    ['read_human_inputs', '正在细读关键对话原话…'],
    ['upsert_topic', '正在创建或更新事情…'],
    ['link_topics', '正在保存对话归属…'],
    ['merge_topics', '正在整理合并事情…'],
    ['delete_topic', '正在整理合并事情…'],
    ['write_annotation', '正在写入对话小结…'],
    ['write_topic_progress', '正在更新事情进展…'],
    ['write_insight', '正在写入分析报告…'],
    ['get_topic_detail', '正在查看事情详情…'],
    ['list_insights', '正在查看历史报告与洞察…'],
    ['undo_run', '正在撤销上一次写入…'],
  ];
  for (const [raw, want] of expected) {
    assert.equal(formatMcpToolPhase(raw), want, `Mismatch for ${raw}`);
  }

  // Claude stream event
  const claudeEv = parseCliStreamEvent(
    'claude',
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'mcp__idid__link_topics' }] },
    }),
  );
  assert.equal(claudeEv.phase, '正在保存对话归属…');

  // Codex stream event
  const codexEv = parseCliStreamEvent(
    'codex',
    JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call', tool: 'overview' } }),
  );
  assert.equal(codexEv.phase, '正在浏览待整理对话…');

  // Antigravity stream event
  const agyEv = parseCliStreamEvent(
    'agy',
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'call_mcp_tool',
        tool_info: { parameters: { ToolName: 'write_topic_progress' } },
      },
    }),
  );
  assert.equal(agyEv.phase, '正在更新事情进展…');
});

test('_npx and node_modules path safeguards: installSkills copies instead of symlinking and sourcesStatus emits stable MCP command', (t) => {
  assert.equal(isEphemeralNpxPath('/home/user/.npm/_npx/abc123/node_modules/useidid'), true);
  assert.equal(isEphemeralNpxPath('/home/user/projects/idid'), false);
  assert.equal(isNodeModulesPath('/usr/local/lib/node_modules/useidid'), true);
  assert.equal(isNodeModulesPath('/home/user/projects/idid'), false);

  const dir = mkdtempSync(join(tmpdir(), 'idid-npx-safe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Simulate skills located inside npm _npx cache -> installSkills must copy, never symlink
  const fakeNpxSkills = join(dir, '_npx', 'hash123', 'node_modules', 'useidid', 'skills');
  mkdirSync(join(fakeNpxSkills, 'idid'), { recursive: true });
  writeFileSync(join(fakeNpxSkills, 'idid', 'SKILL.md'), '---\nname: idid\n---\nhello\n');
  const fakeHome = join(dir, 'home');
  mkdirSync(fakeHome, { recursive: true });

  const installed = installSkills({ skillsDir: fakeNpxSkills, home: fakeHome, targets: ['agents'] });
  assert.equal(installed.installed.length, 1);
  assert.equal(installed.installed[0]!.method, 'copy', '_npx skills must be copied so cache cleanup never leaves broken symlinks');
  assert.equal(existsSync(join(fakeHome, '.agents', 'skills', 'idid', 'SKILL.md')), true);

  // Dangling/broken symlink regression: existsSync() returns false on broken symlinks;
  // installSkills must inspect with lstatSync(), remove the broken symlink, and overwrite cleanly without crashing.
  const brokenDest = join(fakeHome, '.claude', 'skills', 'idid');
  mkdirSync(join(fakeHome, '.claude', 'skills'), { recursive: true });
  symlinkSync(join(dir, 'nonexistent-deleted-npx-dir', 'idid'), brokenDest, 'dir');
  assert.equal(existsSync(brokenDest), false, 'precondition: broken symlink returns false for existsSync');
  assert.equal(lstatSync(brokenDest).isSymbolicLink(), true, 'precondition: broken symlink exists in lstatSync');

  const recoveredCopy = installSkills({ skillsDir: fakeNpxSkills, home: fakeHome, targets: ['claude'] });
  assert.equal(recoveredCopy.installed.length, 1);
  assert.equal(recoveredCopy.installed[0]!.method, 'copy');
  assert.equal(existsSync(join(brokenDest, 'SKILL.md')), true);

  // Also test broken symlink recovery in symlink mode (non-_npx source checkout)
  const regularSkills = join(dir, 'local-repo', 'skills');
  mkdirSync(join(regularSkills, 'idid'), { recursive: true });
  writeFileSync(join(regularSkills, 'idid', 'SKILL.md'), '---\nname: idid\n---\nlocal\n');
  const brokenDest2 = join(fakeHome, '.codex', 'skills', 'idid');
  mkdirSync(join(fakeHome, '.codex', 'skills'), { recursive: true });
  symlinkSync(join(dir, 'deleted-target', 'idid'), brokenDest2, 'dir');
  const recoveredLink = installSkills({ skillsDir: regularSkills, home: fakeHome, targets: ['codex'] });
  assert.equal(recoveredLink.installed.length, 1);
  assert.equal(existsSync(join(brokenDest2, 'SKILL.md')), true);

  // sourcesStatus MCP config must emit `npx -y useidid mcp` when running from _npx, and `idid mcp` when global node_modules
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const npxStatus = sourcesStatus(db, {
    configPath: join(dir, 'config.json'),
    config: { hosts: null, privacy: [] },
    dbPath: '/home/user/.idid/idid.db',
    repoDir: join(dir, '_npx', 'hash123', 'node_modules', 'useidid'),
  });
  assert.deepEqual(npxStatus.mcpConfigExample.mcpServers.idid, {
    command: 'npx',
    args: ['-y', 'useidid', 'mcp', '--db', '/home/user/.idid/idid.db'],
  });

  const globalStatus = sourcesStatus(db, {
    configPath: join(dir, 'config.json'),
    config: { hosts: null, privacy: [] },
    dbPath: '/home/user/.idid/idid.db',
    repoDir: '/usr/local/lib/node_modules/useidid',
  });
  assert.deepEqual(globalStatus.mcpConfigExample.mcpServers.idid, {
    command: 'idid',
    args: ['mcp', '--db', '/home/user/.idid/idid.db'],
  });
  assert.equal(
    npxStatus.mcpInstallCommand,
    'npx -y add-mcp "npx -y useidid mcp" --args --db --args "/home/user/.idid/idid.db" -n idid -g',
  );
  assert.equal(
    globalStatus.mcpInstallCommand,
    'npx -y add-mcp "idid mcp" --args --db --args "/home/user/.idid/idid.db" -n idid -g',
  );
  const defaultDbGlobalStatus = sourcesStatus(db, {
    configPath: join(dir, 'config.json'),
    config: { hosts: null, privacy: [] },
    dbPath: join(homedir(), '.idid', 'idid.db'),
    repoDir: '/usr/local/lib/node_modules/useidid',
  });
  assert.equal(defaultDbGlobalStatus.mcpInstallCommand, 'npx -y add-mcp "idid mcp" -n idid -g');
  const defaultDbNpxStatus = sourcesStatus(db, {
    configPath: join(dir, 'config.json'),
    config: { hosts: null, privacy: [] },
    dbPath: join(homedir(), '.idid', 'idid.db'),
    repoDir: join(dir, '_npx', 'hash123', 'node_modules', 'useidid'),
  });
  assert.equal(defaultDbNpxStatus.mcpInstallCommand, 'npx -y add-mcp "npx -y useidid mcp" -n idid -g');
});
