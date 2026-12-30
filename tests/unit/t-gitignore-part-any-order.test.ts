// covers: tool:aidlc-init, function:sameLinesInAnyOrder, function:releaseBlocksCovering, function:unionBlocks
//
// Two teammates on one project, each with another harness, commit .gitignore
// and not the harness folders. The parts two harnesses write can hold the very
// same lines in another order, and config used to refuse one teammate after
// the other for it ("managed block was locally modified"), though nobody had
// edited anything. Config takes such a part as it is:
//   - the file is not written, so there is nothing to commit and nothing for
//     the other teammate to pull, and the record keeps the next run quiet;
//   - a real change in the part (a line added, taken out or doubled, a comment)
//     is refused as before, --force writes the shipped part, and a release that
//     changes a line is written;
//   - .gitattributes, where the last matching line wins, keeps its own rule.
// Each person is a folder of their own; a pull is the other's .gitignore.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  releaseBlocksCovering,
  releaseBlocksPath,
  sameLinesInAnyOrder,
  sha256Lf,
  unionBlocks,
} from "../../core/tools/aidlc-distribution.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const HARNESS_DIRS: Record<string, string> = {
  claude: ".claude", codex: ".codex", copilot: ".aidlc", cursor: ".cursor", kiro: ".kiro", "kiro-ide": ".kiro", opencode: ".aidlc",
};
const HARNESSES = Object.keys(HARNESS_DIRS);
const release = (harness: string): string => join(REPO_ROOT, "dist-release", harness);
const PARTS = JSON.parse(
  readFileSync(releaseBlocksPath(join(release("claude"), ".claude"), "gitignore"), "utf-8"),
) as Record<string, string>;

const BEGIN = "# BEGIN AI-DLC:gitignore";
const END = "# END AI-DLC:gitignore";
// The person's own lines, on both sides of AI-DLC's part.
const ABOVE = "node_modules/\n*.log\n\n";
const BELOW = "scratch.txt\n";
const file = (body: string): string => `${ABOVE}${BEGIN}\n${body.trim()}\n${END}\n${BELOW}`;
const union = (...harnesses: string[]): string =>
  unionBlocks(harnesses.map((distribution) => ({ distribution, text: PARTS[distribution] })));
// The same 30 lines: as Kiro IDE writes them, and as Codex and Kiro IDE do together.
const KIRO_ORDER = file(PARTS["kiro-ide"]);
const OTHER_ORDER = file(union("codex", "kiro-ide"));

const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function temp(): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "aidlc-any-order-"));
  temporary.push(path);
  return path;
}

function clone(gitignore: string): string {
  const project = temp();
  mkdirSync(join(project, ".git"));
  pull(project, gitignore);
  return project;
}
const pull = (project: string, gitignore: string): void => writeFileSync(join(project, ".gitignore"), gitignore);
const gitignore = (project: string): string => readFileSync(join(project, ".gitignore"), "utf-8");

