import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { listPlugins, preparePluginRun, resolveReportKind } from '../src/core/plugins.ts';
import { stats } from '../src/core/stats.ts';
import { ADHOC_GROUP_ID, annualHighlights, dashboardOverview } from '../src/core/web.ts';
import { listInsights, setTopicLinks, upsertTopic, writeInsight, writeTopicProgress } from '../src/core/write.ts';
import { ingestSession } from '../src/ingest.ts';
import { openDatabase } from '../src/schema.ts';
import { createHttpServer } from '../src/server.ts';
import type { Agent, ParsedToolCall, ParsedTurn } from '../src/types.ts';

const REPO_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SKILLS_DIR = join(REPO_DIR, 'skills');

function addSession(
  db: DatabaseSync,
  opts: {
    id: string;
    agent?: Agent;
    host?: string;
    repoUrl?: string;
    cwd?: string;
    title?: string;
    turns: {
      id: string;
      startedAt: number;
      endedAt?: number | null;
      inputText?: string;
      conclusionText?: string;
      inputTokens?: number;
      outputTokens?: number;
      tools?: Partial<ParsedToolCall>[];
    }[];
  },
): void {
  const agent: Agent = opts.agent ?? 'claude-code';
  const turns: ParsedTurn[] = opts.turns.map((t, i) => ({
    nativeId: t.id,
    startedAt: t.startedAt,
    endedAt: t.endedAt === undefined ? t.startedAt + 120_000 : t.endedAt,
    initiator: 'human',
    initiatorRaw: 'typed',
    inputText: t.inputText ?? `Prompt ${i + 1}`,
    conclusionText: t.conclusionText ?? `Reply ${i + 1}`,
    commentaryText: null,
    status: 'completed',
    model: 'demo-model',
    inputTokens: t.inputTokens ?? 1000,
    outputTokens: t.outputTokens ?? 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 100,
    extra: null,
    toolCalls: (t.tools ?? []).map((tc, ci) => ({
      nativeId: `${t.id}-tc-${ci}`,
      name: tc.name ?? 'Edit',
      category: tc.category ?? 'file_edit',
      target: tc.target ?? 'src/index.ts',
      ok: tc.ok ?? true,
      startedAt: tc.startedAt ?? t.startedAt + 5_000,
      endedAt: tc.endedAt ?? t.startedAt + 15_000,
      approvedBy: tc.approvedBy ?? 'auto',
      outputBytes: tc.outputBytes ?? 120,
      errorText: null,
    })),
  }));

  ingestSession(db, {
    host: opts.host ?? 'local',
    parentId: null,
    repoUrl: opts.repoUrl ?? 'https://github.com/example/demo.git',
    statsOnly: false,
    session: {
      agent,
      nativeId: opts.id,
      kind: 'main',
      cwd: opts.cwd ?? '/Users/alice/work/demo',
      gitBranch: 'main',
      title: opts.title ?? `Session ${opts.id}`,
      extra: null,
      turns,
      history: turns.map((t) => t.nativeId),
    },
  });
}

test('resolveReportKind maps daily, weekly, monthly, and yearly (>180d or full year)', () => {
  assert.equal(resolveReportKind('2026-04-10', '2026-04-11'), 'daily');
  assert.equal(resolveReportKind('2026-04-01', '2026-04-08'), 'weekly');
  assert.equal(resolveReportKind('2026-04-01', '2026-05-01'), 'monthly');
  assert.equal(resolveReportKind('2026-01-01', '2026-06-30'), 'monthly'); // 180 days
  assert.equal(resolveReportKind('2026-01-01', '2026-07-01'), 'yearly'); // 181 days
  assert.equal(resolveReportKind('2026-01-01', '2027-01-01'), 'yearly'); // full calendar year
  assert.equal(resolveReportKind('2024-01-01', '2025-01-01'), 'yearly'); // leap year
});

