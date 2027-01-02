// covers: function:leftOutAmong
//
// Where the project's files cannot all be read, AI-DLC offers to leave out what
// stands in the way, once the person says that it is not their code. These pin
// what it finds for each reason the look at the project can stop for: the
// folder most of the files are in, or the file or link itself, the words about
// it, and the command the agent runs on their yes; and where leaving a path out
// would mend nothing, that nothing is offered. The lines
// are put together here as each place puts them; t-left-out-while-open runs the
// places themselves.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { intentRepos, lastWorkspaceSourceFailure, workspaceSourceState } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { withAgentNotes } from "../../dist/claude/.claude/tools/aidlc-directive.ts";
import { buildOfferNames, buildOfferOver, buildSourceOffer, doctorSourceOffer, largestFoldersRead, planSourceOffer, sizeAlone, unreadSource } from "../../dist/claude/.claude/tools/aidlc-source-offer.ts";
import * as words from "../../dist/claude/.claude/tools/aidlc-source-words.ts";
import { PlanApprovalUnbindableError, type UnreadPlans } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { cleanupTestProject, createTestProject, resetAidlcEnv, seededStateFile } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();

const WINDOWS = process.platform === "win32";
/** Reads a folder whatever its permissions say. */
const ROOT = process.getuid?.() === 0;
const LIMITS = ["AIDLC_TEST_SOURCE_MAX_ENTRIES", "AIDLC_TEST_SOURCE_MAX_DIRECTORIES", "AIDLC_TEST_SOURCE_MAX_SYMLINKS"] as const;
const created: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const name of LIMITS) delete process.env[name];
  while (locked.length) chmodSync(locked.pop() as string, 0o755);
  while (created.length) cleanupTestProject(created.pop());
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-")));
  created.push(dir);
  return dir;
}
function put(root: string, path: string, body = "x\n"): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
function many(root: string, dir: string, count: number): void {
  for (let at = 0; at < count; at++) put(root, `${dir}/${at}.bin`);
}
/** One file of the person's own, and what the case puts beside it. */
function project(fill: (root: string) => void): string {
  const root = folder();
  put(root, "src/main.ts");
  fill(root);
  return root;
}
const link = (root: string, at: string, to: string): void => {
  mkdirSync(dirname(join(root, at)), { recursive: true });
  symlinkSync(to, join(root, at), WINDOWS ? "junction" : "dir");
};
/** The project cannot all be read, for this reason. */
function unread(root: string, code: string): ReturnType<typeof unreadSource> {
  expect(workspaceSourceState(root)).toBeNull();
  expect(lastWorkspaceSourceFailure()?.code).toBe(code as never);
  return unreadSource(root);
}
const command = (path: string): string => `source leave-out ${path} --message <id>\`, then run next.`;

const MORE = "there are more of them than AI-DLC can check (250,000 files and folders or 4 GB)";

