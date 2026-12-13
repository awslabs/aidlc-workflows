// What safe.json says about the run itself: which tools it used, what the
// hooks dropped inside the window, which signals come from what is missing,
// and how a tool's name is written when it names someone's own server.

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AuditRow, readHooksHealth, timeWindow } from "../../core/skills/aidlc-issue-report/scripts/lib-audit.ts";
import { toolsUsed } from "../../core/skills/aidlc-issue-report/scripts/lib-project.ts";
import { claude } from "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts";

// The AI-DLC install whose own rules the skill borrows (secret rules, file match, copied shards).
const RULES = `${import.meta.dir}/../../core/tools/aidlc-doctor-bundle.ts`; // rules-path
const row = (ts: string, event: string, fields: Record<string, string> = {}): AuditRow => ({ ts, event, fields, intent: "i" });
const at = (min: number) => `2026-10-29T01:${String(min).padStart(2, "0")}:00.000Z`;

test("a tool used only to make this report is not a tool the run used", () => {
  expect(toolsUsed([{ tool: "claude-code", sessions: 1, reportSessions: 1 }])).toEqual([]);
  expect(toolsUsed([{ tool: "claude-code", sessions: 2, reportSessions: 1 }])).toEqual(["claude"]);
});

test("both rows a doctor run writes leave the default window where the run was", () => {
  const rows = [row("2026-10-28T10:00:00Z", "STAGE_STARTED"), row("2026-10-29T11:00:00Z", "GUARDRAIL_LOADED"), row("2026-10-29T11:00:01Z", "HEALTH_CHECKED")];
  expect(timeWindow({ rows, now: Date.parse("2026-10-29T12:00:00Z") }).since).toBe(Date.parse("2026-10-21T08:00:00Z"));
});

test("hook drops after the window's end are left out", () => {
  const dir = mkdtempSync(join(tmpdir(), "hooks-health-"));
  writeFileSync(join(dir, "plan-approval-guard.drops"), [`${at(5)}\tlock busy: x`, `${at(50)}\tlock busy: y`].join("\n"));
  const h = readHooksHealth([dir], Date.parse(at(0)), Date.parse(at(30)));
  expect(h.drops.map((d) => d.ts)).toEqual([at(5)]);
});

test("an MCP tool's name keeps no server name", () => {
  const root = mkdtempSync(join(tmpdir(), "run-facts-"));
  const project = join(root, "proj");
  mkdirSync(project);
  const config = join(root, "cfg");
  const dir = join(config, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const call = (min: number) => ({
    cwd: project,
    sessionId: "s1",
    isSidechain: false,
    type: "assistant",
    timestamp: at(min),
    message: { role: "assistant", content: [{ type: "tool_use", id: `t${min}`, name: "mcp__acme-crm__lookup_customer", input: { id: 7 } }] },
  });
  writeFileSync(join(dir, "s1.jsonl"), [call(1), call(2), call(3)].map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const s = claude(project, Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect(JSON.stringify(s)).not.toContain("acme");
    expect(s?.repeats[0]?.tool).toBe("mcp");
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("a Copilot CLI session that made this report is the report, not the run", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-home-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".copilot", "session-state", "s1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "workspace.yaml"), `cwd: ${project}\n`);
  const events = [
    { type: "user.message", timestamp: at(1), data: { content: "make an issue report" } },
    { type: "tool.execution_start", timestamp: at(2), data: { arguments: { command: "bun .github/skills/aidlc-issue-report/scripts/collect.ts" } } },
    { type: "user.message", timestamp: at(3), data: { content: "also hide the bank" } },
  ];
  writeFileSync(join(sess, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  // Bun reads HOME once at start, so the reader runs in a child with the fixture as its home.
  const code = `const { copilotCli } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
const s = copilotCli(${JSON.stringify(project)}, ${Date.parse(at(0)) - 3_600_000}, ${Date.parse(at(59))}, local);
console.log(JSON.stringify({ reportSessions: s?.reportSessions, reports: local.prompts.map((p) => !!p.report) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ reportSessions: 1, reports: [true, true] });
});

// Each step of the report is AI-DLC's own command, `aidlc engine issue-report <step>`: a session that ran one made this
// report, and that command is not the run's own engine work, so a session that only made the report held no run.
test("a Copilot CLI session that made this report with AI-DLC's own command is the report, and ran no AI-DLC before it", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-engine-report-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".copilot", "session-state", "s1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "workspace.yaml"), `cwd: ${project}\n`);
  const run = (min: number, command: string) => ({ type: "tool.execution_start", timestamp: at(min), data: { arguments: { command } } });
  const events = [
    { type: "user.message", timestamp: at(1), data: { content: "make an issue report" } },
    run(2, `aidlc engine issue-report collect --project "${project}"`),
    { type: "user.message", timestamp: at(3), data: { content: "also hide the bank" } },
    run(4, "& \"C:\\Users\\me\\AppData\\Local\\aidlc\\versions\\2.11.5\\aidlc.exe\" engine issue-report hide --out \"x\""),
  ];
  writeFileSync(join(sess, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  // Bun reads HOME once at start, so the reader runs in a child with the fixture as its home.
  const code = `const { copilotCli } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
const s = copilotCli(${JSON.stringify(project)}, ${Date.parse(at(0)) - 3_600_000}, ${Date.parse(at(59))}, local);
console.log(JSON.stringify({ reportSessions: s?.reportSessions, mixed: s?.mixedSessions, reports: local.prompts.map((p) => !!p.report) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ reportSessions: 1, mixed: 0, reports: [true, true] });
});

test("a Kiro CLI v2 session that made this report with AI-DLC's own command is the report; it held the run only when it drove AI-DLC first", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-engine-report-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const dir = join(home, ".kiro", "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  const tool = (command: string) => ({ kind: "AssistantMessage", data: { content: [{ kind: "toolUse", command }] } });
  const session = (name: string, lines: unknown[]) => {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ cwd: project, updated_at: at(30) }));
    writeFileSync(join(dir, `${name}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n"));
  };
  session("s1", [
    { kind: "Prompt", data: { content: "start the feature" } },
    tool("aidlc engine orchestrate next"),
    { kind: "Prompt", data: { content: "make an issue report" } },
    tool("aidlc engine issue-report collect --project ."),
  ]);
  session("s2", [
    { kind: "Prompt", data: { content: "make an issue report" } },
    tool("aidlc engine issue-report collect --project ."),
    tool("bun --config=.kiro/tools/aidlc-bunfig.toml --no-env-file .kiro/tools/aidlc.ts engine issue-report check --out x"),
  ]);
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ sessions: s?.sessions, reportSessions: s?.reportSessions, mixed: s?.mixedSessions }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ sessions: 2, reportSessions: 2, mixed: 1 });
});

test("an audit record written with Windows line ends is read", async () => {
  const { readAudit } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const project = mkdtempSync(join(tmpdir(), "crlf-"));
  const dir = join(project, "aidlc", "spaces", "default", "intents", "261029-x");
  mkdirSync(join(dir, "audit"), { recursive: true });
  const block = (event: string, ts: string) => `## ${event}\r\n**Event**: ${event}\r\n**Timestamp**: ${ts}\r\n**Stage**: requirements-analysis\r\n`;
  writeFileSync(join(dir, "audit", "a.md"), `${block("STAGE_STARTED", at(1))}\r\n---\r\n\r\n${block("GATE_APPROVED", at(2))}`);
  const rows = readAudit(project, [{ space: "default", dir: "261029-x", path: dir }]);
  expect(rows.map((r) => [r.event, r.fields.Stage])).toEqual([
    ["STAGE_STARTED", "requirements-analysis"],
    ["GATE_APPROVED", "requirements-analysis"],
  ]);
});

test("--until alone reads the days before that end, not a window after it", () => {
  const w = timeWindow({ until: "2026-10-01T00:00:00Z", rows: [row("2026-10-28T10:00:00Z", "STAGE_STARTED")], now: Date.parse("2026-10-29T12:00:00Z") });
  expect(w.until).toBe(Date.parse("2026-10-01T00:00:00Z"));
  expect(w.since).toBe(Date.parse("2026-10-01T00:00:00Z") - 7 * 86_400_000 - 2 * 3_600_000);
  expect(w.notes).toEqual([]);
});

test("a Codex session whose first line is longer than 64 KB is still this project's", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project, instructions: "x".repeat(200_000) } },
    { timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "run the next stage" }] } },
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect(s?.sessions).toBe(1);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Kiro session that switched agent before the run went on is the run up to the report request", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-home-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".kiro", "sessions", "ws", "sess_1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "session.json"), JSON.stringify({ workspacePaths: [project], modelId: "auto", agentMode: "vibe" }));
  const mode = (agentMode: string) => ({ kiro: { agentMode } });
  const lines = [
    { timestamp: at(1), payload: { type: "user", content: "start the feature", _meta: mode("aidlc") } },
    { timestamp: at(2), payload: { type: "user", content: "go on here", _meta: mode("vibe") } },
    { timestamp: at(3), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "bun .kiro/tools/aidlc.ts engine orchestrate next" }, _meta: mode("vibe") } },
    { timestamp: at(10), payload: { type: "user", content: "make an issue report", _meta: mode("vibe") } },
    { timestamp: at(11), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "bun .kiro/skills/aidlc-issue-report/scripts/collect.ts" }, _meta: mode("vibe") } },
  ];
  writeFileSync(join(sess, "messages.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  // Bun reads HOME once at start, so the reader runs in a child with the fixture as its home.
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, local);
console.log(JSON.stringify({ mixed: s?.mixedSessions, reports: local.prompts.map((p) => !!p.report) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ mixed: 1, reports: [false, false, true] });
});

