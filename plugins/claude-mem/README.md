# claude-mem — AIDLC Persistent Memory Plugin

> Persistent cross-session memory for AI-DLC workflows powered by
> [Claude-Mem](https://github.com/thedotmack/claude-mem).

## What it does

- Ships `tools/claude-mem.ts` (registered as the `aidlc claude-mem` plugin command), implementing 3-step progressive disclosure (`search` -> `timeline` -> `get`) and opt-in `save` against the local Claude-Mem worker (`http://127.0.0.1:37777`).
- Enforces strict `--project '<project>'` isolation, defensive project filtering on reads, `countAccess: false` on automated batch reads, `anchor` vs `query` mutual exclusivity on timeline lookups, `len >= 3` semantic fallback, iterative nested `<private>...</private>` stripping, case-insensitive `Bearer` and API-key redaction, and graceful offline degradation.
- Ships `memory/rules.md` (`rulesLevel: team`) guiding agents to recall prior decisions via progressive disclosure without bloating context.
- Ships `tools/claude-mem-doctor.ts` for offline `/aidlc --doctor` verification.

## MCP Server Configuration

For MCP-capable harnesses (Claude Code, Codex CLI, Cursor, OpenCode):

- **Local stdio MCP (zero API key for local SQLite/FTS5 reads):**
  `npx -y claude-mem@17.18.1 mcp`
- **Hosted Streamable-HTTP MCP (OAuth 2.1 PKCE + RFC 7591 DCR):**
  `https://cmem.ai/api/mcp`

## CLI Usage

```bash
bun tools/claude-mem.ts health --json
bun tools/claude-mem.ts search --project '<project>' --query '<query>' --json
bun tools/claude-mem.ts timeline --project '<project>' --anchor 101 --json
bun tools/claude-mem.ts get --project '<project>' --ids 101,102 --json
bun tools/claude-mem.ts save --project '<project>' --title '<title>' --text '<decision>' --json
```

## Validate and Test

```bash
bun dist/claude/.claude/tools/aidlc-plugin-validate.ts plugins/claude-mem
bun test plugins/claude-mem/tests/plugin.test.ts
```