describe("the size is the matter: the folder most of it is in", () => {
  test("too many files, in one folder", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const found = unread(project((root) => many(root, "data/cache", 60)), "budget-entries");
    expect(found).toMatchObject({ why: `${MORE}. Most of what it met is in data/cache (60 files)`, path: "data/cache", kind: "folder" });
    expect(found?.repair).toStartWith("If the person says that the folder is not their code, run `");
    expect(found?.repair).toEndWith(command("data/cache"));
  });

  test("too many files, in no one folder: the largest is named, and not called most of it", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const found = unread(project((root) => {
      many(root, "a", 20);
      many(root, "b", 21);
      many(root, "c", 20);
    }), "budget-entries");
    expect(found).toMatchObject({ why: `${MORE}. The largest folder it met is b (21 files)`, path: "b" });
  });

  test("a folder git leaves out is said to be one: what git tracks is most likely their code", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const root = project((dir) => {
      many(dir, "data/cache", 60);
      put(dir, ".gitignore", "data/cache/\n");
    });
    expect(spawnSync("git", ["-C", root, "init", "-q"]).status).toBe(0);
    expect(unread(root, "budget-entries")?.why).toBe(`${MORE}. Most of what it met is in data/cache (60 files, ignored by git)`);
  });

  // The look leaves these out, so naming one would send them to a folder that is not the matter.
  test("what the look leaves out is not counted: tools' folders, build outputs, the list's own, AI-DLC's", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "12";
    const found = unread(project((root) => {
      for (const dir of ["web/node_modules/x", "web/dist", "php/vendor", "net/packages/A.1.0", "svc/obj", "old", "aidlc", ".claude"]) many(root, dir, 30);
      put(root, ".claude/tools/data/harness.json", '{"name":"claude"}\n');
      put(root, "php/composer.json", "{}\n");
      put(root, "net/App.sln", "\n");
      put(root, "net/packages/A.1.0/A.1.0.nupkg", "x\n");
      put(root, "svc/Svc.csproj");
      put(root, ".aidlc-source-paths.json", '{"version":1,"exclude":["old"]}\n');
      many(root, "data", 13);
    }), "budget-entries");
    expect(found?.why).toBe(`${MORE}. Most of what it met is in data (13 files)`);
  });

  test("a folder whose name starts with a dot is read like any other, unless AI-DLC is installed in it", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    expect(unread(project((root) => many(root, ".yarn/cache", 60)), "budget-entries")?.why).toBe(`${MORE}. Most of what it met is in .yarn/cache (60 files)`);
  });

  // The look reads what the list's paths name in a folder that is left out, and
  // it counts there; leaving out another folder would mend nothing.
  test.each([
    ["a build's output", "dist/gen", undefined],
    ["a folder the list leaves out", "data/keep", ["data"]],
    ["a folder in the count", "data/keep", undefined],
  ])("the size is in what the paths list names, in %s: their code is not offered in its place", (_name, named, exclude) => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const root = project((dir) => {
      many(dir, named, 60);
      many(dir, "src", 5);
      put(dir, ".aidlc-source-paths.json", JSON.stringify({ version: 1, paths: [named], ...(exclude === undefined ? {} : { exclude }) }));
    });
    expect(unread(root, "budget-entries")).toBeNull();
    expect(largestFoldersRead(root)).toEqual([]);
  });

  test("the paths list names a small part, and the size is somewhere else: that folder is offered, less what the list keeps in it", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const root = project((dir) => {
      many(dir, "dist/gen", 5);
      many(dir, "data/cache", 60);
      many(dir, "data/cache/ours", 7);
      put(dir, ".aidlc-source-paths.json", '{"version":1,"paths":["dist/gen","data/cache/ours"]}');
    });
    expect(unread(root, "budget-entries")?.why).toBe(`${MORE}. Most of what it met is in data/cache (60 files)`);
  });

  /** A project whose work covers these repositories, each mapped to its folder. */
  function withRepos(repos: Readonly<Record<string, string>>, fill: (root: string) => void): string {
    const root = createTestProject();
    created.push(root);
    const registry = join(root, "aidlc", "spaces", "default", "intents", "intents.json");
    const intents = JSON.parse(readFileSync(registry, "utf-8")) as { repos?: string[] }[];
    intents[0].repos = Object.keys(repos);
    writeFileSync(registry, JSON.stringify(intents));
    put(root, "repos.json", JSON.stringify({ repos: Object.entries(repos).map(([name, path]) => ({ name, path })) }));
    put(root, relative(root, seededStateFile(root)), "# AI-DLC State Tracking\n");
    expect(intentRepos(root)).toEqual(Object.keys(repos));
    fill(root);
    return root;
  }

  test("a repository of the work that is the project's own folder: AI-DLC's folders are not counted, and the path is the one the command says", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const root = withRepos({ api: "." }, (dir) => {
      many(dir, "aidlc/knowledge", 80);
      many(dir, "data/cache", 60);
    });
    expect(unread(root, "budget-entries")).toMatchObject({ why: `${MORE}. Most of what it met is in data/cache (60 files)`, path: "data/cache" });
    expect(largestFoldersRead(root)).toEqual(["data/cache (60 files)"]);
  });

  test("several repositories: the one that is too large is counted alone, and a folder beside them is not read at all", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const root = withRepos({ api: "api", web: "web" }, (dir) => {
      many(dir, "api/src", 3);
      many(dir, "web/data", 60);
      many(dir, "notes", 90);
    });
    expect(unread(root, "budget-entries")).toMatchObject({ why: `${MORE}. Most of what it met is in web/data (60 files)`, path: "web/data" });
    expect(largestFoldersRead(root)).toEqual(["web/data (60 files)"]);
  });

  test("a link to a folder is one link, and what is behind it is not counted", () => {
    const outside = folder();
    many(outside, "t", 60);
    const root = project((dir) => {
      many(dir, "data", 20);
      link(dir, "shared", join(outside, "t"));
    });
    expect(largestFoldersRead(root)).toEqual(["data (20 files)"]);
  });

  test("too many folders", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_DIRECTORIES = "20";
    const found = unread(project((root) => {
      for (let at = 0; at < 30; at++) put(root, `data/cache/${at}/one.bin`);
    }), "budget-directories");
    expect(found?.why).toBe("there are more folders than AI-DLC can check (100,000). Most of what it met is in data/cache (30 folders)");
  });

  test("too many links", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_SYMLINKS = "5";
    const found = unread(project((root) => {
      for (let at = 0; at < 9; at++) link(root, `data/links/${at}`, join(root, "src"));
    }), "budget-symlinks");
    expect(found?.why).toBe("there are more links than AI-DLC can check (100,000). Most of what it met is in data/links (9 links)");
  });

  // A file that is long and empty: Windows would set the whole size aside on the disk.
  test.skipIf(WINDOWS)("too many bytes", () => {
    const found = unread(project((root) => {
      for (const part of ["a", "b", "c"]) {
        put(root, `data/dumps/${part}.sql`, "");
        truncateSync(join(root, `data/dumps/${part}.sql`), 1_861_152_495);
      }
    }), "budget-bytes");
    expect(found?.why).toBe(`${MORE}. Most of what it met is in data/dumps (5.2 GB)`);
  });
});

