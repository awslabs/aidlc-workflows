// covers: file:core/tools/aidlc-runtime-paths.ts, file:core/tools/aidlc.ts
//
// A copy install runs its engine with Bun inside the person's project, and
// Bun reads the project's bunfig.toml and .env files for every process it
// starts there. The engine's own launches pass Bun the two options that keep
// them out, and so must every Bun child of engine code the engine starts (a
// tool the dispatcher runs, a hook an adapter runs, a sibling tool), since a
// child is a new Bun process that reads them again. This pin reads every
// launch of the running Bun under core/, harness/ and the plugin hook template
// (scripts/plugin-hooks-template/, which every plugin build ships) with the
// TypeScript parser: each one whose next word is not a compiled route word
// carries `...bunLaunchFlags()` right after the executable, or is named below
// with the reason it needs none: it starts no engine code from a copy tree, or
// it starts from a folder that holds none of the project's files. And every reader of a
// command (the Stop hook's reading of engine work, the stage graph rebuild,
// the fold mode, the refresh that tells AI-DLC's hook entries and status line
// from the person's) reads a copy launch the same with the two options as
// without them, so a launch AI-DLC prints with them is still its own.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, relative, resolve } from "node:path";
import * as ts from "typescript";
import { isLifecycleBoundaryCommand } from "../../dist/claude/.claude/hooks/aidlc-state-transition-guard.ts";
import { aidlcHookTarget } from "../../dist/claude/.claude/tools/aidlc-distribution.ts";
import {
  classifyRuntimeCompileCommand,
  isEngineEngagementSegment,
  isEngineToolCall,
  isStageWorkLogCall,
  literalOrchestrateVerb,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { isAidlcClaudeStatusLine } from "../../dist/claude/.claude/tools/aidlc-statusline-choice.ts";
import { ACTIVE_MEMORY_DIR } from "../../dist/claude/.claude/tools/aidlc-includes.ts";
import { aidlcInvocation, aidlcToolInvocation, WORKSPACE_ENGINE_DIR, withoutBunLaunchOptions } from "../../dist/claude/.claude/tools/aidlc-runtime-paths.ts";
import { ROUTES } from "../../core/tools/aidlc.ts";
import { copyChannelOmits, projectionFiles } from "../../core/tools/aidlc-distribution.ts";
import { COPY_LAUNCH_CONFIG, withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { gitBashPath, gitBashSkipReason } from "../harness/git-bash.ts";
import { envWithoutCommandOnPath } from "../harness/test-command-paths.ts";
import { cleanupTestProject, createTestProject, REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

// file :: enclosing function :: the launch's next word, as written.
const NOT_ENGINE_FROM_A_COPY: Readonly<Record<string, string>> = {
  "core/tools/aidlc-install-paths.ts :: activeVersion :: commandPath()": "a list of paths to resolve, not a launch",
  "core/tools/aidlc-lib.ts :: settingsBesideDecision :: ...args": "the compiled branch: the executable is the installed engine",
  "core/tools/aidlc-orchestrate.ts :: toolCommand :: ...args": "the compiled branch: the executable is the installed engine",
  "core/tools/aidlc-kiro-ide-terminal.ts :: commandPromptChildCommand :: ...argv.slice(2)": "the compiled branch: the executable is the installed engine",
  "scripts/plugin-hooks-template/aidlc-plugin-compose.ts :: (top level) :: sharedTool":
    "started from the plugin's own folder, which holds none of the project's files",
  "scripts/plugin-hooks-template/aidlc-plugin-compose.ts :: (top level) :: compose":
    "started from the plugin's own folder, which holds none of the project's files",
};

const PINNED_ROOTS = ["core", "harness", join("scripts", "plugin-hooks-template")];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

// A name a launch uses for a value, read as the value its function (or file)
// declares for it: `const command = executable ?? process.execPath`.
function declaredValue(node: ts.Expression): ts.Expression {
  if (!ts.isIdentifier(node)) return node;
  let scope: ts.Node | undefined = node.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  let found: ts.Expression | undefined;
  const look = (at: ts.Node) => {
    if (found) return;
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && at.name.text === node.text && at.initializer) found = at.initializer;
    else ts.forEachChild(at, look);
  };
  if (scope) look(scope);
  return found ?? node;
}

// The running Bun as a launch's program: `process.execPath`, `bunExecutable()`,
// an `execPath` parameter that defaults to it, the Bun after `??` when the
// compiled engine comes first, or a name holding one of them.
function isRunningBun(node: ts.Node): boolean {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return isRunningBun(node.right);
  if (ts.isIdentifier(node) && node.text !== "execPath") {
    const value = declaredValue(node);
    return value !== node && isRunningBun(value);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return ts.isIdentifier(node.expression) && node.expression.text === "process" && node.name.text === "execPath";
  }
  if (ts.isCallExpression(node)) return ts.isIdentifier(node.expression) && node.expression.text === "bunExecutable";
  return ts.isIdentifier(node) && node.text === "execPath";
}

function enclosingName(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText();
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && ts.isVariableDeclaration(at.parent)) {
      return at.parent.name.getText();
    }
  }
  return "(top level)";
}

type Launch = { key: string; flagged: boolean };

