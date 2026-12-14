import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadConfig, parseConfig, saveConfig } from '../src/config.ts';
import type { ScopeConfig } from '../src/config.ts';
import { buildInsightBriefing } from '../src/core/insight-briefing.ts';
import { preparePluginRun } from '../src/core/plugins.ts';
import type { PromptPlugin } from '../src/core/plugins.ts';
import { humanInputs, overview } from '../src/core/read.ts';
import { stats } from '../src/core/stats.ts';
import {
  calendarView,
  dashboardOverview,
  heatmapStats,
  searchMemory,
  sourcesStatus,
  todayPulse,
  topicDetail,
  topicTree,
  unclassifiedSessions,
} from '../src/core/web.ts';
import {
  listInsights,
  setSessionIgnored,
  setSessionManualScope,
  setTopicLinks,
  undoRun,
  upsertTopic,
  writeInsight,
} from '../src/core/write.ts';
import { createMcpServer } from '../src/mcp.ts';
import { openDatabase } from '../src/schema.ts';
import { createScopeResolver } from '../src/scope.ts';
import { createHttpServer } from '../src/server.ts';
import { call, ms, seed, turn } from './helpers.ts';

const DAY = 86_400;

test('4-tier scope resolution priority, ancestor inheritance, anti-leak personal win, and Windows paths', () => {
  const db = openDatabase(':memory:');
  try {
    // Seed sessions across different hosts, repos, and cwds
    const sHost = seed(db, 's-host', [turn('h1', 100, 160)], {
      host: 'work-vm',
      cwd: '/srv/app',
    });
    const sCwdDeep = seed(db, 's-cwd-deep', [turn('c1', 200, 260)], {
      host: 'work-vm',
      cwd: '/srv/app/personal-tool/sub',
    });
    const sWin = seed(db, 's-win', [turn('w1', 300, 360)], {
      host: 'win-box',
      cwd: 'C:\\Work\\SideProject\\src',
    });
    const sTopicMixed = seed(db, 's-mixed', [turn('m1', 400, 460)], {
      host: 'work-vm',
      cwd: '/srv/app',
    });
    const sManual = seed(db, 's-manual', [turn('u1', 500, 560)], {
      host: 'work-vm',
      cwd: '/srv/app',
    });
    const sUnmatched = seed(db, 's-unmatched', [turn('x1', 600, 660)], {
      host: 'laptop',
      cwd: '/tmp/scratch',
    });
    const sSub = seed(db, 's-sub', [turn('sub1', 510, 530)], {
      host: 'work-vm',
      cwd: '/srv/app',
      kind: 'subagent',
      parentId: sManual,
    });

    // Empty config + no tags => hasScopeConfig is false (auto-hide switcher)
    const emptyResolver = createScopeResolver(db);
    assert.equal(emptyResolver.hasScopeConfig, false);
    assert.equal(emptyResolver.resolveSession(sHost).scope, null);
    assert.equal(emptyResolver.resolveSession(sHost).origin, 'none');

    // Topics: workParent -> workChild (inherits work), personalTopic (personal)
    const workParent = upsertTopic(db, { name: 'Core Work', scope: 'work', source: 'user' });
    const workChild = upsertTopic(db, { name: 'API Module', parentId: workParent.id, source: 'user' });
    const personalTopic = upsertTopic(db, { name: 'Weekend OSS', scope: 'personal', source: 'user' });

    // Even without config rules, a single topic scope flips hasScopeConfig to true
    // AND binary no-black-hole guarantee falls unmatched sessions back to 'personal' (never null).
    const topicOnlyResolver = createScopeResolver(db);
    assert.equal(topicOnlyResolver.hasScopeConfig, true);
    assert.deepEqual(topicOnlyResolver.resolveTopic(workChild.id), {
      ownScope: null,
      effectiveScope: 'work',
      inheritedFrom: 'Core Work',
    });
    const unmatchedFallback = topicOnlyResolver.resolveSession(sUnmatched);
    assert.equal(unmatchedFallback.scope, 'personal');
    assert.equal(unmatchedFallback.origin, 'default');
    const topicOnlyWork = topicOnlyResolver.matchingSessionIdSet('work')!;
    const topicOnlyPersonal = topicOnlyResolver.matchingSessionIdSet('personal')!;
    assert.equal(topicOnlyWork.size + topicOnlyPersonal.size, 7);

    // Link sTopicMixed to BOTH workChild and personalTopic => personal MUST win to prevent leaks
    setTopicLinks(db, {
      sessions: [
        {
          sessionId: sTopicMixed,
          links: [{ topicId: workChild.id }, { topicId: personalTopic.id }],
        },
        {
          sessionId: sManual,
          links: [{ topicId: personalTopic.id }],
        },
      ],
      source: 'user',
      engine: 'test',
    });

    // Manual override on sManual beats personalTopic
    setSessionManualScope(db, sManual, 'work');

    const scopeConfig: ScopeConfig = {
      defaultScope: 'work',
      rules: [
        { host: 'work-vm', scope: 'work' },
        { cwd: '/srv/app', scope: 'work' },
        { cwd: '/srv/app/personal-tool', scope: 'personal' },
        { cwd: 'c:/work/sideproject', scope: 'personal' },
      ],
    };

    const resolver = createScopeResolver(db, scopeConfig);
    assert.equal(resolver.hasScopeConfig, true);

    // 1. Manual override wins over personal topic & rules
    const rManual = resolver.resolveSession(sManual);
    assert.equal(rManual.scope, 'work');
    assert.equal(rManual.origin, 'manual');

    // Subagent inherits parent's resolved scope
    const rSub = resolver.resolveSession(sSub);
    assert.equal(rSub.scope, 'work');

    // 2. Topic beats rules; personal beats work when linked to both
    const rMixed = resolver.resolveSession(sTopicMixed);
    assert.equal(rMixed.scope, 'personal');
    assert.equal(rMixed.origin, 'topic');
    assert.equal(rMixed.reason, 'Weekend OSS');

    // 3. Longest cwd prefix wins over shorter cwd prefix and host rule
    const rDeep = resolver.resolveSession(sCwdDeep);
    assert.equal(rDeep.scope, 'personal');
    assert.equal(rDeep.origin, 'rule_cwd');

    // Cross-platform Windows drive path matches case-insensitively
    const rWin = resolver.resolveSession(sWin);
    assert.equal(rWin.scope, 'personal');
    assert.equal(rWin.origin, 'rule_cwd');

    // Host/cwd match => work
    const rHost = resolver.resolveSession(sHost);
    assert.equal(rHost.scope, 'work');
    assert.equal(rHost.origin, 'rule_cwd');

    // 4. Unmatched falls back to defaultScope
    const rUnmatched = resolver.resolveSession(sUnmatched);
    assert.equal(rUnmatched.scope, 'work');
    assert.equal(rUnmatched.origin, 'default');

    // Matching sets are disjoint and cover all sessions when defaultScope is set
    const workSet = resolver.matchingSessionIdSet('work')!;
    const personalSet = resolver.matchingSessionIdSet('personal')!;
    assert.ok(workSet.has(sManual));
    assert.ok(workSet.has(sSub));
    assert.ok(workSet.has(sHost));
    assert.ok(workSet.has(sUnmatched));
    assert.ok(!workSet.has(sTopicMixed));
    assert.ok(!workSet.has(sCwdDeep));
    assert.ok(!workSet.has(sWin));

    assert.ok(personalSet.has(sTopicMixed));
    assert.ok(personalSet.has(sCwdDeep));
    assert.ok(personalSet.has(sWin));
    assert.ok(!personalSet.has(sManual));
  } finally {
    db.close();
  }
});

