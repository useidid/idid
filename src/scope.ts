import type { DatabaseSync } from 'node:sqlite';
import { normalizePrivacyCwd, resolvedScopeConfig } from './config.ts';
import type { Config, ScopeConfig, ScopeRule } from './config.ts';
import { InputError } from './errors.ts';
import { cwdMatchesPrefix } from './privacy.ts';
import { all, get } from './schema.ts';
import type { ScopeFilter, SessionKind, WorkScope } from './types.ts';

export type ScopeOrigin =
  | 'manual'
  | 'topic'
  | 'rule_repo'
  | 'rule_cwd'
  | 'rule_host'
  | 'default'
  | 'none';

export interface ResolvedScope {
  scope: WorkScope | null;
  origin: ScopeOrigin;
  /** Human-readable source label (e.g. topic name, host name, repo/path pattern), null for manual/default/none. */
  reason: string | null;
}

export interface ResolvedTopicScope {
  ownScope: WorkScope | null;
  effectiveScope: WorkScope | null;
  inheritedFrom: string | null;
}

export interface ScopeResolver {
  readonly config: ScopeConfig;
  /**
   * True when Work/Personal separation is active: explicit `config.scope.enabled === true`,
   * or (when `enabled` is omitted for legacy compatibility) any default scope, rule, topic scope, or manual override exists.
   * Explicit `config.scope.enabled === false` always turns separation off without erasing saved rules/tags.
   */
  readonly hasScopeConfig: boolean;
  resolveTopic(topicId: string): ResolvedTopicScope;
  resolveSession(sessionId: string): ResolvedScope;
  /** Returns undefined when filter is 'all' or omitted; otherwise exact matching session IDs (incl. child subagents). */
  matchingSessionIds(filter: ScopeFilter | undefined): string[] | undefined;
  /** Returns null when filter is 'all' or omitted; otherwise Set of matching session IDs (incl. child subagents). */
  matchingSessionIdSet(filter: ScopeFilter | undefined): Set<string> | null;
}

export function parseScopeFilter(raw: unknown): ScopeFilter {
  if (raw === undefined || raw === null || raw === '' || raw === 'all') return 'all';
  if (raw === 'work' || raw === 'personal') return raw;
  throw new InputError(`invalid scope filter: ${String(raw)} (expected all, work, or personal)`);
}

export function parseWorkScope(raw: unknown): WorkScope | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw === 'work' || raw === 'personal') return raw;
  throw new InputError(`invalid scope: ${String(raw)} (expected work, personal, or null)`);
}

function matchDataRules(
  rules: ScopeRule[],
  session: { host: string; cwd: string | null; repoUrl: string | null },
): ResolvedScope | null {
  let bestSpecific: { scope: WorkScope; origin: 'rule_repo' | 'rule_cwd'; reason: string; score: number } | null = null;
  let hostMatch: { scope: WorkScope; reason: string } | null = null;

  for (const rule of rules) {
    if ('repoUrl' in rule) {
      if (session.repoUrl !== null && session.repoUrl.startsWith(rule.repoUrl)) {
        const score = rule.repoUrl.length;
        if (
          !bestSpecific ||
          score > bestSpecific.score ||
          (score === bestSpecific.score && rule.scope === 'personal' && bestSpecific.scope !== 'personal')
        ) {
          bestSpecific = { scope: rule.scope, origin: 'rule_repo', reason: rule.repoUrl, score };
        }
      }
    } else if ('cwd' in rule) {
      if (cwdMatchesPrefix(session.cwd, rule.cwd)) {
        const score = normalizePrivacyCwd(rule.cwd).length;
        if (
          !bestSpecific ||
          score > bestSpecific.score ||
          (score === bestSpecific.score && rule.scope === 'personal' && bestSpecific.scope !== 'personal')
        ) {
          bestSpecific = { scope: rule.scope, origin: 'rule_cwd', reason: rule.cwd, score };
        }
      }
    } else if ('host' in rule) {
      if (session.host === rule.host) {
        if (!hostMatch || (rule.scope === 'personal' && hostMatch.scope !== 'personal')) {
          hostMatch = { scope: rule.scope, reason: rule.host };
        }
      }
    }
  }

  if (bestSpecific) {
    return { scope: bestSpecific.scope, origin: bestSpecific.origin, reason: bestSpecific.reason };
  }
  if (hostMatch) {
    return { scope: hostMatch.scope, origin: 'rule_host', reason: hostMatch.reason };
  }
  return null;
}