describe("one file or link is the matter: that one", () => {
  test("a link that leads to too much: the link, not the file behind it", () => {
    const outside = folder();
    put(outside, "in/big.ts", "");
    truncateSync(join(outside, "in/big.ts"), 65 * 1024 * 1024);
    const found = unread(project((root) => link(root, "lib/shared", outside)), "source-only-budget");
    expect(found).toMatchObject({ why: "a link in the project leads to more files than AI-DLC can check there (10,000 files or 64 MB): lib/shared", path: "lib/shared", kind: "link" });
    expect(found?.repair).toStartWith("If the person says that the path is not their code, run `");
    expect(found?.repair).toEndWith(command("lib/shared"));
  });

  test.skipIf(WINDOWS)("a link that leads in a circle", () => {
    const found = unread(project((root) => symlinkSync("a", join(root, "a"))), "symlink-loop");
    expect(found).toMatchObject({ why: "a link in the project leads in a circle: a", path: "a", kind: "link" });
  });

  test.skipIf(WINDOWS || ROOT)("a folder or a file that cannot be read, and a link that leads to one", () => {
    const lock = (path: string): void => {
      chmodSync(path, 0);
      locked.push(path);
    };
    const dir = unread(project((root) => {
      put(root, "data/locked/a.bin");
      lock(join(root, "data/locked"));
    }), "unreadable");
    expect(dir).toMatchObject({ why: "one of them can't be read: data/locked", path: "data/locked", kind: "path" });
    const file = unread(project((root) => {
      put(root, "key.txt");
      lock(join(root, "key.txt"));
    }), "unreadable");
    expect(file).toMatchObject({ path: "key.txt", kind: "path" });
    // On macOS a link straight to a locked folder is one that leads nowhere: there Bun opens
    // the path to read for the realpathSync that resolveSourceSymlinkTarget (aidlc-lib.ts) asks.
    for (const shut of process.platform === "darwin" ? ["t/in"] : ["t/in", "t"]) {
      const outside = folder();
      put(outside, "t/in/a.ts");
      lock(join(outside, shut));
      const linked = unread(project((root) => link(root, "shared", join(outside, "t"))), "unreadable");
      expect(linked).toMatchObject({ why: "one of them can't be read: shared", path: "shared", kind: "link" });
    }
  });

  test("a name with a space or a quote in it is one word of the command", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const found = unread(project((root) => many(root, "old scans", 60)), "budget-entries");
    expect(found?.path).toBe("old scans");
    expect(found?.repair).toMatch(/leave-out ['"]old scans['"] --message <id>/);
  });
});

// That long and empty: Windows would set the whole size aside on the disk.
const gigabytes = (root: string, path: string, count: number): void => {
  put(root, path, "");
  truncateSync(join(root, path), count * 1024 ** 3);
};
describe.skipIf(WINDOWS)("the size is the matter: one file that is most of it", () => {
  test.each(["backup.zip", "src/dump.sql", "models/a.gguf"])("%s is named, and not its folder or another", (file) => {
    const found = unread(project((root) => {
      many(root, "data", 20);
      gigabytes(root, file, 5);
    }), "budget-bytes");
    expect(found).toMatchObject({ why: `${MORE}. Most of what it met is ${file} (5.0 GB)`, path: file, kind: "file" });
    expect(found?.repair).toStartWith("If the person says that the file is not their code, run `");
    expect(planSourceOffer("I can't yet:", found, null)).toContain("(5.0 GB). If that file is not your code, I can leave it out; what changes in it is then no longer " +
      "checked or reviewed. ");
    expect(buildSourceOffer(found)).toContain("(5.0 GB). If that file is not your code, tell me and I'll leave it out");
  });

  test("several large files in one folder: the folder is named", () => {
    const found = unread(project((root) => {
      for (const name of ["a", "b", "c"]) gigabytes(root, `models/${name}.gguf`, 2);
    }), "budget-bytes");
    expect(found).toMatchObject({ why: `${MORE}. Most of what it met is in models (6.0 GB)`, path: "models", kind: "folder" });
  });
});

describe("leaving a path out would mend nothing: nothing is offered", () => {
  test("most lies in the project's own folder, and the largest folder holds little of it", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    expect(unread(project((root) => {
      for (let at = 0; at < 60; at++) put(root, `${at}.bin`);
      many(root, "docs", 5);
    }), "budget-entries")).toBeNull();
    if (WINDOWS) return;
    delete process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES;
    expect(unread(project((root) => {
      for (const name of ["a.zip", "b.zip", "c.zip"]) gigabytes(root, name, 2);
    }), "budget-bytes")).toBeNull();
  });

  test("the list itself cannot be used", () => {
    expect(unread(project((root) => put(root, ".aidlc-source-paths.json", "{")), "registered-sources-invalid")).toBeNull();
  });

  test("the list's own paths name the folder, which wins over leaving it out", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    expect(unread(project((root) => {
      many(root, "data/cache", 60);
      put(root, ".aidlc-source-paths.json", '{"version":1,"paths":["data/cache"]}\n');
    }), "budget-entries")).toBeNull();
  });

  test("a path the list names leads nowhere", () => {
    expect(unread(project((root) => {
      link(root, "gen", join(root, "nowhere"));
      put(root, ".aidlc-source-paths.json", '{"version":1,"paths":["gen"]}\n');
    }), "dangling-symlink")).toBeNull();
  });

  test("everything lies in the project's own folder, so there is no folder to name", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    expect(unread(project((root) => {
      for (let at = 0; at < 60; at++) put(root, `${at}.bin`);
    }), "budget-entries")).toBeNull();
  });
});