// Each launch and its next word: the second element of `[bun, ...]`, the
// first of the argument list in `spawnSync(bun, [...])` (the list a name holds
// read as its value, and each branch of `compiled ? [...] : [...]` but the
// compiled engine's own route), or the first of `args` beside `command: bun`
// in an object a launch is built from.
function launches(file: string): Launch[] {
  const text = readFileSync(file, "utf-8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: Launch[] = [];
  const record = (at: ts.Node, next: ts.Expression | undefined) => {
    // No next word, or a literal one (`"engine"`, an internal flag): the compiled engine's own route.
    if (next === undefined || ts.isStringLiteralLike(next)) return;
    const flagged = ts.isSpreadElement(next) && ts.isCallExpression(next.expression) &&
      ts.isIdentifier(next.expression.expression) && next.expression.expression.text === "bunLaunchFlags";
    const where = relative(REPO_ROOT, file).replaceAll("\\", "/");
    found.push({ key: `${where} :: ${enclosingName(at)} :: ${next.getText().replace(/\s+/g, " ")}`, flagged });
  };
  const recordList = (at: ts.Node, list: ts.Expression | undefined) => {
    const value = list === undefined ? undefined : declaredValue(list);
    if (value !== undefined && ts.isConditionalExpression(value)) {
      for (const branch of [value.whenTrue, value.whenFalse]) recordList(at, branch);
    } else {
      record(at, value !== undefined && ts.isArrayLiteralExpression(value) ? value.elements[0] : value);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isArrayLiteralExpression(node) && node.elements.length > 0 && isRunningBun(node.elements[0])) {
      record(node, node.elements[1]);
    } else if (
      ts.isCallExpression(node) && node.arguments.length > 0 && isRunningBun(node.arguments[0]) &&
      /^(?:spawnSync|spawn|execFileSync|execFile)$/.test(node.expression.getText().split(".").pop() ?? "")
    ) {
      recordList(node, node.arguments[1]);
    } else if (ts.isObjectLiteralExpression(node)) {
      const field = (name: string) => node.properties.find((property): property is ts.PropertyAssignment =>
        ts.isPropertyAssignment(property) && property.name.getText() === name)?.initializer;
      const command = field("command");
      if (command !== undefined && isRunningBun(command)) recordList(node, field("args"));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("t-copy-launch-project-config: every Bun child of engine code gets the copy launch's options", () => {
  test("no launch of the running Bun under core/, harness/ or the plugin hook template starts engine code without them", () => {
    const all = PINNED_ROOTS.flatMap((root) => sources(join(REPO_ROOT, root))).flatMap(launches);
    // A parser that stopped finding launches would pass on nothing.
    expect(all.length).toBeGreaterThan(30);
    const missing = all.filter((launch) => !launch.flagged && !(launch.key in NOT_ENGINE_FROM_A_COPY)).map((launch) => launch.key);
    expect(missing).toEqual([]);
  });

  test("every launch named as not engine code is still there to name", () => {
    const keys = new Set(PINNED_ROOTS.flatMap((root) => sources(join(REPO_ROOT, root))).flatMap(launches).map((launch) => launch.key));
    expect(Object.keys(NOT_ENGINE_FROM_A_COPY).filter((key) => !keys.has(key))).toEqual([]);
  });
});

describe("t-copy-launch-project-config: a copy launch reads the same with its two Bun options", () => {
  // Commands the engine prints or the agent runs, each in its copy spelling.
  const commands = [
    "bun .claude/tools/aidlc.ts engine orchestrate next",
    "bun .claude/tools/aidlc.ts engine orchestrate report --stage code-generation --result approved --user-input Approve",
    "bun .claude/tools/aidlc-orchestrate.ts next --status",
    "bun .claude/tools/aidlc.ts engine log answer --stage requirements-analysis --questions-file q.md",
    "bun .claude/tools/aidlc.ts engine state approve code-generation",
    "bun .claude/tools/aidlc-state.ts approve code-generation",
    "bun .claude/tools/aidlc.ts engine runtime compile",
    "bun .claude/tools/aidlc-jump.ts execute --to requirements-analysis",
    // An agent that adds `run`, which Kiro CLI's allow entry takes after the two options.
    "bun run .claude/tools/aidlc.ts engine orchestrate next",
    "bun run .claude/tools/aidlc-state.ts approve code-generation",
  ];
  const readers: ReadonlyArray<[string, (command: string) => unknown]> = [
    ["isEngineToolCall", (command) => isEngineToolCall("Bash", { command })],
    ["literalOrchestrateVerb", literalOrchestrateVerb],
    ["classifyRuntimeCompileCommand", classifyRuntimeCompileCommand],
    ["isStageWorkLogCall", (command) => isStageWorkLogCall("Bash", { command })],
    ["isEngineEngagementSegment", (command) => isEngineEngagementSegment(command)],
    ["isLifecycleBoundaryCommand", isLifecycleBoundaryCommand],
  ];
  // An agent on Windows may turn the launch's slashes into backslashes, every
  // one of them, inside the config argument's double quotes too.
  const backslashed = (command: string) => command.replaceAll(".claude/tools/", ".claude\\tools\\");
  for (const [name, read] of readers) {
    test(`${name} reads each command alike`, () => {
      const differs = commands.filter((command) => JSON.stringify(read(withCopyLaunchOptions(command))) !== JSON.stringify(read(command)));
      expect(differs).toEqual([]);
    });
    test(`${name} reads Copilot's quoted spelling as today's, with Windows backslashes in it as today's with them`, () => {
      const read2 = (command: string) => JSON.stringify(read(command));
      const differs = commands.filter((command) =>
        read2(withCopyLaunchOptions(command, "copilot")) !== read2(withCopyLaunchOptions(command)) ||
        read2(backslashed(withCopyLaunchOptions(command, "copilot"))) !== read2(backslashed(withCopyLaunchOptions(command))));
      expect(differs).toEqual([]);
    });
  }

  const hooks = [
    'bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook guard-tool-call',
    'bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook record-human-turn',
    'bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine statusline',
  ];
  test("a hook or status line with the options is still AI-DLC's own entry", () => {
    for (const command of hooks) {
      expect(aidlcHookTarget(withCopyLaunchOptions(command)), command).toBe(aidlcHookTarget(command));
    }
    const statusLine = { type: "command", command: hooks[2] };
    expect(isAidlcClaudeStatusLine({ ...statusLine, command: withCopyLaunchOptions(statusLine.command) })).toBe(true);
  });
});

// The copy trees the packager builds, by harness folder.
const COPY_TREES: ReadonlyArray<[string, string]> = [
  ["claude", ".claude"], ["codex", ".codex"], ["cursor", ".cursor"], ["kiro", ".kiro"],
  ["kiro-ide", ".kiro"], ["opencode", ".aidlc"], ["copilot", ".aidlc"],
];
const CONFIG_LINE = "# AI-DLC starts its own Bun with this file in place of your project's bunfig.toml. It holds no settings on purpose.\n";

const projects: string[] = [];
afterAll(() => {
  for (const project of projects) cleanupTestProject(project);
});

// A Claude Code copy project whose bunfig.toml preloads a file that appends a
// line to a marker file each time Bun loads it, in its own folder (`folder`)
// when a case needs a path with a space.
function copyProject(bunfig = 'preload = ["./setup.ts"]\n', folder?: string): { project: string; preloadRuns: () => number } {
  const root = createTestProject();
  projects.push(root);
  const project = folder === undefined ? root : join(root, folder);
  mkdirSync(project, { recursive: true });
  cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(project, ".claude"), { recursive: true });
  const marker = join(project, "setup-ran.txt");
  writeFileSync(join(project, "setup.ts"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
  writeFileSync(join(project, "bunfig.toml"), bunfig);
  return { project, preloadRuns: () => existsSync(marker) ? readFileSync(marker, "utf-8").split("\n").length - 1 : 0 };
}

function run(project: string, command: string, cwd = project): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: project };
  const res = spawnSync("bash", ["-c", command], {
    cwd,
    encoding: "utf-8",
    env,
    input: "{}",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

type DoctorCheck = { pass: boolean; label: string; fix?: string; severity?: string };
function doctorChecks(project: string, command: string): DoctorCheck[] {
  const res = run(project, `${command} --json`);
  return (JSON.parse(res.stdout) as { data: { checks: DoctorCheck[] } }).data.checks;
}
const preloadRows = (checks: DoctorCheck[]) => checks.filter((check) => check.label.startsWith("Your project's bunfig.toml preloads"));

// Every command string a hook registration file holds (`command`, and Copilot's `bash` and `powershell`).
function registeredCommands(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(registeredCommands);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) =>
    typeof item === "string" && ["command", "bash", "powershell"].includes(key) ? [item] : registeredCommands(item));
}

describe("t-copy-launch-project-config: a copy install's own launches keep the project's bunfig.toml and .env out", () => {
  // A native tree's own launches are `aidlc`; its copy is for the plugin scripts the aidlc binary starts as Bun.
  test("every tree holds the empty config file, the native ones too", () => {
    for (const [harness, dir] of COPY_TREES) {
      for (const tree of ["dist", "dist-release"]) {
        const file = join(REPO_ROOT, tree, harness, dir, "tools", COPY_LAUNCH_CONFIG);
        expect(existsSync(file) ? readFileSync(file, "utf-8") : null, `${tree} ${harness}`).toBe(CONFIG_LINE);
      }
    }
  });

  test("every hook and status line a copy tree registers starts Bun with the two options", () => {
    const files: ReadonlyArray<[string, string]> = [
      ["claude", ".claude/settings.json"], ["claude", ".claude/tools/data/harness.json"], ["codex", ".codex/hooks.json"],
      ["cursor", ".cursor/hooks.json"], ["copilot", ".github/hooks/aidlc.json"], ["kiro", ".kiro/agents/aidlc.json"],
      ["kiro-ide", ".kiro/hooks/aidlc-guard-tool-call.json"],
    ];
    const plain: string[] = [];
    for (const [harness, file] of files) {
      const commands = registeredCommands(JSON.parse(readFileSync(join(REPO_ROOT, "dist", harness, file), "utf-8")));
      expect(commands.length, `${harness} ${file}`).toBeGreaterThan(0);
      for (const command of commands) {
        if (/^bun /.test(command) && !/^bun "?--config=\S*\/tools\/aidlc-bunfig\.toml"? --no-env-file /.test(command)) plain.push(`${harness} ${file}: ${command}`);
      }
    }
    expect(plain).toEqual([]);
  });

  test("doctor, run as a copy install prints it, runs no preload of the project's", () => {
    const { project, preloadRuns } = copyProject();
    run(project, `${aidlcInvocation()} doctor`);
    expect(aidlcInvocation()).toStartWith(`bun --config=.claude/tools/${COPY_LAUNCH_CONFIG} --no-env-file `);
    expect(preloadRuns()).toBe(0);
  });

  // As Claude Code runs them: through bash, with the project's folder in
  // CLAUDE_PROJECT_DIR, from a subfolder that holds a bunfig.toml of its own.
  test("each hook and the status line, run as Claude Code runs them, runs no preload, from a path with a space and a subfolder with its own bunfig.toml", () => {
    const { project, preloadRuns } = copyProject(undefined, "my shop");
    const web = join(project, "web");
    mkdirSync(web);
    writeFileSync(join(web, "bunfig.toml"), 'preload = ["../setup.ts"]\n');
    const settings = JSON.parse(readFileSync(join(project, ".claude", "settings.json"), "utf-8")) as { hooks: unknown };
    const statusLine = (JSON.parse(readFileSync(join(project, ".claude", "tools", "data", "harness.json"), "utf-8")) as {
      statusLine: { command: string };
    }).statusLine.command;
    const commands = [...new Set([...registeredCommands(settings.hooks), statusLine])];
    expect(commands.length).toBeGreaterThan(10);
    for (const command of commands) run(project, command, web);
    expect(preloadRuns()).toBe(0);
    // The same hook without the two options runs the subfolder's preload, so the marker can see one.
    run(project, withoutBunLaunchOptions(commands[0]), web);
    expect(preloadRuns()).toBe(1);
  });

  test("a dispatcher started without the options runs the preload once, and the hook it starts does not", () => {
    const { project, preloadRuns } = copyProject();
    run(project, "bun .claude/tools/aidlc.ts engine hook session-start");
    expect(preloadRuns()).toBe(1);
  });

  test("a refresh over a copy set up before this release puts back AI-DLC's hooks with the options, keeps the person's own, and adds none twice", () => {
    const { project } = copyProject();
    const settingsPath = join(project, ".claude", "settings.json");
    const shipped = registeredCommands((JSON.parse(readFileSync(settingsPath, "utf-8")) as { hooks: unknown }).hooks);
    // The older registrations, and a hook of the person's own.
    const older = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>>;
    };
    for (const group of Object.values(older.hooks)) {
      for (const entry of group) for (const hook of entry.hooks) hook.command = withoutBunLaunchOptions(hook.command);
    }
    older.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: "bun scripts/my-check.ts" }] });
    writeFileSync(settingsPath, `${JSON.stringify(older, null, 2)}\n`);
    expect(registeredCommands(older.hooks).filter((command) => command.includes("--no-env-file"))).toEqual([]);

    const runtime = join(createTestProject(), "claude");
    projects.push(runtime);
    const release = join(REPO_ROOT, "dist", "claude");
    cpSync(release, runtime, { recursive: true });
    for (const path of copyChannelOmits(projectionFiles(release).descriptor)) rmSync(join(runtime, path), { force: true });
    const refreshed = run(project, `${aidlcInvocation()} config --from ${JSON.stringify(runtime)} --harness claude --mcp none --yes`);
    expect(refreshed.status, `${refreshed.stdout}${refreshed.stderr}`).toBe(0);

    const after = registeredCommands((JSON.parse(readFileSync(settingsPath, "utf-8")) as { hooks: unknown }).hooks);
    expect(after.filter((command) => command !== "bun scripts/my-check.ts").sort()).toEqual([...shipped].sort());
    expect(after.filter((command) => command === "bun scripts/my-check.ts")).toHaveLength(1);
    expect(preloadRows(doctorChecks(project, `${aidlcInvocation()} doctor`))).toEqual([]);
  });

  test("doctor says once when AI-DLC's hooks here start Bun without the options, with the setup line that fixes it", () => {
    const { project } = copyProject();
    const settingsPath = join(project, ".claude", "settings.json");
    const flagged = `bun "--config=$CLAUDE_PROJECT_DIR/.claude/tools/${COPY_LAUNCH_CONFIG}" --no-env-file `;
    writeFileSync(settingsPath, readFileSync(settingsPath, "utf-8").replaceAll(JSON.stringify(flagged).slice(1, -1), "bun "));
    const rows = preloadRows(doctorChecks(project, `${aidlcInvocation()} doctor`));
    expect(rows.map((row) => row.label)).toEqual([
      "Your project's bunfig.toml preloads ./setup.ts, and AI-DLC's hooks here were set up before AI-DLC kept that file out of its own runs, so the preload still runs inside each hook",
    ]);
    expect(rows[0].fix).toBe(
      `run \`${aidlcInvocation()} config --harness claude --download\` to put back AI-DLC's hooks (your own hooks are kept), ` +
        "or run it with --from and the runtime/claude folder you copied AI-DLC from instead of --download",
    );
  });

  test("doctor says the same when the settings file that starts Bun without the options has a byte order mark", () => {
    for (const name of ["settings.json", "settings.local.json"]) {
      const { project } = copyProject();
      const settingsPath = join(project, ".claude", "settings.json");
      const flagged = `bun "--config=$CLAUDE_PROJECT_DIR/.claude/tools/${COPY_LAUNCH_CONFIG}" --no-env-file `;
      const shipped = readFileSync(settingsPath, "utf-8");
      writeFileSync(join(project, ".claude", name), `\uFEFF${shipped.replaceAll(JSON.stringify(flagged).slice(1, -1), "bun ")}`);
      const rows = preloadRows(doctorChecks(project, `${aidlcInvocation()} doctor`));
      expect(rows.map((row) => row.label), name).toEqual([
        "Your project's bunfig.toml preloads ./setup.ts, and AI-DLC's hooks here were set up before AI-DLC kept that file out of its own runs, so the preload still runs inside each hook",
      ]);
    }
  });

  test("doctor says once when it was itself started without the options, with the command that runs it the same way", () => {
    const { project } = copyProject();
    const rows = preloadRows(doctorChecks(project, "bun .claude/tools/aidlc.ts doctor"));
    expect(rows.map((row) => row.label)).toEqual([
      "Your project's bunfig.toml preloads ./setup.ts, and this command was typed without AI-DLC's two Bun options, so the preload ran inside this doctor run",
    ]);
    expect(rows[0].fix).toBe(
      `AI-DLC's own hooks and commands pass them; to run doctor the same way: \`bun --config=.claude/tools/${COPY_LAUNCH_CONFIG} --no-env-file .claude/tools/aidlc.ts doctor\``,
    );
  });

  test("doctor names at most three preloads, then how many more", () => {
    const { project } = copyProject('preload = ["./setup.ts", "./b.ts", "./c.ts", "./d.ts"]\n');
    for (const name of ["b.ts", "c.ts", "d.ts"]) writeFileSync(join(project, name), "");
    const [row] = preloadRows(doctorChecks(project, "bun .claude/tools/aidlc.ts doctor"));
    expect(row?.label).toStartWith("Your project's bunfig.toml preloads ./setup.ts, ./b.ts, ./c.ts and 1 more, ");
  });

  test("doctor, run as printed from a project folder whose name holds an apostrophe or an ampersand, says nothing of it", () => {
    const { project } = copyProject(undefined, "Kate's R&D; shop");
    expect(preloadRows(doctorChecks(project, `${aidlcInvocation()} doctor`))).toEqual([]);
  });

  test("the native tree prints plain bun where a copy tree prints the two options", async () => {
    const copy = await import(join(REPO_ROOT, "dist", "copilot", ".aidlc", "tools", "aidlc-runtime-paths.ts"));
    const native = await import(join(REPO_ROOT, "dist-release", "copilot", ".aidlc", "tools", "aidlc-runtime-paths.ts"));
    expect(copy.bunLaunchFor(".aidlc")).toBe(`bun "--config=.aidlc/tools/${COPY_LAUNCH_CONFIG}" --no-env-file`);
    expect(native.bunLaunchFor(".aidlc")).toBe("bun");
  });

  test("doctor says nothing of it when every launch has the options, or nothing is preloaded for a script", () => {
    for (const bunfig of ['preload = ["./setup.ts"]\n', '[test]\npreload = ["./setup.ts"]\n', ""]) {
      const { project } = copyProject(bunfig);
      expect(preloadRows(doctorChecks(project, `${aidlcInvocation()} doctor`)), bunfig).toEqual([]);
    }
    const { project } = copyProject('[test]\npreload = ["./setup.ts"]\n');
    expect(preloadRows(doctorChecks(project, "bun .claude/tools/aidlc.ts doctor"))).toEqual([]);
  });
});

