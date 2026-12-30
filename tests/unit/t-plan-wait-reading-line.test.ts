// covers: function:mutationIntent, function:evaluate, hook:aidlc-plan-approval-guard
//
// While the code plan waits for the person's answer, a shell line that only
// reads runs, wherever its `cd` stands. Seen with Claude Code: the person
// answered "yes, fix them" to AI-DLC's line on three review points, the agent
// read the documents and AI-DLC's status in one line with a `cd` in its middle,
// and the refusal said nothing is changed while the plan waits, so the agent
// changed nothing and told the person it could not.
//
//   - that line runs, typed in the folder of the documents, with the installed
//     `aidlc` and with a copied install's `bun <harness-dir>/tools/...`, in
//     every harness's call shape and read as PowerShell;
//   - AI-DLC's command is held for itself, never for another command on its
//     line: beside a program the guard does not know (`node --version`, `jq`) it
//     runs, before the plan is written, while it waits and on finished work;
//   - a line the guard cannot read is refused in words that say so and name the
//     way on, never that nothing is changed, and so is AI-DLC's command in a
//     form the guard does not take (`timeout 60 aidlc ...`);
//   - an escaped bar inside quotes is text, as in `grep 'a\|b'`;
//   - what the plan holds stays refused on such a line, in the person's
//     sentence: a write, a jump or a switch nobody asked for; and so do the
//     developer and a tool that is not the installed one.
//
// opencode's and Copilot's adapters take a line that begins with AI-DLC's command
// only as one simple command, whatever its verb, at every stage and in their own
// words. So the lines typed in every harness's shape begin with another command,
// and one case holds what the two say of a joined line that begins with it.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { cleanupTestProject } from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import {
  answer,
  cleanupWorktreeFixtures,
  createCodeGenerationProject,
  DEVELOPER,
  finishedAtCodeGeneration,
  next,
  reply,
  SESSION,
  SHAPES,
  STATES,
  stageDir,
  writePlan,
  type BuiltState,
  type Verdict,
} from "../harness/code-generation-states.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS * 4);

const PLAN_WAITS = "Nothing is built or changed while the plan waits for your approval.";
const OWN_COMMAND = "Run AI-DLC's command exactly as the step gives it, as a command of its own.";
const UNREAD =
  "This shell command could not be read, so AI-DLC cannot tell whether it writes files. " +
  "A read written out, naming each file (for example `cat src/app.ts`), runs while the plan waits.";
const READS =
  "cat nfr-requirements/security-requirements.md; echo =====; cat nfr-requirements/tech-stack-decisions.md; " +
  "echo ====; cat nfr-requirements/traceability.json";

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
  cleanupWorktreeFixtures();
});

function build(id: string): BuiltState {
  const state = STATES.find((builder) => builder.id === id)!.build();
  created.push(state.proj);
  mkdirSync(stageDir(state.proj), { recursive: true });
  return state;
}