test('computeReportPeriodRange and computeSteppedReportRange handle presets, multi-step offsets, and future clamping', async () => {
  const webApiModule = '../web/src/api.ts';
  const { computeReportPeriodRange, computeSteppedReportRange, mapPresetToGranularityOffset } = (await import(
    webApiModule,
  )) as {
    computeReportPeriodRange: (
      preset: string,
      opts?: { now?: number; customStart?: string; customEnd?: string },
    ) => { from: string; to: string; endInclusive: string; days: number; kind: string; valid: boolean };
    computeSteppedReportRange: (
      granularity: 'day' | 'week' | 'month' | 'year',
      offset?: number,
      opts?: { now?: number },
    ) => { from: string; to: string; endInclusive: string; days: number; kind: string; valid: boolean; year: number; month: number };
    mapPresetToGranularityOffset: (preset: string) => { granularity: string; offset: number };
  };

  const anchor = Date.UTC(2026, 6, 15, 12, 0, 0); // Wed 2026-07-15 UTC
  const thisYear = computeReportPeriodRange('this_year', { now: anchor });
  assert.equal(thisYear.valid, true);
  assert.equal(thisYear.from, '2026-01-01');
  assert.equal(thisYear.to, '2027-01-01');
  assert.equal(thisYear.endInclusive, '2026-12-31');
  assert.equal(thisYear.days, 365);
  assert.equal(thisYear.kind, 'yearly');

  const lastYear = computeReportPeriodRange('last_year', { now: anchor });
  assert.equal(lastYear.valid, true);
  assert.equal(lastYear.from, '2025-01-01');
  assert.equal(lastYear.to, '2026-01-01');
  assert.equal(lastYear.endInclusive, '2025-12-31');
  assert.equal(lastYear.days, 365);
  assert.equal(lastYear.kind, 'yearly');

  // Arbitrary stepped offsets & leap-year / cross-year boundaries
  const dayMinus3 = computeSteppedReportRange('day', -3, { now: anchor });
  assert.equal(dayMinus3.from, '2026-07-12');
  assert.equal(dayMinus3.days, 1);
  assert.equal(dayMinus3.kind, 'daily');

  const weekMinus2 = computeSteppedReportRange('week', -2, { now: anchor });
  assert.equal(weekMinus2.from, '2026-06-29');
  assert.equal(weekMinus2.endInclusive, '2026-07-05');
  assert.equal(weekMinus2.days, 7);
  assert.equal(weekMinus2.kind, 'weekly');

  const monthMinus14 = computeSteppedReportRange('month', -14, { now: anchor });
  assert.equal(monthMinus14.from, '2025-05-01');
  assert.equal(monthMinus14.endInclusive, '2025-05-31');
  assert.equal(monthMinus14.year, 2025);
  assert.equal(monthMinus14.month, 5);
  assert.equal(monthMinus14.kind, 'monthly');

  const yearMinus2 = computeSteppedReportRange('year', -2, { now: anchor });
  assert.equal(yearMinus2.from, '2024-01-01');
  assert.equal(yearMinus2.endInclusive, '2024-12-31');
  assert.equal(yearMinus2.days, 366); // leap year
  assert.equal(yearMinus2.kind, 'yearly');

  // Positive future offset clamps cleanly to 0
  const futureClamped = computeSteppedReportRange('day', 5, { now: anchor });
  assert.equal(futureClamped.from, '2026-07-15');

  // Legacy preset compatibility mapping
  assert.deepEqual(mapPresetToGranularityOffset('yesterday'), { granularity: 'day', offset: -1 });
  assert.deepEqual(mapPresetToGranularityOffset('last_week'), { granularity: 'week', offset: -1 });
  assert.deepEqual(mapPresetToGranularityOffset('this_month'), { granularity: 'month', offset: 0 });
  assert.deepEqual(mapPresetToGranularityOffset('last_year'), { granularity: 'year', offset: -1 });

  const customLong = computeReportPeriodRange('custom', {
    customStart: '2026-01-01',
    customEnd: '2026-08-01',
  });
  assert.equal(customLong.valid, true);
  assert.equal(customLong.kind, 'yearly');

  const customMonth = computeReportPeriodRange('custom', {
    customStart: '2026-01-01',
    customEnd: '2026-03-01',
  });
  assert.equal(customMonth.valid, true);
  assert.equal(customMonth.kind, 'monthly');
});

