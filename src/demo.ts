import type { DatabaseSync } from 'node:sqlite';
import { setTopicLinks, upsertTopic, writeAnnotation, writeInsight, writeTopicProgress } from './core/write.ts';
import { ingestSession } from './ingest.ts';
import { formatLocal, parseTime } from './time.ts';
import type { Agent, Ms, ParsedToolCall, ParsedTurn } from './types.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function localDayStartMs(at: Ms, timezone: string): Ms {
  const day = formatLocal(at, timezone).slice(0, 10);
  return parseTime(day, timezone);
}

function makeTool(
  id: string,
  name: string,
  category: ParsedToolCall['category'],
  target: string,
  startedAt: Ms,
  durMs: number,
  ok = true,
  errorText: string | null = null,
): ParsedToolCall {
  return {
    nativeId: id,
    name,
    category,
    target,
    ok,
    startedAt,
    endedAt: startedAt + durMs,
    approvedBy: 'auto',
    outputBytes: 1280,
    errorText,
  };
}

function makeTurn(
  nativeId: string,
  startedAt: Ms,
  durMs: number,
  inputText: string,
  conclusionText: string,
  opts: {
    status?: ParsedTurn['status'];
    model?: string;
    toolCalls?: ParsedToolCall[];
    inputTokens?: number;
    outputTokens?: number;
    commentaryText?: string | null;
  } = {},
): ParsedTurn {
  return {
    nativeId,
    startedAt,
    endedAt: startedAt + durMs,
    initiator: 'human',
    initiatorRaw: 'typed',
    inputText,
    conclusionText,
    commentaryText: opts.commentaryText ?? null,
    status: opts.status ?? 'completed',
    model: opts.model ?? 'claude-sonnet-4-6',
    inputTokens: opts.inputTokens ?? 4200,
    outputTokens: opts.outputTokens ?? 960,
    cacheReadTokens: 18500,
    cacheWriteTokens: 1100,
    extra: null,
    toolCalls: opts.toolCalls ?? [],
  };
}

export interface DemoSeedOptions {
  now?: Ms;
  timezone?: string;
  lang?: 'en' | 'zh';
}

export interface DemoSeedResult {
  sessions: number;
  topics: number;
  insights: number;
  lang: 'en' | 'zh';
}

/**
 * Seeds a completely synthetic, privacy-clean multi-machine / multi-agent dataset
 * into `db` for `npm run demo` and open-source preview screenshots.
 */