describe("the lines, as each place puts them together", () => {
  const big = { why: `${MORE}. Most of what it met is in data/cache (60 files)`, path: "data/cache", kind: "folder", repair: "run it" } as const;
  const one = { why: "one of them can't be read: key.txt", path: "key.txt", kind: "path", repair: "run it" } as const;
  const BUILD_ANYWAY = "If you want the plan built anyway, say so, and it is recorded as your approval with no check of the project's files.";

  test("the plan question, with and without what they should know first", () => {
    expect(planSourceOffer("I can't yet:", big, null)).toBe(`I can't yet: ${big.why}. If that folder is not your code, I can leave it out; ` +
      `what changes in it is then no longer checked or reviewed. ${BUILD_ANYWAY}`);
    expect(planSourceOffer("I can't yet:", one, "One thing first: this.")).toBe("I can't yet: one of them can't be read: key.txt. If it is not your code, " +
      `I can leave it out, or you can put it right. One thing first: this. ${BUILD_ANYWAY}`);
    expect(planSourceOffer("I can't yet:", null, null)).toBeNull();
  });

  test("a plan they have approved: a yes builds it, and is no approval", () => {
    expect(planSourceOffer("I can't:", big, null, true)).toEndWith(" If you want it built anyway, say so, and it is built with no check of the project's files.");
  });

  test("a build that starts without the check", () => {
    expect(buildSourceOffer(big)).toBe(`Building without a check of the project's files: ${big.why}. If that folder is not your code, tell me ` +
      "and I'll leave it out, so they can be checked from then on.");
    expect(buildSourceOffer(one)).toContain("one of them can't be read: key.txt. If it is not your code, tell me");
  });

  test("a build's offer is over once what it names is left out, or a folder around that", () => {
    const at = (why: string, kind: "folder" | "file" | "path") => buildSourceOffer({ why, path: "", kind, repair: "" }) as string;
    const folder = at(`${MORE}. Most of what it met is in web/old scans (6.0 GB, ignored by git)`, "folder");
    const file = at(`${MORE}. Most of what it met is data/big.bin (5.0 GB)`, "file");
    const unread = at("one of them can't be read: data/locked", "path");
    for (const [line, path] of [[folder, "web/old scans"], [folder, "web"], [file, "data/big.bin"], [file, "data"], [unread, "data/locked"], [unread, "data"]]) {
      expect(buildOfferNames(line, path), `${path}: ${line}`).toBe(true);
    }
    for (const [line, path] of [[folder, "old scans"], [folder, "scans"], [folder, "web/old"], [folder, "web/old scans/2019"], [file, "big.bin"], [file, "dat"], [unread, "locked"]]) {
      expect(buildOfferNames(line, path), `${path}: ${line}`).toBe(false);
    }
    expect(buildOfferNames("data/cache is left out from now on: what changes in it is no longer checked or reviewed.", "data/cache")).toBe(false);
  });

  // The path is read back from the line, so each line here is the one the look itself words: other words there turn these red.
  // t-left-out-while-open has the folder most of it is in.
  const SHAPES: [string, boolean, string, string, (root: string) => void][] = [
    ["one large file", WINDOWS, "budget-bytes", "backup.zip", (root) => gigabytes(root, "backup.zip", 5)],
    ["the largest folder, which is not most of it", false, "budget-entries", "b", (root) => { many(root, "a", 20); many(root, "b", 21); many(root, "c", 20); }],
    ["a folder that cannot be read", WINDOWS || ROOT, "unreadable", "data/locked", (root) => {
      put(root, "data/locked/a.bin");
      chmodSync(join(root, "data/locked"), 0);
      locked.push(join(root, "data/locked"));
    }],
  ];
  for (const [shape, skipped, code, path, fill] of SHAPES) {
    test.skipIf(skipped)(`a build's offer on ${shape} is over once the list leaves that out`, () => {
      if (code === "budget-entries") process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
      const root = project(fill);
      const line = buildSourceOffer(unread(root, code)) as string;
      expect(buildOfferOver(root)(line), line).toBe(false);
      put(root, ".aidlc-source-paths.json", JSON.stringify({ version: 1, paths: [], exclude: [path] }));
      expect(buildOfferOver(root)(line), line).toBe(true);
    });
  }

  test("doctor, whose row names the path before it", () => {
    expect(doctorSourceOffer(big)).toBe("If data/cache is not your code, ask the assistant in chat to leave it out.");
    expect(doctorSourceOffer({ ...one, path: "shared", kind: "link" }))
      .toBe("If shared is not your code, ask the assistant in chat to leave it out, or remove the link.");
  });
});