/** One shell call typed in `cwd`, as Claude Code hands it to the installed hook. */
function typedIn(state: BuiltState, cwd: string, command: string, mark: Record<string, string> = {}): Verdict {
  const result = spawnSync(process.execPath, [join(state.proj, ".claude", "hooks", "aidlc-plan-approval-guard.ts")], {
    cwd: state.proj,
    input: JSON.stringify({
      hook_event_name: "PreToolUse", session_id: state.session, cwd, tool_name: "Bash", tool_input: { command }, ...mark,
    }),
    env: { ...process.env, AIDLC_UNATTENDED: undefined, CLAUDE_PROJECT_DIR: state.proj, AIDLC_PROJECT_DIR: state.proj },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { code: result.status ?? -1, said: (result.stderr ?? "").trim() };
}

/** Whether a folder is written Git Bash's way on Windows, `/c/...` for any drive. */
const inGitBash = (folder: string): boolean => process.platform === "win32" && folder.startsWith("/");

/** The spellings of a folder an agent types in a POSIX shell: Git Bash's `/c/...` too on Windows. */
function spellings(dir: string): string[] {
  const written = process.platform === "win32"
    ? [`/${dir[0].toLowerCase()}${dir.slice(2).replaceAll("\\", "/")}`, dir.replaceAll("\\", "/")]
    : [dir];
  return [...new Set([`'${dir}'`, ...written.flatMap((path) => path.includes(" ") ? [`'${path}'`] : [path, `'${path}'`]), `"${dir}"`])];
}

describe("a line that only reads, with a cd in its middle, while the plan question is open", () => {
  test("the documents and AI-DLC's status in one line run from the documents' folder", () => {
    const state = build("S3");
    const refused: string[] = [];
    for (const project of spellings(state.proj)) {
      for (const command of [
        `${READS}; cd ${project} && aidlc engine status`,
        `${READS}; cd ${project} && bun .claude/tools/aidlc.ts engine status`,
        `cd ${project}; ${READS.split("; ")[0]}; bun .claude/tools/aidlc.ts engine status`,
        `${READS}; cd ${project} && aidlc engine orchestrate next`,
        `${READS}\ncd ${project}\naidlc engine status`,
      ]) {
        const verdict = typedIn(state, stageDir(state.proj), command);
        if (verdict.code !== 0) refused.push(`${command} -> ${verdict.said}`);
      }
    }
    expect(refused).toEqual([]);
  });

  test("the same line runs in every harness's call shape", async () => {
    const state = build("S3");
    const refused: string[] = [];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const folder of spellings(join(state.proj, "src")).slice(0, 2)) {
        const command = `cat README.md; cd ${folder} && aidlc engine status`;
        const verdict = await shape.call(state.proj, state.session, { tool: "Bash", command });
        if (verdict.code !== 0) refused.push(`[${shape.name}] ${command} -> ${verdict.said}`);
      }
    }
    expect(refused).toEqual([]);
  });

  // `&&` is not plain PowerShell, so a line with it is read as POSIX: Copilot and
  // Kiro CLI mark every shell call on Windows this way.
  test("the same line runs where the harness runs it in PowerShell", () => {
    const marked = { aidlc_shell: "powershell" };
    for (const id of ["S1", "S3"]) {
      const state = build(id);
      const src = join(state.proj, "src");
      const refused: string[] = [];
      for (const command of [
        `Get-Content nfr-requirements/security-requirements.md; Set-Location '${state.proj}'; aidlc engine status`,
        `cat nfr-requirements/security-requirements.md; cd '${state.proj}'; bun .claude/tools/aidlc.ts engine status`,
        `cat nfr-requirements/security-requirements.md; cd '${state.proj}' && aidlc engine status`,
        `cat nfr-requirements/security-requirements.md; cd '${state.proj}' && bun .claude/tools/aidlc.ts engine status`,
        // The native command is the same from any folder the `cd` surely leads to.
        `cat nfr-requirements/security-requirements.md; cd '${src}' && aidlc engine status`,
      ]) {
        const verdict = typedIn(state, stageDir(state.proj), command, marked);
        if (verdict.code !== 0) refused.push(`[${id}] ${command} -> ${verdict.said}`);
      }
      expect(refused).toEqual([]);
      // A tool by a relative path is not, nor is a folder the line does not name for sure.
      for (const command of [
        `cat README.md; cd '${src}' && bun .claude/tools/aidlc.ts engine status`,
        "cat README.md; cd src && aidlc engine status",
      ]) {
        const verdict = typedIn(state, state.proj, command, marked);
        expect(verdict.code, command).toBe(2);
        if (id === "S3") expect(verdict.said, command).toBe(`${UNREAD} ${OWN_COMMAND}`);
      }
    }
  });
});