test('writeInsight accepts yearly and preparePluginRun injects scope-aware Layer-1 annual briefing', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  addSession(db, {
    id: 'work-s1',
    agent: 'claude-code',
    repoUrl: 'https://github.com/example/work-core.git',
    title: 'Shipped Core Engine',
    turns: [
      { id: 'w1', startedAt: Date.UTC(2026, 2, 10, 10, 0), endedAt: Date.UTC(2026, 2, 10, 10, 6), tools: [{}] },
      { id: 'w2', startedAt: Date.UTC(2026, 2, 10, 10, 8), endedAt: Date.UTC(2026, 2, 10, 10, 15), tools: [{}] },
    ],
  });
  addSession(db, {
    id: 'personal-s1',
    agent: 'codex',
    repoUrl: 'https://github.com/example/hobby-blog.git',
    title: 'Weekend Blog Redesign',
    turns: [
      { id: 'p1', startedAt: Date.UTC(2026, 5, 12, 14, 0), endedAt: Date.UTC(2026, 5, 12, 14, 4) },
      { id: 'p2', startedAt: Date.UTC(2026, 5, 12, 14, 7), endedAt: Date.UTC(2026, 5, 12, 14, 12) },
    ],
  });

  const workTopic = upsertTopic(db, { name: 'Core Platform', scope: 'work', source: 'user', engine: 'test' });
  const personalTopic = upsertTopic(db, { name: 'Side Blog', scope: 'personal', source: 'user', engine: 'test' });
  setTopicLinks(db, {
    sessions: [
      { sessionId: 'claude-code:work-s1', links: [{ topicId: workTopic.id, startTurnId: null, endTurnId: null, reason: 'work' }] },
      { sessionId: 'codex:personal-s1', links: [{ topicId: personalTopic.id, startTurnId: null, endTurnId: null, reason: 'personal' }] },
    ],
    source: 'user',
    engine: 'test',
  });
  writeTopicProgress(db, {
    topicId: workTopic.id,
    summary: 'Core engine reached production readiness.',
    nextStep: 'Roll out to remaining nodes.',
    milestones: [{ date: '2026-03-10', title: 'v1 launch', detail: 'Shipped engine', sessionId: 'claude-code:work-s1' }],
    source: 'model',
    engine: 'test',
    timezone: 'UTC',
  });

  const written = writeInsight(db, {
    kind: 'yearly',
    scope: 'work',
    periodStart: Date.UTC(2026, 0, 1),
    periodEnd: Date.UTC(2027, 0, 1),
    body: '# 2026 Annual Report\nShipped Core Engine.',
    basis: {
      spans: [{ sessionId: 'claude-code:work-s1', startTurnId: null, endTurnId: null }],
      stats: { timezone: 'UTC', presenceGapMinutes: 10 },
    },
    source: 'model',
    engine: 'test',
  });
  assert.ok(written.id);
  const listed = listInsights(db, { kind: 'yearly', scope: 'work' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.kind, 'yearly');

  const plugins = listPlugins({ skillsDir: SKILLS_DIR });
  const yearlyWorkRun = preparePluginRun(plugins, 'weekly-report', {
    from: '2026-01-01',
    to: '2027-01-01',
    db,
    timezone: 'UTC',
    lang: 'zh',
    scope: 'work',
    scopeConfig: { enabled: true, defaultScope: 'personal', rules: [] },
  });
  assert.ok(yearlyWorkRun.prompt.includes('kind: "yearly"'));
  assert.ok(yearlyWorkRun.prompt.includes('已预打包的年度事实简报'));
  assert.ok(yearlyWorkRun.prompt.includes('Core Platform'));
  assert.ok(yearlyWorkRun.prompt.includes('v1 launch'));
  assert.ok(yearlyWorkRun.prompt.includes('claude-code:work-s1'));
  assert.equal(yearlyWorkRun.prompt.includes('Side Blog'), false);
  assert.equal(yearlyWorkRun.prompt.includes('codex:personal-s1'), false);
  // De-AI-ified briefing: no workday conversion or persona title fluff
  assert.equal(yearlyWorkRun.prompt.includes('工作日'), false);
  assert.equal(yearlyWorkRun.prompt.includes('workdays'), false);
  assert.equal(yearlyWorkRun.prompt.includes('协作风格'), false);

  // Weekly report should NOT inject the Layer-1 annual briefing
  const weeklyRun = preparePluginRun(plugins, 'weekly-report', {
    from: '2026-03-08',
    to: '2026-03-15',
    db,
    timezone: 'UTC',
    lang: 'zh',
  });
  assert.ok(weeklyRun.prompt.includes('kind: "weekly"'));
  assert.equal(weeklyRun.prompt.includes('已预打包的年度事实简报'), false);
});

