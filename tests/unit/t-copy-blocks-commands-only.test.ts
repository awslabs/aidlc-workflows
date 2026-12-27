// covers: docs-gate:copy-blocks-commands-only
//
// The guide's six manual-copy blocks hold commands only, and what a person should know first stands as plain text
// above each block. zsh at its prompt, the shell a Mac's terminal opens, does not take `#` as a comment: an apostrophe
// in a comment left it waiting at `quote>`, and the words of a comment behind a copy line went to cp, so `aidlc/` was
// not copied.
//   (a) no line of a block is a comment or ends in one,
//   (b) a block and the sentences above it are the ones written out here, word for word,
//   (c) line by line, zsh leaves the files bash leaves, on a project without AI-DLC, and calls the same programs with
//       the same words,
//   (d) the Kiro block, line by line, on a project copied from an older release: zsh removes the old files bash removes,
//       with one kind of them there, with both and with none, and prints no complaint of its own.
// The text (c) and (d) hand to a shell is the text written out here, and only once the page is found to say the same: never
// text read from a page. gh, sha256sum, tar and bun are stand-ins, so nothing is downloaded or set up. zsh is compared
// with bash on the same machine, so both hold with any cp; a copy that fails the same way in both is not seen.
// (c) and (d) run on macOS too, with that machine's own zsh, bash and cp.
// A block handed over as one paste needs a terminal and is not run here.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the blocks are shell text, and ${...} in them is the shell's

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

type CopyBlock = {
  name: string;
  page: string;
  heading: string;
  /** What the page puts before each line, inside a numbered step. */
  indent: string;
  sentences: string[];
  block: string[];
  /** The stand-ins the block calls, in order. */
  calls: string[];
};

const REPLACES_RULES =
  "The copy replaces the rules in org.md and phases/ under aidlc/spaces/default/memory/: save those files first, or take them back from git after.";
const CAN_REPLACE_RULES =
  "The copy can replace the rules in org.md and phases/ under aidlc/spaces/default/memory/: save those files first, or take them back from git after.";

