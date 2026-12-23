#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import type { Server } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pkg from '../package.json' with { type: 'json' };
import { openBrowserUrl, shouldAutoOpenBrowser } from './browser.ts';
import { hostsToSync, ididHome, isEphemeralNpxPath, loadConfig, resolveCliEntry, resolvedScheduleConfig } from './config.ts';
import { installSkills } from './core/plugins.ts';
import { stats } from './core/stats.ts';
import { topicDetail } from './core/web.ts';
import { compactDatabase, listTopics, listTopicsCatalog } from './core/write.ts';
import { cleanupPendingUpdateArtifacts, EXIT_FOR_UPDATE_MARKER } from './core/updater.ts';
import { seedDemoDatabase } from './demo.ts';
import { InputError } from './errors.ts';
import { createMcpServer, serveStdio } from './mcp.ts';
import { resolveTopicMatch, statsText, topicDetailText, topicsCatalogText } from './present.ts';
import { openDatabase } from './schema.ts';
import { createHttpServer } from './server.ts';
import { syncHosts } from './sync/run.ts';
import type { TopicStatus } from './types.ts';

const USAGE = `usage:
  idid [start|serve] [--db <file>] [--config <file>] [--port <n>] [--bind <addr>] [--tz <zone>] [--no-open]
                                                        start the local HTTP API and Web UI server (default)
  idid demo          [--port <n>] [--bind <addr>] [--tz <zone>] [--lang <en|zh>] [--db <file>] [--no-open]
                                                        launch an instant preview with 100% synthetic demo data
  idid sync          [--db <file>] [--config <file>] [--host <name>]
                                                        collect sessions into the database, from the
                                                        hosts in the config or from the one named
                     [--claude-root <dir>] [--codex-root <dir>] [--antigravity-root <dir>]
                     [--opencode-root <dir>] [--dsh-root <dir>] [--pi-root <dir>]
                                                        collect from these directories of this machine
                                                        instead, under the label given with --host
  idid stats         [--db <file>] [--days <n>] [--tz <zone>]
                                                        print counts and time for the last n days
  idid topics        [--db <file>] [--status <planned|active|done|stalled|archived>] [--tz <zone>] [--json]
                                                        list topics with session counts and latest progress
  idid topic         <name-or-id> [--db <file>] [--tz <zone>] [--json]
                                                        show progress, milestones, and recent sessions for one topic
  idid compact       [--db <file>]                      clear duplicated Codex system review prompts and vacuum the database
  idid mcp           [--db <file>]                      serve the database to an agent over stdio
  idid install-skill                                    link or copy built-in skills into ~/.agents/skills, ~/.claude/skills & ~/.codex/skills
  idid schedule sync <on|off> [--minutes <n>]           install/remove native OS sync schedule (launchd / cron / Windows Task Scheduler)

options:
  -h, --help                                            print this help message
  -v, --version                                         print the installed idid version

environment:
  IDID_HOME                                             override ~/.idid data directory (idid.db, config.json, mirrors/)`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
    'no-open': { type: 'boolean', default: false },
    db: { type: 'string', default: join(ididHome(), 'idid.db') },
    config: { type: 'string' },
    'claude-root': { type: 'string' },
    'codex-root': { type: 'string' },
    'antigravity-root': { type: 'string' },
    'opencode-root': { type: 'string' },
    'dsh-root': { type: 'string' },
    'pi-root': { type: 'string' },
    host: { type: 'string' },
    days: { type: 'string', default: '30' },
    tz: { type: 'string', default: Intl.DateTimeFormat().resolvedOptions().timeZone },
    port: { type: 'string', default: '3777' },
    bind: { type: 'string', default: '127.0.0.1' },
    minutes: { type: 'string', default: '15' },
    lang: { type: 'string' },
    status: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXPLICIT_PORT = process.argv.some((a) => a === '--port' || a.startsWith('--port='));