test('annualHighlights computes 12-month buckets, cross-month streak, peakDay, latestNight, scope isolation, and empty year', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  // 2025 historical session (so availableYears includes [2026, 2025])
  addSession(db, {
    id: 'y2025',
    repoUrl: 'https://github.com/example/legacy.git',
    turns: [{ id: 'old1', startedAt: Date.UTC(2025, 10, 5, 11, 0), endedAt: Date.UTC(2025, 10, 5, 11, 5) }],
  });

  // Cross-month 4-day streak in 2026: Jan 30, Jan 31, Feb 1, Feb 2
  addSession(db, {
    id: 's-jan30',
    agent: 'claude-code',
    host: 'mac',
    repoUrl: 'https://github.com/example/alpha.git',
    turns: [
      { id: 'j30-1', startedAt: Date.UTC(2026, 0, 30, 10, 0), endedAt: Date.UTC(2026, 0, 30, 10, 2), tools: [{}] },
      { id: 'j30-2', startedAt: Date.UTC(2026, 0, 30, 10, 5), endedAt: Date.UTC(2026, 0, 30, 10, 8), tools: [{}] },
    ],
  });
  addSession(db, {
    id: 's-jan31',
    agent: 'claude-code',
    host: 'mac',
    repoUrl: 'https://github.com/example/alpha.git',
    turns: [
      { id: 'j31-1', startedAt: Date.UTC(2026, 0, 31, 14, 0), endedAt: Date.UTC(2026, 0, 31, 14, 3), tools: [{}] },
      { id: 'j31-2', startedAt: Date.UTC(2026, 0, 31, 14, 9), endedAt: Date.UTC(2026, 0, 31, 14, 15), tools: [{}] },
    ],
  });
  // Feb 1 is peak day with 2 sessions & 30m focus
  addSession(db, {
    id: 's-feb1-a',
    agent: 'codex',
    host: 'linux-vm',
    repoUrl: 'https://github.com/example/beta.git',
    turns: [
      { id: 'f1-1', startedAt: Date.UTC(2026, 1, 1, 10, 0), endedAt: Date.UTC(2026, 1, 1, 10, 4), tools: [{}] },
      { id: 'f1-2', startedAt: Date.UTC(2026, 1, 1, 10, 8), endedAt: Date.UTC(2026, 1, 1, 10, 12), tools: [{}] },
      { id: 'f1-3', startedAt: Date.UTC(2026, 1, 1, 10, 16), endedAt: Date.UTC(2026, 1, 1, 10, 20), tools: [{}] },
    ],
  });
  addSession(db, {
    id: 's-feb1-b',
    agent: 'claude-code',
    host: 'mac',
    repoUrl: 'https://github.com/example/beta.git',
    turns: [
      { id: 'f1-4', startedAt: Date.UTC(2026, 1, 1, 10, 22), endedAt: Date.UTC(2026, 1, 1, 10, 28), tools: [{}] },
      { id: 'f1-5', startedAt: Date.UTC(2026, 1, 1, 10, 30), endedAt: Date.UTC(2026, 1, 1, 10, 35), tools: [{}] },
    ],
  });
  // Feb 2 has late night 03:42 UTC
  addSession(db, {
    id: 's-feb2',
    agent: 'antigravity',
    host: 'mac',
    repoUrl: 'https://github.com/example/gamma.git',
    turns: [
      { id: 'f2-1', startedAt: Date.UTC(2026, 1, 2, 3, 40), endedAt: Date.UTC(2026, 1, 2, 3, 42) },
    ],
  });

  const res2026 = annualHighlights(db, {
    year: 2026,
    timezone: 'UTC',
    presenceGapMinutes: 10,
    groupBy: 'repo',
    now: Date.UTC(2026, 6, 1),
  });
  assert.equal(res2026.year, 2026);
  assert.deepEqual(res2026.availableYears, [2026, 2025]);
  assert.equal(res2026.byMonth.length, 12);
  assert.equal(res2026.sessions, 5);
  assert.equal(res2026.activeDays, 4);
  assert.equal(res2026.activeHosts, 2);
  assert.equal(res2026.longestStreakDays, 4);
  assert.equal(res2026.peakDay?.date, '2026-02-01');
  assert.equal(res2026.peakDay?.sessions, 2);
  assert.equal(res2026.peakMonth?.month, 2);
  assert.deepEqual(res2026.latestNight, { date: '2026-02-02', time: '03:42', minutesAfterMidnight: 222 });
  assert.ok(res2026.totalTokens > 0);
  assert.equal(res2026.byMonth[0]?.sessions, 2);
  assert.equal(res2026.byMonth[1]?.sessions, 3);

  // Scope isolation: only mac host marked work -> excludes linux-vm session
  const workOnly = annualHighlights(db, {
    year: 2026,
    timezone: 'UTC',
    scope: 'work',
    scopeConfig: { enabled: true, defaultScope: 'personal', rules: [{ scope: 'work', host: 'mac' }] },
  });
  assert.equal(workOnly.sessions, 4);
  assert.equal(workOnly.activeHosts, 1);

  // Empty year returns zeroed clean metrics with zero crashes
  const emptyYear = annualHighlights(db, { year: 2021, timezone: 'UTC' });
  assert.equal(emptyYear.year, 2021);
  assert.equal(emptyYear.sessions, 0);
  assert.equal(emptyYear.activeDays, 0);
  assert.equal(emptyYear.activeHosts, 0);
  assert.equal(emptyYear.longestStreakDays, 0);
  assert.equal(emptyYear.peakDay, null);
  assert.equal(emptyYear.peakMonth, null);
  assert.equal(emptyYear.latestNight, null);
  assert.equal(emptyYear.byMonth.length, 12);
  assert.equal(emptyYear.persona.id, 'steady_shipper');
});