test("a copied audit shard (a sync tool's conflict copy) is read once, by AI-DLC's own rule", async () => {
  const { readAudit } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const { importAidlcTools } = await import("../../core/skills/aidlc-issue-report/scripts/lib-project.ts");
  const project = mkdtempSync(join(tmpdir(), "copied-"));
  const dir = join(project, "aidlc", "spaces", "default", "intents", "261029-x");
  mkdirSync(join(dir, "audit"), { recursive: true });
  const block = (event: string, ts: string) => `## ${event}\n**Event**: ${event}\n**Timestamp**: ${ts}\n`;
  const text = `${block("STAGE_STARTED", at(1))}\n---\n${block("ERROR_LOGGED", at(2))}`;
  writeFileSync(join(dir, "audit", "host-a1b2.md"), text);
  writeFileSync(join(dir, "audit", "host-a1b2 2.md"), text);
  const rows = readAudit(project, [{ space: "default", dir: "261029-x", path: dir }], await importAidlcTools(RULES));
  expect(rows.map((r) => r.event)).toEqual(["STAGE_STARTED", "ERROR_LOGGED"]);
});

test("a guard switch keeps its scope and who switched it; a field written twice keeps its first value", async () => {
  const { readAudit } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const project = mkdtempSync(join(tmpdir(), "guard-"));
  const dir = join(project, "aidlc", "spaces", "default", "intents", "261029-x");
  mkdirSync(join(dir, "audit"), { recursive: true });
  writeFileSync(join(dir, "audit", "a.md"), `## GUARD_DISABLED\n**Event**: GUARD_DISABLED\n**Timestamp**: ${at(1)}\n**Guard**: plan-approval\n**Scope**: feature\n**Source**: you\n**Guard**: review-freeze\n`);
  const rows = readAudit(project, [{ space: "default", dir: "261029-x", path: dir }]);
  expect(rows[0].fields).toMatchObject({ Guard: "plan-approval", Scope: "feature", Source: "you" });
});

test("a Codex call that failed before it ran counts as an error, and an approval review's rejection as a denial", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-fail-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const out = (output: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "function_call_output", call_id: `c${min}`, output } });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project } },
    out('exec_command failed: CreateProcess { message: "Rejected(\\"This action was rejected due to unacceptable risk.\\")" }', 1),
    out("apply_patch verification failed: Failed to find expected lines in a.ts", 2),
    out("failed to parse function arguments: EOF while parsing a string at line 1 column 9", 3),
    out("Chunk ID: 1a\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nok", 4),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect(s?.toolErrors).toBe(3);
    expect(s?.denials).toEqual({ "policy-denied": 1 });
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("Claude Code's folder named twice (CLAUDE_CONFIG_DIR is ~/.claude) is read once", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-twice-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const key = resolve(project).replace(/[^A-Za-z0-9]/g, "-");
  const dir = join(home, ".claude", "projects", key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.jsonl"), JSON.stringify({ type: "user", cwd: project, sessionId: "s1", timestamp: at(1), message: { role: "user", content: "next stage please" } }));
  const code = `const { claude } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
claude(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, local);
console.log(JSON.stringify(local.prompts.length));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, ".claude", "") + "/" } });
  expect(JSON.parse(r.stdout)).toBe(1);
});

test("a Kiro run's engine call in a sub-execution keeps the report part after it; a denied check is a denial", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-sub-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".kiro", "sessions", "ws", "sess_1");
  mkdirSync(join(sess, "sub-executions"), { recursive: true });
  writeFileSync(join(sess, "session.json"), JSON.stringify({ workspacePaths: [project], modelId: "auto", agentMode: "vibe" }));
  const mode = (agentMode: string) => ({ kiro: { agentMode } });
  const main = [
    { timestamp: at(1), payload: { type: "user", content: "start the feature", _meta: mode("aidlc") } },
    { timestamp: at(2), payload: { type: "user", content: "go on here", _meta: mode("vibe") } },
    { timestamp: at(4), payload: { type: "tool_call", toolName: "execute_bash", toolCallId: "k1", args: { command: "bun .kiro/tools/aidlc.ts engine sensor-traceability --stage requirements-analysis" }, _meta: mode("vibe") } },
    { timestamp: at(5), payload: { type: "tool_result", toolCallId: "k1", success: false, content: "Tool use was denied. Rule: deny" } },
    { timestamp: at(10), payload: { type: "user", content: "make an issue report", _meta: mode("vibe") } },
    { timestamp: at(11), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "bun .kiro/skills/aidlc-issue-report/scripts/collect.ts" }, _meta: mode("vibe") } },
  ];
  writeFileSync(join(sess, "messages.jsonl"), main.map((l) => JSON.stringify(l)).join("\n"));
  const sub = [{ timestamp: at(3), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "bun .kiro/tools/aidlc.ts engine orchestrate next" } } }];
  writeFileSync(join(sess, "sub-executions", "x.jsonl"), sub.map((l) => JSON.stringify(l)).join("\n"));
  // Bun reads HOME once at start, so the reader runs in a child with the fixture as its home.
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, local);
console.log(JSON.stringify({ mixed: s?.mixedSessions, denials: s?.denials, reports: local.prompts.map((p) => !!p.report) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ mixed: 1, denials: { "agent-profile-deny": 1 }, reports: [false, false, true] });
});

test("Kiro CLI v3's own wording of a permission-rule refusal is a denial", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-deny-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".kiro", "sessions", "ws", "sess_1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "session.json"), JSON.stringify({ workspacePaths: [project], modelId: "auto", agentMode: "aidlc" }));
  const lines = [
    { timestamp: at(1), payload: { type: "user", content: "next" } },
    { timestamp: at(2), payload: { type: "tool_result", success: false, content: 'Blocked by a permission rule (deny fs_read matching ".kiro/"); the user did not reject it.' } },
  ];
  writeFileSync(join(sess, "messages.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify(s?.denials));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ "agent-profile-deny": 1 });
});

test.skipIf(process.platform === "win32")("Claude Code's folder named through a link is read once", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-link-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const key = resolve(project).replace(/[^A-Za-z0-9]/g, "-");
  const dir = join(home, ".claude", "projects", key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.jsonl"), JSON.stringify({ type: "user", cwd: project, sessionId: "s1", timestamp: at(1), message: { role: "user", content: "next stage please" } }));
  symlinkSync(join(home, ".claude"), join(home, "claude-alias"));
  const code = `const { claude } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
claude(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, local);
console.log(JSON.stringify(local.prompts.length));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, "claude-alias") } });
  expect(JSON.parse(r.stdout)).toBe(1);
});