/**
 * Builds a fast in-memory resolver for session & topic Work/Personal scopes.
 *
 * Priority (highest wins):
 * 1. Manual override on session (`sessions.manual_scope`)
 * 2. Linked topic (or ancestor topic) scope (`topics.scope`); if a session links to both
 *    personal and work topics, personal wins to prevent leaking personal work into work reports.
 * 3. Data-source rules (`config.scope.rules`): repoUrl/cwd (longest match) > host
 * 4. Global default fallback (`config.scope.defaultScope`)
 */
function normalizeScopeConfig(configOrScope?: Config | ScopeConfig | null): ScopeConfig {
  if (!configOrScope) return { defaultScope: 'none', rules: [] };
  return 'defaultScope' in configOrScope ? configOrScope : resolvedScopeConfig(configOrScope);
}

/**
 * Fast check matching `createScopeResolver(db, configOrScope).hasScopeConfig`
 * without loading every topic, session, and topic_link into memory.
 */
export function hasScopeConfigConfigured(
  db: DatabaseSync,
  configOrScope?: Config | ScopeConfig | null,
): boolean {
  const scopeCfg = normalizeScopeConfig(configOrScope);
  if (scopeCfg.enabled === false) return false;
  if (scopeCfg.enabled === true || scopeCfg.defaultScope !== 'none' || scopeCfg.rules.length > 0) return true;
  if (get<{ x: number }>(db, "SELECT 1 AS x FROM topics WHERE scope IN ('work', 'personal') LIMIT 1")) return true;
  return (
    get<{ x: number }>(
      db,
      "SELECT 1 AS x FROM sessions WHERE ignored = 0 AND manual_scope IN ('work', 'personal') LIMIT 1",
    ) !== undefined
  );
}