test('annualHighlights deterministically classifies all 6 persona archetypes and zero-late-night null', (t) => {
  // 1. Midnight Architect (>= 20% human inputs in 00:00–05:00)
  const db1 = openDatabase(':memory:');
  t.after(() => db1.close());
  addSession(db1, {
    id: 'm1',
    turns: [
      { id: 't1', startedAt: Date.UTC(2026, 3, 1, 1, 30), endedAt: Date.UTC(2026, 3, 1, 1, 35), tools: [{}] },
      { id: 't2', startedAt: Date.UTC(2026, 3, 1, 14, 0), endedAt: Date.UTC(2026, 3, 1, 14, 5), tools: [{}] },
    ],
  });
  const r1 = annualHighlights(db1, { year: 2026, timezone: 'UTC' });
  assert.equal(r1.persona.id, 'midnight_architect');
  assert.equal(r1.latestNight?.time, '01:35');

  // 2. Early-Bird Builder (>= 28% in 06:00–10:00, < 20% late night -> latestNight null)
  const db2 = openDatabase(':memory:');
  t.after(() => db2.close());
  addSession(db2, {
    id: 'e1',
    turns: [
      { id: 't1', startedAt: Date.UTC(2026, 3, 2, 7, 15), endedAt: Date.UTC(2026, 3, 2, 7, 18), tools: [{}] },
      { id: 't2', startedAt: Date.UTC(2026, 3, 2, 15, 0), endedAt: Date.UTC(2026, 3, 2, 15, 4), tools: [{}] },
    ],
  });
  const r2 = annualHighlights(db2, { year: 2026, timezone: 'UTC' });
  assert.equal(r2.persona.id, 'early_bird_builder');
  assert.equal(r2.latestNight, null);

  // 3. Deep Thinker (>= 55% pure Q&A sessions, daytime 11:00–16:00)
  const db3 = openDatabase(':memory:');
  t.after(() => db3.close());
  addSession(db3, {
    id: 'd1',
    turns: [{ id: 't1', startedAt: Date.UTC(2026, 3, 3, 13, 0), endedAt: Date.UTC(2026, 3, 3, 13, 3) }],
  });
  addSession(db3, {
    id: 'd2',
    turns: [{ id: 't2', startedAt: Date.UTC(2026, 3, 4, 15, 0), endedAt: Date.UTC(2026, 3, 4, 15, 3) }],
  });
  const r3 = annualHighlights(db3, { year: 2026, timezone: 'UTC' });
  assert.equal(r3.persona.id, 'deep_thinker');
  assert.equal(r3.latestNight, null);

  // 4. Multi-Agent Conductor (>= 3 active agents, top share < 70%, all with file_edit so not deep_thinker)
  const db4 = openDatabase(':memory:');
  t.after(() => db4.close());
  (['claude-code', 'codex', 'antigravity'] as const).forEach((agent, idx) => {
    addSession(db4, {
      id: `ma-${idx}`,
      agent,
      turns: [
        { id: `t1-${idx}`, startedAt: Date.UTC(2026, 3, 5 + idx, 14, 0), endedAt: Date.UTC(2026, 3, 5 + idx, 14, 2), tools: [{}] },
        { id: `t2-${idx}`, startedAt: Date.UTC(2026, 3, 5 + idx, 14, 5), endedAt: Date.UTC(2026, 3, 5 + idx, 14, 7), tools: [{}] },
      ],
    });
  });
  const r4 = annualHighlights(db4, { year: 2026, timezone: 'UTC' });
  assert.equal(r4.persona.id, 'multi_agent_conductor');

  // 5. Parallel Multiplier (agentTimeMs / focusTimeMs >= 2.2)
  const db5 = openDatabase(':memory:');
  t.after(() => db5.close());
  addSession(db5, {
    id: 'pm-1',
    turns: [
      { id: 't1', startedAt: Date.UTC(2026, 3, 10, 14, 0), endedAt: Date.UTC(2026, 3, 10, 14, 9), tools: [{}] },
      { id: 't2', startedAt: Date.UTC(2026, 3, 10, 14, 2), endedAt: Date.UTC(2026, 3, 10, 14, 11), tools: [{}] },
    ],
  });
  const r5 = annualHighlights(db5, { year: 2026, timezone: 'UTC' });
  assert.equal(r5.persona.id, 'parallel_multiplier');

  // 6. Steady Shipper (fallback)
  const db6 = openDatabase(':memory:');
  t.after(() => db6.close());
  addSession(db6, {
    id: 'ss-1',
    turns: [
      { id: 't1', startedAt: Date.UTC(2026, 3, 11, 14, 0), endedAt: Date.UTC(2026, 3, 11, 14, 1), tools: [{}] },
      { id: 't2', startedAt: Date.UTC(2026, 3, 11, 14, 8), endedAt: Date.UTC(2026, 3, 11, 14, 9), tools: [{}] },
    ],
  });
  const r6 = annualHighlights(db6, { year: 2026, timezone: 'UTC' });
  assert.equal(r6.persona.id, 'steady_shipper');
});