async function probeRunningIdid(bind: string, port: number): Promise<{ running: boolean; demoMode: boolean }> {
  const host = bind === '0.0.0.0' || bind === '::' ? '127.0.0.1' : bind.includes(':') ? `[${bind}]` : bind;
  try {
    const res = await fetch(`http://${host}:${port}/api/runners`, {
      signal: AbortSignal.timeout(600),
    });
    if (!res.ok) return { running: false, demoMode: false };
    const data = (await res.json()) as { detected?: unknown; demoMode?: unknown };
    if (Array.isArray(data.detected)) {
      return { running: true, demoMode: Boolean(data.demoMode) };
    }
    return { running: false, demoMode: false };
  } catch {
    return { running: false, demoMode: false };
  }
}

function listenOnce(server: Server, port: number, bind: string): Promise<number> {
  return new Promise<number>((resolveListen, rejectListen) => {
    const onErr = (err: Error) => {
      server.off('listening', onOk);
      rejectListen(err);
    };
    const onOk = () => {
      server.off('error', onErr);
      const addr = server.address();
      resolveListen(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(port, bind);
  });
}

async function listenWithPortHandling(
  server: Server,
  opts: { bind: string; port: number; explicitPort: boolean; mode: 'serve' | 'demo' },
): Promise<{ actualPort: number; reusedExisting: boolean; shiftedFrom: number | null }> {
  try {
    const actualPort = await listenOnce(server, opts.port, opts.bind);
    return { actualPort, reusedExisting: false, shiftedFrom: null };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'EADDRINUSE') throw err;

    if (opts.explicitPort || opts.port === 0) {
      throw new InputError(`Port ${opts.port} is already in use. Try --port ${opts.port + 1}`);
    }

    // Default port collision: if `serve` finds an existing non-demo idid instance, reuse it cleanly.
    if (opts.mode === 'serve') {
      const probe = await probeRunningIdid(opts.bind, opts.port);
      if (probe.running && !probe.demoMode) {
        return { actualPort: opts.port, reusedExisting: true, shiftedFrom: null };
      }
    }

    // Otherwise shift automatically to the next free port in [port + 1, port + 20].
    const maxPort = Math.min(65535, opts.port + 20);
    for (let candidate = opts.port + 1; candidate <= maxPort; candidate += 1) {
      try {
        const actualPort = await listenOnce(server, candidate, opts.bind);
        return { actualPort, reusedExisting: false, shiftedFrom: opts.port };
      } catch (nextErr) {
        if ((nextErr as NodeJS.ErrnoException | null)?.code !== 'EADDRINUSE') throw nextErr;
      }
    }
    throw new InputError(`Ports ${opts.port}-${maxPort} are all in use. Specify a free port with --port <n>.`);
  }
}

function configureOsSyncSchedule(action: 'on' | 'off', intervalMinutes: number): void {
  const cliPath = resolveCliEntry(REPO_DIR);
  if (action === 'on' && (isEphemeralNpxPath(REPO_DIR) || isEphemeralNpxPath(cliPath))) {
    throw new InputError(
      'Cannot enable OS background sync from a temporary npx cache directory. Install globally first: npm install -g useidid',
    );
  }
  const dbPath = resolve(values.db);
  const nodeBin = process.execPath;
  const parts = process.versions.node.split('.').map(Number);
  const stripFlag = cliPath.endsWith('.ts') && (parts[0] ?? 22) === 22 && (parts[1] ?? 0) < 18;

  if (process.platform === 'darwin') {
    const label = 'com.local.idid-sync';
    const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    const uid = process.getuid?.() ?? 501;
    if (action === 'off') {
      spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      if (existsSync(plistPath)) rmSync(plistPath);
      console.log(`removed macOS LaunchAgent schedule: ${plistPath}`);
      return;
    }
    mkdirSync(dirname(plistPath), { recursive: true });
    const args = [
      nodeBin,
      ...(stripFlag ? ['--experimental-strip-types', '--disable-warning=ExperimentalWarning'] : []),
      cliPath,
      'sync',
      '--db',
      dbPath,
    ];
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${a}</string>`).join('\n')}
  </array>
  <key>StartInterval</key>
  <integer>${intervalMinutes * 60}</integer>
  <key>StandardOutPath</key>
  <string>/tmp/idid-sync.out.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/idid-sync.err.log</string>
</dict>
</plist>
`;
    writeFileSync(plistPath, plist);
    spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'inherit' });
    console.log(`enabled macOS LaunchAgent sync every ${intervalMinutes}m: ${plistPath}`);
    return;
  }

  if (process.platform === 'win32') {
    const taskName = 'idid-sync';
    if (action === 'off') {
      spawnSync('schtasks', ['/Delete', '/TN', taskName, '/F'], { stdio: 'ignore', windowsHide: true });
      console.log(`removed Windows Task Scheduler sync: ${taskName}`);
      return;
    }
    const strip = stripFlag ? '--experimental-strip-types --disable-warning=ExperimentalWarning ' : '';
    const taskCmd = `"${nodeBin}" ${strip}"${cliPath}" sync --db "${dbPath}"`;
    const created = spawnSync(
      'schtasks',
      ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(intervalMinutes), '/TN', taskName, '/TR', taskCmd],
      { encoding: 'utf8', windowsHide: true },
    );
    if (created.error) {
      throw new InputError(`failed to invoke schtasks: ${created.error.message}`);
    }
    if (created.status !== 0) {
      throw new InputError(`failed to update Windows Task Scheduler: ${(created.stderr || created.stdout).trim()}`);
    }
    console.log(`enabled Windows Task Scheduler sync every ${intervalMinutes}m: ${taskName}`);
    return;
  }

  // Linux / POSIX crontab
  const marker = '# idid-sync-schedule';
  const current = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  const lines = (current.status === 0 ? current.stdout : '')
    .split('\n')
    .filter((line) => !line.includes(marker))
    .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''));
  if (action === 'on') {
    const strip = stripFlag ? '--experimental-strip-types --disable-warning=ExperimentalWarning ' : '';
    const cmd = `${nodeBin} ${strip}${cliPath} sync --db ${dbPath}`;
    lines.push(`*/${intervalMinutes} * * * * ${cmd} >> /tmp/idid-sync.log 2>&1 ${marker}`);
  }
  const next = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  const applied = spawnSync('crontab', ['-'], { input: next, encoding: 'utf8' });
  if (applied.status !== 0) {
    throw new InputError(`failed to update crontab: ${applied.stderr.trim()}`);
  }
  console.log(action === 'on' ? `enabled cron sync every ${intervalMinutes}m` : 'removed cron sync schedule');
}