function config(project: string, harness: string, extra: string[] = [], from = release(harness)): { status: number; text: string } {
  const result = spawnSync(process.execPath, [
    INIT, "config", "--project-dir", project, "--from", from, "--harness", typedHarnessName(harness), "--mcp", "none", ...extra,
  ], { cwd: project, encoding: "utf-8", timeout: NATIVE_STARTUP_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, text: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// Config goes through and leaves .gitignore as `expected`.
function settles(project: string, harness: string, expected: string, extra: string[] = [], from?: string): void {
  const result = config(project, harness, extra, from);
  expect(result.status, `${harness}: ${result.text}`).toBe(0);
  expect(gitignore(project), `${harness} left .gitignore`).toBe(expected);
}

function refuses(project: string, harness: string, reason: string, what: string): void {
  const before = gitignore(project);
  const result = config(project, harness);
  expect(result.status, `${what}: ${result.text}`).toBe(4);
  expect(result.text, what).toContain(`.gitignore (${reason})`);
  expect(gitignore(project), what).toBe(before);
}

type Recorded = { hash: string; combined?: string[] };
const recorded = (project: string, harness: string): Recorded =>
  (JSON.parse(readFileSync(join(project, HARNESS_DIRS[harness], "tools", "data", "aidlc-manifest.json"), "utf-8")) as {
    rootContributions: Record<string, Recorded>;
  }).rootContributions[".gitignore"];
type Action = { path: string; action: string; detail?: string };
const actionOn = (path: string, json: string): Action | undefined =>
  (JSON.parse(json) as { data: { actions: Action[] } }).data.actions.find((item) => item.path === path);
const gitignoreAction = (json: string): Action | undefined => actionOn(".gitignore", json);
const partHash = (text: string): string => sha256Lf(text.slice(text.indexOf(BEGIN), text.indexOf(END) + END.length));

describe("AI-DLC's .gitignore part with the same lines in another order", () => {
  test("Kiro IDE, then Codex on a fresh clone: neither writes .gitignore or is refused, turn after turn", () => {
    const kiro = clone(ABOVE + BELOW);
    settles(kiro, "kiro-ide", `${ABOVE}${BELOW}\n${BEGIN}\n${PARTS["kiro-ide"].trim()}\n${END}\n`);
    const shared = gitignore(kiro);
    const codex = clone(shared);
    for (let round = 1; round <= 3; round++) {
      settles(codex, "codex", shared);
      pull(kiro, gitignore(codex));
      settles(kiro, "kiro-ide", shared);
      pull(codex, gitignore(kiro));
    }
    expect(recorded(codex, "codex").combined).toEqual(["kiro-ide"]);
  });

  test("Codex, then Kiro IDE on a fresh clone: Kiro IDE's four lines go in once, then nobody writes or is refused", () => {
    const codex = clone(file(PARTS.codex));
    settles(codex, "codex", file(PARTS.codex));
    const kiro = clone(gitignore(codex));
    settles(kiro, "kiro-ide", KIRO_ORDER);
    for (let round = 1; round <= 3; round++) {
      pull(codex, gitignore(kiro));
      settles(codex, "codex", KIRO_ORDER);
      pull(kiro, gitignore(codex));
      settles(kiro, "kiro-ide", KIRO_ORDER);
    }
    expect(recorded(codex, "codex").combined).toEqual(["kiro-ide"]);
  });

  test("both harnesses in one folder: the second leaves the order it finds, both records say so, and each refresh is quiet", () => {
    for (const text of [KIRO_ORDER, OTHER_ORDER]) {
      const project = clone(text);
      for (const harness of ["kiro-ide", "codex", "kiro-ide", "codex"]) settles(project, harness, text);
      expect(recorded(project, "kiro-ide").hash).toBe(partHash(text));
      expect(recorded(project, "codex").hash).toBe(partHash(text));
    }
  });

  test("the plan of the second person says the file stays, and writes nothing", () => {
    const codex = clone(KIRO_ORDER);
    const result = config(codex, "codex", ["--dry-run", "--json"]);
    expect(result.status, result.text).toBe(0);
    expect(gitignoreAction(result.text)).toEqual({ path: ".gitignore", action: "preserve" });
    expect(gitignore(codex)).toBe(KIRO_ORDER);
    expect(existsSync(join(codex, ".codex"))).toBe(false);
  });

  test("the order a teammate with both harnesses wrote is taken as it is, in any line ending, and the record is that text's", () => {
    const kiro = clone(KIRO_ORDER);
    settles(kiro, "kiro-ide", KIRO_ORDER);
    const crlf = OTHER_ORDER.replaceAll("\n", "\r\n");
    const mixedEndings = OTHER_ORDER.replace("aidlc/diagnostics/\n", "aidlc/diagnostics/\r\n");
    for (const text of [OTHER_ORDER, crlf, mixedEndings, KIRO_ORDER]) {
      pull(kiro, text);
      // Twice: a record that did not follow would have the second run write its own order back.
      settles(kiro, "kiro-ide", text);
      settles(kiro, "kiro-ide", text);
      expect(recorded(kiro, "kiro-ide").hash).toBe(partHash(text));
    }
    // Pulled first, with that order on no record yet: the record is still the
    // LF form's, so two machines write the same one.
    for (const text of [crlf, mixedEndings]) {
      const fresh = clone(KIRO_ORDER);
      settles(fresh, "kiro-ide", KIRO_ORDER);
      pull(fresh, text);
      settles(fresh, "kiro-ide", text);
      settles(fresh, "kiro-ide", text);
      expect(recorded(fresh, "kiro-ide").hash).toBe(partHash(OTHER_ORDER));
    }
  });

  test("--force writes the shipped order, and the teammate takes that as it is", () => {
    const codex = clone(OTHER_ORDER);
    settles(codex, "codex", OTHER_ORDER);
    const kiro = clone(KIRO_ORDER);
    settles(kiro, "kiro-ide", KIRO_ORDER);
    pull(kiro, OTHER_ORDER);
    settles(kiro, "kiro-ide", KIRO_ORDER, ["--force"]);
    pull(codex, gitignore(kiro));
    settles(codex, "codex", KIRO_ORDER);
  });

  test("a changed part is refused as before, in its own order and in another", () => {
    const kiro = clone(KIRO_ORDER);
    settles(kiro, "kiro-ide", KIRO_ORDER);
    for (const [order, text] of [["own", KIRO_ORDER], ["other", OTHER_ORDER]]) {
      for (const [what, changed] of [
        ["a line added", text.replace(END, `mine/\n${END}`)],
        ["a line taken out", text.replace("aidlc/diagnostics/\n", "")],
        ["a line twice", text.replace(END, `aidlc/diagnostics/\n${END}`)],
        ["a comment added", text.replace(END, `# ours\n${END}`)],
        ["a blank line added", text.replace("aidlc/diagnostics/\n", "aidlc/diagnostics/\n\n")],
        ["a line spelled another way", text.replace("aidlc/diagnostics/\n", "/aidlc/diagnostics/\n")],
      ]) {
        expect(changed, what).not.toBe(text);
        pull(kiro, changed);
        refuses(kiro, "kiro-ide", "managed block was locally modified", `${what}, ${order} order`);
      }
    }
    // On a fresh clone, too; a line fewer is also what an earlier release wrote.
    for (const changed of [KIRO_ORDER.replace(END, `mine/\n${END}`), KIRO_ORDER.replace("repos.local.json\n", "")]) {
      refuses(clone(changed), "codex", "managed block has no ownership baseline", "a fresh clone");
    }
  });

  test("a release that changes a line is written over either order; one that only moves lines is not", () => {
    const newer = (change: (part: string) => string): string => {
      const root = temp();
      cpSync(release("kiro-ide"), root, { recursive: true });
      for (const path of [join(root, ".gitignore"), join(root, ".kiro", "tools", "data", "root-blocks", "gitignore")]) {
        writeFileSync(path, change(readFileSync(path, "utf-8")));
      }
      return root;
    };
    const noted = (part: string): string => part.replace("# AI-DLC: local working files", "# AI-DLC: files of this computer");
    const grown = (part: string): string => `${part.trim()}\naidlc/.aidlc-new-file\n`;
    const moved = (part: string): string => `${part.trim().split("\n").reverse().join("\n")}\n`;
    const changedReleases = [[newer(noted), noted], [newer(grown), grown]] as const;
    const movedRelease = newer(moved);
    for (const text of [KIRO_ORDER, OTHER_ORDER]) {
      for (const [from, change] of changedReleases) {
        const kiro = clone(KIRO_ORDER);
        settles(kiro, "kiro-ide", KIRO_ORDER);
        pull(kiro, text);
        settles(kiro, "kiro-ide", text);
        settles(kiro, "kiro-ide", text, [], movedRelease);
        // In one config, though the record is of an order config did not write.
        settles(kiro, "kiro-ide", file(change(PARTS["kiro-ide"])), [], from);
      }
    }
  });

  test("lines of .gitattributes put in another order are the person's change, as before", () => {
    const project = clone(ABOVE);
    settles(project, "claude", `${ABOVE}\n${BEGIN}\n${PARTS.claude.trim()}\n${END}\n`);
    const path = join(project, ".gitattributes");
    const lines = readFileSync(path, "utf-8").trim().split("\n");
    const swapped = `${[...lines.slice(0, -3), ...lines.slice(-3, -1).reverse(), ...lines.slice(-1)].join("\n")}\n`;
    expect(swapped).not.toBe(readFileSync(path, "utf-8"));
    writeFileSync(path, swapped);
    const result = config(project, "claude", ["--json"]);
    expect(result.status, result.text).toBe(0);
    expect(actionOn(".gitattributes", result.text)).toEqual({ path: ".gitattributes", action: "preserve", detail: "left as it is: managed block was locally modified" });
    expect(readFileSync(path, "utf-8")).toBe(swapped);
  });

  describe("every harness, after another one was added", () => {
    const projects = new Map<string, string>();
    beforeAll(() => {
      for (const harness of HARNESSES) {
        const project = clone(file(PARTS[harness]));
        settles(project, harness, file(PARTS[harness]));
        projects.set(harness, project);
      }
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

    // What `me` writes over a part it has no record of.
    const writes = (me: string, body: string): string => {
      const found = releaseBlocksCovering(body, PARTS[me], PARTS);
      expect(found, `${me} recognizes the part`).not.toBeNull();
      return unionBlocks([{ distribution: me, text: PARTS[me] }, ...(found ?? []).filter((part) => part.distribution !== me)]);
    };

    for (const first of HARNESSES) {
      test(`${first} is not refused`, () => {
        for (const second of HARNESSES.filter((name) => name !== first)) {
          const text = file(writes(second, PARTS[first].trim()));
          const project = projects.get(first) as string;
          pull(project, text);
          const result = config(project, first, ["--dry-run", "--json"]);
          expect(result.status, `${second} was added: ${result.text.slice(0, 600)}`).toBe(0);
        }
      });
    }

    test("with a third harness, too, the two texts differ in their order alone", () => {
      for (const first of HARNESSES) {
        for (const other of HARNESSES) {
          for (const added of HARNESSES) {
            if (new Set([first, other, added]).size < 3) continue;
            const text = writes(added, union(first, other));
            expect(sameLinesInAnyOrder(writes(first, text), text), `${first}, ${other}, then ${added}`).toBe(true);
          }
        }
      }
    });

    test("no part has a line that takes another back, so the order of its lines says nothing to git", () => {
      for (const harness of HARNESSES) {
        expect(PARTS[harness].split("\n").filter((line) => line.startsWith("!")), harness).toEqual([]);
      }
    });
  });
});