test('GET /api/annual-summary serves structured annual highlights over HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-annual-http-'));
  const dbPath = join(dir, 'idid.db');
  const db = openDatabase(dbPath);
  let server: ReturnType<typeof createHttpServer>['server'] | null = null;

  t.after(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  addSession(db, {
    id: 'http-1',
    repoUrl: 'https://github.com/example/rocket.git',
    turns: [
      { id: 'h1', startedAt: Date.UTC(2026, 4, 15, 13, 0), endedAt: Date.UTC(2026, 4, 15, 13, 5), tools: [{}] },
      { id: 'h2', startedAt: Date.UTC(2026, 4, 15, 13, 8), endedAt: Date.UTC(2026, 4, 15, 13, 12), tools: [{}] },
    ],
  });

  const created = createHttpServer({ db, dbPath, timezone: 'UTC' });
  server = created.server;
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const res = await fetch(`http://127.0.0.1:${port}/api/annual-summary?year=2026&tz=UTC&gap=10&groupBy=repo`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    year: number;
    sessions: number;
    activeDays: number;
    byMonth: { month: number; sessions: number }[];
    persona: { id: string };
    topGroups: { name: string }[];
  };
  assert.equal(body.year, 2026);
  assert.equal(body.sessions, 1);
  assert.equal(body.activeDays, 1);
  assert.equal(body.byMonth.length, 12);
  assert.equal(body.byMonth[4]?.sessions, 1);
  assert.ok(body.persona.id);
  assert.equal(body.topGroups.length, 1);
  assert.equal((body as Record<string, unknown>).overview, undefined, 'overview must be omitted unless includeOverview=1');

  // Verify includeOverview=1 embeds the exact same compact overview and keeps cache keys isolated
  const resWithOv = await fetch(
    `http://127.0.0.1:${port}/api/annual-summary?year=2026&tz=UTC&gap=10&groupBy=repo&includeOverview=1`,
  );
  assert.equal(resWithOv.status, 200);
  const bodyWithOv = (await resWithOv.json()) as {
    from: number;
    to: number;
    overview?: Record<string, unknown>;
  };
  assert.ok(bodyWithOv.overview, 'includeOverview=1 must attach overview');
  const directOvRes = await fetch(
    `http://127.0.0.1:${port}/api/overview?from=${bodyWithOv.from}&to=${bodyWithOv.to}&tz=UTC&gap=10&groupBy=repo&compact=1`,
  );
  assert.equal(directOvRes.status, 200);
  const directOv = (await directOvRes.json()) as Record<string, unknown>;
  assert.deepEqual(bodyWithOv.overview, directOv);

  const badRes = await fetch(`http://127.0.0.1:${port}/api/annual-summary?year=1800`);
  assert.equal(badRes.status, 400);
});