describe("the agent's step on a yes comes beside every line that offers it, and in none of them", () => {
  const big = { why: `${MORE}. Most of what it met is in data/cache (60 files)`, path: "data/cache", kind: "folder", repair: "run it" } as const;
  const one = { why: "one of them can't be read: key.txt", path: "key.txt", kind: "path", repair: "run it" } as const;
  const here = { unattended: false, unreadNow: true };
  const nobody = { unattended: true, unreadNow: true };
  const atEnd = (then: string, review: typeof here) => words.unreadBoundaryStep({ checkout: null, then, ...review });
  const LINES: [string, string | null][] = [
    ["the plan question, a folder", planSourceOffer("I can't yet:", big, null)],
    ["the plan question, a file that cannot be read", planSourceOffer("I can't yet:", one, null)],
    ["the start of a build", buildSourceOffer(big)],
    ["a changed path at the end of a stage", words.notSourceLine({ list: ".aidlc-source-paths.json", lastOfThree: true })],
    ["the choice to redo an approved stage", words.keepApprovalLine(here)],
    ["an approved stage whose files cannot be read", words.approvedUnreadRepair({ stage: "code-generation", jump: "/aidlc --stage code-generation", cost: "", ...here })],
    ["the end of a stage whose files cannot be read", atEnd(".", here)],
  ];
  const NOTE = /^When the person says that what is named here is not their code, run `[^`]+ engine source leave-out <path> --message <id>` with the message they said it in/;

  test.each(LINES)("%s", (_where, line) => {
    expect(line).not.toBeNull();
    expect(line).not.toMatch(/leave-out|--message/);
    // As a step of the engine carries it: beside the line, whichever field the line is in. The step is found by the
    // words of the offer, so a line that offers in other words loses its note, and this case fails.
    for (const directive of [
      { kind: "error", message: line }, { kind: "run-stage", change_notices: [line] },
      { kind: "ask", question: "How do you want to go on?", choices: [{ label: "Redo it", detail: line }] },
      { kind: "ask", question: "How do you want to go on?", remedies: [{ op: "restore-or-jump", action: line }] },
    ]) {
      const sent = withAgentNotes(directive, "bun x/aidlc-orchestrate.ts") as { offer_note?: string };
      expect(sent.offer_note, JSON.stringify(directive)).toMatch(NOTE);
    }
    expect(words.offerStep(line as string)).toMatch(NOTE);
  });

  test("a step that knows the path keeps the command for that path", () => {
    expect(withAgentNotes({ kind: "error", message: LINES[0][1], offer_note: "for data/cache" }, "bun x/aidlc-orchestrate.ts")).toMatchObject({ offer_note: "for data/cache" });
  });

  test("a line that offers nothing brings no step", () => {
    for (const line of [
      "Repair .aidlc-source-paths.json or the workspace source boundary.", "data/cache is left out from now on: what changes in it is no longer checked or reviewed.",
      atEnd(".", nobody), words.keepApprovalLine(nobody),
    ]) {
      expect(words.offerStep(line), line).toBeNull();
      expect(withAgentNotes({ kind: "error", message: line }, "bun x/aidlc-orchestrate.ts")).not.toHaveProperty("offer_note");
    }
  });
});

describe("a run nobody attends: the one line it stops with", () => {
  const before = process.env.AIDLC_UNATTENDED;
  afterEach(() => {
    if (before === undefined) delete process.env.AIDLC_UNATTENDED;
    else process.env.AIDLC_UNATTENDED = before;
  });
  const stop = (root: string, plans: UnreadPlans): string => {
    process.env.AIDLC_UNATTENDED = "1";
    expect(workspaceSourceState(root)).toBeNull();
    const stopped = new PlanApprovalUnbindableError(root, plans);
    expect(stopped.onYes).toBeUndefined();
    return stopped.message;
  };
  const only = (what: string): string => `Only the person can say whether ${what} is not their code, and nobody attends this run: stop here and name it in your report.`;

  test.each<[string, UnreadPlans["when"], UnreadPlans["units"], string]>([
    ["one Unit's plan", "ask", ["alpha"], "I can't ask for the approval of the plan for Unit alpha yet, as the project's files cannot all be checked"],
    ["one Unit's plan, just answered", "answer", ["alpha"], "I can't record the approval of the plan for Unit alpha yet, as the project's files cannot all be checked"],
    ["two Units' plans", "approved", ["alpha", "beta"], "I can't check the project's files against the plans approved for Units alpha and beta"],
    ["three Units' plans", "ask", ["alpha", "beta", "gamma"], "I can't ask for the approval of the plans for Units alpha, beta and gamma yet, as the project's files cannot all be checked"],
    ["the stage's plan", "approved", [null], "I can't check the project's files against the plan approved for Code Generation"],
  ])("%s", (_name, when, units, lead) => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    expect(stop(project((root) => many(root, "data/cache", 60)), { when, units }))
      .toBe(`${lead}: ${MORE}. Most of what it met is in data/cache (60 files). ${only("that folder")}`);
  });

  // Three stops send the run to doctor for the path, so its row says whose it is to say, and tells it to write no list.
  test("doctor's row: the path that could be left out, or, where the size is the matter and nothing stands out, what only they can say", () => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const row = (root: string): string => {
      const found = unread(root, "budget-entries");
      process.env.AIDLC_UNATTENDED = "1";
      return words.doctorSourceLine({ path: found?.path ?? null, unnamed: sizeAlone(found) !== null, offer: doctorSourceOffer(found), today: "Repair it.", last: " Last resort." });
    };
    expect(row(project((root) => many(root, "data/cache", 60)))).toBe("Only the person can say whether data/cache is not their code.");
    expect(row(project((root) => {
      for (let at = 0; at < 60; at++) put(root, `${at}.bin`);
    }))).toBe("Only the person can say what in this project is not their code.");
    const broken = project((root) => put(root, ".aidlc-source-paths.json", "{"));
    expect(unread(broken, "registered-sources-invalid")).toBeNull();
    expect(words.doctorSourceLine({ path: null, unnamed: sizeAlone(null) !== null, offer: null, today: "Repair it.", last: " Last resort." })).toBe("Repair it. Last resort.");
  });

  // The files lie flat, or in many small folders: the count names none, and what to leave out is theirs to say all the same.
  test.each<[string, UnreadPlans["when"], string, (root: string) => void]>([
    ["flat, a plan not approved yet", "ask", "I can't ask for the approval of the plan for Unit alpha yet, as the project's files cannot all be checked", (root) => {
      for (let at = 0; at < 60; at++) put(root, `${at}.bin`);
    }],
    ["in many small folders, a plan just answered", "answer", "I can't record the approval of the plan for Unit alpha yet, as the project's files cannot all be checked", (root) => {
      for (let at = 0; at < 30; at++) many(root, `data-${at}`, 2);
    }],
    ["flat, a plan approved before", "approved", "I can't check the project's files against the plan approved for Unit alpha", (root) => {
      for (let at = 0; at < 60; at++) put(root, `${at}.bin`);
    }],
  ])("%s, and nothing stands out: it stops there too, and is offered no build", (_name, when, lead, fill) => {
    process.env.AIDLC_TEST_SOURCE_MAX_ENTRIES = "40";
    const root = project(fill);
    process.env.AIDLC_UNATTENDED = "1";
    expect(workspaceSourceState(root)).toBeNull();
    const stopped = new PlanApprovalUnbindableError(root, { when, units: ["alpha"] });
    const SAY = "Only the person can say what in this project is not their code, and nobody attends this run: stop here and say so in your report.";
    expect(stopped.message).toBe(`${lead}: ${MORE}. ${SAY}`);
    expect(stopped.offersBuildAnyway).toBe(false);
    expect(stopped.remedies).toEqual([{ op: "repair-source-boundary", action: SAY, requiresHuman: true, executableNow: false }]);
    expect(words.unreadSourceNote(null, sizeAlone(null))).toBe("");
    // With somebody there they are asked which, and can have it built anyway.
    process.env.AIDLC_UNATTENDED = "0";
    const asked = new PlanApprovalUnbindableError(root, { when, units: ["alpha"], ahead: () => "One thing first: this." });
    const ASKED = {
      ask: ["I can't ask you to approve the plan yet. Your project is set to have its files checked before a build, and", "If you want the plan built anyway, say so, " +
        "and it is recorded as your approval with no check of the project's files."],
      answer: ["I couldn't record your approval yet. Your project is set to have its files checked before a build, and", "If you want the plan built anyway, say so, and it " +
        "is recorded as your approval with no check of the project's files."],
      approved: ["I can't check your project's files against the plan you approved:", "If you want it built anyway, say so, and it is built with no check of the project's files."],
    }[when];
    expect(asked.message).toBe(`${ASKED[0]} ${MORE}. If a folder or a file in your project is not your code, tell me which and I'll leave it out. One thing first: this. ${ASKED[1]}`);
    expect(asked.offersBuildAnyway).toBe(true);
    // Beside it the agent has the command, and no repair of the list to do by itself.
    const [repair] = asked.remedies;
    expect(repair).toMatchObject({ op: "repair-source-boundary", requiresHuman: true, executableNow: false });
    expect(repair.action).toMatch(/^If the person says that a folder or a file in the project is not their code, run `.* source leave-out <folder or file> --message <id>`, then run next\.$/);
    expect(words.unreadSourceNote(null, sizeAlone(null))).toBe(` ${repair.action}`);
    expect(asked.onYes).toBe(repair.action);
  });

  test.skipIf(WINDOWS)("one large file: the line names it", () => {
    expect(stop(project((root) => gigabytes(root, "backup.zip", 5)), { when: "ask", units: ["alpha"] })).toBe("I can't ask for the approval of the plan for Unit alpha " +
      `yet, as the project's files cannot all be checked: ${MORE}. Most of what it met is backup.zip (5.0 GB). ${only("that file")}`);
  });

  test.skipIf(WINDOWS)("a file or a link: the line names it", () => {
    expect(stop(project((root) => symlinkSync("a", join(root, "a"))), { when: "approved", units: [null] })).toBe("I can't check the project's files against the " +
      `plan approved for Code Generation: a link in the project leads in a circle: a. ${only("it")}`);
  });
});

