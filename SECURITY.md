# Security & Privacy Policy

`idid` is designed as a **100% local-first** tool for personal AI session analytics.

## Core Privacy Guarantees

1. **Local SQLite Storage Only**: All parsed sessions, topics, progress archives, and insights live exclusively in your local SQLite database (`~/.idid/idid.db` by default, created with `0700` directory permissions). `idid` never phones home, sends telemetry, or uploads session transcripts to any external server.
2. **Loopback-Only Web Server**: `idid serve` binds strictly to `127.0.0.1` by default and enforces loopback-only CORS checks. Binding to a non-loopback interface prints an explicit security warning.
3. **Built-in Secret Redaction (`src/redact.ts`)**: Before any conversation text or tool error excerpt is written to SQLite, `idid` automatically strips common credentials and tokens:
   - API keys & bearer tokens (OpenAI, Anthropic, GitHub, Slack, AWS access keys, JWTs, `Authorization` headers)
   - PEM private key blocks
   - Database & service connection strings containing embedded passwords
4. **Per-Project Privacy Rules (`~/.idid/config.json`)**: You can exclude sensitive workspaces or repositories by `cwd` prefix or `repoUrl`:
   - `ignore`: sessions are never stored in SQLite (and existing stored sessions are purged upon enforcement).
   - `stats_only`: only timestamps, turn counts, tokens, and tool categories are stored; conversation text is stripped.
5. **No Embedded Model Keys**: `idid` requires zero API keys for syncing, statistics, calendar views, and browsing. Optional AI classification and reflection run through your own local CLI agent (or MCP client) under your direct control.

## Reporting a Vulnerability

If you discover a security issue — such as a secret-redaction bypass, path traversal in static file serving, SQL injection, or unsafe SSH argument handling — please **do not** open a public issue with exploit details.

Instead:
- Use **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab) so maintainers can investigate and prepare a fix privately.
- Include a minimal reproduction, affected commit/version, and impact summary.

We aim to acknowledge reports within 72 hours and ship a fix promptly.
