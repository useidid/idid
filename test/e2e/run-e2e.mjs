#!/usr/bin/env node
/**
 * Isolated headless Chromium E2E test suite (`npm run test:e2e`).
 *
 * Uses a synthetic in-temp SQLite database on an ephemeral localhost port with
 * zero dependency on any user data or external network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const rootDir = resolve(dirname(__filename), '..', '..');

// Auto-enable --experimental-strip-types on Node 22.x < 22.18 so `npm run test:e2e` works cleanly everywhere.
const [major = 22, minor = 0] = process.versions.node.split('.').map(Number);
if (major === 22 && minor < 18 && !process.env.__IDID_E2E_REEXEC) {
  const res = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', __filename],
    {
      cwd: rootDir,
      stdio: 'inherit',
      env: { ...process.env, __IDID_E2E_REEXEC: '1' },
    },
  );
  process.exit(res.status ?? 1);
}

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    if (process.env.PLAYWRIGHT_PATH) {
      const req = createRequire(resolve(process.env.PLAYWRIGHT_PATH));
      return req('playwright');
    }
    throw new Error(
      'Playwright is not installed. Run `npm install -D playwright && npx playwright install chromium` or set PLAYWRIGHT_PATH.',
    );
  }
}

async function main() {
  const distIndex = join(rootDir, 'web', 'dist', 'index.html');
  if (!existsSync(distIndex)) {
    throw new Error('web/dist/index.html missing. Run `npm run build:web` before `npm run test:e2e`.');
  }

  const { chromium } = await loadPlaywright();
  const { openDatabase } = await import('../../src/schema.ts');
  const { ingestSession } = await import('../../src/ingest.ts');
  const { setTopicLinks, upsertTopic, writeAnnotation, writeInsight, writeTopicProgress } = await import(
    '../../src/core/write.ts'
  );
  const { createHttpServer } = await import('../../src/server.ts');

  const tmpDir = mkdtempSync(join(tmpdir(), 'idid-e2e-'));
  const dbPath = join(tmpDir, 'idid.db');
  const db = openDatabase(dbPath);

  const now = Date.now();
  const todayMidnight = new Date();
  todayMidnight.setHours(0, 0, 0, 0);
  const dayStart = todayMidnight.getTime();
  const HOUR = 3_600_000;
  const DAY = 86_400_000;

  const addSession = (opts) => {
    const turns = opts.turns.map((t, i) => ({
      nativeId: `${opts.id}-t${i + 1}`,
      startedAt: t.start,
      endedAt: t.end,
      initiator: 'human',
      initiatorRaw: 'typed',
      inputText: t.input,
      conclusionText: t.conclusion,
      commentaryText: null,
      status: t.status ?? 'completed',
      model: 'test-model',
      inputTokens: 500,
      outputTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      extra: null,
      toolCalls: t.toolCalls ?? [],
    }));
    ingestSession(db, {
      host: opts.host ?? 'laptop',
      parentId: null,
      repoUrl: opts.repoUrl ?? null,
      statsOnly: false,
      session: {
        agent: opts.agent ?? 'claude-code',
        nativeId: opts.id,
        kind: 'main',
        cwd: opts.cwd ?? null,
        gitBranch: 'main',
        title: opts.title,
        extra: null,
        turns,
        history: turns.map((t) => t.nativeId),
      },
    });
    return `${opts.agent ?? 'claude-code'}:${opts.id}`;
  };

  // Seed 5 topics (4+ active with focus so Top-3 + "Other" remainder renders!)
  const l1Eng = upsertTopic(db, { name: 'Engineering', source: 'user' });
  const tAlpha = upsertTopic(db, { name: 'Alpha API Redesign', parentId: l1Eng.id, source: 'model' });
  const tBeta = upsertTopic(db, { name: 'Beta Search Upgrade', parentId: l1Eng.id, source: 'model' });
  const tGamma = upsertTopic(db, { name: 'Gamma Perf Audit', parentId: l1Eng.id, source: 'model' });
  const tDelta = upsertTopic(db, { name: 'Delta Docs Refresh', parentId: l1Eng.id, source: 'model' });
  const tEmpty = upsertTopic(db, { name: 'Empty Manual Topic', parentId: l1Eng.id, source: 'user' });

  // Seed realistic multi-agent, multi-host, worktree + cross-machine repo sessions
  const sAlpha1 = addSession({
    id: 'alpha-1',
    agent: 'claude-code',
    host: 'laptop',
    title: 'Refactor auth middleware in worktree',
    cwd: '/home/user/projects/alpha-wt/feat-auth',
    repoUrl: null,
    turns: [
      { start: dayStart + 9 * HOUR, end: dayStart + 9 * HOUR + 120_000, input: 'Refactor auth middleware', conclusion: 'Refactored auth cleanly.' },
      { start: dayStart + 9 * HOUR + 300_000, end: dayStart + 9 * HOUR + 420_000, input: 'Add unit tests', conclusion: 'All auth tests passing.' },
      { start: dayStart + 9 * HOUR + 600_000, end: dayStart + 9 * HOUR + 720_000, input: 'Check edge cases', conclusion: 'Verified token expiry.' },
    ],
  });
  const sAlpha2 = addSession({
    id: 'alpha-2',
    agent: 'codex',
    host: 'devbox',
    title: 'Verify alpha main branch build',
    cwd: '/home/user/projects/alpha',
    repoUrl: null,
    turns: [
      { start: dayStart + 2 * HOUR + 1800_000, end: dayStart + 2 * HOUR + 1980_000, input: 'Run late night build', conclusion: 'Build green.' },
      { start: dayStart + 2 * HOUR + 2100_000, end: dayStart + 2 * HOUR + 2280_000, input: 'Fix lint warning', conclusion: 'Lint clean.' },
    ],
  });
  const sBeta1 = addSession({
    id: 'beta-1',
    agent: 'antigravity',
    host: 'laptop',
    title: 'Index latency profiling',
    cwd: '/Users/alice/work/beta',
    repoUrl: 'git@example.org:demo/beta.git',
    turns: [
      { start: dayStart + 10 * HOUR, end: dayStart + 10 * HOUR + 120_000, input: 'Profile query latency', conclusion: 'Found missing index.' },
      { start: dayStart + 10 * HOUR + 240_000, end: dayStart + 10 * HOUR + 360_000, input: 'Benchmark after index', conclusion: 'P95 dropped 60%.' },
    ],
  });
  const sBeta2 = addSession({
    id: 'beta-2',
    agent: 'claude-code',
    host: 'devbox',
    title: 'Deploy beta search tweak',
    cwd: '/home/user/work/beta',
    repoUrl: null,
    turns: [
      { start: dayStart - DAY + 11 * HOUR, end: dayStart - DAY + 11 * HOUR + 120_000, input: 'Prep beta rollout', conclusion: 'Rollout ready.' },
      { start: dayStart - DAY + 11 * HOUR + 240_000, end: dayStart - DAY + 11 * HOUR + 360_000, input: 'Check metrics', conclusion: 'Metrics healthy.' },
    ],
  });
  const sGamma = addSession({
    id: 'gamma-1',
    agent: 'codex',
    host: 'laptop',
    title: 'Flamegraph review',
    cwd: '/home/user/projects/gamma',
    turns: [
      { start: dayStart + 11 * HOUR, end: dayStart + 11 * HOUR + 120_000, input: 'Inspect CPU flamegraph', conclusion: 'Hot path identified.' },
      { start: dayStart + 11 * HOUR + 240_000, end: dayStart + 11 * HOUR + 360_000, input: 'Optimize parser', conclusion: 'Parser 2x faster.' },
    ],
  });
  const sDelta = addSession({
    id: 'delta-1',
    agent: 'antigravity',
    host: 'laptop',
    title: 'Rewrite onboarding guide',
    cwd: '/home/user/projects/delta',
    turns: [
      { start: dayStart + 12 * HOUR, end: dayStart + 12 * HOUR + 120_000, input: 'Simplify README steps', conclusion: 'Updated README.' },
      { start: dayStart + 12 * HOUR + 240_000, end: dayStart + 12 * HOUR + 360_000, input: 'Check links', conclusion: 'All links valid.' },
    ],
  });
  const sLongReportRef = addSession({
    id: 'long-zh-ref-1',
    agent: 'claude-code',
    host: 'laptop',
    title: '排查优惠券并发下单重复扣款与支付回调幂等校验的边界问题',
    cwd: '/home/user/projects/alpha',
    turns: [
      { start: dayStart - 2 * DAY + 10 * HOUR, end: dayStart - 2 * DAY + 10 * HOUR + 120_000, input: '排查并发扣款', conclusion: '已补行锁修复。' },
    ],
  });
  const sTinyOpenCode = addSession({
    id: 'opencode-tiny-1',
    agent: 'opencode',
    host: 'laptop',
    title: 'Quick OpenCode one-liner check',
    cwd: '/home/user/projects/delta',
    turns: [
      { start: dayStart - 3 * DAY + 15 * HOUR, end: dayStart - 3 * DAY + 15 * HOUR + 10_000, input: 'Check tsconfig flag', conclusion: 'Looks good.' },
    ],
  });
  // Unclassified fresh session
  addSession({
    id: 'unclass-1',
    agent: 'claude-code',
    host: 'laptop',
    title: 'Quick shell tip',
    cwd: '/home/user/projects/alpha',
    turns: [
      { start: now - 10 * 60_000, end: now - 9 * 60_000, input: 'How to tar without mac metadata', conclusion: 'Use COPYFILE_DISABLE=1.' },
    ],
  });

  setTopicLinks(db, {
    sessions: [
      { sessionId: sAlpha1, links: [{ topicId: tAlpha.id, reason: 'auth work' }] },
      { sessionId: sAlpha2, links: [{ topicId: tAlpha.id, reason: 'build verify' }] },
      { sessionId: sLongReportRef, links: [{ topicId: tAlpha.id, reason: 'checkout fix' }] },
      { sessionId: sBeta1, links: [{ topicId: tBeta.id, reason: 'search perf' }] },
      { sessionId: sBeta2, links: [{ topicId: tBeta.id, reason: 'search deploy' }] },
      { sessionId: sGamma, links: [{ topicId: tGamma.id, reason: 'cpu audit' }] },
      { sessionId: sDelta, links: [{ topicId: tDelta.id, reason: 'docs' }] },
      { sessionId: sTinyOpenCode, links: [{ topicId: tDelta.id, reason: 'quick config check' }] },
    ],
    source: 'model',
    engine: 'e2e-seed',
  });

  // Backdate link slightly and add a newer turn (strictly <= now) so sAlpha1 reliably counts as "updated" at any hour
  db.prepare(`UPDATE topic_links SET created_at = ? WHERE session_id = ?`).run(now - 60_000, sAlpha1);
  const newerTs = now - 10_000;
  db.prepare(
    `INSERT INTO turns (id, session_id, idx, started_at, ended_at, initiator, input_text, conclusion_text, status)
     VALUES (?, ?, 3, ?, ?, 'human', 'Follow-up check on rate limit', 'Rate limit verified.', 'completed')`,
  ).run('claude-code:alpha-1-t4', sAlpha1, newerTs - 2000, newerTs);

  writeAnnotation(db, {
    kind: 'summary',
    sessionId: sAlpha1,
    startTurnId: null,
    endTurnId: null,
    value: { text: 'Completed auth middleware refactor and unit tests.' },
    source: 'model',
    engine: 'e2e-seed',
  });

  writeTopicProgress(db, {
    topicId: tAlpha.id,
    summary: 'Auth middleware refactor and build verification are complete.',
    nextStep: 'Monitor error rate after staging deploy.',
    milestones: [
      { date: '2026-04-10', title: 'Auth refactor merged', detail: 'Tests passing across worktree and main.', sessionId: sAlpha1 },
    ],
    source: 'model',
    engine: 'e2e-seed',
    timezone: 'UTC',
  });

  // Seed 2 insight lenses (double-loop + aar) with real session evidence spans
  writeInsight(db, {
    kind: 'insight:double-loop',
    periodStart: now - 7 * DAY,
    periodEnd: now,
    body: [
      '### 先定验收标准再让 AI 动手',
      '本周 6 场对话里，先给清晰测试边界的任务一次通过率更高。',
      '- 模糊需求容易多跑 2 轮返工',
      '- 明确边界后单轮收敛快',
      '→ 怎么做：开场先给 1 条可验证的完成标准。',
      '',
      '## 可写入 AGENTS.md 的协作规则',
      '- 改代码前先用 2 句话确认改动范围与测试命令。',
      '- 每完成一个子步骤先跑单测再继续下一项。',
    ].join('\n'),
    basis: {
      spans: [{ sessionId: sAlpha1, startTurnId: null, endTurnId: null }],
      stats: { timezone: 'UTC', presenceGapMinutes: 10 },
    },
    source: 'model',
    engine: 'e2e-seed',
  });

  writeInsight(db, {
    kind: 'insight:aar',
    periodStart: now - 7 * DAY,
    periodEnd: now,
    body: [
      '### 深夜构建更容易触发小返工',
      '凌晨 02:30 的构建会话多花了一轮修 lint。',
      '- 深夜时段注意力分散',
      '- 提前在白天收口更稳',
      '→ 怎么做：00:00 后只做轻量复盘，不开大重构。',
      '',
      '## 本周期行动清单',
      '- 把 CI lint 检查前移到提交前。',
      '- 00:00 后停止启动新架构任务。',
    ].join('\n'),
    basis: {
      spans: [{ sessionId: sAlpha2, startTurnId: null, endTurnId: null }],
      stats: { timezone: 'UTC', presenceGapMinutes: 10 },
    },
    source: 'model',
    engine: 'e2e-seed',
  });

  // Seed 2 reports (weekly + daily) with long Chinese session title to verify standalone /reports & single-line evidence pills
  writeInsight(db, {
    kind: 'weekly',
    periodStart: dayStart - 6 * DAY,
    periodEnd: dayStart + DAY,
    body: '## 本周工作复盘\n\n- 完成核心鉴权重构与并发扣款修复。',
    basis: {
      spans: [
        { sessionId: sLongReportRef, startTurnId: null, endTurnId: null },
        { sessionId: sAlpha1, startTurnId: null, endTurnId: null },
      ],
      stats: { timezone: 'UTC', presenceGapMinutes: 10 },
    },
    source: 'model',
    engine: 'e2e-seed',
  });
  writeInsight(db, {
    kind: 'daily',
    periodStart: dayStart - DAY,
    periodEnd: dayStart,
    body: '## 昨日工作小结\n\n- 完成搜索索引优化与灰度发布准备。',
    basis: {
      spans: [{ sessionId: sBeta1, startTurnId: null, endTurnId: null }],
      stats: { timezone: 'UTC', presenceGapMinutes: 10 },
    },
    source: 'model',
    engine: 'e2e-seed',
  });

  const mockDetectFn = () => [
    {
      id: 'agy',
      name: 'Antigravity CLI',
      installed: true,
      path: '/usr/bin/agy',
      status: 'installed',
      statusNote: '已安装',
      loginCommand: 'agy login',
      defaultModel: 'gemini-4-neon-extended-high-preview-2026',
      defaultModelLabel: 'gemini-4-neon-extended-high-preview-2026',
      defaultEffort: 'high',
      effortSupported: true,
      allowCustomModel: true,
    },
    {
      id: 'claude',
      name: 'Claude Code CLI',
      installed: true,
      path: '/usr/local/bin/claude',
      status: 'installed',
      statusNote: '已安装',
      loginCommand: 'claude login',
      defaultModel: null,
      defaultModelLabel: 'Claude 默认模型',
      defaultEffort: null,
      effortSupported: true,
      allowCustomModel: true,
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      installed: false,
      path: null,
      status: 'not_installed',
      statusNote: '未检测到 codex 可执行文件',
      loginCommand: 'codex login',
      defaultModel: null,
      defaultModelLabel: 'default',
      defaultEffort: null,
      effortSupported: true,
      allowCustomModel: true,
    },
  ];

  const mockSpawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {
      child.emit('close', 143);
      return true;
    };
    setTimeout(() => {
      writeInsight(db, {
        kind: 'insight:drucker',
        periodStart: now - 7 * DAY,
        periodEnd: now,
        body: '### Mock Drucker Insight\nCompleted with high token count.\n\n## 本周期行动清单\n- Keep JobDock clean.',
        basis: {
          spans: [{ sessionId: sAlpha1, startTurnId: null, endTurnId: null }],
          stats: { timezone: 'UTC', presenceGapMinutes: 10 },
        },
        source: 'model',
        engine: 'mcp:agy',
      });
      child.stdout.write(`${JSON.stringify({ event: 'init' })}\n`);
      child.stdout.write(
        `${JSON.stringify({
          event: 'result',
          result: {
            status: 'SUCCESS',
            response: 'Completed drucker analysis',
            usage: { input_tokens: 142000, output_tokens: 8000, cache_read_tokens: 95000, total_tokens: 150000 },
          },
        })}\n`,
      );
      child.emit('close', 0);
    }, 120);
    return child;
  };

  const { server } = createHttpServer({
    db,
    dbPath,
    configPath: join(tmpDir, 'config.json'),
    repoDir: rootDir,
    staticDir: join(rootDir, 'web', 'dist'),
    timezone: 'UTC',
    runnerOptions: {
      detectFn: mockDetectFn,
      spawnFn: mockSpawnFn,
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const launchOpts = {
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {}),
  };
  const browser = await chromium.launch(launchOpts);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(['clipboard-write']).catch(() => {});
  const page = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  const httpErrors = [];
  let expectingNotFoundProbe = false;

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      if (expectingNotFoundProbe && /status of 40[04]/i.test(msg.text())) return;
      consoleErrors.push(msg.text());
    }
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('favicon') && !res.url().includes('non-existent-topic-id')) {
      httpErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  const assertZeroNativeSelects = async (label) => {
    const count = await page.locator('select').count();
    assert.equal(count, 0, `${label}: expected 0 native <select>, found ${count}`);
  };

  try {
    // Force Chinese UI deterministically for copy verification
    await page.addInitScript(() => {
      localStorage.setItem('idid_lang_v1', 'zh');
      localStorage.removeItem('idid.insights.readIds');
      localStorage.removeItem('idid_report_view_mode_v1');
    });

    // 1. TODAY PAGE: Top-3 + "其他" remainder, Organize modal with unclassified + updated breakdown & inline sync
    await page.goto(`${baseUrl}/today`, { waitUntil: 'networkidle' });
    await page.waitForSelector('h1');
    await assertZeroNativeSelects('Today');
    assert.ok(
      (await page.locator('.desk-side [data-logo="bauhaus-dlc"]').count()) >= 1,
      'Sidebar must render the Bauhaus dot-line-circle logo',
    );
    const todayText = await page.locator('main').innerText();
    assert.ok(todayText.includes('其他'), 'Today Top-3 bar should include "其他" remainder segment');
    assert.ok(todayText.includes('另有 1 条有新进展'), `Today unclassified box should show updated subtitle, got: ${todayText}`);

    // Today 24h pulse strip hover stability: tooltip must float without shifting page content below
    const pulseStrip = page.locator('.today-pulse-strip');
    const pulseBeforeH = (await pulseStrip.boundingBox())?.height ?? 0;
    await page.locator('.pulse-tick-col').nth(10).hover();
    await page.waitForTimeout(80);
    const pulseAfterH = (await pulseStrip.boundingBox())?.height ?? 0;
    assert.ok(
      Math.abs(pulseAfterH - pulseBeforeH) < 0.5,
      `Today 24h pulse hover shifted layout height (${pulseBeforeH} -> ${pulseAfterH})`,
    );
    await page.mouse.move(10, 10);

    await page.getByRole('button', { name: '整理对话' }).click();
    await page.waitForSelector('.modal-sheet');
    // Wait for both async /api/runners and /api/unclassified to resolve before asserting modal copy
    await page.waitForSelector('[data-runner-id="claude"]');
    await page.locator('.modal-sheet', { hasText: '1 条未归类 · 1 条有新进展' }).waitFor();
    const modalText = await page.locator('.modal-sheet').innerText();
    assert.ok(modalText.includes('1 条未归类 · 1 条有新进展'), `Expected breakdown in Organize modal, got: ${modalText}`);
    assert.ok(modalText.includes('立即同步'), 'Expected inline Sync Now link in Organize modal');
    assert.ok(modalText.includes('归类新对话') && modalText.includes('整理全部事情'), 'Organize modal must distinguish Classify New vs Reorganize Topics');
    assert.ok(!modalText.includes('事情树'), 'Organize modal must not use 事情树');
    assert.ok(!modalText.includes('美军'), 'Organize modal must not contain banned copy');
    assert.ok(!modalText.includes('不会覆盖你的手动调整'), 'Organize modal must drop defensive patch copy');
    assert.ok(!modalText.includes('已就绪') && !modalText.includes('未登录'), 'Installed runners must not show guessed login badges');
    // Installed CLIs are directly selectable with name + default model (pure 2-state installed vs not_installed)
    const claudeRunnerBtn = page.locator('[data-runner-id="claude"]');
    assert.ok(await claudeRunnerBtn.isVisible(), 'Installed Claude CLI must be visible in runner list');
    assert.equal(await claudeRunnerBtn.isDisabled(), false, 'Installed CLI must NEVER be disabled');
    const claudeRunnerText = await claudeRunnerBtn.innerText();
    assert.ok(claudeRunnerText.includes('Claude 默认模型'), `Expected default model subtitle, got: ${claudeRunnerText}`);
    assert.ok(
      await page.locator('[data-testid="toggle-uninstalled-runners"]').isVisible(),
      'Uninstalled CLI should be tucked behind collapsed toggle in RunConfirmModal',
    );
    await claudeRunnerBtn.click();
    assert.ok(
      await page.locator('[data-testid="runner-collapsed-row"]').isVisible(),
      'Selecting an installed CLI must collapse the runner list to show model + effort immediately',
    );
    assert.equal(
      await page.locator('.modal-sheet .mac-btn-primary').isDisabled(),
      false,
      'Selecting an installed CLI must enable the confirm button',
    );
    await assertZeroNativeSelects('RunConfirmModal');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-sheet', { state: 'detached' });

    // 2. CALENDAR PAGE: Dynamic Agent list in View popover + By Repo worktree/cross-machine merge
    await page.goto(`${baseUrl}/calendar?tab=week`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.page-review');
    await assertZeroNativeSelects('Calendar Week');

    await page.getByRole('button', { name: '视图' }).click();
    await page.waitForSelector('.popover-menu');
    const popoverText = await page.locator('.popover-menu').innerText();
    assert.ok(popoverText.includes('Claude Code') && popoverText.includes('Codex') && popoverText.includes('Antigravity'));
    assert.ok(!popoverText.includes('DeepSeek Harness'), 'Absent agents must not appear in View popover');
    await page.getByRole('button', { name: '按仓库' }).click();
    await page.waitForTimeout(250);
    const weekRepoText = await page.locator('.page-review').innerText();
    assert.ok(weekRepoText.includes('alpha') && weekRepoText.includes('beta'), 'Merged canonical repos should appear in Week Repo view');
    assert.ok(!weekRepoText.includes('alpha-wt'), 'Worktree suffix alpha-wt must be merged away');

    // Calendar has pure 3 tabs (日 | 周 | 月), NO 报告 tab inside Calendar
    const calSegText = await page.locator('.page-review header .mac-seg').innerText();
    assert.ok(calSegText.includes('日') && calSegText.includes('周') && calSegText.includes('月'));
    assert.ok(!calSegText.includes('报告'), `Calendar segmented bar must stay pure 3 tabs, got: ${calSegText}`);

    // ShareCardModal: default 极简白 (classic-light) + 5-template switch + 今年 annual switch + Bauhaus logo + Copy Image
    await page.getByRole('button', { name: '画像卡' }).click();
    const shareModal = page.locator('[data-testid="share-card-modal"]');
    await shareModal.waitFor();
    await page.waitForSelector('.share-card-preview');
    assert.ok(
      (await page.locator('.share-card-preview [data-logo="bauhaus-dlc"]').count()) >= 1,
      'ShareCard preview must render the Bauhaus dot-line-circle logo',
    );
    const defaultStyleBtn = shareModal.locator('[data-share-style="classic-light"]');
    assert.ok((await defaultStyleBtn.getAttribute('class'))?.includes('on'), 'ShareCard should default to classic-light (极简白)');
    assert.equal(await defaultStyleBtn.getAttribute('aria-checked'), 'true');
    assert.equal(await page.locator('.share-card-preview').getAttribute('data-card-style'), 'classic-light');
    const shareModalText = await shareModal.innerText();
    for (const styleLabel of ['极简白', '极简黑', '热敏小票', '极光海报', '终端极客']) {
      assert.ok(shareModalText.includes(styleLabel), `ShareCard modal missing style "${styleLabel}": ${shareModalText}`);
    }
    assert.ok(!shareModalText.includes('已自动脱敏'), 'ShareCard modal must not show 已自动脱敏 bottom-left note');
    assert.ok(!shareModalText.includes('复制文案'), 'ShareCard modal must replace 复制文案 with 复制图片');
    const shareText = await page.locator('.share-card-preview').innerText();
    assert.ok(shareText.includes('其他'), 'ShareCard should show "其他" row when Top-3 < 100%');
    assert.ok(shareText.includes('全天活跃时段'), `ShareCard should display 全天活跃时段, got: ${shareText}`);
    assert.ok(shareText.includes('问答与讨论'), `ShareCard should display 问答与讨论, got: ${shareText}`);
    assert.ok(!shareText.includes('纯讨论'), `ShareCard must not display 纯讨论, got: ${shareText}`);
    // Switch to 热敏小票 and 终端极客 templates, then switch period to 今年
    await shareModal.locator('[data-share-style="receipt"]').click();
    assert.equal(await page.locator('.share-card-preview').getAttribute('data-card-style'), 'receipt');
    await shareModal.locator('[data-share-style="terminal"]').click();
    assert.equal(await page.locator('.share-card-preview').getAttribute('data-card-style'), 'terminal');
    await defaultStyleBtn.click();
    assert.equal(await page.locator('.share-card-preview').getAttribute('data-card-style'), 'classic-light');
    await shareModal.locator('[data-share-period="year"]').click();
    assert.equal(await shareModal.locator('[data-share-period="year"]').getAttribute('aria-selected'), 'true');
    await page.waitForSelector('[data-testid="annual-highlights-grid"]');
    const copyImgBtn = page.locator('[data-testid="share-copy-image-btn"]');
    assert.ok(await copyImgBtn.isVisible(), 'ShareCard must expose 复制图片 button');
    assert.ok((await copyImgBtn.innerText()).includes('复制图片'));
    await copyImgBtn.click();
    await page.waitForTimeout(200);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.share-card-preview', { state: 'detached' });

    const assertEvidencePillsSingleLine = async (label) => {
      const pills = await page.evaluate(() =>
        [...document.querySelectorAll('.evidence-pill')].map((el) => {
          const span = el.querySelector('span');
          const elRect = el.getBoundingClientRect();
          const spanRect = span ? span.getBoundingClientRect() : elRect;
          return {
            text: el.textContent?.trim() ?? '',
            clientH: el.clientHeight,
            scrollH: el.scrollHeight,
            spanH: spanRect.height,
          };
        }),
      );
      assert.ok(pills.length > 0, `${label}: expected at least 1 .evidence-pill`);
      for (const p of pills) {
        assert.ok(
          p.scrollH <= p.clientH + 1,
          `${label}: .evidence-pill overflowed vertically (${p.scrollH} > ${p.clientH}) for "${p.text}"`,
        );
        assert.ok(
          p.spanH <= 22,
          `${label}: .evidence-pill text wrapped onto multiple lines (height=${p.spanH}) for "${p.text}"`,
        );
      }
    };

    // Standalone /reports page via Sidebar nav: multi-report switcher + single-line evidence pills + 6-preset/Custom modal
    await page.locator('[data-testid="nav-reports"]').click();
    await page.waitForSelector('[data-testid="reports-list"]');
    assert.ok(page.url().includes('/reports'), `Expected /reports URL, got: ${page.url()}`);
    await assertZeroNativeSelects('Reports Page');
    const reportTabs = page.locator('[data-testid="reports-list"] [data-report-id]');
    assert.equal(await reportTabs.count(), 2, 'Expected 2 seeded reports in standalone Reports switcher');
    // Switch to the weekly report (contains long Chinese evidence pill) and verify Visual vs Plain mode + single-line anti-overflow
    await page.locator('[data-testid="reports-list"] [data-report-id]', { hasText: '周报' }).click();
    await page.waitForSelector('[data-testid="report-view-toggle"]');
    await page.waitForSelector('.report-kpi-grid');
    await page.waitForSelector('.report-chart-card');
    assert.ok(await page.locator('[data-testid="report-export-pdf"]').isVisible(), 'Reports toolbar should expose 导出 PDF button');
    assert.equal(
      await page.locator('[data-testid="report-view-toggle"] [data-view-mode="visual"]').getAttribute('aria-selected'),
      'true',
      'Reports page should default to visual view mode',
    );
    const weeklyReportText = await page.locator('.page-reports').innerText();
    assert.ok(weeklyReportText.includes('本周工作复盘'), `Expected weekly report after clicking 周报, got: ${weeklyReportText}`);
    await assertEvidencePillsSingleLine('Reports Page (Weekly Visual)');
    // Switch to Plain Text mode -> KPI & charts hide, prose and single-line evidence pills remain intact
    await page.locator('[data-testid="report-view-toggle"] [data-view-mode="plain"]').click();
    assert.equal(await page.locator('.report-kpi-grid').count(), 0, 'Plain text mode must hide .report-kpi-grid');
    assert.equal(await page.locator('.report-chart-card').count(), 0, 'Plain text mode must hide .report-chart-card');
    assert.ok((await page.locator('.page-reports').innerText()).includes('本周工作复盘'));
    await assertEvidencePillsSingleLine('Reports Page (Weekly Plain)');
    // Switch back to Visual mode
    await page.locator('[data-testid="report-view-toggle"] [data-view-mode="visual"]').click();
    await page.waitForSelector('.report-kpi-grid');
    // Switch to the daily report and verify content updates
    await page.locator('[data-testid="reports-list"] [data-report-id]', { hasText: '日报' }).click();
    await page.waitForTimeout(120);
    const dailyReportText = await page.locator('.page-reports').innerText();
    assert.ok(dailyReportText.includes('昨日工作小结'), `Expected daily report after clicking 日报, got: ${dailyReportText}`);

    await page.locator('[data-testid="generate-report-btn"]').click();
    await page.waitForSelector('[data-testid="report-period-picker"]');
    await assertZeroNativeSelects('Report Modal');
    const reportModalText = await page.locator('.modal-sheet').innerText();
    assert.ok(!reportModalText.includes('经本地 MCP 写回'), 'Report modal must drop defensive MCP writeback patch copy');
    assert.ok(!reportModalText.includes('不会覆盖你手动编辑'), 'Report modal must drop defensive manual-edit patch copy');
    const pickerText = await page.locator('[data-testid="report-period-picker"]').innerText();
    for (const granLabel of ['日报', '周报', '月报', '年报', '自定义']) {
      assert.ok(pickerText.includes(granLabel), `Report period picker missing granularity "${granLabel}": ${pickerText}`);
    }
    await page.waitForSelector('[data-testid="report-date-stepper"]');
    await page.locator('[data-report-granularity="day"]').click();
    assert.ok(
      (await page.locator('[data-testid="report-period-badge"]').innerText()).includes('日报'),
      'Day granularity should show 日报 badge',
    );
    const stepNext = page.locator('[data-testid="report-step-next"]');
    const stepPrev = page.locator('[data-testid="report-step-prev"]');
    const stepLabel = page.locator('[data-testid="report-stepper-label"]');
    assert.ok((await stepLabel.innerText()).includes('今天'), 'Day granularity at offset 0 should show 今天');
    assert.equal(await stepNext.isDisabled(), true, 'Next stepper button should be disabled at offset 0');
    await stepPrev.click();
    assert.ok((await stepLabel.innerText()).includes('昨天'), 'Stepping prev from 今天 should show 昨天');
    assert.equal(await stepNext.isDisabled(), false, 'Next stepper button should enable after stepping prev');
    await stepNext.click();
    assert.ok((await stepLabel.innerText()).includes('今天'), 'Stepping next from 昨天 should return to 今天');

    await page.locator('[data-report-granularity="month"]').click();
    assert.ok(
      (await page.locator('[data-testid="report-period-badge"]').innerText()).includes('月报'),
      'Month granularity should show 月报 badge',
    );
    assert.ok((await stepLabel.innerText()).includes('本月'), 'Month granularity at offset 0 should show 本月');

    await page.locator('[data-report-granularity="year"]').click();
    assert.ok(
      (await page.locator('[data-testid="report-period-badge"]').innerText()).includes('年报'),
      'Year granularity should show 年报 badge',
    );
    assert.ok((await stepLabel.innerText()).includes('今年'), 'Year granularity at offset 0 should show 今年');

    await page.locator('[data-report-granularity="custom"]').click();
    await page.waitForSelector('[data-testid="report-custom-range"]');
    await page.locator('[data-testid="report-custom-start"]').fill('2026-12-01');
    await page.locator('[data-testid="report-custom-end"]').fill('2026-12-12');
    const customMonthly = await page.locator('[data-testid="report-period-summary"]').innerText();
    assert.ok(
      customMonthly.includes('12 天') && !customMonthly.includes('共 12 天') && customMonthly.includes('月报'),
      `Expected 12-day monthly range without "共", got: ${customMonthly}`,
    );
    await page.locator('[data-testid="report-custom-start"]').fill('2026-12-15');
    await page.locator('[data-testid="report-custom-end"]').fill('2026-12-10');
    await page.waitForSelector('[data-testid="report-period-error"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-sheet', { state: 'detached' });

    // 3. INSIGHTS PAGE: Unread dot clears on click, Markdown action card (no <pre>), Active Hours + 00-05 legend, single-line evidence pills
    await page.goto(`${baseUrl}/insights`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.insight-lens-bar');
    await assertZeroNativeSelects('Insights');
    await assertEvidencePillsSingleLine('Insights Page');
    const insightsText = await page.locator('.page-me').innerText();
    assert.ok(!insightsText.includes('美军'), 'Insights page must not contain banned copy');
    assert.ok(!insightsText.includes('仅本地可见'), 'Insights header must not display 仅本地可见 subtitle');
    assert.ok(!insightsText.includes('纯讨论占比'), 'Insights metric must be renamed from 纯讨论占比');
    assert.ok(insightsText.includes('问答与讨论'), 'Insights metric must display 问答与讨论');
    assert.ok(insightsText.includes('全天活跃时段'), 'Insights page must display 全天活跃时段');
    assert.ok(insightsText.includes('深夜 00–05 点'), 'Insights rhythm legend must show 00–05 late night');
    // Small-share agent (sessions > 0, rounded share === 0) must render "<1%" instead of "0%" with session count tooltip
    const openCodeShareBtn = page.locator('[data-agent-share="opencode"]');
    assert.ok(await openCodeShareBtn.isVisible(), 'Tiny-share opencode agent must appear in Agents Used row');
    const openCodeShareText = await openCodeShareBtn.innerText();
    assert.ok(openCodeShareText.includes('<1%'), `Expected <1% for tiny-share agent, got: ${openCodeShareText}`);
    assert.ok(!openCodeShareText.includes('0%'), `Must not display 0% for active agent, got: ${openCodeShareText}`);
    const openCodeTitle = await openCodeShareBtn.getAttribute('title');
    assert.ok(openCodeTitle?.includes('1 场对话'), `Expected session count tooltip, got: ${openCodeTitle}`);
    assert.equal(await page.locator('.insight-action-card pre').count(), 0, 'Bottom action card must not use <pre>');
    assert.ok(await page.locator('.insight-action-card').isVisible(), 'Bottom action card should render via MarkdownView');
    assert.ok(
      await page.locator('.insight-action-callout').first().isVisible(),
      '→ 怎么做： action line should render as styled .insight-action-callout',
    );
    const methodPillText = await page.locator('[data-testid="insight-method-pill"]').innerText();
    assert.ok(
      methodPillText.includes('阿吉里斯双环学习'),
      `Expected restrained methodology pill on Habits & Rules, got: ${methodPillText}`,
    );
    assert.equal(
      await page.locator('.agent-fallback-badge').count(),
      0,
      'Connected agents must render official SVG marks, never text fallback badges',
    );

    // 24h Rhythm & 12-Week Heatmap hover stability guard: 0px layout shift on short/empty bars + non-pointer cursor
    const rhythmBars = page.locator('[data-testid="rhythm-24h-bars"]');
    const rhythmTopBefore = (await rhythmBars.boundingBox())?.y ?? 0;
    const col6 = rhythmBars.locator('[data-hour="6"]');
    const col6Cursor = await col6.evaluate((el) => getComputedStyle(el).cursor);
    assert.equal(col6Cursor, 'default', `24h rhythm bar should use default cursor, got: ${col6Cursor}`);
    for (const hr of [6, 10, 2]) {
      const col = rhythmBars.locator(`[data-hour="${hr}"]`);
      const box = await col.boundingBox();
      assert.ok(box && box.height >= 90, `24h rhythm column ${hr} should be full-height hitbox, got ${box?.height}`);
      // Hover near the top of the full-height column (above short bars!)
      await page.mouse.move(box.x + box.width / 2, box.y + 12);
      await page.waitForTimeout(60);
      const topAfter = (await rhythmBars.boundingBox())?.y ?? 0;
      assert.ok(
        Math.abs(topAfter - rhythmTopBefore) < 0.5,
        `24h rhythm hover on hour ${hr} shifted chart vertically (${rhythmTopBefore} -> ${topAfter})`,
      );
      const statText = await page.locator('[data-testid="rhythm-24h-stat"]').innerText();
      assert.ok(
        statText.startsWith(`${String(hr).padStart(2, '0')}:00`),
        `Expected 24h rhythm stat to update for hour ${hr}, got: ${statText}`,
      );
    }
    await page.mouse.move(10, 10);
    await page.waitForTimeout(60);
    const rhythmTopReset = (await rhythmBars.boundingBox())?.y ?? 0;
    assert.ok(
      Math.abs(rhythmTopReset - rhythmTopBefore) < 0.5,
      `24h rhythm reset shifted chart vertically (${rhythmTopBefore} -> ${rhythmTopReset})`,
    );

    const heatmapGrid = page.locator('[data-testid="heatmap-grid"]');
    const heatmapBox = await heatmapGrid.boundingBox();
    const rhythmBox = await rhythmBars.boundingBox();
    assert.ok(
      heatmapBox && rhythmBox && Math.abs((rhythmBox.y + rhythmBox.height) - (heatmapBox.y + heatmapBox.height)) <= 12,
      `24h rhythm bars bottom (${rhythmBox ? rhythmBox.y + rhythmBox.height : 0}) should align closely with 12-week heatmap bottom (${heatmapBox ? heatmapBox.y + heatmapBox.height : 0})`,
    );
    const heatmapTopBefore = heatmapBox?.y ?? 0;
    await heatmapGrid.locator('.hcell').last().hover();
    await page.waitForTimeout(60);
    const heatmapTopAfter = (await heatmapGrid.boundingBox())?.y ?? 0;
    assert.ok(
      Math.abs(heatmapTopAfter - heatmapTopBefore) < 0.5,
      `12-week heatmap hover shifted grid vertically (${heatmapTopBefore} -> ${heatmapTopAfter})`,
    );
    await page.mouse.move(10, 10);

    // Second lens (卡点与作息) is unread initially -> blue dot visible; clicking it clears the unread dot!
    const lensBarText = await page.locator('.insight-lens-bar').innerText();
    for (const expectedTab of ['习惯与规则', '时间与投入', '决策与取舍', '卡点与作息']) {
      assert.ok(lensBarText.includes(expectedTab), `Insights lens bar missing "${expectedTab}": ${lensBarText}`);
    }
    const aarTab = page.locator('.insight-lens-tab', { hasText: '卡点与作息' });
    assert.equal(await aarTab.locator('.insight-lens-dot').count(), 1, 'Unread lens should display blue dot');
    await aarTab.click();
    await page.waitForTimeout(100);
    assert.equal(await aarTab.locator('.insight-lens-dot').count(), 0, 'Viewing lens should immediately clear unread dot');

    // Evidence pill shows real session title (truncated at 22 chars + full title in tooltip, NOT raw UUID)
    const evidencePill = page.locator('.evidence-pill').first();
    const pillText = await evidencePill.innerText();
    const pillTitle = await evidencePill.getAttribute('title');
    assert.ok(pillText.includes('Verify alpha main'), `Expected real session title on pill, got: ${pillText}`);
    assert.ok(pillTitle?.includes('Verify alpha main branch build'), `Expected full session title in tooltip, got: ${pillTitle}`);
    await evidencePill.click();

    // 4. SESSION DRAWER: MacSelect (0 <select>), Esc isolation (closes menu first, then drawer)
    await page.waitForSelector('.right-drawer-panel');
    await assertZeroNativeSelects('SessionDrawer');
    const macSelectTrigger = page.locator('.right-drawer-panel .mac-select-trigger').first();
    await macSelectTrigger.click();
    await page.waitForSelector('.mac-select-menu');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.mac-select-menu', { state: 'detached' });
    assert.equal(await page.locator('.right-drawer-panel').count(), 1, 'First Esc must close MacSelect without closing drawer');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.right-drawer-panel', { state: 'detached' });

    // 5. TOPIC DETAIL: Empty manual progress editor + populated progress archive
    await page.goto(`${baseUrl}/topics/${encodeURIComponent(tEmpty.id)}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.page-detail');
    await assertZeroNativeSelects('TopicDetail Empty');
    await page.getByRole('button', { name: '手动填写' }).click();
    await page.waitForSelector('.page-detail textarea');

    await page.goto(`${baseUrl}/topics/${encodeURIComponent(tAlpha.id)}`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.page-detail');
    const topicText = await page.locator('.page-detail').innerText();
    assert.ok(topicText.includes('Auth refactor merged'), 'TopicDetail should display seeded milestone');
    assert.ok(topicText.includes('当前进展') && !topicText.includes('当前进展与脉络'), 'TopicDetail must use plain 当前进展');

    // Missing topic shows friendly fallback with "返回今天" button instead of blank screen
    expectingNotFoundProbe = true;
    await page.goto(`${baseUrl}/topics/non-existent-topic-id`, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-testid="topic-not-found"]');
    expectingNotFoundProbe = false;
    await page.locator('[data-testid="topic-not-found"] button', { hasText: '返回今天' }).click();
    await page.waitForSelector('.today-timeline');

    // 6. JOBDOCK GEOMETRY GUARD: long model name + 150.0K tokens + Undo/Hide/Dismiss buttons must NEVER overlap
    await page.goto(`${baseUrl}/insights`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.insight-lens-bar');
    await page.locator('.insight-lens-tab', { hasText: '时间与投入' }).click();
    await page.getByRole('button', { name: '生成洞察' }).click();
    await page.waitForSelector('.modal-sheet');
    await page.waitForSelector('[data-runner-id="agy"]');
    const insightModalText = await page.locator('.modal-sheet').innerText();
    assert.ok(!insightModalText.includes('仅本地可见'), 'Insight confirm modal must drop 仅本地可见 patch copy');
    const scopeToggle = page.locator('[data-testid="insight-scope-toggle"]');
    assert.ok(await scopeToggle.isVisible(), 'Insight confirm modal should offer Current vs All 4 Lenses toggle');
    await scopeToggle.getByRole('button', { name: '全部 4 个视角' }).click();
    assert.ok(
      await page.locator('[data-testid="insight-all-lenses-summary"]').isVisible(),
      'Selecting All 4 Lenses should display all 4 perspectives summary',
    );
    await scopeToggle.getByRole('button', { name: '当前视角' }).click();
    await page.locator('.modal-sheet .runner-row-btn', { hasText: 'Antigravity CLI' }).click();
    await page.locator('.modal-sheet .mac-btn-primary').click();
    await page.waitForSelector('.job-dock');
    await page.waitForFunction(
      () => {
        const dock = document.querySelector('.job-dock');
        return Boolean(dock && dock.textContent?.includes('已完成') && dock.textContent?.includes('150.0K tokens'));
      },
      { timeout: 10_000 },
    );

    const assertNoHorizontalOverlap = async (infoSel, actionsSel, label) => {
      const box = await page.evaluate(
        ({ iSel, aSel }) => {
          const info = document.querySelector(iSel);
          const actions = document.querySelector(aSel);
          if (!info || !actions) return null;
          const ir = info.getBoundingClientRect();
          const ar = actions.getBoundingClientRect();
          const infoStyle = getComputedStyle(info);
          const childMaxRight = [...info.querySelectorAll('*')].reduce((acc, el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 ? Math.max(acc, r.right) : acc;
          }, ir.left);
          return {
            infoRight: ir.right,
            actionsLeft: ar.left,
            overflow: infoStyle.overflowX,
            childMaxRight,
          };
        },
        { iSel: infoSel, aSel: actionsSel },
      );
      assert.ok(box, `${label}: missing info or actions container`);
      assert.ok(
        box.infoRight <= box.actionsLeft + 0.5,
        `${label}: left info (${box.infoRight}) overlapped right actions (${box.actionsLeft})`,
      );
      assert.equal(box.overflow, 'hidden', `${label}: left info container must clip overflow`);
      assert.ok(
        box.childMaxRight <= box.actionsLeft + 0.5,
        `${label}: inner text (${box.childMaxRight}) bled into right actions (${box.actionsLeft})`,
      );
    };

    // Collapsed JobDock geometry (with 150.0K tokens + long model + Undo + Logs + Dismiss)
    await assertNoHorizontalOverlap('[data-testid="job-dock-info"]', '[data-testid="job-dock-actions"]', 'JobDock collapsed bar');

    // Expand JobDock logs panel and verify BOTH top header and bottom bar have zero overlap & no duplicate token readout
    await page.locator('.job-dock [data-testid="job-dock-actions"] button', { hasText: '日志' }).click();
    await page.waitForSelector('.job-dock-panel');
    const headText = await page.locator('[data-testid="job-dock-head-info"]').innerText();
    const bottomText = await page.locator('[data-testid="job-dock-info"]').innerText();
    assert.ok(headText.includes('复盘时间与投入'), `Expected friendly display name in JobDock header, got: ${headText}`);
    assert.ok(!headText.includes('insight-drucker'), `JobDock header must not show raw skill slug, got: ${headText}`);
    assert.ok(headText.includes('150.0K tokens'), `Expected 150.0K tokens in expanded header, got: ${headText}`);
    assert.ok(!bottomText.includes('150.0K tokens'), `Expanded bottom bar must not duplicate tokens, got: ${bottomText}`);
    await assertNoHorizontalOverlap('[data-testid="job-dock-head-info"]', '[data-testid="job-dock-head-actions"]', 'JobDock expanded header');
    await assertNoHorizontalOverlap('[data-testid="job-dock-info"]', '[data-testid="job-dock-actions"]', 'JobDock expanded bottom bar');

    if (process.env.E2E_JOBDOCK_SCREENSHOT) {
      await page.screenshot({ path: process.env.E2E_JOBDOCK_SCREENSHOT });
    }

    // Collapse JobDock logs panel before interacting with page content behind it
    await page.locator('[data-testid="job-dock-head-actions"] button[title="收起日志"]').click();
    await page.waitForSelector('.job-dock-panel', { state: 'detached' });

    // Reopening RunConfirmModal after saving Antigravity CLI must start collapsed on runner-collapsed-row
    await page.locator('.insight-lens-tab', { hasText: '决策与取舍' }).click();
    await page.getByRole('button', { name: '生成洞察' }).click();
    const collapsedRow = page.locator('[data-testid="runner-collapsed-row"]');
    await collapsedRow.waitFor();
    const collapsedText = await collapsedRow.innerText();
    assert.ok(collapsedText.includes('Antigravity CLI') && collapsedText.includes('切换'), `Expected collapsed saved CLI row, got: ${collapsedText}`);
    await collapsedRow.click();
    await page.waitForSelector('[data-runner-id="claude"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-sheet', { state: 'detached' });

    // 6b. SETTINGS -> SOURCES: per-agent sync toggle + inline clear-index confirmation
    await page.getByRole('button', { name: '设置' }).click();
    await page.waitForSelector('.modal-sheet');
    // Wait for async /api/sources to render host & agent rows before querying toggles
    await page.waitForSelector('[data-testid="agent-toggle-laptop-opencode"]');
    const ocToggle = page.locator('[data-testid="agent-toggle-laptop-opencode"]');
    const ocClear = page.locator('[data-testid="agent-clear-laptop-opencode"]');
    assert.ok(await ocToggle.isVisible(), 'Per-agent toggle for laptop/opencode must be visible');
    assert.ok(await ocClear.isVisible(), 'Per-agent clear button for laptop/opencode must be visible');
    await ocToggle.click();
    await page.waitForSelector('[data-testid="agent-clear-confirm"]');
    const clearPromptText = await page.locator('[data-testid="agent-clear-confirm"]').innerText();
    assert.ok(clearPromptText.includes('已停用 OpenCode 同步'), `Expected after-disable prompt, got: ${clearPromptText}`);
    assert.ok(clearPromptText.includes('不动原软件文件'), `Expected source-safety assurance, got: ${clearPromptText}`);
    assert.ok((await ocToggle.innerText()).includes('停用'), 'Toggle should immediately reflect disabled state');
    await page.locator('[data-testid="agent-clear-confirm-btn"]').click();
    await page.waitForSelector('[data-testid="agent-clear-confirm"]', { state: 'detached' });
    assert.equal(await ocClear.count(), 0, 'Cleared agent should no longer display Clear button');

    // Add-SSH form displays clear field labels
    await page.locator('[data-testid="add-ssh-host-btn"]').click();
    const sshFormText = await page.locator('.modal-sheet').innerText();
    assert.ok(sshFormText.includes('SSH 连接地址（别名或 user@host）'), 'SSH form should show explicit SSH Target label');
    assert.ok(sshFormText.includes('备注名称（展示用）'), 'SSH form should show explicit Display Name label');

    // MCP & Skills tab shows public npx skills add useidid/idid (never leaks local tmp path)
    await page.locator('.modal-sheet .mac-seg-btn', { hasText: 'MCP & Skills' }).click();
    const mcpTabText = await page.locator('.modal-sheet').innerText();
    assert.ok(mcpTabText.includes('npx skills add useidid/idid'), `Expected public npx skills command, got: ${mcpTabText}`);
    assert.ok(!mcpTabText.includes(`npx skills add ${rootDir}`), 'MCP tab must not leak local repo path in npx skills command');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal-sheet', { state: 'detached' });

    // 6b2. SETTINGS -> SOURCES OVERFLOW REGRESSION: 3 hosts (local + 2 SSH) in 1280x720 viewport must scroll cleanly without clipping Test/Save buttons
    const multiHostConfigPath = join(tmpDir, 'multi-host-config.json');
    writeFileSync(
      multiHostConfigPath,
      JSON.stringify({
        hosts: [
          { name: 'local', agents: ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'], roots: {} },
          { name: 'linux-vm-1', ssh: 'linux-vm-1', agents: ['claude-code', 'codex', 'opencode', 'dsh'], roots: {} },
          { name: 'linux-vm-2', ssh: 'linux-vm-2', agents: ['claude-code', 'codex', 'antigravity', 'pi'], roots: {} },
        ],
        privacy: [],
      }),
    );
    const { server: multiHostServer } = createHttpServer({
      db,
      dbPath,
      configPath: multiHostConfigPath,
      repoDir: rootDir,
      staticDir: join(rootDir, 'web', 'dist'),
      timezone: 'UTC',
      runnerOptions: { detectFn: mockDetectFn },
    });
    await new Promise((r) => multiHostServer.listen(0, '127.0.0.1', r));
    try {
      const multiPort = multiHostServer.address().port;
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`http://127.0.0.1:${multiPort}/today`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: '设置' }).click();
      await page.waitForSelector('[data-testid="settings-scroll-body"]');
      await page.waitForSelector('[data-testid="add-ssh-host-btn"]');
      const addBtn = page.locator('[data-testid="add-ssh-host-btn"]');
      await addBtn.scrollIntoViewIfNeeded();
      await addBtn.click();
      await page.waitForSelector('[data-testid="add-ssh-host-form"]');
      await page.waitForTimeout(350);
      await page.locator('[data-testid="ssh-target-input"]').fill('linux-vm-3');
      // Scroll to bottom of modal body and verify both Test Connection & Save & Sync buttons are fully visible and unclipped
      const scrollBody = page.locator('[data-testid="settings-scroll-body"]');
      await scrollBody.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(100);
      const scrollBox = await scrollBody.boundingBox();
      const testBtn = page.locator('[data-testid="ssh-test-btn"]');
      const saveBtn = page.locator('[data-testid="ssh-save-sync-btn"]');
      const testBox = await testBtn.boundingBox();
      const saveBox = await saveBtn.boundingBox();
      assert.ok(scrollBox && testBox && saveBox, '3-host SSH form buttons must render with non-null bounding boxes');
      assert.ok(testBox.height >= 24 && saveBox.height >= 24, `Buttons must not be compressed/clipped (test=${testBox.height}, save=${saveBox.height})`);
      assert.ok(
        testBox.y >= scrollBox.y - 1 && testBox.y + testBox.height <= Math.min(720, scrollBox.y + scrollBox.height + 1),
        `Test Connection button must sit inside visible scroll viewport (btn=${testBox.y}..${testBox.y + testBox.height}, scroll=${scrollBox.y}..${scrollBox.y + scrollBox.height})`,
      );
      assert.ok(
        saveBox.y >= scrollBox.y - 1 && saveBox.y + saveBox.height <= Math.min(720, scrollBox.y + scrollBox.height + 1),
        `Save & Sync button must sit inside visible scroll viewport (btn=${saveBox.y}..${saveBox.y + saveBox.height}, scroll=${scrollBox.y}..${scrollBox.y + scrollBox.height})`,
      );
      assert.equal(await testBtn.isDisabled(), false, 'Test Connection button should be enabled & clickable');
      assert.equal(await saveBtn.isDisabled(), false, 'Save & Sync button should be enabled & clickable');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.modal-sheet', { state: 'detached' });
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 });
      await new Promise((r) => multiHostServer.close(r));
    }

    // 6c. DEMO MODE READ-ONLY FRONTEND GUARD: clicking Classify New shows gentle toast, never opens modal or throws
    const { seedDemoDatabase } = await import('../../src/demo.ts');
    const demoZhDb = openDatabase(':memory:');
    seedDemoDatabase(demoZhDb, 'zh');
    const { server: demoModeServer } = createHttpServer({
      db: demoZhDb,
      dbPath: ':memory:',
      demoMode: true,
      repoDir: rootDir,
      staticDir: join(rootDir, 'web', 'dist'),
      timezone: 'UTC',
    });
    await new Promise((r) => demoModeServer.listen(0, '127.0.0.1', r));
    try {
      const demoPort = demoModeServer.address().port;
      await page.goto(`http://127.0.0.1:${demoPort}/today`, { waitUntil: 'networkidle' });
      await page.waitForSelector('.today-timeline');
      await page.getByRole('button', { name: '归类新对话' }).first().click();
      await page.waitForTimeout(150);
      assert.equal(await page.locator('.modal-sheet').count(), 0, 'Demo mode write trigger must not open RunConfirmModal');
      const bodyWithToast = await page.locator('body').innerText();
      assert.ok(
        bodyWithToast.includes('Demo 演示模式仅用于预览'),
        `Expected gentle Demo read-only toast, got: ${bodyWithToast.slice(-200)}`,
      );
    } finally {
      await new Promise((r) => demoModeServer.close(r));
      demoZhDb.close();
    }

    // 6. FIRST-RUN 3-STEP ONBOARDING STRIP (unclassified non-demo DB: visible and dismissible)
    const freshDb = openDatabase(':memory:');
    ingestSession(freshDb, {
      host: 'laptop',
      repoUrl: 'https://github.com/demo/fresh-app',
      statsOnly: false,
      parentId: null,
      session: {
        agent: 'claude-code',
        nativeId: 'fresh-1',
        kind: 'main',
        cwd: '/home/user/projects/fresh-app',
        gitBranch: 'main',
        title: 'First local session',
        extra: null,
        turns: [
          {
            nativeId: 'fresh-1-t1',
            startedAt: now - 20 * 60_000,
            endedAt: now - 15 * 60_000,
            initiator: 'human',
            initiatorRaw: 'typed',
            inputText: 'Setup initial project',
            conclusionText: 'Ready.',
            commentaryText: null,
            status: 'completed',
            model: 'claude-sonnet-4-6',
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            extra: null,
            toolCalls: [],
          },
        ],
        history: ['fresh-1-t1'],
      },
    });
    const { server: freshServer } = createHttpServer({
      db: freshDb,
      dbPath: ':memory:',
      configPath: join(tmpDir, 'fresh-config.json'),
      repoDir: rootDir,
      staticDir: join(rootDir, 'web', 'dist'),
      timezone: 'UTC',
      runnerOptions: { detectFn: mockDetectFn },
    });
    await new Promise((r) => freshServer.listen(0, '127.0.0.1', r));
    try {
      const freshPort = freshServer.address().port;
      await page.goto(`http://127.0.0.1:${freshPort}/today`, { waitUntil: 'networkidle' });
      await page.waitForSelector('[data-testid="onboarding-strip"]');
      const stripText = await page.locator('[data-testid="onboarding-strip"]').innerText();
      assert.ok(stripText.includes('3 步快速开始') && stripText.includes('归类新对话'), `Unexpected onboarding strip: ${stripText}`);
      await page.locator('[data-testid="onboarding-strip"] button[aria-label="关闭指引"]').click();
      await page.waitForSelector('[data-testid="onboarding-strip"]', { state: 'detached' });
    } finally {
      await new Promise((r) => freshServer.close(r));
      freshDb.close();
    }

    assert.deepEqual(pageErrors, [], `Uncaught JS errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(httpErrors, [], `HTTP >= 400 errors: ${httpErrors.join('; ')}`);
    console.log('E2E_CHECK: PASS (Today, Organize Modal, Calendar Repo & View Popover, ShareCard Light, Insights Unread/Markdown/Titles, SessionDrawer Esc Isolation, TopicDetail, JobDock Zero-Overlap Geometry — 0 JS/console/HTTP errors, 0 native <select>)');
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('E2E_CHECK: FAIL');
  console.error(err);
  process.exit(1);
});