export function createScopeResolver(
  db: DatabaseSync,
  configOrScope?: Config | ScopeConfig | null,
): ScopeResolver {
  const scopeCfg = normalizeScopeConfig(configOrScope);

  const topicRows = all<{ id: string; parentId: string | null; name: string; scope: WorkScope | null }>(
    db,
    'SELECT id, parent_id AS parentId, name, scope FROM topics',
  );
  const topicById = new Map(topicRows.map((t) => [t.id, t]));
  const anyTopicScoped = topicRows.some((t) => t.scope === 'work' || t.scope === 'personal');

  const resolvedTopics = new Map<string, ResolvedTopicScope>();
  const resolveTopic = (topicId: string): ResolvedTopicScope => {
    const cached = resolvedTopics.get(topicId);
    if (cached) return cached;
    const row = topicById.get(topicId);
    if (!row) {
      const empty: ResolvedTopicScope = { ownScope: null, effectiveScope: null, inheritedFrom: null };
      resolvedTopics.set(topicId, empty);
      return empty;
    }
    const ownScope: WorkScope | null = row.scope === 'work' || row.scope === 'personal' ? row.scope : null;
    if (ownScope) {
      const res: ResolvedTopicScope = { ownScope, effectiveScope: ownScope, inheritedFrom: null };
      resolvedTopics.set(topicId, res);
      return res;
    }
    let cur = row.parentId;
    const seen = new Set<string>([topicId]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const ancestor = topicById.get(cur);
      if (!ancestor) break;
      if (ancestor.scope === 'work' || ancestor.scope === 'personal') {
        const res: ResolvedTopicScope = { ownScope: null, effectiveScope: ancestor.scope, inheritedFrom: ancestor.name };
        resolvedTopics.set(topicId, res);
        return res;
      }
      cur = ancestor.parentId;
    }
    const none: ResolvedTopicScope = { ownScope: null, effectiveScope: null, inheritedFrom: null };
    resolvedTopics.set(topicId, none);
    return none;
  };

  const sessionRows = all<{
    id: string;
    host: string;
    kind: SessionKind;
    parentId: string | null;
    cwd: string | null;
    repoUrl: string | null;
    manualScope: WorkScope | null;
    ignored: number;
  }>(
    db,
    'SELECT id, host, kind, parent_id AS parentId, cwd, repo_url AS repoUrl, manual_scope AS manualScope, ignored FROM sessions',
  );
  const sessionById = new Map(sessionRows.map((s) => [s.id, s]));
  const anySessionScoped = sessionRows.some(
    (s) => s.ignored === 0 && (s.manualScope === 'work' || s.manualScope === 'personal'),
  );

  const linkRows = all<{ sessionId: string; topicId: string }>(
    db,
    'SELECT DISTINCT session_id AS sessionId, topic_id AS topicId FROM topic_links',
  );
  const topicsBySession = new Map<string, string[]>();
  for (const l of linkRows) {
    const arr = topicsBySession.get(l.sessionId);
    if (arr) arr.push(l.topicId);
    else topicsBySession.set(l.sessionId, [l.topicId]);
  }

  const hasScopeConfig =
    scopeCfg.enabled === false
      ? false
      : scopeCfg.enabled === true ||
        scopeCfg.defaultScope !== 'none' ||
        scopeCfg.rules.length > 0 ||
        anyTopicScoped ||
        anySessionScoped;

  const resolvedSessions = new Map<string, ResolvedScope>();
  const resolveSession = (sessionId: string): ResolvedScope => {
    const cached = resolvedSessions.get(sessionId);
    if (cached) return cached;
    const s = sessionById.get(sessionId);
    if (!s) {
      const none: ResolvedScope = { scope: null, origin: 'none', reason: null };
      resolvedSessions.set(sessionId, none);
      return none;
    }

    // Child subagent/system sessions inherit the scope of their owning main session.
    if (s.kind !== 'main' && s.parentId && sessionById.has(s.parentId)) {
      let root = s.parentId;
      const seen = new Set<string>([s.id]);
      while (root && !seen.has(root)) {
        seen.add(root);
        const parent = sessionById.get(root);
        if (!parent) break;
        if (parent.kind === 'main' || !parent.parentId || !sessionById.has(parent.parentId)) {
          const inherited = resolveSession(parent.id);
          resolvedSessions.set(sessionId, inherited);
          return inherited;
        }
        root = parent.parentId;
      }
    }

    // 1. Manual override on session
    if (s.manualScope === 'work' || s.manualScope === 'personal') {
      const res: ResolvedScope = { scope: s.manualScope, origin: 'manual', reason: null };
      resolvedSessions.set(sessionId, res);
      return res;
    }

    // 2. Linked topic / ancestor topic scope (personal wins over work on mixed links)
    const linkedIds = topicsBySession.get(s.id) ?? [];
    let topicWorkReason: string | null = null;
    for (const tid of linkedIds) {
      const ts = resolveTopic(tid);
      if (ts.effectiveScope === 'personal') {
        const name = ts.inheritedFrom ?? topicById.get(tid)?.name ?? null;
        const res: ResolvedScope = { scope: 'personal', origin: 'topic', reason: name };
        resolvedSessions.set(sessionId, res);
        return res;
      }
      if (ts.effectiveScope === 'work' && topicWorkReason === null) {
        topicWorkReason = ts.inheritedFrom ?? topicById.get(tid)?.name ?? null;
      }
    }
    if (topicWorkReason !== null) {
      const res: ResolvedScope = { scope: 'work', origin: 'topic', reason: topicWorkReason };
      resolvedSessions.set(sessionId, res);
      return res;
    }

    // 3. Data-source rules (repoUrl/cwd > host)
    const byRule = matchDataRules(scopeCfg.rules, s);
    if (byRule) {
      resolvedSessions.set(sessionId, byRule);
      return byRule;
    }

    // 4. Global default fallback (when Work/Personal separation is active, never leave a session in a null black hole;
    //    default to 'personal' if defaultScope is 'none' to prevent leaking untagged personal chats into work views).
    if (scopeCfg.defaultScope === 'work' || scopeCfg.defaultScope === 'personal') {
      const res: ResolvedScope = { scope: scopeCfg.defaultScope, origin: 'default', reason: null };
      resolvedSessions.set(sessionId, res);
      return res;
    }
    if (hasScopeConfig) {
      const res: ResolvedScope = { scope: 'personal', origin: 'default', reason: null };
      resolvedSessions.set(sessionId, res);
      return res;
    }

    const none: ResolvedScope = { scope: null, origin: 'none', reason: null };
    resolvedSessions.set(sessionId, none);
    return none;
  };

  const setCache = new Map<WorkScope, Set<string>>();
  const matchingSessionIdSet = (filter: ScopeFilter | undefined): Set<string> | null => {
    if (!filter || filter === 'all') return null;
    const cached = setCache.get(filter);
    if (cached) return cached;
    const matched = new Set<string>();
    for (const s of sessionRows) {
      if (s.ignored !== 0) continue;
      if (resolveSession(s.id).scope === filter) matched.add(s.id);
    }
    setCache.set(filter, matched);
    return matched;
  };

  const matchingSessionIds = (filter: ScopeFilter | undefined): string[] | undefined => {
    const set = matchingSessionIdSet(filter);
    return set === null ? undefined : [...set];
  };

  return {
    config: scopeCfg,
    hasScopeConfig,
    resolveTopic,
    resolveSession,
    matchingSessionIds,
    matchingSessionIdSet,
  };
}