test('openDatabase idempotently migrates legacy DB missing scope and ignore columns', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-scope-mig-'));
  const dbPath = join(dir, 'legacy.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Start from a full v1 DB, insert rows, then drop the newly added scope & ignore columns to simulate a v0.2.1 DB
  const setup = openDatabase(dbPath);
  setup.exec(`
    INSERT INTO sessions (id, agent, native_id, host, kind) VALUES ('claude-code:s-old', 'claude-code', 's-old', 'local', 'main');
    INSERT INTO topics (id, name, status, source, created_at) VALUES ('t-old', 'Legacy Topic', 'active', 'user', 1000);
    INSERT INTO insights (id, kind, period_start, period_end, body, basis, source, created_at)
      VALUES ('i-old', 'weekly', 1000, 2000, 'Old report', '{}', 'model', 1500);
    DROP INDEX IF EXISTS sessions_ignored;
    ALTER TABLE sessions DROP COLUMN manual_scope;
    ALTER TABLE sessions DROP COLUMN ignored;
    ALTER TABLE sessions DROP COLUMN ignored_source;
    ALTER TABLE sessions DROP COLUMN ignored_at;
    ALTER TABLE sessions DROP COLUMN ignored_run_id;
    ALTER TABLE topics DROP COLUMN scope;
    ALTER TABLE insights DROP COLUMN scope;
  `);
  setup.close();

  const migrated = openDatabase(dbPath);
  try {
    const sessCols = (migrated.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name);
    const topicCols = (migrated.prepare('PRAGMA table_info(topics)').all() as { name: string }[]).map((c) => c.name);
    const insightCols = (migrated.prepare('PRAGMA table_info(insights)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(sessCols.includes('manual_scope'));
    assert.ok(sessCols.includes('ignored'));
    assert.ok(sessCols.includes('ignored_source'));
    assert.ok(sessCols.includes('ignored_at'));
    assert.ok(sessCols.includes('ignored_run_id'));
    assert.ok(topicCols.includes('scope'));
    assert.ok(insightCols.includes('scope'));

    const oldSess = migrated.prepare("SELECT ignored FROM sessions WHERE id = 'claude-code:s-old'").get() as {
      ignored: number;
    };
    assert.equal(oldSess.ignored, 0);
    const oldInsight = migrated.prepare("SELECT scope FROM insights WHERE id = 'i-old'").get() as { scope: string };
    assert.equal(oldInsight.scope, 'all');
  } finally {
    migrated.close();
  }
});

test('config.json parses, validates, and roundtrips scope configuration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-scope-cfg-'));
  const cfgPath = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfg = parseConfig({
    scope: {
      defaultScope: 'work',
      rules: [
        { host: 'personal-mac', scope: 'personal' },
        { repoUrl: 'https://github.com/example/hobby', scope: 'personal' },
        { cwd: '/home/dev/side', scope: 'personal' },
      ],
    },
  });
  saveConfig(cfgPath, cfg);
  const reloaded = loadConfig(cfgPath);
  assert.deepEqual(reloaded.scope, cfg.scope);

  assert.throws(() => parseConfig({ scope: { defaultScope: 'company' } }), /defaultScope/);
  assert.throws(() => parseConfig({ scope: { enabled: 'yes' } }), /enabled/);
  assert.throws(() => parseConfig({ scope: { rules: [{ host: 'x', scope: 'team' }] } }), /scope/);
  assert.throws(() => parseConfig({ scope: { rules: [{ scope: 'work' }] } }), /exactly one/);

  // Explicit enabled=true persists even with no rules and defaultScope='none'
  const enabledOnly = parseConfig({ scope: { enabled: true } });
  saveConfig(cfgPath, enabledOnly);
  const reloadedEnabled = loadConfig(cfgPath);
  assert.deepEqual(reloadedEnabled.scope, { enabled: true, defaultScope: 'none', rules: [] });

  // Explicit enabled=false preserves saved rules and defaultScope
  const disabledWithRules = parseConfig({
    scope: { enabled: false, defaultScope: 'work', rules: [{ host: 'home-mac', scope: 'personal' }] },
  });
  saveConfig(cfgPath, disabledWithRules);
  const reloadedDisabled = loadConfig(cfgPath);
  assert.deepEqual(reloadedDisabled.scope, {
    enabled: false,
    defaultScope: 'work',
    rules: [{ host: 'home-mac', scope: 'personal' }],
  });
});