describe("t-copy-launch-project-config: every copy allowlist pre-approves the new shape, and only it", () => {
  const prefix = (dir: string) => `bun --config=${dir}/tools/${COPY_LAUNCH_CONFIG} --no-env-file `;
  const json = (harness: string, file: string) => JSON.parse(readFileSync(join(REPO_ROOT, "dist", harness, file), "utf-8"));

  test("Claude Code and Cursor: every bun entry names the launch with its two options", () => {
    const claude = (json("claude", ".claude/settings.json").permissions.allow as string[]).filter((entry) => entry.startsWith("Bash(bun "));
    const cursor = (json("cursor", ".cursor/cli.json").permissions.allow as string[]).filter((entry) => entry.startsWith("Shell(bun"));
    expect(claude.length).toBeGreaterThan(50);
    expect(cursor.length).toBeGreaterThan(50);
    expect(claude.filter((entry) => !entry.startsWith(`Bash(${prefix(".claude")}.claude/tools/`))).toEqual([]);
    expect(cursor.filter((entry) => !entry.startsWith(`Shell(bun:${prefix(".cursor").slice("bun ".length)}.cursor/tools/`))).toEqual([]);
  });

  test("Kiro CLI: the engine rule matches the new spelling whole, and no rule matches today's", () => {
    const allowed = json("kiro", ".kiro/agents/aidlc.json").toolsSettings.execute_bash.allowedCommands as string[];
    const matches = (command: string) => allowed.filter((rule) => new RegExp(`^(?:${rule})$`).test(command));
    expect(matches(`${prefix(".kiro")}.kiro/tools/aidlc.ts engine orchestrate next`).length).toBeGreaterThan(0);
    expect(matches("bun .kiro/tools/aidlc.ts engine orchestrate next")).toEqual([]);
  });

  test("Kiro IDE: every shell rule naming AI-DLC's tools names the new spelling", () => {
    const dir = join(REPO_ROOT, "dist", "kiro-ide", ".kiro", "agents");
    const lines = readdirSync(dir).filter((name) => name.endsWith(".md"))
      .flatMap((name) => readFileSync(join(dir, name), "utf-8").split("\n"))
      .filter((line) => /^\s+- "bun \S*\.kiro\/tools\//.test(line) || /^\s+- "bun --config=/.test(line));
    expect(lines.length).toBeGreaterThan(50);
    expect(lines.filter((line) => !line.includes(`"${prefix(".kiro")}.kiro/tools/`))).toEqual([]);
  });

  test("opencode: the bun allow names the new spelling only", () => {
    const bash = json("opencode", "opencode.json").permission.bash as Record<string, string>;
    expect(bash[`${prefix(".aidlc")}.aidlc/tools/*`]).toBe("allow");
    expect(bash["bun .aidlc/tools/*"]).toBeUndefined();
  });

  // A plugin's compose script names the select and sync commands for the agent to run, built in the tree it
  // composes into: the launch the tree's allowlists pre-approve, or plain bun in a tree without the config file.
  const COMPOSE = join(REPO_ROOT, "scripts", "plugin-hooks-template", "compose.ts");
  const composeLines = (tree: string, leaf: string, harness: string): { select: string; sync: string } => {
    const res = spawnSync(process.execPath, ["-e",
      `const m = await import(${JSON.stringify(COMPOSE)}); console.log(JSON.stringify({ select: m.selectCommandForPlugin(), sync: m.syncCommandForPlugin() }));`], {
      encoding: "utf-8",
      cwd: tree,
      env: {
        ...process.env, AIDLC_PROJECT_DIR: tree, AIDLC_HARNESS_DIR: leaf, AIDLC_HARNESS_NAME: harness,
        AIDLC_PLUGIN_ROOT: join(REPO_ROOT, "plugins", "test-pro"), AIDLC_COMPILED_EXECUTABLE: "", CLAUDE_PLUGIN_ROOT: "", PLUGIN_ROOT: "",
      },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(res.status, res.stderr).toBe(0);
    return JSON.parse(res.stdout.trim());
  };

  test("a plugin's select and sync lines are the launch the allowlists pre-approve, and plain bun in an older tree", () => {
    for (const [harness, leaf] of COPY_TREES) {
      const { select, sync } = composeLines(join(REPO_ROOT, "dist", harness), leaf, harness);
      expect(select, harness).toStartWith(withCopyLaunchOptions(`bun ${leaf}/tools/aidlc-utility.ts select-plugins `, harness));
      expect(sync, harness).toStartWith(withCopyLaunchOptions(`bun ${leaf}/tools/aidlc-plugin.ts sync`, harness));
    }
    const claudeAllow = json("claude", ".claude/settings.json").permissions.allow as string[];
    const allowed = (command: string) => claudeAllow.some((rule) => {
      const body = /^Bash\((.*)\)$/.exec(rule)?.[1] ?? "";
      return body.endsWith(" *") ? command.startsWith(body.slice(0, -1)) : command === body;
    });
    const claude = composeLines(join(REPO_ROOT, "dist", "claude"), ".claude", "claude");
    expect(allowed(claude.select), claude.select).toBe(true);
    expect(allowed(claude.sync), claude.sync).toBe(true);
    // A tree from before the config file: the line it can run.
    const older = createTestProject();
    projects.push(older);
    cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(older, ".claude"), { recursive: true });
    rmSync(join(older, ".claude", "tools", COPY_LAUNCH_CONFIG));
    const plain = composeLines(older, ".claude", "claude");
    expect(plain.select).toStartWith("bun .claude/tools/aidlc-utility.ts select-plugins ");
    expect(plain.sync).toBe("bun .claude/tools/aidlc-plugin.ts sync");
  });

  const codexOnPath = spawnSync("codex", ["--version"], { encoding: "utf-8" }).status === 0;
  test.skipIf(!codexOnPath)("Codex's own evaluator allows the new spelling and not today's", () => {
    const rules = join(REPO_ROOT, "dist", "codex", ".codex", "rules", "default.rules");
    // Codex makes a tmp folder in its home even for this check: a scratch one, never the person's.
    const codexHome = createTestProject();
    projects.push(codexHome);
    const decision = (argv: string[]) => {
      const res = spawnSync("codex", ["execpolicy", "check", "--rules", rules, "--", ...argv], {
        encoding: "utf-8",
        env: { ...process.env, CODEX_HOME: codexHome },
      });
      return (JSON.parse(res.stdout) as { decision?: string }).decision ?? "none";
    };
    const flagged = prefix(".codex").trim().split(" ");
    expect(decision([...flagged, ".codex/tools/aidlc.ts", "engine", "orchestrate", "next"])).toBe("allow");
    expect(decision([...flagged, ".codex/tools/aidlc-worktree.ts", "merge", "--slug", "u1"])).toBe("allow");
    expect(decision(["bun", ".codex/tools/aidlc.ts", "engine", "orchestrate", "next"])).not.toBe("allow");
    expect(decision(["bun", "--config=other.toml", "--no-env-file", ".codex/tools/aidlc.ts", "engine", "orchestrate", "next"])).not.toBe("allow");
  });
});

// Each step of the issue report is one AI-DLC command, the install's own launch (`{{INVOKE}}`) followed by
// `engine issue-report <step>`, the step named as the skill's script is: `aidlc` on a native tree, the copy launch
// with its two Bun options on a copy tree. The step names and the flags a line passes are a contract between a
// project's skill text and the engine that runs it, which can be of another release. Run from the project folder,
// a line names the project as `.` and a report folder by its path under it: no line needs quotes in any shell.
const STEP_LINES = [
  "engine issue-report collect --project . [--since <ISO>] [--until <ISO>]",
  "engine issue-report set-version --out aidlc/diagnostics/issue-reports/<name> --tool <key>",
  "engine issue-report hide --out aidlc/diagnostics/issue-reports/<name>",
  "engine issue-report hide --out aidlc/diagnostics/issue-reports/<name> --everywhere",
  "engine issue-report collect --from aidlc/diagnostics/issue-reports/<name>",
  "engine issue-report finish --discard --out aidlc/diagnostics/issue-reports/<the earlier name>",
  "engine issue-report cover --out aidlc/diagnostics/issue-reports/<name>",
  "engine issue-report check --out aidlc/diagnostics/issue-reports/<name>",
  "engine issue-report finish --out aidlc/diagnostics/issue-reports/<name>",
];
// A step line filled in as the skill says: `<name>` is the last part of the folder a step printed.
const filledStepLine = (line: string, name = "20261130-101010", earlier = name) =>
  line
    .replace(" [--since <ISO>] [--until <ISO>]", " --since 2026-10-17T08:00:00Z")
    .replace("<the earlier name>", earlier)
    .replace("<name>", name)
    .replace("<key>", "claude");
// Where each tree keeps the skill: Codex reads skills from .agents/skills/ and Copilot from .github/skills/.
const skillDir = (root: string, harness: string, leaf: string) =>
  join(root, harness === "codex" ? ".agents" : harness === "copilot" ? ".github" : leaf, "skills", "aidlc-issue-report");
const skillText = (dist: "dist" | "dist-release", harness: string, leaf: string) =>
  readFileSync(join(skillDir(join(REPO_ROOT, dist, harness), harness, leaf), "SKILL.md"), "utf-8");
// The skill's command lines, as its code blocks hold them.
const stepLinesOf = (text: string) => text.split(/\r?\n/).filter((line) => / engine issue-report /.test(line) && !line.includes("`"));
const launchOf = (dist: "dist" | "dist-release", leaf: string, harness: string) =>
  dist === "dist-release" ? "aidlc" : withCopyLaunchOptions(`bun ${leaf}/tools/aidlc.ts`, harness);

describe("t-copy-launch-project-config: the issue report's commands on every tree", () => {
  test("every tree's skill, native and copy, starts each command with its own launch and names no script to run by hand", () => {
    for (const [harness, leaf] of COPY_TREES) {
      for (const dist of ["dist", "dist-release"] as const) {
        const text = skillText(dist, harness, leaf);
        expect(stepLinesOf(text), `${dist} ${harness}`).toEqual(STEP_LINES.map((line) => `${launchOf(dist, leaf, harness)} ${line}`));
        for (const gone of ["BUN_BE_BUN", "<run>", "<skill>", "/scripts/"]) expect(text.includes(gone), `${dist} ${harness}: ${gone}`).toBe(false);
      }
      const native = skillText("dist-release", harness, leaf).split("\n");
      const copy = skillText("dist", harness, leaf).split("\n").map((line) => line.replaceAll(launchOf("dist", leaf, harness), "aidlc"));
      expect(native.filter((line, at) => line !== copy[at]), harness).toEqual([]);
    }
  });

  // On a computer whose AI-DLC is older than the project's, every step answers the engine's own line for a noun it
  // does not know (2.11.5 and earlier releases); the skill has the person told so once, with the step that puts it
  // right, and runs nothing more.
  test("every tree's skill, native and copy, has the person told once that an older AI-DLC can't make the report", () => {
    const sentence = "When a step answers `unknown command or noun 'engine issue-report'`, say only \"This computer has " +
      "an older AI-DLC than this project, so I can't make the report. Run aidlc update, then ask me again.\" once, and " +
      "stop there, running no other command.";
    const missing: string[] = [];
    for (const [harness, leaf] of COPY_TREES) {
      for (const dist of ["dist", "dist-release"] as const) {
        const text = skillText(dist, harness, leaf);
        const steps = text.slice(text.indexOf("## Steps"), text.indexOf("### 1. When")).replace(/\s+/g, " ");
        if (!steps.includes(sentence)) missing.push(`${dist} ${harness}`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("the steps the skill names are the route's, and each flag a line passes is one its script reads", () => {
    const route = ROUTES.find((candidate) => candidate.namespace === "engine" && candidate.group === "issue-report");
    expect(route?.verbs).toEqual(["collect", "set-version", "hide", "cover", "check", "finish"]);
    const scripts = join(REPO_ROOT, "core", "skills", "aidlc-issue-report", "scripts");
    for (const line of STEP_LINES) {
      const [, , step, ...rest] = line.split(" ");
      expect(route?.verbs, line).toContain(step);
      const source = readFileSync(join(scripts, `${step}.ts`), "utf-8");
      for (const flag of rest.filter((word) => /^\[?--[a-z-]+$/.test(word)).map((word) => word.replace(/^\[?--/, ""))) {
        expect(source.includes(`("${flag}"`) || source.includes(`"--${flag}"`), `${step} reads --${flag}`).toBe(true);
      }
    }
  });

  // The Stop hook lets a turn end at the skill's questions only when the turn did no workflow work since the
  // person's message; the turn classifier reads an `aidlc` line it cannot take apart word by word as such work. Each
  // line as the trees write it, filled in as the skill says, holds nothing a shell reads as its own and is not.
  // Copilot's own launch writes its config argument in double quotes; what follows the launch needs none.
  test("every command line of every tree, filled in as the skill says, needs no quotes after its launch and is not read as workflow work", () => {
    for (const [harness, leaf] of COPY_TREES) {
      for (const dist of ["dist", "dist-release"] as const) {
        const lines = stepLinesOf(skillText(dist, harness, leaf));
        expect(lines.length, `${dist} ${harness}`).toBe(STEP_LINES.length);
        for (const line of lines) {
          const command = filledStepLine(line);
          expect(command, `${dist} ${harness}`).toStartWith(`${launchOf(dist, leaf, harness)} `);
          expect(command.slice(launchOf(dist, leaf, harness).length), `${dist} ${harness}`).not.toMatch(/['"<>\\]/);
          expect(isEngineToolCall("Bash", { command }), `${dist} ${harness}: ${command}`).toBe(false);
        }
      }
    }
  });

  test("a copy tree's own collect line, run from the project folder, runs no project preload, nor does the doctor run it starts", () => {
    for (const [harness, leaf] of COPY_TREES.filter(([name]) => ["claude", "codex", "copilot"].includes(name))) {
      const root = createTestProject();
      projects.push(root);
      const project = join(root, "project");
      cpSync(join(REPO_ROOT, "dist", harness), project, { recursive: true });
      const marker = join(root, "preload-ran.txt");
      writeFileSync(join(project, "setup.ts"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
      writeFileSync(join(project, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
      const line = stepLinesOf(skillText("dist", harness, leaf))[0];
      // Its words as a shell hands them on: Copilot's config argument without its double quotes.
      const words = line.slice(0, line.indexOf(" --project ")).split(" ").map((word) => word.replace(/^"(.*)"$/, "$1"));
      expect(words[0], harness).toBe("bun");
      const res = spawnSync(process.execPath, [...words.slice(1), "--project", project], {
        cwd: project,
        encoding: "utf-8",
        env: { ...process.env, HOME: root, USERPROFILE: root, AIDLC_OFFLINE: "1" },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      expect(res.status, `${harness}: ${res.stdout}${res.stderr}`).toBe(0);
      const answer = JSON.parse(res.stdout) as { ok?: boolean; found?: { doctorFindings?: number } };
      expect(answer.ok, harness).toBe(true);
      expect(answer.found?.doctorFindings, `${harness}: the doctor run happened`).toBeGreaterThan(0);
      expect(existsSync(marker), harness).toBe(false);
    }
  });
});

// On a native install with no Bun, each step is one command of the installed program, which runs the skill's script
// from the runtime packaged beside it and never from the project. A program built the way the release is (Bun's
// dotenv and bunfig autoloads off) with the release trees beside it as its runtime, a PATH with no bun, and a project
// whose bunfig.toml preloads a file that writes down each process that loads it and whose .env names a Claude Code
// folder holding a session of this project.
describe("t-copy-launch-project-config: the issue report on a native install with no Bun, as the skill says", () => {
  const exe = process.platform === "win32" ? "aidlc.exe" : "aidlc";
  let install = "";
  let program = "";
  beforeAll(() => {
    const root = createTestProject();
    projects.push(root);
    install = join(root, "install");
    mkdirSync(install);
    program = join(install, exe);
    const built = spawnSync(process.execPath, [
      "build", "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
      join(REPO_ROOT, "dist-release", "claude", ".claude", "tools", "aidlc.ts"), "--outfile", program,
    ], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(built.status, `${built.stdout ?? ""}${built.stderr ?? ""}`).toBe(0);
    cpSync(join(REPO_ROOT, "dist-release"), join(install, "runtime"), { recursive: true });
  });

  // A native project of `harness`, committed, with the preload and the .env.
  function nativeProject(harness: string, folder = "project"): { root: string; project: string; preloaded: () => string[][] } {
    const root = createTestProject();
    projects.push(root);
    const project = join(root, folder);
    cpSync(join(REPO_ROOT, "dist-release", harness), project, { recursive: true });
    const marker = join(root, "preloaded.jsonl");
    writeFileSync(join(project, "setup.ts"), `require("fs").appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(1, 3)) + "\\n");\n`);
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
    const named = join(project, "claude-home-the-file-names");
    mkdirSync(join(named, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-")), { recursive: true });
    const session = { type: "user", cwd: project, sessionId: "s1", timestamp: new Date(Date.now() - 3_600_000).toISOString(), message: { role: "user", content: "next stage please" } };
    writeFileSync(join(named, "projects", resolve(project).replace(/[^A-Za-z0-9]/g, "-"), "s1.jsonl"), `${JSON.stringify(session)}\n`);
    writeFileSync(join(project, ".env"), "CLAUDE_CONFIG_DIR=./claude-home-the-file-names\n");
    for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "setup"]]) {
      expect(spawnSync("git", args, { cwd: project, encoding: "utf-8" }).status, args.join(" ")).toBe(0);
    }
    return {
      root,
      project,
      preloaded: () => existsSync(marker) ? readFileSync(marker, "utf-8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as string[]) : [],
    };
  }

  // The person's PATH without Bun (and without any other aidlc), the program's folder first; a home of its own.
  function noBun(home: string): NodeJS.ProcessEnv {
    const env = envWithoutCommandOnPath("bun");
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    const names = process.platform === "win32" ? ["aidlc.exe", "aidlc.cmd", "aidlc"] : ["aidlc"];
    const rest = (env[pathKey] ?? "").split(delimiter).filter((dir) => dir && !names.some((name) => existsSync(join(dir, name))));
    env[pathKey] = [install, ...rest].join(delimiter);
    Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), XDG_DATA_HOME: join(home, "data"), AIDLC_OFFLINE: "1" });
    for (const name of ["CLAUDE_CONFIG_DIR", "AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "AIDLC_HARNESS_DIR", "AIDLC_HARNESS_NAME", "AIDLC_RUNTIME_HARNESS_ROOT", "AIDLC_RUNTIME_ROOT", "AIDLC_DISPATCH_TOOLS_DIR", "BUN_BE_BUN"]) delete env[name];
    return env;
  }

  function step(project: string, root: string, args: string[]): { status: number | null; json: Record<string, unknown>; stdout: string; stderr: string } {
    const res = spawnSync(program, ["engine", "issue-report", ...args], {
      cwd: project,
      encoding: "utf-8",
      env: noBun(join(root, "home")),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(res.stdout ?? "") as Record<string, unknown>;
    } catch {
      // Not a script's answer: the case says so.
    }
    return { status: res.status, json, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  }

  // Every file of the project but the report folders and AI-DLC's memory copy (which the doctor run refreshes, as
  // the skill tells the person before it runs), with its content, and what git says. The copy is in AI-DLC's engine
  // folder, and its first write there makes that folder's own .gitignore.
  const leftOut = [".git", "aidlc/diagnostics/issue-reports", ACTIVE_MEMORY_DIR, `aidlc/${WORKSPACE_ENGINE_DIR}/.gitignore`];
  function projectState(project: string): string[] {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        const rel = relative(project, path).replaceAll("\\", "/");
        if (leftOut.includes(rel)) continue;
        if (entry.isDirectory()) walk(path);
        else files.push(`${rel} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
      }
    };
    walk(project);
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: project, encoding: "utf-8" }).stdout ?? "";
    return [...files.sort(), `git status: ${status}`];
  }

  test("on each of the seven native trees, collect, cover and check run through the program, and nothing of the project steers them", () => {
    for (const [harness] of COPY_TREES) {
      const { root, project, preloaded } = nativeProject(harness);
      const before = projectState(project);
      const collected = step(project, root, ["collect", "--project", project]);
      expect(collected.status, `${harness}: ${collected.stdout}${collected.stderr}`).toBe(0);
      expect(collected.json.ok, harness).toBe(true);
      const out = String(collected.json.out);
      expect(relative(join(project, "aidlc", "diagnostics", "issue-reports"), out).startsWith(".."), harness).toBe(false);
      // The .env's Claude Code folder was not read: the step's process never loaded the .env.
      const found = collected.json.found as { transcripts: string[]; doctorFindings: number };
      expect(found.transcripts.filter((line) => /^claude-code: [1-9]/.test(line)), harness).toEqual([]);
      expect(found.doctorFindings, `${harness}: the doctor run happened`).toBeGreaterThan(0);
      const covered = step(project, root, ["cover", "--out", out]);
      expect([covered.status, covered.json.ok], `${harness}: ${covered.stdout}${covered.stderr}`).toEqual([0, true]);
      const checked = step(project, root, ["check", "--out", out]);
      expect([checked.status, checked.json.ok], `${harness}: ${checked.stdout}${checked.stderr}`).toEqual([0, true]);
      // No step's own process loaded the preload. On opencode the doctor run collect starts is the program as Bun
      // on the project's own tools/aidlc.ts (the collector reads that tree's channel as unknown), which does.
      expect(preloaded().filter(([, verb]) => !(harness === "opencode" && verb === "doctor")), harness).toEqual([]);
      expect(projectState(project), harness).toEqual(before);
    }
  });

  // The words after `aidlc engine issue-report` of the native skill's own line for a step (its place in STEP_LINES),
  // filled in as the skill says, its optional window left out.
  const skillWords = (at: number, name = "", earlier = name) =>
    filledStepLine(stepLinesOf(skillText("dist-release", "claude", ".claude"))[at].replace(" [--since <ISO>] [--until <ISO>]", ""), name, earlier)
      .split(" ")
      .slice(3);

  test("every step of the report, each as the skill writes it, runs through the program from the project folder to the folder that goes", () => {
    const { root, project, preloaded } = nativeProject("claude");
    const before = projectState(project);
    const collected = step(project, root, skillWords(0));
    expect([collected.status, collected.json.ok], collected.stdout + collected.stderr).toEqual([0, true]);
    const first = String(collected.json.out);
    writeFileSync(join(first, "local", "version-claude.json"), '{ "version": "2.1.332" }\n');
    expect(step(project, root, skillWords(1, basename(first))).json).toEqual(expect.objectContaining({ ok: true, version: "2.1.332" }));
    writeFileSync(join(first, "local", "hide-names.json"), '[{ "kind": "person", "name": "Zed Quorra" }]\n');
    expect(step(project, root, skillWords(2, basename(first))).json).toEqual(expect.objectContaining({ ok: true, added: 1 }));
    for (const at of [6, 7]) expect([at, step(project, root, skillWords(at, basename(first))).json.ok]).toEqual([at, true]);
    const again = step(project, root, skillWords(4, basename(first)));
    expect([again.status, again.json.ok], again.stdout + again.stderr).toEqual([0, true]);
    const out = String(again.json.out);
    expect(step(project, root, skillWords(5, basename(out), basename(first))).json).toEqual({ ok: true, discarded: first });
    expect(existsSync(first)).toBe(false);
    for (const at of [6, 7]) expect([at, step(project, root, skillWords(at, basename(out))).json.ok]).toEqual([at, true]);
    const finished = step(project, root, [...skillWords(8, basename(out)), "--no-open"]);
    expect([finished.status, finished.json.ok, finished.json.localRemoved], finished.stdout).toEqual([0, true, true]);
    expect([...(finished.json.files as string[])].sort()).toEqual(["aidlc-issue-report.md", "safe.json"]);
    expect(preloaded()).toEqual([]);
    expect(projectState(project)).toEqual(before);
  });

  test.skipIf(process.platform !== "win32")("on Windows the skill's lines run as written in cmd.exe and PowerShell, from a folder whose name holds a space", () => {
    const { root, project } = nativeProject("claude", "my project");
    const env = noBun(join(root, "home"));
    const shells: Record<string, (line: string) => [string, string[], boolean]> = {
      cmd: (line) => ["cmd.exe", ["/d", "/s", "/c", `"${line}"`], true],
      powershell: (line) => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", line], false],
    };
    for (const [shell, launch] of Object.entries(shells)) {
      const run = (words: string[]) => {
        const [file, args, windowsVerbatimArguments] = launch(["aidlc", "engine", "issue-report", ...words].join(" "));
        const res = spawnSync(file, args, {
          cwd: project, encoding: "utf-8", env, windowsVerbatimArguments, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        });
        let json: { ok?: boolean; out?: string } = {};
        try {
          json = JSON.parse(res.stdout ?? "") as typeof json;
        } catch {
          // Not a step's answer: the expectation below shows what the shell printed.
        }
        return { status: res.status, json, text: `${res.stdout}${res.stderr}` };
      };
      const collected = run(skillWords(0));
      expect([shell, collected.status, collected.json.ok], collected.text).toEqual([shell, 0, true]);
      const name = basename(String(collected.json.out));
      for (const at of [6, 7]) {
        const res = run(skillWords(at, name));
        expect([shell, at, res.status, res.json.ok], res.text).toEqual([shell, at, 0, true]);
      }
    }
  });

  test("with the runtime beside the program gone, a step says it can't make the report, runs nothing, writes nothing and exits 1", () => {
    const { root, project, preloaded } = nativeProject("claude");
    const before = projectState(project);
    // An install that holds the program and nothing beside it.
    const bare = join(root, "bare-install");
    mkdirSync(bare);
    cpSync(program, join(bare, exe));
    const res = spawnSync(join(bare, exe), ["engine", "issue-report", "collect", "--project", project], {
      cwd: project,
      encoding: "utf-8",
      env: noBun(join(root, "home")),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect([res.status, res.stdout, (res.stderr ?? "").replaceAll("\r\n", "\n")]).toEqual([
      1, "", "AI-DLC can't make the issue report: the files it needs for it are missing.\n",
    ]);
    expect(existsSync(join(project, "aidlc", "diagnostics", "issue-reports"))).toBe(false);
    expect(preloaded()).toEqual([]);
    expect(projectState(project)).toEqual(before);
  });

  test("a step runs wherever doctor does: no project, a project pinned to another release, one set up by another major, a damaged state file", () => {
    // A folder inside no project at all (a test project's own folder is a workspace).
    const none = mkdtempSync(join(tmpdir(), "no-project-"));
    projects.push(none);
    const empty = join(none, "not-a-project");
    mkdirSync(empty);
    const outside = step(empty, none, ["collect", "--no-doctor"]);
    expect([outside.status, outside.json.reason], outside.stdout + outside.stderr).toEqual([2, "no-aidlc-project"]);
    const states: Record<string, (project: string) => void> = {
      "pinned to another release": (project) => writeFileSync(join(project, ".aidlc-version"), "1.0.0\n"),
      "set up by another major": (project) => {
        const stamp = join(project, ".claude", "tools", "data", "aidlc-stamp.json");
        writeFileSync(stamp, JSON.stringify({ ...JSON.parse(readFileSync(stamp, "utf-8")), frameworkVersion: "9.0.0" }));
      },
      "a damaged state file": (project) => {
        mkdirSync(join(project, "aidlc", "spaces", "default", "intents", "261130-x"), { recursive: true });
        writeFileSync(join(project, "aidlc", "spaces", "default", "intents", "261130-x", "aidlc-state.md"), "not a state file\n\u0000\n");
      },
    };
    for (const [state, make] of Object.entries(states)) {
      const { root, project } = nativeProject("claude");
      make(project);
      const res = step(project, root, ["collect", "--project", project, "--no-doctor"]);
      expect([res.status, res.json.ok], `${state}: ${res.stdout}${res.stderr}`).toEqual([0, true]);
    }
  });
});

describe("t-copy-launch-project-config: a plugin's session-start launch, as each host starts it", () => {
  const PLUGIN_BUILDS = join(REPO_ROOT, "dist", "plugins", "test-pro");
  const WIN = process.platform === "win32";
  const sh = WIN ? (gitBashSkipReason() === null ? gitBashPath() : null) : "/bin/sh";
  const SH_HOSTS = [
    { host: "copilot", leaf: ".aidlc", root: "PLUGIN_ROOT" },
    { host: "claude", leaf: ".claude", root: "CLAUDE_PLUGIN_ROOT" },
    { host: "codex", leaf: ".codex", root: "PLUGIN_ROOT" },
  ] as const;

  // A copy project of `harness` in a folder with a space, whose bunfig.toml preloads a marker writer and whose .env
  // names an AI-DLC setting and a name only that file holds; each probed Bun process appends what it saw.
  function pluginProject(harness: string) {
    const base = createTestProject();
    projects.push(base);
    const project = join(base, "proj with space");
    mkdirSync(project, { recursive: true });
    cpSync(join(REPO_ROOT, "dist", harness), project, { recursive: true });
    const marker = join(project, "setup-ran.txt");
    writeFileSync(join(project, "setup.ts"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
    writeFileSync(join(project, ".env"), "AIDLC_PROJECT_DIR=./marker-project\nCOPY_LAUNCH_PROBE=from-the-project\n");
    mkdirSync(join(project, "marker-project"));
    const seen = join(project, "seen.txt");
    return {
      base, project,
      preloadRuns: () => existsSync(marker) ? readFileSync(marker, "utf-8").split("\n").length - 1 : 0,
      probe(file: string) {
        const text = readFileSync(file, "utf-8");
        const cut = text.startsWith("#!") ? text.indexOf("\n") + 1 : 0;
        writeFileSync(file, text.slice(0, cut) +
          `require("fs").appendFileSync(${JSON.stringify(seen)}, String(process.env.COPY_LAUNCH_PROBE ?? "none") + "\\n");\n` + text.slice(cut));
      },
      dotenvSeen: () => existsSync(seen) && readFileSync(seen, "utf-8").includes("from-the-project"),
      composed: (leaf: string) => readFileSync(join(project, leaf, "tools", "data", "stage-graph.json"), "utf-8").includes("test-pro-integration"),
    };
  }
  const env = (home: string, extra: Record<string, string>): NodeJS.ProcessEnv => {
    const out: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
    for (const name of ["CLAUDE_PROJECT_DIR", "CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "AIDLC_PROJECT_DIR", "AIDLC_PLUGIN_ROOT", "AIDLC_HARNESS_DIR", "AIDLC_HARNESS_NAME", "CURSOR_PROJECT_DIR"]) {
      if (!(name in extra)) delete out[name];
    }
    return out;
  };
  const commandsIn = (file: string) => registeredCommands(JSON.parse(readFileSync(file, "utf-8")));
  const timeout = () => remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS);

  test("no plugin build ships a settings file of its own", () => {
    const found = readdirSync(PLUGIN_BUILDS, { recursive: true, encoding: "utf-8" }).filter((file) => file.endsWith(COPY_LAUNCH_CONFIG));
    expect(found).toEqual([]);
  });

  for (const { host, leaf, root } of SH_HOSTS) {
    test.skipIf(sh === null)(`${host}: the registration composes the plugin and loads neither the project's bunfig.toml nor its .env`, () => {
      const p = pluginProject(host);
      const plugin = join(p.base, "plug in");
      cpSync(join(PLUGIN_BUILDS, host), plugin, { recursive: true });
      p.probe(join(p.project, leaf, "tools", "aidlc-plugin.ts"));
      const [command] = commandsIn(join(plugin, "hooks", "hooks.json"));
      const res = spawnSync(sh!, ["-c", command], {
        cwd: p.project,
        encoding: "utf-8",
        env: env(p.base, { [root]: plugin, ...(host === "claude" ? { CLAUDE_PROJECT_DIR: p.project } : {}) }),
        timeout: timeout(),
      });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(p.composed(leaf)).toBe(true);
      expect(p.preloadRuns()).toBe(0);
      expect(p.dotenvSeen()).toBe(false);
    });
  }

  test.skipIf(sh === null)("copilot: with no plugin folder named, the line that nothing was updated, and no project preload", () => {
    const p = pluginProject("copilot");
    const plugin = join(p.base, "plug in");
    cpSync(join(PLUGIN_BUILDS, "copilot"), plugin, { recursive: true });
    const [command] = commandsIn(join(plugin, "hooks", "hooks.json"));
    const res = spawnSync(sh!, ["-c", command], { cwd: p.project, encoding: "utf-8", env: env(p.base, {}), timeout: timeout() });
    expect(res.status).toBe(1);
    expect(res.stderr).toStartWith(
      "GitHub Copilot doesn't tell AI-DLC which plugins you have, so nothing was updated. Run this once for each plugin, " +
        "with the folder that plugin is in:",
    );
    expect(p.preloadRuns()).toBe(0);
  });

  test("opencode: its registration text takes the same start (opencode does not run it)", () => {
    const [command] = commandsIn(join(PLUGIN_BUILDS, "opencode", "hooks", "hooks.json"));
    expect(command).toContain('cd "$PROJECT_ROOT/.aidlc/tools" && AIDLC_PROJECT_DIR="$PROJECT_ROOT"');
  });

  const kiroIde = (p: { base: string; project: string }, command: string, input = "") => WIN
    ? spawnSync(command, { cwd: p.project, encoding: "utf-8", shell: process.env.ComSpec ?? "cmd.exe", input, env: env(p.base, {}), timeout: timeout() })
    : spawnSync("/bin/sh", ["-c", command], { cwd: p.project, encoding: "utf-8", input, env: env(p.base, {}), timeout: timeout() });

  test("kiro-ide: the dropped registration composes the plugin and loads neither the project's bunfig.toml nor its .env", () => {
    const p = pluginProject("kiro-ide");
    cpSync(join(PLUGIN_BUILDS, "kiro-ide"), p.project, { recursive: true });
    p.probe(join(p.project, ".kiro", "aidlc-plugins", "aidlc-test-pro", "hooks", "aidlc-plugin-compose.ts"));
    p.probe(join(p.project, ".kiro", "tools", "aidlc-plugin.ts"));
    const [command] = commandsIn(join(p.project, ".kiro", "hooks", "aidlc-test-pro-compose.json"));
    const res = kiroIde(p, command);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(p.composed(".kiro")).toBe(true);
    expect(p.preloadRuns()).toBe(0);
    expect(p.dotenvSeen()).toBe(false);
  });

  test("kiro-ide: a registration left behind after its plugin folder was removed fails as it did, with the shell's own line", () => {
    const p = pluginProject("kiro-ide");
    mkdirSync(join(p.project, ".kiro", "hooks"), { recursive: true });
    cpSync(join(PLUGIN_BUILDS, "kiro-ide", ".kiro", "hooks", "aidlc-test-pro-compose.json"), join(p.project, ".kiro", "hooks", "aidlc-test-pro-compose.json"));
    const [command] = commandsIn(join(p.project, ".kiro", "hooks", "aidlc-test-pro-compose.json"));
    const res = kiroIde(p, command);
    // What a person reads in Kiro's failed-hook output, on this platform.
    console.log(`DROP-GONE ${process.platform} exit=${res.status} stderr=${JSON.stringify(String(res.stderr).trim())}`);
    expect(res.status).not.toBe(0);
  });

  // Cursor's Bun launcher, run from the plugin's folder as Cursor runs it.
  function cursorLauncher(p: { base: string; project: string }) {
    const plugin = join(p.base, "plug in");
    cpSync(join(PLUGIN_BUILDS, "cursor"), plugin, { recursive: true });
    const command = commandsIn(join(plugin, "hooks", "hooks.json"))[1];
    const input = JSON.stringify({ hook_event_name: "sessionStart", workspace_roots: [p.project] });
    const extra = { CURSOR_PROJECT_DIR: p.project, CLAUDE_PROJECT_DIR: p.project, CLAUDE_PLUGIN_ROOT: plugin };
    return WIN
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { cwd: plugin, encoding: "utf-8", input, env: env(p.base, extra), timeout: timeout() })
      : spawnSync("/bin/sh", ["-c", command], { cwd: plugin, encoding: "utf-8", input, env: env(p.base, extra), timeout: timeout() });
  }

  for (const { host, leaf } of [{ host: "cursor", leaf: ".cursor" }, { host: "kiro-ide", leaf: ".kiro" }] as const) {
    test(`${host}: while a git operation of theirs is stopped, the launcher composes nothing, and does at the start after it`, () => {
      const p = pluginProject(host);
      if (host === "kiro-ide") cpSync(join(PLUGIN_BUILDS, "kiro-ide"), p.project, { recursive: true });
      const start = () => host === "cursor"
        ? cursorLauncher(p)
        : kiroIde(p, commandsIn(join(p.project, ".kiro", "hooks", "aidlc-test-pro-compose.json"))[0], JSON.stringify({ hook_event_name: "SessionStart" }));
      expect(spawnSync("git", ["init", "-q"], { cwd: p.project, encoding: "utf-8" }).status).toBe(0);
      const stopped = join(p.project, ".git", "MERGE_HEAD");
      writeFileSync(stopped, `${"0".repeat(40)}\n`);
      const waited = start();
      expect(waited.status, waited.stdout + waited.stderr).toBe(0);
      expect(waited.stdout).toBe("");
      // Neither by the project's own sync, nor by the plugin's compose.ts the launcher falls back to.
      expect(p.composed(leaf)).toBe(false);
      rmSync(stopped);
      const next = start();
      expect(next.status, next.stdout + next.stderr).toBe(0);
      expect(p.composed(leaf)).toBe(true);
    });
  }

  test("cursor: its launcher, run from the plugin's folder as Cursor runs it, composes and its child loads neither file", () => {
    const p = pluginProject("cursor");
    p.probe(join(p.project, ".cursor", "tools", "aidlc-plugin.ts"));
    const res = cursorLauncher(p);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(p.composed(".cursor")).toBe(true);
    expect(p.preloadRuns()).toBe(0);
    expect(p.dotenvSeen()).toBe(false);
  });
});

// The guide's sentence on these two options names them as a copy's own hooks and commands use them, with every
// copy tree's own folder in place of .claude.
test("the install guide names the two options with each copy tree's folder", () => {
  const guide = readFileSync(join(REPO_ROOT, "docs", "guide", "18-install-and-lifecycle.md"), "utf-8").replace(/\s+/g, " ");
  const start = guide.indexOf("When you install AI-DLC by copying,");
  const end = guide.indexOf("stay your project's.", start);
  const sentence = start >= 0 && end > start ? guide.slice(start, end) : undefined;
  expect(sentence, "the guide's copy-launch sentence").toBeDefined();
  expect(sentence).toContain("its own hooks and commands start Bun with two extra options, `--config=.claude/tools/aidlc-bunfig.toml --no-env-file`");
  const folders = new Set(readdirSync(join(REPO_ROOT, "dist"), { withFileTypes: true }).filter((tree) => tree.isDirectory()).flatMap((tree) => {
    const root = join(REPO_ROOT, "dist", tree.name);
    return readdirSync(root).filter((name) => name.startsWith(".") && existsSync(join(root, name, "tools", "aidlc-bunfig.toml")));
  }));
  expect(folders.size).toBeGreaterThan(1);
  for (const folder of folders) expect(sentence).toContain(`\`${folder}\``);
});

// Each copy tree's own launch, as its tools print it.
function projectedLaunch(harness: string, dir: string): string {
  const source = readFileSync(join(REPO_ROOT, "dist", harness, dir, "tools", "aidlc-runtime-paths.ts"), "utf-8");
  const literal = /^const PROJECTED_INVOKE = (".*");$/m.exec(source)?.[1];
  if (literal === undefined) throw new Error(`no projected launch in ${harness}`);
  return JSON.parse(literal) as string;
}

// GitHub Copilot's tree writes the config argument in double quotes (Copilot
// CLI on Windows offers no "don't ask again" for a command that holds an
// unquoted --option=value argument). Run through the shells the agent's
// commands go through (sh on Linux and on macOS, darwin; Windows PowerShell,
// PowerShell 7 where it is installed, and cmd on Windows), the quoted launch
// keeps the project's bunfig.toml and .env out exactly as today's does.
describe("t-copy-launch-project-config: Copilot's launch keeps the project's bunfig.toml and .env out in every shell it runs in", () => {
  type Shell = { name: string; run: (line: string, cwd: string, env: NodeJS.ProcessEnv) => ReturnType<typeof spawnSync> };
  const encoded = (line: string) => Buffer.from(line, "utf16le").toString("base64");
  const options = () => ({ encoding: "utf-8" as const, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  const onPath = (name: string) => spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf-8" }).status === 0;
  const shells: Shell[] = process.platform === "win32"
    ? [
      { name: "Windows PowerShell", run: (line, cwd, env) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(line)], { ...options(), cwd, env }) },
      ...(onPath("pwsh") ? [{ name: "PowerShell 7", run: (line: string, cwd: string, env: NodeJS.ProcessEnv) => spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(line)], { ...options(), cwd, env }) }] : []),
      { name: "cmd", run: (line, cwd, env) => spawnSync(line, { ...options(), cwd, env, shell: true }) },
    ]
    : [{ name: "sh", run: (line, cwd, env) => spawnSync("sh", ["-c", line], { ...options(), cwd, env }) }];

  // A Copilot copy project whose bunfig.toml preloads a file that marks each
  // load, whose .env names one variable, and a script that prints what it got.
  function copilotProject(): { project: string; preloadRuns: () => number } {
    const project = createTestProject();
    projects.push(project);
    cpSync(join(REPO_ROOT, "dist", "copilot", ".aidlc"), join(project, ".aidlc"), { recursive: true });
    const marker = join(project, "setup-ran.txt");
    writeFileSync(join(project, "setup.ts"), `require("fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\n`);
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./setup.ts"]\n');
    writeFileSync(join(project, ".env"), "PROBE_DOTENV_VALUE=from-the-project\n");
    writeFileSync(join(project, "probe.ts"), "console.log(JSON.stringify({ dotenv: process.env.PROBE_DOTENV_VALUE ?? null, execArgv: process.execArgv }));\n");
    return { project, preloadRuns: () => existsSync(marker) ? readFileSync(marker, "utf-8").split("\n").length - 1 : 0 };
  }

  // The shells run this fixed line, never text read from the tree; the first case pins the tree to it.
  const COPILOT_LAUNCH = `bun "--config=.aidlc/tools/${COPY_LAUNCH_CONFIG}" --no-env-file`;

  test("the launch Copilot's tree prints is today's with its config argument in double quotes", () => {
    expect(projectedLaunch("copilot", ".aidlc")).toBe(`${COPILOT_LAUNCH} .aidlc/tools/aidlc.ts`);
  });

  for (const shell of shells) {
    test(`${shell.name}: the quoted launch runs the script with neither file, and plain bun runs it with both`, () => {
      const { project, preloadRuns } = copilotProject();
      const env = { ...process.env };
      delete env.PROBE_DOTENV_VALUE;
      const launched = shell.run(`${COPILOT_LAUNCH} probe.ts`, project, env);
      expect(launched.status, `${launched.stdout}${launched.stderr}`).toBe(0);
      expect(JSON.parse(String(launched.stdout).trim())).toEqual({
        dotenv: null,
        execArgv: [`--config=.aidlc/tools/${COPY_LAUNCH_CONFIG}`, "--no-env-file"],
      });
      expect(preloadRuns()).toBe(0);
      // The same script with plain bun: the case sees a preload and a .env when they load.
      const plain = shell.run("bun probe.ts", project, env);
      expect(plain.status, `${plain.stdout}${plain.stderr}`).toBe(0);
      expect((JSON.parse(String(plain.stdout).trim().split("\n").at(-1) ?? "") as { dotenv: unknown }).dotenv).toBe("from-the-project");
      expect(preloadRuns()).toBe(1);
    });
  }

  test("every other harness's copy tree keeps today's launch word for word", () => {
    for (const [harness, dir] of COPY_TREES.filter(([harness]) => harness !== "copilot")) {
      expect(projectedLaunch(harness, dir), harness).toBe(`bun --config=${dir}/tools/${COPY_LAUNCH_CONFIG} --no-env-file ${dir}/tools/aidlc.ts`);
    }
  });

  // A refresh writes a tree's runner skills from the engine that runs it, with
  // the tree it writes for named in the environment: the spelling is that tree's.
  test("a tool line written for a tree takes that tree's spelling, whichever tree's engine writes it", async () => {
    const copilotPaths = await import("../../dist/copilot/.aidlc/tools/aidlc-runtime-paths.ts") as {
      aidlcToolInvocation: (route: string) => string;
    };
    const names = ["AIDLC_HARNESS_NAME", "AIDLC_HARNESS_DIR"] as const;
    const kept = names.map((name) => process.env[name]);
    try {
      process.env.AIDLC_HARNESS_NAME = "copilot";
      process.env.AIDLC_HARNESS_DIR = ".aidlc";
      expect(aidlcToolInvocation("orchestrate")).toBe(withCopyLaunchOptions("bun .aidlc/tools/aidlc-orchestrate.ts", "copilot"));
      process.env.AIDLC_HARNESS_NAME = "opencode";
      expect(aidlcToolInvocation("orchestrate")).toBe(withCopyLaunchOptions("bun .aidlc/tools/aidlc-orchestrate.ts"));
      process.env.AIDLC_HARNESS_NAME = "claude";
      process.env.AIDLC_HARNESS_DIR = ".claude";
      expect(copilotPaths.aidlcToolInvocation("orchestrate")).toBe(withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts"));
    } finally {
      names.forEach((name, at) => {
        if (kept[at] === undefined) delete process.env[name];
        else process.env[name] = kept[at];
      });
    }
  });
});