test('stats({ sessionIds }) preserves global cross-session focus gaps and dashboardOverview pending/adhoc split sums to unlinked total', () => {
  const db = openDatabase(':memory:');
  try {
    const t0 = Date.UTC(2026, 6, 1, 9, 0, 0);
    const MIN = 60_000;
    // Interleaved actions: p1@0m, a1@4m, p1@8m, a2@11m, a3@15m (all gaps <= 10m)
    const p1 = 'claude-code:pend-1';
    const a1 = 'claude-code:adhoc-1';
    const a2 = 'claude-code:adhoc-2';
    const a3 = 'claude-code:adhoc-3';
    addSession(db, {
      id: 'pend-1',
      agent: 'claude-code',
      turns: [
        { id: 'p1-t1', startedAt: t0, endedAt: t0 + 1 * MIN, tools: [{ ok: true }] },
        { id: 'p1-t2', startedAt: t0 + 8 * MIN, endedAt: t0 + 9 * MIN, tools: [{ ok: true }] },
      ],
    });
    addSession(db, {
      id: 'adhoc-1',
      agent: 'claude-code',
      turns: [{ id: 'a1-t1', startedAt: t0 + 4 * MIN, endedAt: t0 + 5 * MIN, tools: [{ ok: true }] }],
    });
    addSession(db, {
      id: 'adhoc-2',
      agent: 'claude-code',
      turns: [{ id: 'a2-t1', startedAt: t0 + 11 * MIN, endedAt: t0 + 12 * MIN, tools: [{ ok: true }] }],
    });
    addSession(db, {
      id: 'adhoc-3',
      agent: 'claude-code',
      turns: [{ id: 'a3-t1', startedAt: t0 + 15 * MIN, endedAt: t0 + 16 * MIN, tools: [{ ok: true }] }],
    });
    // Mark a1, a2, a3 as reviewed-and-skipped (adhoc), leaving p1 as pending
    setTopicLinks(db, {
      sessions: [
        { sessionId: a1, links: [] },
        { sessionId: a2, links: [] },
        { sessionId: a3, links: [] },
      ],
      source: 'model',
      engine: 'mcp:test',
    });

    const from = t0 - MIN;
    const to = t0 + 30 * MIN;
    // With global timeline, p1@8m follows a1@4m -> focus = 4m (NOT 8m from p1@0m!)
    const p1Only = stats(db, { from, to, timezone: 'UTC', presenceGapMinutes: 10, sessionIds: [p1] });
    assert.equal(p1Only.focus.timeMs, 4 * MIN);
    assert.equal(p1Only.turns, 2);
    assert.equal(p1Only.toolCalls.total, 2);

    // Empty sessionIds short-circuits cleanly to zeros
    const empty = stats(db, { from, to, timezone: 'UTC', presenceGapMinutes: 10, sessionIds: [] });
    assert.equal(empty.focus.timeMs, 0);
    assert.equal(empty.agent.timeMs, 0);
    assert.equal(empty.turns, 0);
    assert.equal(empty.toolCalls.total, 0);

    // dashboardOverview split (pending < adhoc): pending + adhoc === unlinked total bucket
    const assertSplitMatchesTotal = () => {
      const full = stats(db, { from, to, timezone: 'UTC', presenceGapMinutes: 10 });
      const unlinkedTotal = full.byTopic.find((x) => x.topicId === null)!;
      assert.ok(unlinkedTotal);
      const ov = dashboardOverview(db, { from, to, timezone: 'UTC', presenceGapMinutes: 10, groupBy: 'topic', compact: true });
      const pendingGroup = ov.groups.find((g) => g.id === null)!;
      const adhocGroup = ov.groups.find((g) => g.id === ADHOC_GROUP_ID)!;
      assert.ok(pendingGroup && adhocGroup);
      assert.equal(pendingGroup.focusTimeMs + adhocGroup.focusTimeMs, unlinkedTotal.focusTimeMs);
      assert.equal(pendingGroup.agentTimeMs + adhocGroup.agentTimeMs, unlinkedTotal.agentTimeMs);
      assert.equal(pendingGroup.turns + adhocGroup.turns, unlinkedTotal.turns);
      assert.equal(pendingGroup.humanInputs + adhocGroup.humanInputs, unlinkedTotal.humanInputs);
    };
    assertSplitMatchesTotal();

    // Add 3 more pending sessions so pending (4) > adhoc (3) and verify the opposite subtraction branch
    for (let i = 2; i <= 4; i += 1) {
      addSession(db, {
        id: `pend-${i}`,
        turns: [{ id: `p${i}-t1`, startedAt: t0 + (16 + i) * MIN, endedAt: t0 + (17 + i) * MIN }],
      });
    }
    assertSplitMatchesTotal();
  } finally {
    db.close();
  }
});