const BLOCKS: CopyBlock[] = [
  {
    name: "Claude Code",
    page: "18-install-and-lifecycle.md",
    heading: "## Copy Channel",
    indent: "",
    sentences: [
      REPLACES_RULES,
      "It also replaces a .claude/settings.json you already have: save it first and add your own lines back after, never the whole old file, since AI-DLC's hooks are in the new one.",
      "It replaces a .claude/CLAUDE.md you already have too: save it first and put your own notes in aidlc/spaces/default/memory/project.md after (make that file if it is not there yet; if you have chosen another space, its name goes in place of default).",
    ],
    block: [
      'tag=vX.Y.Z',
      'tmp="$(mktemp -d)"',
      'runtime_asset="aidlc-copy-runtime-${tag#v}.tar.gz"',
      'runtime_checksum="${runtime_asset}.sha256"',
      'source_repo="${AIDLC_RELEASE_REPOSITORY:-awslabs/aidlc-workflows}"',
      'release_workflow="${AIDLC_RELEASE_WORKFLOW:-$source_repo/.github/workflows/release.yml}"',
      'gh release download "$tag" --repo "github.com/$source_repo" --dir "$tmp" \\',
      '  --pattern "$runtime_asset" \\',
      '  --pattern "$runtime_checksum" \\',
      '  --pattern aidlc-release.intoto.jsonl',
      'gh attestation verify "$tmp/$runtime_asset" \\',
      '  --bundle "$tmp/aidlc-release.intoto.jsonl" \\',
      '  --repo "$source_repo" \\',
      '  --signer-workflow "$release_workflow" \\',
      '  --hostname github.com \\',
      '  --source-ref "refs/tags/$tag"',
      '(cd "$tmp" && sha256sum -c "$runtime_checksum")',
      'tar -xzf "$tmp/$runtime_asset" -C "$tmp"',
      'RUNTIME_ROOT="$tmp/runtime"',
      'cp -R "$RUNTIME_ROOT/claude/." your-project/',
      'cd your-project && bun .claude/tools/aidlc.ts config --from "$RUNTIME_ROOT" --harness claude',
    ],
    calls: ["gh", "gh", "sha256sum", "tar", "bun"],
  },
  {
    name: "Codex CLI",
    page: "harnesses/codex-cli.md",
    heading: "### Versioned manual-copy alternative",
    indent: "   ",
    sentences: [
      "The copy replaces .codex/config.toml, hooks.json and rules/default.rules; keep the project's own first.",
      CAN_REPLACE_RULES,
      "The aidlc/ folder is the workspace shell (spaces/default/memory): a sibling of .codex/, not inside it.",
    ],
    block: [
      'mkdir -p your-project/.codex/before-aidlc',
      'if [ -f your-project/.codex/config.toml ]; then',
      '  cp your-project/.codex/config.toml your-project/.codex/before-aidlc/config.toml',
      'fi',
      'for f in hooks.json rules/default.rules; do',
      '  if [ -f "your-project/.codex/$f" ] && [ ! -f "your-project/.codex/before-aidlc/$(basename "$f")" ]; then',
      '    cp "your-project/.codex/$f" "your-project/.codex/before-aidlc/$(basename "$f")"',
      '  fi',
      'done',
      'cp -R "$RUNTIME_ROOT/codex/.codex/." your-project/.codex/',
      'if [ -f your-project/.codex/before-aidlc/config.toml ]; then',
      '  cp your-project/.codex/before-aidlc/config.toml your-project/.codex/config.toml',
      'fi',
      'cp -R "$RUNTIME_ROOT/codex/.agents/." your-project/.agents/',
      'cp -r "$RUNTIME_ROOT/codex/aidlc/"   your-project/aidlc/',
    ],
    calls: [],
  },
  {
    name: "GitHub Copilot",
    page: "harnesses/copilot.md",
    heading: "### Versioned manual-copy alternative",
    indent: "   ",
    sentences: [
      REPLACES_RULES,
      "The aidlc/ folder is the workspace shell: a sibling of .aidlc/, not inside it.",
      "The .github/ copy merges with what you have: everything in it is aidlc-prefixed, so nothing of yours there is overwritten.",
    ],
    block: [
      'mkdir -p your-project/.aidlc your-project/aidlc your-project/.github',
      'cp -R "$RUNTIME_ROOT/copilot/.aidlc/."  your-project/.aidlc/',
      'cp -R "$RUNTIME_ROOT/copilot/aidlc/."   your-project/aidlc/',
      'cp -R "$RUNTIME_ROOT/copilot/.github/." your-project/.github/',
    ],
    calls: [],
  },
  {
    name: "Kiro",
    page: "harnesses/kiro.md",
    heading: "### Versioned manual-copy alternative",
    indent: "",
    sentences: [
      "The brackets and unsetopt nomatch are for zsh, which otherwise skips the whole removal when one pattern finds no file.",
      "Safe on fresh installs; required over an install from v2.5.56 or earlier.",
      "The copy replaces .kiro/settings/cli.json; keep the project's own first.",
      REPLACES_RULES,
      "The aidlc/ folder is the workspace shell (spaces/default/memory): a sibling of .kiro/, not inside it.",
    ],
    block: [
      'mkdir -p your-project/.kiro your-project/aidlc',
      'for retired_hook in \\',
      '  audit-logger block mint runtime-compile stop sync-statusline \\',
      '  enforce-approval-gate plan-approval-guard review-freeze state-transition-guard \\',
      '  terminal-command-guard rebuild-stage-graph sync-workflow-state \\',
      '  after-shell write-audit-log terminal-command',
      'do',
      '  rm -f \\',
      '    "your-project/.kiro/hooks/aidlc-${retired_hook}.json" \\',
      '    "your-project/.kiro/hooks/aidlc-${retired_hook}.kiro.hook"',
      'done',
      '(unsetopt nomatch 2>/dev/null; rm -f \\',
      '  your-project/.kiro/agents/aidlc.json \\',
      '  your-project/.kiro/agents/aidlc-*-agent.json \\',
      '  your-project/.kiro/hooks/aidlc-*.kiro.hook)',
      'if [ -f your-project/.kiro/settings/cli.json ] && [ ! -f your-project/cli.json.before-aidlc ]; then',
      '  cp your-project/.kiro/settings/cli.json your-project/cli.json.before-aidlc',
      'fi',
      'cp -R "$RUNTIME_ROOT/kiro-ide/.kiro/." your-project/.kiro/',
      'cp -R "$RUNTIME_ROOT/kiro-ide/aidlc/." your-project/aidlc/',
      '(cd your-project && bun .kiro/tools/aidlc.ts config --from "$RUNTIME_ROOT" --harness kiro)',
    ],
    calls: ["bun"],
  },
  {
    name: "Kiro CLI (V2)",
    page: "harnesses/kiro.md",
    heading: "#### Kiro CLI (V2) versioned manual-copy alternative",
    indent: "",
    sentences: [
      "The copy replaces .kiro/settings/cli.json; keep the project's own first.",
      "Leave .kiro/settings/mcp.json to config, which merges it.",
      REPLACES_RULES,
      "The aidlc/ folder is the workspace shell (spaces/default/memory): a sibling of .kiro/, not inside it.",
    ],
    block: [
      'mkdir -p your-project/.kiro your-project/aidlc',
      'if [ -f your-project/.kiro/settings/cli.json ] && [ ! -f your-project/cli.json.before-aidlc ]; then',
      '  cp your-project/.kiro/settings/cli.json your-project/cli.json.before-aidlc',
      'fi',
      'if kiro_copy="$(mktemp -d)"; then',
      '  cp -R "$RUNTIME_ROOT/kiro/.kiro/." "$kiro_copy/"',
      '  rm -f "$kiro_copy/settings/mcp.json"',
      '  cp -R "$kiro_copy/." your-project/.kiro/',
      '  rm -rf "$kiro_copy"',
      'fi',
      'cp -R "$RUNTIME_ROOT/kiro/aidlc/." your-project/aidlc/',
      '(cd your-project && bun .kiro/tools/aidlc.ts config --from "$RUNTIME_ROOT" --harness kiro-v2)',
    ],
    calls: ["bun"],
  },
  {
    name: "opencode",
    page: "harnesses/opencode.md",
    heading: "### Versioned manual-copy alternative",
    indent: "   ",
    sentences: [
      CAN_REPLACE_RULES,
      "The aidlc/ folder is the workspace shell: a sibling of .aidlc/, not inside it.",
    ],
    block: [
      'cp -R "$RUNTIME_ROOT/opencode/.aidlc/."    your-project/.aidlc/',
      'cp -R "$RUNTIME_ROOT/opencode/.opencode/." your-project/.opencode/',
      'cp -r "$RUNTIME_ROOT/opencode/aidlc/"     your-project/aidlc/',
    ],
    calls: [],
  },
];