test('explicit scope.enabled toggle, legacy auto-enable compatibility, and AI prompt injection without rules', () => {
  const db = openDatabase(':memory:');
  try {
    const s1 = seed(db, 'toggle-1', [turn('tt1', 100, 160)], { host: 'mac', cwd: '/home/dev/app', title: 'App Work' });

    // 1. Fresh DB + empty config => disabled
    assert.equal(createScopeResolver(db).hasScopeConfig, false);

    // 2. Explicit enabled: true with ZERO rules & defaultScope: 'none' => active
    const enabledEmpty: ScopeConfig = { enabled: true, defaultScope: 'none', rules: [] };
    assert.equal(createScopeResolver(db, enabledEmpty).hasScopeConfig, true);

    // 3. AI prompts inject automatic scope inference & backfill even with zero rules
    const mockPlugins: PromptPlugin[] = [
      { id: 'auto-classify', name: 'auto-classify', description: 'classify', readMode: 'overview', source: 'builtin', path: 'skills/auto-classify/SKILL.md', body: 'Classify sessions.' },
      { id: 'topic-consolidate', name: 'topic-consolidate', description: 'consolidate', readMode: 'overview', source: 'builtin', path: 'skills/topic-consolidate/SKILL.md', body: 'Consolidate topics.' },
    ];
    const classifyZh = preparePluginRun(mockPlugins, 'auto-classify', { db, scopeConfig: enabledEmpty, lang: 'zh' });
    assert.match(classifyZh.prompt, /每个子事情必须逐个标清 work 或 personal/);
    assert.match(classifyZh.prompt, /links: \[\]/);
    assert.match(classifyZh.prompt, /ignore: true/);
    assert.match(classifyZh.prompt, /source === "user"/);
    const classifyEn = preparePluginRun(mockPlugins, 'auto-classify', { db, scopeConfig: enabledEmpty, lang: 'en' });
    assert.match(classifyEn.prompt, /every child topic under it must be explicitly tagged/);
    assert.match(classifyEn.prompt, /links: \[\]/);
    assert.match(classifyEn.prompt, /ignore: true/);
    assert.match(classifyEn.prompt, /source === "user"/);

    const consolidateZh = preparePluginRun(mockPlugins, 'topic-consolidate', { db, scopeConfig: enabledEmpty, lang: 'zh' });
    assert.match(consolidateZh.prompt, /批量补标 scope/);
    assert.match(consolidateZh.prompt, /每个子事情都必须明确标上 work 或 personal/);
    assert.match(consolidateZh.prompt, /拆开归位/);
    const consolidateEn = preparePluginRun(mockPlugins, 'topic-consolidate', { db, scopeConfig: enabledEmpty, lang: 'en' });
    assert.match(consolidateEn.prompt, /eliminate unscoped leaf topics/);
    assert.match(consolidateEn.prompt, /every child topic under them must be explicitly tagged/);
    assert.match(consolidateEn.prompt, /Split mixed work\/personal/i);

    // 4. Legacy DB with topic scope / manual override & omitted enabled => auto-enabled
    upsertTopic(db, { name: 'Legacy Work', scope: 'work', source: 'user' });
    setSessionManualScope(db, s1, 'personal');
    assert.equal(createScopeResolver(db).hasScopeConfig, true);

    // 5. Explicit enabled: false overrides legacy rules/tags cleanly without deleting them, and suppresses AI prompts
    const disabledCfg: ScopeConfig = {
      enabled: false,
      defaultScope: 'work',
      rules: [{ host: 'mac', scope: 'personal' }],
    };
    assert.equal(createScopeResolver(db, disabledCfg).hasScopeConfig, false);
    const classifyOff = preparePluginRun(mockPlugins, 'auto-classify', { db, scopeConfig: disabledCfg, lang: 'zh' });
    assert.doesNotMatch(classifyOff.prompt, /工作 \/ 个人/);
    const consolidateOff = preparePluginRun(mockPlugins, 'topic-consolidate', { db, scopeConfig: disabledCfg, lang: 'zh' });
    assert.doesNotMatch(consolidateOff.prompt, /工作 \/ 个人/);
  } finally {
    db.close();
  }
});