test("a Codex run on Windows that made this report is found through the JSON-escaped path", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-win-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project } },
    { timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "make an issue report" }] } },
    { timestamp: at(2), type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: "bun C:\\p\\.codex\\skills\\aidlc-issue-report\\scripts\\collect.ts" }) } },
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const local = { prompts: [], refusals: [], errors: [] } as { prompts: { report?: boolean }[]; refusals: never[]; errors: never[] };
    codex(project, 0, Date.parse(at(59)), local as never);
    expect(local.prompts.map((p) => !!p.report)).toEqual([true]);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Claude Code session's first engine call is its earliest, whichever file holds it", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-sub-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const key = resolve(project).replace(/[^A-Za-z0-9]/g, "-");
  const dir = join(home, ".claude", "projects", key);
  mkdirSync(join(dir, "s1", "subagents"), { recursive: true });
  const user = (min: number, content: string) => ({ type: "user", cwd: project, sessionId: "s1", timestamp: at(min), message: { role: "user", content } });
  const call = (min: number, command: string) => ({ type: "assistant", cwd: project, sessionId: "s1", timestamp: at(min), message: { role: "assistant", content: [{ type: "tool_use", id: `u${min}`, name: "Bash", input: { command } }] } });
  writeFileSync(join(dir, "s1.jsonl"), [
    user(1, "go on"),
    call(2, "bun .claude/tools/aidlc.ts engine orchestrate next"),
    user(3, "make an issue report"),
    call(4, "bun .claude/skills/aidlc-issue-report/scripts/collect.ts"),
  ].map((l) => JSON.stringify(l)).join("\n"));
  writeFileSync(join(dir, "s1", "subagents", "a.jsonl"), JSON.stringify(call(5, "bun .claude/tools/aidlc.ts engine orchestrate report")));
  const code = `const { claude } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = claude(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify(s?.mixedSessions));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "" } });
  expect(JSON.parse(r.stdout)).toBe(1);
});

test("an empty state field is empty, not the next line", async () => {
  const { readState } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const dir = mkdtempSync(join(tmpdir(), "state-"));
  writeFileSync(join(dir, "aidlc-state.md"), "- **Guards Off**:\n- **Sensors**: aidlc-linter\n");
  const st = readState({ space: "default", dir: "x", path: dir });
  expect(st?.guardsOff).toBeNull();
  expect(st?.sensors).toBe("aidlc-linter");
});

test("audit rows are put in time order, a Timestamp with an offset included", async () => {
  const { readAudit } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const project = mkdtempSync(join(tmpdir(), "order-"));
  const dir = join(project, "aidlc", "spaces", "default", "intents", "261029-x");
  mkdirSync(join(dir, "audit"), { recursive: true });
  const block = (event: string, ts: string) => `## ${event}\n**Event**: ${event}\n**Timestamp**: ${ts}\n`;
  writeFileSync(join(dir, "audit", "a.md"), `${block("STAGE_STARTED", "2026-10-29T10:00:00+09:00")}\n---\n${block("GATE_APPROVED", "2026-10-29T02:00:00Z")}`);
  const rows = readAudit(project, [{ space: "default", dir: "261029-x", path: dir }]);
  expect(rows.map((r) => r.event)).toEqual(["STAGE_STARTED", "GATE_APPROVED"]);
});

test("a run driven by AI-DLC's tool scripts directly counts as engine calls", () => {
  const home = mkdtempSync(join(tmpdir(), "claude-direct-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const key = resolve(project).replace(/[^A-Za-z0-9]/g, "-");
  const dir = join(home, ".claude", "projects", key);
  mkdirSync(dir, { recursive: true });
  const call = (min: number, command: string) => ({ type: "assistant", cwd: project, sessionId: "s1", timestamp: at(min), message: { role: "assistant", content: [{ type: "tool_use", id: `u${min}`, name: "Bash", input: { command } }] } });
  const lines = [
    { type: "user", cwd: project, sessionId: "s1", timestamp: at(1), message: { role: "user", content: "go on" } },
    call(2, "bun .claude/tools/aidlc-orchestrate.ts next"),
    { type: "user", cwd: project, sessionId: "s1", timestamp: at(3), message: { role: "user", content: "make an issue report" } },
    call(4, "bun .claude/skills/aidlc-issue-report/scripts/collect.ts"),
  ];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { claude } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = claude(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify(s?.mixedSessions));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "" } });
  // The session drove AI-DLC before the report began, so its part before is the run's.
  expect(JSON.parse(r.stdout)).toBe(1);
});

test.skipIf(process.platform === "win32")("a dangling link among the intents or the hook health files stops nothing", async () => {
  const { readHooksHealth } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const { listIntents } = await import("../../core/skills/aidlc-issue-report/scripts/lib-project.ts");
  const project = mkdtempSync(join(tmpdir(), "dangling-"));
  const intents = join(project, "aidlc", "spaces", "default", "intents");
  mkdirSync(join(intents, "261029-x"), { recursive: true });
  symlinkSync(join(project, "gone"), join(intents, "261029-moved"));
  expect(listIntents(project).map((i) => i.dir)).toEqual(["261029-x"]);
  const health = join(project, "health");
  mkdirSync(health);
  symlinkSync(join(project, "gone"), join(health, "x.drops"));
  expect(() => readHooksHealth([health], 0)).not.toThrow();
});

