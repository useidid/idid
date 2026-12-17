#!/usr/bin/env node
/**
 * Builds the 100% static GitHub Pages online demo into `dist-pages/`:
 *   1. Seeds clean synthetic EN + ZH demo databases via `seedDemoDatabase`.
 *   2. Exports a compact, privacy-clean `demo-data.json` bundle using the real query layer.
 *   3. Runs Vite with `VITE_STATIC_DEMO=1` and `VITE_BASE_PATH=/idid/` (configurable via env).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [major, minor] = process.versions.node.split('.').map(Number);

if (major === 22 && minor < 18 && !process.execArgv.includes('--experimental-strip-types')) {
  const res = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit', env: process.env },
  );
  process.exit(res.status ?? 1);
}

const HOUR = 3_600_000;
const DAY = 86_400_000;
// Fixed UTC Sunday afternoon anchor; `static-demo.ts` shifts every timestamp cleanly to the visitor's local Today.
const ANCHOR_DAY_START_MS = Date.UTC(2026, 5, 14, 0, 0, 0, 0);
const ANCHOR_NOW_MS = ANCHOR_DAY_START_MS + 16.5 * HOUR;

async function exportLocaleDataset(lang, tmpDir) {
  const { openDatabase, all } = await import('../src/schema.ts');
  const { seedDemoDatabase } = await import('../src/demo.ts');
  const {
    annualHighlights,
    calendarView,
    dashboardOverview,
    recentRuns,
    todayPulse,
    topicDetail,
    topicTree,
  } = await import('../src/core/web.ts');
  const { readSession } = await import('../src/core/read.ts');
  const { listInsights } = await import('../src/core/write.ts');
  const { listPlugins } = await import('../src/core/plugins.ts');
  const { DEFAULT_MAX_IDLE_GAP_MINUTES, workedIn } = await import('../src/core/agent-time.ts');

  const dbPath = join(tmpDir, `pages-demo-${lang}.db`);
  const db = openDatabase(dbPath);
  try {
    seedDemoDatabase(db, { now: ANCHOR_NOW_MS, timezone: 'UTC', lang });

    const topics = topicTree(db);
    const topicDetails = {};
    for (const t of topics.flat) {
      topicDetails[t.id] = topicDetail(db, t.id);
    }

    const pulse = todayPulse(db, { timezone: 'UTC', presenceGapMinutes: 10, now: ANCHOR_NOW_MS });
    const weekOverview = dashboardOverview(db, {
      from: ANCHOR_DAY_START_MS - 6 * DAY,
      to: ANCHOR_DAY_START_MS + DAY,
      timezone: 'UTC',
      presenceGapMinutes: 10,
      groupBy: 'topic',
      now: ANCHOR_NOW_MS,
    });

    const annualSummary = annualHighlights(db, {
      year: new Date(ANCHOR_NOW_MS).getUTCFullYear(),
      timezone: 'UTC',
      presenceGapMinutes: 10,
      groupBy: 'topic',
      now: ANCHOR_NOW_MS,
    });

    const fullCal = calendarView(db, {
      view: 'month',
      from: 0,
      to: ANCHOR_NOW_MS + 2 * DAY,
      timezone: 'UTC',
      presenceGapMinutes: 10,
      groupBy: 'topic',
    });

    const worked = workedIn(
      db,
      DEFAULT_MAX_IDLE_GAP_MINUTES * 60_000,
      `SELECT id FROM turns`,
    );

    const fileEditSessions = new Set(
      all(
        db,
        `SELECT DISTINCT t.session_id AS sessionId
           FROM tool_calls c JOIN turns t ON t.id = c.turn_id
          WHERE c.category = 'file_edit'`,
      ).map((r) => r.sessionId),
    );

    const sessions = fullCal.sessions.map((s) => {
      const read = readSession(db, {
        sessionId: s.id,
        mode: 'full_progress',
        toolLimit: 30,
        budget: 250_000,
      });

      const linkRows = all(
        db,
        `SELECT l.id, l.topic_id AS topicId, t.name AS topicName, t.parent_id AS parentId, l.source, l.reason
           FROM topic_links l JOIN topics t ON t.id = l.topic_id
          WHERE l.session_id = ?
          ORDER BY l.source = 'user' DESC, t.name`,
        s.id,
      );

      const annotations = all(
        db,
        `SELECT id, kind, start_turn_id AS startTurnId, end_turn_id AS endTurnId, value, source, created_at AS createdAt
           FROM annotations
          WHERE session_id = ?
          ORDER BY source = 'user' DESC, created_at DESC`,
        s.id,
      ).map((row) => ({ ...row, value: JSON.parse(row.value) }));

      const modifiedFiles = all(
        db,
        `SELECT c.target AS path, COUNT(*) AS edits
           FROM tool_calls c JOIN turns t ON t.id = c.turn_id
          WHERE t.session_id = ? AND c.category = 'file_edit' AND c.target IS NOT NULL AND c.target <> ''
          GROUP BY c.target
          ORDER BY edits DESC, c.target
          LIMIT 12`,
        s.id,
      );

      const turns = read.turns.map((t) => {
        const end = t.endedAt ?? t.startedAt;
        const stretches = end > t.startedAt ? worked({ id: t.id, sessionId: s.id, startedAt: t.startedAt, endedAt: end }) : [];
        const agentTimeMs = stretches.reduce((acc, [a, b]) => acc + (b - a), 0);
        return {
          id: t.id,
          own: t.own,
          startedAt: t.startedAt,
          endedAt: t.endedAt ?? null,
          initiator: t.initiator ?? 'human',
          status: t.status ?? 'completed',
          agentTimeMs: Math.round(agentTimeMs),
          input: t.input ?? null,
          conclusion: t.conclusion ?? null,
          commentary: t.commentary ?? null,
          ...(t.tools ? { tools: t.tools } : {}),
        };
      });

      return {
        id: s.id,
        title: s.title,
        agent: s.agent,
        host: s.host,
        kind: 'main',
        project: s.project,
        cwd: s.cwd,
        repoUrl: s.repoUrl,
        gitBranch: s.gitBranch,
        startedAt: s.startedAt,
        lastActiveAt: s.lastActiveAt,
        ownTurns: s.ownTurns,
        inheritedTurns: s.inheritedTurns,
        humanTurns: s.humanTurns,
        agentTimeMs: s.agentTimeMs,
        firstInput: s.firstInput,
        lastConclusion: s.lastConclusion,
        lastStatus: s.lastStatus,
        summary: s.summary,
        outcome: s.outcome,
        topicLinks: linkRows,
        linkSource: s.linkSource,
        topicsReviewed: s.topicsReviewed,
        hasFileEdit: fileEditSessions.has(s.id),
        annotations,
        modifiedFiles,
        turns,
      };
    });

    // Enrich insights with real session titles matching /api/insights
    const rawInsights = listInsights(db, { limit: 50 });
    const titleBySession = new Map();
    for (const s of sessions) {
      const label = (s.title?.trim() || s.firstInput?.trim() || '').replace(/\s+/g, ' ').slice(0, 90);
      if (label) titleBySession.set(s.id, label);
    }
    const insights = rawInsights.map((ins) => ({
      ...ins,
      basis: {
        ...ins.basis,
        spans: (ins.basis?.spans ?? []).map((sp) => ({
          ...sp,
          sessionTitle: titleBySession.get(sp.sessionId) ?? null,
        })),
      },
    }));

    const plugins = listPlugins({ skillsDir: join(rootDir, 'skills') }).map((p) => ({
      ...p,
      path: `skills/${p.id}/SKILL.md`,
    }));

    const dbSources = all(
      db,
      `SELECT s.host, s.agent,
              SUM(CASE WHEN s.kind = 'main' THEN 1 ELSE 0 END) AS mainSessions,
              SUM(CASE WHEN s.kind = 'subagent' THEN 1 ELSE 0 END) AS subagentSessions,
              SUM(CASE WHEN s.kind = 'system' THEN 1 ELSE 0 END) AS systemSessions,
              0 AS filteredNoise,
              (SELECT COUNT(*) FROM turns t JOIN sessions s2 ON s2.id = t.session_id
                WHERE s2.host = s.host AND s2.agent = s.agent) AS turns,
              MAX(o.last_active_at) AS lastSyncedAt
         FROM sessions s
         LEFT JOIN session_overview o ON o.session_id = s.id
        GROUP BY s.host, s.agent
        ORDER BY mainSessions DESC`,
    );

    const projectMap = new Map();
    for (const s of sessions) {
      const key = s.repoUrl || s.project || s.cwd;
      if (!key) continue;
      const cur = projectMap.get(key) ?? {
        project: s.project || key,
        cwd: s.cwd,
        repoUrl: s.repoUrl,
        sessions: 0,
        textStored: true,
      };
      cur.sessions += 1;
      projectMap.set(key, cur);
    }
    const projects = [...projectMap.values()].sort((a, b) => b.sessions - a.sessions);

    const detectedRunners = [
      {
        id: 'claude',
        name: 'Claude Code CLI',
        installed: true,
        path: '/usr/local/bin/claude',
        status: 'installed',
        statusNote: lang === 'zh' ? '已安装' : 'Installed',
        loginCommand: 'claude login',
        defaultModel: 'claude-sonnet-4-6',
        defaultModelLabel: 'claude-sonnet-4-6',
        defaultEffort: 'medium',
        effortSupported: true,
        allowCustomModel: true,
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        installed: true,
        path: '/usr/local/bin/codex',
        status: 'installed',
        statusNote: lang === 'zh' ? '已安装' : 'Installed',
        loginCommand: 'codex login',
        defaultModel: 'gpt-5.3-codex',
        defaultModelLabel: 'gpt-5.3-codex',
        defaultEffort: 'medium',
        effortSupported: true,
        allowCustomModel: true,
      },
    ];

    const runnerConfig = { cli: 'auto', model: null, effort: null };
    const schedule = {
      config: {
        syncEnabled: true,
        localSyncMinutes: 5,
        remoteSyncMinutes: 15,
        autoClassify: 'daily_22',
        weeklyConsolidate: false,
      },
      lastLocalSyncAt: ANCHOR_NOW_MS - 3 * 60_000,
      lastRemoteSyncAt: ANCHOR_NOW_MS - 12 * 60_000,
      lastSyncError: null,
      lastAutoCheckAt: ANCHOR_NOW_MS - 30 * 60_000,
      lastAutoTriggeredAt: ANCHOR_DAY_START_MS - 2 * HOUR,
      lastAutoSkippedReason: null,
      lastAutoJobId: null,
      nextAutoCheckHint: lang === 'zh' ? '每天 22:00 自动检查' : 'Checks daily at 22:00',
    };

    const syncState = {
      running: false,
      initial: false,
      currentHost: null,
      currentAgent: null,
      scannedSessions: sessions.length,
      agentsDone: [],
      logs: [],
      startedAt: ANCHOR_NOW_MS - 4 * 60_000,
      finishedAt: ANCHOR_NOW_MS - 3 * 60_000,
    };

    const classifiedCount = sessions.filter((s) => s.topicLinks.length > 0).length;
    const allAgents = ['claude-code', 'codex', 'antigravity', 'opencode', 'dsh', 'pi'];
    const hostNames = [...new Set(sessions.map((s) => s.host))];
    const primaryHost = hostNames[0] ?? 'workstation';
    const remoteHosts = hostNames.slice(1);

    const sources = {
      configPath: '~/.idid/config.json',
      repoDir: '',
      config: {
        hosts: [
          { name: primaryHost, ssh: null, agents: allAgents, roots: {}, enabled: true },
          ...remoteHosts.map((h) => ({ name: h, ssh: `dev@${h}.local`, agents: ['claude-code', 'codex', 'opencode'], roots: {}, enabled: true })),
        ],
        privacy: [],
      },
      localAgents: [
        { agent: 'claude-code', path: '~/.claude/projects', detected: true },
        { agent: 'codex', path: '~/.codex/sessions', detected: true },
        { agent: 'antigravity', path: '~/.gemini/antigravity/brain', detected: true },
        { agent: 'opencode', path: '~/.local/share/opencode', detected: true },
        { agent: 'dsh', path: '~/.dsh/sessions', detected: true },
        { agent: 'pi', path: '~/.pi/agent/sessions', detected: true },
      ],
      dbSources,
      sshAliases: [],
      projects,
      ignoredSessions: [],
      scope: { defaultScope: 'none', rules: [] },
      hasScopeConfig: false,
      mcpInstallCommand: 'npx -y add-mcp "idid mcp" -n idid -g',
      mcpConfigExample: {
        mcpServers: {
          idid: {
            command: 'idid',
            args: ['mcp'],
          },
        },
      },
      syncing: false,
      syncState,
      demoMode: true,
      runner: runnerConfig,
      detectedRunners,
      schedule,
    };

    const runnerModels = {
      claude: {
        runnerId: 'claude',
        models: [
          { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
          { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
        ],
        loading: false,
        cached: true,
      },
      codex: {
        runnerId: 'codex',
        models: [
          { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high'] },
        ],
        loading: false,
        cached: true,
      },
    };

    const runs = recentRuns(db, 20);
    const kindCounts = all(db, `SELECT kind, COUNT(*) AS n FROM sessions GROUP BY kind`);
    const countOf = (k) => Number(kindCounts.find((r) => r.kind === k)?.n ?? 0);

    return {
      topics,
      topicDetails,
      topicProgress: pulse.topicProgress,
      sessions,
      stalledTopics: weekOverview.stalledTopics,
      insights,
      plugins,
      sources,
      runners: {
        detected: detectedRunners,
        config: runnerConfig,
        schedule,
        jobs: [],
        demoMode: true,
        totalSessions: sessions.length,
        classifiedSessions: classifiedCount,
        syncState,
        scope: { defaultScope: 'none', rules: [] },
        hasScopeConfig: false,
      },
      runnerModels,
      runs,
      annualSummary,
      counts: {
        subagentSessions: countOf('subagent'),
        systemSessions: countOf('system'),
        filteredNoiseSessions: weekOverview.filteredNoiseSessions,
      },
    };
  } finally {
    db.close();
  }
}

async function main() {
  const outDir = resolve(rootDir, process.env.PAGES_OUT_DIR || 'dist-pages');
  const basePath = process.env.VITE_BASE_PATH || '/idid/';
  const tmpDir = mkdtempSync(join(tmpdir(), 'idid-pages-seed-'));

  let bundle;
  try {
    const en = await exportLocaleDataset('en', tmpDir);
    const zh = await exportLocaleDataset('zh', tmpDir);
    bundle = {
      version: 1,
      anchorDayStartMs: ANCHOR_DAY_START_MS,
      anchorNowMs: ANCHOR_NOW_MS,
      en,
      zh,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Build static web bundle into dist-pages/ via Vite
  const isWin = process.platform === 'win32';
  const viteRes = spawnSync(
    isWin ? 'npm.cmd' : 'npm',
    ['--prefix', 'web', 'run', 'build'],
    {
      cwd: rootDir,
      stdio: 'inherit',
      shell: isWin,
      windowsHide: true,
      env: {
        ...process.env,
        VITE_STATIC_DEMO: '1',
        VITE_BASE_PATH: basePath,
        VITE_OUT_DIR: outDir,
      },
    },
  );
  if (viteRes.status !== 0) {
    process.exit(viteRes.status ?? 1);
  }

  mkdirSync(outDir, { recursive: true });
  const dataPath = join(outDir, 'demo-data.json');
  const json = JSON.stringify(bundle);
  writeFileSync(dataPath, json, 'utf8');

  const indexPath = join(outDir, 'index.html');
  const faviconPath = join(outDir, 'favicon.svg');
  if (!existsSync(indexPath) || !existsSync(faviconPath)) {
    throw new Error(`Static Pages build incomplete: missing index.html or favicon.svg in ${outDir}`);
  }
  const indexHtml = readFileSync(indexPath, 'utf8');
  console.log(
    `STATIC_DEMO_BUILD: OK (${outDir}, base=${basePath}, demo-data.json=${(Buffer.byteLength(json) / 1024).toFixed(1)} KB, EN=${bundle.en.sessions.length} sessions, ZH=${bundle.zh.sessions.length} sessions)`,
  );
  if (!indexHtml.includes(basePath)) {
    console.warn(`Warning: ${indexPath} does not reference base path ${basePath}`);
  }
}

await main();
