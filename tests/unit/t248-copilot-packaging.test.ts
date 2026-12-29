// t248-copilot-packaging: dist/copilot determinism + shell shape.
//
// covers: file:tools/aidlc-lib.ts
//
// WHAT. Four contracts land here:
//   (1) `bun scripts/package.ts copilot --check` produces byte-identical clean
//       builds (same UX as codex's t150 / opencode's t240 test 1).
//   (2) Core parity: every .ts under dist/copilot/.aidlc/{tools,hooks}/
//       except the authored adapter is BYTE-IDENTICAL to its dist/claude
//       source (the architecture-B invariant: the packager may transform
//       prose/data paths, never code).
//   (3) The .github/ shell carries ONLY aidlc-named emissions — .github/ is
//       SHARED with real repo content in a user install, so every emitted
//       file must be collision-free (aidlc-prefixed dirs/files), and the
//       hook wiring must register PascalCase events with matcher-FREE
//       entries (VS Code parses but IGNORES matchers — a matcher would
//       silently broaden there; the adapter self-filters instead).
//   (4) The emitted persona twins carry NO model:/tier: keys (the two
//       Copilot surfaces disagree on model-value syntax — live-verified 400
//       on the CLI with an IDE display name — so agents must inherit the
//       session model) and project the core Task denial to a supported tools
//       allowlist that excludes Copilot's `agent` delegation tool.
//
// WHY SUBPROCESS for (1). Same idiom as t141/t150/t240: the packager is a
// CLI; we pin its observable behavior, not its internals.

import {
  NATIVE_COMPILE_TIMEOUT_MS,
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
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
import { join, relative, sep } from "node:path";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const PACKAGE_SCRIPT = join(REPO_ROOT, "scripts", "package.ts");
const CLAUDE_SRC = join(REPO_ROOT, "dist", "claude", ".claude");
const COPILOT_ROOT = join(REPO_ROOT, "dist", "copilot");
const ENGINE = join(COPILOT_ROOT, ".aidlc");
const SHELL = join(COPILOT_ROOT, ".github");
const WORKER_TOOLS_LINE = 'tools: ["read", "edit", "search", "execute", "web", "todo"]';

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else yield full;
  }
}