describe("a look that takes too long: the largest folders it reads", () => {
  test("two at most, the larger first, each with whether git leaves it out", () => {
    const root = project((dir) => {
      many(dir, "data/cache", 60);
      many(dir, "docs/scans", 20);
      many(dir, "web/node_modules/x", 200);
      put(dir, ".gitignore", "data/cache/\n");
    });
    expect(spawnSync("git", ["-C", root, "init", "-q"]).status).toBe(0);
    expect(largestFoldersRead(root)).toEqual(["data/cache (60 files, ignored by git)", "docs/scans (20 files)"]);
  });

  test("a folder with less than a tenth of the files is not named, and with no folder none is", () => {
    expect(largestFoldersRead(project((dir) => many(dir, "data", 60)))).toEqual(["data (60 files)"]);
    // No entry leaves out what the list's own paths name, so it is no folder to ask about.
    expect(largestFoldersRead(project((dir) => {
      many(dir, "data", 60);
      many(dir, "docs", 20);
      put(dir, ".aidlc-source-paths.json", '{"version":1,"paths":["data"]}\n');
    }))).toEqual(["docs (20 files)"]);
    const flat = folder();
    for (let at = 0; at < 5; at++) put(flat, `${at}.txt`);
    expect(largestFoldersRead(flat)).toEqual([]);
  });
});