test("a Codex session whose folder name is stored decomposed (macOS) is this project's", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-nfd-"));
  const project = join(home, "프로젝트");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project.normalize("NFD") } },
    { timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] } },
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    expect(codex(project.normalize("NFC"), 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] })?.sessions).toBe(1);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Copilot CLI session that ran AI-DLC and then made this report counts as the run too", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-mixed-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".copilot", "session-state", "s1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "workspace.yaml"), `cwd: ${project}\n`);
  const events = [
    { type: "user.message", timestamp: at(1), data: { content: "start the feature" } },
    { type: "tool.execution_start", timestamp: at(2), data: { arguments: { command: "bun .github/tools/aidlc.ts engine orchestrate next" } } },
    { type: "user.message", timestamp: at(5), data: { content: "make an issue report" } },
    { type: "tool.execution_start", timestamp: at(6), data: { arguments: { command: "bun .github/skills/aidlc-issue-report/scripts/collect.ts" } } },
  ];
  writeFileSync(join(sess, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  const code = `const { copilotCli } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = copilotCli(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ reportSessions: s?.reportSessions, mixedSessions: s?.mixedSessions }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ reportSessions: 1, mixedSessions: 1 });
});

test("collect refuses an --out folder that already holds something, and writes nothing there", () => {
  const project = mkdtempSync(join(tmpdir(), "collect-out-"));
  mkdirSync(join(project, "aidlc", "spaces", "default"), { recursive: true });
  const out = mkdtempSync(join(tmpdir(), "collect-out-taken-"));
  writeFileSync(join(out, "keep.txt"), "the person's own file");
  const r = spawnSync(process.execPath, [resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/collect.ts"), "--project", project, "--out", out, "--no-doctor"], { encoding: "utf8" });
  expect(r.status).toBe(2);
  expect(JSON.parse(r.stdout).reason).toBe("out-not-empty");
  expect(readdirSync(out)).toEqual(["keep.txt"]);
});

// Windows and macOS read a path in any case; Linux does not.
test.skipIf(process.platform === "linux")("a Claude Code log is found when the project path comes in another case", () => {
  const root = mkdtempSync(join(tmpdir(), "run-facts-case-"));
  const project = join(root, "Proj");
  mkdirSync(project);
  const config = join(root, "cfg");
  const dir = join(config, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const line = { cwd: project, sessionId: "s1", isSidechain: false, type: "user", timestamp: at(1), message: { role: "user", content: "start the feature" } };
  writeFileSync(join(dir, "s1.jsonl"), JSON.stringify(line));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const s = claude(join(root, "proj"), Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect(s?.sessions).toBe(1);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("--days out of range is said in the window's notes", () => {
  for (const days of ["400", "two", "0"]) {
    const w = timeWindow({ days, rows: [row("2026-10-28T10:00:00Z", "STAGE_STARTED")], now: Date.parse("2026-10-29T12:00:00Z") });
    expect(w.notes.some((n) => n.startsWith("--days"))).toBe(true);
  }
  expect(timeWindow({ days: "3", rows: [], now: Date.parse("2026-10-29T12:00:00Z") }).notes).toEqual([]);
  // With --since the window does not use --days at all.
  expect(timeWindow({ days: "0", since: "2026-10-01T00:00:00Z", rows: [], now: Date.parse("2026-10-29T12:00:00Z") }).notes).toEqual([]);
});

test("a hook refusal is counted however the install runs its hooks", () => {
  const root = mkdtempSync(join(tmpdir(), "hook-tags-"));
  const project = join(root, "proj");
  mkdirSync(project);
  const config = join(root, "cfg");
  const dir = join(config, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const tags = [
    "[aidlc engine hook plan-approval-guard]",
    '[bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook guard-tool-call]',
    '["C:\\Users\\u\\AppData\\Local\\aidlc\\aidlc.exe" engine hook review-freeze]',
    "[bun .codex/tools/aidlc.ts engine adapter codex guard-tool-call]",
    // a command whose quotes came escaped
    '[\\"C:\\\\u\\\\aidlc.exe\\" engine hook state-transition-guard]',
    // an argument after the route, PowerShell's exit line, Bun's `--`, Cursor's route-less adapter
    "[bun .kiro/tools/aidlc.ts engine adapter kiro reviewer-scope aidlc-architecture-reviewer-agent]",
    "[& aidlc engine hook plan-approval-guard; exit $LASTEXITCODE]",
    '[bun ".cursor/tools/aidlc.ts" -- engine hook guard-tool-call]',
    "[aidlc engine adapter cursor]",
    "[aidlc engine adapter cursor --project-dir /x]",
    "[bun .aidlc/hooks/aidlc-copilot-adapter.ts guard-tool-call]",
    "[bun .cursor/hooks/aidlc-cursor-adapter.ts guards]",
    "[aidlc engine adapter cursor guards]",
    "[bun .kiro/hooks/aidlc-kiro-adapter.ts plan-approval-guard]",
    "[AIDLC-COPILOT-adapter.ts guard-tool-call]",
  ];
  const lines = tags.map((tag, i) => ({
    cwd: project,
    sessionId: "s1",
    type: "user",
    timestamp: at(i + 1),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, is_error: true, content: `PreToolUse:Bash hook error: ${tag}: refused` }] },
  }));
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const s = claude(project, Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect(s?.aidlcHookBlocks).toEqual({
      "plan-approval-guard": 3, "guard-tool-call": 5, "review-freeze": 1, "state-transition-guard": 1, "reviewer-scope": 1, "cursor-adapter": 4,
    });
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

// What a file says is not a refusal: a hook command or a Stop hook line the agent read counts nowhere, on any channel.
const QUOTED = '"command": "[aidlc engine hook plan-approval-guard]" … Stop hook feedback: keep going';

test("Claude Code counts the refusals it recorded itself, named only when the record names the hook", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-blocks-"));
  const project = join(root, "proj");
  mkdirSync(project);
  const config = join(root, "cfg");
  const dir = join(config, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const base = { cwd: project, sessionId: "s1" };
  const result = (min: number, content: string, isError: boolean) => ({
    ...base, type: "user", timestamp: at(min),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${min}`, is_error: isError, content }] },
  });
  const blocking = (min: number, hookEvent: string, command: string) => ({
    ...base, type: "attachment", timestamp: at(min),
    attachment: { type: "hook_blocking_error", hookName: `${hookEvent}:Bash`, hookEvent, blockingError: { blockingError: `[${command}]: no`, command } },
  });
  const lines = [
    result(1, QUOTED, false), // a file the agent read
    result(2, `cat: x: No such file\n${QUOTED}`, true), // a failed command that printed one
    result(3, "PreToolUse:Bash hook error: AI-DLC: the code plan is not approved yet.", true), // a JSON deny: no command
    result(4, "PreToolUse:Bash hook error: [aidlc engine hook review-freeze]: frozen", true),
    blocking(5, "PostToolUse", 'bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook run-sensors'),
    blocking(6, "PostToolUse", "~/bin/lint-on-save"), // the person's own hook
    blocking(7, "Stop", "aidlc engine hook continue-workflow"), // counted from the Stop summary instead
    blocking(9, "UserPromptSubmit", "aidlc engine hook record-human-turn"), // not measured: left out, with a note
    result(10, "PreToolUse:Bash hook error: [~/bin/guard.sh]: no", true), // the person's own PreToolUse hook
    result(11, "PreToolUse:Task hook error: [aidlc] The subagent was not started. Next step [Plan Approval]: approve it", true), // AI-DLC's tag
    // a Stop hook that kept the turn going: the line handed to the model, and AI-DLC's carry-on context
    { ...base, type: "user", isMeta: true, timestamp: at(12), message: { role: "user", content: "Stop hook feedback:\n[aidlc engine hook continue-workflow]: keep going" } },
    { ...base, type: "attachment", timestamp: at(13), attachment: { type: "hook_additional_context", hookEvent: "Stop", content: ["AI-DLC is carrying on."] } },
    { ...base, type: "system", subtype: "stop_hook_summary", timestamp: at(14), preventedContinuation: false, hookErrors: ["keep going"] },
    { ...base, type: "user", isMeta: true, timestamp: at(17), message: { role: "user", content: "Stop hook error:\n[~/bin/stop-guard.sh]: not yet" } }, // before 2.1.163
    { ...base, type: "system", subtype: "stop_hook_summary", timestamp: at(18), preventedContinuation: true, hookErrors: [] }, // a hook stopped Claude
    { ...base, type: "system", subtype: "stop_hook_summary", isSidechain: true, timestamp: at(19), preventedContinuation: true, hookErrors: [] }, // a subagent's
    { ...base, type: "user", isMeta: true, isSidechain: true, timestamp: at(19), message: { role: "user", content: "Stop hook feedback:\nsubagent" } },
    { ...base, type: "user", timestamp: at(15), message: { role: "user", content: "Stop hook feedback: what does this mean?" } }, // typed by the person
    blocking(16, "SubagentStop", "aidlc engine hook continue-workflow"),
    result(8, "PreToolUse:Bash hook error: [[ -x .claude/tools/aidlc.ts ] && bun .claude/tools/aidlc.ts engine hook plan-approval-guard]: no", true),
    // the report made in the same session: its own block records are not the run's
    { ...base, type: "user", timestamp: at(20), message: { role: "user", content: "make an issue report" } },
    {
      ...base, type: "assistant", timestamp: at(21),
      message: { role: "assistant", content: [{ type: "tool_use", id: "r1", name: "Bash", input: { command: "bun .claude/skills/aidlc-issue-report/scripts/collect.ts" } }] },
    },
    blocking(22, "UserPromptSubmit", "aidlc engine hook record-human-turn"),
    blocking(23, "PostToolUse", "aidlc engine hook run-sensors"),
  ];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const local = { prompts: [], refusals: [] as { owner: string }[], errors: [] as object[] };
    const s = claude(project, Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), local as never);
    expect({ named: s?.aidlcHookBlocks, other: s?.otherHookBlocks, unattributed: s?.unattributedHookBlocks, stop: s?.stopFeedback, errors: s?.toolErrors }).toEqual({
      named: { "review-freeze": 1, "run-sensors": 1, "plan-approval-guard": 1 }, other: 2, unattributed: 2, stop: 3, errors: 6,
    });
    expect(local.refusals.map((r) => r.owner)).toEqual(["unknown", "aidlc", "aidlc", "other", "aidlc", "other", "unknown", "aidlc", "unknown", "other"]);
    expect(s?.notes.some((n) => n.startsWith("1 time(s) a Stop hook stopped Claude from going on"))).toBe(true);
    expect(s?.notes.some((n) => n.startsWith("Claude Code names the hook only"))).toBe(true);
    expect(s?.notes.some((n) => n.startsWith("2 hook block record(s) for hook events other than"))).toBe(true);
    // with only the report's own block record left, no note
    writeFileSync(join(dir, "s1.jsonl"), lines.filter((l) => l.timestamp !== at(9) && l.timestamp !== at(16)).map((l) => JSON.stringify(l)).join("\n"));
    const again = claude(project, Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect(again?.notes.some((n) => n.includes("hook block record(s) for hook events other than"))).toBe(false);
    expect(local.errors.length).toBe(1);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("Codex counts the refusal it hands back for a call, and no hook command or Stop hook line its output quotes", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-quoted-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const out = (output: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "function_call_output", call_id: `c${min}`, output } });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project } },
    out(`Process exited with code 0\nOutput:\n${QUOTED}`, 1),
    out(`Process exited with code 2\nOutput:\n${QUOTED}`, 2),
    out("Command blocked by PreToolUse hook: AI-DLC: the code plan is not approved yet.. Command: echo hi", 3), // as Codex 0.166 writes it
    out("Process exited with code 0\nOutput:\nCommand blocked by PreToolUse hook: quoted from a file", 4),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect({ named: s?.aidlcHookBlocks, unattributed: s?.unattributedHookBlocks, stop: s?.stopFeedback, errors: s?.toolErrors }).toEqual({
      named: {}, unattributed: 1, stop: 0, errors: 2,
    });
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Codex Stop hook's block counts once, and its words are not taken as a named hook's", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-stop-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project } },
    { timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: '<hook_prompt hook_run_id="stop:1">Keep going: the stage is not done.</hook_prompt>' }] } },
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const local = { prompts: [], refusals: [] as { hook?: string | null }[], errors: [] };
    const s = codex(project, 0, Date.parse(at(59)), local as never);
    expect({ stop: s?.stopFeedback, hooks: local.refusals.map((r) => r.hook) }).toEqual({ stop: 1, hooks: [null] });
    // The block's text goes with its event, for safe.json to keep by AI-DLC's words (lib-shape.ts).
    expect(s?.events.filter((e) => e.kind === "stop-hook-feedback").map((e) => e.reason)).toEqual(["Keep going: the stage is not done."]);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Kiro call it denied counts by what the log says: the person, a rule, or no reason after AI-DLC hooks or not", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-denied-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".kiro", "sessions", "ws", "sess_1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "session.json"), JSON.stringify({ workspacePaths: [project] }));
  const hook = (min: number, name: string) => ({ timestamp: at(min), payload: { type: "ContextualHookInvoked", name, hookActionType: "runCommand", status: "completed" } });
  const call = (min: number, status: string) => ({ timestamp: at(min), payload: { type: "tool_call", toolCallId: `c${min}`, toolName: "execute_bash", args: { command: "ls" }, status } });
  const result = (min: number, content: string) => ({ timestamp: at(min), payload: { type: "tool_result", toolCallId: `c${min - 1}`, content, success: false } });
  const lines = [
    hook(1, "aidlc-enforce-approval-gate"), hook(2, "aidlc-plan-approval-guard"), call(3, "denied"), result(4, "{}"),
    hook(5, "probe-pre"), call(6, "denied"), result(7, "{}"),
    call(8, "denied"), result(9, "The user rejected this tool call."),
    hook(10, "aidlc-guard-tool-call"), call(11, "denied"), result(12, "Tool call denied by user's permissions. Rule: deny fs_write"),
    hook(13, "aidlc-guard-tool-call"), call(14, "completed"), result(15, "{}"), // failed for another reason
    call(16, "denied"), result(17, QUOTED), // a reason Kiro does not write: not taken for any kind
  ];
  writeFileSync(join(sess, "messages.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ denials: s?.denials, named: s?.aidlcHookBlocks, unattributed: s?.unattributedHookBlocks, errors: s?.toolErrors }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({
    denials: { "denied-after-aidlc-hooks": 1, "denied-no-reason": 1, "user-rejected": 1, "agent-profile-deny": 1 },
    named: {}, unattributed: 0, errors: 6,
  });
});