test('core queries, briefing, and independent per-scope insights isolate work and personal sessions', () => {
  const db = openDatabase(':memory:');
  try {
    const sWork = seed(
      db,
      'work-1',
      [
        turn('wt1', 5 * DAY + 3600, 5 * DAY + 3900, {
          inputText: 'fix billing webhook retry',
          conclusionText: 'patched webhook handler',
          toolCalls: [call('wc1', 'file_edit', { target: '/work/billing/hook.ts' })],
        }),
      ],
      { host: 'work-host', cwd: '/work/billing', title: 'Billing Webhook Fix', agent: 'codex' },
    );
    const sPersonal = seed(
      db,
      'personal-1',
      [
        turn('pt1', 5 * DAY + 7200, 5 * DAY + 7500, {
          inputText: 'plan weekend hiking recipe',
          conclusionText: 'packed trail checklist',
        }),
      ],
      { host: 'home-mac', cwd: '/home/me/hiking', title: 'Weekend Hiking Plan', agent: 'claude-code' },
    );

    const tWork = upsertTopic(db, { name: 'Billing Service', scope: 'work', source: 'user' });
    const tPersonal = upsertTopic(db, { name: 'Personal Life', scope: 'personal', source: 'user' });
    setTopicLinks(db, {
      sessions: [
        { sessionId: sWork, links: [{ topicId: tWork.id }] },
        { sessionId: sPersonal, links: [{ topicId: tPersonal.id }] },
      ],
      source: 'user',
      engine: 'test',
    });

    const scopeConfig: ScopeConfig = {
      defaultScope: 'none',
      rules: [
        { host: 'work-host', scope: 'work' },
        { host: 'home-mac', scope: 'personal' },
      ],
    };
    const resolver = createScopeResolver(db, scopeConfig);

    // stats filtering
    const workStats = stats(db, {
      from: ms(5 * DAY),
      to: ms(6 * DAY),
      timezone: 'UTC',
      sessionIds: resolver.matchingSessionIds('work'),
    });
    assert.equal(workStats.sessions.main, 1);
    assert.equal(workStats.turns, 1);
    assert.deepEqual(
      workStats.byAgent.map((a) => a.agent),
      ['codex'],
    );

    // dashboardOverview, todayPulse, calendarView, topicTree, topicDetail, searchMemory, heatmapStats
    const workOv = dashboardOverview(db, {
      from: ms(5 * DAY),
      to: ms(6 * DAY),
      timezone: 'UTC',
      scope: 'work',
      scopeConfig,
    });
    assert.equal(workOv.validSessions, 1);
    assert.equal(workOv.groups.some((g) => g.name === 'Personal Life'), false);

    const workPulse = todayPulse(db, {
      now: ms(5 * DAY + 40_000),
      timezone: 'UTC',
      scope: 'work',
      scopeConfig,
    });
    assert.equal(workPulse.todaySessions, 1);

    const workCal = calendarView(db, {
      view: 'day',
      from: ms(5 * DAY),
      to: ms(6 * DAY),
      timezone: 'UTC',
      scope: 'work',
      scopeConfig,
    });
    assert.deepEqual(
      workCal.sessions.map((s) => s.id),
      [sWork],
    );

    const workTree = topicTree(db, { scope: 'work', scopeConfig });
    assert.deepEqual(
      workTree.roots.map((r) => r.name),
      ['Billing Service'],
    );

    const personalDetailInWork = topicDetail(db, tPersonal.id, { scope: 'work', scopeConfig });
    assert.equal(personalDetailInWork.totalSessions, 0);

    const workSearch = searchMemory(db, { q: 'hiking', scope: 'work', scopeConfig });
    assert.equal(workSearch.hits.length, 0);
    const personalSearch = searchMemory(db, { q: 'hiking', scope: 'personal', scopeConfig });
    assert.ok(personalSearch.hits.length > 0);

    const workHeat = heatmapStats(db, {
      weeks: 2,
      now: ms(5 * DAY + 40_000),
      timezone: 'UTC',
      scope: 'work',
      scopeConfig,
    });
    assert.equal(workHeat.activeDays, 1);
    assert.equal(
      workHeat.days.reduce((sum, d) => sum + d.sessions, 0),
      1,
    );

    // Briefing for insight lens must not leak personal session text into work briefing
    const briefing = buildInsightBriefing(db, {
      pluginId: 'insight-double-loop',
      fromMs: ms(5 * DAY),
      toMs: ms(6 * DAY),
      timezone: 'UTC',
      lang: 'zh',
      scope: 'work',
      scopeConfig,
    });
    assert.match(briefing.markdown, /Billing Webhook Fix|fix billing webhook retry/);
    assert.doesNotMatch(briefing.markdown, /hiking|Weekend Hiking Plan/i);

    // Empty matching scope must return 0 sessions (never silently fall back to all!)
    const dbEmptyWork = openDatabase(':memory:');
    try {
      seed(dbEmptyWork, 'only-personal', [turn('op1', 100, 160)], { host: 'home' });
      const onlyPersonalCfg: ScopeConfig = { defaultScope: 'personal', rules: [] };
      const emptyWorkOv = dashboardOverview(dbEmptyWork, {
        from: ms(0),
        to: ms(DAY),
        timezone: 'UTC',
        scope: 'work',
        scopeConfig: onlyPersonalCfg,
      });
      assert.equal(emptyWorkOv.validSessions, 0);
    } finally {
      dbEmptyWork.close();
    }

    // Independent per-scope reports for the exact same period never overwrite each other
    const basis = { spans: [{ sessionId: sWork, startTurnId: null, endTurnId: null }], stats: { timezone: 'UTC', presenceGapMinutes: 10 } };
    writeInsight(db, { kind: 'weekly', scope: 'all', periodStart: ms(0), periodEnd: ms(7 * DAY), body: 'All weekly', basis, source: 'model', engine: 'test-model' });
    writeInsight(db, { kind: 'weekly', scope: 'work', periodStart: ms(0), periodEnd: ms(7 * DAY), body: 'Work weekly', basis, source: 'model', engine: 'test-model' });
    writeInsight(db, { kind: 'weekly', scope: 'personal', periodStart: ms(0), periodEnd: ms(7 * DAY), body: 'Personal weekly', basis, source: 'model', engine: 'test-model' });

    const allWeekly = listInsights(db, { kind: 'weekly', scope: 'all' });
    const workWeekly = listInsights(db, { kind: 'weekly', scope: 'work' });
    const personalWeekly = listInsights(db, { kind: 'weekly', scope: 'personal' });
    assert.equal(allWeekly.length, 3);
    assert.equal(workWeekly.length, 1);
    assert.equal(workWeekly[0]!.body, 'Work weekly');
    assert.equal(workWeekly[0]!.scope, 'work');
    assert.equal(personalWeekly.length, 1);
    assert.equal(personalWeekly[0]!.body, 'Personal weekly');
    assert.equal(personalWeekly[0]!.scope, 'personal');
  } finally {
    db.close();
  }
});

