# Contributing to idid

Thanks for considering a contribution to `idid`! We value small, focused changes, zero unnecessary dependencies, and thorough automated verification.

## 5-Minute Local Development

### Prerequisites
- **Node.js `>= 22.16`** (uses built-in `node:sqlite`, `node:test`, and native TypeScript stripping — zero native C++ build toolchains required).

### Quick Commands

```bash
# 1. Install root & web dependencies
npm install
npm --prefix web install

# 2. Instant preview with 100% synthetic demo data (never touches ~/.idid/idid.db)
npm run demo

# 3. Start against your own local AI agent sessions (auto-builds web UI & syncs on first run)
npm start

# 4. Frontend hot-reload during UI work (in a second terminal)
npm --prefix web run dev
```

### 6-Layer Quality Pipeline (`npm run check:all`)

Before opening a PR, run the full check pipeline:

```bash
npm run check:all
```

It verifies six gates in order:
1. **`typecheck`**: strict TypeScript checking across backend (`src/`, `test/`) and frontend (`web/`).
2. **`build:web`**: production Vite bundle (`web/dist`).
3. **`check:privacy`**: scans source, docs, and skills for accidental personal home paths, non-placeholder emails, internal domains, or live secret tokens.
4. **`check:ui`**: enforces UI invariants (zero native `<select>`, consistent iconography, clean user-facing copy).
5. **`test`**: runs all unit & integration tests via built-in `node:test`.
6. **`test:e2e`**: launches headless Chromium against a seeded ephemeral server to verify Today, Calendar, Insights, Session Drawer, Topic Detail, and JobDock geometry with zero console/page/HTTP errors.

---

## How to Add a New Agent Parser

Adding support for another coding agent takes 6 small, well-scoped touchpoints:

### 1. Register the Agent Identifier
- Add the new lowercase agent slug to the `Agent` union in [`src/types.ts`](src/types.ts).
- Add the slug to `AGENTS` in [`src/config.ts`](src/config.ts) and add a `--<agent>-root` flag in [`src/cli.ts`](src/cli.ts).

### 2. Implement the Pure Transcript Parser (`src/sources/<agent>.ts`)
Write a pure function (no database or filesystem side effects) that turns raw transcript records into a `ParsedSession` (defined in `src/types.ts`):

```ts
export async function parseMyAgentSession(
  lines: AsyncIterable<string> | Iterable<string>,
  opts: { fallbackId: string },
): Promise<ParsedSession>
```

Key invariants to respect:
- **Human vs. non-human turns**: set `initiator: 'human'` **only** for actual user-authored prompts — never tool results, subagent prompts, or system notifications.
- **Stable native IDs**: populate deterministic `nativeId` on the session, every turn, and every tool call (`ingestSession` automatically prefixes `<agent>:`).
- **Conclusion vs. commentary**: put the final visible assistant response in `conclusionText` and intermediate narration in `commentaryText`.
- **No truncation**: store full visible text — `ingestSession` applies secret redaction (`src/redact.ts`) and `stats_only` privacy automatically.

See [`src/sources/pi.ts`](src/sources/pi.ts) or [`src/sources/dsh.ts`](src/sources/dsh.ts) for clean, self-contained reference implementations.

### 3. Implement the Incremental Collector (`src/sync/<agent>.ts`)
Follow [`src/sync/pi.ts`](src/sync/pi.ts):
- Scan files under `opts.root`, skip unchanged files via `cursorStore(db, opts.host, AGENT, PARSER_VERSION)`.
- Resolve `repoUrlOf(session.cwd)` and check `privacyLevel(opts.privacy, { cwd, repoUrl })` (`ignore` vs. `stats_only`).
- Write inside `transaction(db, () => { ingestSession(...); cursors.save(file); })`.

### 4. Wire into `src/sync/run.ts` (and optional Remote SSH pull)
- Add `{ home, data, collect }` entry to `SOURCES` in [`src/sync/run.ts`](src/sync/run.ts).
- If remote SSH mirroring needs special file patterns, add the agent branch in [`src/sync/remote.ts`](src/sync/remote.ts).

### 5. Add Official Brand SVG Icon in the Web UI
- Add display metadata (`name`, `short`, `tint`) and a clean inline official SVG mark (offline, zero external URLs, crisp at `11px–18px` in both light and dark modes) to [`web/src/components/AgentBadge.tsx`](web/src/components/AgentBadge.tsx) and brand color tokens in [`web/src/styles.css`](web/src/styles.css).

### 6. Add Synthetic Unit Tests
- Add parser & sync tests under `test/` using 100% synthetic fixtures (never real personal transcripts).
- Run `npm run check:all` and confirm every check passes cleanly.