test("Kiro CLI v2 counts the hook refusal it wrote itself, and no hook command a result quotes", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-blocks-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const dir = join(home, ".kiro", "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.json"), JSON.stringify({ cwd: project, updated_at: at(30) }));
  const results = (result: unknown) => ({ kind: "ToolResults", data: { results: { r: { result } } } });
  const lines = [
    results({ Error: { Custom: "PreToolHook blocked the tool execution: Code generation cannot run until the plan is approved." } }),
    results({ Success: { items: [{ Text: QUOTED }] } }),
    results({ Error: { Custom: `failed: ${QUOTED}` } }),
  ];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ named: s?.aidlcHookBlocks, unattributed: s?.unattributedHookBlocks, stop: s?.stopFeedback, errors: s?.toolErrors }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ named: {}, unattributed: 1, stop: 0, errors: 2 });
});

test("a failed Copilot CLI call that quotes a hook command is a failed call, not a refusal", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-quoted-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".copilot", "session-state", "s1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "workspace.yaml"), `cwd: ${project}\n`);
  const events = [{ type: "tool.execution_complete", timestamp: at(1), data: { success: false, result: QUOTED } }];
  writeFileSync(join(sess, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  const code = `const { copilotCli } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = copilotCli(${JSON.stringify(project)}, ${Date.parse(at(0)) - 3_600_000}, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ named: s?.aidlcHookBlocks, stop: s?.stopFeedback, errors: s?.toolErrors }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ named: {}, stop: 0, errors: 1 });
});

test("a Codex subagent's session is not a session or a reply of the person's, and a call it copied counts once", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-sub-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const user = (text: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const call = (id: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: id, arguments: `{"cmd":"ls ${id}"}` } });
  const parent = [{ timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project } }, user("run the next stage", 1), call("c1", 2)];
  const child = [
    { timestamp: at(3), type: "session_meta", payload: { id: "t2", cwd: project, thread_source: "subagent", parent_thread_id: "t1" } },
    user("run the next stage", 1),
    call("c1", 2),
    user("review the plan for the parent agent", 4),
    call("c2", 5),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a51.jsonl"), parent.map((l) => JSON.stringify(l)).join("\n"));
  writeFileSync(join(day, "rollout-2026-10-29T01-03-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a52.jsonl"), child.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect([s?.sessions, s?.prompts, s?.toolCalls]).toEqual([1, 1, 2]);
    expect(s?.notes.some((n) => n.startsWith("1 Codex subagent"))).toBe(true);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("Kiro sessions of a folder under the project are read beside the project's own", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-ws-"));
  const project = join(home, "proj");
  mkdirSync(join(project, "app"), { recursive: true });
  const ws16 = (p: string) => createHash("sha256").update(resolve(p)).digest("hex").slice(0, 16);
  for (const [ws, path, id] of [[ws16(project), project, "sess_a"], [ws16(join(project, "app")), join(project, "app"), "sess_b"]] as const) {
    const sess = join(home, ".kiro", "sessions", ws, id);
    mkdirSync(sess, { recursive: true });
    writeFileSync(join(sess, "session.json"), JSON.stringify({ workspacePaths: [path] }));
    writeFileSync(join(sess, "messages.jsonl"), JSON.stringify({ timestamp: at(1), payload: { type: "user", content: `hello from ${id}` } }));
  }
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ sessions: s?.sessions }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ sessions: 2 });
});

test("Kiro CLI v2 replies with no time of their own are marked, and the notes say why they are not matched", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const dir = join(home, ".kiro", "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.json"), JSON.stringify({ cwd: project, updated_at: at(30) }));
  const lines = [
    { kind: "Prompt", data: { content: "start the feature" } },
    { kind: "AssistantMessage", data: { content: "running aidlc engine orchestrate next" } },
  ];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const local = { prompts: [], refusals: [], errors: [] };
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, local);
console.log(JSON.stringify({ noTime: local.prompts.map((p) => !!p.noTime), note: s?.notes.some((n) => n.startsWith("Kiro CLI v2 lines carry no time")) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ noTime: [true], note: true });
});

test("what the report session did itself is not counted with the run", () => {
  const root = mkdtempSync(join(tmpdir(), "report-counts-"));
  const project = join(root, "proj");
  mkdirSync(project);
  const config = join(root, "cfg");
  const dir = join(config, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const base = { cwd: project, sessionId: "s1", isSidechain: false };
  const said = (min: number, text: string) => ({ ...base, type: "user", timestamp: at(min), message: { role: "user", content: text } });
  const ran = (min: number, command: string) => ({
    ...base,
    type: "assistant",
    timestamp: at(min),
    message: { role: "assistant", content: [{ type: "tool_use", id: `t${min}`, name: "Bash", input: { command } }] },
  });
  const check = "bun .claude/skills/aidlc-issue-report/scripts/check.ts --out x";
  const failed = (min: number, id: string, text: string) => ({
    ...base,
    type: "user",
    timestamp: at(min),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: text }] },
  });
  const lines = [
    said(1, "start the feature"),
    ran(2, "aidlc engine orchestrate next"),
    said(10, "make an issue report"),
    ran(11, "bun .claude/skills/aidlc-issue-report/scripts/collect.ts --project ."),
    ran(12, check),
    ran(13, check),
    ran(14, check),
    ran(15, "aidlc engine sensor-traceability --stage build-and-test"),
    failed(16, "t15", '{"pass": false}'),
  ];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    const local = { prompts: [], refusals: [], errors: [] };
    const s = claude(project, Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), local);
    expect([s?.prompts, s?.toolCalls, s?.repeats.length, s?.aidlcCommands]).toEqual([1, 1, 0, { "aidlc orchestrate next": 1 }]);
    expect([s?.handRunChecks, s?.toolErrors, local.errors]).toEqual([[], 0, []]);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("a Kiro CLI v2 session's report part is cut by place, its lines having no time", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-report-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const dir = join(home, ".kiro", "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.json"), JSON.stringify({ cwd: project, updated_at: at(30) }));
  const tool = (command: string) => ({ kind: "AssistantMessage", data: { content: [{ kind: "toolUse", command }] } });
  const lines = [
    { kind: "Prompt", data: { content: "start the feature" } },
    tool("aidlc engine orchestrate next"),
    { kind: "Prompt", data: { content: "make an issue report" } },
    tool("bun .kiro/skills/aidlc-issue-report/scripts/collect.ts"),
    tool("bun .kiro/skills/aidlc-issue-report/scripts/check.ts"),
  ];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ prompts: s?.prompts, toolCalls: s?.toolCalls }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ prompts: 1, toolCalls: 1 });
});

test("a project opened through a link is found under the path the tool logged", () => {
  const root = mkdtempSync(join(tmpdir(), "linked-"));
  const real = join(root, "real-proj");
  mkdirSync(real);
  const link = join(root, "link-proj");
  symlinkSync(real, link);
  const config = join(root, "cfg");
  const dir = join(config, "projects", realpathSync(real).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const line = { cwd: realpathSync(real), sessionId: "s1", type: "user", timestamp: at(1), message: { role: "user", content: "start the feature" } };
  writeFileSync(join(dir, "s1.jsonl"), JSON.stringify(line));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    expect(claude(link, Date.parse(at(0)) - 3_600_000, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] })?.prompts).toBe(1);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test("a Codex approval review started while the report ran is not counted with the run", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-review-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const user = (text: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const call = (id: string, cmd: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: id, arguments: JSON.stringify({ cmd }) } });
  const parent = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t1", cwd: project } },
    user("run the next stage", 1),
    call("c1", "aidlc engine orchestrate next", 2),
    user("make an issue report", 10),
    call("c2", "bun .codex/skills/aidlc-issue-report/scripts/collect.ts", 11),
  ];
  const review = [
    { timestamp: at(11), type: "session_meta", payload: { id: "t2", cwd: project, thread_source: "guardian_review", parent_thread_id: "t1" } },
    call("r1", "cat collect.ts", 12),
    call("r2", "cat lib-gate.ts", 13),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61.jsonl"), parent.map((l) => JSON.stringify(l)).join("\n"));
  writeFileSync(join(day, "rollout-2026-10-29T01-11-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a62.jsonl"), review.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    expect(codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] })?.toolCalls).toBe(1);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a report turn with no time of its own does not take away a run reply's HUMAN_TURN", async () => {
  const { withoutReportTurns } = await import("../../core/skills/aidlc-issue-report/scripts/lib-audit.ts");
  const rows = [row(at(30), "HUMAN_TURN")];
  expect(withoutReportTurns(rows, [{ tool: "kiro-cli (v2)", ts: at(30), text: "x", report: true, noTime: true }])).toEqual(rows);
});

test("a Kiro CLI v2 report that starts before any reply in the session counts none of its own calls", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-first-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const dir = join(home, ".kiro", "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.json"), JSON.stringify({ cwd: project, updated_at: at(30) }));
  const lines = [{ kind: "AssistantMessage", data: { content: [{ kind: "toolUse", command: "bun .kiro/skills/aidlc-issue-report/scripts/collect.ts" }] } }];
  writeFileSync(join(dir, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ toolCalls: s?.toolCalls }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ toolCalls: 0 });
});

test("a Codex subagent's copied history from before its start is not counted, and subagents alone are no run", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-orphan-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const call = (id: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: id, arguments: `{"cmd":"ls ${id}"}` } });
  const child = [
    { timestamp: at(20), type: "session_meta", payload: { id: "t2", cwd: project, thread_source: "subagent", parent_thread_id: "t-old" } },
    call("old1", 5),
    call("new1", 21),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-20-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a71.jsonl"), child.map((l) => JSON.stringify(l)).join("\n"));
  const parent = [{ timestamp: at(30), type: "session_meta", payload: { id: "t3", cwd: project } }, call("p1", 31)];
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    expect(codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] })).toBeNull();
    writeFileSync(join(day, "rollout-2026-10-29T01-30-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a72.jsonl"), parent.map((l) => JSON.stringify(l)).join("\n"));
    expect(codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] })?.toolCalls).toBe(2);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Codex session the person forked is their run; the history it copied is not counted again", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-fork-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const user = (text: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const fork = [
    // the start written without milliseconds, the first reply with them in the same second
    { timestamp: "2026-10-29T01:20:00Z", type: "session_meta", payload: { id: "t2", cwd: project, thread_source: "user", forked_from_id: "t-old" } },
    user("what we said before the fork", 5),
    { ...user("go on", 20), timestamp: "2026-10-29T01:20:00.412Z" },
    user("run the next stage", 21),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-20-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a81.jsonl"), fork.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    expect([s?.sessions, s?.prompts]).toEqual([1, 2]);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Kiro workspace folder is told by a session.json that names its workspace", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-ws-empty-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const ws = join(home, ".kiro", "sessions", "0123456789abcdef");
  // A broken session.json in another folder must not stop the reader.
  mkdirSync(join(home, ".kiro", "sessions", "fedcba9876543210", "sess_x"), { recursive: true });
  writeFileSync(join(home, ".kiro", "sessions", "fedcba9876543210", "sess_x", "session.json"), "null");
  for (const [id, meta] of [["sess_a", {}], ["sess_b", { workspacePaths: [project] }]] as const) {
    mkdirSync(join(ws, id), { recursive: true });
    writeFileSync(join(ws, id, "session.json"), JSON.stringify(meta));
    writeFileSync(join(ws, id, "messages.jsonl"), JSON.stringify({ timestamp: at(1), payload: { type: "user", content: `hello from ${id}` } }));
  }
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ found: !!s }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect([r.status, r.stderr]).toEqual([0, ""]);
  expect(JSON.parse(r.stdout)).toEqual({ found: true });
});

test("a Kiro IDE chat's approval mode tells Approve for me apart, and a Kiro CLI session's mode is not taken from today's permission files", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-modes-"));
  const kiro = join(home, ".kiro");
  const project = join(home, "proj");
  mkdirSync(project);
  const ws = join(kiro, "sessions", "0123456789abcdef");
  mkdirSync(join(kiro, "sessions", "cli"), { recursive: true });
  const sessions: [string, Record<string, unknown>][] = [
    ["sess_afm", { autopilot: true, approveForMe: true }],
    ["sess_acc", { autopilot: true, approveForMe: false }],
    ["sess_sup", { autopilot: false }],
    // Kiro CLI 3.2.0 writes `autopilot: true` in ask for approval too.
    ["sess_cli", { autopilot: true }],
  ];
  for (const [id, meta] of sessions) {
    mkdirSync(join(ws, id), { recursive: true });
    writeFileSync(join(ws, id, "session.json"), JSON.stringify({ workspacePaths: [project], ...meta }));
    writeFileSync(join(ws, id, "messages.jsonl"), JSON.stringify({ timestamp: at(1), payload: { type: "user", content: `hello from ${id}` } }));
  }
  writeFileSync(join(kiro, "sessions", "cli", "sess_cli.history"), "");
  // The report reads the policy with AI-DLC's own reader, as collect.ts takes it from the install.
  const code = (withReader: boolean) => `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const { kiroPoliciesApproveForMe } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/tools/aidlc-kiro-chat-record.ts"))});
const s = kiroV3(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] }, ${withReader ? "kiroPoliciesApproveForMe" : "undefined"});
console.log(JSON.stringify({ modes: s?.approvalModes, notes: s?.notes.filter((n) => n.includes("approv")) }));`;
  const read = (withReader = true) => {
    const r = spawnSync(process.execPath, ["-e", code(withReader)], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, KIRO_HOME: kiro } });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    return JSON.parse(r.stdout) as { modes: Record<string, number>; notes: string[] };
  };
  const modes = { "approve for me": 1, "autopilot on": 1, "autopilot off": 1 };
  const unknown = expect.stringContaining("the run's approval mode on Kiro CLI is not known");
  expect(read()).toEqual({ modes, notes: [unknown, expect.stringContaining("no Kiro CLI permission file for this project listed")] });
  mkdirSync(join(kiro, "workspace-roots", "0123456789abcdef"), { recursive: true });
  writeFileSync(join(kiro, "workspace-roots", "0123456789abcdef", "permissions.yaml"), "rules: []\npolicies:\n  - approve-for-me\n");
  const listed = expect.stringContaining("permission files for this project listed the approve-for-me policy");
  expect(read()).toEqual({ modes, notes: [unknown, listed] });
  // The person's own file (all workspaces) counts too.
  rmSync(join(kiro, "workspace-roots"), { recursive: true });
  mkdirSync(join(kiro, "settings"), { recursive: true });
  writeFileSync(join(kiro, "settings", "permissions.yaml"), "policies:\n  - approve-for-me\n");
  expect(read()).toEqual({ modes, notes: [unknown, listed] });
  // A file that cannot be parsed says so, unless another file lists the policy.
  rmSync(join(kiro, "settings"), { recursive: true });
  mkdirSync(join(kiro, "workspace-roots", "0123456789abcdef"), { recursive: true });
  writeFileSync(join(kiro, "workspace-roots", "0123456789abcdef", "permissions.json"), "{");
  expect(read()).toEqual({ modes, notes: [unknown, expect.stringContaining("permission files for this project could not be read")] });
  mkdirSync(join(kiro, "settings"), { recursive: true });
  writeFileSync(join(kiro, "settings", "permissions.yaml"), "policies:\n  - approve-for-me\n");
  expect(read()).toEqual({ modes, notes: [unknown, listed] });
  // Without AI-DLC's reader from the install, the policy now is not known, and no file is said to be unreadable.
  expect(read(false)).toEqual({ modes, notes: [unknown, expect.stringContaining("the AI-DLC installed here gave no answer on whether Kiro CLI's permission files")] });
});

test("the event stream holds the run's calls, AI-DLC commands and replies in order, and stops where this report began", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-stream-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const user = (text: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  const call = (id: string, cmd: string, min: number) => ({ timestamp: at(min), type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: id, arguments: JSON.stringify({ cmd }) } });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t-stream", cwd: project } },
    user("approve the plan for ContosoPay", 1),
    call("c1", "aidlc engine orchestrate next", 2),
    call("c2", "aidlc engine orchestrate next", 3),
    user("make an issue report", 10),
    call("c3", "bun .codex/skills/aidlc-issue-report/scripts/collect.ts --project .", 11),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    const events = s?.events ?? [];
    expect(events.map((e) => [e.ts, e.kind])).toEqual([
      [at(1), "person-turn"],
      [at(2), "call"],
      [at(2), "aidlc-command"],
      [at(3), "call"],
      [at(3), "aidlc-command"],
    ]);
    expect(new Set(events.map((e) => e.session))).toEqual(new Set(["t-stream"]));
    // The same call twice is the same input; safe.json shows it as one label.
    expect(events[1].input).toBe(events[3].input);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("a Codex reply taken into a turn still running says so on its person-turn event, and a repeat of the one before it too", async () => {
  const { codex } = await import("../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts");
  const home = mkdtempSync(join(tmpdir(), "codex-in-turn-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const user = (text: string, min: number, turn: string) => ({
    timestamp: at(min), type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }], internal_chat_message_metadata_passthrough: { turn_id: turn } },
  });
  const lines = [
    { timestamp: at(0), type: "session_meta", payload: { id: "t-turn", cwd: project } },
    user("go on", 1, "turn-1"),
    user("also add tests", 2, "turn-1"),
    user("also add tests", 3, "turn-1"),
    user("next", 4, "turn-2"),
  ];
  writeFileSync(join(day, "rollout-2026-10-29T01-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5f.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const s = codex(project, 0, Date.parse(at(59)), { prompts: [], refusals: [], errors: [] });
    const turns = (s?.events ?? []).filter((e) => e.kind === "person-turn");
    expect(turns.map((e) => [e.inRunningTurn ?? null, e.sameAsBeforeInTurn ?? null])).toEqual([
      [null, null],
      [true, null],
      [true, true],
      [null, null],
    ]);
  } finally {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
  }
});

test("Copilot CLI is read from COPILOT_HOME, and its calls reach the event stream and the repeats", () => {
  const home = mkdtempSync(join(tmpdir(), "copilot-home-moved-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const moved = join(home, "elsewhere");
  const sess = join(moved, "session-state", "s1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "workspace.yaml"), `cwd: ${project}\n`);
  const call = (min: number) => ({ type: "tool.execution_start", timestamp: at(min), data: { toolName: "bash", arguments: { command: "ls" } } });
  writeFileSync(join(sess, "events.jsonl"), [call(1), call(2), call(3)].map((e) => JSON.stringify(e)).join("\n"));
  const code = `const { copilotCli } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = copilotCli(${JSON.stringify(project)}, ${Date.parse(at(0)) - 3_600_000}, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ calls: s?.events.filter((e) => e.kind === "call").map((e) => e.tool), repeats: s?.repeats.map((r) => r.count) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, COPILOT_HOME: moved } });
  expect(JSON.parse(r.stdout)).toEqual({ calls: ["bash", "bash", "bash"], repeats: [3] });
});