describe("AI-DLC's command beside a program the guard does not know", () => {
  const BESIDE = [
    "cat src/base.ts; node --version; aidlc engine testing-posture render",
    "find src -type f | sort; aidlc engine status",
    "cd src; aidlc engine status",
    "sed -n '/base.*true/p' src/base.ts; aidlc engine status",
  ];

  for (const [id, when] of [["S1", "before the plan is written"], ["S3", "while the plan question is open"]]) {
    test(`${when} the line runs in every harness's call shape`, async () => {
      const state = build(id);
      const refused: string[] = [];
      for (const shape of SHAPES) {
        shape.install(state.proj);
        for (const command of BESIDE) {
          const verdict = await shape.call(state.proj, state.session, { tool: "Bash", command });
          if (verdict.code !== 0) refused.push(`[${shape.name}] ${command} -> ${verdict.said}`);
        }
      }
      expect(refused).toEqual([]);
    });
  }

  test("a joined line that begins with AI-DLC's command runs on five harnesses; opencode and Copilot say their own rule", async () => {
    const state = build("S3");
    const own: Record<string, string> = {
      copilot: "Use one simple direct, source-dispatcher, or compiled AI-DLC command",
      opencode: "AIDLC bash permission allows one direct invocation of a framework tool only.",
    };
    for (const shape of SHAPES) {
      shape.install(state.proj);
      const { code, said } = await shape.call(state.proj, state.session, { tool: "Bash", command: "aidlc engine status | jq ." });
      const rule = own[shape.name];
      expect(code, `[${shape.name}] ${said}`).toBe(rule === undefined ? 0 : 2);
      if (rule !== undefined) expect(said, shape.name).toStartWith(rule);
    }
  });

  // An agent on Codex on Windows types PowerShell, and no mark says so: the line
  // is read as POSIX, where `C:\\p` loses its backslashes.
  test("typed as PowerShell with no mark: the installed aidlc runs, a tool path after a move that is not certain is held", () => {
    const state = build("S3");
    for (const command of [
      "Get-Content a.md; cd C:\\p; aidlc engine status",
      `Set-Location -LiteralPath '${state.proj}'; aidlc engine status | Select-Object -Last 1`,
    ]) {
      const verdict = typedIn(state, stageDir(state.proj), command);
      expect(verdict.code, `${command}\n${verdict.said}`).toBe(0);
    }
    const tool = "bun .claude/tools/aidlc.ts engine status";
    for (const move of ["cd C:\\p", "cd src", "Set-Location src", "pushd src", "popd", "Push-Location src"]) {
      const command = `Get-Content a.md; ${move}; ${tool}`;
      expect(typedIn(state, state.proj, command), command).toEqual({ code: 2, said: OWN_COMMAND });
    }
  });

  test("a line that sets where commands are looked for holds AI-DLC's command after it", () => {
    const state = build("S3");
    for (const command of ["export PATH=/tmp/x:/usr/bin; aidlc engine status", "declare -x PATH=/tmp/x; aidlc engine status"]) {
      expect(typedIn(state, state.proj, command), command).toEqual({ code: 2, said: OWN_COMMAND });
    }
  });

  test("on work that finished at Code Generation the line runs", () => {
    const proj = finishedAtCodeGeneration("strict", "on");
    created.push(proj);
    const state: BuiltState = { proj, session: SESSION, approved: true, how: "finished at Code Generation" };
    for (const command of [...BESIDE, "aidlc engine status | jq ."]) {
      const verdict = typedIn(state, proj, command);
      expect(verdict.code, `${command}\n${verdict.said}`).toBe(0);
    }
    // A line that names a file it writes is read as before, a word like AI-DLC's in it too.
    const listed = "strings aidlc.exe > notes.txt";
    expect(typedIn(state, proj, listed).code, listed).toBe(2);
  });
});

describe("an escaped bar inside quotes", () => {
  test("a search with one runs before the plan is written, in every harness's call shape", async () => {
    const state = build("S1");
    const refused: string[] = [];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const command of ["find src -type f | grep -v 'test\\|spec'", 'find src -type f | grep -v "test\\|spec"']) {
        const verdict = await shape.call(state.proj, state.session, { tool: "Bash", command });
        if (verdict.code !== 0) refused.push(`[${shape.name}] ${command} -> ${verdict.said}`);
      }
    }
    expect(refused).toEqual([]);
  });

  test("a write to the code after one is still seen", () => {
    const state = build("S3");
    for (const command of ["find src -type f | grep 'a\\|b' > src/slugify.ts", "echo 'a\\|b' > src/slugify.ts; node --version"]) {
      const verdict = typedIn(state, state.proj, command);
      expect(verdict.code, command).toBe(2);
      expect(verdict.said, command).toBe(PLAN_WAITS);
    }
  });
});

