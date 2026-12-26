// t331-devin-packaging: dist/devin parity + drift guard + shell shape.
//
// covers: file:tools/aidlc-lib.ts
//
// WHAT. Ten contracts land here:
//   (1) The committed dist/devin tree is byte-identical to what
//       `bun scripts/package.ts devin --check` regenerates (drift guard,
//       same UX as codex's t150 / copilot's t248 / cursor's t275 test 1).
//   (2) Core parity: every .ts under dist/devin/.devin/{tools,hooks}/
//       except the authored adapter is BYTE-IDENTICAL to its dist/claude
//       source (the architecture-B invariant: the packager may transform
//       prose/data paths, never code).
//   (3) hooks.v1.json is the WHOLE hooks object (no "hooks" wrapper key),
//       carries the 7 Devin event keys, every command references the adapter
//       and $DEVIN_PROJECT_DIR, and the PreToolUse/PostToolUse blocks wire
//       the expected targets with the expected matchers.
//   (4) config.json shape: permissions allow/deny, read_config_from states an
//       explicit boolean for every documented import source (only
//       agents_standard true), no model/env/effort/agent/statusLine/theme_mode
//       top-level keys.
//   (5) mcp_config.json shape: 5 servers, context7 is HTTP (url+headers, no
//       command), the 4 AWS servers use uvx.
//   (6) rules/aidlc.md: no @-import, mentions the memory dir.
//   (7) AGENTS.md: no @-import directives, mentions /aidlc --status, no
//       companyAnnouncements/CLAUDE.md references.
//   (8) harness.json identity: name === "devin", harnessDir === ".devin".
//   (9) Doctor recognizes a pristine dist/devin install (devin-specific rows
//       present, Claude fallback absent); the standalone CLI version row is
//       driven by a PATH shim so the result does not depend on the
//       contributor's Devin install, and the separate Devin host
//       availability / Devin Desktop installation rows are pinned by label
//       only because found/missing is machine-dependent (tests 9 and 9d;
//       missing/Desktop branches stay in t334), plus the side-effect-free
//       Devin hook dispatch probe (9e) and the session-linked SessionStart
//       staleness warning (9f).
//   (10) SKILL.md freshness: no leftover tokens, triggers in frontmatter,
//        "Harness notes (Devin CLI)" section present.
//
// WHY SUBPROCESS for (1). Same idiom as t141/t150/t240/t248/t275: the
// packager is a CLI; we pin its observable behavior, not its internals.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, sep } from "node:path";
import {
  DEFAULT_RECORD_DIR,
  DEFAULT_SPACE,
  REPO_ROOT,
  intentsDirOf,
  seededAuditDir,
  seededRecordDir,
} from "../harness/fixtures.ts";
import { trustedCommand } from "../../core/tools/aidlc-command.ts";
import { hooksHealthDir } from "../../core/tools/aidlc-lib.ts";
import {
  copyChannelDispatcherCommands,
  copyChannelToolScripts,
  machineReachingTools,
} from "../../core/tools/aidlc.ts";
import { HARNESS_HONESTY } from "../../core/tools/aidlc-model-policy.ts";
import { BUN_LAUNCH_CONFIG, copyLaunchPrefix } from "../../core/tools/aidlc-runtime-paths.ts";
import { devinSubagentModelChecks } from "../../core/tools/aidlc-utility.ts";
import {
  DEVIN_IMPORT_EXPECTED,
  DEVIN_IMPORT_SOURCES,
} from "../../core/tools/aidlc-devin-config.ts";
import {
  DEVIN_MIN_VERSION,
  DEVIN_MIN_VERSION_STRING,
} from "../../core/tools/aidlc-devin-version.ts";
import manifest from "../../harness/devin/manifest.ts";

// Devin's documented env-reference form for MCP config values; the grammar
// matches the host importer's own `${env:<name>}` rule. A bare `${VAR}`, a
// `${file:…}`, or a literal token all fail this pin.
const DEVIN_ENV_PLACEHOLDER_RE = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