/** The block under the row's heading, out of its indentation, and the lines right above its fence as the page has them. */
function onThePage(row: CopyBlock): { block: string[]; above: string[] } {
  const lines = readFileSync(join(REPO_ROOT, "docs", "guide", row.page), "utf8").replace(/\r\n/g, "\n").split("\n");
  const heading = lines.indexOf(row.heading);
  expect(heading, `${row.page} has the heading ${row.heading}`).toBeGreaterThan(-1);
  const open = lines.indexOf(`${row.indent}\`\`\`bash`, heading);
  expect(open, `${row.page} has a bash block under ${row.heading}`).toBeGreaterThan(-1);
  const close = lines.indexOf(`${row.indent}\`\`\``, open);
  expect(close, `${row.page}: the block is closed`).toBeGreaterThan(open);
  return {
    block: lines.slice(open + 1, close).map((line) => (line.startsWith(row.indent) ? line.slice(row.indent.length) : line)),
    above: lines.slice(open - 2 * row.sentences.length - 1, open),
  };
}

// The machine's own shells and programs, never another one that comes first on somebody's PATH.
const SYSTEM_PATH = "/usr/bin:/bin";
const systemShell = (name: string): string | null =>
  process.platform === "win32" ? null : Bun.which(name, { PATH: SYSTEM_PATH });
const ZSH = systemShell("zsh");
const BASH = systemShell("bash");
const noShells = !ZSH || !BASH;
const skipped = noShells ? " (SKIPPED: no zsh and bash in /usr/bin or /bin here)" : "";

type Shell = { program: string | null; args: string[] };
// -i, since only a zsh at its prompt reads `#` as a word; -f leaves out the person's own set-up. Job control and the
// line editor are off, so that it reads the lines from its input and leaves the terminal of whoever runs this alone.
const zshAtItsPrompt: Shell = { program: ZSH, args: ["-f", "-i", "+m", "+Z"] };
const bash: Shell = { program: BASH, args: ["--noprofile", "--norc"] };

