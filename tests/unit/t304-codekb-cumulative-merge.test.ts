// covers: file:aidlc-common/stages/inception/reverse-engineering.md, file:knowledge/aidlc-developer-agent/re-artifacts.md, function:codekbSourceFingerprint, function:codekbStoreGeneration, subcommand:aidlc-utility:codekb-snapshot, subcommand:aidlc-utility:codekb-publish
//
// t304 - Focused Reverse Engineering rescans merge into the shared CodeKB
// without stale-source publication or concurrent lost updates.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  cleanupTestProject,
  createOrchestrationTestProject,
  createTestProject,
  DEFAULT_SPACE,
  removeWorkspaceRecord,
  REPO_ROOT,
  resetAidlcEnv,
  seededStateFile,
  seedStateFile,
  seedWorkspaceShell,
  toPortablePath,
} from "../harness/fixtures.ts";
import {
  codekbFingerprintExcludes,
  codekbScopeFingerprint,
  readIntentRegistry,
  writeIntentRegistry,
  writeSessionBinding,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { removePublishedCandidate } from "../../dist/claude/.claude/tools/aidlc-utility.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const UTILITY = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-utility.ts",
);
const ARTIFACT_NAMES = [
  "api-documentation.md",
  "architecture.md",
  "business-overview.md",
  "code-quality-assessment.md",
  "code-structure.md",
  "component-inventory.md",
  "dependencies.md",
  "reverse-engineering-timestamp.md",
  "technology-stack.md",
];

resetAidlcEnv();

