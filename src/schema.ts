import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

const SCHEMA_VERSION = 1;

// Timestamps are UTC milliseconds. JSON is stored as TEXT.
// Fact ids are '<agent>:<id from the source>'; derived rows use random UUIDs.
const SCHEMA_SQL = `
CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  agent        TEXT NOT NULL,
  native_id    TEXT NOT NULL,
  host         TEXT NOT NULL,
  kind         TEXT NOT NULL,     -- main | subagent | system
  parent_id    TEXT,              -- no foreign key: the parent may not be collected yet
  cwd          TEXT,
  repo_url     TEXT,
  git_branch   TEXT,
  title        TEXT,
  extra          TEXT,
  manual_scope   TEXT,              -- work | personal | null (user override)
  ignored        INTEGER NOT NULL DEFAULT 0,  -- 1 = muted/hidden from views, stats, search, reports, MCP
  ignored_source TEXT,              -- user | model | null ('user' with ignored=0 protects from AI re-ignore)
  ignored_at     INTEGER,
  ignored_run_id TEXT
);
CREATE INDEX sessions_parent ON sessions (parent_id);

CREATE TABLE turns (
  id                 TEXT PRIMARY KEY,  -- a turn found in several files is stored once
  session_id         TEXT NOT NULL REFERENCES sessions(id),  -- its one owner; totals count it here only
  idx                INTEGER NOT NULL,  -- order among the session's own turns
  started_at         INTEGER NOT NULL,
  ended_at           INTEGER,           -- time of the last record; null if nothing followed the input
  initiator          TEXT NOT NULL,     -- human | agent | system
  initiator_raw      TEXT,
  input_text         TEXT,
  conclusion_text    TEXT,
  commentary_text    TEXT,
  status             TEXT NOT NULL,     -- completed | interrupted | failed | open
  model              TEXT,
  input_tokens       INTEGER,
  output_tokens      INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  extra              TEXT
);
CREATE INDEX turns_session ON turns (session_id, idx);

-- The full history of each session, in order: its own turns, and for a forked
-- session also the turns it inherited, which other sessions own.
CREATE TABLE session_turns (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  idx        INTEGER NOT NULL,
  turn_id    TEXT NOT NULL REFERENCES turns(id),
  PRIMARY KEY (session_id, idx)
) WITHOUT ROWID;
CREATE UNIQUE INDEX session_turns_turn ON session_turns (turn_id, session_id);

CREATE TABLE tool_calls (
  id            TEXT PRIMARY KEY,
  turn_id       TEXT NOT NULL REFERENCES turns(id),
  name          TEXT NOT NULL,
  category      TEXT NOT NULL,   -- shell | file_read | file_edit | search | web | mcp | subagent | other
  target        TEXT,            -- file path, start of the command, URL or pattern
  ok            INTEGER,         -- 1 | 0 | null when unknown
  started_at    INTEGER,
  ended_at      INTEGER,
  approved_by   TEXT,            -- human | auto | null when unknown
  output_bytes  INTEGER,
  error_excerpt TEXT
);
CREATE INDEX tool_calls_turn ON tool_calls (turn_id);

CREATE TABLE topics (
  id         TEXT PRIMARY KEY,
  parent_id  TEXT REFERENCES topics(id),
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active',  -- active | done | archived
  scope      TEXT,                            -- work | personal | null
  source     TEXT NOT NULL,                   -- rule | model | user
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX topics_name ON topics (COALESCE(parent_id, ''), name);

CREATE TABLE runs (
  id                TEXT PRIMARY KEY,
  analyzer          TEXT NOT NULL,
  engine            TEXT NOT NULL,   -- rule | mcp:<client name>
  session_id        TEXT REFERENCES sessions(id),
  input_fingerprint TEXT,
  created_at        INTEGER NOT NULL,
  meta              TEXT           -- JSON: optional token usage & undo snapshot
);
CREATE INDEX runs_session ON runs (session_id, analyzer);

CREATE TABLE topic_links (
  id            TEXT PRIMARY KEY,
  topic_id      TEXT NOT NULL REFERENCES topics(id),
  session_id    TEXT NOT NULL REFERENCES sessions(id),
  start_turn_id TEXT REFERENCES turns(id),   -- both null: the whole session
  end_turn_id   TEXT REFERENCES turns(id),
  reason        TEXT,
  source        TEXT NOT NULL,
  run_id        TEXT REFERENCES runs(id),
  created_at    INTEGER NOT NULL
);
CREATE INDEX topic_links_session ON topic_links (session_id);
CREATE INDEX topic_links_topic ON topic_links (topic_id);

CREATE TABLE annotations (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,   -- summary | outcome
  session_id    TEXT NOT NULL REFERENCES sessions(id),
  start_turn_id TEXT REFERENCES turns(id),
  end_turn_id   TEXT REFERENCES turns(id),
  value         TEXT NOT NULL,
  source        TEXT NOT NULL,
  run_id        TEXT REFERENCES runs(id),
  created_at    INTEGER NOT NULL
);
CREATE INDEX annotations_session ON annotations (session_id, kind);

CREATE TABLE insights (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,   -- daily | weekly | monthly
  scope        TEXT NOT NULL DEFAULT 'all', -- all | work | personal
  period_start INTEGER NOT NULL,
  period_end   INTEGER NOT NULL,
  body         TEXT NOT NULL,
  basis        TEXT NOT NULL,
  source       TEXT NOT NULL,   -- model | user
  run_id       TEXT REFERENCES runs(id),
  created_at   INTEGER NOT NULL
);

CREATE TABLE sync_cursors (
  host           TEXT NOT NULL,
  agent          TEXT NOT NULL,
  unit           TEXT NOT NULL,
  path           TEXT NOT NULL,
  file_size      INTEGER NOT NULL,
  file_mtime     INTEGER NOT NULL,
  cursor         TEXT NOT NULL,
  parser_version INTEGER NOT NULL,
  synced_at      INTEGER NOT NULL,
  PRIMARY KEY (host, agent, unit)
);

-- Claude Code only. Its files copy each other's records when a session is
-- forked or resumed. This remembers the turn each record was first stored in,
-- so that a copy found in another file is not stored again.
CREATE TABLE claude_code_records (
  uuid    TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id)
) WITHOUT ROWID;

-- One row per session, computed from its own turns.
CREATE VIEW session_overview AS
SELECT
  s.id AS session_id,
  agg.started_at,
  agg.last_active_at,
  agg.turn_count,
  agg.human_turn_count,
  agg.input_tokens,
  agg.output_tokens,
  agg.cache_read_tokens,
  agg.cache_write_tokens,
  (SELECT input_text FROM turns
    WHERE session_id = s.id AND initiator = 'human' ORDER BY idx ASC LIMIT 1) AS first_input,
  (SELECT input_text FROM turns
    WHERE session_id = s.id AND initiator = 'human' ORDER BY idx DESC LIMIT 1) AS last_input,
  last.conclusion_text AS last_conclusion,
  last.status AS last_status,
  last.id || '|' || COALESCE(last.ended_at, '') || '|' || last.status AS fingerprint
FROM sessions s
JOIN (
  SELECT
    session_id,
    MIN(started_at) AS started_at,
    MAX(COALESCE(ended_at, started_at)) AS last_active_at,
    COUNT(*) AS turn_count,
    SUM(initiator = 'human') AS human_turn_count,
    SUM(input_tokens) AS input_tokens,
    SUM(output_tokens) AS output_tokens,
    SUM(cache_read_tokens) AS cache_read_tokens,
    SUM(cache_write_tokens) AS cache_write_tokens,
    MAX(idx) AS last_idx
  FROM turns
  GROUP BY session_id
) agg ON agg.session_id = s.id
JOIN turns last ON last.session_id = s.id AND last.idx = agg.last_idx;

-- Moments that prove the person was there, for estimating their time.
-- A turn cut short by the next one is not counted: only an explicit interrupt is.
CREATE VIEW human_actions AS
SELECT started_at AS ts, session_id, id AS turn_id, 'input' AS kind
  FROM turns WHERE initiator = 'human'
UNION ALL
SELECT ended_at, session_id, id, 'interrupt'
  FROM turns
 WHERE status = 'interrupted' AND ended_at IS NOT NULL
   AND json_extract(extra, '$.superseded') IS NULL;
`;