const MEMORY = ["aidlc/spaces/default/memory/org.md", "aidlc/spaces/default/memory/phases/inception.md"];
const RELEASE: Record<string, string[]> = {
  claude: [".claude/CLAUDE.md", ".claude/settings.json", ".claude/tools/aidlc.ts"],
  codex: [".agents/skills/aidlc/SKILL.md", ".codex/config.toml", ".codex/hooks.json", ".codex/rules/default.rules"],
  copilot: [".aidlc/tools/aidlc.ts", ".github/agents/aidlc-developer-agent.md"],
  kiro: [".kiro/settings/cli.json", ".kiro/settings/mcp.json", ".kiro/tools/aidlc.ts"],
  "kiro-ide": [".kiro/settings/cli.json", ".kiro/tools/aidlc.ts"],
  opencode: [".aidlc/tools/aidlc.ts", ".opencode/commands/aidlc.md"],
};

const NOTE_THE_CALL = `#!/bin/sh
{ printf '%s' "\${0##*/}"; for word in "$@"; do printf ' [%s]' "$word"; done; printf '\\n'; } >> "$COPY_CASE/calls.txt"
`;
const STAND_INS: Record<string, string> = {
  gh: NOTE_THE_CALL,
  sha256sum: NOTE_THE_CALL,
  bun: NOTE_THE_CALL,
  tar: `${NOTE_THE_CALL}while [ $# -gt 1 ]; do [ "$1" = -C ] && into=$2; shift; done
cp -R "$COPY_CASE/release/." "$into/"
`,
  // The real mktemp, told where: a Mac's own `mktemp -d` does not look at TMPDIR first, and one block runs rm -rf on
  // the folder it gets.
  mktemp: `#!/bin/sh
exec /usr/bin/mktemp -d "\${TMPDIR:?}/block.XXXXXX"
`,
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function put(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

function filesBelow(folder: string, under = ""): string[] {
  return readdirSync(join(folder, under), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? filesBelow(folder, `${under}${entry.name}/`) : [`${under}${entry.name}`]))
    .sort();
}

// What an older release left in a Kiro project. Some left agent files only, some hook files only.
const OLD_AGENTS = [".kiro/agents/aidlc-developer-agent.json", ".kiro/agents/aidlc.json"];
// The block's loop does not name this hook, so the loop cannot hide a second removal that did nothing.
const OLD_HOOKS = [".kiro/hooks/aidlc-session-start.kiro.hook"];
const HOOKS_OF_THE_LOOP = [".kiro/hooks/aidlc-stop.json", ".kiro/hooks/aidlc-stop.kiro.hook"];
const THEIR_OWN = [".kiro/agents/my-agent.json", ".kiro/hooks/my-own.kiro.hook"];
const KIRO_PROJECTS = [
  { holds: "old agent files only", old: OLD_AGENTS, own: THEIR_OWN },
  { holds: "old hook files only", old: OLD_HOOKS, own: THEIR_OWN },
  { holds: "old agent and hook files", old: [...OLD_AGENTS, ...OLD_HOOKS, ...HOOKS_OF_THE_LOOP], own: THEIR_OWN },
  { holds: "no old files", old: [], own: [] },
];

type Case = { root: string; work: string; env: Record<string, string> };

/** A folder with a project that has the given files, a release to copy from, the stand-ins, and a home and temp folder. */
function newCase(there: string[] = []): Case {
  const root = mkdtempSync(join(tmpdir(), "aidlc-copy-block-"));
  roots.push(root);
  for (const [name, text] of Object.entries(STAND_INS)) put(join(root, "bin", name), text, 0o755);
  for (const [harness, files] of Object.entries(RELEASE)) {
    for (const file of [...files, ...MEMORY]) put(join(root, "release", "runtime", harness, file), `${harness} ${file}\n`);
  }
  put(join(root, "work", "your-project", "README.md"), "The person's own project.\n");
  for (const file of there) put(join(root, "work", "your-project", file), "In the project before the copy.\n");
  put(join(root, "calls.txt"), "");
  for (const folder of ["home", "tmp"]) mkdirSync(join(root, folder));
  // All a shell gets: nothing of the machine's environment reaches a block.
  const env = { PATH: `${join(root, "bin")}:${SYSTEM_PATH}`, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), COPY_CASE: root };
  return { root, work: join(root, "work"), env };
}