test('MCP tools enforce scope filtering, expose workScope, and store scoped insights', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-scope-mcp-'));
  const cfgPath = join(dir, 'config.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  saveConfig(
    cfgPath,
    parseConfig({
      scope: {
        defaultScope: 'work',
        rules: [{ host: 'home-mac', scope: 'personal' }],
      },
    }),
  );

  const db = openDatabase(':memory:');
  try {
    const sWork = seed(db, 'mw1', [turn('mwt1', 100, 160, { inputText: 'deploy payment service' })], {
      host: 'work-mac',
      title: 'Payment Deploy',
    });
    seed(db, 'mp1', [turn('mpt1', 200, 260, { inputText: 'buy cat food' })], {
      host: 'home-mac',
      title: 'Cat Food',
    });

    const mcp = createMcpServer(db, { timezone: 'UTC', configPath: cfgPath });
    let id = 1;
    const callTool = (name: string, args: Record<string, unknown> = {}) => {
      const res = mcp.handle({
        jsonrpc: '2.0',
        id: id++,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0' },
          },
        },
      }) as { result: { isError: boolean; content: { text: string }[] } };
      assert.equal(res.result.isError, false, res.result.content[0]?.text);
      return JSON.parse(res.result.content[0]!.text) as Record<string, unknown>;
    };

    const allOv = callTool('overview', { limit: 10 }) as { sessions: { id: string; workScope?: string }[] };
    assert.equal(allOv.sessions.length, 2);
    assert.equal(allOv.sessions.find((s) => s.id === sWork)?.workScope, 'work');

    const workOv = callTool('overview', { scope: 'work', limit: 10 }) as { sessions: { id: string }[] };
    assert.deepEqual(
      workOv.sessions.map((s) => s.id),
      [sWork],
    );

    const workInputs = callTool('read_human_inputs', { scope: 'work' }) as {
      total: number;
      sessions: { sessionId: string; inputs: { input: string }[] }[];
    };
    assert.equal(workInputs.total, 1);
    assert.equal(workInputs.sessions.length, 1);
    assert.match(workInputs.sessions[0]!.inputs[0]!.input, /payment/);

    const workStats = callTool('stats', { from: '2026-01-01', to: '2026-01-02', scope: 'work' }) as {
      sessions: { main: number };
    };
    assert.equal(workStats.sessions.main, 1);

    const createdTopic = callTool('upsert_topic', { name: 'Side Hobby', scope: 'personal' }) as {
      id: string;
      scope: string;
    };
    assert.equal(createdTopic.scope, 'personal');

    const workTopics = callTool('list_topics', { scope: 'work' }) as { topics: { name: string }[] };
    assert.equal(workTopics.topics.some((t) => t.name === 'Side Hobby'), false);

    callTool('write_insight', {
      kind: 'weekly',
      scope: 'work',
      periodStart: '2026-01-01',
      periodEnd: '2026-01-08',
      body: 'Work-only weekly summary',
      spans: [{ sessionId: sWork }],
    });
    const workInsights = callTool('list_insights', { kind: 'weekly', scope: 'work' }) as {
      insights: { body: string; scope: string }[];
    };
    assert.equal(workInsights.insights.length, 1);
    assert.equal(workInsights.insights[0]!.scope, 'work');
    const personalInsights = callTool('list_insights', { kind: 'weekly', scope: 'personal' }) as {
      insights: unknown[];
    };
    assert.equal(personalInsights.insights.length, 0);
  } finally {
    db.close();
  }
});