const tempDirs: string[] = [];
const externalDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) cleanupTestProject(dir);
  for (const dir of externalDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProject(): string {
  const project = createTestProject();
  tempDirs.push(project);
  const result = spawnSync("git", ["init", "-q", project], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" });
  expect(result.status).toBe(0);
  return project;
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AWS_AIDLC_DEFAULT_SCOPE;
  return env;
}

function storeDir(project: string): string {
  return join(
    project,
    "aidlc",
    "spaces",
    DEFAULT_SPACE,
    "codekb",
    basename(project),
  );
}

function timestampBody(
  intent: string,
  paths: string[],
  components: string[],
  fingerprint: string,
): string {
  return [
    "# Reverse Engineering Timestamp",
    "",
    "## Scope of Analysis",
    "",
    "```yaml",
    "scope_version: 1",
    `kind: ${paths.includes("./") ? "full" : "partial"}`,
    `intent: ${intent}`,
    `fingerprint: ${fingerprint}`,
    "analyzed:",
    "  paths:",
    ...paths.map((path) => `    - ${path}`),
    "  components:",
    ...components.map((component) => `    - ${component}`),
    "shallow:",
    "  paths:",
    "```",
    "",
  ].join("\n");
}

function writeCandidate(
  dir: string,
  marker: string,
  intent: string,
  paths: string[],
  components: string[],
  fingerprint: string,
): void {
  mkdirSync(dir, { recursive: true });
  for (const name of ARTIFACT_NAMES) {
    writeFileSync(
      join(dir, name),
      name === "reverse-engineering-timestamp.md"
        ? timestampBody(intent, paths, components, fingerprint)
        : `# ${name}\n\n${marker}\n`,
      "utf-8",
    );
  }
}

function runUtility(
  project: string,
  args: string[],
  env: NodeJS.ProcessEnv = childEnv(),
) {
  return spawnSync(
    BUN,
    [UTILITY, ...args, "--project-dir", project],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
}

// The refusal's own words, as the agent reads them: the error line's text.
function refusalWords(result: { stdout: string; stderr: string }): string {
  const out = `${result.stdout}${result.stderr}`;
  for (const line of out.split("\n")) {
    try {
      const parsed = JSON.parse(line) as { error?: unknown };
      if (typeof parsed.error === "string") return parsed.error;
    } catch {
      // not the error line
    }
  }
  return out;
}

function snapshot(project: string, paths: string[]): {
  store_generation: string;
  source_fingerprint: string;
  paths: string[];
  head_commit: string;
} {
  const result = runUtility(project, [
    "codekb-snapshot",
    "--paths",
    paths.join(","),
    "--json",
  ]);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

function publish(
  project: string,
  candidate: string,
  paths: string[],
  baseline: { store_generation: string; source_fingerprint: string },
) {
  return runUtility(project, [
    "codekb-publish",
    "--staged",
    candidate,
    "--paths",
    paths.join(","),
    "--expect-store",
    baseline.store_generation,
    "--expect-source",
    baseline.source_fingerprint,
    "--json",
  ]);
}

function currentFingerprint(project: string, paths: string[]): string {
  const fingerprint = codekbScopeFingerprint(project, paths);
  expect(fingerprint).not.toBeNull();
  return fingerprint as string;
}

const STAGE = readFileSync(
  join(
    REPO_ROOT,
    "core",
    "aidlc-common",
    "stages",
    "inception",
    "reverse-engineering.md",
  ),
  "utf-8",
);
const ARTIFACTS = readFileSync(
  join(
    REPO_ROOT,
    "core",
    "knowledge",
    "aidlc-developer-agent",
    "re-artifacts.md",
  ),
  "utf-8",
);

describe("t304 cumulative CodeKB stage contract", () => {
  test("focused merges preserve prose and publish only through the CAS utility", () => {
    expect(STAGE).toContain(
      "a focused scan MERGES into the existing store so knowledge",
    );
    expect(STAGE).toContain("preserve prior sections outside it");
    expect(STAGE).toContain("codekb-snapshot");
    expect(STAGE).toContain("codekb-publish");
    expect(STAGE).toContain("No other step may write those nine shared files");
    // The utility clears its own staging directory, so no conductor is told
    // to run a recursive delete that Codex's exec policy refuses.
    expect(STAGE).toContain("never delete it by hand");
    expect(STAGE).not.toMatch(/delete that\s+repo's `\.aidlc-engine/);
  });

  test("artifact guidance carries matching merge and transaction rules", () => {
    expect(ARTIFACTS).toContain(
      "merge `analyzed.paths` and `analyzed.components` as the union",
    );
    expect(ARTIFACTS).toContain(
      "demote the store's prior analyzed paths into `shallow.paths`",
    );
    expect(ARTIFACTS).toContain("Never write a cumulative merge directly");
    expect(ARTIFACTS).toContain("Publish only through `codekb-publish`");
  });

  test("the scope block's template says how the tools read it, so no agent reads their source", () => {
    const facts = ARTIFACTS.replace(/\s+/g, " ");
    expect(facts).toContain("How the tools read this block (everything you need to fill it):");
    expect(facts).toContain(
      "`{{INVOKE}} engine workspace codekb-scope-diff --repo <repo> --mint --paths <analyzed.paths, comma-separated>`",
    );
    expect(facts).toContain("`shallow.paths` is a record for people; no tool hashes or compares it.");
    expect(facts).toContain("write the `intent` that `{{INVOKE}} engine workspace codekb --repo <repo> --json` prints.");
    expect(facts).toContain("It does not read the Run Record.");
    expect(facts).toContain("A list with nothing in it is written `paths: []`.");
    expect(facts).toContain("AI-DLC ships no Mermaid validator, so there is none to look for");
    expect(facts).toContain(
      "`{{INVOKE}} engine workspace codekb-scope-diff --repo <repo> --check <that file>`",
    );
    expect(STAGE.replace(/\s+/g, " ")).toContain(
      "{{INVOKE}} engine workspace codekb-scope-diff --repo <repo> --check <record>/.aidlc-engine/codekb-stage-<repo>/reverse-engineering-timestamp.md",
    );
    // Outside git the fingerprint stays unknown, so the check is not a loop.
    expect(STAGE.replace(/\s+/g, " ")).toContain(
      "an unknown fingerprint (outside git) is left for publication to check",
    );
    expect(facts).not.toContain("output of the mint command in stage Step 3");
  });

  test("the Run Record's commit comes from the snapshot, through the scan's brief", () => {
    const step2 = STAGE.slice(STAGE.indexOf("### Step 2:"), STAGE.indexOf("### Step 3:")).replace(/\s+/g, " ");
    const step3 = STAGE.slice(STAGE.indexOf("### Step 3:"), STAGE.indexOf("### Step 4:")).replace(/\s+/g, " ");
    expect(step2).toContain("and the snapshot's `head_commit` for the Run Record");
    expect(step3).toContain("- Pass the snapshot's `head_commit` for the Run Record");
    expect(ARTIFACTS).toContain('- Commit: [the commit the brief gives from the snapshot, or "unknown"]');
  });
});

describe("t304 source and store generation interleavings", () => {
  test("snapshot uses the invoking session's bound space", () => {
    const project = freshProject();
    const source = join(project, "src", "payments");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export const payments = 1;\n");
    writeSessionBinding(project, "session-team", "team-b", null);
    const env = {
      ...childEnv(),
      AIDLC_SESSION_OVERRIDE: "session-team",
      AIDLC_SESSION_OVERRIDE_SOURCE: "payload",
    };

    const pathResult = runUtility(project, ["codekb-path", "--json"], env);
    expect(pathResult.status, pathResult.stderr).toBe(0);
    expect(JSON.parse(pathResult.stdout).space).toBe("team-b");

    const snapshotResult = runUtility(
      project,
      ["codekb-snapshot", "--paths", "src/payments/", "--json"],
      env,
    );
    expect(snapshotResult.status, snapshotResult.stderr).toBe(0);
    expect(JSON.parse(snapshotResult.stdout).store).toStartWith(
      "aidlc/spaces/team-b/codekb/",
    );
  });

  // The snapshot cannot fingerprint a path that is not there, or a tree
  // holding something that is not a file or folder. Each refusal names the
  // --paths step, and that step goes through.
  test("a snapshot it cannot fingerprint names the --paths step, and that step is accepted", () => {
    const project = freshProject();
    mkdirSync(join(project, "src", "payments"), { recursive: true });
    writeFileSync(join(project, "src", "payments", "charge.ts"), "export const charge = 1;\n");
    const typo = runUtility(project, ["codekb-snapshot", "--paths", "src/paymnts", "--json"]);
    expect(typo.status).not.toBe(0);
    expect(`${typo.stdout}${typo.stderr}`).toContain(
      "src/paymnts is not in the repository: run it again with --paths naming paths that exist.",
    );
    expect(snapshot(project, ["src/payments"]).paths).toEqual(["src/payments"]);
  });

  // A workspace beside its code repos (#3595): the paths are outside the
  // project folder, and the refusal says so, never a socket or pipe, and names
  // no layout to bring that code in (a checkout nested in a Git project is
  // fingerprinted at its commit only); naming a folder inside goes through.
  test("paths outside the project say so, git or not, and naming a folder inside goes through", () => {
    for (const git of [true, false]) {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-t304-outside-")));
      externalDirs.push(parent);
      const project = toPortablePath(join(parent, "workspace"));
      mkdirSync(project);
      seedWorkspaceShell(project);
      if (git) expect(spawnSync("git", ["init", "-q", project]).status).toBe(0);
      for (const repo of ["checkout-api", "billing"]) {
        mkdirSync(join(parent, repo, "src"), { recursive: true });
        writeFileSync(join(parent, repo, "src", "index.ts"), `export const repo = "${repo}";\n`);
      }
      const sibling = toPortablePath(join(parent, "billing"));
      const outside = [
        ["../checkout-api", "../billing"],
        [sibling],
        ["../nothere"],
        // Where a path points is the platform's own reading: these two are
        // outside on Windows only.
        ...(process.platform === "win32" ? [["..\\billing"], [sibling.replaceAll("/", "\\")]] : []),
      ];
      for (const paths of outside) {
        const refused = runUtility(project, ["codekb-snapshot", "--paths", paths.join(",")]);
        const said = refusalWords(refused);
        expect(refused.status, said).not.toBe(0);
        // Named with forward slashes on Windows, the form the snapshot reads them in.
        const named = paths.map((path) => (process.platform === "win32" ? path.replaceAll("\\", "/") : path));
        expect(said).toContain(
          `${named.join(", ")} ${paths.length === 1 ? "is" : "are"} outside the project folder: ` +
            "run it again with --paths naming folders inside it.",
        );
        expect(said).not.toContain("To scan code kept outside the project");
        expect(said).not.toContain("socket or named pipe");
        expect(said).not.toContain("not in the repository");
      }
      mkdirSync(join(project, "checkout-api", "src"), { recursive: true });
      writeFileSync(join(project, "checkout-api", "src", "index.ts"), "export const repo = 1;\n");
      expect(snapshot(project, ["checkout-api"]).paths).toEqual(["checkout-api"]);
    }
  });

  // A work with recorded repos: a path into another repo names the --repo that
  // reads it, carried from that repo's folder, and that goes through; a path
  // inside the repo being scanned keeps its own line and never names that repo.
  test("a path into another repo of the work names its --repo, and that goes through", () => {
    const project = createOrchestrationTestProject();
    tempDirs.push(project);
    removeWorkspaceRecord(project);
    for (const repo of ["api", "billing"]) {
      mkdirSync(join(project, repo, "src"), { recursive: true });
      writeFileSync(join(project, repo, "src", "index.ts"), `export const repo = "${repo}";\n`);
      expect(spawnSync("git", ["init", "-q", join(project, repo)]).status).toBe(0);
    }
    const made = runUtility(project, ["intent-create", "--scope", "bugfix", "--arguments", "fix the greeting"]);
    expect(made.status, `${made.stdout}${made.stderr}`).toBe(0);
    expect(readIntentRegistry(project)[0]?.repos).toEqual(["api", "billing"]);
    const refusal = (paths: string): string => {
      const refused = runUtility(project, ["codekb-snapshot", "--repo", "api", "--paths", paths]);
      const said = refusalWords(refused);
      expect(refused.status, said).not.toBe(0);
      expect(said).not.toContain("socket or named pipe");
      return said;
    };
    expect(refusal("../billing")).toContain(
      "../billing is in the billing repository: run it again with --repo billing --paths ./.",
    );
    expect(refusal("../billing/src")).toContain(
      "../billing/src is in the billing repository: run it again with --repo billing --paths src.",
    );
    for (const paths of ["./", "src"]) {
      const step = runUtility(project, ["codekb-snapshot", "--repo", "billing", "--paths", paths, "--json"]);
      expect(step.status, `${step.stdout}${step.stderr}`).toBe(0);
    }
    const elsewhere = refusal("../../elsewhere");
    expect(elsewhere).toContain(
      "../../elsewhere is outside the api repository's folder: run it again with --paths naming folders inside it.",
    );
    expect(elsewhere).not.toContain("add-repo");
    const missing = refusal("src/nothere");
    expect(missing).toContain("src/nothere is not in the repository");
    expect(missing).not.toContain("in the api repository");
    // A recorded repo not cloned here resolves to the project folder, which
    // holds every path inside the project, so it is never named.
    const rows = readIntentRegistry(project);
    writeIntentRegistry(project, rows.map((row) => ({ ...row, repos: ["api", "billing", "shipping"] })));
    const other = refusal("../other");
    expect(other).toContain("../other is outside the api repository's folder");
    expect(other).not.toContain("shipping");
    // Scanning that repo reads the project folder, and a checkout of it kept
    // beside the project is outside: no add-repo step, which would find the
    // name recorded and clone nothing.
    const beside = runUtility(project, ["codekb-snapshot", "--repo", "shipping", "--paths", "../shipping"]);
    expect(beside.status).not.toBe(0);
    const besideSaid = refusalWords(beside);
    expect(besideSaid).toContain(
      "../shipping is outside the project folder: run it again with --paths naming folders inside it.",
    );
    expect(besideSaid).not.toContain("add-repo");
  });

  test("publish accepts a candidate whose paths differ from the snapshot only by a trailing slash (#2578)", () => {
    for (const [snapshotPaths, candidatePaths] of [
      [["src/a", "src/b"], ["src/a/", "src/b/"]],
      [["src/a/", "src/b/"], ["src/a", "src/b"]],
    ]) {
      const project = freshProject();
      for (const dir of ["a", "b"]) {
        mkdirSync(join(project, "src", dir), { recursive: true });
        writeFileSync(join(project, "src", dir, "index.ts"), `export const ${dir} = 1;\n`);
      }
      const baseline = snapshot(project, snapshotPaths);
      const candidate = join(project, "candidate");
      writeCandidate(candidate, "FIRST SCAN", "slash", candidatePaths, ["a", "b"], currentFingerprint(project, candidatePaths));
      const published = publish(project, candidate, snapshotPaths, baseline);
      expect(published.status, `${published.stdout}${published.stderr}`).toBe(0);
    }
  });

  test("publish still refuses a candidate path outside the snapshot", () => {
    const project = freshProject();
    for (const dir of ["a", "b"]) {
      mkdirSync(join(project, "src", dir), { recursive: true });
      writeFileSync(join(project, "src", dir, "index.ts"), `export const ${dir} = 1;\n`);
    }
    const baseline = snapshot(project, ["src/a"]);
    const candidate = join(project, "candidate");
    writeCandidate(candidate, "WIDER", "slash", ["src/a/", "src/b/"], ["a", "b"], currentFingerprint(project, ["src/a/", "src/b/"]));
    const refused = publish(project, candidate, ["src/a"], baseline);
    expect(refused.status).not.toBe(0);
    const said = `${refused.stdout}${refused.stderr}`;
    expect(said).toContain("do not cover candidate analyzed path");
    expect(said).toContain("src/b/");
    expect(said).not.toContain("src/a/");
  });

  // On Windows a backslash is the folder separator, so `.\` names the folder
  // `./` names. The candidate sits under aidlc/, which a root fingerprint
  // leaves out, and its block is minted as the tool mints it.
  const WINDOWS_FORMS: Array<[string, string]> = [[".\\", "./"], ["src\\a\\", "src/a/"], ["src\\a", "src/a/"]];
  function windowsProject(): string {
    const project = freshProject();
    mkdirSync(join(project, "src", "a"), { recursive: true });
    writeFileSync(join(project, "src", "a", "index.ts"), "export const a = 1;\n");
    return project;
  }
  function stagedCandidate(project: string, paths: string[]): string {
    const candidate = mkdtempSync(join(project, "aidlc", "candidate-"));
    const fingerprint = codekbScopeFingerprint(project, paths, codekbFingerprintExcludes(project, project));
    expect(fingerprint).not.toBeNull();
    writeCandidate(candidate, "SCAN", "windows", paths, ["a"], fingerprint as string);
    return candidate;
  }

  test.skipIf(process.platform !== "win32")("on Windows, a publish whose --paths are written with backslashes covers the scan's paths", () => {
    for (const [typed, recorded] of WINDOWS_FORMS) {
      const project = windowsProject();
      const baseline = snapshot(project, [typed]);
      const published = publish(project, stagedCandidate(project, [recorded]), [typed], baseline);
      expect(published.status, `${typed}: ${refusalWords(published)}`).toBe(0);
    }
  });

  test.skipIf(process.platform !== "win32")("on Windows, the snapshot gives back its paths with forward slashes", () => {
    expect(snapshot(windowsProject(), [".\\", "src\\a\\"]).paths).toEqual(["./", "src/a/"]);
  });

  test.skipIf(process.platform !== "win32")("on Windows, the fingerprint reads a backslash path as its slash form, and a block written with backslashes still publishes", () => {
    const project = windowsProject();
    for (const [typed, recorded] of WINDOWS_FORMS) {
      expect(codekbScopeFingerprint(project, [typed]), typed).toBe(currentFingerprint(project, [recorded]));
    }
    const baseline = snapshot(project, ["src\\a\\"]);
    const published = publish(project, stagedCandidate(project, ["src\\a\\"]), ["src\\a\\"], baseline);
    expect(published.status, refusalWords(published)).toBe(0);
  });

  test.skipIf(process.platform === "win32")("outside git, a named pipe under the paths names leaving it out, and that is accepted", () => {
    const project = createTestProject();
    tempDirs.push(project);
    mkdirSync(join(project, "src", "payments"), { recursive: true });
    mkdirSync(join(project, "src", "run"), { recursive: true });
    writeFileSync(join(project, "src", "payments", "charge.ts"), "export const charge = 1;\n");
    expect(spawnSync("mkfifo", [join(project, "src", "run", "dev.pipe")]).status).toBe(0);
    const refused = runUtility(project, ["codekb-snapshot", "--paths", "src", "--json"]);
    expect(refused.status).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain(
      "is not a regular file or folder (a socket or named pipe) or cannot be read: run it again " +
        "with --paths naming only the folders that hold source, leaving that one out.",
    );
    expect(snapshot(project, ["src/payments"]).source_fingerprint).toStartWith("tree:");
  });

  test("a publish that cannot keep its file list still publishes, and says only that", () => {
    const project = freshProject();
    const source = join(project, "src", "payments");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export const payments = 1;\n");
    const paths = ["src/payments/"];
    const intents = join(project, "aidlc", "spaces", DEFAULT_SPACE, "intents");
    mkdirSync(intents, { recursive: true });
    // A file stands where the list's folder goes.
    writeFileSync(join(intents, ".aidlc-codekb-scope-manifests"), "in the way\n");
    const baseline = snapshot(project, paths);
    const candidate = join(project, "candidate");
    writeCandidate(candidate, "PUBLISHED", "payments", paths, ["payments"], currentFingerprint(project, paths));
    const published = publish(project, candidate, paths, baseline);
    expect(published.status, published.stderr).toBe(0);
    expect(published.stderr).toMatch(/^codekb-publish: published, but could not record the scope manifest \([^\n]+\)\n$/);
    expect(readFileSync(join(storeDir(project), "architecture.md"), "utf-8")).toContain("PUBLISHED");
  });

  test("a snapshot recovers an interrupted directory swap before reading generations", () => {
    const project = freshProject();
    const source = join(project, "src", "payments");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export const payments = 1;\n");
    const paths = ["src/payments/"];
    writeCandidate(
      storeDir(project),
      "ORIGINAL",
      "payments",
      paths,
      ["payments"],
      currentFingerprint(project, paths),
    );

    const transaction = join(
      project,
      "aidlc",
      "spaces",
      DEFAULT_SPACE,
      "intents",
      ".aidlc-codekb-transactions",
      basename(project),
      "crashed",
    );
    mkdirSync(transaction, { recursive: true });
    renameSync(storeDir(project), join(transaction, "backup"));
    writeCandidate(
      join(transaction, "next"),
      "UNPUBLISHED",
      "candidate",
      paths,
      ["payments"],
      currentFingerprint(project, paths),
    );

    const recovered = snapshot(project, paths);
    expect(recovered.store_generation).not.toBe("none");
    expect(existsSync(transaction)).toBe(false);
    expect(
      readFileSync(join(storeDir(project), "architecture.md"), "utf-8"),
    ).toContain("ORIGINAL");
  });

  test("recovery refuses a transaction root redirected outside the project", () => {
    const project = freshProject();
    const source = join(project, "src", "payments");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export const payments = 1;\n");

    const outside = mkdtempSync(join(tmpdir(), "aidlc-t304-outside-"));
    externalDirs.push(outside);
    const externalTransaction = join(outside, basename(project), "crashed");
    mkdirSync(externalTransaction, { recursive: true });
    const sentinel = join(externalTransaction, "must-survive.txt");
    writeFileSync(sentinel, "outside\n");

    const transactionLink = join(
      project,
      "aidlc",
      "spaces",
      DEFAULT_SPACE,
      "intents",
      ".aidlc-codekb-transactions",
    );
    mkdirSync(dirname(transactionLink), { recursive: true });
    symlinkSync(
      outside,
      transactionLink,
      process.platform === "win32" ? "junction" : "dir",
    );

    const refused = runUtility(project, [
      "codekb-snapshot",
      "--paths",
      "src/payments/",
      "--json",
    ]);
    expect(refused.status).not.toBe(0);
    expect(`${refused.stdout}\n${refused.stderr}`).toContain("symlink");
    expect(readFileSync(sentinel, "utf-8")).toBe("outside\n");
    expect(existsSync(externalTransaction)).toBe(true);
  });

  test("a file list folder that is a link out of the project is never written or read through", () => {
    const project = freshProject();
    const source = join(project, "src", "payments");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export const payments = 1;\n");
    const paths = ["src/payments/"];
    const lists = join(project, "aidlc", "spaces", DEFAULT_SPACE, "intents", ".aidlc-codekb-scope-manifests");
    const outside = mkdtempSync(join(tmpdir(), "aidlc-t304-outside-"));
    externalDirs.push(outside);
    const publishOnce = () => {
      const baseline = snapshot(project, paths);
      const candidate = join(project, "candidate");
      writeCandidate(candidate, "PUBLISHED", "payments", paths, ["payments"], currentFingerprint(project, paths));
      const published = publish(project, candidate, paths, baseline);
      expect(published.status, published.stderr).toBe(0);
      return published.stderr;
    };
    const changedFiles = () => JSON.parse(runUtility(project, ["codekb-scope-diff", "--json"]).stdout).changed_files;

    // Read: the store's own list, reached only through the link, is no list.
    expect(publishOnce()).toBe("");
    writeFileSync(join(source, "index.ts"), "export const payments = 2;\n");
    expect(changedFiles()).toEqual(["src/payments/index.ts"]);
    renameSync(lists, join(project, "lists-aside"));
    const list = readFileSync(join(project, "lists-aside", basename(project)));
    writeFileSync(join(outside, basename(project)), list);
    symlinkSync(outside, lists, process.platform === "win32" ? "junction" : "dir");
    expect(changedFiles()).toBeNull();

    // Write: publish goes through and says why it kept no list.
    expect(publishOnce()).toMatch(/^codekb-publish: published, but could not record the scope manifest \([^\n]+ is a symlink[^\n]+\)\n$/);
    expect(readdirSync(outside)).toEqual([basename(project)]);
    expect(readFileSync(join(outside, basename(project))).equals(list)).toBe(true);
  });

  // The Run Record names this commit, so the scan agent never runs git for it.
  test("a snapshot gives the commit the scan records, and unknown without one", () => {
    const git = (dir: string, ...args: string[]) =>
      spawnSync("git", ["-C", dir, "-c", "user.name=t304", "-c", "user.email=t304@example.invalid", ...args], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      });
    const withSource = (project: string) => {
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, "src", "index.ts"), "export const a = 1;\n");
      return project;
    };
    const commit = (repo: string, path = "src") => {
      expect(git(repo, "add", path).status).toBe(0);
      expect(git(repo, "commit", "-q", "-m", "a").status).toBe(0);
      return git(repo, "rev-parse", "HEAD").stdout.trim();
    };

    const plain = withSource(createTestProject());
    tempDirs.push(plain);
    expect(snapshot(plain, ["src"]).head_commit).toBe("unknown");

    const project = withSource(freshProject());
    expect(snapshot(project, ["src"]).head_commit).toBe("unknown");
    const head = commit(project);
    expect(snapshot(project, ["src"]).head_commit).toBe(head);
    const text = runUtility(project, ["codekb-snapshot", "--paths", "src"]);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain(`HEAD_COMMIT ${head}\n`);

    // A project folder inside a larger repository records that repository's commit.
    const outer = toPortablePath(mkdtempSync(join(tmpdir(), "aidlc-t304-outer-")));
    externalDirs.push(outer);
    expect(git(outer, "init", "-q").status).toBe(0);
    const nested = withSource(join(outer, "app"));
    seedWorkspaceShell(nested);
    const outerHead = commit(outer, "app/src");
    expect(snapshot(nested, ["src"]).head_commit).toBe(outerHead);
  });

  test("under Guard Policy off, code that moved while it was scanned is published with one line", () => {
    const project = freshProject();
    seedStateFile(project, "state-mid-inception.md");
    const statePath = seededStateFile(project);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      "- **Change Control**: strict (from scope bugfix)",
      "- **Guard Policy**: off (from scope bugfix)",
    ));
    const payments = join(project, "src", "payments");
    mkdirSync(payments, { recursive: true });
    const paymentFile = join(payments, "gateway.ts");
    writeFileSync(paymentFile, "export const payment = 1;\n");
    const sourcePaths = ["src/payments/"];
    const baseline = snapshot(project, sourcePaths);
    writeFileSync(paymentFile, "export const payment = 2;\n");
    const candidate = join(project, "moved-candidate");
    writeCandidate(candidate, "PAYMENTS AS SCANNED", "payments", sourcePaths, ["payments"], currentFingerprint(project, sourcePaths));
    const published = publish(project, candidate, sourcePaths, baseline);
    expect(published.status, published.stderr).toBe(0);
    expect(JSON.parse(published.stdout).change_notices).toEqual([
      "The code changed while it was being scanned, so I saved the scan as it was. Do you want me to scan it again?",
    ]);
    expect(readFileSync(join(storeDir(project), "architecture.md"), "utf-8")).toContain("PAYMENTS AS SCANNED");
  });

  // A read-only bit on a folder does not stop file creation on Windows, and
  // root ignores it everywhere.
  test.skipIf(process.platform === "win32" || (process.getuid?.() ?? 1) === 0)("a store the engine cannot write to does not read as code that moved", () => {
    const project = freshProject();
    seedStateFile(project, "state-mid-inception.md");
    const statePath = seededStateFile(project);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(
      "- **Change Control**: strict (from scope bugfix)",
      "- **Guard Policy**: off (from scope bugfix)",
    ));
    const payments = join(project, "src", "payments");
    mkdirSync(payments, { recursive: true });
    writeFileSync(join(payments, "gateway.ts"), "export const payment = 1;\n");
    const sourcePaths = ["src/payments/"];
    const candidate = join(project, "still-candidate");
    // Snapshot, mint and publish all run with the repository's own store
    // read-only, as under a harness sandbox, before any of this source is in it.
    const objects = join(project, ".git", "objects");
    const dirs = [objects, ...readdirSync(objects).map((entry) => join(objects, entry))];
    for (const dir of dirs) chmodSync(dir, 0o555);
    let published: ReturnType<typeof publish>;
    try {
      const baseline = snapshot(project, sourcePaths);
      expect(baseline.source_fingerprint).toStartWith("git:");
      writeCandidate(candidate, "PAYMENTS UNCHANGED", "payments", sourcePaths, ["payments"], currentFingerprint(project, sourcePaths));
      published = publish(project, candidate, sourcePaths, baseline);
    } finally {
      for (const dir of dirs) chmodSync(dir, 0o755);
    }
    expect(published.status, published.stderr).toBe(0);
    expect(JSON.parse(published.stdout).change_notices).toBeUndefined();
    expect(readFileSync(join(storeDir(project), "architecture.md"), "utf-8")).toContain("PAYMENTS UNCHANGED");
  });

  test("source mutation after the snapshot refuses stale prose with a newly minted fingerprint", () => {
    const project = freshProject();
    const payments = join(project, "src", "payments");
    const catalog = join(project, "src", "catalog");
    mkdirSync(payments, { recursive: true });
    mkdirSync(catalog, { recursive: true });
    const paymentFile = join(payments, "gateway.ts");
    writeFileSync(paymentFile, "export const payment = 1;\n");
    writeFileSync(join(catalog, "index.ts"), "export const catalog = 1;\n");

    const paymentPaths = ["src/payments/"];
    writeCandidate(
      storeDir(project),
      "PAYMENTS OLD",
      "payments",
      paymentPaths,
      ["payments"],
      currentFingerprint(project, paymentPaths),
    );

    const sourcePaths = ["src/payments/", "src/catalog/"];
    const baseline = snapshot(project, sourcePaths);
    writeFileSync(paymentFile, "export const payment = 2;\n");

    const staleCandidate = join(project, "stale-candidate");
    writeCandidate(
      staleCandidate,
      "PAYMENTS OLD\nCATALOG NEW",
      "catalog",
      sourcePaths,
      ["payments", "catalog"],
      currentFingerprint(project, sourcePaths),
    );

    const refused = publish(project, staleCandidate, sourcePaths, baseline);
    expect(refused.status).not.toBe(0);
    expect(`${refused.stdout}\n${refused.stderr}`).toContain("CODEKB_SOURCE_CHANGED");
    expect(existsSync(staleCandidate)).toBe(true);
    expect(
      readFileSync(join(storeDir(project), "architecture.md"), "utf-8"),
    ).toContain("PAYMENTS OLD");
    const status = runUtility(project, ["codekb-scope-diff", "--json"]);
    expect(JSON.parse(status.stdout).verdict).toBe("STALE");

    const retryBaseline = snapshot(project, sourcePaths);
    const retryCandidate = join(project, "retry-candidate");
    writeCandidate(
      retryCandidate,
      "PAYMENTS NEW\nCATALOG NEW",
      "catalog-retry",
      sourcePaths,
      ["payments", "catalog"],
      currentFingerprint(project, sourcePaths),
    );
    const published = publish(project, retryCandidate, sourcePaths, retryBaseline);
    expect(published.status, published.stderr).toBe(0);
    expect(JSON.parse(published.stdout).staged_removed).toBe(true);
    expect(existsSync(retryCandidate)).toBe(false);
    const finalArchitecture = readFileSync(
      join(storeDir(project), "architecture.md"),
      "utf-8",
    );
    expect(finalArchitecture).toContain("PAYMENTS NEW");
    expect(finalArchitecture).toContain("CATALOG NEW");
    expect(JSON.parse(runUtility(project, ["codekb-scope-diff", "--json"]).stdout).verdict)
      .toBe("CURRENT");
  });

  test("two candidates from one generation cannot silently replace each other", () => {
    const project = freshProject();
    for (const area of ["payments", "catalog", "auth"]) {
      const dir = join(project, "src", area);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.ts"), `export const ${area} = 1;\n`);
    }

    const payments = ["src/payments/"];
    writeCandidate(
      storeDir(project),
      "BASE",
      "payments",
      payments,
      ["payments"],
      currentFingerprint(project, payments),
    );

    const sourcePaths = ["src/payments/", "src/catalog/", "src/auth/"];
    const baseline = snapshot(project, sourcePaths);
    const catalogPaths = ["src/payments/", "src/catalog/"];
    const authPaths = ["src/payments/", "src/auth/"];
    const catalogCandidate = join(project, "catalog-candidate");
    const authCandidate = join(project, "auth-candidate");
    writeCandidate(
      catalogCandidate,
      "BASE\nCATALOG",
      "catalog",
      catalogPaths,
      ["payments", "catalog"],
      currentFingerprint(project, catalogPaths),
    );
    writeCandidate(
      authCandidate,
      "BASE\nAUTH",
      "auth",
      authPaths,
      ["payments", "auth"],
      currentFingerprint(project, authPaths),
    );

    const commands = [catalogCandidate, authCandidate].map(
      (candidate, index) =>
        `( ${JSON.stringify(BUN)} ${JSON.stringify(UTILITY)} codekb-publish ` +
        `--staged ${JSON.stringify(candidate)} --paths ${JSON.stringify(sourcePaths.join(","))} ` +
        `--expect-store ${JSON.stringify(baseline.store_generation)} ` +
        `--expect-source ${JSON.stringify(baseline.source_fingerprint)} ` +
        `--json --project-dir ${JSON.stringify(project)} ` +
        `> ${JSON.stringify(join(project, `publish-${index}.out`))} ` +
        `2> ${JSON.stringify(join(project, `publish-${index}.err`))}; ` +
        `echo $? > ${JSON.stringify(join(project, `publish-${index}.code`))} ) &`,
    );
    const raced = spawnSync("bash", ["-c", `${commands.join("\n")}\nwait\n`], {
      encoding: "utf-8",
      env: childEnv(),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(raced.status, raced.stderr).toBe(0);

    const codes = [0, 1].map((index) =>
      Number(readFileSync(join(project, `publish-${index}.code`), "utf-8").trim())
    );
    expect(codes.filter((code) => code === 0).length).toBe(1);
    expect(codes.filter((code) => code !== 0).length).toBe(1);
    const loser = codes[0] === 0 ? 1 : 0;
    const loserOutput =
      readFileSync(join(project, `publish-${loser}.out`), "utf-8") +
      readFileSync(join(project, `publish-${loser}.err`), "utf-8");
    expect(loserOutput).toContain("CODEKB_STORE_CHANGED");

    const retryBaseline = snapshot(project, sourcePaths);
    const mergedCandidate = join(project, "merged-candidate");
    writeCandidate(
      mergedCandidate,
      "BASE\nCATALOG\nAUTH",
      "merged",
      sourcePaths,
      ["payments", "catalog", "auth"],
      currentFingerprint(project, sourcePaths),
    );
    const retry = publish(project, mergedCandidate, sourcePaths, retryBaseline);
    expect(retry.status, retry.stderr).toBe(0);

    for (const name of ARTIFACT_NAMES.filter(
      (artifact) => artifact !== "reverse-engineering-timestamp.md",
    )) {
      const body = readFileSync(join(storeDir(project), name), "utf-8");
      expect(body.match(/CATALOG/g)?.length).toBe(1);
      expect(body.match(/AUTH/g)?.length).toBe(1);
    }
    expect(JSON.parse(runUtility(project, ["codekb-scope-diff", "--json"]).stdout).verdict)
      .toBe("CURRENT");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});

describe("t304 staged candidate cleanup after publication", () => {
  function staged(): { dir: string; files: Map<string, Buffer> } {
    const root = mkdtempSync(join(tmpdir(), "aidlc-t304-cleanup-"));
    externalDirs.push(root);
    const dir = join(root, "codekb-stage-app");
    mkdirSync(dir);
    const files = new Map<string, Buffer>();
    for (const name of ["architecture.md", "reverse-engineering-timestamp.md"]) {
      const bytes = Buffer.from(`# ${name}\n`);
      writeFileSync(join(dir, name), bytes);
      files.set(name, bytes);
    }
    return { dir, files };
  }
  const siblings = (dir: string) => readdirSync(dirname(dir)).sort();

  test("an unchanged candidate is claimed whole and removed", () => {
    const { dir, files } = staged();
    expect(removePublishedCandidate(dir, files)).toEqual({ removed: true, keptAt: "" });
    expect(existsSync(dir)).toBe(false);
    expect(siblings(dir)).toEqual([]);
  });

  test("a rewritten or extra staged file is newer work: the whole directory is put back", () => {
    for (const change of ["rewrite", "extra"] as const) {
      const { dir, files } = staged();
      if (change === "rewrite") writeFileSync(join(dir, "architecture.md"), "# newer\n");
      else writeFileSync(join(dir, "notes.md"), "keep\n");
      expect(removePublishedCandidate(dir, files), change).toEqual({ removed: false, keptAt: dir });
      expect(siblings(dir), change).toEqual(["codekb-stage-app"]);
      if (change === "rewrite") expect(readFileSync(join(dir, "architecture.md"), "utf-8")).toBe("# newer\n");
      else expect(readFileSync(join(dir, "notes.md"), "utf-8")).toBe("keep\n");
      expect(readFileSync(join(dir, "reverse-engineering-timestamp.md"), "utf-8"))
        .toBe("# reverse-engineering-timestamp.md\n");
    }
  });

  test("a mismatch found after earlier files were removed rebuilds them and puts the directory back", () => {
    // Files are checked and removed in publication order, so architecture.md is
    // already gone when the rewritten timestamp is found.
    const { dir, files } = staged();
    writeFileSync(join(dir, "reverse-engineering-timestamp.md"), "# newer\n");
    expect(removePublishedCandidate(dir, files)).toEqual({ removed: false, keptAt: dir });
    expect(siblings(dir)).toEqual(["codekb-stage-app"]);
    expect(readdirSync(dir).sort()).toEqual(["architecture.md", "reverse-engineering-timestamp.md"]);
    expect(readFileSync(join(dir, "architecture.md"), "utf-8")).toBe("# architecture.md\n");
    expect(readFileSync(join(dir, "reverse-engineering-timestamp.md"), "utf-8")).toBe("# newer\n");
  });

  test("a missing staged directory is reported, not invented", () => {
    const { dir, files } = staged();
    rmSync(dir, { recursive: true, force: true });
    expect(removePublishedCandidate(dir, files)).toEqual({ removed: false, keptAt: dir });
  });
});