function run(program: string, args: string[], at: Case, env: Record<string, string>, input = ""): { out: string; err: string } {
  const result = spawnSync(program, args, {
    cwd: at.work,
    env,
    input,
    encoding: "utf8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    killSignal: "SIGKILL",
  });
  expect(result.error, `${program}: ${result.stderr}`).toBeUndefined();
  return { out: result.stdout, err: result.stderr };
}

/** The lines on the shell's input, each read and run before the next: the files it leaves, and what it called. */
function lineByLine(
  shell: Shell,
  block: string[],
  there: string[] = [],
): { before: string[]; files: string[]; calls: string[]; err: string } {
  const at = newCase(there);
  const made = run("/bin/sh", ["-c", "mktemp -d"], at, at.env).out;
  expect(made.startsWith(`${at.env.TMPDIR}/block.`), `a temp folder is made inside the case: ${made}`).toBe(true);
  const before = filesBelow(at.work);
  // The pages say to set RUNTIME_ROOT first; the Claude Code block sets it itself.
  const setsRoot = block.some((line) => line.startsWith("RUNTIME_ROOT="));
  const env = setsRoot ? at.env : { ...at.env, RUNTIME_ROOT: join(at.root, "release", "runtime") };
  const { err } = run(shell.program ?? "", shell.args, at, env, `${block.join("\n")}\n`);
  const calls = readFileSync(join(at.root, "calls.txt"), "utf8")
    .replaceAll(at.root, "<case>")
    .replace(/\/block\.[A-Za-z0-9]+/g, "/block")
    .split("\n")
    .filter(Boolean);
  return { before, files: filesBelow(at.work), calls, err };
}

describe("the guide's manual-copy blocks", () => {
  for (const row of BLOCKS) {
    test(`${row.name}: the block holds commands only`, () => {
      expect(onThePage(row).block.filter((line) => /(^|\s)#/.test(line))).toEqual([]);
    });

    test(`${row.name}: the block and the sentences above it, word for word`, () => {
      const page = onThePage(row);
      expect(page.above).toEqual(["", ...row.sentences.flatMap((sentence) => [`${row.indent}${sentence}`, ""])]);
      expect(page.block).toEqual(row.block);
    });

    test.skipIf(noShells)(`${row.name}: line by line, zsh leaves the files bash leaves${skipped}`, () => {
      expect(onThePage(row).block, "the page says what is run here").toEqual(row.block);
      const inBash = lineByLine(bash, row.block);
      expect(inBash.files.length, `bash copied files: ${inBash.err}`).toBeGreaterThan(inBash.before.length);
      expect(inBash.calls.map((call) => call.split(" ")[0]), inBash.err).toEqual(row.calls);
      const inZsh = lineByLine(zshAtItsPrompt, row.block);
      expect(inZsh.files, inZsh.err).toEqual(inBash.files);
      expect(inZsh.calls, inZsh.err).toEqual(inBash.calls);
    });
  }

  for (const row of BLOCKS.filter((block) => block.name === "Kiro")) {
    for (const { holds, old, own } of KIRO_PROJECTS) {
      test.skipIf(noShells)(`${row.name}, a project with ${holds}: zsh removes what bash removes, without a complaint${skipped}`, () => {
        expect(onThePage(row).block, "the page says what is run here").toEqual(row.block);
        const there = [...old, ...own];
        const inBash = lineByLine(bash, row.block, there);
        expect(there.filter((file) => inBash.files.includes(`your-project/${file}`)), "bash leaves the person's own").toEqual(own);
        expect(inBash.err).toBe("");
        const inZsh = lineByLine(zshAtItsPrompt, row.block, there);
        expect(inZsh.files, inZsh.err).toEqual(inBash.files);
        expect(inZsh.calls, inZsh.err).toEqual(inBash.calls);
        // Its prompts are in there too, so only its complaints are looked for.
        expect(inZsh.err.match(/zsh: .*/g) ?? []).toEqual([]);
      });
    }
  }

  // Were this zsh to take comments, the cases above would pass on a block that still held them.
  test.skipIf(noShells)(`the zsh of these cases hands the words after a # to the command${skipped}`, () => {
    const at = newCase();
    expect(run(zshAtItsPrompt.program ?? "", zshAtItsPrompt.args, at, at.env, "echo one # two\n").out).toBe("one # two\n");
  });
});