describe("what the refusal says", () => {
  test("while the plan question is open, a line the guard cannot read is said to be unread, with the way on", async () => {
    const state = build("S3");
    const wrong: string[] = [];
    for (const shape of SHAPES) {
      shape.install(state.proj);
      for (const command of ['cat README.md; aidlc engine status; echo "exit $?"', 'cat README.md; cd "$PROJECT" && aidlc engine status']) {
        const { code, said } = await shape.call(state.proj, state.session, { tool: "Bash", command });
        if (code !== 2 || said !== `${UNREAD} ${OWN_COMMAND}`) wrong.push(`[${shape.name}] ${command} -> ${code} ${said}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  // The whole refusal, so nothing of the fence's own stands in front or behind.
  test.each(["strict", "off"] as const)("Guard Policy %s: the refusal is those words and no others", (policy) => {
    const proj = createCodeGenerationProject(policy);
    created.push(proj);
    next(proj);
    writePlan(proj);
    expect(next(proj)).toMatchObject({ kind: "ask", ask_type: "plan-approval" });
    const state: BuiltState = { proj, session: SESSION, approved: false, how: `the plan question open, Guard Policy ${policy}` };
    for (const [command, said] of [
      ['aidlc engine status; echo "exit $?"', `${UNREAD} ${OWN_COMMAND}`],
      ["timeout 60 aidlc engine status", OWN_COMMAND],
      ["node .claude/tools/aidlc.ts engine status", OWN_COMMAND],
      ["echo x > src/slugify.ts", PLAN_WAITS],
      ["aidlc jump execute --target requirements-analysis --direction backward", PLAN_WAITS],
    ]) {
      expect(typedIn(state, proj, command), command).toEqual({ code: 2, said });
    }
  });

  // Once they replied, or while they edit the files, what the refusal says of
  // that stands: it names the step that carries it out.
  test("the person's reply to the plan question, and their editing, are said as before", () => {
    const line = 'aidlc engine status; echo "exit $?"';
    for (const [words, choice, said] of [
      ["approve", "Approve Plan", "The person has approved the plan for the zero-Unit stage-level implementation. Run "],
      ["rename slugify to toSlug", "Request Changes", "The person has answered the plan question. Run "],
    ]) {
      const state = build("S3");
      expect(reply(state.proj, words).status).toBe(0);
      expect(answer(state.proj, choice).status).toBe(0);
      const verdict = typedIn(state, state.proj, line);
      expect(verdict.code, choice).toBe(2);
      expect(verdict.said, choice).toStartWith(said);
    }
    for (const [id, said] of [
      ["S6", "The person is editing the plan files themselves: leave those files to them."],
      ["S6b", "The person is editing the plan files themselves and has replied since: "],
    ]) {
      const state = build(id);
      const verdict = typedIn(state, state.proj, line);
      expect(verdict.code, id).toBe(2);
      expect(verdict.said, id).toStartWith(said);
    }
  });

  test("before the plan is written, a line with AI-DLC's command the guard cannot read is said to be unread too", () => {
    const state = build("S1");
    const verdict = typedIn(state, state.proj, 'aidlc engine status; echo "exit $?"');
    expect(verdict.code).toBe(2);
    expect(verdict.said).toStartWith("This shell command could not be read, so AI-DLC cannot tell whether it writes files. ");
    expect(verdict.said).toContain(`runs while the plan waits. ${OWN_COMMAND}`);
    expect(verdict.said).not.toContain("mutation-capable");
  });

  test("while the plan question is open, AI-DLC's command in a form the guard does not take is told to run on its own, not that nothing is changed", () => {
    const state = build("S3");
    for (const command of [
      "timeout 60 aidlc engine status",
      `${READS}; (cd '${state.proj}' && bun .claude/tools/aidlc.ts engine status)`,
    ]) {
      const verdict = typedIn(state, stageDir(state.proj), command);
      expect(verdict, command).toEqual({ code: 2, said: OWN_COMMAND });
    }
  });

  test("a jump, a switch or a setting nobody asked for keeps the person's sentence, whatever stands beside it, and the developer its own refusal", async () => {
    const state = build("S3");
    for (const command of [
      "node --version; aidlc jump execute --target requirements-analysis --direction backward",
      "cat README.md; aidlc config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes",
      "npm test; aidlc config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes",
      "node --version; aidlc config --download",
    ]) {
      const verdict = typedIn(state, state.proj, command);
      expect(verdict.code, command).toBe(2);
      expect(verdict.said, command).toBe(PLAN_WAITS);
    }
    const sent = await SHAPES[0].call(state.proj, state.session, { tool: "Task", agent: DEVELOPER, prompt: "Build the plan." });
    expect(sent.code).toBe(2);
    expect(sent.said).toContain("Code generation cannot start for the zero-Unit stage-level implementation");
  });

  test("a write the plan holds stays refused after a cd in the middle, in the person's sentence", () => {
    const state = build("S3");
    for (const project of spellings(state.proj).slice(0, 2)) {
      for (const command of [
        `${READS}; cd ${project} && echo x > src/slugify.ts`,
        `${READS}; cd ${project} && aidlc engine status > src/slugify.ts`,
        `${READS}; cd ${project} && aidlc engine status; echo x > src/slugify.ts`,
        `echo x > src/slugify.ts; cd ${project} && aidlc engine status`,
        `${READS}; cd ${project} && cp README.md src/slugify.ts && aidlc engine status`,
        `${READS}; cd ${project} && rm src/slugify.ts; node --version; aidlc engine status`,
        `${READS}; cd ${project} && apply_patch '*** Begin Patch\n*** Add File: src/slugify.ts\n+x\n*** End Patch'; aidlc engine status`,
      ]) {
        const verdict = typedIn(state, command.startsWith("echo") ? state.proj : stageDir(state.proj), command);
        expect(verdict.code, command).toBe(2);
        // A write after a later `cd /c/...` is read from another folder, so there
        // AI-DLC's command can be what the refusal names.
        if (!inGitBash(project)) expect(verdict.said, command).toBe(PLAN_WAITS);
      }
    }
  });

  // Before the plan is written a write beside the build runs, also after a `cd`
  // the line begins with. After one in the middle it waited, and it still does:
  // only a line that names no file it writes is read otherwise than before.
  test("a line that names a file it writes is read as before: a document after a cd in the middle waits before the plan is written", () => {
    const state = build("S1");
    for (const project of spellings(state.proj).slice(0, 2)) {
      expect(typedIn(state, join(state.proj, "src"), `cd ${project} && echo x >> README.md`).code, project).toBe(0);
      for (const command of [`cat a.md; cd ${project} && echo x >> README.md`, `cat a.md; cd ${project} && echo x > docs/*.md; aidlc engine status`]) {
        expect(typedIn(state, join(state.proj, "src"), command).code, command).toBe(2);
      }
      // One the guard let run keeps running, its tool asked from where the line starts.
      const kept = `cat README.md; (cd ${project}; echo x >> README.md); bun .claude/tools/aidlc.ts engine status`;
      expect(typedIn(state, state.proj, kept).code, kept).toBe(inGitBash(project) ? 2 : 0);
    }
  });

  test("a line that writes to files it does not name stays refused with AI-DLC's command on it, in the person's sentence", () => {
    const state = build("S3");
    for (const command of [
      "rm src/*.ts; aidlc engine status",
      `cat a.md; cd ${spellings(state.proj)[0]} && rm src/*.ts; aidlc engine status`,
      "node --version; cp README.md src/slug*.ts; aidlc engine status",
    ]) {
      expect(typedIn(state, state.proj, command), command).toEqual({ code: 2, said: PLAN_WAITS });
    }
  });

  test("a write the plan holds stays refused after a cd in the middle, read as PowerShell", () => {
    const state = build("S3");
    for (const command of [
      `Get-Content a.md; cd '${state.proj}'; Set-Content src/slugify.ts x; aidlc engine status`,
      `cat a.md; cd '${state.proj}' && echo x > src/slugify.ts`,
    ]) {
      const verdict = typedIn(state, stageDir(state.proj), command, { aidlc_shell: "powershell" });
      expect(verdict.code, command).toBe(2);
      expect(verdict.said, command).toBe(PLAN_WAITS);
    }
  });

  test("a copy of the tools elsewhere stays refused after a cd, first on the line or in its middle", () => {
    const state = build("S3");
    const run = "bun .claude/tools/aidlc.ts engine status";
    const lay = (folder: string): string => {
      mkdirSync(join(folder, ".claude", "tools"), { recursive: true });
      cpSync(join(state.proj, ".claude", "tools", "aidlc.ts"), join(folder, ".claude", "tools", "aidlc.ts"));
      return folder;
    };
    const other = lay(join(state.proj, "other"));
    const ran: string[] = [];
    // A name that ends in a comma or a colon is a folder of its own.
    for (const copy of [other, lay(join(state.proj, "other copy")), lay(join(state.proj, "third,"))]) {
      for (const folder of spellings(copy)) {
        for (const command of [
          `cat README.md; cd ${folder} && ${run}`,
          `cd ${folder}; cat README.md; ${run}`,
          `cat README.md; 2>/dev/null cd ${folder}; ${run}`,
        ]) {
          if (typedIn(state, state.proj, command).code !== 2) ran.push(command);
        }
      }
    }
    expect(ran).toEqual([]);
    // From a linked folder `..` goes up from where the link leads: to the copy.
    mkdirSync(join(other, "docs"));
    symlinkSync(join(other, "docs"), join(state.proj, "linked"), process.platform === "win32" ? "junction" : "dir");
    for (const command of [
      "cat README.md; bun other/.claude/tools/aidlc.ts engine status",
      `cat README.md; cd '${join(state.proj, "linked")}' && bun ../.claude/tools/aidlc.ts engine status`,
      `cat README.md; cd '${other}:' && ${run}`,
    ]) {
      expect(typedIn(state, state.proj, command).code, command).toBe(2);
    }
    // Typed where that copy is: a `cd` in a pipe, after `||`, in the background
    // or in a group leaves the shell there, and so may one the shell reads
    // otherwise than the guard (a folder name ending in U+00A0).
    const proj = spellings(state.proj)[0];
    for (const command of [
      `cat README.md | cd ${proj}; ${run}`,
      `cat README.md || cd ${proj}; ${run}`,
      `cat README.md; cd ${proj} & ${run}`,
      `(cd ${proj}); ${run}`,
      `cat README.md; cd ${proj}\u00a0 && ${run}`,
    ]) {
      expect(typedIn(state, other, command).code, command).toBe(2);
    }
    // The shell may still stand where the line was typed, or behind a link.
    const src = join(state.proj, "src");
    for (const [cwd, command] of [
      [other, `cd '${src}'; cat base.ts; cd ${proj}; ${run}`],
      [join(state.proj, "linked"), `cat README.md; cd ${proj}; bun ../.claude/tools/aidlc.ts engine status`],
    ] as const) {
      expect(typedIn(state, cwd, command).code, command).toBe(2);
    }
    // A line that starts by going to the project runs from there, as it did, and a
    // `cd` to where the line stands already moves nothing.
    for (const [cwd, command] of [
      [other, `cd ${proj} && bun .claude/tools/aidlc.ts engine orchestrate next`],
      [other, `cd ${proj}; cat README.md; cd ${proj}; ${run}`],
      [state.proj, `cat README.md; (cd ${proj}); ${run}`],
      [src, `cat base.ts; cd '${src}'; bun ../.claude/tools/aidlc.ts engine status`],
    ] as const) {
      const verdict = typedIn(state, cwd, command);
      expect(verdict.code, `${command}\n${verdict.said}`).toBe(0);
    }
  });

  // An agent there may type for PowerShell with no mark: `/x/proj` is then a
  // folder on the drive the shell stands on, and for Git Bash the drive X itself.
  test.skipIf(process.platform !== "win32")("a folder written /x/... that two shells take for two folders is asked in both", () => {
    const state = build("S3");
    const above = dirname(state.proj);
    const letter = "ZYXWVUTSRQPONMLKJ".split("")
      .find((free) => !existsSync(`${free}:\\`) && !existsSync(join(above, free.toLowerCase())));
    expect(letter, "no free drive letter").toBeDefined();
    const drive = (...args: string[]) =>
      spawnSync("subst", [`${letter}:`, ...args], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    const top = join(above, letter!.toLowerCase());
    try {
      expect(drive(above).status).toBe(0);
      const name = basename(state.proj);
      const project = `/${letter!.toLowerCase()}/${name}`;
      created.push(top);
      // The folder of a first `cd`, then the project's own.
      for (const [line, folder] of [
        [`cd ${project}/src; cat base.ts; cd ${project}; bun .claude/tools/aidlc.ts engine status`, join(top, name, "src")],
        [`cat README.md; cd ${project}; bun .claude/tools/aidlc.ts engine status`, join(top, name)],
      ]) {
        expect(typedIn(state, `${letter}:\\${name}`, line).code, line).toBe(0);
        mkdirSync(join(folder, ".claude", "tools"), { recursive: true });
        cpSync(join(state.proj, ".claude", "tools", "aidlc.ts"), join(folder, ".claude", "tools", "aidlc.ts"));
        expect(typedIn(state, `${letter}:\\${name}`, line).code, line).toBe(2);
      }
    } finally {
      drive("/d");
    }
  });
});