// High-entropy / literal-key credential shape, copied from t110 (which is
// Claude-scoped); applied to the WHOLE mcp_config.json source text.
const SECRET_SHAPE_RE =
  /"[^"]*((sk|pk|rk|ghp|gho|ghs|xox[bap])[_-][A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{12,}|[A-Za-z0-9+/]{40,}={0,2}|[A-Za-z0-9]{32,})[^"]*"/;

const PACKAGE_SCRIPT = join(REPO_ROOT, "scripts", "package.ts");
const CLAUDE_SRC = join(REPO_ROOT, "dist", "claude", ".claude");
const DEVIN_ROOT = join(REPO_ROOT, "dist", "devin");
const ENGINE = join(DEVIN_ROOT, ".devin");
// Split onboarding (#1268 architecture): the project-root AGENTS.md is the
// byte-identical neutral file; Devin-specific onboarding renders into the
// always-on rule at .devin/rules/aidlc-onboarding.md.
const ONBOARDING_REL = join(".devin", "rules", "aidlc-onboarding.md");
const devinOnboarding = (root: string): string =>
  readFileSync(join(root, ONBOARDING_REL), "utf-8");

const temp9gDirs: string[] = [];
function temp9g(): string {
  const dir = mkdtempSync(join(tmpdir(), "t331-devin-models-"));
  temp9gDirs.push(dir);
  return dir;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else yield full;
  }
}

describe("t331 dist/devin packaging parity + shell shape", () => {
  test("1: committed dist/devin matches the packaging script (drift guard)", () => {
    const r = spawnSync("bun", [PACKAGE_SCRIPT, "devin", "--check"], {
      encoding: "utf-8",
      cwd: REPO_ROOT,
      timeout: 180_000,
    });
    expect(r.stdout + r.stderr).toContain(
      "deterministic across two independent build(s) for devin",
    );
    expect(r.status).toBe(0);
  });

  test("2: engine .ts files are byte-identical to the dist/claude sources", () => {
    expect(existsSync(ENGINE)).toBe(true);
    let compared = 0;
    for (const sub of ["tools", "hooks"]) {
      for (const file of walk(join(ENGINE, sub))) {
        if (!file.endsWith(".ts")) continue;
        const rel = relative(ENGINE, file);
        // The authored shim is devin-only; everything else is shared core.
        if (rel === join("hooks", "aidlc-devin-adapter.ts")) continue;
        // Compiled data (tools/data/) is per-tree by design; only code is pinned.
        if (rel.split(sep).includes("data")) continue;
        const claudeTwin = join(CLAUDE_SRC, rel);
        expect(existsSync(claudeTwin)).toBe(true);
        // Normalize the harness-specific launch and tool paths.
        let devin = readFileSync(file, "utf-8");
        devin = devin.replaceAll(copyLaunchPrefix(".devin"), copyLaunchPrefix(".claude"))
          .replaceAll(`${copyLaunchPrefix(".claude")} .devin/tools/`, `${copyLaunchPrefix(".claude")} .claude/tools/`);
        devin = devin.replaceAll("bun .devin/tools/", "bun .claude/tools/");
        devin = devin.replaceAll('.replaceAll(".devin", harnessDir)', '.replaceAll(".claude", harnessDir)');
        expect(devin).toBe(readFileSync(claudeTwin, "utf-8"));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(20);
  });

  test("3: hooks.v1.json is the whole hooks object with the 7 Devin events and expected targets", () => {
    const raw = readFileSync(join(ENGINE, "hooks.v1.json"), "utf-8");
    const wiring = JSON.parse(raw) as Record<
      string,
      Array<{ matcher?: string; hooks: Array<{ type?: string; command: string }> }>
    >;
    // The whole file IS the hooks object — top-level keys are event names,
    // NOT a "hooks" wrapper key.
    expect("hooks" in wiring).toBe(false);
    const events = Object.keys(wiring).sort();
    expect(events).toEqual(
      [
        "PostCompaction",
        "PostToolUse",
        "PreToolUse",
        "SessionEnd",
        "SessionStart",
        "Stop",
        "UserPromptSubmit",
      ].sort(),
    );
    // Every command references the adapter and $DEVIN_PROJECT_DIR.
    for (const event of events) {
      for (const group of wiring[event]) {
        for (const h of group.hooks) {
          expect(h.command).toContain("aidlc-devin-adapter.ts");
          expect(h.command).toContain("$DEVIN_PROJECT_DIR");
          expect(h.command).toStartWith(
            `bun "--config=$DEVIN_PROJECT_DIR/.devin/tools/${BUN_LAUNCH_CONFIG}" --no-env-file `,
          );
        }
      }
    }
    // aidlc-statusline is NOT referenced (Devin has no statusline config).
    expect(raw).not.toContain("aidlc-statusline");

    // fold-usage is NOT registered on any event (S05: removed inert registrations).
    expect(raw).not.toContain("fold-usage");

    // PreToolUse has a reviewer-scope target.
    const pre = wiring.PreToolUse ?? [];
    expect(
      pre.some((g) =>
        g.hooks.some((h) => h.command.endsWith("reviewer-scope")),
      ),
    ).toBe(true);

    // PostToolUse has the expected targets. Matchers are regexes on tool_name;
    // assert behavior (compile + match/nonmatch) rather than one historical spelling.
    const post = wiring.PostToolUse ?? [];
    const findTarget = (target: string) =>
      post.find((g) => g.hooks.some((h) => h.command.endsWith(target)));
    const audit = findTarget("audit-and-sensors");
    expect(audit).toBeDefined();
    const sync = findTarget("sync-workflow-state");
    expect(sync).toBeDefined();
    const log = findTarget("log-subagent");
    expect(log).toBeDefined();
    const rebuild = findTarget("rebuild-stage-graph");
    expect(rebuild).toBeDefined();
    const humanTurn = findTarget("record-human-turn");
    expect(humanTurn).toBeDefined();

    // Compile each named matcher and verify intended matches and nonmatches.
    const re = (m?: string) => new RegExp(m ?? "");
    const bindUsage = pre.find((g) => g.hooks.some((h) => h.command.endsWith("bind-usage-session")));
    expect(bindUsage).toBeDefined();
    expect(re(bindUsage?.matcher).test("exec")).toBe(true);
    expect(re(bindUsage?.matcher).test("run_subagent")).toBe(false);
    expect(re(audit?.matcher).test("edit")).toBe(true);
    expect(re(audit?.matcher).test("write")).toBe(true);
    expect(re(audit?.matcher).test("apply_patch")).toBe(true);
    expect(re(audit?.matcher).test("read")).toBe(false);
    expect(re(sync?.matcher).test("todo_write")).toBe(true);
    expect(re(sync?.matcher).test("exec")).toBe(false);
    expect(re(log?.matcher).test("run_subagent")).toBe(true);
    // Item 3: read_subagent IS routed to log-subagent — a background
    // agent's terminal state is only observable through a read (the
    // adapter gates terminal-vs-no-op inside the arm).
    expect(re(log?.matcher).test("read_subagent")).toBe(true);
    expect(re(humanTurn?.matcher).test("ask_user_question")).toBe(true);
    expect(re(humanTurn?.matcher).test("exec")).toBe(false);
    expect(re(rebuild?.matcher).test("exec")).toBe(true);
    expect(re(rebuild?.matcher).test("get_output")).toBe(false);

    // PreToolUse deliver-stage-rules matcher is anchored to run_subagent only.
    const deliver = pre.find((g) =>
      g.hooks.some((h) => h.command.endsWith("deliver-stage-rules")),
    );
    expect(deliver).toBeDefined();
    expect(re(deliver?.matcher).test("run_subagent")).toBe(true);
    expect(re(deliver?.matcher).test("read_subagent")).toBe(false);
  });

  test("4: config.json has allow-only framework permissions in copy and native projections", () => {
    const allow = [
      "Read(**)", "edit", "write", "apply_patch", "grep", "glob",
      "Exec(bun .devin/tools/*)", "Exec(bun run .devin/tools/*)",
      "run_subagent", "ask_user_question", "web_search", "webfetch",
    ];
    // The copy projection expands each authored glob into the engine prefix,
    // the dispatcher's listed read-only commands, and every non-machine-
    // reaching tool script — in both bun spellings.
    const expandedGrants = (spelling: string) => [
      `Exec(${spelling}.devin/tools/aidlc.ts engine)`,
      ...copyChannelDispatcherCommands().map(
        (command) => `Exec(${spelling}.devin/tools/aidlc.ts ${command})`,
      ),
      // Devin-only: the top-level help prints are granted past the shared
      // dispatcher list (which does not carry them).
      ...["--help", "help"].map(
        (command) => `Exec(${spelling}.devin/tools/aidlc.ts ${command})`,
      ),
      ...copyChannelToolScripts().map(
        (script) => `Exec(${spelling}.devin/tools/${script})`,
      ),
    ];
    const copyAllow = [
      "Read(**)", "edit", "write", "apply_patch", "grep", "glob",
      ...expandedGrants(`${copyLaunchPrefix(".devin")} `),
      ...expandedGrants(`${copyLaunchPrefix(".devin")} run `),
      "run_subagent", "ask_user_question", "web_search", "webfetch",
    ];
    // The native projection drops every Exec(bun …) entry and runs the same
    // commands through the installed aidlc command.
    const nativeAllow = [
      ...allow.filter((entry) => !entry.startsWith("Exec(bun ")),
      `Exec(${trustedCommand()})`,
      ...copyChannelDispatcherCommands().map((command) => `Exec(aidlc ${command})`),
      ...["--help", "help"].map((command) => `Exec(aidlc ${command})`),
    ];
    for (const [path, expectedAllow] of [
      [join(REPO_ROOT, "harness", "devin", "config.json"), allow],
      [join(ENGINE, "config.json"), copyAllow],
      [join(REPO_ROOT, "dist-release", "devin", ".devin", "config.json"), nativeAllow],
    ] as const) {
      const config = JSON.parse(readFileSync(path, "utf-8")) as {
        permissions: unknown;
        read_config_from: Record<string, unknown>;
      } & Record<string, unknown>;
      expect(config.permissions, path).toEqual({ allow: expectedAllow });
      // Every documented import source gets an explicit boolean decision —
      // the shipped file is the complete contract, not a partial opt-out.
      // agents_standard stays true: it is the only channel by which Devin
      // reads the rendered AGENTS.md onboarding file.
      expect(config.read_config_from, path).toEqual(DEVIN_IMPORT_EXPECTED);
      expect(
        Object.values(config.read_config_from).every((v) => typeof v === "boolean"),
        `${path}: read_config_from must be all booleans (null reads as true)`,
      ).toBe(true);
      expect(config.read_config_from.agents_standard, path).toBe(true);
      // windsurf stays true too: on 3000.10.21–3000.11.3 that switch also
      // gates .devin/rules delivery, so a false drops every always-on rule.
      expect(config.read_config_from.windsurf, path).toBe(true);
      expect(Object.keys(config.read_config_from).sort(), path).toEqual(
        [...DEVIN_IMPORT_SOURCES].sort(),
      );
      // No inference/config keys at the top level.
      for (const key of ["model", "env", "effort", "agent", "statusLine", "theme_mode"]) {
        expect(key in config, `${path}: config.json must not carry top-level "${key}"`).toBe(false);
      }
    }
  });

  test("4b: the copy tree grants no tools glob and no machine-reaching tool; the native tree grants only the aidlc command", () => {
    const copy = JSON.parse(readFileSync(join(ENGINE, "config.json"), "utf-8")) as {
      permissions: { allow: string[] };
    };
    const copyAllow = copy.permissions.allow;
    // No wildcard over the tools directory survives the expansion.
    expect(copyAllow.some((entry) => entry.includes("/tools/*")), "copy /tools/* glob").toBe(false);
    // A machine-reaching tool is never pre-approved: running one shows the
    // host's own prompt.
    for (const tool of machineReachingTools()) {
      for (const spelling of [`${copyLaunchPrefix(".devin")} `, `${copyLaunchPrefix(".devin")} run `]) {
        expect(
          copyAllow.includes(`Exec(${spelling}.devin/tools/${tool})`),
          `copy grants machine-reaching ${tool}`,
        ).toBe(false);
      }
    }
    const native = JSON.parse(
      readFileSync(join(REPO_ROOT, "dist-release", "devin", ".devin", "config.json"), "utf-8"),
    ) as { permissions: { allow: string[] } };
    const nativeAllow = native.permissions.allow;
    expect(
      nativeAllow.filter((entry) => entry.startsWith("Exec(bun")),
      "native Exec(bun …) entries",
    ).toEqual([]);
    expect(nativeAllow).toContain(`Exec(${trustedCommand()})`);
    expect(nativeAllow).toContain("Exec(aidlc doctor)");
  });

  test("5: mcp_config.json shape — 5 servers, context7 HTTP, 4 AWS via uvx", () => {
    const mcp = JSON.parse(readFileSync(join(ENGINE, "mcp_config.json"), "utf-8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    const servers = Object.keys(mcp.mcpServers).sort();
    expect(servers).toEqual(
      ["aws-iac", "aws-mcp", "aws-pricing", "aws-serverless", "context7"].sort(),
    );
    // context7 is an HTTP server: url + headers, no type/command.
    const ctx = mcp.mcpServers.context7!;
    expect("url" in ctx).toBe(true);
    expect("headers" in ctx).toBe(true);
    expect("type" in ctx).toBe(false);
    expect("command" in ctx).toBe(false);
    // The 4 AWS servers use uvx (command + args).
    for (const name of ["aws-mcp", "aws-pricing", "aws-iac", "aws-serverless"]) {
      const srv = mcp.mcpServers[name]!;
      expect(srv.command).toBe("uvx");
      expect(Array.isArray(srv.args)).toBe(true);
    }
    for (const [name, server] of Object.entries(mcp.mcpServers)) {
      expect(server.disabled, `${name} disabled`).toBe(true);
      expect(Object.keys(server).at(-1), `${name} key order`).toBe("disabled");
    }
  });

  test("5b: MCP defaults survive copy and release packaging and match Kiro", () => {
    type McpConfig = { mcpServers: Record<string, Record<string, unknown>> };
    const paths = [
      join(REPO_ROOT, "harness", "devin", "mcp_config.json"),
      join(ENGINE, "mcp_config.json"),
      join(REPO_ROOT, "dist-release", "devin", ".devin", "mcp_config.json"),
    ];
    const configs = paths.map((path) => {
      expect(existsSync(path), path).toBe(true);
      const raw = readFileSync(path, "utf-8");
      const config = JSON.parse(raw) as McpConfig;
      expect(Object.keys(config.mcpServers).sort(), path).toEqual(
        ["aws-iac", "aws-mcp", "aws-pricing", "aws-serverless", "context7"],
      );
      for (const [name, server] of Object.entries(config.mcpServers)) {
        expect(server.disabled, `${path}: ${name} disabled`).toBe(true);
        expect(Object.keys(server).at(-1), `${path}: ${name} key order`).toBe("disabled");
        // Every header value is a ${env:VAR} placeholder in Devin's documented
        // form — never a literal credential or another interpolation syntax.
        const headers = (server.headers ?? {}) as Record<string, unknown>;
        for (const [header, value] of Object.entries(headers)) {
          expect(
            typeof value === "string" && DEVIN_ENV_PLACEHOLDER_RE.test(value),
            `${path}: ${name} header ${header}`,
          ).toBe(true);
        }
      }
      // The raw source carries no literal/high-entropy credential shape, no
      // bare `${VAR}` (undocumented on Devin), and no `${file:…}` reference.
      expect(SECRET_SHAPE_RE.test(raw), path).toBe(false);
      for (const m of raw.matchAll(/\$\{/g)) {
        expect(raw.startsWith("${env:", m.index), `${path} @${m.index}`).toBe(true);
      }
      expect(raw, path).not.toContain("${file:");
      return config;
    });
    const [authored, copy, release] = configs;
    expect(copy).toEqual(authored);
    expect(release).toEqual(authored);
    const kiro = JSON.parse(readFileSync(
      join(REPO_ROOT, "harness", "kiro", "settings", "mcp.json"), "utf-8",
    )) as McpConfig;
    for (const name of ["aws-mcp", "aws-pricing", "aws-iac", "aws-serverless"]) {
      const server = authored.mcpServers[name];
      expect(server, name).toEqual(kiro.mcpServers[name]);
      expect((server.args as string[])[0], `${name} launcher`).toEndWith("@latest");
    }
    const context7 = authored.mcpServers.context7;
    expect(context7.url).toBe(kiro.mcpServers.context7.url);
    expect(context7.disabled).toBe(kiro.mcpServers.context7.disabled);
    // Devin's file deliberately differs from Claude's `${CONTEXT7_API_KEY}`:
    // each harness's registry uses the env-reference form its own host
    // documents — `${env:VAR}` is the only one Devin's MCP docs describe.
    expect(context7.headers).toEqual({ CONTEXT7_API_KEY: `\${env:CONTEXT7_API_KEY}` });
    expect("type" in context7).toBe(false);
    expect("command" in context7).toBe(false);
    // The documented place for a personal key stays gitignored.
    const gitignore = readFileSync(
      join(REPO_ROOT, "harness", "devin", "dot-gitignore"), "utf-8",
    );
    expect(gitignore.split(/\r?\n/)).toContain(".devin/mcp_config.local.json");
  });

  test("6: rules/aidlc.md — no @-import, mentions the memory dir, has always_on trigger", () => {
    const stub = readFileSync(join(ENGINE, "rules", "aidlc.md"), "utf-8");
    expect(stub).not.toMatch(/^@/m);
    // S03: the pointer names the active-space memory dir AND the default seed.
    expect(stub).toContain("aidlc/spaces/<active-space>/memory/");
    expect(stub).toContain("aidlc/spaces/default/memory/");
    expect(stub).toContain("aidlc/.aidlc-engine/active-memory/");
    // S03: explicit always_on trigger frontmatter (Devin loads rules with this).
    expect(stub).toMatch(/^trigger:\s*always_on/m);
    // S03: the pointer is NOT an import — it names the dir but does not claim
    // to pull memory contents into ambient context.
    expect(stub).toContain("pointer");
    // S03: mentions the active-space cursor and default seed.
    expect(stub).toContain("aidlc/active-space");
    expect(stub).toContain("default");
    // S11: no overstated guarantees.
    expect(stub).not.toMatch(/identical on every harness/i);
  });

  test("7: onboarding — neutral AGENTS.md plus the Devin always-on rule", () => {
    const agents = readFileSync(join(DEVIN_ROOT, "AGENTS.md"), "utf-8");
    // The root file is the shared neutral onboarding (byte-identical across
    // harnesses): no @-imports, and it points Devin readers at the native file.
    expect(agents).not.toMatch(/^@/m);
    expect(agents).toContain(".devin/rules/aidlc-onboarding.md");
    const rule = devinOnboarding(DEVIN_ROOT);
    // The native rule carries the always-on trigger frontmatter Devin needs
    // to load it every session, plus the Devin-specific setup prose.
    expect(rule.startsWith("---\n")).toBe(true);
    const frontmatter = rule.slice(0, rule.indexOf("\n---", 4));
    expect(frontmatter).toContain("trigger: always_on");
    expect(rule).toContain("/aidlc --status");
    expect(rule).not.toContain("companyAnnouncements");
    expect(rule).not.toContain("CLAUDE.md");
  });

  test("7b: both Devin onboarding projections fit the 13 KiB UTF-8 host budget", () => {
    for (const root of [DEVIN_ROOT, join(REPO_ROOT, "dist-release", "devin")]) {
      const rule = readFileSync(join(root, ONBOARDING_REL));
      expect(rule.length).toBeLessThan(13 * 1024);
      expect(rule.toString("utf-8")).toContain("read `.devin/skills/aidlc/SKILL.md` and enter its workflow");
    }
  });

  test("7c: onboarding has no duplicate DocumentKB section", () => {
    const agents = readFileSync(join(DEVIN_ROOT, "AGENTS.md"), "utf-8");
    // The DocumentKB bullet should appear exactly once (was duplicated before S11).
    const count = (agents.match(/Document knowledge \(DocumentKB\)/g) ?? []).length;
    expect(count).toBe(1);
  });

  test("7d: onboarding does not overstate guarantees (no 'identical on every harness')", () => {
    // The runbook flagged overstatement. Neither onboarding file should
    // claim the method is "identical on every harness" (it is layered and
    // space-specific). This phrase was removed in S11.
    const agents = readFileSync(join(DEVIN_ROOT, "AGENTS.md"), "utf-8");
    expect(agents).not.toMatch(/identical on every harness/i);
    expect(devinOnboarding(DEVIN_ROOT)).not.toMatch(/identical on every harness/i);
  });

  test("7e: MCP onboarding explains default-off and per-server activation", () => {
    for (const root of [DEVIN_ROOT, join(REPO_ROOT, "dist-release", "devin")]) {
      const rule = devinOnboarding(root);
      expect(rule).toContain("All five MCP servers are disabled by default.");
      expect(rule).toContain("enable selected entries with `disabled: false`");
      expect(rule).toContain(`\${env:CONTEXT7_API_KEY}`);
      expect(rule).toContain("mcp_config.local.json");
    }
  });

  test("7f: Devin onboarding describes scoped permissions without blanket MCP approval", () => {
    for (const root of [DEVIN_ROOT, join(REPO_ROOT, "dist-release", "devin")]) {
      const agents = devinOnboarding(root);
      expect(agents).toContain("MCP tool calls are not blanket-pre-approved");
      expect(agents).toContain("compatibility imports from other tools are off except standard `AGENTS.md`");
      expect(agents).toContain("not a general destructive-command security boundary");
      expect(agents).not.toContain("all MCP tools");
      expect(agents).not.toContain("Review the broad `mcp__*` permission grant");
      expect(agents).toContain(root === DEVIN_ROOT
        ? "`aidlc.ts engine`"
        : `\`${trustedCommand()}\``);
      // The tools-dir glob is retired in both channels: the copy channel
      // expands it into per-script and per-command entries.
      expect(agents).not.toContain("bun .devin/tools/*");
    }
  });

  test("8: harness.json identity — name === devin, harnessDir === .devin", () => {
    const harness = JSON.parse(
      readFileSync(join(ENGINE, "tools", "data", "harness.json"), "utf-8"),
    ) as { name: string; harnessDir: string; directiveMaxBytes: number };
    expect(harness.directiveMaxBytes).toBe(19000);
    const protocol = readFileSync(join(ENGINE, "aidlc-common", "protocols", "stage-protocol.md"), "utf-8");
    expect(protocol).toContain("Include options A-D as appropriate");
    expect(harness.name).toBe("devin");
    expect(harness.harnessDir).toBe(".devin");
  });

  // A fake devin CLI keeps the spawned doctor hermetic: checkDevinVersion()
  // resolves `devin` through the child's PATH (Bun.which) and runs
  // `<bin> --version`, so a shim first on PATH decides the version row
  // deterministically on every machine — installed, missing, or below floor.
  // Same mechanism as t150's codex shim (tests/unit/t150-codex-packaging.test.ts).
  const devinShim = (dir: string, version: string): string => {
    mkdirSync(dir, { recursive: true });
    if (process.platform === "win32") {
      writeFileSync(
        join(dir, "devin.cmd"),
        `@echo off\r\necho devin ${version} (t331-shim)\r\n`,
      );
    } else {
      writeFileSync(
        join(dir, "devin"),
        `#!/bin/sh\necho "devin ${version} (t331-shim)"\n`,
        { mode: 0o755 },
      );
    }
    return `${dir}${delimiter}${process.env.PATH ?? ""}`;
  };
  const shimName = process.platform === "win32" ? "devin.cmd" : "devin";

  test("9: doctor warns before the first Devin hook run, fails on missing evidence after a heartbeat or an invalid marker, and passes after SessionStart", () => {
    const root = mkdtempSync(join(tmpdir(), "t331-devin-doctor-"));
    try {
      const project = join(root, "project");
      cpSync(DEVIN_ROOT, project, { recursive: true });
      const markerPath = join(project, ".devin", ".aidlc-session-start.local.json");
      const shimDir = join(root, "bin");
      const shimPath = devinShim(shimDir, DEVIN_MIN_VERSION_STRING);
      // The shim must be what the child resolves before any doctor spawn.
      expect(Bun.which("devin", { PATH: shimPath })).toBe(join(shimDir, shimName));
      const env = { ...process.env, AIDLC_HARNESS_DIR: ".devin", PATH: shimPath };
      const runDoctor = () => {
        const r = spawnSync(
          "bun",
          [join(project, ".devin", "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", project],
          {
            cwd: project,
            encoding: "utf-8",
            env,
          },
        );
        return { status: r.status, output: `${r.stdout}${r.stderr}` };
      };
      let { status, output } = runDoctor();
      expect(status, output).toBe(0);
      expect(output).toContain("warn  Devin hook execution evidence: no Devin session has run AI-DLC's hooks in this project yet");
      expect(output).toContain(`AI-DLC supports Devin CLI ${DEVIN_MIN_VERSION_STRING} or newer`);
      expect(output).toContain("Open customizations in Devin Desktop");
      expect(output).toContain("/hooks in Devin CLI");
      expect(existsSync(markerPath)).toBe(false);
      // Devin-specific rows.
      expect(output).toContain("aidlc-devin-adapter.ts present");
      expect(output).toContain("hooks.v1.json present");
      expect(output).toContain("config.json present");
      expect(output).toContain("mcp_config.json present");
      expect(output).toContain("rules/aidlc.md present");
      // The version row passes at the shimmed floor — exact label, so the row
      // is asserted as PASS, not merely present, on every machine. The
      // availability and Desktop installation rows are separate doctor rows;
      // whether Desktop is found depends on the machine, so only the label
      // prefixes are pinned (absence is advisory either way).
      expect(output).toContain(
        `devin CLI version ${DEVIN_MIN_VERSION_STRING} >= ${DEVIN_MIN_VERSION_STRING}`,
      );
      expect(output).toContain("Devin host availability:");
      expect(output).toContain("Devin Desktop installation:");
      expect(output).toContain(
        `Harness CLI: devin ${DEVIN_MIN_VERSION_STRING} at `,
      );
      // The Claude settings.json fallback must NOT appear.
      expect(output).not.toContain("settings.json present");

      mkdirSync(markerPath);
      ({ status, output } = runDoctor());
      expect(status, output).toBe(1);
      expect(output).toContain("fail  Devin hook execution evidence: no valid SessionStart marker");
      rmSync(markerPath, { recursive: true });

      const healthDir = hooksHealthDir(project);
      mkdirSync(healthDir, { recursive: true });
      writeFileSync(join(healthDir, "validate-state.last"), "2026-09-24T00:00:00.000Z\n");
      ({ status, output } = runDoctor());
      expect(status, output).toBe(1);
      expect(output).toContain("Hooks last fired: validate-state");
      expect(output).toContain("fail  Devin hook execution evidence: no valid SessionStart marker");
      rmSync(healthDir, { recursive: true });

      const a = spawnSync(
        "bun",
        [join(project, ".devin", "hooks", "aidlc-devin-adapter.ts"), "session-start"],
        {
          cwd: project,
          input: JSON.stringify({ hook_event_name: "SessionStart", cwd: project }),
          encoding: "utf-8",
          env: { ...process.env, DEVIN_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: undefined },
        },
      );
      expect(a.status, `${a.stdout}${a.stderr}`).toBe(0);
      expect(existsSync(markerPath)).toBe(true);
      const marker = JSON.parse(readFileSync(markerPath, "utf-8")) as { lastRun?: unknown };
      expect(typeof marker.lastRun).toBe("string");
      expect(new Date(marker.lastRun as string).toISOString()).toBe(marker.lastRun as string);

      ({ status, output } = runDoctor());
      expect(status, output).toBe(0);
      expect(output).toContain("Devin hook execution evidence: SessionStart last ran");
      expect(output).toContain("current hook approval is not verified");
      // Every shipped profile carries model: inherit, so the row passes as a
      // fact read of the installed files.
      expect(output).toContain(
        "Devin subagent model: AI-DLC agents use your Devin session's model and effort",
      );

      const jsonRun = spawnSync(
        "bun",
        [join(project, ".devin", "tools", "aidlc-doctor.ts"), "--json", "--offline", "--project-dir", project],
        {
          cwd: project,
          encoding: "utf-8",
          env,
        },
      );
      expect(jsonRun.status, `${jsonRun.stdout}${jsonRun.stderr}`).toBe(0);
      const envelope = JSON.parse(jsonRun.stdout) as {
        data: {
          checks: Array<{ pass: boolean; severity?: string; label: string }>;
          warnings: number;
          failed: number;
        };
      };
      const advisory = envelope.data.checks.filter((check) =>
        check.label.startsWith("Devin subagent model:"),
      );
      expect(advisory.length).toBe(1);
      expect(advisory[0]!.pass).toBe(true);
      expect(envelope.data.failed).toBe(0);

      for (const bad of ["", "not-json", "null", "{}", '{"lastRun":123}', '{"lastRun":"not-a-date"}']) {
        writeFileSync(markerPath, bad, "utf-8");
        ({ status, output } = runDoctor());
        expect(status, `marker=${JSON.stringify(bad)}\n${output}`).toBe(1);
        expect(output).toContain("fail  Devin hook execution evidence: no valid SessionStart marker");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Devin hook recovery points to the hook list on Desktop and CLI", () => {
    expect(manifest.hookActivation?.recovery).toContain("Open customizations in Devin Desktop");
    expect(manifest.hookActivation?.recovery).toContain("/hooks in Devin CLI");
  });

  test("9b: shipped devin trees carry no marker and ignore it via the shipped .gitignore", () => {
    for (const root of [DEVIN_ROOT, join(REPO_ROOT, "dist-release", "devin")]) {
      expect(existsSync(join(root, ".devin", ".aidlc-session-start.local.json")), root).toBe(false);
      const gitignore = readFileSync(join(root, ".gitignore"), "utf-8");
      const lines = gitignore.split(/\r?\n/);
      expect(lines, root).toContain(".devin/.aidlc-session-start.local.json");
      expect(lines, root).toContain(".devin/hooks-health/");
      expect(lines, root).toContain(".aidlc/worktree-meta.json");
      expect(lines, root).toContain(".aidlc/base-source-listing.tsv");
    }
    const proj = mkdtempSync(join(tmpdir(), "t331-devin-gitignore-"));
    try {
      const init = spawnSync("git", ["init"], { cwd: proj, encoding: "utf-8" });
      expect(init.status, `${init.stdout}${init.stderr}`).toBe(0);
      cpSync(join(DEVIN_ROOT, ".gitignore"), join(proj, ".gitignore"));
      const r = spawnSync(
        "git",
        ["check-ignore", "--no-index", ".devin/.aidlc-session-start.local.json"],
        { cwd: proj, encoding: "utf-8" },
      );
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  test("9e: doctor's Devin hook dispatch probe resolves the shipped adapter's 16 core-hook commands and fails on the old argv", () => {
    const root = mkdtempSync(join(tmpdir(), "t331-devin-dispatch-"));
    try {
      const project = join(root, "project");
      cpSync(DEVIN_ROOT, project, { recursive: true });
      const shimPath = devinShim(join(root, "bin"), DEVIN_MIN_VERSION_STRING);
      const env = { ...process.env, AIDLC_HARNESS_DIR: ".devin", PATH: shimPath };
      // A valid marker keeps the execution-evidence row green so the dispatch
      // row is the deciding signal in each run below.
      writeFileSync(
        join(project, ".devin", ".aidlc-session-start.local.json"),
        JSON.stringify({ lastRun: "2026-09-22T00:00:00.000Z" }),
      );
      const runDoctor = () => {
        const r = spawnSync(
          "bun",
          [join(project, ".devin", "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", project],
          { cwd: project, encoding: "utf-8", env },
        );
        return { status: r.status, output: `${r.stdout}${r.stderr}` };
      };
      let { status, output } = runDoctor();
      expect(status, output).toBe(0);
      expect(output).toContain(
        "Devin hook dispatch: all 16 core-hook commands the adapter emits resolve to installed hooks",
      );

      // Regress the adapter copy the probe resolves (the one in the project's
      // own .devin/hooks/): dropping the `engine` route noun is exactly the
      // argv bug this row exists to catch — the dispatcher then answers
      // `unknown command 'hook'` for every core hook.
      const adapterPath = join(project, ".devin", "hooks", "aidlc-devin-adapter.ts");
      const adapterSource = readFileSync(adapterPath, "utf-8");
      expect(adapterSource).toContain('"engine", "hook", hook');
      writeFileSync(
        adapterPath,
        adapterSource.replace('"engine", "hook", hook', '"hook", hook'),
      );
      ({ status, output } = runDoctor());
      expect(status, output).toBe(1);
      expect(output).toContain("Devin hook dispatch is broken:");
      expect(output).toContain("aidlc hook");
      expect(output).toContain("unknown command");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("9d: the Devin CLI version row is decided by a PATH shim, not the machine", () => {
    const root = mkdtempSync(join(tmpdir(), "t331-devin-clirow-"));
    try {
      const project = join(root, "project");
      cpSync(DEVIN_ROOT, project, { recursive: true });
      // A valid SessionStart marker so the version row is the only thing that
      // can decide the exit code in each state.
      writeFileSync(
        join(project, ".devin", ".aidlc-session-start.local.json"),
        JSON.stringify({ lastRun: "2026-09-22T00:00:00.000Z" }),
      );
      const runDoctor = (version: string, tag: string) => {
        const shimPath = devinShim(join(root, `bin-${tag}`), version);
        const r = spawnSync(
          "bun",
          [join(project, ".devin", "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", project],
          {
            cwd: project,
            encoding: "utf-8",
            env: { ...process.env, AIDLC_HARNESS_DIR: ".devin", PATH: shimPath },
          },
        );
        return { status: r.status, output: `${r.stdout}${r.stderr}` };
      };
      const [major, minor, patch] = DEVIN_MIN_VERSION;
      const belowFloor =
        patch > 0 ? `${major}.${minor}.${patch - 1}` : `${major}.${minor - 1}.0`;

      const passRun = runDoctor(DEVIN_MIN_VERSION_STRING, "floor");
      expect(passRun.status, passRun.output).toBe(0);
      expect(passRun.output).toContain(
        `devin CLI version ${DEVIN_MIN_VERSION_STRING} >= ${DEVIN_MIN_VERSION_STRING}`,
      );

      const belowRun = runDoctor(belowFloor, "below");
      expect(belowRun.output).toContain(
        `devin CLI version ${belowFloor} < ${DEVIN_MIN_VERSION_STRING}`,
      );
      expect(belowRun.output).toContain(
        `upgrade Devin CLI to ${DEVIN_MIN_VERSION_STRING} or later`,
      );
      expect(belowRun.status, belowRun.output).toBe(1);

      const garbageRun = runDoctor("not-a-version", "garbage");
      expect(garbageRun.output).toContain("returned unparseable version output");
      expect(garbageRun.status, garbageRun.output).toBe(1);

      // The "CLI missing" and "Desktop editor" branches are deliberately not
      // asserted through a spawned run: the macOS Desktop editor candidate is
      // an absolute path no env var can redirect, so a spawned "missing" run
      // would only be hermetic on machines without Devin Desktop — a machine
      // dependence. t334 covers all four host-matrix cases with injected
      // discovery.
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("9f: doctor warns on stale Devin SessionStart evidence and fails when only a human turn was recorded", () => {
    const root = mkdtempSync(join(tmpdir(), "t331-devin-stale-marker-"));
    try {
      const project = join(root, "project");
      cpSync(DEVIN_ROOT, project, { recursive: true });
      const shimPath = devinShim(join(root, "bin"), DEVIN_MIN_VERSION_STRING);
      const env = { ...process.env, AIDLC_HARNESS_DIR: ".devin", PATH: shimPath };
      // Seed the per-intent workspace shell so the audit shard the doctor
      // scans resolves (same shape as tests/harness/fixtures.ts
      // seedWorkspaceShell — a dir only counts as a record once it holds
      // aidlc-state.md).
      const intentsDir = intentsDirOf(project, DEFAULT_SPACE);
      mkdirSync(join(project, "aidlc", "spaces", DEFAULT_SPACE, "memory"), { recursive: true });
      mkdirSync(seededRecordDir(project), { recursive: true });
      mkdirSync(seededAuditDir(project), { recursive: true });
      writeFileSync(
        join(seededRecordDir(project), "aidlc-state.md"),
        readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-brownfield-feature.md"), "utf-8"),
      );
      // A heartbeat keeps the hook-liveness row green: the seeded state shows
      // a workflow in flight, and without a .last stamp doctor would fail
      // "Hooks have never executed … progressed N stages" — unrelated noise
      // for the row under test.
      const healthDir = join(seededRecordDir(project), ".aidlc-engine", "hooks-health");
      mkdirSync(healthDir, { recursive: true });
      writeFileSync(join(healthDir, "validate-state.last"), "2026-09-24T00:00:00.000Z\n");
      writeFileSync(join(project, "aidlc", "active-space"), `${DEFAULT_SPACE}\n`, "utf-8");
      writeFileSync(join(intentsDir, "active-intent"), `${DEFAULT_RECORD_DIR}\n`, "utf-8");
      writeFileSync(
        join(intentsDir, "intents.json"),
        `${JSON.stringify(
          [{ uuid: "00000000-0000-7000-8000-000000000001", slug: "fixture", status: "in-flight" }],
          null,
          2,
        )}\n`,
        "utf-8",
      );
      const markerPath = join(project, ".devin", ".aidlc-session-start.local.json");
      const writeHumanTurn = (session: string, timestamp: string) => {
        writeFileSync(
          join(seededAuditDir(project), "test-shard.md"),
          `# AI-DLC Audit Log\n\n## Human Turn\n**Timestamp**: ${timestamp}\n**Event**: HUMAN_TURN\n**Session**: ${session}\n\n---\n`,
          "utf-8",
        );
      };
      const runDoctor = () => {
        const r = spawnSync(
          "bun",
          [join(project, ".devin", "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", project],
          { cwd: project, encoding: "utf-8", env },
        );
        return { status: r.status, output: `${r.stdout}${r.stderr}` };
      };

      // (1) Marker session A at T0; a DIFFERENT session B records a human turn
      // at T1 > T0 → hooks stopped dispatching between sessions: warn row.
      writeFileSync(
        markerPath,
        JSON.stringify({ lastRun: "2026-09-22T00:00:00.000Z", sessionId: "session-a" }),
      );
      writeHumanTurn("session-b", "2026-09-23T00:00:00.000Z");
      let { status, output } = runDoctor();
      expect(output).toContain(
        "SessionStart last ran 2026-09-22T00:00:00.000Z (session session-a), but session session-b recorded a human turn at 2026-09-23T00:00:00.000Z with no SessionStart evidence; hooks may not be dispatching",
      );
      expect(output).not.toContain("current hook approval is not verified");
      // A warn row does not fail doctor on its own.
      expect(status, output).toBe(0);
      expect(output).toContain("Open customizations in Devin Desktop");
      expect(output).toContain("/hooks in Devin CLI");

      // (2) Same session records the turn → the marker still describes the
      // live session; the historical-evidence pass row returns.
      writeHumanTurn("session-a", "2026-09-23T00:00:00.000Z");
      ({ status, output } = runDoctor());
      expect(status, output).toBe(0);
      expect(output).toContain("Devin hook execution evidence: SessionStart last ran");
      expect(output).toContain("current hook approval is not verified");
      expect(output).not.toContain("hooks may not be dispatching");

      // (3) A marker in the older format (no sessionId) cannot link sessions —
      // keep the historical-evidence pass row even with a newer turn.
      writeFileSync(markerPath, JSON.stringify({ lastRun: "2026-09-22T00:00:00.000Z" }));
      writeHumanTurn("session-b", "2026-09-23T00:00:00.000Z");
      ({ status, output } = runDoctor());
      expect(status, output).toBe(0);
      expect(output).toContain("Devin hook execution evidence: SessionStart last ran");
      expect(output).toContain("current hook approval is not verified");
      expect(output).not.toContain("hooks may not be dispatching");

      // (4) Same-second truncation is NOT newer: audit timestamps are
      // second-precision (…:00Z) while the marker carries milliseconds
      // (…:00.500Z), so a raw string compare mis-orders them. The staleness
      // check must compare parsed instants — this turn sits 500ms BEFORE the
      // marker, so the pass row stays.
      writeFileSync(
        markerPath,
        JSON.stringify({ lastRun: "2026-09-22T09:41:00.500Z", sessionId: "session-a" }),
      );
      writeHumanTurn("session-b", "2026-09-22T09:41:00Z");
      ({ status, output } = runDoctor());
      expect(status, output).toBe(0);
      expect(output).toContain(
        "Devin hook execution evidence: SessionStart last ran 2026-09-22T09:41:00.500Z",
      );
      expect(output).toContain("current hook approval is not verified");
      expect(output).not.toContain("hooks may not be dispatching");

      rmSync(markerPath);
      rmSync(healthDir, { recursive: true });
      ({ status, output } = runDoctor());
      expect(status, output).toBe(1);
      expect(output).not.toContain("Hooks last fired:");
      expect(output).toContain("fail  Devin hook execution evidence: no valid SessionStart marker");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("10: SKILL.md freshness — no leftover tokens, triggers, Harness notes section", () => {
    const skill = readFileSync(join(ENGINE, "skills", "aidlc", "SKILL.md"), "utf-8");
    expect(skill).not.toContain("{{HARNESS_DIR}}");
    expect(skill).not.toContain("companyAnnouncements");
    expect(skill).not.toContain("CLAUDE.md");
    expect(skill).not.toContain(".claude");
    expect(skill).toMatch(/^triggers:/m);
    expect(skill).toContain("overflow file named in that notice");
    expect(skill).toContain("Harness notes (Devin CLI)");
  });

  // Devin retains the authored persona frontmatter fields, matching core and
  // Claude modulo tier/model projection. Native CFG005 warnings are expected.
  test("11: Devin agents retain authored frontmatter fields (display_name, examples, disallowedTools, maxTurns)", () => {
    const agentsDir = join(ENGINE, "agents");
    expect(existsSync(agentsDir)).toBe(true);
    const agentFiles = readdirSync(agentsDir).filter(
      (f) => f.endsWith("-agent.md") && f !== "aidlc.md",
    );
    expect(agentFiles.length).toBeGreaterThanOrEqual(14);
    for (const f of agentFiles) {
      const body = readFileSync(join(agentsDir, f), "utf-8");
      const m = body.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      expect(m, `${f}: no frontmatter block`).not.toBeNull();
      const fm = m![1];
      const core = readFileSync(join(REPO_ROOT, "core", "agents", f), "utf-8");
      const coreFm = core.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
      const claude = readFileSync(join(CLAUDE_SRC, "agents", f), "utf-8");
      const claudeFm = claude.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
      const withoutTierProjection = (frontmatter: string) => frontmatter
        .split(/\r?\n/)
        .filter((line) => !/^(?:tier|model|effort|variant|allowed-tools):/.test(line))
        .join("\n");
      for (const field of ["display_name", "examples", "disallowedTools", "maxTurns"]) {
        const key = new RegExp(`^${field}:`, "m");
        expect(key.test(fm), `${f}: ${field} differs from core`).toBe(key.test(coreFm));
      }
      expect(withoutTierProjection(fm), `${f}: frontmatter differs from core`).toBe(withoutTierProjection(coreFm));
      expect(withoutTierProjection(fm), `${f}: frontmatter differs from Claude`).toBe(withoutTierProjection(claudeFm));
      // Preserved fields must remain.
      expect(fm, `${f}: name stripped`).toMatch(/^name:\s*aidlc-/m);
      expect(fm, `${f}: description stripped`).toMatch(/^description:/m);
      // Body must still carry the persona content (not just frontmatter).
      expect(body.length).toBeGreaterThan(200);
    }
  });

  test("12: Claude agents retain unsupported-by-Devin fields (no projection leakage)", () => {
    const claudeAgents = join(CLAUDE_SRC, "agents");
    expect(existsSync(claudeAgents)).toBe(true);
    const productAgent = readFileSync(join(claudeAgents, "aidlc-product-agent.md"), "utf-8");
    const fm = productAgent.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
    expect(fm).toMatch(/^display_name:\s*Product Agent/m);
    expect(fm).toMatch(/^examples:/m);
    expect(fm).toMatch(/^disallowedTools:\s*Task/m);
    expect(fm).not.toMatch(/^allowed-tools:/m);
    // The architecture-reviewer has maxTurns in core; Claude keeps it.
    const reviewer = readFileSync(join(claudeAgents, "aidlc-architecture-reviewer-agent.md"), "utf-8");
    const reviewerFm = reviewer.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
    expect(reviewerFm).toMatch(/^maxTurns:\s*60/m);
  });

  test("13: Devin developer agent retains frontmatter examples and body content", () => {
    // Both the frontmatter examples list and persona body remain intact.
    const dev = readFileSync(join(ENGINE, "agents", "aidlc-developer-agent.md"), "utf-8");
    // The body should still contain the persona heading and core responsibilities.
    expect(dev).toContain("# Developer Agent");
    const fm = dev.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
    expect(fm).toMatch(/^examples:/m);
  });

  // S03: invocation and rule activation — generated runners carry triggers: [user],
  // standalone skills stay available to the agent, and the rules stub has
  // trigger: always_on. Read-only skills (replay, session-cost)
  // are NOT modified — they keep their existing user-invocable: true field.
  test("14: generated stage runners carry triggers: [user] (Devin invocation metadata)", () => {
    const skillsDir = join(ENGINE, "skills");
    expect(existsSync(skillsDir)).toBe(true);
    // Sample a few generated runners.
    const runners = ["aidlc-domain-design", "aidlc-code-generation", "aidlc-init", "aidlc-feature"];
    for (const r of runners) {
      const path = join(skillsDir, r, "SKILL.md");
      expect(existsSync(path), `${r}/SKILL.md missing`).toBe(true);
      const body = readFileSync(path, "utf-8");
      const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
      expect(fm, `${r}: no triggers: [user] in frontmatter`).toMatch(/^triggers:\s*\[user\]/m);
    }
  });

  test("15: standalone skills (knowledge, outcomes-pack) do not set triggers", () => {
    for (const skill of ["aidlc-knowledge", "aidlc-outcomes-pack"]) {
      const path = join(ENGINE, "skills", skill, "SKILL.md");
      const body = readFileSync(path, "utf-8");
      const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
      expect(fm, skill).not.toMatch(/^triggers:/m);
      expect(fm, skill).toMatch(/^user-invocable:\s*true/m);
    }
  });

  test("16: read-only skills (replay, session-cost) do NOT carry triggers: (preserved as-is)", () => {
    // Row 5: preserve current triggers for read-only aidlc-replay and
    // aidlc-session-cost. They use user-invocable: true, not triggers:.
    for (const skill of ["aidlc-replay", "aidlc-session-cost"]) {
      const path = join(ENGINE, "skills", skill, "SKILL.md");
      const body = readFileSync(path, "utf-8");
      const fm = body.match(/^---\r?\n([\s\S]*?)\r?\n---/)![1];
      expect(fm, `${skill}: should NOT have triggers: (row 5 preserves existing)`).not.toMatch(/^triggers:/m);
      expect(fm, `${skill}: user-invocable: true should be present`).toMatch(/^user-invocable:\s*true/m);
    }
  });

  test("17: harness.json carries runnerFrontmatterAdditions with triggers: [user]", () => {
    const harnessJson = JSON.parse(
      readFileSync(join(ENGINE, "tools", "data", "harness.json"), "utf-8"),
    ) as Record<string, unknown>;
    const additions = harnessJson.runnerFrontmatterAdditions;
    expect(Array.isArray(additions)).toBe(true);
    expect((additions as string[]).some((l) => l.includes("triggers"))).toBe(true);
  });

  test("18: rules/aidlc.md is a pointer, not an import (no memory file contents inlined)", () => {
    const stub = readFileSync(join(ENGINE, "rules", "aidlc.md"), "utf-8");
    // The pointer names the directory but does not inline org.md/team.md content.
    // It should NOT contain the actual memory file headings (those live in the
    // memory files themselves, loaded by the engine at runtime).
    expect(stub).not.toContain("# Organization");
    expect(stub).not.toContain("# Team Practices");
    // It SHOULD explain that the engine resolves memory at runtime.
    expect(stub).toContain("engine");
    expect(stub.toLowerCase()).toContain("resolver");
  });

  test("9c: a Claude install gets no Devin subagent-model advisory", () => {
    const root = mkdtempSync(join(tmpdir(), "t331-claude-doctor-"));
    try {
      const project = join(root, "project");
      cpSync(join(REPO_ROOT, "dist", "claude"), project, { recursive: true });
      const r = spawnSync(
        "bun",
        [join(project, ".claude", "tools", "aidlc-doctor.ts"), "--json", "--offline", "--project-dir", project],
        {
          cwd: project,
          encoding: "utf-8",
          env: { ...process.env, AIDLC_HARNESS_DIR: ".claude" },
        },
      );
      const envelope = JSON.parse(r.stdout) as {
        data: { checks: Array<{ label: string }> };
      };
      expect(
        envelope.data.checks.filter((check) =>
          check.label.startsWith("Devin subagent model:"),
        ).length,
      ).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("19: delegation profiles carry the full native allowlist; review-only profiles include apply_patch in their narrower allowlist", () => {
    const fullTools = ["read", "write", "edit", "apply_patch", "notebook_read", "notebook_edit", "grep", "glob", "exec", "get_output", "write_to_process", "kill_shell", "web_search", "webfetch", "todo_write", "request_scope", "mcp_list_servers", "mcp_list_tools", "mcp_call_tool", "mcp_read_resource"];
    // The review-only agents keep only the tools they use: `exec` for
    // aidlc-review-brief.ts, `write`/`edit` or `apply_patch` for the review file, and the
    // read/search tools — write_to_process (an untracked shell channel),
    // get_output/kill_shell and the mcp_* surface are dropped.
    const reviewTools = ["read", "write", "edit", "apply_patch", "grep", "glob", "exec"];
    const REVIEW_ONLY = new Set([
      "aidlc-architecture-reviewer-agent",
      "aidlc-product-lead-agent",
    ]);
    const coreDir = join(REPO_ROOT, "core", "agents");
    const coreFiles = readdirSync(coreDir).filter((file) => file.endsWith("-agent.md")).sort();
    expect(coreFiles.length).toBe(14);
    expect(manifest.frontmatterAdditions!.filter(({ file }) => file.startsWith("agents/")).map(({ file }) => file.slice("agents/".length)).sort()).toEqual(coreFiles);
    for (const root of [ENGINE, join(REPO_ROOT, "dist-release", "devin", ".devin")]) {
      const invoke = root === ENGINE ? `${copyLaunchPrefix(".devin")} .devin/tools/aidlc.ts` : "aidlc";
      for (const file of coreFiles) {
        const raw = readFileSync(join(root, "agents", file), "utf-8");
        const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)!;
        const fm = Bun.YAML.parse(match[1]) as Record<string, unknown>;
        const expectedTools = REVIEW_ONLY.has(file.replace(/\.md$/, ""))
          ? reviewTools
          : fullTools;
        expect(fm["allowed-tools"], `${root}/${file}`).toEqual(expectedTools);
        expect([...match[1].matchAll(/^allowed-tools:/gm)].length).toBe(1);
        // Every shipped Devin profile carries exactly one `model: inherit`
        // (measured: an omitted key runs the org default subagent model, not
        // the session's); no other model/effort surface may appear.
        expect(fm.model, `${root}/${file}`).toBe("inherit");
        expect([...match[1].matchAll(/^model:/gm)].length).toBe(1);
        for (const key of ["tools", "effort", "variant", "max-nesting"]) expect(key in fm).toBe(false);
        const core = readFileSync(join(coreDir, file), "utf-8");
        const coreMatch = core.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)!;
        const coreFm = Bun.YAML.parse(coreMatch[1]) as Record<string, unknown>;
        const withoutProjection = (fields: Record<string, unknown>) => Object.fromEntries(
          Object.entries(fields).filter(([key]) => !["tier", "model", "effort", "variant", "allowed-tools"].includes(key)),
        );
        expect(withoutProjection(fm), `${root}/${file}: authored metadata`).toEqual(withoutProjection(coreFm));
        const body = raw
          .slice(match[0].length)
          .replace(/^<!-- aidlc-delegated-knowledge-preflight -->\r?\n[^\n]*\r?\n\r?\n/, "")
          .split("\n---\n\n<!-- Absorbed at build time")[0]!;
        const coreBody = core
          .slice(coreMatch[0].length)
          .replaceAll("{{HARNESS_DIR}}", ".devin")
          .replaceAll("{{INVOKE}}", invoke)
          // package.ts rewrites the persona memory path to the
          // engine-maintained copy, as for cursor/opencode/copilot.
          .replaceAll("aidlc/spaces/<active-space>/memory/", "aidlc/.aidlc-engine/active-memory/");
        expect(body.trimEnd()).toBe(coreBody.trimEnd());
      }
    }
  });

  test("20: no other harness's agent tree carries the Devin allowlist", () => {
    const allowlistLine = "allowed-tools: [read, write, edit, apply_patch, notebook_read, notebook_edit, grep, glob, exec, get_output, write_to_process, kill_shell, web_search, webfetch, todo_write, request_scope, mcp_list_servers, mcp_list_tools, mcp_call_tool, mcp_read_resource]";
    const harnessDirs = [".claude", ".kiro", ".codex", ".aidlc", ".cursor", ".github"];
    const offenders: string[] = [];
    for (const distRoot of ["dist", "dist-release"]) {
      for (const harness of readdirSync(join(REPO_ROOT, distRoot))) {
        if (harness === "devin" || harness === "plugins") continue;
        const harnessRoot = join(REPO_ROOT, distRoot, harness);
        for (const dirName of harnessDirs) {
          const agentsDir = join(harnessRoot, dirName, "agents");
          if (!existsSync(agentsDir)) continue;
          for (const file of walk(agentsDir)) {
            if (readFileSync(file, "utf-8").includes(allowlistLine)) {
              offenders.push(file);
            }
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("21: Devin onboarding explains the subagent model policy and native allowlist", () => {
    for (const root of [DEVIN_ROOT, join(REPO_ROOT, "dist-release", "devin")]) {
      const agents = devinOnboarding(root);
      expect(agents).toContain("`model: inherit`");
      expect(agents).toContain("session's model and effort");
      expect(agents).toContain("Default subagent model");
      expect(agents).toContain("does not inspect the effective organization setting/model");
      expect(agents).toContain("**None** disables subagents");
      expect(agents).toContain("aidlc config models --agent <name> --model <id>");
      expect(agents).toContain("devin models list");
      expect(agents).toContain("a Devin-native `allowed-tools` list without `run_subagent`, `read_subagent`, or `skill`");
      expect(agents).toContain("the parent conductor owns delegation");
      expect(agents).toContain("subject to their `allowed-tools` lists and host permissions");
      expect(agents).not.toContain("subject to their `tools:` allowlists");
    }
  });

  test("22: model-policy honesty names the session model and Devin's in-ID effort", () => {
    const message = HARNESS_HONESTY.devin.message;
    expect(message).toContain("session's model and effort");
    expect(message).toContain("model ID");
    expect(message).toContain("devin models list");
    expect(HARNESS_HONESTY.devin.model).toBe(true);
    expect(HARNESS_HONESTY.devin.effort).toBe(false);
  });

  // The subagent-model row reads installed .devin/agents/*.md files directly;
  // the `models list` exec is injected so no test here spawns a real devin.
  test("9g: Devin subagent model row reads installed profiles and checks pins through the seam", () => {
    const listedExec = () => ({
      stdout: "Available models (1 families)\n\nProbe (probe)\n  probe-listed-model    Probe Listed  [Free]\n  aliases: listed-alias\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    });
    const failedExec = () => ({ stdout: "", stderr: "boom", exitCode: 1, timedOut: false });
    const copy = () => {
      const project = join(temp9g(), "project");
      cpSync(DEVIN_ROOT, project, { recursive: true });
      return project;
    };
    try {
    const agentFile = (project: string, name: string) =>
      join(project, ".devin", "agents", `aidlc-${name}-agent.md`);
    const pin = (project: string, name: string, id: string) =>
      writeFileSync(
        agentFile(project, name),
        readFileSync(agentFile(project, name), "utf-8").replace(/^model: inherit$/m, `model: ${id}`),
      );

    // All shipped profiles carry model: inherit → a fact pass.
    let project = copy();
    expect(devinSubagentModelChecks(project, "/fake/devin", listedExec)).toEqual([{
      pass: true,
      label: "Devin subagent model: AI-DLC agents use your Devin session's model and effort",
    }]);

    // A profile with no model: at all falls to the org default → warn.
    project = copy();
    writeFileSync(
      agentFile(project, "developer"),
      readFileSync(agentFile(project, "developer"), "utf-8").replace(/^model: inherit\n/m, ""),
    );
    const missingRow = devinSubagentModelChecks(project, "/fake/devin", listedExec);
    expect(missingRow).toHaveLength(1);
    expect(missingRow[0]!.pass).toBe(false);
    expect(missingRow[0]!.label).toContain("1 AI-DLC agent(s) have no model set");
    expect(missingRow[0]!.label).toContain("aidlc-developer-agent");

    // A listed pin passes and names the pin.
    project = copy();
    pin(project, "developer", "probe-listed-model");
    expect(devinSubagentModelChecks(project, "/fake/devin", listedExec)).toEqual([{
      pass: true,
      label: "Devin subagent model: AI-DLC agents use your Devin session's model and effort, except developer (probe-listed-model)",
    }]);

    // An unlisted pin warns and names the way back.
    pin(project, "architect", "not-a-real-model-xyz");
    const unlisted = devinSubagentModelChecks(project, "/fake/devin", listedExec);
    expect(unlisted).toHaveLength(1);
    expect(unlisted[0]!.severity).toBe("warn");
    expect(unlisted[0]!.label).toContain(
      "architect is set to not-a-real-model-xyz, which your Devin account does not list",
    );
    expect(unlisted[0]!.fix).toContain("config models --agent architect --model <id> --local --yes");
    expect(unlisted[0]!.fix).toContain("config models --agent architect --model default --local --yes");

    // The account list unreadable passes with the not-checked suffix — never
    // a false "not listed" warning. No CLI at all behaves the same.
    project = copy();
    pin(project, "developer", "probe-listed-model");
    const unread = devinSubagentModelChecks(project, "/fake/devin", failedExec);
    expect(unread).toEqual([{
      pass: true,
      label: "Devin subagent model: AI-DLC agents use your Devin session's model and effort, except developer (probe-listed-model) (not checked against your account: devin models list unavailable)",
    }]);
    expect(devinSubagentModelChecks(project, null, listedExec)).toEqual(unread);
    } finally {
      for (const dir of temp9gDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("10a: positive and negative Exec(...) permission matching for Devin copy and native channels", () => {
    const matchesDevinExec = (allow: string[], command: string): boolean =>
      allow.some((entry) => {
        const m = /^Exec\((.+)\)$/.exec(entry);
        if (!m) return false;
        const prefix = m[1]!;
        return command === prefix || command.startsWith(`${prefix} `);
      });

    const copyAllow = (
      JSON.parse(readFileSync(join(DEVIN_ROOT, ".devin", "config.json"), "utf-8")) as {
        permissions: { allow: string[] };
      }
    ).permissions.allow;
    const nativeAllow = (
      JSON.parse(
        readFileSync(join(REPO_ROOT, "dist-release", "devin", ".devin", "config.json"), "utf-8"),
      ) as { permissions: { allow: string[] } }
    ).permissions.allow;

    const copyAllowed = [
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts engine orchestrate next",
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts engine orchestrate team-board --space default --intent work --snapshot",
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file run .devin/tools/aidlc.ts engine orchestrate next",
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts engine issue-report collect --project .",
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts doctor",
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file run .devin/tools/aidlc-state.ts status",
    ];
    const copyDenied = [
      "bun .devin/tools/aidlc.ts engine orchestrate next",
      "bun run .devin/tools/aidlc.ts engine orchestrate next",
      'bun -e "console.log(1)"',
      "bun scripts/user-script.ts",
      'sh -c "echo hi"',
      'bash -c "echo hi"',
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc-init.ts",
      "bun --config=./evil.toml --no-env-file .devin/tools/aidlc.ts engine orchestrate next",
    ];
    for (const cmd of copyAllowed) expect(matchesDevinExec(copyAllow, cmd), `copy allow: ${cmd}`).toBe(true);
    for (const cmd of copyDenied) expect(matchesDevinExec(copyAllow, cmd), `copy deny: ${cmd}`).toBe(false);

    const nativeAllowed = [
      "aidlc engine orchestrate next",
      "aidlc engine orchestrate team-board --space default --intent work --snapshot",
      "aidlc engine issue-report collect --project .",
      "aidlc doctor",
      "aidlc --version",
    ];
    const nativeDenied = [
      "bun .devin/tools/aidlc.ts engine orchestrate next",
      "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts engine orchestrate next",
      'bun -e "1"',
      'sh -c "id"',
      "aidlc init",
      "aidlc update",
    ];
    for (const cmd of nativeAllowed) expect(matchesDevinExec(nativeAllow, cmd), `native allow: ${cmd}`).toBe(true);
    for (const cmd of nativeDenied) expect(matchesDevinExec(nativeAllow, cmd), `native deny: ${cmd}`).toBe(false);
  });

  test("Devin routes the team board and typed composition depth through the shared engine", () => {
    const project = mkdtempSync(join(tmpdir(), "t331-devin-entry-"));
    try {
      cpSync(DEVIN_ROOT, project, { recursive: true });
      const stamp = spawnSync("git", ["init", "-q"], { cwd: project, encoding: "utf-8" });
      expect(stamp.status, stamp.stderr).toBe(0);
      const next = (...args: string[]) => {
        const result = spawnSync(process.execPath, [
          "--config=.devin/tools/aidlc-bunfig.toml", "--no-env-file", ".devin/tools/aidlc.ts", "engine", "orchestrate", "next", ...args,
        ], { cwd: project, encoding: "utf-8" });
        expect(result.status, result.stderr + result.stdout).toBe(0);
        return JSON.parse(result.stdout) as { kind: string; message: string };
      };
      const board = next("team-board", "--space", "default", "--intent", "work", "--snapshot");
      expect(board.kind).toBe("print");
      expect(board.message).toContain("engine orchestrate team-board --snapshot --space default --intent work");
      const compose = next("compose", "--depth", "comprehensive", "--", "Build a local notes app");
      expect(compose.message).toContain('approval questions, comprehensive depth (the most detail in each document)"');
      expect(compose.message).toContain("This request carries --depth comprehensive");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("10b: JSON-escaped $DEVIN_PROJECT_DIR hooks quote both config and script paths in copy and stay native in dist-release", () => {
    const rawCopy = readFileSync(join(DEVIN_ROOT, ".devin", "hooks.v1.json"), "utf-8");
    const quotedHookRe =
      /bun \\"--config=\$DEVIN_PROJECT_DIR\/\.devin\/tools\/aidlc-bunfig\.toml\\" --no-env-file \\"\$DEVIN_PROJECT_DIR\/\.devin\/hooks\/aidlc-devin-adapter\.ts\\"/g;
    const matches = rawCopy.match(quotedHookRe) ?? [];
    const totalCommands = rawCopy.match(/"command":/g)?.length ?? 0;
    expect(totalCommands).toBeGreaterThanOrEqual(15);
    expect(matches.length).toBe(totalCommands);
    expect(rawCopy).not.toMatch(/\bbun\s+\\"\$DEVIN_PROJECT_DIR\/\.devin\/hooks\/aidlc/);

    const rawNative = readFileSync(
      join(REPO_ROOT, "dist-release", "devin", ".devin", "hooks.v1.json"),
      "utf-8",
    );
    expect(rawNative).toContain("aidlc engine adapter devin ");
    expect(rawNative).not.toMatch(/\bbun\b/);
  });

});