const commands: Record<string, () => void | Promise<void>> = {
  async sync() {
    const config = loadConfig(values.config);
    const given = {
      'claude-code': values['claude-root'],
      codex: values['codex-root'],
      antigravity: values['antigravity-root'],
      opencode: values['opencode-root'],
      dsh: values['dsh-root'],
      pi: values['pi-root'],
    };
    const roots = Object.fromEntries(
      Object.entries(given).flatMap(([agent, root]) => (root === undefined ? [] : [[agent, resolve(root)]])),
    );
    const hosts = hostsToSync(config, { host: values.host, roots });
    const db = open();
    const allWell = await syncHosts(db, {
      hosts,
      privacy: config.privacy,
      // Copies of other machines' session files, kept next to the database.
      mirrors: join(dirname(values.db), 'mirrors'),
      log: (line) => console.log(line),
    });
    if (!allWell) process.exitCode = 1;
    const count = (table: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    console.log(
      `database ${values.db}: ${count('sessions')} sessions, ${count('turns')} turns, ${count('tool_calls')} tool calls`,
    );
  },

  stats() {
    const days = Number(values.days);
    if (!(days > 0)) throw new InputError(`--days takes a positive number, not "${values.days}"`);
    const to = Date.now();
    console.log(statsText(stats(open(), { from: to - days * 86_400_000, to, timezone: values.tz })));
  },

  topics() {
    const rawStatus = values.status?.trim();
    const valid = new Set<string>(['planned', 'active', 'done', 'stalled', 'archived']);
    if (rawStatus !== undefined && !valid.has(rawStatus)) {
      throw new InputError(`--status must be planned, active, done, stalled, or archived, got "${values.status}"`);
    }
    const db = open();
    try {
      const catalog = listTopicsCatalog(db, {
        status: rawStatus as TopicStatus | undefined,
        recentLimit: 3,
      });
      console.log(values.json ? JSON.stringify(catalog, null, 2) : topicsCatalogText(catalog, values.tz));
    } finally {
      db.close();
    }
  },

  topic() {
    const query = positionals[1]?.trim();
    if (!query) throw new InputError('usage: idid topic <name-or-id> [--json]');
    const db = open();
    try {
      const matched = resolveTopicMatch(listTopics(db), query);
      const detail = topicDetail(db, matched.id);
      console.log(values.json ? JSON.stringify(detail, null, 2) : topicDetailText(detail, values.tz));
    } finally {
      db.close();
    }
  },

  compact() {
    const dbPath = resolve(values.db);
    const totalBytes = () => {
      let sum = 0;
      for (const file of [dbPath, `${dbPath}-wal`]) {
        try {
          sum += statSync(file).size;
        } catch {
          // file may not exist yet or was removed after checkpoint
        }
      }
      return sum;
    };
    const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(2);
    const before = totalBytes();
    const db = open();
    let result: { clearedTurns: number; clearedTextBytes: number };
    try {
      result = compactDatabase(db);
    } finally {
      db.close();
    }
    const after = totalBytes();
    const saved = Math.max(0, before - after);
    const detail =
      result.clearedTurns === 0
        ? '0 prompts to clear'
        : `cleared ${result.clearedTurns} Codex system review prompts (${mb(result.clearedTextBytes)} MB text; token counts preserved)`;
    console.log(`compacted ${dbPath}: ${detail}, ${mb(before)} MB -> ${mb(after)} MB (-${mb(saved)} MB)`);
  },

  mcp() {
    const configPath = values.config ? resolve(values.config) : undefined;
    serveStdio(createMcpServer(open(), { timezone: values.tz, configPath }));
  },

  'install-skill'() {
    const res = installSkills({ skillsDir: join(REPO_DIR, 'skills') });
    for (const item of res.installed) {
      console.log(`installed ${item.skillId} -> ${item.dest} (${item.method})`);
    }
    console.log(`installed ${res.installed.length} skill links.`);
  },

  schedule() {
    const sub = positionals[1];
    const action = positionals[2];
    if (sub !== 'sync' || (action !== 'on' && action !== 'off')) {
      throw new InputError('usage: idid schedule sync <on|off> [--minutes <n>]');
    }
    const mins = Number(values.minutes);
    if (!Number.isInteger(mins) || mins < 1 || mins > 59) {
      throw new InputError(`--minutes must be an integer between 1 and 59, got "${values.minutes}"`);
    }
    configureOsSyncSchedule(action, mins);
  },

  async start() {
    return commands.serve!();
  },

  async serve() {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new InputError(`--port takes a valid port number, not "${values.port}"`);
    }
    const bind = values.bind;
    if (!LOOPBACK.has(bind)) {
      console.error(
        `warning: binding idid serve to non-loopback address "${bind}" exposes private session data on the network`,
      );
    }
    const db = open();
    const dbPath = resolve(values.db);
    const configPath = values.config ? resolve(values.config) : undefined;
    const initialCount = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE kind = 'main'`).get() as { n: number } | undefined)?.n ?? 0,
    );
    const cfg = loadConfig(configPath);
    const schedCfg = resolvedScheduleConfig(cfg);
    const viaLauncher = process.env.IDID_LAUNCHER === '1';
    const isDesktop = process.env.IDID_DESKTOP === '1';

    // Non-blocking startup cleanup of any temporary update artifacts / sibling backups left by a completed update.
    setImmediate(() => {
      cleanupPendingUpdateArtifacts(dirname(dbPath));
    });

    let shutdownForUpdate = () => {
      if (isDesktop) process.stdout.write(`${EXIT_FOR_UPDATE_MARKER}\n`);
    };

    const { server, scheduler, startInitialLocalSync } = createHttpServer({
      db,
      dbPath,
      configPath,
      timezone: values.tz,
      enableScheduler: true,
      onExitForUpdate: () => shutdownForUpdate(),
    });
    shutdownForUpdate = () => {
      scheduler.stop();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          db.close();
        } catch {
          // already closed
        }
        if (isDesktop) {
          process.stdout.write(`${EXIT_FOR_UPDATE_MARKER}\n`, () => {
            setTimeout(() => process.exit(0), 1200).unref();
          });
        } else {
          process.exit(0);
        }
      };
      const safetyTimer = setTimeout(finish, 1000);
      safetyTimer.unref();
      server.close(() => {
        clearTimeout(safetyTimer);
        finish();
      });
      server.closeAllConnections?.();
    };
    const bound = await listenWithPortHandling(server, {
      bind,
      port,
      explicitPort: EXPLICIT_PORT,
      mode: 'serve',
    });
    const localUrl = `http://${bind}:${bound.actualPort}`;
    if (bound.reusedExisting) {
      console.log(`idid is already running at ${localUrl}`);
      if (shouldAutoOpenBrowser({ bind, noOpen: values['no-open'] })) {
        openBrowserUrl(localUrl);
      }
      db.close();
      return;
    }
    if (bound.shiftedFrom !== null) {
      console.log(`Port ${bound.shiftedFrom} is already in use; listening on ${localUrl} instead.`);
    }
    if (viaLauncher) {
      console.log(`[2/3] Local server ready -> ${localUrl} (db: ${values.db})`);
    } else {
      console.log(`idid web server listening at ${localUrl} (db: ${values.db})`);
    }
    if (isDesktop) {
      // Machine-readable readiness line watched by the Tauri desktop shell.
      console.log(`IDID_READY_URL=${localUrl}`);
    }
    if (shouldAutoOpenBrowser({ bind, noOpen: values['no-open'] })) {
      openBrowserUrl(localUrl);
    }

    // Cold-start experience: start HTTP immediately (< 3s), then scan local agents asynchronously
    // while streaming progress both to the terminal and to the web UI's live onboarding card.
    if (initialCount === 0 && schedCfg.syncEnabled) {
      console.log(
        viaLauncher
          ? '[3/3] Scanning local AI agent sessions in the background (open the URL above now)...'
          : 'scanning local AI agent sessions in the background...',
      );
      void startInitialLocalSync({
        onAgentDone: ({ agent, sessions, elapsedMs }) => {
          console.log(
            `  ✓ ${agent}: ${sessions} session${sessions === 1 ? '' : 's'} (${((elapsedMs ?? 0) / 1000).toFixed(1)}s)`,
          );
        },
        onComplete: (totalSessions, elapsedMs) => {
          if (totalSessions > 0) {
            console.log(
              `✓ Initial scan complete: ${totalSessions} local session${totalSessions === 1 ? '' : 's'} indexed in ${(elapsedMs / 1000).toFixed(1)}s`,
            );
          } else {
            console.log(
              `no local AI agent sessions found yet — run "npx useidid demo" (or "idid demo") for an instant preview with sample data`,
            );
          }
          if (isDesktop) {
            void scheduler.runStartupCatchUp({ skipSync: true }).finally(() => scheduler.start());
          } else {
            scheduler.start();
          }
        },
      });
    } else {
      if (viaLauncher) {
        console.log(`[3/3] Ready (${initialCount} sessions indexed; background auto-sync active)`);
      }
      if (isDesktop) {
        void scheduler.runStartupCatchUp().finally(() => scheduler.start());
      } else if (schedCfg.syncEnabled) {
        void scheduler.tick().finally(() => scheduler.start());
      } else {
        scheduler.start();
      }
    }

    const shutdown = () => {
      scheduler.stop();
      server.close(() => {
        db.close();
        process.exit(0);
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  },

  async demo() {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new InputError(`--port takes a valid port number, not "${values.port}"`);
    }
    const bind = values.bind;
    const rawLang = values.lang?.toLowerCase();
    const localeEnv = (process.env.LC_ALL ?? process.env.LANG ?? '').toLowerCase();
    const lang: 'en' | 'zh' =
      rawLang === 'zh' || rawLang === 'en' ? rawLang : localeEnv.startsWith('zh') ? 'zh' : 'en';

    const defaultDemoDb = join(tmpdir(), 'idid-demo', 'demo.db');
    const explicitDb = process.argv.some((a) => a === '--db' || a.startsWith('--db='));
    const demoDbPath = resolve(explicitDb ? values.db : defaultDemoDb);
    const demoDir = dirname(demoDbPath);
    mkdirSync(demoDir, { recursive: true, mode: 0o700 });
    const enPath = explicitDb ? `${demoDbPath}.en` : join(demoDir, 'demo-en.db');
    const zhPath = explicitDb ? `${demoDbPath}.zh` : join(demoDir, 'demo-zh.db');
    for (const p of [enPath, zhPath]) {
      for (const suffix of ['', '-wal', '-shm']) {
        const f = `${p}${suffix}`;
        if (existsSync(f)) rmSync(f, { force: true });
      }
    }

    const now = Date.now();
    const dbEn = openDatabase(enPath);
    const dbZh = openDatabase(zhPath);
    const seededEn = seedDemoDatabase(dbEn, { now, timezone: values.tz, lang: 'en' });
    seedDemoDatabase(dbZh, { now, timezone: values.tz, lang: 'zh' });
    const primaryDb = lang === 'zh' ? dbZh : dbEn;
    const primaryPath = lang === 'zh' ? zhPath : enPath;

    const { server } = createHttpServer({
      db: primaryDb,
      dbPath: primaryPath,
      configPath: join(demoDir, 'config.json'),
      timezone: values.tz,
      enableScheduler: false,
      demoMode: true,
      demoDbs: { en: dbEn, zh: dbZh },
    });
    const bound = await listenWithPortHandling(server, {
      bind,
      port,
      explicitPort: EXPLICIT_PORT,
      mode: 'demo',
    });
    const demoUrl = `http://${bind}:${bound.actualPort}`;
    if (bound.shiftedFrom !== null) {
      console.log(`Port ${bound.shiftedFrom} is already in use; listening on ${demoUrl} instead.`);
    }
    console.log(
      `idid demo ready (${seededEn.sessions} synthetic sessions, ${seededEn.topics} topics, ${seededEn.insights} insights, EN+ZH instant switch; ~/.idid/idid.db untouched)`,
    );
    console.log(`idid demo server listening at ${demoUrl} (press Ctrl+C to stop)`);
    if (shouldAutoOpenBrowser({ bind, noOpen: values['no-open'] })) {
      openBrowserUrl(demoUrl);
    }
    const shutdown = () => {
      server.close(() => {
        dbEn.close();
        dbZh.close();
        process.exit(0);
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  },
};

function open() {
  // Session text is private: a directory made here is for its owner alone.
  mkdirSync(dirname(values.db), { recursive: true, mode: 0o700 });
  return openDatabase(values.db);
}

if (values.version) {
  console.log(`idid v${pkg.version}`);
  process.exit(0);
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const rawCommand = positionals[0];
const command = rawCommand === undefined ? commands.serve : commands[rawCommand];
if (!command) {
  console.error(USAGE);
  process.exit(2);
}
try {
  await command();
} catch (error) {
  if (!(error instanceof InputError)) throw error;
  console.error(error.message);
  process.exit(2);
}