test("Kiro CLI v2 is read from KIRO_HOME, and its calls reach the event stream with no time of their own", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-moved-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const moved = join(home, "elsewhere");
  const dir = join(moved, "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.json"), JSON.stringify({ cwd: project, updated_at: at(30) }));
  // The shape kiro-cli 2.34.0 writes (captured live; the repository's kiroCliToolUse fixture).
  const use = (command: string) => ({ version: "v1", kind: "AssistantMessage", data: { message_id: "m", content: [{ kind: "toolUse", data: { toolUseId: "t", name: "shell", input: { command } } }] } });
  writeFileSync(join(dir, "s1.jsonl"), [use("ls"), use("ls"), use("ls"), use("aidlc engine orchestrate next")].map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ events: s?.events.map((e) => [e.kind, e.tool ?? e.verb, e.noTime ?? false]), repeats: s?.repeats.map((r) => r.count) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, KIRO_HOME: moved } });
  const out = JSON.parse(r.stdout);
  expect(out.repeats).toEqual([3]);
  expect(out.events).toEqual([
    ["call", "shell", true], ["call", "shell", true], ["call", "shell", true], ["call", "shell", true], ["aidlc-command", "aidlc orchestrate next", true],
  ]);
});

test("Kiro CLI v2 calls in the earlier toolUse shape are read too", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-v2-old-shape-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const dir = join(home, ".kiro", "sessions", "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "s1.json"), JSON.stringify({ cwd: project, updated_at: at(30) }));
  const use = (command: string) => ({ kind: "AssistantMessage", data: { content: [{ kind: "toolUse", toolUse: { name: "execute_bash", args: { command } } }] } });
  writeFileSync(join(dir, "s1.jsonl"), [use("ls"), use("pwd")].map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV2 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV2(${JSON.stringify(project)}, 0, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
const calls = s?.events.filter((e) => e.kind === "call") ?? [];
console.log(JSON.stringify({ tools: calls.map((e) => e.tool), distinct: new Set(calls.map((e) => e.input)).size }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  expect(JSON.parse(r.stdout)).toEqual({ tools: ["execute_bash", "execute_bash"], distinct: 2 });
});

test("a Kiro dispatch's model counts only inside the window and before the report's part of its session", () => {
  const home = mkdtempSync(join(tmpdir(), "kiro-log-time-"));
  const project = join(home, "proj");
  mkdirSync(project);
  const sess = join(home, ".kiro", "sessions", "ws", "sess_1");
  mkdirSync(sess, { recursive: true });
  writeFileSync(join(sess, "session.json"), JSON.stringify({ workspacePaths: [project], modelId: "auto", agentMode: "aidlc" }));
  const lines = [
    { timestamp: at(1), payload: { type: "user", content: "start the feature" } },
    { timestamp: at(3), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "bun .kiro/tools/aidlc.ts engine orchestrate next" } } },
    { timestamp: at(10), payload: { type: "user", content: "make an issue report" } },
    { timestamp: at(11), payload: { type: "tool_call", toolName: "execute_bash", args: { command: "bun .kiro/skills/aidlc-issue-report/scripts/collect.ts" } } },
  ];
  writeFileSync(join(sess, "messages.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
  const logs = join(home, ".kiro", "logs", "run1");
  mkdirSync(logs, { recursive: true });
  // The dispatch line Kiro writes (field names as measured 2026-10-31).
  const dispatch = (ts: string, modelId: string) => ({
    timestamp: ts, level: "info", conversationId: "sess_1", requestId: "r", rootConversationId: "sess_1", turnId: "t", rootTurnId: "t",
    message: `invoke_subagent.starting ${JSON.stringify({ subagentId: "aidlc-developer-agent", modelId })}`,
  });
  const untimed = { ...dispatch(at(5), "no-time"), timestamp: undefined };
  const otherUntimed = { level: "info", conversationId: "sess_1", message: "some other line" };
  writeFileSync(join(logs, "kiro.log"), [dispatch("2026-10-20T00:00:00.000Z", "before-window"), dispatch(at(4), "in-run"), dispatch("2026-10-29T01:12:00.5Z", "in-report"), dispatch("2026-10-29 01:05:00", "zone-less"), untimed, otherUntimed, otherUntimed].map((l) => JSON.stringify(l)).join("\n"));
  const code = `const { kiroV3 } = await import(${JSON.stringify(resolve(import.meta.dir, "../../core/skills/aidlc-issue-report/scripts/lib-transcripts.ts"))});
const s = kiroV3(${JSON.stringify(project)}, ${Date.parse(at(0))}, ${Date.parse(at(59))}, { prompts: [], refusals: [], errors: [] });
console.log(JSON.stringify({ models: s?.subagents["aidlc-developer-agent"]?.models ?? null, noted: s?.notes.some((n) => n.startsWith("1 dispatch line(s)")) }));`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  // A zone-less time is UTC (01:05Z, inside the run), never this machine's local time.
  expect(JSON.parse(r.stdout)).toEqual({ models: { "in-run": 1, "zone-less": 1, "no-time": 1 }, noted: true });
});