export function seedDemoDatabase(db: DatabaseSync, opts: DemoSeedOptions = {}): DemoSeedResult {
  const tz = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const lang: 'en' | 'zh' = opts.lang ?? 'en';
  const isZh = lang === 'zh';
  const now = opts.now ?? Date.now();
  const todayStart = localDayStartMs(now, tz);
  const elapsedTodayMs = Math.max(0, now - todayStart);
  const rand = mulberry32(20260412);

  // Determine Monday of the current week in local timezone
  const todayDateStr = formatLocal(todayStart, tz).slice(0, 10);
  const [yy, mm, dd] = todayDateStr.split('-').map(Number);
  const weekday = new Date(Date.UTC(yy!, mm! - 1, dd!)).getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMon = (weekday + 6) % 7;

  // --- 1. Relatable 2-Level Topics (100% pure natural ZH / natural EN; deterministic IDs shared across EN/ZH) ---
  const tWork = upsertTopic(db, {
    createId: 'demo-topic-work',
    name: isZh ? '主业项目' : 'Main Product',
    source: 'model',
  });
  const tSide = upsertTopic(db, {
    createId: 'demo-topic-side',
    name: isZh ? '个人工具' : 'Side Projects',
    source: 'model',
  });

  const tCheckout = upsertTopic(db, {
    createId: 'demo-topic-checkout',
    name: isZh ? '订单与支付稳定性' : 'Checkout & Billing',
    parentId: tWork.id,
    status: 'active',
    source: 'model',
  });
  const tAdmin = upsertTopic(db, {
    createId: 'demo-topic-admin',
    name: isZh ? '管理后台改版' : 'Dashboard Redesign',
    parentId: tWork.id,
    status: 'active',
    source: 'model',
  });
  const tAuth = upsertTopic(db, {
    createId: 'demo-topic-auth',
    name: isZh ? '登录安全升级' : 'Auth Migration',
    parentId: tWork.id,
    status: 'done',
    source: 'user',
  });
  const tBlog = upsertTopic(db, {
    createId: 'demo-topic-blog',
    name: isZh ? '博客与文档站' : 'Personal Blog & Docs',
    parentId: tSide.id,
    status: 'active',
    source: 'model',
  });
  const tScripts = upsertTopic(db, {
    createId: 'demo-topic-scripts',
    name: isZh ? '本机效率脚本' : 'Local Scripts',
    parentId: tSide.id,
    status: 'active',
    source: 'model',
  });
  const tOpenApi = upsertTopic(db, {
    createId: 'demo-topic-openapi',
    name: isZh ? '接口文档自动生成' : 'OpenAPI Spec Generation',
    parentId: tWork.id,
    status: 'planned',
    source: 'user',
  });
  const tTemplates = upsertTopic(db, {
    createId: 'demo-topic-templates',
    name: isZh ? '自定义复盘模板整理' : 'Custom Review Templates',
    parentId: tSide.id,
    status: 'planned',
    source: 'user',
  });

  const REPOS = {
    shop: { repoUrl: 'https://github.com/acme-dev/shop-api', cwd: '/Users/dev/projects/shop-api' },
    admin: { repoUrl: 'https://github.com/acme-dev/admin-web', cwd: '/Users/dev/projects/admin-web' },
    blog: { repoUrl: 'https://github.com/acme-dev/my-blog', cwd: '/Users/dev/projects/my-blog' },
    scripts: { repoUrl: 'https://github.com/acme-dev/dev-scripts', cwd: '/Users/dev/projects/dev-scripts' },
    notes: { repoUrl: 'https://github.com/acme-dev/notes-lab', cwd: '/Users/dev/projects/notes-lab' },
  };

  let sessionCount = 0;
  const linkQueue: { sessionId: string; topicId: string; reason: string }[] = [];

  const addSession = (spec: {
    nativeId: string;
    agent: Agent;
    host: 'macbook-pro' | 'linux-vm';
    title: string;
    repo: keyof typeof REPOS;
    topicId?: string;
    linkReason?: string;
    summary?: string;
    outcome?: 'active' | 'done' | 'stalled';
    turns: ParsedTurn[];
  }): string => {
    const r = REPOS[spec.repo];
    const { sessionId } = ingestSession(db, {
      host: spec.host,
      repoUrl: r.repoUrl,
      statsOnly: false,
      parentId: null,
      session: {
        agent: spec.agent,
        nativeId: spec.nativeId,
        kind: 'main',
        cwd: r.cwd,
        gitBranch: 'main',
        title: spec.title,
        extra: null,
        turns: spec.turns,
        history: spec.turns.map((t) => t.nativeId),
      },
    });
    sessionCount += 1;
    if (spec.topicId) {
      linkQueue.push({
        sessionId,
        topicId: spec.topicId,
        reason: spec.linkReason ?? (isZh ? '根据仓库和对话内容归入' : 'Matched repository and session goal'),
      });
    }
    if (spec.summary) {
      writeAnnotation(db, {
        kind: 'summary',
        sessionId,
        startTurnId: null,
        endTurnId: null,
        value: { text: spec.summary },
        source: 'model',
        engine: 'demo-seed',
      });
    }
    if (spec.outcome) {
      writeAnnotation(db, {
        kind: 'outcome',
        sessionId,
        startTurnId: null,
        endTurnId: null,
        value: { state: spec.outcome },
        source: 'model',
        engine: 'demo-seed',
      });
    }
    return sessionId;
  };

  // --- 2. Hero Sessions (Today + Current Week + Late-Night Flake + Done + Stalled) ---
  const latestTodayOffset = Math.min(elapsedTodayMs - 12 * MIN, 17.5 * HOUR);
  const todayAnchor = (hoursBeforeLatest: number, fallbackHour: number): Ms => {
    if (latestTodayOffset >= 6 * HOUR) {
      return todayStart + Math.max(25 * MIN, latestTodayOffset - hoursBeforeLatest * HOUR);
    }
    const scaled = Math.max(5 * MIN, elapsedTodayMs - (hoursBeforeLatest + 0.3) * 18 * MIN);
    return todayStart + Math.min(scaled, Math.max(5 * MIN, fallbackHour * HOUR));
  };

  // Hero 1 (Today): Checkout & Billing — duplicate coupon charge fix (Claude Code @ macbook-pro)
  const t1Start = todayAnchor(6.5, 9.5);
  const sCouponFix = addSession({
    nativeId: 'demo-coupon-fix-01',
    agent: 'claude-code',
    host: 'macbook-pro',
    title: isZh ? '排查优惠券并发下单重复扣款的问题' : 'Fix duplicate coupon charge when users double-click checkout',
    repo: 'shop',
    topicId: tCheckout.id,
    summary: isZh
      ? '定位到连点提交订单时优惠券核销没加唯一约束，补上行锁和复现测试后已验证解决。'
      : 'Found missing uniqueness guard when checkout is clicked twice; added transaction lock and passing regression tests.',
    outcome: 'done',
    turns: [
      makeTurn(
        'cp-1',
        t1Start,
        4 * MIN,
        isZh
          ? '用户快速连点提交订单时，同一张优惠券偶尔被扣了两次。先看 src/orders/checkout.ts，写一条并发单测把问题复现出来。'
          : 'Users who double-click "Place Order" occasionally get charged twice on the same coupon. Check src/orders/checkout.ts and write a test that reproduces it first.',
        isZh
          ? '已在 test/checkout.test.ts 稳定复现：两个请求几乎同时读到优惠券状态为可用，各自进了扣款分支。'
          : 'Reproduced in test/checkout.test.ts: two overlapping requests both read the coupon as unused before either commits.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-cp-1', 'Read', 'file_read', 'src/orders/checkout.ts', t1Start + 10_000, 3_000),
            makeTool('tc-cp-2', 'Edit', 'file_edit', 'test/checkout.test.ts', t1Start + 45_000, 12_000),
            makeTool('tc-cp-3', 'Bash', 'shell', 'npm test -- checkout', t1Start + 90_000, 18_000, false, 'AssertionError: expected 1 redemption, received 2'),
          ],
        },
      ),
      makeTurn(
        'cp-2',
        t1Start + 8 * MIN,
        7 * MIN,
        isZh
          ? '定位很清楚。把优惠券核销放进同一个数据库事务里，按条件更新状态并在重复提交时返回友好提示。'
          : 'Clear cause. Move coupon redemption into a single transaction with a conditional update and return a clean retry message on duplicates.',
        isZh
          ? '已修改 src/orders/checkout.ts 和 src/orders/coupons.ts，改用条件更新保证只成功一次，重复请求直接返回原订单号。全部 28 条下单测试通过。'
          : 'Updated src/orders/checkout.ts and src/orders/coupons.ts with an atomic status update so duplicate submits return the original order cleanly. All 28 checkout tests pass.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-cp-4', 'Edit', 'file_edit', 'src/orders/checkout.ts', t1Start + 8.5 * MIN, 25_000),
            makeTool('tc-cp-5', 'Edit', 'file_edit', 'src/orders/coupons.ts', t1Start + 10 * MIN, 18_000),
            makeTool('tc-cp-6', 'Bash', 'shell', 'npm test -- checkout', t1Start + 12 * MIN, 24_000, true),
          ],
        },
      ),
      makeTurn(
        'cp-3',
        t1Start + 18 * MIN,
        5 * MIN,
        isZh
          ? '顺手检查一下前端提交按钮有没有防连点禁用，避免白发多余请求。'
          : 'Check whether the submit button disables while the request is in flight so we avoid redundant calls.',
        isZh
          ? '确认前端已加提交中禁用，并在后端日志里补充了重复拦截计数方便观察。'
          : 'Confirmed the button disables during submit and added a lightweight counter in server logs to monitor duplicate hits.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-cp-7', 'Edit', 'file_edit', 'src/orders/checkout.ts', t1Start + 19 * MIN, 14_000),
          ],
        },
      ),
    ],
  });

  // Hero 2 (Today): Dashboard Redesign — slow order list search query (Codex @ linux-vm)
  const t2Start = todayAnchor(4.2, 12.0);
  const sAdminQuery = addSession({
    nativeId: 'demo-admin-query-02',
    agent: 'codex',
    host: 'linux-vm',
    title: isZh ? '优化后台订单列表慢查询，把打开耗时压到 300ms 内' : 'Speed up slow order list search on the admin dashboard',
    repo: 'admin',
    topicId: tAdmin.id,
    summary: isZh
      ? '给订单状态与下单时间补上联合索引，并改用游标翻页，后台筛选从 2.4 秒降到 180 毫秒。'
      : 'Added a status + created_at composite index and keyset pagination; admin order filtering dropped from 2.4s to 180ms.',
    outcome: 'done',
    turns: [
      makeTurn(
        'ad-1',
        t2Start,
        8 * MIN,
        isZh
          ? '运营反馈后台查近 30 天订单经常要转两三秒，帮我看看 src/server/orders-list.ts 的 SQL 执行计划。'
          : 'Support folks say filtering the last 30 days of orders takes 2–3 seconds. Check the SQL query plan in src/server/orders-list.ts.',
        isZh
          ? '查到两个原因：一是按状态加时间筛选没走索引触发全表扫描，二是翻到第 20 页以后 OFFSET 扫了大量旧记录。'
          : 'Two culprits: filtering by status + date did a full table scan, and deep pagination used large OFFSET values.',
        {
          model: 'gpt-5.3-codex',
          toolCalls: [
            makeTool('tc-ad-1', 'shell', 'shell', 'node scripts/explain-orders.mjs', t2Start + 20_000, 45_000),
            makeTool('tc-ad-2', 'edit_file', 'file_edit', 'src/db/migrations/014_orders_idx.sql', t2Start + 3 * MIN, 35_000),
          ],
        },
      ),
      makeTurn(
        'ad-2',
        t2Start + 10 * MIN,
        8 * MIN,
        isZh
          ? '把联合索引加上，分页改成带上一页末尾 ID 的游标查询，再拿 50 万条测试数据跑一下耗时。'
          : 'Add the composite index, switch pagination to cursor-based queries, and time it against 500k synthetic rows.',
        isZh
          ? '50 万条记录下筛选+翻页平均耗时从 2.4s 降到 180ms，列表接口和前端分页组件回归测试全部通过。'
          : 'Filtered search + pagination dropped from 2.4s to 180ms on 500k rows; API and table tests all pass.',
        {
          model: 'gpt-5.3-codex',
          toolCalls: [
            makeTool('tc-ad-3', 'edit_file', 'file_edit', 'src/server/orders-list.ts', t2Start + 11 * MIN, 45_000),
            makeTool('tc-ad-4', 'shell', 'shell', 'npm test -- orders-list', t2Start + 15 * MIN, 60_000, true),
          ],
        },
      ),
      makeTurn(
        'ad-3',
        t2Start + 20 * MIN,
        6 * MIN,
        isZh
          ? '把导出 CSV 也切到同一套筛选条件，避免界面看到的和导出来的行数对不上。'
          : 'Wire CSV export to the exact same filter builder so exported rows always match the table.',
        isZh
          ? '已统一到 buildOrderFilters()，补了 4 条导出一致性用例。'
          : 'Unified both paths under buildOrderFilters() with 4 new parity tests.',
        {
          model: 'gpt-5.3-codex',
          toolCalls: [
            makeTool('tc-ad-5', 'edit_file', 'file_edit', 'src/server/orders-export.ts', t2Start + 21 * MIN, 30_000),
          ],
        },
      ),
    ],
  });

  // Hero 3 (Today): Personal Blog & Docs — dark mode + sticky TOC (Antigravity @ macbook-pro)
  const t3Start = todayAnchor(2.0, 15.0);
  const sBlogDark = addSession({
    nativeId: 'demo-blog-dark-03',
    agent: 'antigravity',
    host: 'macbook-pro',
    title: isZh ? '给个人博客加上暗黑模式和文章右侧目录跳转' : 'Add dark mode toggle and sticky table of contents to personal blog',
    repo: 'blog',
    topicId: tBlog.id,
    summary: isZh
      ? '补齐博客浅深色一键切换、记住上次选择，以及长文章滚动时的右侧目录高亮跳转。'
      : 'Added persistent light/dark theme toggle and scroll-synced right-rail table of contents for long posts.',
    outcome: 'active',
    turns: [
      makeTurn(
        'bl-1',
        t3Start,
        5 * MIN,
        isZh
          ? '给博客加一个浅色/深色切换按钮，首次访问先跟随系统，手动点过以后记住选择，刷新页面别闪白。'
          : 'Add a light/dark switch to the blog: follow system preference on first visit, remember manual clicks, and prevent a white flash on reload.',
        isZh
          ? '已在 index.html 头部加上极短的主题初始化脚本防止闪白，并用 CSS 变量收齐了代码块和正文的深色配色。'
          : 'Added a tiny pre-paint theme script in index.html to stop flash-of-light and tuned dark palette variables for body text and code blocks.',
        {
          model: 'gemini-3-pro',
          toolCalls: [
            makeTool('tc-bl-1', 'read_file', 'file_read', 'src/styles/theme.css', t3Start + 15_000, 4_000),
            makeTool('tc-bl-2', 'edit_file', 'file_edit', 'src/styles/theme.css', t3Start + 50_000, 22_000),
            makeTool('tc-bl-3', 'edit_file', 'file_edit', 'src/components/ThemeToggle.tsx', t3Start + 2 * MIN, 18_000),
          ],
        },
      ),
      makeTurn(
        'bl-2',
        t3Start + 8 * MIN,
        6 * MIN,
        isZh
          ? '长文章右边加个目录导航，滚动时高亮当前章节，手机窄屏下自动折叠成顶部展开条。'
          : 'Add a sticky right-hand table of contents that highlights the active section on desktop and folds cleanly on mobile.',
        isZh
          ? '已在 src/components/PostToc.tsx 用 IntersectionObserver 实现章节高亮，桌面与窄屏预览都正常。'
          : 'Built src/components/PostToc.tsx with IntersectionObserver active-heading sync and a collapsible mobile strip.',
        {
          model: 'gemini-3-pro',
          toolCalls: [
            makeTool('tc-bl-4', 'edit_file', 'file_edit', 'src/components/PostToc.tsx', t3Start + 9 * MIN, 28_000),
          ],
        },
      ),
    ],
  });

  // Hero 4 (Today, Unclassified!): 1 fresh unclassified pure discussion session
  const t4Start = todayAnchor(0.5, 17.0);
  addSession({
    nativeId: 'demo-unclass-hosting-04',
    agent: 'opencode',
    host: 'macbook-pro',
    title: isZh ? '对比几个轻量静态博客部署方案，选一个省心的' : 'Compare lightweight static hosting options for a personal docs site',
    repo: 'notes',
    turns: [
      makeTurn(
        'uc-1',
        t4Start,
        4 * MIN,
        isZh
          ? '纯静态博客想找个省心免费的托管方案，对比一下 Cloudflare Pages、GitHub Pages 和 Vercel 的自定义域名与国内访问表现。'
          : 'Comparing Cloudflare Pages, GitHub Pages, and Vercel for a simple static blog — what are the real trade-offs on custom domains and build limits?',
        isZh
          ? '个人纯静态站优先选 Cloudflare Pages（不限带宽、预览链接自动生成）；如果只靠 GitHub Actions 构建且零额外配置，GitHub Pages 最简单。'
          : 'Cloudflare Pages wins on unlimited static bandwidth and automatic preview URLs; GitHub Pages is the simplest zero-config option if everything already lives in Actions.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [],
        },
      ),
      makeTurn(
        'uc-2',
        t4Start + 7 * MIN,
        4 * MIN,
        isZh
          ? '如果顺带放几张高清截图，图片缓存和回源配置需要注意什么？'
          : 'Any caching gotchas to watch for if posts include a few high-res Retina PNGs?',
        isZh
          ? '图片文件名带内容哈希时直接设长缓存即可；首页封面图不带哈希的话给 1 小时缓存，更新起来不卡旧图。'
          : 'Use immutable long cache headers for content-hashed assets and a shorter 1-hour TTL for unhashed social preview images so updates propagate fast.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [],
        },
      ),
    ],
  });

  // Hero 5 (Multi-day session this week): Checkout & Billing — webhook idempotency (Codex @ linux-vm)
  const monStart = todayStart - Math.max(2, daysSinceMon) * DAY;
  const sWebhook = addSession({
    nativeId: 'demo-webhook-05',
    agent: 'codex',
    host: 'linux-vm',
    title: isZh ? '给支付回调接口补上幂等校验和失败重试' : 'Add idempotency keys and retry handling for payment webhooks',
    repo: 'shop',
    topicId: tCheckout.id,
    summary: isZh
      ? '补齐支付回调的重复推送拦截和失败队列重试，避免同一笔付款重复发货。'
      : 'Added duplicate webhook deduplication and bounded retry backoff so repeated callbacks never double-fulfill orders.',
    outcome: 'done',
    turns: [
      makeTurn(
        'wh-1',
        monStart + 10.5 * HOUR,
        14 * MIN,
        isZh
          ? '支付渠道偶尔会连续推送两次同样的成功回调，把回调事件 ID 落表去重，重复收到直接返回 200。'
          : 'The payment provider occasionally delivers the same paid webhook twice. Store event IDs to dedupe and return 200 immediately on repeats.',
        isZh
          ? '已新增 webhook_events 唯一键记录，重复回调直接跳过业务处理并返回 200。'
          : 'Added unique webhook_events tracking so duplicate deliveries short-circuit safely with 200 OK.',
        {
          model: 'gpt-5.3-codex',
          toolCalls: [
            makeTool('tc-wh-1', 'edit_file', 'file_edit', 'src/orders/webhook.ts', monStart + 10.6 * HOUR, 3 * MIN),
          ],
        },
      ),
      makeTurn(
        'wh-2',
        monStart + 1 * DAY + 15 * HOUR,
        18 * MIN,
        isZh
          ? '再模拟一次数据库短暂超时，确认回调失败后能按指数退避自动重试且不丢单。'
          : 'Simulate a brief DB timeout and verify failed webhooks retry with backoff without dropping orders.',
        isZh
          ? '模拟 3 次短暂失败后第 4 次自动恢复入账，重复回调和超时回归测试全绿。'
          : 'Verified recovery after 3 simulated transient failures; retry and dedupe tests all pass.',
        {
          model: 'gpt-5.3-codex',
          toolCalls: [
            makeTool('tc-wh-2', 'shell', 'shell', 'npm test -- webhook', monStart + 1 * DAY + 15.1 * HOUR, 8 * MIN, true),
          ],
        },
      ),
    ],
  });

  // Hero 6 (Yesterday — also linked by Daily Report!): Dashboard Redesign — filters & CSV export (Claude Code @ macbook-pro)
  const yestStart = todayStart - 1 * DAY;
  const sAdminFilters = addSession({
    nativeId: 'demo-admin-filters-06',
    agent: 'claude-code',
    host: 'macbook-pro',
    title: isZh ? '重构后台筛选栏和导出 CSV 的交互流程' : 'Rebuild admin table filters and CSV export flow',
    repo: 'admin',
    topicId: tAdmin.id,
    summary: isZh
      ? '把管理后台零散的筛选条件收进统一栏位，并给大数据量 CSV 导出加上进度提示。'
      : 'Consolidated scattered dashboard filters into one clean bar and added progress feedback for large CSV exports.',
    outcome: 'done',
    turns: [
      makeTurn(
        'af-1',
        yestStart + 11 * HOUR,
        11 * MIN,
        isZh
          ? '订单后台筛选条件散在两排，切换状态还会把时间区间重置掉。帮我统一收进 URL 参数里，刷新页面也能保留筛选。'
          : 'Dashboard filters sit across two rows and changing status resets the date range. Sync them to URL query params so reloads keep the filter.',
        isZh
          ? '已收拢到 src/components/OrderFilterBar.tsx 并同步 URL 参数，支持一键重置和分享当前筛选链接。'
          : 'Consolidated into src/components/OrderFilterBar.tsx backed by URL search params with one-click reset and shareable URLs.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-af-1', 'Edit', 'file_edit', 'src/components/OrderFilterBar.tsx', yestStart + 11.1 * HOUR, 2 * MIN),
          ],
        },
      ),
      makeTurn(
        'af-2',
        yestStart + 15 * HOUR,
        9 * MIN,
        isZh
          ? '导出超过一万条订单时按钮卡住没提示，加个导出中状态和完成后的下载提醒。'
          : 'Exporting 10k+ orders looks frozen. Add a loading state and completion toast.',
        isZh
          ? '已补上导出进度提示和失败重试按钮，实测导出 2 万行响应顺畅。'
          : 'Added streaming export progress state and retry notice; verified smoothly on 20k rows.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-af-2', 'Edit', 'file_edit', 'src/components/ExportButton.tsx', yestStart + 15.1 * HOUR, 3 * MIN),
          ],
        },
      ),
    ],
  });

  // Hero 7 (Late-night 01:30 session 2 days ago — real rework/AAR evidence!): DSH @ linux-vm
  const lateDay = todayStart - 2 * DAY;
  const sLateNight = addSession({
    nativeId: 'demo-dsh-latenight-07',
    agent: 'dsh',
    host: 'linux-vm',
    title: isZh ? '凌晨排查中文关键词搜索偶尔匹配不到的问题' : 'Debug flaky midnight test in checkout timezone rounding',
    repo: 'admin',
    topicId: tAdmin.id,
    summary: isZh
      ? '凌晨排查搜索漏匹配，先盲改分词规则绕了弯路，最后定位到大小写与全半角未归一，补齐单测后彻底解决。'
      : 'Chased a midnight test failure by bumping timeouts first; root cause was local vs. UTC date rounding, fixed with an explicit clock.',
    outcome: 'done',
    turns: [
      makeTurn(
        'ln-1',
        lateDay + 1 * HOUR + 15 * MIN,
        5 * MIN,
        isZh
          ? '后台搜商品名称时带空格或大写字母偶尔搜不到，先把模糊匹配阈值放宽一点看看。'
          : 'Checkout date summary test failed right after midnight. Widen the date assertion window by a few hours and re-run.',
        isZh
          ? '放宽匹配反而混进了大量无关订单，问题本身还在。'
          : 'Widening the assertion hid one case but another timezone test still failed intermittently.',
        {
          status: 'interrupted',
          model: 'deepseek-reasoner',
          toolCalls: [
            makeTool('tc-ln-1', 'Edit', 'file_edit', 'src/server/search.ts', lateDay + 1 * HOUR + 16 * MIN, 20_000),
            makeTool('tc-ln-2', 'Bash', 'shell', 'npm test -- search', lateDay + 1 * HOUR + 18 * MIN, 30_000, false, 'AssertionError: expected 3 matches, received 1'),
          ],
        },
      ),
      makeTurn(
        'ln-2',
        lateDay + 1 * HOUR + 26 * MIN,
        7 * MIN,
        isZh
          ? '别放宽阈值了，先查原始输入和建索引时有没有统一做去空格、转小写和全角转半角。'
          : 'Stop relaxing assertions. Inject a fixed test clock and normalize all billing cutoffs to the requested timezone.',
        isZh
          ? '查明查询词没做全半角归一且首尾空格未裁剪，补齐统一清洗函数后 24 条中英文搜索测试全绿。'
          : 'Injected a deterministic clock and normalized cutoff boundaries; all 24 timezone & billing tests pass consistently.',
        {
          status: 'completed',
          model: 'deepseek-reasoner',
          toolCalls: [
            makeTool('tc-ln-3', 'Edit', 'file_edit', 'src/server/search.ts', lateDay + 1 * HOUR + 27 * MIN, 40_000),
            makeTool('tc-ln-4', 'Edit', 'file_edit', 'test/search.test.ts', lateDay + 1 * HOUR + 29 * MIN, 35_000),
            makeTool('tc-ln-5', 'Bash', 'shell', 'npm test -- search', lateDay + 1 * HOUR + 31 * MIN, 25_000, true),
          ],
        },
      ),
    ],
  });

  // Hero 8 (3 days ago): Personal Blog & Docs — typography & code highlight (Antigravity @ macbook-pro)
  const d3 = todayStart - 3 * DAY;
  const sBlogStyle = addSession({
    nativeId: 'demo-blog-style-08',
    agent: 'antigravity',
    host: 'macbook-pro',
    title: isZh ? '整理博客排版字体、代码高亮和手机端阅读间距' : 'Tune blog typography, code highlighting, and mobile spacing',
    repo: 'blog',
    topicId: tBlog.id,
    summary: isZh
      ? '调整了文章行高、中文混排间距和代码块横向滚动，手机端阅读更舒服。'
      : 'Refined post line-height, code block overflow, and mobile margins for comfortable long-form reading.',
    outcome: 'done',
    turns: [
      makeTurn(
        'bs-1',
        d3 + 15 * HOUR,
        9 * MIN,
        isZh
          ? '文章里的代码块在手机上会把整页撑宽，顺便把正文行高和段落间距调松一点。'
          : 'Wide code snippets break horizontal scroll on mobile. Constrain code blocks and loosen paragraph rhythm.',
        isZh
          ? '已收紧代码块横向滚动容器并将正文行高调到 1.75，桌面与手机预览均无横向溢出。'
          : 'Contained code blocks inside scrollable frames and bumped body line-height to 1.75 with zero mobile overflow.',
        {
          model: 'gemini-3-pro',
          toolCalls: [
            makeTool('tc-bs-1', 'edit_file', 'file_edit', 'src/styles/article.css', d3 + 15.1 * HOUR, 2 * MIN),
          ],
        },
      ),
    ],
  });

  // Hero 9 (4 days ago): Auth Migration (Completed / Done topic)
  const d4 = todayStart - 4 * DAY;
  const sAuthDone = addSession({
    nativeId: 'demo-auth-done-09',
    agent: 'claude-code',
    host: 'macbook-pro',
    title: isZh ? '把旧版登录态平滑迁移到新版签名 Token 校验' : 'Finish migrating legacy session cookies to signed auth tokens',
    repo: 'shop',
    topicId: tAuth.id,
    summary: isZh
      ? '新版签名 Token 校验全量切流完成，清理掉旧版兼容分支并补齐过期续签单测。'
      : 'Completed rollout of signed auth tokens, deleted the legacy cookie fallback, and verified refresh-token tests.',
    outcome: 'done',
    turns: [
      makeTurn(
        'au-1',
        d4 + 11 * HOUR,
        12 * MIN,
        isZh
          ? '线上旧版 Cookie 已经全部过期，可以把兼容老登录态的代码删掉，只留新版签名校验和自动续签。'
          : 'All legacy cookies have expired in production. Remove the old cookie fallback and keep only signed token validation.',
        isZh
          ? '已清理旧版登录兼容路由并补齐过期刷新单测，鉴权套件 100% 通过。'
          : 'Deleted legacy cookie handlers and verified 100% pass across auth & token refresh tests.',
        {
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-au-1', 'Edit', 'file_edit', 'src/auth/session.ts', d4 + 11.1 * HOUR, 4 * MIN),
            makeTool('tc-au-2', 'Bash', 'shell', 'npm test -- auth', d4 + 11.2 * HOUR, 3 * MIN, true),
          ],
        },
      ),
    ],
  });

  // Hero 10 (10 days ago, STALLED!): Local Scripts (paused halfway, waiting for follow-up!)
  const d10 = todayStart - 10 * DAY;
  const sScriptsStalled = addSession({
    nativeId: 'demo-scripts-stalled-10',
    agent: 'opencode',
    host: 'linux-vm',
    title: isZh ? '写个切分支自动同步本地测试数据的快捷脚本' : 'Write a quick script to refresh local seed data on branch switch',
    repo: 'scripts',
    topicId: tScripts.id,
    summary: isZh
      ? '写了一半切分支自动灌测试数据的脚本，卡在本地数据库权限提示后暂时搁置。'
      : 'Started a branch-switch helper to reset local seed data; paused after hitting a local DB permissions error.',
    outcome: 'stalled',
    turns: [
      makeTurn(
        'sc-1',
        d10 + 16 * HOUR,
        8 * MIN,
        isZh
          ? '写个小脚本：切 git 分支时自动检查有没有新的迁移文件，有的话顺手把本地测试库重置好。'
          : 'Write a small git hook script that checks for new migrations on branch checkout and refreshes the local seed DB.',
        isZh
          ? '脚本主流程已写好，但在本机直接重建测试库时触发了连接占用报错，需要先停掉本地服务或改用新库名。'
          : 'Drafted scripts/reset-seed.sh, but recreating the test database fails while the local dev server holds a connection open.',
        {
          status: 'interrupted',
          model: 'claude-sonnet-4-6',
          toolCalls: [
            makeTool('tc-sc-1', 'edit_file', 'file_edit', 'scripts/reset-seed.sh', d10 + 16.05 * HOUR, 3 * MIN),
            makeTool('tc-sc-2', 'bash', 'shell', './scripts/reset-seed.sh --dry-run', d10 + 16.1 * HOUR, 1 * MIN, false, 'ERROR: database "shop_dev" is being accessed by other users'),
          ],
        },
      ),
    ],
  });

  // --- 3. Realistic 12-Week Background Activity (Organic Heatmap + Active Hours) ---
  const bgTemplates: {
    topicId: string;
    repo: keyof typeof REPOS;
    agent: Agent;
    host: 'macbook-pro' | 'linux-vm';
    titles: string[];
    files: string[];
  }[] = [
    {
      topicId: tCheckout.id,
      repo: 'shop',
      agent: 'claude-code',
      host: 'macbook-pro',
      titles: isZh
        ? [
            '补齐满减和折扣券叠加计算的边界单测',
            '给退款接口加上超时告警和错误码说明',
            '梳理海外多币种四舍五入的金额精度问题',
            '排查订单取消后库存回补延迟 2 秒的原因',
          ]
        : [
            'Add edge-case tests for stacked promo codes and discounts',
            'Improve error messages and timeout logs on refund endpoint',
            'Fix multi-currency rounding discrepancy on checkout receipts',
            'Track down 2-second inventory release delay after order cancel',
          ],
      files: ['src/orders/checkout.ts', 'src/orders/coupons.ts', 'test/checkout.test.ts'],
    },
    {
      topicId: tAdmin.id,
      repo: 'admin',
      agent: 'codex',
      host: 'linux-vm',
      titles: isZh
        ? [
            '给后台订单详情页加上操作记录时间线',
            '修复批量发货弹窗勾选翻页后丢失选中项的问题',
            '优化导出报表任务队列，避免大图阻塞主线程',
            '统一表格空状态提示和加载骨架屏样式',
          ]
        : [
            'Add audit timeline panel to admin order detail view',
            'Keep selected rows intact when paging in bulk fulfillment modal',
            'Move heavy report exports onto a background worker queue',
            'Clean up empty table states and loading skeletons across views',
          ],
      files: ['src/components/OrderFilterBar.tsx', 'src/server/orders-list.ts', 'src/server/orders-export.ts'],
    },
    {
      topicId: tBlog.id,
      repo: 'blog',
      agent: 'antigravity',
      host: 'macbook-pro',
      titles: isZh
        ? [
            '给博客补上 RSS 订阅和站点地图自动生成',
            '优化首页文章列表图片懒加载，首屏快了一半',
            '支持文章顶部显示预计阅读时长和最后更新时间',
            '修复代码复制按钮在 Safari 下提示闪烁的问题',
          ]
        : [
            'Add automatic RSS feed and sitemap generation on build',
            'Lazy-load post cover images to cut home page load time in half',
            'Show reading time and last-updated date on article headers',
            'Fix copy-code button tooltip flicker in Safari',
          ],
      files: ['src/styles/theme.css', 'src/components/PostToc.tsx', 'src/styles/article.css'],
    },
    {
      topicId: tAuth.id,
      repo: 'shop',
      agent: 'dsh',
      host: 'linux-vm',
      titles: isZh
        ? [
            '检查登录失败限频逻辑，防止暴力试密码',
            '补齐退出登录后立即失效旧刷新令牌的测试',
          ]
        : [
            'Verify login rate limiting and lockout recovery messaging',
            'Add tests ensuring sign-out immediately revokes refresh tokens',
          ],
      files: ['src/auth/session.ts', 'test/auth.test.ts'],
    },
    {
      topicId: tBlog.id,
      repo: 'blog',
      agent: 'opencode',
      host: 'macbook-pro',
      titles: isZh
        ? [
            '整理一篇新文章大纲：个人项目怎么选轻量数据库',
            '检查博客移动端导航菜单的键盘可访问性',
          ]
        : [
            'Outline a new post on picking simple databases for side projects',
            'Check mobile navigation menu keyboard focus order',
          ],
      files: ['src/styles/article.css', 'src/components/ThemeToggle.tsx'],
    },
    {
      topicId: tScripts.id,
      repo: 'scripts',
      agent: 'opencode',
      host: 'macbook-pro',
      titles: isZh
        ? [
            '精简本机终端启动配置，把新开标签页速度压到半秒内',
            '整理一套常用项目目录一键切换的命令行别名',
          ]
        : [
            'Trim shell startup plugins so new terminal tabs open under 200ms',
            'Organize quick directory jump aliases across work and side repos',
          ],
      files: ['scripts/reset-seed.sh', 'shell/aliases.zsh'],
    },
  ];

  // Realistic developer hour distribution (morning ramp, strong afternoon peak, subtle late-night 00-02 cluster)
  const HOUR_POOL = [
    10, 10, 11, 11, 11,
    14, 14, 14, 15, 15, 15, 15, 16, 16, 16, 16, 17, 17, 17,
    19, 20, 20, 21, 21,
    0, 1, 2,
  ];

  let bgIdx = 0;
  for (let daysAgo = 1; daysAgo <= 82; daysAgo += 1) {
    const dayStart = todayStart - daysAgo * DAY;
    const dStr = formatLocal(dayStart, tz).slice(0, 10);
    const [y0, m0, d0] = dStr.split('-').map(Number);
    const wd = new Date(Date.UTC(y0!, m0! - 1, d0!)).getUTCDay();
    const isWeekend = wd === 0 || wd === 6;

    const activeProb = isWeekend ? 0.36 : 0.84;
    if (rand() > activeProb) continue;

    const maxPerDay = daysAgo <= 7 ? 3 : daysAgo <= 28 ? 3 : isWeekend ? 1 : 2;
    const count = 1 + Math.floor(rand() * maxPerDay);

    for (let j = 0; j < count; j += 1) {
      bgIdx += 1;
      // Keep Local Scripts untouched from d10 onward so sScriptsStalled (d10 + 16h) is always its latest session!
      const pool = daysAgo <= 11 ? bgTemplates.slice(0, 5) : bgTemplates;
      const tpl = pool[(bgIdx + daysAgo) % pool.length]!;
      const hr = HOUR_POOL[Math.floor(rand() * HOUR_POOL.length)]!;
      const minuteOffset = Math.floor(rand() * 40);
      const baseTs = dayStart + hr * HOUR + minuteOffset * MIN;
      if (baseTs >= now - 30 * MIN) continue;

      const turnCount = 3 + Math.floor(rand() * (daysAgo <= 14 ? 5 : 4));
      const isPureThinking = bgIdx % 4 === 0;
      const turns: ParsedTurn[] = [];
      let cursor = baseTs;
      const title = tpl.titles[bgIdx % tpl.titles.length]!;
      const file = tpl.files[bgIdx % tpl.files.length]!;

      for (let ti = 0; ti < turnCount; ti += 1) {
        const dur = (3 + Math.floor(rand() * 6)) * MIN;
        const gap = (4 + Math.floor(rand() * 5)) * MIN;
        const isLast = ti === turnCount - 1;
        turns.push(
          makeTurn(
            `bg-${bgIdx}-t${ti}`,
            cursor,
            dur,
            ti === 0
              ? isZh
                ? `处理一下：${title}，先帮我看一眼 ${file}。`
                : `Work on: ${title}. Take a look at ${file} first.`
              : isZh
                ? `接着把边界情况补齐，跑一遍相关测试确认没问题。`
                : `Handle the remaining edge cases and run the test suite.`,
            isLast
              ? isZh
                ? `已处理完「${title}」，更新了 ${file} 并确认测试全绿。`
                : `Finished "${title.toLowerCase()}"; updated ${file} and verified all tests pass.`
              : isZh
                ? `已更新 ${file}，正在继续检查剩余场景。`
                : `Updated ${file} and verified intermediate checks.`,
            {
              model:
                tpl.agent === 'codex'
                  ? 'gpt-5.3-codex'
                  : tpl.agent === 'antigravity'
                    ? 'gemini-3-pro'
                    : tpl.agent === 'dsh'
                      ? 'deepseek-reasoner'
                      : 'claude-sonnet-4-6',
              toolCalls: isPureThinking
                ? []
                : ti === 0
                  ? [
                      makeTool(`tc-bg-${bgIdx}-${ti}a`, 'Read', 'file_read', file, cursor + 8_000, 4_000),
                      makeTool(`tc-bg-${bgIdx}-${ti}b`, 'Edit', 'file_edit', file, cursor + 30_000, 22_000),
                    ]
                  : [makeTool(`tc-bg-${bgIdx}-${ti}c`, 'Bash', 'shell', 'npm test', cursor + 20_000, 18_000, true)],
            },
          ),
        );
        cursor += dur + gap;
      }

      addSession({
        nativeId: `demo-bg-${String(bgIdx).padStart(3, '0')}`,
        agent: tpl.agent,
        host: tpl.host,
        title,
        repo: tpl.repo,
        topicId: tpl.topicId,
        outcome: 'done',
        turns,
      });
    }
  }

  // Batch-write all topic links cleanly
  setTopicLinks(db, {
    sessions: linkQueue.map((item) => ({
      sessionId: item.sessionId,
      links: [{ topicId: item.topicId, reason: item.reason }],
    })),
    source: 'model',
    engine: 'demo-seed',
  });

  // --- 4. Topic Progress Summaries (100% pure natural ZH / natural EN; deterministic IDs) ---
  const dLabel = (daysAgo: number) => formatLocal(todayStart - daysAgo * DAY, tz).slice(0, 10);

  writeTopicProgress(db, {
    id: 'demo-progress-checkout',
    topicId: tCheckout.id,
    summary: isZh
      ? '解决了优惠券并发下单重复扣款和支付回调重复推送两个隐患，下单和回调相关测试已全绿。'
      : 'Fixed duplicate coupon charges on double-click and added webhook deduplication with retry backoff.',
    nextStep: isZh
      ? '发布前再核对一次线上优惠券核销监控告警，观察一天无异常后结项。'
      : 'Watch staging checkout metrics for 24 hours after deploy, then close out.',
    milestones: [
      {
        date: dLabel(0),
        title: isZh ? '修复优惠券并发重复扣款' : 'Fixed duplicate coupon charge',
        detail: isZh ? '核销放进同一事务并用条件更新防重，28 条下单测试通过' : 'Moved coupon redemption into an atomic conditional update; 28 tests green',
        sessionId: sCouponFix,
      },
      {
        date: dLabel(2),
        title: isZh ? '支付回调补齐幂等与重试' : 'Payment webhook idempotency & retries',
        detail: isZh ? '重复推送直接返回 200，模拟短暂超时可自动恢复' : 'Duplicate callbacks return 200 cleanly; transient failures recover automatically',
        sessionId: sWebhook,
      },
    ],
    source: 'model',
    engine: 'demo-seed',
    timezone: tz,
  });

  writeTopicProgress(db, {
    id: 'demo-progress-admin',
    topicId: tAdmin.id,
    summary: isZh
      ? '完成了后台筛选栏整合、订单列表慢查询优化（2.4s → 180ms）以及中文搜索漏匹配修复。'
      : 'Unified dashboard filters in URL params, cut order search latency from 2.4s to 180ms, and fixed timezone rounding.',
    nextStep: isZh
      ? '把导出大报表时的取消按钮补上，并和运营同学确认新版筛选体验。'
      : 'Add a cancel button for large CSV exports and do a quick walkthrough with support.',
    milestones: [
      {
        date: dLabel(0),
        title: isZh ? '订单列表查询提速到 180ms' : 'Cut order search time to 180ms',
        detail: isZh ? '补齐联合索引并改用游标分页，列表和导出共用筛选条件' : 'Added composite index + cursor pagination shared with CSV export',
        sessionId: sAdminQuery,
      },
      {
        date: dLabel(1),
        title: isZh ? '统一筛选栏并加上导出进度提示' : 'Unified filter bar & CSV progress',
        detail: isZh ? '筛选条件同步到网址参数，刷新页面不再重置' : 'Filters persist in URL params across reloads with export progress',
        sessionId: sAdminFilters,
      },
    ],
    source: 'model',
    engine: 'demo-seed',
    timezone: tz,
  });

  writeTopicProgress(db, {
    id: 'demo-progress-blog',
    topicId: tBlog.id,
    summary: isZh
      ? '完成了个人博客的暗黑模式切换、右侧目录高亮，以及手机端排版和代码块自适应。'
      : 'Shipped dark mode with zero flash, scroll-synced table of contents, and clean mobile reading layout.',
    nextStep: isZh
      ? '选好免费静态托管平台后绑定自定义域名，顺手发一篇新笔记。'
      : 'Pick a static host, point the custom domain, and publish the next article.',
    milestones: [
      {
        date: dLabel(0),
        title: isZh ? '上线暗黑模式与右侧目录' : 'Dark mode & sticky TOC',
        detail: isZh ? '记住主题选择且刷新不闪白，长文滚动自动高亮章节' : 'Persistent theme with zero reload flash and scroll-synced headings',
        sessionId: sBlogDark,
      },
      {
        date: dLabel(3),
        title: isZh ? '调优手机端排版与代码块' : 'Mobile typography & code blocks',
        detail: isZh ? '正文行高调到 1.75，代码块横向滚动不再撑破页面' : 'Relaxed line height to 1.75 and contained wide code snippets',
        sessionId: sBlogStyle,
      },
    ],
    source: 'model',
    engine: 'demo-seed',
    timezone: tz,
  });

  writeTopicProgress(db, {
    id: 'demo-progress-auth',
    topicId: tAuth.id,
    summary: isZh
      ? '旧版登录 Cookie 兼容逻辑已安全下线，全量切换至新版签名 Token 校验。'
      : 'Signed auth tokens are fully live and legacy cookie fallback code has been removed.',
    nextStep: null,
    milestones: [
      {
        date: dLabel(4),
        title: isZh ? '旧版登录态平滑下线' : 'Retired legacy session cookies',
        detail: isZh ? '清理旧路由并补齐退出登录失效测试，鉴权套件全绿' : 'Removed legacy routes and verified refresh token revocation',
        sessionId: sAuthDone,
      },
    ],
    source: 'user',
    engine: 'demo-seed',
    timezone: tz,
  });

  writeTopicProgress(db, {
    id: 'demo-progress-scripts',
    topicId: tScripts.id,
    summary: isZh
      ? '切分支自动重置本地测试数据的脚本写了一半，卡在本地服务占着数据库连接报错后搁置。'
      : 'Branch-switch seed data script is half-done; paused when the local dev server held the DB connection open.',
    nextStep: isZh
      ? '改成先检测端口或切到独立测试库名，决定这周收尾还是直接归档。'
      : 'Either target an isolated seed DB name or archive the script if not needed.',
    milestones: [
      {
        date: dLabel(10),
        title: isZh ? '脚本主流程起草完成' : 'Initial reset script drafted',
        detail: isZh ? '重建测试库时遇到连接占用报错，暂时停下' : 'Paused on active DB connection lock during reset',
        sessionId: sScriptsStalled,
      },
    ],
    source: 'model',
    engine: 'demo-seed',
    timezone: tz,
  });

  writeTopicProgress(db, {
    id: 'demo-progress-openapi',
    topicId: tOpenApi.id,
    summary: isZh
      ? '计划从后端路由自动导出 OpenAPI JSON 并接入接口漂移检查。'
      : 'Plan to export OpenAPI JSON from backend routes and wire schema drift checks.',
    nextStep: isZh
      ? '导出 OpenAPI JSON 并接入接口漂移检查'
      : 'Export OpenAPI JSON and add schema drift checks in CI',
    milestones: [],
    source: 'user',
    engine: 'demo-seed',
    timezone: tz,
  });

  writeTopicProgress(db, {
    id: 'demo-progress-templates',
    topicId: tTemplates.id,
    summary: isZh
      ? '计划整理 2 个常用的自定义复盘 Skill 示例放到 ~/.idid/plugins/。'
      : 'Plan to add 2 reusable custom review Skill templates under ~/.idid/plugins/.',
    nextStep: isZh
      ? '补充 2 个常用复盘 Skill 示例'
      : 'Write 2 starter custom review Skill templates',
    milestones: [],
    source: 'user',
    engine: 'demo-seed',
    timezone: tz,
  });

  // --- 5. Curated 4 Reflection Insights + 2 Pre-Seeded Reports + Today Daily Plan ---
  const pStart30 = todayStart - 30 * DAY;
  const pEnd = now;
  const basisStats = { timezone: tz, presenceGapMinutes: 10 };

  const insightSpecs: {
    id: string;
    kind: 'insight:double-loop' | 'insight:drucker' | 'insight:munger' | 'insight:aar' | 'weekly' | 'daily' | 'daily-plan';
    periodStart?: Ms;
    periodEnd?: Ms;
    body: string;
    spans: string[];
  }[] = isZh
    ? [
        {
          id: 'demo-insight-double-loop',
          kind: 'insight:double-loop',
          spans: [sCouponFix, sLateNight, sBlogDark],
          body: [
            '### 先写一条复现测试再动手改，基本两三轮就能搞定',
            '开场给出明确复现条件时，修改几乎都是一次过；先猜原因再改则容易返工。',
            '- 优惠券重复扣款与博客暗黑模式都先贴了复现步骤，2–3 轮直接修干净。',
            '- 凌晨查中文搜索漏匹配时先放宽了阈值，绕了一圈才回头查输入清洗。',
            '→ 怎么做：修 Bug 开头先让 AI 写一条稳定失败的复现用例，没看到红灯先别急着改实现。',
            '',
            '### 提前说清不想碰的边界，返工少一半',
            '凡是开场点名“共用同一套逻辑的页面或导出”，都能省掉二次对齐。',
            '- 优化订单列表慢查询时提前提了 CSV 导出共用筛选条件，一次做齐。',
            '- 没提联动点的小改动，往往要再开一轮补边角状态。',
            '→ 怎么做：动到筛选、计费或权限这类联动点时，开场顺带提一句“还有哪处共用这份逻辑”。',
            '',
            '### 跨两天接着做同一件事，收尾留一句“下一步”很省心',
            '多机接力时，收尾留一句具体验证动作能直接省去隔天重讲背景。',
            '- 订单稳定性和管理后台改版在笔记本与开发机间切换，带收尾句的会话秒接上。',
            '- 直接合盖离开的会话，隔天前两轮都在重新翻历史文件。',
            '→ 怎么做：停手前花 10 秒写清改了哪几个文件、明天先验哪一步。',
            '',
            '## 可写入 AGENTS.md 的协作规则',
            '- 修 Bug 先补最小复现测试，确认复现失败后再改业务代码。',
            '- 遇到偶发报错或漏匹配，禁止靠放宽阈值或调大超时硬掩盖，先查清输入和边界。',
            '- 跨天或跨工具续接前，收尾顺手补一句可验证的下一步清单。',
          ].join('\n'),
        },
        {
          id: 'demo-insight-drucker',
          kind: 'insight:drucker',
          spans: [sWebhook, sAdminQuery, sScriptsStalled],
          body: [
            '### 七成以上时间稳稳放在 3 件核心事情上',
            '近 30 天主线清晰，没有被零碎临时需求把节奏切碎。',
            '- 精力集中在订单与支付稳定性、管理后台改版与博客文档站三条主线。',
            '- 登录安全升级已干脆收尾完成，释放了持续心智占用。',
            '→ 怎么做：继续守住同时只推进 3 件重点事的习惯，临时点子先放两天再决定。',
            '',
            '### 把跑数和全量回归交给开发机后台跑最划算',
            '明确目标后丢给远程 Agent 自主验证，投入产出比明显高于本地串行等结果。',
            '- Codex 在开发机上跑完 50 万条订单测试数据，直接给出优化前后耗时对比。',
            '- 支付回调重试演练在后台一次跑完，笔记本完全不卡顿。',
            '→ 怎么做：以后遇到大数据量验证和全套回归，优先交给远程机器上的 Agent 并行跑。',
            '',
            '### 「本机效率脚本」已经停了 10 天，值得花 2 分钟做决定',
            '悬而未决的小脚本既没继续做也没关掉，一直占着你的注意力。',
            '- 上次停在切分支重置测试库时遇到本地连接占用报错。',
            '- 之后 10 天再没动过，但每次打开今日页还会看到停滞提醒。',
            '→ 怎么做：今天顺手决定——要么改用独立测试库名收尾，要么直接标成已归档清空念想。',
            '',
            '## 本周期行动清单',
            '- 保持每周不超过 3 条主线并行，减少临时插队。',
            '- 把耗时的压测、导入验证固定丢给远程开发机后台执行。',
            '- 清理停滞 10 天的「本机效率脚本」：这周完成或直接归档。',
          ].join('\n'),
        },
        {
          id: 'demo-insight-munger',
          kind: 'insight:munger',
          spans: [sCouponFix, sAuthDone, sAdminFilters],
          body: [
            '### 两次“做减法”效果最好',
            '直接删旧路径和合并重复逻辑，比层层打补丁更省维护成本。',
            '- 登录安全升级直接删掉了过期的旧 Cookie 兼容分支，测试一次全绿。',
            '- 管理后台改版把两套重复筛选逻辑收拢成一份，改一处两边同步生效。',
            '→ 怎么做：每次准备加新的 `if` 兼容分支前，先反问一句：旧逻辑现在真的还有人在用吗？',
            '',
            '### 越是“放宽条件试试”，越容易把坑埋深',
            '靠放松校验绕开红灯，只会把真正的数据问题藏得更久。',
            '- 凌晨查搜索漏匹配时试着放宽模糊阈值，反而混进了无关订单。',
            '- 回头看原始输入，5 分钟就定位到是全半角和首尾空格没清洗。',
            '→ 怎么做：遇到数据对不上，先看原始输入和落库结果长什么样，不靠盲目放宽条件硬掩盖。',
            '',
            '### 提前把“重复点、重复推”当常态，线上省心很多',
            '从底层约束解决并发重试，比指望前端和上游乖乖守规矩可靠得多。',
            '- 优惠券连点和支付重复回调都直接落在数据库唯一性约束上。',
            '- 压测并发双提交零重复扣款，上线后不用额外盯告警。',
            '→ 怎么做：涉及扣款、发券和外部回调的接口，设计阶段默认按“会被连续调用两次”来写。',
            '',
            '## 本周期行动清单',
            '- 提交改动前自查一次：有没有顺手删掉已经过期的旧兼容代码。',
            '- 遇到搜索或统计异常，优先检查原始输入清洗与字段归一。',
            '- 所有资金和状态变更接口默认补一条“连续提交两次”的并发单测。',
          ].join('\n'),
        },
        {
          id: 'demo-insight-aar',
          kind: 'insight:aar',
          spans: [sLateNight, sCouponFix, sAdminQuery],
          body: [
            '### 下午 14:00–17:00 状态最稳，凌晨排障更容易绕弯路',
            '白天整块时间改动一次做顺，零点后的几次修改反而返工最多。',
            '- 优惠券并发锁、慢查询优化和暗黑模式都在下午顺滑收工。',
            '- 00:00–05:00 对话占比虽小，却出现了最明显的一次方向走偏与中断。',
            '→ 怎么做：把需要仔细推理的排查尽量留在白天；过了零点只记下现象和线索，明早再改代码。',
            '',
            '### 笔记本写界面 + 开发机跑查询测试的分工很顺手',
            '按任务类型拆分到两台机器后，交互调试与重型回归互不拖累。',
            '- 笔记本专注样式与前端交互，热更新反馈快。',
            '- 开发机跑 50 万条数据 SQL 基准与回调压测，两边节奏衔接自然。',
            '→ 怎么做：把常用的造数和验证命令固定写进项目脚本，换机器也能一条命令复现。',
            '',
            '### 多数工具报错是健康的红灯测试，真正卡进度的是环境占用',
            '失败调用大多来自先写复现用例的第一轮，真正的卡点其实在外部环境。',
            '- 写测试先跑红灯属于正常 TDD 节奏，很快转绿。',
            '- 唯一把脚本卡住的，是本地开发服务一直占着测试库连接。',
            '→ 怎么做：写本地运维脚本前，先加一句环境状态检查和友好报错提示。',
            '',
            '## 本周期行动清单',
            '- 把最难排查的问题尽量安排在下午整块时间处理。',
            '- 凌晨 00:00 后不再新开重构或深度排障，记录好复现步骤就收工。',
            '- 给本地常用脚本加上前置占用检测，避免执行到一半报错卡住。',
          ].join('\n'),
        },
        {
          id: 'demo-report-weekly',
          kind: 'weekly',
          periodStart: todayStart - 6 * DAY,
          periodEnd: todayStart + DAY,
          spans: [sCouponFix, sAdminQuery, sBlogDark, sWebhook],
          body: [
            '## 本周工作复盘',
            '',
            '### 核心推进',
            '- **订单与支付稳定性**：修复了优惠券连点下单重复扣款的问题，并给支付回调补上了重复推送拦截与失败自动重试，相关回归测试全绿。',
            '- **管理后台改版**：给订单列表加上联合索引和游标分页，筛选打开耗时从 2.4 秒降到 180 毫秒；同步整合了筛选栏、URL 记忆和 CSV 导出进度提示，并修复了中文搜索漏匹配。',
            '- **博客与文档站**：上线了不闪白的暗黑模式、长文右侧目录跳转，以及手机端阅读间距优化。',
            '- **登录安全升级**：旧版 Cookie 兼容代码已安全清理下线，整件事已完成。',
            '',
            '### 下周重点',
            '- 观察订单与支付改动上线后的线上日志，确认无重复扣款告警。',
            '- 处理停滞 10 天的「本机效率脚本」，决定收尾还是直接归档。',
          ].join('\n'),
        },
        {
          id: 'demo-report-daily',
          kind: 'daily',
          periodStart: todayStart - 1 * DAY,
          periodEnd: todayStart,
          spans: [sAdminFilters, sWebhook],
          body: [
            '## 昨日工作小结',
            '',
            '### 完成事项',
            '- **管理后台改版**：把分散在两排的订单筛选栏统一收进 URL 参数，刷新页面不再丢筛选条件，并给大数据量 CSV 导出补上了进度提示。',
            '- **订单与支付稳定性**：完成了支付回调在短暂超时场景下的自动重试演练，确认不丢单、不重复入账。',
            '',
            '### 遗留与下一步',
            '- 接着排查运营反馈的后台订单列表慢查询，看执行计划补联合索引。',
          ].join('\n'),
        },
        {
          id: 'demo-daily-plan',
          kind: 'daily-plan',
          periodStart: todayStart,
          periodEnd: todayStart + DAY,
          spans: [sWebhook, sAdminQuery, sScriptsStalled, sBlogDark],
          body: [
            '- [x] **跑通「订单与支付稳定性」回调幂等单测** — 昨晚已补齐唯一索引，今天核对并发重试用例即可发布。',
            '- [ ] **回归「管理后台改版」游标分页与导出 CSV** — 慢查询降到 180ms 后，补完大报表取消按钮并核对空结果筛选。',
            '- [ ] **决定「本机效率脚本」收尾还是直接归档** — 已搁置 10 天；改成独立测试库名收尾，或直接归档清空列表。',
            '- [ ] **选定「博客与文档站」静态托管并发布新笔记** — 暗黑模式与目录已就绪，空出 20 分钟即可上线。',
          ].join('\n'),
        },
      ]
    : [
        {
          id: 'demo-insight-double-loop',
          kind: 'insight:double-loop',
          spans: [sCouponFix, sLateNight, sBlogDark],
          body: [
            '### Starting with a failing test kept bug fixes to 2–3 turns',
            'Sessions with an explicit reproduction case converged on the first edit; guessing first caused rework.',
            '- Duplicate coupon charges and dark-mode reload checks both landed cleanly in 2–3 turns.',
            '- Chasing a midnight timezone flake by widening assertions backtracked until switching to a fixed clock.',
            '→ Try this: Open every bug-fix prompt with "write a failing test first" and hold edits until it fails.',
            '',
            '### Calling out shared code paths upfront avoids second passes',
            'Naming linked screens or exports in turn 1 kept logic unified without follow-up cleanup.',
            '- Mentioning CSV export parity upfront kept admin filters and exports sharing one helper.',
            '- Skipping linked surfaces on smaller fixes led to extra alignment turns later.',
            '→ Try this: Whenever touching filters, billing, or auth, list related screens or exports in the opening prompt.',
            '',
            '### A one-line handoff note makes switching machines effortless',
            'Leaving one concrete next-step sentence saved multi-turn recap when moving between laptop and linux-vm.',
            '- Checkout & Billing and Dashboard Redesign resumed cleanly whenever the last turn named touched files.',
            '- Abruptly closed threads spent the next morning rediscovering context.',
            '→ Try this: End multi-day sessions with one short line naming touched files and the next check to run.',
            '',
            '## Collaboration Rules for AGENTS.md',
            '- For any bug fix, write a deterministic failing test before editing implementation files.',
            '- Never silence intermittent test failures by widening timeouts or assertions; isolate the unstable input instead.',
            '- End multi-day sessions with a one-line next step so work resumes cleanly across machines.',
          ].join('\n'),
        },
        {
          id: 'demo-insight-drucker',
          kind: 'insight:drucker',
          spans: [sWebhook, sAdminQuery, sScriptsStalled],
          body: [
            '### Over 70% of focus stayed on 3 clear priorities',
            'Most of the last 30 days stayed concentrated on core threads instead of scattered busywork.',
            '- Checkout & Billing, Dashboard Redesign, and Personal Blog & Docs held top focus share.',
            '- Auth Migration closed cleanly with all legacy cookie handlers removed.',
            '→ Try this: Keep active priorities capped at 3 threads; let ad-hoc ideas wait in Unclassified for 48 hours.',
            '',
            '### Running heavy query checks on linux-vm gave the best payoff',
            'Delegating large benchmarks and retry suites to remote agents freed local focus with high leverage.',
            '- Codex ran the 500k-row pagination benchmark on linux-vm and returned exact latency diffs.',
            '- Payment webhook retry suites finished autonomously in the background.',
            '→ Try this: Route heavy dataset benchmarks and long regression suites to your remote linux-vm by default.',
            '',
            '### Local Scripts has been stalled for 10 days — settle it in 2 minutes',
            'One small unfinished helper has lingered on your radar without progress or closure.',
            '- Paused 10 days ago on an open local DB connection error during branch resets.',
            '- Still surfaces in stalled reminders every day without moving forward.',
            '→ Try this: Spend 2 minutes today either pointing it at a separate seed DB or archiving it.',
            '',
            '## Action Checklist',
            '- Keep active priorities capped at 3 threads and resist adding a 4th mid-week.',
            '- Keep heavy query benchmarks and retry tests running on `linux-vm`.',
            '- Decide the fate of 10-day stalled `Local Scripts`: finish or archive.',
          ].join('\n'),
        },
        {
          id: 'demo-insight-munger',
          kind: 'insight:munger',
          spans: [sCouponFix, sAuthDone, sAdminFilters],
          body: [
            '### Deleting old paths beat adding more fallback branches',
            'Subtractive cleanups shrank maintenance surface immediately and prevented edge-case drift.',
            '- Auth Migration deleted expired cookie compatibility branches instead of wrapping them.',
            '- Dashboard Redesign merged two diverging filter builders into one URL-backed source.',
            '→ Try this: Before adding another compatibility branch, ask whether the legacy code path can simply be deleted.',
            '',
            '### Relaxing assertions always hides the real bug longer',
            'Loosening checks masked a real input bug instead of solving it.',
            '- Widening the midnight billing cutoff check hid a local-vs-UTC rounding mismatch.',
            '- Passing an explicit clock solved all 24 tests in minutes.',
            '→ Try this: Treat every relaxed assertion as a warning sign and inspect raw inputs first.',
            '',
            '### Designing for duplicate requests upfront paid off',
            'Enforcing idempotency at the database layer prevented subtle race conditions cleanly.',
            '- Double-click checkout and repeated payment webhooks are both guarded by DB uniqueness.',
            '- Concurrent duplicate-submit tests passed with zero double charges.',
            '→ Try this: Test every billing and state-change endpoint with two concurrent identical requests.',
            '',
            '## Action Checklist',
            '- Check each PR for one expired compatibility branch you can safely delete.',
            '- Ban real wall-clock assumptions in billing tests; pass an explicit clock.',
            '- Require a duplicate-submit test on every checkout or webhook handler.',
          ].join('\n'),
        },
        {
          id: 'demo-insight-aar',
          kind: 'insight:aar',
          spans: [sLateNight, sCouponFix, sAdminQuery],
          body: [
            '### Afternoon blocks (14:00–17:00) shipped cleanly; midnight edits backtracked',
            'Peak daytime blocks landed complex changes smoothly, while late-night edits caused avoidable detours.',
            '- Checkout locking, SQL pagination, and dark-mode polish all closed cleanly in afternoon blocks.',
            '- Post-midnight hours (00:00–05:00) were a small slice of time yet produced the clearest backtrack.',
            '→ Try this: Keep tricky debugging in daytime blocks; after midnight, write reproduction notes for morning.',
            '',
            '### Splitting UI work on laptop and data tests on linux-vm feels smooth',
            'Matching each machine to its strengths kept context switching and local wait times low.',
            '- UI tweaks and dark-mode checks ran locally on `macbook-pro` with instant feedback.',
            '- Heavy 500k-row SQL checks ran independently on `linux-vm`.',
            '→ Try this: Keep seed and benchmark commands as self-contained npm scripts so either machine runs them identically.',
            '',
            '### Most tool failures were healthy TDD red runs — only environment locks stalled flow',
            'Test failures converged fast; real friction came from an external process holding the test DB.',
            '- Initial failing runs were intentional reproduction checks that turned green quickly.',
            '- Only a local dev server holding the test DB open actually stalled progress.',
            '→ Try this: Add a quick active-connection check at the top of local database reset scripts.',
            '',
            '## Action Checklist',
            '- Protect 14:00–17:00 blocks for deep debugging and core changes.',
            '- After 00:00, log findings as a next-step note instead of starting fresh fixes.',
            '- Add a quick pre-flight check to local database reset scripts.',
          ].join('\n'),
        },
        {
          id: 'demo-report-weekly',
          kind: 'weekly',
          periodStart: todayStart - 6 * DAY,
          periodEnd: todayStart + DAY,
          spans: [sCouponFix, sAdminQuery, sBlogDark, sWebhook],
          body: [
            '## Weekly Summary',
            '',
            '### Shipped & Progressed',
            '- **Checkout & Billing**: Fixed duplicate coupon charges on double-click checkout and added webhook deduplication with automatic retries.',
            '- **Dashboard Redesign**: Cut order list filtering from 2.4s to 180ms with a composite index and cursor pagination, unified URL-persisted filters, and added CSV export progress.',
            '- **Personal Blog & Docs**: Shipped zero-flash dark mode, sticky table of contents, and cleaner mobile article spacing.',
            '- **Auth Migration**: Retired legacy session cookies and wrapped up all auth refresh tests.',
            '',
            '### Next Week',
            '- Monitor checkout logs for 24h after rollout to confirm zero duplicate charges.',
            '- Finish or archive the 10-day stalled `Local Scripts` helper.',
          ].join('\n'),
        },
        {
          id: 'demo-report-daily',
          kind: 'daily',
          periodStart: todayStart - 1 * DAY,
          periodEnd: todayStart,
          spans: [sAdminFilters, sWebhook],
          body: [
            "## Yesterday's Recap",
            '',
            '### Completed',
            '- **Dashboard Redesign**: Consolidated scattered order filters into URL query params so reloads keep state, and added progress feedback for large CSV exports.',
            '- **Checkout & Billing**: Verified payment webhook retry recovery across simulated DB timeouts with zero duplicate fulfillment.',
            '',
            '### Up Next',
            '- Profile the slow 30-day order list query reported by support and add the missing composite index.',
          ].join('\n'),
        },
        {
          id: 'demo-daily-plan',
          kind: 'daily-plan',
          periodStart: todayStart,
          periodEnd: todayStart + DAY,
          spans: [sWebhook, sAdminQuery, sScriptsStalled, sBlogDark],
          body: [
            '- [x] **Verify "Checkout & Billing" webhook retry idempotency tests** — Unique index landed yesterday; run concurrent replay checks before deploy.',
            '- [ ] **Finish "Dashboard Redesign" CSV cancel action & empty-filter check** — Order search is down to 180ms; wrap up export cancel UX for support.',
            '- [ ] **Settle 10-day stalled "Local Scripts" helper** — Either switch it to an isolated seed DB name or archive it cleanly.',
            '- [ ] **Pick static hosting for "Personal Blog & Docs"** — Dark mode and sticky TOC are ready; bind custom domain in a spare 20-minute slot.',
          ].join('\n'),
        },
      ];

  for (const ins of insightSpecs) {
    writeInsight(db, {
      id: ins.id,
      kind: ins.kind,
      periodStart: ins.periodStart ?? pStart30,
      periodEnd: ins.periodEnd ?? pEnd,
      body: ins.body,
      basis: {
        spans: ins.spans.map((sessionId) => ({ sessionId, startTurnId: null, endTurnId: null })),
        stats: basisStats,
      },
      source: 'model',
      engine: 'demo-seed',
    });
  }

  return {
    sessions: sessionCount,
    topics: 9,
    insights: insightSpecs.length,
    lang,
  };
}