describe("t248 dist/copilot packaging parity + shell shape", () => {
  test("1: copilot package generation is deterministic", () => {
    const r = spawnSync("bun", [PACKAGE_SCRIPT, "copilot", "--check"], {
      encoding: "utf-8",
      cwd: REPO_ROOT,
      timeout: remainingOperationTimeoutMs(NATIVE_COMPILE_TIMEOUT_MS),
    });
    expect(r.stdout + r.stderr).toContain(
      "deterministic across two independent build(s) for copilot",
    );
    expect(r.status).toBe(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2: engine .ts files differ only at declared projection tokens", () => {
    expect(existsSync(ENGINE)).toBe(true);
    let compared = 0;
    for (const sub of ["tools", "hooks"]) {
      for (const file of walk(join(ENGINE, sub))) {
        if (!file.endsWith(".ts")) continue;
        const rel = relative(ENGINE, file);
        // The authored shim is copilot-only; everything else is shared core.
        if (rel === join("hooks", "aidlc-copilot-adapter.ts")) continue;
        // Compiled data (tools/data/) is per-tree by design; only code is pinned.
        if (rel.split(sep).includes("data")) continue;
        const claudeTwin = join(CLAUDE_SRC, rel);
        expect(existsSync(claudeTwin)).toBe(true);
        // Copilot's launch sits in string literals with its double quotes escaped.
        const copilot = readFileSync(file, "utf-8").replaceAll(
          JSON.stringify(withCopyLaunchOptions("bun .aidlc/tools/aidlc.ts", "copilot")).slice(1, -1),
          withCopyLaunchOptions("bun .claude/tools/aidlc.ts"),
        );
        expect(copilot).toBe(readFileSync(claudeTwin, "utf-8"));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(20);
  });

  test("3: .github shell is aidlc-prefixed only, hooks PascalCase + matcher-free", () => {
    // Every emitted path is collision-free for a merge into a user's .github/.
    for (const file of walk(SHELL)) {
      const rel = relative(SHELL, file);
      const top = rel.split(sep)[0];
      expect(["hooks", "agents", "skills"]).toContain(top);
      const name = rel.split(sep)[1] ?? "";
      expect(name.startsWith("aidlc")).toBe(true);
    }
    const wiring = JSON.parse(readFileSync(join(SHELL, "hooks", "aidlc.json"), "utf-8")) as {
      version: number;
      hooks: Record<string, Array<Record<string, unknown>>>;
    };
    expect(wiring.version).toBe(1);
    const events = Object.keys(wiring.hooks);
    // PascalCase registration is the shared-payload recipe: both surfaces
    // then deliver snake_case payloads to the one adapter.
    for (const event of events) {
      expect(event[0]).toBe(event[0].toUpperCase());
      for (const entry of wiring.hooks[event]) {
        expect(entry.matcher).toBeUndefined();
        expect(String(entry.bash)).toContain("aidlc-copilot-adapter.ts");
      }
    }
    for (const required of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SubagentStart", "SubagentStop", "PreCompact"]) {
      expect(events).toContain(required);
    }
    expect(wiring.hooks.PreToolUse).toHaveLength(1);
    expect(String(wiring.hooks.PreToolUse[0]?.bash)).toContain(
      "aidlc-copilot-adapter.ts guard-tool-call",
    );
    expect(events).not.toContain("SessionEnd");
  });

  test("4: persona twins carry no model/tier keys and exclude the agent delegation tool", () => {
    for (const agentsDir of [join(ENGINE, "agents"), join(SHELL, "agents")]) {
      for (const f of readdirSync(agentsDir).filter((x) => x.endsWith(".md"))) {
        const raw = readFileSync(join(agentsDir, f), "utf-8");
        expect(raw, `${f}: concrete default memory pointer`).not.toContain(
          "aidlc/spaces/<active-space>/memory/",
        );
      }
    }

    const agentsDir = join(SHELL, "agents");
    const files = readdirSync(agentsDir).filter((f) => f.endsWith(".md"));
    expect(files.length).toBe(14);
    for (const f of files) {
      const raw = readFileSync(join(agentsDir, f), "utf-8");
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? "";
      expect(fm).not.toMatch(/^model:/m);
      expect(fm).not.toMatch(/^tier:/m);
      expect(fm).not.toMatch(/^disallowedTools:/m);
      expect(fm).not.toMatch(/^agents:/m);
      // The core source declares the Task denial on every current persona;
      // its projected form is Copilot's supported built-in tool allowlist.
      const coreSrc = readFileSync(join(REPO_ROOT, "core", "agents", f), "utf-8");
      if (/^disallowedTools:/m.test(coreSrc)) {
        expect(fm.split("\n")).toContain(WORKER_TOOLS_LINE);
      }
      expect(raw).not.toContain("{{HARNESS_DIR}}");
    }
  });

  test("5: skills tree keeps questions on the human-presence-safe prose path", () => {
    const skills = readdirSync(join(SHELL, "skills"));
    expect(skills).toContain("aidlc");
    expect(skills).toContain("aidlc-init");
    expect(skills).toContain("aidlc-compose");
    expect(skills.length).toBeGreaterThan(30);
    const orchestrator = readFileSync(join(SHELL, "skills", "aidlc", "SKILL.md"), "utf-8");
    expect(orchestrator).toContain("Copilot harness");
    expect(orchestrator).toContain(
      withCopyLaunchOptions("bun .aidlc/tools/aidlc.ts engine orchestrate next", "copilot"),
    );
    expect(orchestrator).not.toContain("{{HARNESS_DIR}}");
    expect(orchestrator).toContain("numbered prose");
    // The picker rule is the question annex's, which every ask row sends the agent to.
    expect(readFileSync(join(SHELL, "skills", "aidlc", "question-rendering.md"), "utf-8"))
      .toContain("Never treat a picker tool result as a human turn.");
    expect(orchestrator).toContain("| `load-steering` |");
    expect(orchestrator).toContain("Run the command the part names (copy it as given)");
    expect(orchestrator).toContain("| `notice` |");
    const ensembleProtocol = readFileSync(
      join(
        ENGINE,
        "aidlc-common",
        "protocols",
        "stage-protocol-ensemble.md",
      ),
      "utf-8",
    );
    expect(ensembleProtocol).toContain(
      'rules per `stage-protocol.md` § "For subagent stages" step 2',
    );
    expect(existsSync(join(ENGINE, "hooks", "aidlc-deliver-stage-rules.ts"))).toBe(true);
    const questionRendering = readFileSync(
      join(SHELL, "skills", "aidlc", "question-rendering.md"),
      "utf-8",
    );
    expect(questionRendering).toContain("numbered prose options in chat");
    expect(questionRendering).toContain("does not fire the trusted `UserPromptSubmit`");
    expect(questionRendering).toContain("matcher-free");
    expect(questionRendering).toContain("PreToolUse guard denies");
    expect(questionRendering).toContain("With no running workflow");
    expect(questionRendering).toContain("completed or unusable state");
    expect(questionRendering).toContain("start every question at `1`");
    expect(questionRendering).toMatch(/Use unordered\s+bullets/);
    expect(questionRendering).toMatch(/Visible `1`\s+maps/);
    const harnessData = JSON.parse(
      readFileSync(join(ENGINE, "tools", "data", "harness.json"), "utf-8"),
    ) as { name?: string };
    expect(harnessData.name).toBe("copilot");
  });

  test("6: doctor catches missing Copilot hook dependencies and root AGENTS.md", () => {
    const project = mkdtempSync(join(tmpdir(), "t248-copilot-doctor-"));
    try {
      cpSync(COPILOT_ROOT, project, { recursive: true });
      rmSync(join(project, ".aidlc", "hooks", "aidlc-state-transition-guard.ts"));
      rmSync(join(project, ".aidlc", "hooks", "aidlc-deliver-stage-rules.ts"));
      rmSync(join(project, ".aidlc", "hooks", "aidlc-plan-approval-guard.ts"));
      rmSync(join(project, ".aidlc", "hooks", "aidlc-review-freeze.ts"));
      rmSync(join(project, "AGENTS.md"));
      const result = spawnSync(
        process.execPath,
        [
          join(project, ".aidlc", "tools", "aidlc-utility.ts"),
          "doctor",
          "--verbose",
          "--project-dir",
          project,
        ],
        {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          cwd: project,
          encoding: "utf-8",
          env: {
            ...process.env,
            AIDLC_INSTALL_ROOT: join(project, ".doctor-install"),
            AIDLC_HARNESS_DIR: ".aidlc",
            AIDLC_HARNESS_NAME: "copilot",
            COPILOT_HOME: join(project, ".copilot-home"),
          },
        },
      );
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain("fail  aidlc-state-transition-guard.ts present");
      expect(output).toContain("fail  aidlc-deliver-stage-rules.ts present");
      expect(output).toContain("fail  aidlc-plan-approval-guard.ts present");
      expect(output).toContain("fail  aidlc-review-freeze.ts present");
      expect(output).toContain("fail  AGENTS.md present (onboarding + method imports)");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("7: doctor parses real JSONC trust config and fails malformed existing config", () => {
    const project = mkdtempSync(join(tmpdir(), "t248-copilot-jsonc-"));
    try {
      cpSync(COPILOT_ROOT, project, { recursive: true });
      const copilotHome = join(project, ".copilot-home");
      mkdirSync(copilotHome, { recursive: true });
      const configPath = join(copilotHome, "config.json");
      const runDoctor = () =>
        spawnSync(
          process.execPath,
          [
            join(project, ".aidlc", "tools", "aidlc-utility.ts"),
            "doctor",
            "--verbose",
            "--project-dir",
            project,
          ],
          {
            timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
            cwd: project,
            encoding: "utf-8",
            env: {
              ...process.env,
              AIDLC_INSTALL_ROOT: join(project, ".doctor-install"),
              AIDLC_HARNESS_DIR: ".aidlc",
              AIDLC_HARNESS_NAME: "copilot",
              COPILOT_HOME: copilotHome,
            },
          },
        );

      writeFileSync(
        configPath,
        `{
  // Copilot writes JSONC, not strict JSON.
  "trustedFolders": [
    ${JSON.stringify(project)}, // inline comments are valid
  ],
}
`,
      );
      const valid = runDoctor();
      expect(valid.status).toBe(0);
      expect(`${valid.stdout}${valid.stderr}`).toContain(
        "ok    project folder in ~/.copilot/config.json trustedFolders",
      );

      // The fix names the file doctor read (COPILOT_HOME here) and quotes the
      // folder as JSON, so pasting it keeps a Windows path's backslashes valid.
      writeFileSync(configPath, '{ "trustedFolders": [] }\n');
      const untrusted = runDoctor();
      expect(`${untrusted.stdout}${untrusted.stderr}`).toContain(
        `choose "Yes, and remember this folder for future sessions", or add ${JSON.stringify(project)} to trustedFolders in ${configPath} yourself`,
      );

      writeFileSync(configPath, '{ "trustedFolders": [\n');
      const malformed = runDoctor();
      expect(malformed.status).not.toBe(0);
      expect(`${malformed.stdout}${malformed.stderr}`).toContain(
        "fail  could not parse ~/.copilot/config.json",
      );
      expect(`${malformed.stdout}${malformed.stderr}`).toContain(
        `fix: repair ${configPath} as valid JSONC, then re-run doctor`,
      );
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("8: doctor reads folder trust from the Copilot CLI's own home, where a trusted parent counts", () => {
    const root = mkdtempSync(join(tmpdir(), "t248-copilot-home-"));
    try {
      const work = join(root, "work");
      const project = join(work, "app");
      cpSync(COPILOT_ROOT, project, { recursive: true });
      const home = join(root, "home");
      mkdirSync(join(home, ".copilot"), { recursive: true });
      const configPath = join(home, ".copilot", "config.json");
      // A Windows desktop process carries USERPROFILE and no HOME; elsewhere
      // the CLI's home is HOME. No COPILOT_HOME, so the home decides.
      const { HOME: _home, COPILOT_HOME: _copilotHome, ...inherited } = process.env;
      const homeEnv = process.platform === "win32" ? { USERPROFILE: home } : { HOME: home };
      const runDoctor = () => {
        const result = spawnSync(
          process.execPath,
          [
            join(project, ".aidlc", "tools", "aidlc-utility.ts"),
            "doctor",
            "--verbose",
            "--project-dir",
            project,
          ],
          {
            timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
            cwd: project,
            encoding: "utf-8",
            env: {
              ...inherited,
              ...homeEnv,
              AIDLC_INSTALL_ROOT: join(root, ".doctor-install"),
              AIDLC_HARNESS_DIR: ".aidlc",
              AIDLC_HARNESS_NAME: "copilot",
            },
          },
        );
        return `${result.stdout}${result.stderr}`;
      };

      // Not trusted is a warning, not a failure: VS Code never reads this list
      // and the interactive CLI asks first.
      writeFileSync(configPath, '{ "trustedFolders": [] }\n');
      const untrusted = runDoctor();
      expect(untrusted).toContain("warn  Copilot CLI has not trusted this folder");
      expect(untrusted).not.toContain("project folder in ~/.copilot/config.json trustedFolders");
      expect(untrusted).toContain(
        `choose "Yes, and remember this folder for future sessions", or add ${JSON.stringify(project)} to trustedFolders in ${configPath} yourself`,
      );

      // VS Code hands Windows paths over as c:\..., and the CLI matches
      // case-insensitively there, so the parent is recorded in that spelling.
      const parent = process.platform === "win32"
        ? `${work[0].toLowerCase()}${work.slice(1)}`.replaceAll("\\", "/")
        : work;
      writeFileSync(configPath, JSON.stringify({ trustedFolders: [parent] }));
      expect(runDoctor()).toContain(
        "ok    project folder in ~/.copilot/config.json trustedFolders",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("9: generated runners are typed-only; the orchestrator and session skills are not", () => {
    const runners: string[] = [];
    for (const name of readdirSync(join(SHELL, "skills")).sort()) {
      const path = join(SHELL, "skills", name, "SKILL.md");
      if (!existsSync(path)) continue;
      const fm = readFileSync(path, "utf-8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
      const typedOnly = /^disable-model-invocation: true$/m.test(fm);
      if (/^generated-by: aidlc-runner-gen$/m.test(fm)) {
        runners.push(name);
        expect(typedOnly, name).toBe(true);
        expect(fm, name).toMatch(/^user-invocable: true$/m);
      } else {
        expect(typedOnly, name).toBe(false);
      }
    }
    expect(runners).toContain("aidlc-bugfix");
    expect(runners).toContain("aidlc-code-generation");
    expect(runners).toContain("aidlc-init");
    for (const name of ["aidlc", "aidlc-knowledge", "aidlc-session-cost", "aidlc-replay", "aidlc-outcomes-pack"]) {
      expect(existsSync(join(SHELL, "skills", name, "SKILL.md")), name).toBe(true);
      expect(runners, name).not.toContain(name);
    }
    // Runners regenerated in an install (plugin sync) read the flag from here.
    const harnessData = JSON.parse(
      readFileSync(join(ENGINE, "tools", "data", "harness.json"), "utf-8"),
    ) as { runnerFrontmatterAdditions?: string[] };
    expect(harnessData.runnerFrontmatterAdditions).toEqual(["disable-model-invocation: true"]);
    // A headless `copilot -p` run hands a typed runner line to the agent as text.
    expect(readFileSync(join(COPILOT_ROOT, "AGENTS.md"), "utf-8")).toContain(
      "when a message starts with `/<name>` and `.github/skills/<name>/SKILL.md` exists, the person typed that skill",
    );
  });

  test("10: no shipped Copilot line tells a person to set GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS", () => {
    // Measured live on Copilot CLI 1.0.74 (the floor) and 1.0.96: a headless
    // `copilot -p` run in a trusted folder runs the hooks with no variable, and
    // GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=1 does nothing in either case.
    const naming = [...walk(COPILOT_ROOT)]
      .filter((file) => readFileSync(file, "utf-8").includes("GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS"))
      .map((file) => relative(COPILOT_ROOT, file).split(sep).join("/"));
    expect(naming).toEqual([]);
    // Where a headless run's hooks did not run, the agent gives the step that works: Copilot CLI marks a
    // `copilot -p` run's commands as it marks an interactive one's, so the CLI's one line tells them to remember.
    const activation = (JSON.parse(readFileSync(join(ENGINE, "tools", "data", "harness.json"), "utf-8")) as {
      hookActivation: { agentStepInHost?: { env: string[]; text: string } };
    }).hookActivation;
    expect(activation.agentStepInHost?.env).toEqual(["COPILOT_CLI"]);
    expect(activation.agentStepInHost?.text).toContain(
      '"Quit Copilot if it is open, start copilot in this folder and trust the folder when it asks (choose to ' +
        'remember it if you use copilot -p here). Then type <entry> to carry on, or run your copilot -p command again."',
    );
  });

  // Copilot CLI on Windows asks about a command that holds an unquoted
  // `--option=value` argument one command at a time, with no choice to stop
  // asking; with the argument in double quotes it offers "don't ask again".
  // Bun reads the double-quoted argument as the bare one in every shell
  // Copilot runs; single quotes reach Bun whole in cmd.
  test("11: the commands Copilot's tree gives its agent write the config argument in double quotes; its hook file keeps it bare", () => {
    const written: string[] = [];
    const bare: string[] = [];
    const files = [...walk(COPILOT_ROOT)].filter((file) => !/\.(?:ts|json|toml|hook)$/.test(file));
    for (const file of files) {
      const text = readFileSync(file, "utf-8");
      // A launch that opens a double-quoted string (a JSON example's value) keeps the bare word, so the example stays JSON.
      for (const match of text.matchAll(/(?<!")bun ("?)--config=[^\s"]*aidlc-bunfig\.toml/g)) {
        (match[1] === '"' ? written : bare).push(`${relative(COPILOT_ROOT, file).split(sep).join("/")}: ${match[0]}`);
      }
    }
    expect(bare).toEqual([]);
    expect(written.length).toBeGreaterThan(100);
    for (const file of ["AGENTS.md", join(".aidlc", "bin", "aidlc-engine"), join(".github", "skills", "aidlc", "SKILL.md")]) {
      expect(readFileSync(join(COPILOT_ROOT, file), "utf-8"), file).toContain('bun "--config=.aidlc/tools/aidlc-bunfig.toml" --no-env-file ');
    }
    expect(readFileSync(join(ENGINE, "knowledge", "aidlc-shared", "worktree-info-schema.md"), "utf-8")).toContain(
      `"restore_hint": "${withCopyLaunchOptions("bun .aidlc/tools/aidlc-worktree.ts restore")} `,
    );
    const wiring = JSON.parse(readFileSync(join(SHELL, "hooks", "aidlc.json"), "utf-8")) as {
      hooks: Record<string, Array<{ bash: string; powershell: string }>>;
    };
    for (const entry of Object.values(wiring.hooks).flat()) {
      for (const command of [entry.bash, entry.powershell]) {
        expect(command).toStartWith(withCopyLaunchOptions("bun .aidlc/hooks/aidlc-copilot-adapter.ts"));
      }
    }
  });

  test("12: Copilot's copy tree's tools load, and its launcher is the file the adapter checks", () => {
    // From a folder of its own (left for the run's temporary folder), so nothing is written into the tree.
    const r = spawnSync("bun", [join(ENGINE, "tools", "aidlc.ts"), "--version"], {
      encoding: "utf-8",
      cwd: mkdtempSync(join(tmpdir(), "t248-copilot-load-")),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const runtime = readFileSync(join(ENGINE, "tools", "aidlc-runtime-paths.ts"), "utf-8");
    const invoke = /^const PROJECTED_INVOKE = (".*");$/m.exec(runtime)?.[1];
    expect(invoke).toBeDefined();
    expect(JSON.parse(invoke as string)).toBe(withCopyLaunchOptions("bun .aidlc/tools/aidlc.ts", "copilot"));
    expect(readFileSync(join(ENGINE, "bin", "aidlc-engine"), "utf-8")).toBe(
      `#!/bin/sh\nexport AIDLC_ENGINE_LAUNCHER="$0"\nexec ${JSON.parse(invoke as string)} engine "$@"\n`,
    );
  });
});