/**
 * Query helpers. `T` names the columns the SQL selects: the two are kept in step by hand.
 * Rows come back as plain objects, so that they can be handed on as results.
 */
export function all<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params).map((row) => ({ ...row })) as T[];
}

export function get<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  const row = db.prepare(sql).get(...params);
  return row && ({ ...row } as T);
}

/** Runs `fn` as one write transaction: either all of it is stored, or none. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const PERF_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS turns_started_at ON turns (started_at, session_id, id);
CREATE INDEX IF NOT EXISTS turns_session_bounds ON turns (session_id, started_at, ended_at, idx);
CREATE INDEX IF NOT EXISTS turns_human_started ON turns (started_at, session_id, id) WHERE initiator = 'human';
CREATE INDEX IF NOT EXISTS turns_interrupted_ended ON turns (ended_at, session_id, id) WHERE status = 'interrupted' AND ended_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_kind ON sessions (kind, id);
CREATE INDEX IF NOT EXISTS sessions_ignored ON sessions (ignored, kind, id);
CREATE INDEX IF NOT EXISTS tool_calls_turn_span ON tool_calls (turn_id, started_at, ended_at);
CREATE INDEX IF NOT EXISTS tool_calls_turn_cat ON tool_calls (turn_id, category, ok, approved_by);
CREATE INDEX IF NOT EXISTS tool_calls_file_edit ON tool_calls (turn_id, target, ended_at, started_at) WHERE category = 'file_edit';
CREATE INDEX IF NOT EXISTS runs_created_at ON runs (created_at DESC);
CREATE INDEX IF NOT EXISTS topic_links_run ON topic_links (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS annotations_run ON annotations (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS insights_run ON insights (run_id) WHERE run_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS stalled_dismissals (
  topic_id                 TEXT PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
  dismissed_last_active_at INTEGER NOT NULL,
  dismissed_at             INTEGER NOT NULL
);
`;

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    // The wait is for a collection run and an MCP server writing at the same moment.
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -65536; PRAGMA temp_store = MEMORY;',
    );
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version === 0) {
      db.exec(`BEGIN; ${SCHEMA_SQL} ${PERF_INDEXES_SQL} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
    } else if (version !== SCHEMA_VERSION) {
      throw new Error(`${path} has schema version ${version}, this build expects ${SCHEMA_VERSION}`);
    } else {
      try {
        const runCols = all<{ name: string }>(db, 'PRAGMA table_info(runs)');
        if (!runCols.some((c) => c.name === 'meta')) {
          db.exec('ALTER TABLE runs ADD COLUMN meta TEXT');
        }
        const sessionCols = all<{ name: string }>(db, 'PRAGMA table_info(sessions)');
        if (!sessionCols.some((c) => c.name === 'manual_scope')) {
          db.exec('ALTER TABLE sessions ADD COLUMN manual_scope TEXT');
        }
        if (!sessionCols.some((c) => c.name === 'ignored')) {
          db.exec('ALTER TABLE sessions ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0');
        }
        if (!sessionCols.some((c) => c.name === 'ignored_source')) {
          db.exec('ALTER TABLE sessions ADD COLUMN ignored_source TEXT');
        }
        if (!sessionCols.some((c) => c.name === 'ignored_at')) {
          db.exec('ALTER TABLE sessions ADD COLUMN ignored_at INTEGER');
        }
        if (!sessionCols.some((c) => c.name === 'ignored_run_id')) {
          db.exec('ALTER TABLE sessions ADD COLUMN ignored_run_id TEXT');
        }
        const topicCols = all<{ name: string }>(db, 'PRAGMA table_info(topics)');
        if (!topicCols.some((c) => c.name === 'scope')) {
          db.exec('ALTER TABLE topics ADD COLUMN scope TEXT');
        }
        const insightCols = all<{ name: string }>(db, 'PRAGMA table_info(insights)');
        if (!insightCols.some((c) => c.name === 'scope')) {
          db.exec("ALTER TABLE insights ADD COLUMN scope TEXT NOT NULL DEFAULT 'all'");
        }
        db.exec(PERF_INDEXES_SQL);
      } catch {
        // ignore if opened on a read-only database
      }
    }
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close failure on error path
    }
    throw err;
  }
}