test('HTTP API supports scope config, topic/session scope edits, scoped overview, and plugin prompt injection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-scope-http-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const skillsDir = join(dir, 'skills');
  const staticDir = join(dir, 'static');
  const sshConfigPath = join(dir, 'ssh_config');

  mkdirSync(join(skillsDir, 'weekly-report'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'weekly-report', 'SKILL.md'),
    `---\nname: weekly-report\ndescription: Generate weekly report\nreadMode: overview\n---\n\n# Weekly Report\nSummarize work.\n`,
  );
  mkdirSync(join(skillsDir, 'auto-classify'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'auto-classify', 'SKILL.md'),
    `---\nname: auto-classify\ndescription: Classify sessions\nreadMode: overview\n---\n\n# Auto Classify\nClassify sessions.\n`,
  );
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><h1>idid</h1>');
  writeFileSync(sshConfigPath, '');

  const db = openDatabase(dbPath);
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    skillsDir,
    userPluginsDir: join(dir, 'user-plugins'),
    staticDir,
    sshConfigPath,
    repoDir: dir,
    timezone: 'UTC',
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const req = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  const sWork = seed(db, 'hw1', [turn('hwt1', 2 * DAY + 60, 2 * DAY + 120)], {
    host: 'office-box',
    cwd: '/work/core',
    title: 'Core API',
  });
  const sPersonal = seed(db, 'hp1', [turn('hpt1', 2 * DAY + 180, 2 * DAY + 240)], {
    host: 'home-box',
    cwd: '/home/oss',
    title: 'Hobby CLI',
  });

  // 1. Fresh state => hasScopeConfig is false; enabling master toggle auto-promotes defaultScope to 'personal'
  const runnersBefore = await req('/api/runners');
  assert.equal(runnersBefore.status, 200);
  assert.equal(runnersBefore.json.hasScopeConfig, false);

  const enableDefaultRes = await req('/api/config/scope', {
    method: 'PATCH',
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableDefaultRes.status, 200);
  assert.equal(enableDefaultRes.json.hasScopeConfig, true);
  assert.equal((enableDefaultRes.json.scope as { defaultScope: string }).defaultScope, 'personal');

  // 2. PATCH /api/config/scope => sets defaultScope + host rule
  const cfgRes1 = await req('/api/config/scope', {
    method: 'PATCH',
    body: JSON.stringify({ defaultScope: 'work', rule: { host: 'home-box', scope: 'personal' } }),
  });
  assert.equal(cfgRes1.status, 200);
  assert.equal(cfgRes1.json.hasScopeConfig, true);

  const runnersAfter = await req('/api/runners');
  assert.equal(runnersAfter.json.hasScopeConfig, true);

  // 3. GET /api/overview?scope=work vs personal
  const ovWork = await req(`/api/overview?from=${ms(2 * DAY)}&to=${ms(3 * DAY)}&scope=work`);
  assert.equal(ovWork.status, 200);
  assert.equal(ovWork.json.validSessions, 1);

  const ovPersonal = await req(`/api/overview?from=${ms(2 * DAY)}&to=${ms(3 * DAY)}&scope=personal`);
  assert.equal(ovPersonal.status, 200);
  assert.equal(ovPersonal.json.validSessions, 1);

  // 4. PUT /api/sessions/:id/scope overrides sPersonal to work
  const overrideRes = await req(`/api/sessions/${encodeURIComponent(sPersonal)}/scope`, {
    method: 'PUT',
    body: JSON.stringify({ scope: 'work' }),
  });
  assert.equal(overrideRes.status, 200);
  assert.equal(overrideRes.json.manualScope, 'work');
  assert.equal((overrideRes.json.resolvedScope as { origin: string }).origin, 'manual');

  const sessDetail = await req(`/api/sessions/${encodeURIComponent(sPersonal)}`);
  assert.equal(sessDetail.status, 200);
  const sessObj = sessDetail.json.session as { manualScope: string; resolvedScope: { scope: string; origin: string } };
  assert.equal(sessObj.manualScope, 'work');
  assert.equal(sessObj.resolvedScope.scope, 'work');
  assert.equal(sessObj.resolvedScope.origin, 'manual');

  // Clear manual override => reverts back to personal via host rule
  const clearRes = await req(`/api/sessions/${encodeURIComponent(sPersonal)}/scope`, {
    method: 'PUT',
    body: JSON.stringify({ scope: null }),
  });
  assert.equal(clearRes.status, 200);
  assert.equal((clearRes.json.resolvedScope as { scope: string; origin: string }).scope, 'personal');

  // 5. POST /api/topics + PATCH /api/topics/:id with scope
  const created = await req('/api/topics', {
    method: 'POST',
    body: JSON.stringify({ name: 'Side App', scope: 'personal' }),
  });
  assert.equal(created.status, 201);
  const topicId = (created.json.topic as { id: string }).id;
  const workTopics = await req('/api/topics?scope=work');
  assert.equal((workTopics.json.roots as { id: string }[]).some((r) => r.id === topicId), false);

  const patched = await req(`/api/topics/${encodeURIComponent(topicId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ scope: 'work' }),
  });
  assert.equal(patched.status, 200);
  assert.equal((patched.json.topic as { scope: string }).scope, 'work');

  // 6. Plugin prompts: weekly-report enforces scope, auto-classify injects separation guidance
  const reportPromptRes = await req('/api/plugins/weekly-report/run', {
    method: 'POST',
    body: JSON.stringify({ scope: 'work', lang: 'zh' }),
  });
  assert.equal(reportPromptRes.status, 200);
  assert.match(String(reportPromptRes.json.prompt), /scope: "work"/);

  const classifyPromptRes = await req('/api/plugins/auto-classify/run', {
    method: 'POST',
    body: JSON.stringify({ lang: 'zh' }),
  });
  assert.equal(classifyPromptRes.status, 200);
  assert.match(String(classifyPromptRes.json.prompt), /工作 \/ 个人/);
  assert.doesNotMatch(String(classifyPromptRes.json.prompt), /严禁混入范围外/);

  // 7. PATCH /api/config/scope { enabled: false } turns separation off without erasing rules, and { enabled: true } restores it
  const offRes = await req('/api/config/scope', {
    method: 'PATCH',
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(offRes.status, 200);
  assert.equal(offRes.json.hasScopeConfig, false);
  assert.equal((offRes.json.scope as { enabled: boolean; defaultScope: string; rules: unknown[] }).enabled, false);
  assert.equal((offRes.json.scope as { defaultScope: string }).defaultScope, 'work');
  assert.equal((offRes.json.scope as { rules: unknown[] }).rules.length, 1);

  const runnersOff = await req('/api/runners');
  assert.equal(runnersOff.json.hasScopeConfig, false);

  const onRes = await req('/api/config/scope', {
    method: 'PATCH',
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(onRes.status, 200);
  assert.equal(onRes.json.hasScopeConfig, true);
  assert.ok(sWork);
});

test('single-session ignore/mute: full-chain exclusion, ingest preservation, MCP auto-ignore + undo, and user-restore lock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'idid-ignore-'));
  const dbPath = join(dir, 'idid.db');
  const configPath = join(dir, 'config.json');
  const skillsDir = join(dir, 'skills');
  const staticDir = join(dir, 'static');
  const sshConfigPath = join(dir, 'ssh_config');

  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><h1>idid</h1>');
  writeFileSync(sshConfigPath, '');

  const db = openDatabase(dbPath);
  const { server } = createHttpServer({
    db,
    dbPath,
    configPath,
    skillsDir,
    userPluginsDir: join(dir, 'user-plugins'),
    staticDir,
    sshConfigPath,
    repoDir: dir,
    timezone: 'UTC',
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const req = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  const sKeep = seed(
    db,
    'ign-keep',
    [
      turn('ik1', 3 * DAY + 1000, 3 * DAY + 1120, {
        inputText: 'build payment reconciliation job',
        conclusionText: 'implemented reconciliation',
      }),
    ],
    { host: 'mac', cwd: '/work/pay', title: 'Payment Reconciliation' },
  );
  const sNoise = seed(
    db,
    'ign-noise',
    [
      turn('in1', 3 * DAY + 5000, 3 * DAY + 5015, {
        inputText: 'what does git diff --stat flag do',
        conclusionText: 'shows summary of changes',
      }),
    ],
    { host: 'mac', cwd: '/tmp/quick', title: 'Quick Git Flag Check' },
  );
  // Subagent under sNoise must also vanish from stats when sNoise is ignored
  seed(
    db,
    'ign-noise-sub',
    [turn('ins1', 3 * DAY + 5005, 3 * DAY + 5010, { initiator: 'agent', inputText: 'sub work' })],
    { host: 'mac', cwd: '/tmp/quick', kind: 'subagent', parentId: sNoise },
  );

  const topic = upsertTopic(db, { name: 'Quick Notes', source: 'model' });
  setTopicLinks(db, {
    sessions: [{ sessionId: sNoise, links: [{ topicId: topic.id }] }],
    source: 'model',
    engine: 'test',
  });

  // 1. MCP auto-ignore via link_topics (ignore: true) is reversible via undoRun
  const mcp = createMcpServer(db, { timezone: 'UTC', configPath });
  let rpcId = 1;
  const callMcp = (name: string, args: Record<string, unknown> = {}) => {
    const res = mcp.handle({
      jsonrpc: '2.0',
      id: rpcId++,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0' },
        },
      },
    }) as { result: { isError: boolean; content: { text: string }[] } };
    assert.equal(res.result.isError, false, res.result.content[0]?.text);
    return JSON.parse(res.result.content[0]!.text) as Record<string, unknown>;
  };

  const ignoreRes = callMcp('link_topics', {
    sessions: [{ sessionId: sNoise, links: [], ignore: true }],
  }) as { results: { sessionId: string; runId: string | null; written: number; ignored?: boolean; skipped?: string }[] };
  assert.equal(ignoreRes.results.length, 1);
  assert.equal(ignoreRes.results[0]!.ignored, true);
  assert.equal(ignoreRes.results[0]!.skipped, undefined);
  const ignoreRunId = ignoreRes.results[0]!.runId!;
  assert.ok(ignoreRunId);

  // Verify full-chain exclusion across core reads, stats, web queries, briefing, and MCP tools
  assert.deepEqual(
    overview(db, { limit: 10 }).sessions.map((s) => s.id),
    [sKeep],
  );
  assert.deepEqual(
    humanInputs(db).inputs.map((i) => i.sessionId),
    [sKeep],
  );
  const stIgnored = stats(db, { from: ms(3 * DAY), to: ms(4 * DAY), timezone: 'UTC' });
  assert.equal(stIgnored.sessions.main, 1);
  assert.equal(stIgnored.sessions.subagent, 0);
  assert.equal(stIgnored.turns, 1);

  const ovIgnored = dashboardOverview(db, { from: ms(3 * DAY), to: ms(4 * DAY), timezone: 'UTC' });
  assert.equal(ovIgnored.validSessions, 1);
  const pulseIgnored = todayPulse(db, { now: ms(3 * DAY + 10_000), timezone: 'UTC' });
  assert.equal(pulseIgnored.todaySessions, 1);
  const calIgnored = calendarView(db, { view: 'day', from: ms(3 * DAY), to: ms(4 * DAY), timezone: 'UTC' });
  assert.deepEqual(
    calIgnored.sessions.map((s) => s.id),
    [sKeep],
  );
  const treeIgnored = topicTree(db);
  assert.equal(treeIgnored.roots.find((r) => r.id === topic.id)?.totalSessions ?? 0, 0);
  const detailIgnored = topicDetail(db, topic.id);
  assert.equal(detailIgnored.totalSessions, 0);
  assert.equal(searchMemory(db, { q: 'git diff' }).hits.length, 0);
  const heatIgnored = heatmapStats(db, { weeks: 2, now: ms(3 * DAY + 10_000), timezone: 'UTC' });
  assert.equal(
    heatIgnored.days.reduce((sum, d) => sum + d.sessions, 0),
    1,
  );
  const unclassIgnored = unclassifiedSessions(db, { staleOnly: false });
  assert.deepEqual(
    unclassIgnored.sessions.map((s) => s.id),
    [sKeep],
  );
  const briefingIgnored = buildInsightBriefing(db, {
    pluginId: 'insight-double-loop',
    fromMs: ms(3 * DAY),
    toMs: ms(4 * DAY),
    timezone: 'UTC',
    lang: 'en',
  });
  assert.match(briefingIgnored.markdown, /Payment Reconciliation|reconciliation/);
  assert.doesNotMatch(briefingIgnored.markdown, /Quick Git Flag Check|git diff/);

  // MCP read tools also exclude ignored session
  const mcpOv = callMcp('overview', { limit: 10 }) as { sessions: { id: string }[] };
  assert.deepEqual(
    mcpOv.sessions.map((s) => s.id),
    [sKeep],
  );
  const mcpStats = callMcp('stats', { from: '2026-01-04', to: '2026-01-05' }) as { sessions: { main: number } };
  assert.equal(mcpStats.sessions.main, 1);
  const mcpInputs = callMcp('read_human_inputs', {}) as { sessions: { sessionId: string }[] };
  assert.deepEqual(
    mcpInputs.sessions.map((s) => s.sessionId),
    [sKeep],
  );
  const mcpTopics = callMcp('list_topics', {}) as { topics: { id: string; sessions: number }[] };
  assert.equal(mcpTopics.topics.find((tp) => tp.id === topic.id)?.sessions, 0);

  // sourcesStatus exposes the ignored session list for Settings restoration
  const srcOpts = { configPath, config: parseConfig({}), dbPath, repoDir: dir, sshConfigPath };
  const srcIgnored = sourcesStatus(db, srcOpts);
  assert.equal(srcIgnored.ignoredSessions.length, 1);
  assert.equal(srcIgnored.ignoredSessions[0]!.id, sNoise);
  assert.equal(srcIgnored.ignoredSessions[0]!.ignoredSource, 'model');

  // Direct session read still works and exposes ignored state
  const directRead = await req(`/api/sessions/${encodeURIComponent(sNoise)}`);
  assert.equal(directRead.status, 200);
  const directSess = directRead.json.session as { ignored: boolean; ignoredSource: string };
  assert.equal(directSess.ignored, true);
  assert.equal(directSess.ignoredSource, 'model');

  // 2. undoRun restores AI-ignored session cleanly
  undoRun(db, ignoreRunId);
  assert.equal(overview(db, { limit: 10 }).sessions.length, 2);
  assert.equal(sourcesStatus(db, srcOpts).ignoredSessions.length, 0);

  // 3. HTTP PUT /api/sessions/:id/ignore (user ignore -> ingest preserves -> user restore locks against AI)
  const userIgn = await req(`/api/sessions/${encodeURIComponent(sNoise)}/ignore`, {
    method: 'PUT',
    body: JSON.stringify({ ignored: true }),
  });
  assert.equal(userIgn.status, 200);
  assert.equal(userIgn.json.ignored, true);
  assert.equal(userIgn.json.ignoredSource, 'user');

  // Re-ingesting the same session with a new turn MUST NOT overwrite ignored or ignored_source
  seed(
    db,
    'ign-noise',
    [
      turn('in1', 3 * DAY + 5000, 3 * DAY + 5015, {
        inputText: 'what does git diff --stat flag do',
        conclusionText: 'shows summary of changes',
      }),
      turn('in2', 3 * DAY + 5100, 3 * DAY + 5110, {
        inputText: 'thanks',
        conclusionText: 'welcome',
      }),
    ],
    { host: 'mac', cwd: '/tmp/quick', title: 'Quick Git Flag Check' },
  );
  const afterIngest = await req(`/api/sessions/${encodeURIComponent(sNoise)}`);
  assert.equal((afterIngest.json.session as { ignored: boolean; ignoredSource: string }).ignored, true);
  assert.equal((afterIngest.json.session as { ignoredSource: string }).ignoredSource, 'user');

  // User manual restore sets ignored=0, ignored_source='user' so AI can never re-ignore it
  const userRestore = await req(`/api/sessions/${encodeURIComponent(sNoise)}/ignore`, {
    method: 'PUT',
    body: JSON.stringify({ ignored: false }),
  });
  assert.equal(userRestore.status, 200);
  assert.equal(userRestore.json.ignored, false);
  assert.equal(userRestore.json.ignoredSource, 'user');
  assert.equal(overview(db, { limit: 10 }).sessions.length, 2);

  // Subsequent AI attempts to ignore sNoise must be blocked
  const aiRetryMcp = callMcp('link_topics', {
    sessions: [{ sessionId: sNoise, links: [], ignore: true }],
  }) as { results: { ignored?: boolean; skipped?: string }[] };
  assert.equal(aiRetryMcp.results[0]!.ignored, undefined);
  assert.ok(aiRetryMcp.results[0]!.skipped);

  const aiRetryDirect = setSessionIgnored(db, sNoise, { ignored: true, source: 'model', engine: 'test' });
  assert.ok(aiRetryDirect.skipped);
  assert.equal(aiRetryDirect.ignored, false);
  assert.equal(overview(db, { limit: 10 }).sessions.length, 2);
});
