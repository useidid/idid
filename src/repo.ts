/**
 * Canonical repository identity normalization.
 *
 * Merges Git worktree checkouts (even after the worktree directory is deleted)
 * and cross-machine copies of the same repository (e.g. git URL on one host
 * and plain local path on another) into a single canonical repo identity.
 */

export function isUnknownRepo(project: string | null | undefined): boolean {
  if (!project) return true;
  const trimmed = project.trim();
  return !trimmed || trimmed === '(no project)' || trimmed === '(unknown)';
}

const GIT_URL_SCHEME = /^(?:https?|ssh|git|file):\/\//i;
const SCP_GIT_URL = /^[^/\s@]+@[^/\s:]+:(.+)$/;

export function isGitRemoteUrl(raw: string): boolean {
  const s = raw.trim();
  return GIT_URL_SCHEME.test(s) || SCP_GIT_URL.test(s);
}

const CODEX_DATED_DIR = /(?:^|\/)Documents\/Codex\/\d{4}-\d{2}-\d{2}(?:\/|-|$)/i;
const SYSTEM_TEMP_DIR = /^(?:\/private)?\/tmp(?:\/|$)|^\/var\/folders(?:\/|$)|(?:^|\/)AppData\/Local\/Temp(?:\/|$)/i;

/**
 * Returns true for Codex client auto-created dated folders and OS standard temp
 * directories, so they collapse into the unknown bucket when no Git remote URL exists.
 */
export function isEphemeralProjectPath(rawPath: string | null | undefined): boolean {
  if (!rawPath) return false;
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return false;
  return CODEX_DATED_DIR.test(normalized) || SYSTEM_TEMP_DIR.test(normalized);
}

/**
 * Strips common Git worktree path layouts so worktree sessions map back to
 * their parent repository even if the worktree folder no longer exists on disk.
 */
export function stripWorktreePath(rawPath: string): { path: string; stripped: boolean } {
  let cur = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  let stripped = false;

  // 1. Codex managed worktrees: ~/.codex/worktrees/<hash>/<repo>(/...)
  const codexMatch = /(?:^|\/)\.codex\/worktrees\/[^/]+\/([^/]+)(?:\/.*)?$/i.exec(cur);
  if (codexMatch?.[1]) {
    return { path: codexMatch[1], stripped: true };
  }

  // Repeat at most twice in case a worktree sits inside another known layout.
  for (let pass = 0; pass < 2; pass += 1) {
    // 2. Claude Code worktrees: <repo>/.claude/worktrees/<name>(/...)
    const claudeMatch = /^(.+?)\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/i.exec(cur);
    if (claudeMatch?.[1]) {
      cur = claudeMatch[1];
      stripped = true;
      continue;
    }

    // 3. Hidden worktrees dir: <repo>/.worktrees/<name>(/...)
    const dotWtMatch = /^(.+?)\/\.worktrees\/[^/]+(?:\/.*)?$/i.exec(cur);
    if (dotWtMatch?.[1]) {
      cur = dotWtMatch[1];
      stripped = true;
      continue;
    }

    // 4. Plain worktrees dir: <repo>/worktrees/<name>(/...)
    const plainWtMatch = /^(.+?)\/worktrees\/[^/]+(?:\/.*)?$/i.exec(cur);
    if (plainWtMatch?.[1]) {
      cur = plainWtMatch[1];
      stripped = true;
      continue;
    }

    // 5. Sibling `<repo>-worktrees/<subtask>` or `<repo>-worktrees`
    const suffixWorktrees = /^(.+?)-worktrees(?:\/.*)?$/i.exec(cur);
    if (suffixWorktrees?.[1] && !suffixWorktrees[1].endsWith('/')) {
      cur = suffixWorktrees[1];
      stripped = true;
      continue;
    }

    // 6. Sibling `<repo>-wt/<subtask>` or `<repo>-wt`
    const suffixWt = /^(.+?)-wt(?:\/.*)?$/i.exec(cur);
    if (suffixWt?.[1] && !suffixWt[1].endsWith('/')) {
      cur = suffixWt[1];
      stripped = true;
      continue;
    }

    break;
  }

  return { path: cur, stripped };
}

/** Extracts a short repository name from a git remote URL or filesystem path. */
export function extractRepoName(raw: string | null | undefined): string | null {
  if (isUnknownRepo(raw)) return null;
  const trimmed = raw!.trim();

  if (isGitRemoteUrl(trimmed)) {
    const scp = SCP_GIT_URL.exec(trimmed);
    const tail = (scp ? scp[1]! : trimmed)
      .replace(/\\/g, '/')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');
    const parts = tail.split('/').filter(Boolean);
    return parts.at(-1) ?? null;
  }

  const { path } = stripWorktreePath(trimmed);
  const cleaned = path.replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/').filter(Boolean);
  const last = parts.at(-1);
  if (!last || last === '~' || last === '.') return null;
  return last;
}

export interface CanonicalRepoInfo {
  /** Case-insensitive grouping key (e.g. `teamagent`, `customer-ticket-i18n`). */
  key: string;
  /** Clean display name (e.g. `teamagent`, `customer-ticket-i18n`). */
  name: string;
  /** Primary raw identifier (`repoUrl` if present, otherwise `cwd`). */
  raw: string;
  /** True when a worktree suffix/layout was stripped from the raw path. */
  stripped: boolean;
}

export function canonicalRepo(
  repoUrl: string | null | undefined,
  cwd: string | null | undefined,
): CanonicalRepoInfo | null {
  const hasUrl = !isUnknownRepo(repoUrl);
  const hasCwd = !isUnknownRepo(cwd);
  if (!hasUrl && !hasCwd) return null;
  if (!hasUrl && isEphemeralProjectPath(cwd)) return null;

  const primary = (hasUrl ? repoUrl! : cwd!).trim();
  const stripped = !isGitRemoteUrl(primary) && stripWorktreePath(primary).stripped;
  const name = extractRepoName(primary);
  if (!name) return null;

  return {
    key: name.toLowerCase(),
    name,
    raw: primary,
    stripped,
  };
}
