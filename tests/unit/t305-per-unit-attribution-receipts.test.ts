// covers: function:readUnitSourceManifest
// covers: function:sourceClaimCovers
// covers: function:readBaselineSourceSnapshot
// covers: function:readUnitSourceSnapshot
// covers: function:workspaceSourceListing
// covers: function:writeBaselineSourceSnapshot
// covers: function:writeUnitSourceSnapshot
// covers: function:currentStageSourceBaseline
// covers: function:currentSwarmSourceMergeChain
// covers: function:currentSwarmSourceOpeningFingerprint
// covers: function:currentSwarmAttemptObligations
// covers: function:sourceBaselineAuditFields
// covers: function:sourceListingEntriesEqual
// covers: audit:SWARM_SOURCE_MERGED
// covers: function:withPlacesLinkedLate
// covers: function:unitStartListings
//
// t305 - focused #662 substrate and guard-contract coverage. End-to-end receipt,
// recovery, shielding, baselines, aggregate swarm authority, and multi-repo
// attribution are kept here so upstream-owned t304 remains conflict-minimal.

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { broughtFileNames, buildStartListing } from "../../dist/claude/.claude/tools/aidlc-brought-files.ts";
import { resolveConstructionCheckpoint } from "../../dist/claude/.claude/tools/aidlc-construction-checkpoints.ts";
import { quoteCommandArgument } from "../../dist/claude/.claude/tools/aidlc-runtime-paths.ts";
import {
  boltName,
  reviewedSourceRefPrefix,
  worktreePath,
  auditBlockField,
  currentStageSourceBaseline,
  currentSwarmAttemptObligations,
  currentSwarmSourceMergeChain,
  currentSwarmSourceOpeningFingerprint,
  engineDir,
  freshReviewReceipts,
  latestMainWorkflowStageRunFloorForProject,
  readAllAuditShards,
  readBaselineSourceSnapshot,
  readUnitSourceManifest,
  readUnitSourceSnapshot,
  recordDir,
  recordedSourceListingUnderCurrentBoundary,
  reviewRecordDigest,
  type ReviewRecord,
  sourceClaimCovers,
  sourceListingEntriesEqual,
  serializeSourceListing,
  sourceBaselineAuditFields,
  sourceListingSha256,
  workspaceSourceListing,
  workspaceSourceState,
  writeBaselineSourceSnapshot,
  writeUnitSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

import {
  fixtureIntentId8,
  AIDLC_SRC,
  cleanupWorktreeFixture,
  createTestProject,
  FIXTURES_DIR,
  seedBoltDag,
  seededAuditDir,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
  setupWorktreeFixture,
} from "../harness/fixtures.ts";
import { approveSuppliedCheckCommand } from "../harness/verification-command.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const ROOT = join(import.meta.dir, "..", "..");
const PROTOCOL = join(ROOT, "core", "aidlc-common", "protocols");
const STAGE = join(ROOT, "core", "aidlc-common", "stages", "construction", "code-generation.md");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const JUMP = join(AIDLC_SRC, "tools", "aidlc-jump.ts");
const SWARM = join(AIDLC_SRC, "tools", "aidlc-swarm.ts");
const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
const REVIEWER = "aidlc-architecture-reviewer-agent";
const dirs: string[] = [];
const worktreeDirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const dir of worktreeDirs.splice(0)) cleanupWorktreeFixture(dir);
});

function git(dir: string, args: string[]): void {
  const result = spawnSync("git", ["-C", dir, ...args], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

function fixture(repos: string[] = []): { project: string; record: string } {
  const project = mkdtempSync(join(tmpdir(), "aidlc-t305-"));
  dirs.push(project);
  const record = join(project, "aidlc", "spaces", "default", "intents", "fixture-intent");
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "aidlc-state.md"), "# State\n- **Scope**: feature\n", "utf-8");
  writeFileSync(join(project, "aidlc", "spaces", "default", "intents", "intents.json"), `${JSON.stringify([{ uuid: "80000000-0000-4000-8000-000000000001", slug: "fixture", dirName: "fixture-intent", status: "active", repos }])}\n`);
  writeFileSync(join(project, "aidlc", "spaces", "default", "intents", ".active-intent"), "fixture-intent\n");
  if (repos.length === 0) {
    git(project, ["init", "-q"]); git(project, ["config", "user.email", "t@test"]); git(project, ["config", "user.name", "t"]);
    writeFileSync(join(project, "app.ts"), "export const app = 1;\n"); git(project, ["add", "-A"]); git(project, ["commit", "-qm", "seed"]);
  } else {
    for (const repo of repos) {
      const path = join(project, repo); mkdirSync(path, { recursive: true });
      git(path, ["init", "-q"]); git(path, ["config", "user.email", "t@test"]); git(path, ["config", "user.name", "t"]);
      writeFileSync(join(path, `${repo}.ts`), `export const ${repo.replace(/-/g, "_")} = 1;\n`); git(path, ["add", "-A"]); git(path, ["commit", "-qm", "seed"]);
    }
  }
  return { project, record };
}

function manifest(record: string, unit: string, value: unknown): string {
  const dir = join(record, "construction", unit, "code-generation"); mkdirSync(dir, { recursive: true });
  const path = join(dir, "source-manifest.json"); writeFileSync(path, `${JSON.stringify(value)}\n`); return path;
}

// The git processes `read` starts in this process, by their words, from git's own trace (git for Windows writes it
// too, to a path in forward slashes): a start line whose session id has no slash (git's own helpers carry their
// parent's id and a slash).
function gitCallsOf(read: () => void): string[] {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-t305-trace-"));
  dirs.push(dir);
  const trace = join(dir, "trace2.json").replaceAll("\\", "/");
  const before = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    read();
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = before;
  }
  if (!existsSync(trace)) return [];
  return readFileSync(trace, "utf-8").split("\n").filter((line) => line.includes('"event":"start"'))
    .map((line) => JSON.parse(line) as { sid: string; argv: string[] })
    .filter((event) => !event.sid.includes("/"))
    .map((event) => event.argv.slice(1).join(" "));
}

// What a source claim asks git, by its words: where HEAD is, the claims' ignore rules in one batch, one path's alone,
// and HEAD's file list.
const HEAD_ASKED = / rev-parse --verify HEAD\^\{commit\}$/;
const IGNORE_BATCH = / check-ignore -z --stdin -n -v --no-index --$/;
const IGNORE_ONE = / check-ignore -q --no-index -- /;
const FILE_LIST = / ls-tree -r -t -z --full-tree [0-9a-f]+$/;
const asked = (calls: string[], words: RegExp): number => calls.filter((call) => words.test(call)).length;
const claimAsks = (calls: string[]) =>
  ({ head: asked(calls, HEAD_ASKED), batches: asked(calls, IGNORE_BATCH), alone: asked(calls, IGNORE_ONE) });

// The file git keeps one of its objects in, in this clone, named by what `rev` names.
function objectFile(project: string, rev: string): string {
  const id = spawnSync("git", ["-C", project, "rev-parse", rev], { encoding: "utf-8" }).stdout.trim();
  expect(id, `git rev-parse ${rev}`).toMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
  const file = join(project, ".git", "objects", id.slice(0, 2), id.slice(2));
  expect(existsSync(file), file).toBe(true);
  return file;
}

describe("t305 strict source-manifest validation", () => {
  test("accepts exact and directory claims and rejects schema/path violations", () => {
    const { project, record } = fixture();
    const valid = { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "app.ts" }, { path: "src/generated/" }] };
    manifest(record, "alpha", valid);
    const accepted = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(sourceClaimCovers("\0app.ts", accepted)).toBe(true);
      expect(sourceClaimCovers("\0src/generated/a.ts", accepted)).toBe(true);
    }
    const rejected = [
      { ...valid, unknown: true },
      { ...valid, stage: "other" },
      { ...valid, unit: "beta" },
      { ...valid, version: 2 },
      { ...valid, writes: [{ path: "../escape.ts" }] },
      { ...valid, writes: [{ path: "/absolute.ts" }] },
      { ...valid, writes: [{ path: "bad\\path.ts" }] },
      { ...valid, writes: [{ path: "*.ts" }] },
      { ...valid, writes: [{ path: "aidlc/internal.ts" }] },
      { ...valid, writes: [{ path: "app.ts" }, { path: "./app.ts" }] },
    ];
    for (const value of rejected) {
      manifest(record, "alpha", value);
      expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    }
  });

  test("a refusal of unknown fields names the fields that are allowed there", () => {
    const refusal = (repos: string[], value: Record<string, unknown>): string => {
      const { project, record } = fixture(repos);
      manifest(record, "alpha", { stage: "code-generation", unit: "alpha", ...value });
      const read = readUnitSourceManifest(project, "code-generation", "alpha");
      return read.ok ? "accepted" : read.reason;
    };
    expect(refusal([], { workspace_root: ".", created: ["app.ts"], modified: [], deleted: [], notes: "" })).toBe(
      "source-manifest.json has unknown field(s): created, deleted, modified, notes, workspace_root; allowed: stage, unit, version, writes",
    );
    const write = (extra: Record<string, unknown>) => ({ version: 1, writes: [{ path: "app.ts", action: "created", ...extra }] });
    // With no recorded repo a `repo` would be refused in turn, so it is not offered.
    expect(refusal([], write({}))).toBe("writes[0] has unknown field(s): action; allowed: path");
    expect(refusal(["repo-a"], write({}))).toBe("writes[0] has unknown field(s): action; allowed: repo, path");
    // A `repo` field already there is not called unknown: what to do with it is the next refusal's to say.
    expect(refusal([], write({ repo: "repo-b" }))).toBe("writes[0] has unknown field(s): action; allowed: repo, path");
  });

  test("multi-repo requires recorded repo and scopes claims to it", () => {
    const { project, record } = fixture(["repo-a", "repo-b"]);
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ repo: "repo-a", path: "repo-a.ts" }, { repo: "repo-b", path: "repo-b.ts" }] });
    const accepted = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(sourceClaimCovers("repo-b\0repo-b.ts", accepted)).toBe(true);
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "repo-a.ts" }] });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ repo: "repo-c", path: "x.ts" }] });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
  });

  test("accepts a trailing-slash prefix for a directory committed in HEAD", () => {
    const { project, record } = fixture();
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "committed.ts"), "export const committed = true;\n");
    git(project, ["add", "--", "src/committed.ts"]);
    git(project, ["commit", "-qm", "commit source directory"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "src/" }],
    });

    const accepted = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(sourceClaimCovers("\0src/committed.ts", accepted)).toBe(true);
    }
  });

  // `d` is one of the characters in `[itemId]`. Read as a Git pathspec, the
  // folder's claim is a character class that matches this ignored sibling, and
  // the ignored-source probe refused the claim for it. The probe still reads the
  // folder itself: an ignored file inside it refuses the claim.
  test("a bracketed route folder claim is checked for ignored source as the literal folder it names", () => {
    const { project, record } = fixture();
    const items = join(project, "src", "app", "items");
    mkdirSync(join(items, "[itemId]"), { recursive: true });
    writeFileSync(join(items, "[itemId]", "page.tsx"), "export default function Item() {}\n");
    writeFileSync(join(items, "d"), "ignored sibling\n");
    writeFileSync(join(project, ".gitignore"), "src/app/items/d\n");
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "src/app/items/[itemId]/" }],
    });

    const accepted = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(accepted.ok ? "accepted" : accepted.reason).toBe("accepted");
    if (accepted.ok) {
      expect(sourceClaimCovers("\0src/app/items/[itemId]/page.tsx", accepted)).toBe(true);
      expect(sourceClaimCovers("\0src/app/items/d", accepted)).toBe(false);
    }

    writeFileSync(join(items, "[itemId]", "local.env"), "ignored inside\n");
    writeFileSync(join(project, ".gitignore"), "src/app/items/d\n*.env\n");
    const refused = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(refused.ok ? "accepted" : refused.reason).toContain(
      'contains ignored application source "src/app/items/[itemId]/local.env"',
    );
  });

  test("accepts an exact claim when a committed directory becomes a file", () => {
    const { project, record } = fixture();
    mkdirSync(join(project, "generated"), { recursive: true });
    writeFileSync(join(project, "generated", "old.ts"), "old\n");
    git(project, ["add", "--", "generated/old.ts"]);
    git(project, ["commit", "-qm", "commit generated directory"]);
    rmSync(join(project, "generated"), { recursive: true });
    writeFileSync(join(project, "generated"), "replacement\n");
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "generated" }],
    });

    const accepted = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(sourceClaimCovers("\0generated", accepted)).toBe(true);
    const listing = workspaceSourceListing(project);
    expect(listing).not.toBeNull();
    if (listing === null) return;
    const fingerprint = writeUnitSourceSnapshot(
      project,
      "code-generation",
      "alpha",
      listing,
      accepted,
      accepted.rawBytesSha256,
    );
    const snapshot = readUnitSourceSnapshot(
      project,
      "code-generation",
      "alpha",
      fingerprint,
    );
    expect(snapshot?.listing.has("\0generated")).toBe(true);
    expect(snapshot?.listing.has("\0generated/old.ts")).toBe(false);
  });

  test("directory claims honor explicit source-map exclusions, with registered paths taking precedence", () => {
    const { project, record } = fixture();
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src/main.ts"), "export const answer: number = 42;\n");
    writeFileSync(join(project, ".gitignore"), "**/*.js.map\n");
    const value = { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "src/" }] };
    manifest(record, "alpha", value);
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    const built = spawnSync(process.execPath, ["build", "src/main.ts", "--target=node", "--sourcemap=external", "--outdir=src"], { cwd: project, encoding: "utf-8" });
    expect(built.status).toBe(0);
    expect(existsSync(join(project, "src/main.js.map"))).toBe(true);
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    manifest(record, "alpha", { ...value, writes: [{ path: "src/main.ts" }, { path: "src/main.js" }] });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    manifest(record, "alpha", value);
    const registry = join(project, ".aidlc-source-paths.json");
    writeFileSync(registry, JSON.stringify({ version: 1, exclude: ["src/main.js.map"] }));
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    expect(workspaceSourceListing(project)?.has("\0src/main.js.map")).toBe(false);
    // Exact ignored claims still cannot offer excluded output as review evidence.
    manifest(record, "alpha", { ...value, writes: [{ path: "src/main.js.map" }] });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    manifest(record, "alpha", value);
    for (const registered of ["src/main.js.map", "src"]) {
      writeFileSync(registry, JSON.stringify({ version: 1, exclude: ["src/main.js.map"], paths: [registered] }));
      expect(workspaceSourceListing(project)?.has("\0src/main.js.map")).toBe(true);
      expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    }
    writeFileSync(registry, JSON.stringify({ version: 1, exclude: ["src/main.js.map"] }));
    writeFileSync(join(project, "src/other.js.map"), "{}\n");
    const other = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.reason).toContain("src/other.js.map");
    writeFileSync(registry, "invalid JSON");
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
  });

  test("directory claims read the selected repo's exclusions and directory boundaries", () => {
    const { project, record } = fixture(["repo-a", "repo-b"]);
    const repo = join(project, "repo-a");
    mkdirSync(join(repo, "src/output"), { recursive: true });
    writeFileSync(join(repo, "src/main.ts"), "export const main = 1;\n");
    writeFileSync(join(repo, "src/output/generated.tmp"), "output\n");
    writeFileSync(join(repo, ".gitignore"), "*.tmp\n");
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ repo: "repo-a", path: "src/" }] });
    writeFileSync(join(project, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, exclude: ["src/output"] }));
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    writeFileSync(join(repo, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, exclude: ["src/output"] }));
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    writeFileSync(join(repo, "src/output-other.tmp"), "source\n");
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
  });

  test("rejects ignored exact claims and prefixes containing ignored source", () => {
    const { project, record } = fixture();
    writeFileSync(
      join(project, ".gitignore"),
      "ignored.ts\nignored-dir/*.tmp\n",
    );
    writeFileSync(join(project, "ignored.ts"), "ignored\n");
    mkdirSync(join(project, "ignored-dir"), { recursive: true });
    writeFileSync(join(project, "ignored-dir", "generated.tmp"), "ignored\n");

    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "ignored.ts" }],
    });
    const exact = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(exact.ok).toBe(false);
    if (!exact.ok) expect(exact.reason).toContain("ignored by Git");

    mkdirSync(join(project, "ignored-root"), { recursive: true });
    writeFileSync(join(project, "ignored-root", "generated.js"), "ignored\n");
    writeFileSync(
      join(project, ".gitignore"),
      "ignored.ts\nignored-dir/*.tmp\nignored-root/\n",
    );
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "ignored-root" }],
    });
    const ignoredDirectoryExact = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(ignoredDirectoryExact.ok).toBe(false);
    if (!ignoredDirectoryExact.ok) {
      expect(ignoredDirectoryExact.reason).toContain(
        '"ignored-root" is ignored by Git',
      );
      expect(ignoredDirectoryExact.reason).not.toContain(
        "could not verify the current path type",
      );
    }

    writeFileSync(join(project, "ignored-replacement"), "tracked file\n");
    git(project, ["add", "--", "ignored-replacement"]);
    git(project, ["commit", "-qm", "track replacement source"]);
    rmSync(join(project, "ignored-replacement"));
    mkdirSync(join(project, "ignored-replacement"), { recursive: true });
    writeFileSync(
      join(project, "ignored-replacement", "generated.js"),
      "ignored\n",
    );
    writeFileSync(
      join(project, ".gitignore"),
      "ignored.ts\nignored-dir/*.tmp\nignored-root/\nignored-replacement/\n",
    );
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "ignored-replacement" }],
    });
    const ignoredReplacement = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(ignoredReplacement.ok).toBe(false);
    if (!ignoredReplacement.ok) {
      expect(ignoredReplacement.reason).toContain(
        '"ignored-replacement" is ignored by Git',
      );
    }

    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "ignored-dir/" }],
    });
    const prefix = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(prefix.ok).toBe(false);
    if (!prefix.ok) {
      expect(prefix.reason).toContain("contains ignored application source");
      expect(prefix.reason).not.toContain("neither tracked at HEAD");
    }

    writeFileSync(join(project, "force-only.secret"), "staged but uncommitted\n");
    writeFileSync(
      join(project, ".gitignore"),
      "ignored.ts\nignored-dir/*.tmp\n*.secret\n",
    );
    git(project, ["add", ".gitignore"]);
    git(project, ["commit", "-qm", "ignore rules"]);
    git(project, ["add", "-f", "force-only.secret"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "force-only.secret" }],
    });
    const forceOnly = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(forceOnly.ok).toBe(false);
    if (!forceOnly.ok) expect(forceOnly.reason).toContain("ignored by Git");
    git(project, ["reset", "-q", "HEAD", "--", "force-only.secret"]);

    writeFileSync(join(project, "head-tracked.secret"), "tracked in HEAD\n");
    git(project, ["add", "-f", "head-tracked.secret"]);
    git(project, ["commit", "-qm", "track ignored source"]);
    git(project, ["rm", "-q", "--cached", "head-tracked.secret"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "head-tracked.secret" }],
    });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok)
      .toBe(true);
    expect(workspaceSourceListing(project)?.has("\0head-tracked.secret"))
      .toBe(true);

    mkdirSync(join(project, "slashless"), { recursive: true });
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "slashless" }],
    });
    const slashless = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(slashless.ok).toBe(false);
    if (!slashless.ok) expect(slashless.reason).toContain("must end with");
  });

  test("a gitignored exact dependency file cannot be registered as source", () => {
    const { project, record } = fixture();
    mkdirSync(join(project, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(project, "node_modules/pkg/index.js"), "module.exports = {};\n");
    writeFileSync(join(project, ".gitignore"), "node_modules/\n");
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1,
      writes: [{ path: "node_modules/pkg/index.js" }] });
    const refused = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toContain("omit this exact claim");
      expect(refused.reason).not.toContain('"paths":[');
    }
  });

  test("ignored exact-file admission distinguishes index tracking, HEAD membership, and source registration", () => {
    const { project, record } = fixture();
    mkdirSync(join(project, "src"));
    const file = join(project, "src/main.js.map");
    writeFileSync(file, "{}\n");
    writeFileSync(join(project, ".gitignore"), "*.js.map\n");
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "src/main.js.map" }] });
    const first = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.reason).toContain('"src/main.js.map" is ignored by Git and cannot be source-review evidence');
      expect(first.reason).toContain("neither tracked at HEAD nor explicitly registered as source");
      expect(first.reason).toContain("Git index-only additions (including force-add) or jj tracking alone");
      expect(first.reason).toContain('{"version":1,"paths":["src/main.js.map"]}');
      expect(first.reason).toContain(".aidlc-source-paths.json in this repository's root (merge with existing entries)");
      expect(first.reason).toContain("omit this exact claim");
      expect(first.reason).toContain("exclude list instead of paths");
    }
    git(project, ["add", "-f", "--", "src/main.js.map"]);
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    const registry = join(project, ".aidlc-source-paths.json");
    writeFileSync(registry, JSON.stringify({ version: 1, paths: ["src/main.js.map"], exclude: ["src/main.js.map"] }));
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    expect(workspaceSourceListing(project)?.has("\0src/main.js.map")).toBe(true);
    // Removing registration restores the refusal even when exclude is present.
    writeFileSync(registry, JSON.stringify({ version: 1, exclude: ["src/main.js.map"] }));
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
    rmSync(registry);
    git(project, ["commit", "-qm", "track ignored file in HEAD"]);
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe("{}\n");
    expect(readFileSync(join(project, ".gitignore"), "utf-8")).toBe("*.js.map\n");
  });

  test("rechecks mixed ignore matches and negations on each read of the same manifest", () => {
    const { project, record } = fixture();
    for (const name of ["allowed.tmp", "blocked.tmp"]) {
      writeFileSync(join(project, name), "source\n");
    }
    manifest(record, "alpha", {
      stage: "code-generation", unit: "alpha", version: 1,
      writes: [{ path: "app.ts" }, { path: "allowed.tmp" }, { path: "blocked.tmp" }],
    });
    const ignore = join(project, ".gitignore");
    writeFileSync(ignore, "*.tmp\n!allowed.tmp\n");
    const first = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.reason).toContain("writes[2].path");
      expect(first.reason).toContain("blocked.tmp");
    }

    writeFileSync(ignore, "*.tmp\n!allowed.tmp\n!blocked.tmp\n");
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);
    writeFileSync(ignore, "*.tmp\n!allowed.tmp\n");
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
  });

  test("rechecks HEAD membership on each read of the same ignored claim", () => {
    const { project, record } = fixture();
    writeFileSync(join(project, ".gitignore"), "new.ts\n");
    writeFileSync(join(project, "new.ts"), "source\n");
    manifest(record, "alpha", {
      stage: "code-generation", unit: "alpha", version: 1,
      writes: [{ path: "new.ts" }],
    });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);

    git(project, ["add", "-f", "--", "new.ts"]);
    git(project, ["commit", "-qm", "track ignored source"]);
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);

    git(project, ["rm", "--cached", "--", "new.ts"]);
    git(project, ["commit", "-qm", "stop tracking ignored source"]);
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);
  });

  // The reads of one checkpoint share git's answers about the claims; one git could not give is asked again by the
  // next of those reads, and one it gave is not.
  test("a HEAD or a file list git could not give is asked again by the next read that shares the look", () => {
    const sharedReads = (record: string, project: string) => {
      manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "app.ts" }] });
      const claimLook = new Map();
      return () => readUnitSourceManifest(project, "code-generation", "alpha", { claimLook });
    };

    // HEAD's commit put aside: git cannot say where HEAD is.
    const headless = fixture();
    const readHeadless = sharedReads(headless.record, headless.project);
    const commit = objectFile(headless.project, "HEAD");
    renameSync(commit, `${commit}.aside`);
    readHeadless();
    renameSync(`${commit}.aside`, commit);
    let found: ReturnType<typeof readHeadless> | undefined;
    const again = gitCallsOf(() => {
      found = readHeadless();
    });
    expect(found?.ok, JSON.stringify(found)).toBe(true);
    const kept = gitCallsOf(() => readHeadless());

    // HEAD's top folder put aside: git can name the commit but not list it.
    const unlisted = fixture();
    const readUnlisted = sharedReads(unlisted.record, unlisted.project);
    const tree = objectFile(unlisted.project, "HEAD^{tree}");
    renameSync(tree, `${tree}.aside`);
    const refused = readUnlisted();
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    expect(refused.ok ? "" : refused.reason).toContain("Git could not verify HEAD membership");
    renameSync(`${tree}.aside`, tree);
    let listed: ReturnType<typeof readUnlisted> | undefined;
    const relisted = gitCallsOf(() => {
      listed = readUnlisted();
    });
    expect(listed?.ok, JSON.stringify(listed)).toBe(true);
    const keptList = gitCallsOf(() => readUnlisted());

    // Each read's asks, compared at once so every one of them is seen.
    expect({
      "HEAD asked once HEAD is back": asked(again, HEAD_ASKED),
      "HEAD asked by the read after that": asked(kept, HEAD_ASKED),
      "HEAD asked once the file list is back": asked(relisted, HEAD_ASKED),
      "the file list asked once it is back": asked(relisted, FILE_LIST),
      "HEAD asked by the read after that one": asked(keptList, HEAD_ASKED),
    }, [...again, "--", ...kept, "--", ...relisted, "--", ...keptList].join("\n")).toEqual({
      "HEAD asked once HEAD is back": 1,
      "HEAD asked by the read after that": 0,
      "HEAD asked once the file list is back": 1,
      "the file list asked once it is back": 1,
      "HEAD asked by the read after that one": 0,
    });
  });

  test("rejects a prefix containing a force-added ignored descendant", () => {
    const { project, record } = fixture();
    writeFileSync(join(project, ".gitignore"), "force-dir/*.secret\n");
    git(project, ["add", "--", ".gitignore"]);
    git(project, ["commit", "-qm", "commit ignore rules"]);
    mkdirSync(join(project, "force-dir"), { recursive: true });
    writeFileSync(join(project, "force-dir", "key.secret"), "secret\n");
    git(project, ["add", "-f", "--", "force-dir/key.secret"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "force-dir/" }],
    });

    const rejected = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.reason).toContain("contains ignored application source");
      expect(rejected.reason).toContain("force-dir/key.secret");
    }
    expect(
      workspaceSourceListing(project)?.has("\0force-dir/key.secret"),
    ).toBe(true);
  });

  test("validates fully resolved symlink targets for exact and directory claims", () => {
    const { project, record } = fixture();
    writeFileSync(join(project, ".gitignore"), "private/*.ts\n");
    mkdirSync(join(project, "private"), { recursive: true });
    writeFileSync(join(project, "private", "secret.ts"), "secret\n");
    symlinkSync("private/secret.ts", join(project, "ignored-link.ts"));
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "ignored-link.ts" }],
    });
    const exactIgnored = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(exactIgnored.ok).toBe(false);
    if (!exactIgnored.ok) {
      expect(exactIgnored.reason).toContain("ignored-link.ts");
      expect(exactIgnored.reason).toContain("private/secret.ts");
      expect(exactIgnored.reason).toContain("ignored by Git");
    }

    mkdirSync(join(project, "src"), { recursive: true });
    symlinkSync("../private/secret.ts", join(project, "src", "ignored-link.ts"));
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "src/" }],
    });
    const directoryIgnored = readUnitSourceManifest(project, "code-generation", "alpha");
    expect(directoryIgnored.ok).toBe(false);
    if (!directoryIgnored.ok) {
      expect(directoryIgnored.reason).toContain("src/ignored-link.ts");
      expect(directoryIgnored.reason).toContain("ignored by Git");
    }

    symlinkSync("../outside.ts", join(project, "outside-link.ts"));
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "outside-link.ts" }],
    });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);

    symlinkSync("missing.ts", join(project, "dangling-link.ts"));
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "dangling-link.ts" }],
    });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);

    symlinkSync("cycle-b", join(project, "cycle-a"));
    symlinkSync("cycle-a", join(project, "cycle-b"));
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "cycle-a" }],
    });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(false);

    writeFileSync(join(project, "tracked-target.ts"), "tracked\n");
    symlinkSync("tracked-target.ts", join(project, "tracked-link.ts"));
    git(project, ["add", "--", ".gitignore", "tracked-target.ts", "tracked-link.ts"]);
    git(project, ["commit", "-qm", "track bindable symlink target"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "tracked-link.ts" }],
    });
    expect(readUnitSourceManifest(project, "code-generation", "alpha").ok).toBe(true);

    const projectAlias = `${project}-alias`;
    symlinkSync(
      project,
      projectAlias,
      process.platform === "win32" ? "junction" : "dir",
    );
    dirs.push(projectAlias);
    expect(
      readUnitSourceManifest(projectAlias, "code-generation", "alpha").ok,
    ).toBe(true);

    const outsideHopDir = mkdtempSync(
      join(tmpdir(), "aidlc-out-and-back-"),
    );
    dirs.push(outsideHopDir);
    symlinkSync(
      join(project, "tracked-target.ts"),
      join(outsideHopDir, "hop"),
    );
    symlinkSync(
      join(outsideHopDir, "hop"),
      join(project, "out-and-back-link.ts"),
    );
    git(project, ["add", "--", "out-and-back-link.ts"]);
    git(project, ["commit", "-qm", "track out-and-back symlink"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "out-and-back-link.ts" }],
    });
    const outAndBack = readUnitSourceManifest(
      projectAlias,
      "code-generation",
      "alpha",
    );
    expect(outAndBack.ok).toBe(false);
    if (!outAndBack.ok) {
      expect(outAndBack.reason).toContain("out-and-back-link.ts");
      expect(outAndBack.reason).toContain("outside the repository");
    }

    symlinkSync(
      outsideHopDir,
      join(project, "outside-directory-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    symlinkSync(
      "outside-directory-link/hop",
      join(project, "nested-out-and-back-link.ts"),
    );
    git(project, [
      "add",
      "--",
      "outside-directory-link",
      "nested-out-and-back-link.ts",
    ]);
    git(project, ["commit", "-qm", "track nested out-and-back symlink"]);
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "nested-out-and-back-link.ts" }],
    });
    const nestedOutAndBack = readUnitSourceManifest(
      projectAlias,
      "code-generation",
      "alpha",
    );
    expect(nestedOutAndBack.ok).toBe(false);
    if (!nestedOutAndBack.ok) {
      expect(nestedOutAndBack.reason).toContain(
        "nested-out-and-back-link.ts",
      );
      expect(nestedOutAndBack.reason).toContain(
        "outside the repository",
      );
    }

    mkdirSync(join(project, "real-directory"), { recursive: true });
    writeFileSync(join(project, "real-directory", "inner.ts"), "inner\n");
    symlinkSync(
      "real-directory",
      join(project, "linked-directory"),
      process.platform === "win32" ? "junction" : "dir",
    );
    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "linked-directory" }],
    });
    const linkedDirectoryExact = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(linkedDirectoryExact.ok).toBe(true);

    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "real-directory/inner.ts" }],
    });
    expect(
      readUnitSourceManifest(project, "code-generation", "alpha").ok,
    ).toBe(true);

    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "linked-directory/inner.ts" }],
    });
    const throughLinkedDirectory = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(throughLinkedDirectory.ok).toBe(false);
    if (!throughLinkedDirectory.ok) {
      expect(throughLinkedDirectory.reason).toContain(
        'traverses symlinked directory "linked-directory"',
      );
      expect(throughLinkedDirectory.reason).toContain(
        "Source claims bind link text, not target bytes",
      );
      expect(throughLinkedDirectory.reason).toContain(
        "claim the real target path instead, or restructure the link",
      );
      expect(throughLinkedDirectory.reason).not.toContain(
        "claim the link itself",
      );
      expect(throughLinkedDirectory.reason).not.toContain(
        "Git could not verify ignore rules",
      );
    }

    manifest(record, "alpha", {
      stage: "code-generation",
      unit: "alpha",
      version: 1,
      writes: [{ path: "linked-directory/" }],
    });
    const linkedDirectoryPrefix = readUnitSourceManifest(
      project,
      "code-generation",
      "alpha",
    );
    expect(linkedDirectoryPrefix.ok).toBe(false);
    if (!linkedDirectoryPrefix.ok) {
      expect(linkedDirectoryPrefix.reason).toContain(
        '"real-directory" is a directory and cannot be bound through a symlinked directory claim',
      );
      expect(linkedDirectoryPrefix.reason).not.toContain(
        'directory claims must end with "/"',
      );
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

describe("t305 content-addressed source review evidence", () => {
  test("baseline and unit snapshots round-trip and fail closed after destruction or tamper", () => {
    const { project, record } = fixture();
    const listing = workspaceSourceListing(project); expect(listing).not.toBeNull();
    if (listing === null) return;
    expect(listing.get("\0app.ts")).toMatch(/^100644 [0-9a-f]{40,64}$/);
    const baseline = writeBaselineSourceSnapshot(project, "code-generation", listing);
    expect(readBaselineSourceSnapshot(project, "code-generation", baseline)?.get("\0app.ts"))
      .toMatch(/^100644 [0-9a-f]{40,64}$/);
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "app.ts" }] });
    const claims = readUnitSourceManifest(project, "code-generation", "alpha"); expect(claims.ok).toBe(true);
    if (!claims.ok) return;
    const unit = writeUnitSourceSnapshot(project, "code-generation", "alpha", listing, claims, claims.rawBytesSha256);
    expect(readUnitSourceSnapshot(project, "code-generation", "alpha", unit)?.manifestSha256).toBe(claims.rawBytesSha256);
    const unitPath = join(record, ".aidlc-engine/source-review", "code-generation", `unit-alpha-${unit.slice(7, 19)}.tsv`);
    writeFileSync(unitPath, "tampered\n");
    expect(readUnitSourceSnapshot(project, "code-generation", "alpha", unit)).toBeNull();
  });

  // Two one-file listings whose sha256 share their first 12 hex digits, the
  // address a snapshot is kept under (found by a birthday search).
  const SAME_ADDRESS = ["00000000000000000000000000000000005f4ee4", "0000000000000000000000000000000000ca228a"]
    .map((oid) => new Map([["\0app.ts", `100644 ${oid}`]]));

  test("a start snapshot taken again over damage at its address puts its own bytes back; anything whole there stops", () => {
    const { project, record } = fixture();
    const [first, second] = SAME_ADDRESS;
    const address = (listing: Map<string, string>) => sourceListingSha256(serializeSourceListing(listing)).slice(0, 12);
    expect(address(first)).toBe(address(second));
    const baseline = writeBaselineSourceSnapshot(project, "code-generation", first);
    const path = join(record, ".aidlc-engine/source-review", "code-generation", `baseline-${address(first)}.tsv`);
    const whole = readFileSync(path);
    // Another listing at the same address is a clash: the first stays whole.
    expect(() => writeBaselineSourceSnapshot(project, "code-generation", second)).toThrow(/address collision or corruption/);
    expect(readFileSync(path).equals(whole)).toBe(true);
    // Bytes no listing at this address has, a file that cannot be read, or an
    // empty folder: none is anything a record names, so the snapshot goes back.
    // Windows and root read a file whatever its mode, so it is unreadable only elsewhere.
    const damages = [
      () => writeFileSync(path, "workspace\nnot the listing it was\n"),
      ...(process.platform !== "win32" && process.getuid?.() !== 0 ? [() => chmodSync(path, 0o000)] : []),
      () => { rmSync(path); mkdirSync(path); },
    ];
    for (const damage of damages) {
      damage();
      expect(writeBaselineSourceSnapshot(project, "code-generation", first)).toBe(baseline);
      expect(readFileSync(path).equals(whole)).toBe(true);
      expect(readBaselineSourceSnapshot(project, "code-generation", baseline)).not.toBeNull();
    }
    // A folder holding anything stops, and is left exactly as it was, with
    // nothing written beside it.
    const snapshots = join(record, ".aidlc-engine/source-review", "code-generation");
    const beside = () => readdirSync(snapshots).sort();
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, "kept.txt"), "something of someone's\n");
    const before = beside();
    expect(() => writeBaselineSourceSnapshot(project, "code-generation", first)).toThrow();
    expect(readdirSync(path)).toEqual(["kept.txt"]);
    expect(readFileSync(join(path, "kept.txt"), "utf-8")).toBe("something of someone's\n");
    expect(beside()).toEqual(before);
    // An empty folder goes only where the snapshot can then be written: in a
    // folder that cannot be written it stays, and the step stops as before.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      rmSync(join(path, "kept.txt"));
      chmodSync(snapshots, 0o555);
      try {
        expect(() => writeBaselineSourceSnapshot(project, "code-generation", first)).toThrow();
        expect(lstatSync(path).isDirectory()).toBe(true);
        expect(beside()).toEqual(before);
      } finally {
        chmodSync(snapshots, 0o755);
      }
      writeFileSync(join(path, "kept.txt"), "something of someone's\n");
    }
    // A link in its place: a record is never written through one.
    if (process.platform !== "win32") {
      rmSync(path, { recursive: true });
      symlinkSync(join(record, "nowhere"), path);
      expect(() => writeBaselineSourceSnapshot(project, "code-generation", first)).toThrow(/symlink/);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
    }
    // A Unit's reviewed snapshot is not a start snapshot: tampered, it still stops.
    manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "app.ts" }] });
    const claims = readUnitSourceManifest(project, "code-generation", "alpha");
    if (!claims.ok) throw new Error("manifest not read");
    const unit = writeUnitSourceSnapshot(project, "code-generation", "alpha", first, claims, claims.rawBytesSha256);
    const unitPath = join(record, ".aidlc-engine/source-review", "code-generation", `unit-alpha-${unit.slice(7, 19)}.tsv`);
    writeFileSync(unitPath, "tampered\n");
    expect(() => writeUnitSourceSnapshot(project, "code-generation", "alpha", first, claims, claims.rawBytesSha256))
      .toThrow(/address collision or corruption/);
  });

  test("manifest bytes are bound, covering direct-fs post-review tamper and deleted claims", () => {
    const { project, record } = fixture();
    const path = manifest(record, "alpha", { stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "app.ts" }] });
    const first = readUnitSourceManifest(project, "code-generation", "alpha"); expect(first.ok).toBe(true);
    writeFileSync(path, `${JSON.stringify({ stage: "code-generation", unit: "alpha", version: 1, writes: [] }, null, 2)}\n`);
    const second = readUnitSourceManifest(project, "code-generation", "alpha"); expect(second.ok).toBe(true);
    if (first.ok && second.ok) expect(second.rawBytesSha256).not.toBe(first.rawBytesSha256);
    rmSync(join(project, "app.ts"));
    expect(workspaceSourceListing(project)?.has("\0app.ts")).toBe(false);
  });

  test("legacy OID-only entries migrate by content while modern mode changes remain distinct", () => {
    const oid = "a".repeat(40);
    expect(sourceListingEntriesEqual(oid, `100644 ${oid}`)).toBe(true);
    expect(sourceListingEntriesEqual(`100644 ${oid}`, `100755 ${oid}`)).toBe(false);
  });

  test("a no-Git workspace binds both empty and populated source listings", () => {
    const project = createTestProject();
    dirs.push(project);
    const empty = workspaceSourceState(project);
    expect(empty).not.toBeNull();
    expect(empty?.listing.size).toBe(0);
    expect(empty?.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    writeFileSync(join(project, "untracked-without-git.ts"), "unbound\n");
    const populated = workspaceSourceState(project);
    expect(populated).not.toBeNull();
    expect(populated?.listing.get("\0untracked-without-git.ts")).toMatch(
      /^100644 [0-9a-f]{64}$/,
    );
    expect(populated?.fingerprint).not.toBe(empty?.fingerprint);
  });

  test("no-Git workflow creation is empty while a jump preserves populated source", () => {
    const project = createTestProject();
    dirs.push(project);
    const creationResult = spawnSync(
      process.execPath,
      [
        UTILITY,
        "intent-create",
        "--scope",
        "feature",
        "--label",
        "empty-baseline",
        "--project-dir",
        project,
      ],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: {
          ...process.env,
          AIDLC_WORKFLOW_INTENT: "empty baseline creation",
        },
      },
    );
    expect(
      creationResult.status,
      `${creationResult.stdout ?? ""}${creationResult.stderr ?? ""}`,
    ).toBe(0);
    const creationAudit = readAllAuditShards(project);
    const creationField =
      /\*\*Event\*\*: WORKFLOW_STARTED[\s\S]*?\*\*Source Baseline\*\*: (sha256:[0-9a-f]{64})/
        .exec(creationAudit)?.[1];
    expect(creationField).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      readBaselineSourceSnapshot(
        project,
        "code-generation",
        creationField as string,
      )?.size,
    ).toBe(0);
    const creationBaseline = currentStageSourceBaseline(
      project,
      "code-generation",
      true,
    );
    expect(creationBaseline.state).toBe("ready");
    if (creationBaseline.state === "ready") {
      expect(creationBaseline.listing.size).toBe(0);
    }

    const jumped = createTestProject();
    dirs.push(jumped);
    seedStateFile(jumped, "state-mid-ideation.md");
    git(jumped, ["init", "-q"]);
    git(jumped, ["config", "user.email", "t@test"]);
    git(jumped, ["config", "user.name", "t"]);
    writeFileSync(join(jumped, "existing.ts"), "export const existing = true;\n");
    git(jumped, ["add", "-A"]);
    git(jumped, ["commit", "-qm", "existing source"]);
    const initial = writeBaselineSourceSnapshot(
      jumped,
      "code-generation",
      workspaceSourceListing(jumped) as Map<string, string>,
    );
    appendAuditEntry(
      "WORKFLOW_STARTED",
      { Scope: "feature", "Source Baseline": initial },
      jumped,
    );
    rmSync(join(jumped, ".git"), { recursive: true, force: true });
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}
    const executed = spawnSync(
      process.execPath,
      [
        JUMP,
        "execute",
        "--target",
        "code-generation",
        "--direction",
        "forward",
        "--scope",
        "feature",
        "--project-dir",
        jumped,
      ],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: {
          ...process.env,
          AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
        },
      },
    );
    expect(executed.status, `${executed.stdout ?? ""}${executed.stderr ?? ""}`)
      .toBe(0);
    const jumpBlock = readAllAuditShards(jumped)
      .split(/\n---\n/)
      .filter((block) => block.includes("**Event**: STAGE_JUMPED"))
      .at(-1);
    const jumpField = jumpBlock?.match(
      /^\*\*Source Baseline\*\*: (sha256:[0-9a-f]{64})$/m,
    )?.[1];
    expect(jumpField).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(jumpField).toBe(initial);
    expect(
      readBaselineSourceSnapshot(
        jumped,
        "code-generation",
        jumpField as string,
      )?.size,
    ).toBe(1);
    const selected = currentStageSourceBaseline(
      jumped,
      "code-generation",
      true,
    );
    expect(selected.state).toBe("ready");
    if (selected.state === "ready") expect(selected.listing.size).toBe(1);
    const selectedStageMajor = currentStageSourceBaseline(
      jumped,
      "code-generation",
      false,
    );
    expect(selectedStageMajor.state).toBe("ready");
    if (selectedStageMajor.state === "ready") {
      expect(selectedStageMajor.listing.size).toBe(1);
    }
    const opening = currentSwarmSourceOpeningFingerprint(
      jumped,
      "code-generation",
    );
    expect(opening.state).toBe("ready");
    expect(recordDir(jumped)).not.toBeNull();
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("current swarm source chain binds its opening baseline and latest per-unit convergence", () => {
    const { project } = runtimeFixture();
    const floor = latestMainWorkflowStageRunFloorForProject(
      project,
      "code-generation",
    );
    const opening = currentSwarmSourceOpeningFingerprint(
      project,
      "code-generation",
    );
    expect(opening.state).toBe("ready");
    if (opening.state !== "ready") return;
    const current = workspaceSourceState(project);
    expect(current).not.toBeNull();
    if (current === null) return;
    const commit = spawnSync(
      "git",
      ["-C", project, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    expect(commit).toMatch(/^[0-9a-f]{40,64}$/);

    for (const unit of ["alpha", "beta"]) {
      appendAuditEntry(
        "SWARM_UNIT_CONVERGED",
        {
          "Batch number": "1",
          "Unit name": unit,
          Stage: "code-generation",
          "Run floor": floor,
          "Source Commit": commit,
        },
        project,
      );
      appendAuditEntry(
        "SWARM_SOURCE_MERGED",
        {
          "Batch number": "1",
          "Unit name": unit,
          Stage: "code-generation",
          "Run floor": floor,
          "Previous Source Fingerprint":
            unit === "alpha" ? opening.fingerprint : current.fingerprint,
          "Source Fingerprint": current.fingerprint,
          "Source Commit": commit,
          "Merge commit": commit,
        },
        project,
      );
    }

    const chain = currentSwarmSourceMergeChain(project, "code-generation");
    expect(chain.state).toBe("ready");
    if (chain.state === "ready") {
      expect(chain.fingerprint).toBe(current.fingerprint);
      expect([...chain.units].sort()).toEqual(["alpha", "beta"]);
    }
    expect(opening.fingerprint).toBe(
      sourceListingSha256(
        serializeSourceListing(
          opening.listing ?? new Map(),
        ),
      ),
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});


// `seed` runs in the project before the stage's start listing is taken.
function runtimeFixture(seed: (project: string) => void = () => {}): { project: string; record: string } {
  const { project, record } = fixture();
  seed(project);
  let state = readFileSync(join(FIXTURES_DIR, "state-mid-ideation.md"), "utf-8");
  state = state
    .replace("- **Current Stage**: feasibility", "- **Current Stage**: code-generation\n- **Construction Iteration**: stage-major")
    .replace("- [ ] units-generation \u2014 EXECUTE", "- [x] units-generation \u2014 EXECUTE")
    .replace("- [ ] code-generation — EXECUTE", "- [?] code-generation — EXECUTE");
  writeFileSync(join(record, "aidlc-state.md"), state, "utf-8");
  const dag = join(record, "inception", "units-generation");
  mkdirSync(dag, { recursive: true });
  writeFileSync(join(dag, "unit-of-work-dependency.md"), "```yaml\nunits:\n  - name: alpha\n    depends_on: []\n  - name: beta\n    depends_on: []\n```\n");
  const listing = workspaceSourceListing(project);
  if (listing === null) throw new Error("runtime fixture source listing missing");
  const baseline = writeBaselineSourceSnapshot(project, "code-generation", listing);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", "Source Baseline": baseline }, project);
  appendAuditEntry("STAGE_STARTED", {
    Stage: "code-generation",
    Agent: "aidlc-developer-agent",
    "Source Baseline": baseline,
  }, project);
  // Audit timestamps are second-precision. The boundary is emitted in this
  // test process while product CLIs append from child processes/shards; wait
  // for the next second so the fixture does not manufacture causal ambiguity.
  const boundarySecond = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === boundarySecond) {}
  return { project, record };
}

function seedArtifacts(record: string, unit: string): string {
  const dir = join(record, "construction", unit, "code-generation");
  mkdirSync(dir, { recursive: true });
  for (const name of ["code-generation-plan.md", "unit-test-instructions.md", "code-summary.md", "traceability.json"])
    if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), name.endsWith(".json") ? "{}\n" : `# ${name}\n`);
  return dir;
}

function reviewArtifact(record: string, unit?: string): string {
  const dir = unit
    ? join(record, "construction", unit, "code-generation")
    : join(record, "construction", "code-generation");
  return join(dir, "code-generation-plan.md");
}

function stripReviewAppendix(artifact: string): void {
  const current = readFileSync(artifact, "utf-8");
  const reviewStart = current.search(/^## Review[ \t]*$/m);
  if (reviewStart === -1) return;
  writeFileSync(
    artifact,
    `${current.slice(0, reviewStart).replace(/\s+$/, "")}\n`,
    "utf-8",
  );
}

function appendReviewAppendix(
  artifact: string,
  iteration: string,
  verdict: "READY" | "NOT-READY" = "READY",
): void {
  appendFileSync(
    artifact,
    `\n## Review\n\n**Verdict:** ${verdict}\n**Reviewer:** ${REVIEWER}\n**Iteration:** ${iteration}\n\n### Findings\n\nNo blocking findings.\n`,
    "utf-8",
  );
}

function writeManifest(record: string, unit: string, writes: Array<{ path: string; repo?: string }>): void {
  const dir = seedArtifacts(record, unit);
  writeFileSync(join(dir, "source-manifest.json"), `${JSON.stringify({ stage: "code-generation", unit, version: 1, writes }, null, 2)}\n`);
}

function cli(tool: string, args: string[], project: string, env: Record<string, string> = {}): { rc: number; out: string } {
  const merged = { ...process.env, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1", AIDLC_SKIP_REVISION_BACKSTOP: "1", ...env };
  const r = spawnSync(process.execPath, [tool, ...args, "--project-dir", project], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: merged });
  return { rc: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function review(
  project: string,
  record: string,
  unit: string,
  writes: Array<{ path: string; repo?: string }>,
  env: Record<string, string> = {},
  iteration?: string,
): { request: {rc:number;out:string}; verdict: {rc:number;out:string} } {
  writeManifest(record, unit, writes);
  const prior = (readAllAuditShards(project).match(new RegExp(`\\*\\*Event\\*\\*: REVIEW_REQUESTED[\\s\\S]*?\\*\\*Unit\\*\\*: ${unit}`, "g")) ?? []).length;
  const reviewIteration = iteration ?? String(prior + 1);
  const artifact = reviewArtifact(record, unit);
  stripReviewAppendix(artifact);
  const args = ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", unit, "--iteration", reviewIteration];
  const request = cli(LOG, args, project, env);
  if (request.rc === 0) appendReviewAppendix(artifact, reviewIteration);
  const verdict = request.rc === 0 ? cli(LOG, [...args, "--verdict", "READY"], project, env) : { rc: request.rc, out: request.out };
  return { request, verdict };
}

function approve(project: string, env: Record<string, string> = {}): { rc: number; out: string } {
  return cli(STATE, ["approve", "code-generation", "--user-input", "ship"], project, env);
}

function stripUnitBindings(project: string): void {
  const root = join(project, "aidlc", "spaces", "default", "intents");
  for (const rec of readdirSync(root)) {
    const recordRoot = join(root, rec);
    const audit = join(recordRoot, "audit");
    if (!existsSync(audit)) continue;
    for (const file of readdirSync(audit)) {
      const path = join(audit, file);
      let body = readFileSync(path, "utf-8");
      for (const block of body.split("\n---\n")) {
        if (auditBlockField(block, "Event") !== "REVIEW_COMPLETED") continue;
        const relativeRecord = auditBlockField(block, "Review Record");
        if (relativeRecord === null) continue;
        const recordPath = join(recordRoot, relativeRecord);
        const record = JSON.parse(readFileSync(recordPath, "utf-8")) as ReviewRecord;
        record.unit_source_fingerprint = null;
        const bytes = `${JSON.stringify(record, null, 2)}\n`;
        writeFileSync(recordPath, bytes, "utf-8");
        const previousDigest = auditBlockField(block, "Review Record Digest");
        if (previousDigest !== null) {
          body = body.replace(
            `**Review Record Digest**: ${previousDigest}`,
            `**Review Record Digest**: ${reviewRecordDigest(bytes)}`,
          );
        }
      }
      body = body.replace(
        /^\*\*(?:Unit Source Fingerprint|Unit Source Binding Bypass)\*\*: .*\r?\n/gm,
        "",
      );
      writeFileSync(path, body);
    }
  }
}

function stripAuditFields(
  project: string,
  event: string,
  fields: string[],
): void {
  const intentsRoot = join(
    project,
    "aidlc",
    "spaces",
    "default",
    "intents",
  );
  for (const record of readdirSync(intentsRoot)) {
    const auditDir = join(intentsRoot, record, "audit");
    if (!existsSync(auditDir)) continue;
    for (const file of readdirSync(auditDir).filter((name) => name.endsWith(".md"))) {
      const path = join(auditDir, file);
      const body = readFileSync(path, "utf-8");
      const stripped = body
        .split("\n---\n")
        .map((block) => {
          if (!block.includes(`**Event**: ${event}`)) return block;
          return block
            .split("\n")
            .filter(
              (line) =>
                !fields.some((field) => line.startsWith(`**${field}**:`)),
            )
            .join("\n");
        })
        .join("\n---\n");
      writeFileSync(path, stripped, "utf-8");
    }
  }
}

function swarmFixture(
  seedApplication?: (project: string) => void,
): string {
  const project = setupWorktreeFixture();
  worktreeDirs.push(project);
  // This is a new repository; it does not inherit the execution checkout's
  // local long-path setting. Nested Unit review records can exceed MAX_PATH.
  if (process.platform === "win32") git(project, ["config", "core.longpaths", "true"]);
  git(project, ["config", "user.email", "t@test"]);
  git(project, ["config", "user.name", "t"]);
  const state = readFileSync(
    join(FIXTURES_DIR, "state-construction-with-worktree.md"),
    "utf-8",
  ).replace(/^(- \*\*Bolt Refs\*\*: ).*$/m, "$1");
  writeFileSync(seededStateFile(project), state);
  mkdirSync(seededAuditDir(project), { recursive: true });
  writeFileSync(
    seededAuditShard(project),
    "# AI-DLC Audit Log\n",
    "utf-8",
  );
  writeFileSync(
    join(project, ".gitignore"),
    [
      "aidlc/active-space",
      "aidlc/.aidlc-engine/clone-id",
      "aidlc/spaces/*/intents/active-intent",
      "aidlc/spaces/*/intents/*/runtime-graph.json",
      "aidlc/spaces/*/intents/*/.aidlc-*",
      "aidlc/spaces/*/intents/*/audit/",
      "",
    ].join("\n"),
  );
  seedApplication?.(project);
  git(project, ["add", "-A"]);
  git(project, [
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--amend",
    "--no-edit",
  ]);
  appendAuditEntry(
    "WORKFLOW_STARTED",
    {
      Scope: "feature",
      ...sourceBaselineAuditFields(project, "code-generation"),
    },
    project,
  );
  const boundarySecond = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === boundarySecond) {}
  return project;
}

function writeAuthoredDag(
  project: string,
  units: Array<{ name: string; dependsOn: string[] }>,
): void {
  const dir = join(
    seededRecordDir(project),
    "inception",
    "units-generation",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "unit-of-work-dependency.md"),
    [
      "```yaml",
      "units:",
      ...units.flatMap((unit) => [
        `  - name: ${unit.name}`,
        `    depends_on: [${unit.dependsOn.join(", ")}]`,
      ]),
      "```",
      "",
    ].join("\n"),
  );
}

function runSwarm(
  project: string,
  args: string[],
): { rc: number; out: string } {
  approveSuppliedCheckCommand(project, args);
  const result = spawnSync(
    process.execPath,
    [SWARM, "--project-dir", project, ...args],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
  );
  return {
    rc: result.status ?? -1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function mergeSwarmUnit(
  project: string,
  unit: string,
): { rc: number; out: string } {
  const result = spawnSync(
    process.execPath,
    [
      WORKTREE,
      "merge",
      "--slug",
      unit,
      "--target",
      "main",
      "--strategy",
      "squash",
      "--project-dir",
      project,
    ],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
  );
  return {
    rc: result.status ?? -1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function auditLockWatcher(
  shard: string,
  marker: string,
  slug: string,
) {
  const script = `
    const fs = require("node:fs");
    const shard = process.env.AIDLC_TEST_AUDIT_SHARD;
    const marker = process.env.AIDLC_TEST_AUDIT_MARKER;
    const slug = process.env.AIDLC_TEST_BOLT_SLUG;
    const deadline = Date.now() + ${remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)};
    const poll = () => {
      let body = "";
      try { body = fs.readFileSync(shard, "utf8"); } catch {}
      if (
        body.includes("**Event**: WORKTREE_MERGED") &&
        body.includes("**Bolt slug**: " + slug)
      ) {
        fs.chmodSync(shard, 0o444);
        fs.writeFileSync(marker, "locked\\n");
        process.exit(0);
      }
      if (Date.now() >= deadline) process.exit(2);
      setTimeout(poll, 1);
    };
    poll();
  `;
  return spawn(process.execPath, ["-e", script], {
    env: {
      ...process.env,
      AIDLC_TEST_AUDIT_SHARD: shard,
      AIDLC_TEST_AUDIT_MARKER: marker,
      AIDLC_TEST_BOLT_SLUG: slug,
    },
    stdio: "ignore",
  });
}

describe("t305 real receipt and guard flows", () => {
  test("2 REVIEW_REQUESTED refuses a missing manifest even with the freshness bypass", () => {
    const { project, record } = runtimeFixture(); seedArtifacts(record, "alpha");
    const args = ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"];
    const refused = cli(LOG, args, project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("has no valid source manifest");
    const bypass = cli(LOG, args, project, {
      AIDLC_SKIP_SOURCE_FRESHNESS: "1",
    });
    expect(bypass.rc).toBe(1);
    expect(bypass.out).toContain("has no valid source manifest");
    expect(readAllAuditShards(project)).not.toContain("**Event**: REVIEW_REQUESTED");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A Next.js dynamic route folder is a literal path: the claim is recorded,
  // covers the file under it, and not a sibling folder a character class would
  // have matched.
  test("a bracketed route folder is a literal claim: recorded, covering its file and not a sibling", () => {
    const { project, record } = runtimeFixture();
    for (const dir of ["src/app/items/[itemId]", "src/app/items/i"]) {
      mkdirSync(join(project, dir), { recursive: true });
      writeFileSync(join(project, dir, "page.tsx"), `export default function Page() { return null; } // ${dir}\n`);
    }
    git(project, ["add", "-A"]);
    git(project, ["commit", "-qm", "routes"]);
    const { request } = review(project, record, "alpha", [{ path: "src/app/items/[itemId]/" }]);
    expect(request.rc, request.out).toBe(0);
    const row = readAllAuditShards(project).split("\n---\n").find((block) =>
      auditBlockField(block, "Event") === "REVIEW_REQUESTED" && auditBlockField(block, "Unit") === "alpha");
    const fingerprint = row === undefined ? null : auditBlockField(row, "Unit Source Fingerprint");
    expect(fingerprint).not.toBeNull();
    const snapshot = readUnitSourceSnapshot(project, "code-generation", "alpha", fingerprint ?? "");
    expect(snapshot).not.toBeNull();
    expect([...(snapshot?.listing.keys() ?? [])]).toEqual(["\0src/app/items/[itemId]/page.tsx"]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("REVIEW_REQUESTED with a manifest naming an unrecorded repo offers to add the repo, not to rewrite the manifest", () => {
    const { project, record } = runtimeFixture();
    writeManifest(record, "alpha", [{ repo: "app-b", path: "src/" }]);
    const refused = cli(LOG, ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"], project);
    expect(refused.rc).toBe(1);
    const error = (JSON.parse(refused.out) as { error: string }).error;
    expect(error).toContain('names repo "app-b", which this piece of work does not record');
    expect(error).toContain("intent add-repo app-b");
    expect(error).not.toContain("Write the manifest listing every application-source path");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("the add-repo it offers keeps a repo name with a space whole", () => {
    const { project, record } = runtimeFixture();
    writeManifest(record, "alpha", [{ repo: "app b", path: "src/" }]);
    const refused = cli(LOG, ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"], project);
    expect(refused.rc).toBe(1);
    const error = (JSON.parse(refused.out) as { error: string }).error;
    expect(error).toContain(`intent add-repo ${quoteCommandArgument("app b")} --reason`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // Work started before a project's own submodule stopped being recorded:
  // vendor, a submodule of the project, is its only repo, and the Unit's code
  // is the project's own.
  test("REVIEW_REQUESTED in work that records the project's submodule as its only repo, with the code in the project, asks to take it off; after remove-repo the review is requested", () => {
    const { project, record } = runtimeFixture();
    const library = mkdtempSync(join(tmpdir(), "aidlc-t305-lib-"));
    dirs.push(library);
    writeFileSync(join(library, "index.ts"), "export const slug = 1;\n");
    git(library, ["init", "-q"]); git(library, ["config", "user.email", "t@test"]); git(library, ["config", "user.name", "t"]);
    git(library, ["add", "-A"]); git(library, ["commit", "-qm", "seed"]);
    git(project, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", library.replaceAll("\\", "/"), "vendor"]);
    git(project, ["commit", "-qm", "vendor"]);
    const registry = join(project, "aidlc", "spaces", "default", "intents", "intents.json");
    writeFileSync(registry, readFileSync(registry, "utf-8").replace('"repos":[]', '"repos":["vendor"]'));
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src", "refunds.ts"), "export const refunds = 1;\n");
    writeManifest(record, "alpha", [{ path: "src/refunds.ts" }]);
    const args = ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"];
    const refused = cli(LOG, args, project);
    expect(refused.rc, refused.out).toBe(1);
    const error = (JSON.parse(refused.out) as { error: string }).error;
    expect(error).toContain("Ask the person once whether to take vendor off this work's repos");
    expect(error).toContain("intent remove-repo vendor");
    expect(error).not.toContain("Write the manifest listing every application-source path");
    expect(error).toEndWith("Then request the review again.");
    const removed = cli(UTILITY, ["intent", "remove-repo", "vendor"], project);
    expect(removed.rc, removed.out).toBe(0);
    const requested = cli(LOG, args, project);
    expect(requested.rc, requested.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("REVIEW_COMPLETED and retry-pending refuse source edited after dispatch", () => {
    const { project, record } = runtimeFixture();
    writeManifest(record, "alpha", [{ path: "app.ts" }]);
    const args = ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"];
    expect(cli(LOG, args, project).rc).toBe(0);
    appendReviewAppendix(reviewArtifact(record, "alpha"), "1");
    writeFileSync(join(project, "app.ts"), "export const app = 2;\n");

    const refused = cli(LOG, [...args, "--verdict", "READY"], project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("workspace source changed after REVIEW_REQUESTED");
    const retryWhileChanged = cli(
      LOG,
      [...args, "--retry-pending"],
      project,
    );
    expect(retryWhileChanged.rc).toBe(1);
    expect(retryWhileChanged.out).toContain(
      "cannot rebaseline source changed while review was pending",
    );
    writeFileSync(join(project, "app.ts"), "export const app = 1;\n");
    expect(cli(LOG, [...args, "--retry-pending"], project).rc).toBe(0);
    expect(cli(LOG, [...args, "--verdict", "READY"], project).rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("REVIEW_COMPLETED refuses source-manifest bytes edited after dispatch", () => {
    const { project, record } = runtimeFixture();
    writeManifest(record, "alpha", [{ path: "app.ts" }]);
    const args = ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"];
    expect(cli(LOG, args, project).rc).toBe(0);
    appendReviewAppendix(reviewArtifact(record, "alpha"), "1");
    const path = join(
      record,
      "construction",
      "alpha",
      "code-generation",
      "source-manifest.json",
    );
    writeFileSync(path, `${readFileSync(path, "utf-8")}\n`);

    const refused = cli(LOG, [...args, "--verdict", "READY"], project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain(
      "unit source or source-manifest.json changed after REVIEW_REQUESTED",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("review request refuses an explicitly claimed ignored path without minting a receipt", () => {
    const { project, record } = runtimeFixture();
    writeFileSync(join(project, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(project, "ignored.ts"), "ignored\n");
    writeManifest(record, "alpha", [{ path: "ignored.ts" }]);
    const args = [
      "review",
      "--stage",
      "code-generation",
      "--reviewer",
      REVIEWER,
      "--unit",
      "alpha",
      "--iteration",
      "1",
    ];
    const refused = cli(LOG, args, project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("ignored by Git");
    expect(refused.out).toContain("neither tracked at HEAD nor explicitly registered as source");
    const diagnostic = JSON.parse(refused.out) as { error: string };
    expect(diagnostic.error).toContain('{"version":1,"paths":["ignored.ts"]}');
    expect(readAllAuditShards(project)).not.toMatch(
      /\*\*Event\*\*: REVIEW_REQUESTED[\s\S]*?\*\*Unit\*\*: alpha/,
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("excluded ignored output leaves directory review receipts fresh while source edits invalidate them", () => {
    const { project, record } = runtimeFixture();
    mkdirSync(join(project, "src"));
    writeFileSync(join(project, "src/main.ts"), "export const main = 1;\n");
    writeFileSync(join(project, "src/main.js.map"), "{}\n");
    writeFileSync(join(project, ".gitignore"), "*.js.map\n");
    writeFileSync(join(project, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, exclude: ["src/main.js.map"] }));
    const result = review(project, record, "alpha", [{ path: "src/" }]);
    expect(result.request.rc).toBe(0);
    expect(result.verdict.rc).toBe(0);
    const stage = { slug: "code-generation", phase: "construction", for_each: "unit-of-work", reviewer: REVIEWER, review_artifact: "code-generation-plan", reviewer_max_iterations: 2, workspace_requires: true, produces: ["code-generation-plan", "unit-test-instructions", "code-summary", "traceability"] };
    const state = readFileSync(join(record, "aidlc-state.md"), "utf-8");
    writeFileSync(join(project, "src/main.js.map"), "{\"generated\":true}\n");
    const fresh = freshReviewReceipts(project, state, stage);
    expect(fresh.unitStale.has("alpha")).toBe(false);
    writeFileSync(join(project, "src/main.ts"), "export const main = 2;\n");
    expect(freshReviewReceipts(project, state, stage).unitStale.has("alpha")).toBe(true);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("3 disjoint unit invalidation names only beta and bounded recovery clears", () => {
    const { project, record } = runtimeFixture();
    writeFileSync(join(project, "alpha.ts"), "export const a=1\n"); writeFileSync(join(project, "beta.ts"), "export const b=1\n");
    review(project, record, "alpha", [{ path: "alpha.ts" }]); review(project, record, "beta", [{ path: "beta.ts" }]);
    writeFileSync(join(project, "beta.ts"), "export const b=2\n");
    // Refresh the global outer binding with alpha while beta remains stale.
    review(project, record, "alpha", [{ path: "alpha.ts" }]);
    const refused = approve(project); expect(refused.rc).toBe(1); expect(refused.out).toContain("Changed after review: beta"); expect(refused.out).not.toContain("Changed after review: alpha");
    const recovered = review(project, record, "beta", [{ path: "beta.ts" }]); expect(recovered.verdict.rc).toBe(0); expect(approve(project).rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test.skipIf(process.platform === "win32")("POSIX executable-bit changes invalidate the owning unit after another review refreshes the global binding", () => {
    const { project, record } = runtimeFixture();
    const script = join(project, "script.sh");
    writeFileSync(script, "#!/bin/sh\nexit 0\n");
    chmodSync(script, 0o644);
    expect(statSync(script).mode & 0o111).toBe(0);
    review(project, record, "alpha", [{ path: "script.sh" }]);
    review(project, record, "beta", []);

    chmodSync(script, 0o755);
    expect(statSync(script).mode & 0o111).not.toBe(0);
    review(project, record, "beta", []);
    const refused = approve(project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("Changed after review: alpha");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("retargeting a reviewed in-repo symlink invalidates its owning receipt", () => {
    const { project, record } = runtimeFixture();
    writeFileSync(join(project, "target-a.ts"), "a\n");
    writeFileSync(join(project, "target-b.ts"), "b\n");
    symlinkSync("target-a.ts", join(project, "tracked-link.ts"));
    git(project, ["add", "--", "target-a.ts", "target-b.ts", "tracked-link.ts"]);
    git(project, ["commit", "-qm", "commit tracked symlink and targets"]);
    const alpha = review(
      project,
      record,
      "alpha",
      [{ path: "tracked-link.ts" }, { path: "target-a.ts" }],
    );
    expect(alpha.verdict.rc, alpha.verdict.out).toBe(0);
    rmSync(join(project, "tracked-link.ts"));
    symlinkSync("target-b.ts", join(project, "tracked-link.ts"));
    const beta = review(
      project,
      record,
      "beta",
      [{ path: "target-b.ts" }],
    );
    expect(beta.verdict.rc, beta.verdict.out).toBe(0);
    const refused = approve(project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("Changed after review: alpha");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("4 newest claimant shields overlap, but a stale newer claimant invalidates both", () => {
    const pass = runtimeFixture(); writeFileSync(join(pass.project, "shared.ts"), "export const s=1\n");
    review(pass.project, pass.record, "alpha", [{ path: "shared.ts" }]); writeFileSync(join(pass.project, "shared.ts"), "export const s=2\n"); review(pass.project, pass.record, "beta", [{ path: "shared.ts" }]); expect(approve(pass.project).rc).toBe(0);
    const fail = runtimeFixture(); writeFileSync(join(fail.project, "shared.ts"), "export const s=1\n");
    review(fail.project, fail.record, "alpha", [{ path: "shared.ts" }]); writeFileSync(join(fail.project, "shared.ts"), "export const s=2\n"); review(fail.project, fail.record, "beta", [{ path: "shared.ts" }]); writeFileSync(join(fail.project, "shared.ts"), "export const s=3\n");
    const r=approve(fail.project); expect(r.rc).toBe(1); expect(r.out).toContain("project source changed after aidlc-architecture-reviewer-agent reviewed it");
    const state=readFileSync(join(fail.record,"aidlc-state.md"),"utf-8"); const receipts=freshReviewReceipts(fail.project,state,{slug:"code-generation",phase:"construction",for_each:"unit-of-work",reviewer:REVIEWER,review_artifact:"code-generation-plan",reviewer_max_iterations:2,workspace_requires:true,produces:["code-generation-plan","unit-test-instructions","code-summary","traceability"]}); expect([...receipts.unitStale].sort()).toEqual(["alpha","beta"]);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("4b a shared path holding exactly a newer review's bytes is that Unit's own reviewed build", () => {
    const stage = {slug:"code-generation",phase:"construction",for_each:"unit-of-work",reviewer:REVIEWER,review_artifact:"code-generation-plan",reviewer_max_iterations:2,workspace_requires:true,produces:["code-generation-plan","unit-test-instructions","code-summary","traceability"]};
    const { project, record } = runtimeFixture(); writeFileSync(join(project, "shared.ts"), "export const s=1\n");
    review(project, record, "alpha", [{ path: "shared.ts" }]); writeFileSync(join(project, "shared.ts"), "export const s=2\n"); review(project, record, "beta", [{ path: "shared.ts" }]);
    const state = readFileSync(join(record, "aidlc-state.md"), "utf-8");
    // alpha's shared path moved only to what beta's review recorded; beta's own bytes never moved.
    const built = freshReviewReceipts(project, state, stage);
    expect([...built.unitSourceAttributed]).toEqual(["alpha"]);
    expect([...built.unitSourceMoved.keys()]).toEqual([]);
    // An edit after beta's review matches no review, so nothing is attributed:
    // both Units' reviewed code moved, and each owes its next review pass.
    writeFileSync(join(project, "shared.ts"), "export const s=3\n");
    const edited = freshReviewReceipts(project, state, stage);
    expect([...edited.unitSourceAttributed]).toEqual([]);
    expect([...edited.unitSourceMoved.keys()].sort()).toEqual(["alpha", "beta"]);
    expect(edited.unitSourceMoved.get("alpha")).toEqual({ nextIteration: 2, recoverySpent: false });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("5 unclaimed add refuses; claim+recovery and revert both clear", () => {
    const claimed = runtimeFixture(); review(claimed.project, claimed.record, "alpha", [{ path: "app.ts" }]); review(claimed.project, claimed.record, "beta", []);
    writeFileSync(join(claimed.project, "extra.ts"), "export const x=1\n"); review(claimed.project, claimed.record, "beta", []);
    expect(approve(claimed.project).out).toContain("no Unit's review covers");
    review(claimed.project, claimed.record, "alpha", [{ path: "app.ts" }, { path: "extra.ts" }]); expect(approve(claimed.project).rc).toBe(0);
    const reverted = runtimeFixture(); review(reverted.project, reverted.record, "alpha", [{ path: "app.ts" }]); review(reverted.project, reverted.record, "beta", []);
    writeFileSync(join(reverted.project, "extra.ts"), "export const x=1\n"); review(reverted.project, reverted.record, "beta", []); expect(approve(reverted.project).rc).toBe(1); rmSync(join(reverted.project, "extra.ts")); expect(approve(reverted.project).rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a file the agent changed before the plan was picked, put back since, is nobody's change", () => {
    // The pick's Source Baseline holds the agent's early edit (app = 1); before it the file held app = 0, as the
    // creation kept with the work (aidlc-before-pick.ts). The person ran the undo the pick's line named.
    const keepBeforePick = (project: string): void => {
      const before = workspaceSourceListing(project)?.get("\0app.ts")?.split(" ")[1];
      mkdirSync(engineDir(project), { recursive: true });
      writeFileSync(join(engineDir(project), "before-pick.json"), `${JSON.stringify({ files: [{ path: "app.ts", listed: before }] })}\n`);
    };
    const putBack = runtimeFixture();
    writeFileSync(join(putBack.project, "app.ts"), "export const app = 0;\n");
    keepBeforePick(putBack.project);
    review(putBack.project, putBack.record, "alpha", []); review(putBack.project, putBack.record, "beta", []);
    const approved = approve(putBack.project);
    expect(approved.out).not.toContain("no Unit's review covers");
    expect(approved.rc, approved.out).toBe(0);
    // Any other content is still a change no Unit claimed.
    const other = runtimeFixture();
    writeFileSync(join(other.project, "app.ts"), "export const app = 0;\n");
    keepBeforePick(other.project);
    writeFileSync(join(other.project, "app.ts"), "export const app = 2;\n");
    review(other.project, other.record, "alpha", []); review(other.project, other.record, "beta", []);
    expect(approve(other.project).out).toContain("no Unit's review covers");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // After a git pull, a teammate's commit is nobody's change in this work: the
  // project is a clone whose branch tracks a branch of a team remote (a bare
  // repository here), and a teammate pushes to it.
  const teamFixture = (policy: "strict" | "relaxed" = "strict"): { project: string; record: string; pullMove: () => void } => {
    let mate = "";
    const made = runtimeFixture((project) => {
      for (const [path, body] of Object.entries({ "README.md": "# shop\n", "web/app.js": "render();\n", "web/index.html": "<html></html>\n" })) {
        mkdirSync(join(project, path, ".."), { recursive: true });
        writeFileSync(join(project, path), body);
      }
      git(project, ["add", "-A"]); git(project, ["commit", "-qm", "the shop"]);
      const remote = `${project}-origin.git`;
      mate = `${project}-mate`;
      dirs.push(remote, mate);
      git(project, ["init", "-q", "--bare", remote]);
      git(project, ["remote", "add", "origin", remote]);
      git(project, ["push", "-q", "-u", "origin", "HEAD"]);
      const branch = spawnSync("git", ["-C", project, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf-8" }).stdout.trim();
      git(project, ["clone", "-q", "-b", branch, remote, mate]);
      git(mate, ["config", "user.email", "mate@test"]); git(mate, ["config", "user.name", "mate"]);
    });
    if (policy === "relaxed") {
      const state = join(made.record, "aidlc-state.md");
      writeFileSync(state, readFileSync(state, "utf-8").replace("- **Change Control**: strict (from scope feature)", "- **Guard Policy**: relaxed (from scope feature)"));
    }
    const pullMove = (): void => {
      git(mate, ["rm", "-q", "-r", "--", "web"]);
      writeFileSync(join(mate, "README.md"), "# shop\n\nThe web page now lives in its own repository.\n");
      git(mate, ["commit", "-qam", "move web out"]); git(mate, ["push", "-q"]);
      git(made.project, ["pull", "-q", "--no-rebase"]);
    };
    return { ...made, pullMove };
  };

  test("strict: a teammate's commit pulled before or after the Units' reviews is no change of theirs, and Code Generation completes", () => {
    for (const when of ["before", "after"] as const) {
      const { project, record, pullMove } = teamFixture();
      if (when === "before") pullMove();
      review(project, record, "alpha", [{ path: "app.ts" }]); review(project, record, "beta", []);
      if (when === "after") pullMove();
      const approved = approve(project);
      expect(approved.out, when).not.toContain("no Unit's review covers");
      expect(approved.rc, `${when}: ${approved.out}`).toBe(0);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("after a git pull, the build's own file no Unit claims is still the one named: refused under strict, kept and said under relaxed", () => {
    const strict = teamFixture();
    strict.pullMove();
    writeFileSync(join(strict.project, "extra.ts"), "export const extra = 1;\n");
    review(strict.project, strict.record, "alpha", [{ path: "app.ts" }]); review(strict.project, strict.record, "beta", []);
    const refused = approve(strict.project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("1 change made during Code Generation that no Unit's review covers (extra.ts)");
    const relaxed = teamFixture("relaxed");
    relaxed.pullMove();
    writeFileSync(join(relaxed.project, "extra.ts"), "export const extra = 1;\n");
    review(relaxed.project, relaxed.record, "alpha", [{ path: "app.ts" }]); review(relaxed.project, relaxed.record, "beta", []);
    const kept = approve(relaxed.project);
    expect(kept.rc, kept.out).toBe(0);
    expect(kept.out).toContain("These files changed outside any unit's work in Code Generation: extra.ts. Kept them.");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // The shop keeps web as a submodule with its own team remote; a teammate moves it on, and the person pulls and
  // updates it.
  const submoduleFixture = (policy: "strict" | "relaxed" = "strict"): { project: string; record: string; pullMove: () => void } => {
    let mate = "";
    const made = runtimeFixture((project) => {
      const web = `${project}-web`;
      dirs.push(web, `${web}.git`);
      mkdirSync(web, { recursive: true });
      writeFileSync(join(web, "app.js"), "render();\n"); writeFileSync(join(web, "index.html"), "<html></html>\n");
      git(web, ["init", "-q"]); git(web, ["config", "user.email", "t@test"]); git(web, ["config", "user.name", "t"]);
      git(web, ["add", "-A"]); git(web, ["commit", "-qm", "the web page"]);
      git(web, ["init", "-q", "--bare", `${web}.git`]); git(web, ["remote", "add", "origin", `${web}.git`]); git(web, ["push", "-q", "-u", "origin", "HEAD"]);
      git(project, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", `${web}.git`.replaceAll("\\", "/"), "web"]);
      git(project, ["commit", "-qm", "the web page as a submodule"]);
      const remote = `${project}-origin.git`;
      mate = `${project}-mate`;
      dirs.push(remote, mate);
      git(project, ["init", "-q", "--bare", remote]);
      git(project, ["remote", "add", "origin", remote]);
      git(project, ["push", "-q", "-u", "origin", "HEAD"]);
      const branch = spawnSync("git", ["-C", project, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf-8" }).stdout.trim();
      git(project, ["clone", "-q", "-b", branch, remote, mate]);
      git(mate, ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]);
      for (const dir of [mate, join(mate, "web")]) { git(dir, ["config", "user.email", "mate@test"]); git(dir, ["config", "user.name", "mate"]); }
    });
    if (policy === "relaxed") {
      const state = join(made.record, "aidlc-state.md");
      writeFileSync(state, readFileSync(state, "utf-8").replace("- **Change Control**: strict (from scope feature)", "- **Guard Policy**: relaxed (from scope feature)"));
    }
    const pullMove = (): void => {
      const web = join(mate, "web");
      writeFileSync(join(web, "app.js"), "render(wishlist);\n");
      git(web, ["commit", "-qam", "the wishlist"]);
      const branch = spawnSync("git", ["-C", web, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf-8" }).stdout.trim().replace(/^origin\//, "");
      git(web, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
      git(mate, ["add", "--", "web"]); git(mate, ["commit", "-qm", "web moved on"]); git(mate, ["push", "-q"]);
      git(made.project, ["pull", "-q", "--no-rebase"]);
      git(made.project, ["-c", "protocol.file.allow=always", "submodule", "update", "-q"]);
    };
    return { ...made, pullMove };
  };

  test("a teammate's move of the web submodule, pulled and updated, is no change of the Units': Code Generation completes under relaxed and strict with nothing said", () => {
    for (const policy of ["relaxed", "strict"] as const) {
      const { project, record, pullMove } = submoduleFixture(policy);
      pullMove();
      review(project, record, "alpha", [{ path: "app.ts" }]); review(project, record, "beta", []);
      const approved = approve(project);
      expect(approved.out, policy).not.toContain("no Unit's review covers");
      expect(approved.out, policy).not.toContain("changed outside any unit's work");
      expect(approved.rc, `${policy}: ${approved.out}`).toBe(0);
    }
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("beside a teammate's move of the web submodule, the build's own file inside it is named: refused under strict, kept and said under relaxed", () => {
    const strict = submoduleFixture();
    strict.pullMove();
    writeFileSync(join(strict.project, "web", "extra.js"), "export const extra = 1;\n");
    review(strict.project, strict.record, "alpha", [{ path: "app.ts" }]); review(strict.project, strict.record, "beta", []);
    const refused = approve(strict.project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("1 change made during Code Generation that no Unit's review covers (web/extra.js)");
    const relaxed = submoduleFixture("relaxed");
    relaxed.pullMove();
    writeFileSync(join(relaxed.project, "web", "extra.js"), "export const extra = 1;\n");
    review(relaxed.project, relaxed.record, "alpha", [{ path: "app.ts" }]); review(relaxed.project, relaxed.record, "beta", []);
    const kept = approve(relaxed.project);
    expect(kept.rc, kept.out).toBe(0);
    expect(kept.out).toContain("These files changed outside any unit's work in Code Generation: web/extra.js. Kept them.");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a remote branch git cannot read: the pulled files are counted as before, and the close refuses in its own words", () => {
    const { project, record, pullMove } = teamFixture();
    pullMove();
    const branch = spawnSync("git", ["-C", project, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf-8" }).stdout.trim();
    writeFileSync(join(project, ".git", "refs", "remotes", "origin", branch), `${"1".repeat(40)}\n`);
    review(project, record, "alpha", [{ path: "app.ts" }]); review(project, record, "beta", []);
    const refused = approve(project);
    expect(refused.rc).toBe(1);
    const said = JSON.parse(refused.out.trim().split("\n").at(-1) ?? "{}") as { error?: string };
    expect(said.error, refused.out).toContain(
      "3 changes made during Code Generation that no Unit's review covers (README.md, web/app.js, web/index.html)",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a setting recorded during the stage is not unclaimed source", () => {
    const { project, record } = runtimeFixture();
    review(project, record, "alpha", [{ path: "app.ts" }]); review(project, record, "beta", []);
    const before = workspaceSourceState(project)?.fingerprint;
    // A person records a kill switch mid-stage, locally and for the team: AI-DLC's
    // own settings at the workspace root, like the aidlc/ shell beside them.
    writeFileSync(join(project, "aidlc.settings.local.json"), `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses: ["AIDLC_DISABLE_SENSORS"] } })}\n`);
    writeFileSync(join(project, "aidlc.settings.json"), `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, swarm: true } })}\n`);
    expect(workspaceSourceState(project)?.fingerprint).toBe(before);
    const current = workspaceSourceListing(project);
    expect(current?.has("\0aidlc.settings.json")).toBe(false);
    // Evidence recorded before they left the boundary still compares.
    const appEntry = current?.get("\0app.ts");
    expect(appEntry).toBeDefined();
    const recorded = new Map(current ?? []);
    recorded.set("\0aidlc.settings.json", appEntry as string);
    recorded.set("\0aidlc.settings.local.json", appEntry as string);
    expect([...recordedSourceListingUnderCurrentBoundary(recorded, current ?? new Map()).keys()].sort())
      .toEqual([...(current?.keys() ?? [])].sort());
    expect(approve(project).rc).toBe(0);
    // The same name anywhere else is the team's file.
    const nested = runtimeFixture();
    const nestedBefore = workspaceSourceState(nested.project)?.fingerprint;
    mkdirSync(join(nested.project, "pkg"), { recursive: true });
    writeFileSync(join(nested.project, "pkg", "aidlc.settings.json"), "{}\n");
    expect(workspaceSourceState(nested.project)?.fingerprint).not.toBe(nestedBefore);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a repo linked after the work started is read from the Units' own starts: its files are no change, an unclaimed edit in it still refuses", () => {
    const linked = (): { project: string; record: string; repo: string; take: (unit: string) => void } => {
      const made = runtimeFixture();
      const repo = `${made.project}-orders`;
      dirs.push(repo);
      mkdirSync(repo);
      writeFileSync(join(repo, "orders.ts"), "export const orders = 1;\n");
      writeFileSync(join(repo, "refunds.ts"), "export const refunds = 1;\n");
      symlinkSync(repo, join(made.project, "orders"));
      const take = (unit: string): void => {
        broughtFileNames(made.project, readFileSync(join(made.record, "aidlc-state.md"), "utf-8"), false, unit);
        expect(buildStartListing(made.project, unit)?.since).toBe("unit");
      };
      return { ...made, repo, take };
    };

    const clean = linked();
    clean.take("alpha"); clean.take("beta");
    review(clean.project, clean.record, "alpha", [{ path: "app.ts" }]); review(clean.project, clean.record, "beta", []);
    const approved = approve(clean.project);
    expect(approved.out).not.toContain("no Unit's review covers");
    expect(approved.rc, approved.out).toBe(0);

    const edited = linked();
    edited.take("alpha"); edited.take("beta");
    writeFileSync(join(edited.repo, "orders.ts"), "export const orders = 2;\n");
    review(edited.project, edited.record, "alpha", [{ path: "app.ts" }]); review(edited.project, edited.record, "beta", []);
    expect(approve(edited.project).out).toContain("1 change made during Code Generation that no Unit's review covers (orders@target/orders.ts)");

    const between = linked();
    between.take("alpha");
    writeFileSync(join(between.repo, "refunds.ts"), "export const refunds = 2;\n");
    between.take("beta");
    review(between.project, between.record, "alpha", [{ path: "app.ts" }]); review(between.project, between.record, "beta", []);
    expect(approve(between.project).out).toContain("1 change made during Code Generation that no Unit's review covers (orders@target/refunds.ts)");

    const unlinked = linked();
    unlinked.take("alpha"); unlinked.take("beta");
    rmSync(join(unlinked.project, "orders"));
    review(unlinked.project, unlinked.record, "alpha", [{ path: "app.ts" }]); review(unlinked.project, unlinked.record, "beta", []);
    expect(approve(unlinked.project).rc).toBe(0);

    const midway = linked();
    rmSync(join(midway.project, "orders"));
    midway.take("alpha");
    symlinkSync(midway.repo, join(midway.project, "orders"));
    midway.take("beta");
    review(midway.project, midway.record, "alpha", [{ path: "app.ts" }]); review(midway.project, midway.record, "beta", []);
    expect(approve(midway.project).out).toContain("no Unit's review covers (orders, orders@target/orders.ts, orders@target/refunds.ts)");

    const untaken = linked();
    review(untaken.project, untaken.record, "alpha", [{ path: "app.ts" }]); review(untaken.project, untaken.record, "beta", []);
    expect(approve(untaken.project).out).toContain("no Unit's review covers (orders, orders@target/orders.ts, orders@target/refunds.ts)");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an edit in a repo linked after the work started, made before the first Unit's Code Generation began, is in every Unit's start: the close names nothing", () => {
    const { project, record } = runtimeFixture();
    const repo = `${project}-orders`;
    dirs.push(repo);
    mkdirSync(repo);
    writeFileSync(join(repo, "orders.ts"), "export const orders = 1;\n");
    symlinkSync(repo, join(project, "orders"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(repo, "orders.ts"), "export const orders = 2;\n");
    for (const unit of ["alpha", "beta"]) {
      broughtFileNames(project, readFileSync(join(record, "aidlc-state.md"), "utf-8"), false, unit);
      expect(buildStartListing(project, unit)?.since).toBe("unit");
    }
    review(project, record, "alpha", [{ path: "app.ts" }]); review(project, record, "beta", []);
    const approved = approve(project);
    expect(approved.out).not.toContain("no Unit's review covers");
    expect(approved.rc, approved.out).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a repo in the work's own list that was not on disk when the work started is read from the Units' own starts: its files are no change, an unclaimed edit in it still refuses", () => {
    const recorded = (): { project: string; record: string; repo: string; take: (unit: string) => void } => {
      const made = runtimeFixture();
      rmSync(join(made.project, ".git"), { recursive: true, force: true });
      const shop = join(made.project, "shop");
      mkdirSync(shop);
      git(shop, ["init", "-q"]); git(shop, ["config", "user.email", "t@test"]); git(shop, ["config", "user.name", "t"]);
      writeFileSync(join(shop, "shop.ts"), "export const shop = 1;\n"); git(shop, ["add", "-A"]); git(shop, ["commit", "-qm", "seed"]);
      const registry = join(made.project, "aidlc", "spaces", "default", "intents", "intents.json");
      const rows = JSON.parse(readFileSync(registry, "utf-8"));
      rows[0].repos = ["orders", "shop"];
      writeFileSync(registry, `${JSON.stringify(rows)}\n`);
      const listing = workspaceSourceListing(made.project);
      if (listing === null) throw new Error("recorded repo fixture source listing missing");
      appendAuditEntry("STAGE_JUMPED", { Target: "code-generation", "Source Baseline": writeBaselineSourceSnapshot(made.project, "code-generation", listing) }, made.project);
      const boundary = Math.floor(Date.now() / 1000);
      while (Math.floor(Date.now() / 1000) === boundary) {}
      const repo = `${made.project}-orders`;
      dirs.push(repo);
      mkdirSync(repo);
      git(repo, ["init", "-q"]); git(repo, ["config", "user.email", "t@test"]); git(repo, ["config", "user.name", "t"]);
      writeFileSync(join(repo, "orders.ts"), "export const orders = 1;\n");
      writeFileSync(join(repo, "refunds.ts"), "export const refunds = 1;\n");
      git(repo, ["add", "-A"]); git(repo, ["commit", "-qm", "seed"]);
      symlinkSync(repo, join(made.project, "orders"), process.platform === "win32" ? "junction" : "dir");
      const take = (unit: string): void => {
        broughtFileNames(made.project, readFileSync(join(made.record, "aidlc-state.md"), "utf-8"), false, unit);
        expect(buildStartListing(made.project, unit)?.since).toBe("unit");
      };
      return { ...made, repo, take };
    };
    const reviewBoth = (made: { project: string; record: string }): void => {
      review(made.project, made.record, "alpha", [{ repo: "shop", path: "shop.ts" }]); review(made.project, made.record, "beta", []);
    };

    const clean = recorded();
    clean.take("alpha"); clean.take("beta");
    reviewBoth(clean);
    const approved = approve(clean.project);
    expect(approved.out).not.toContain("no Unit's review covers");
    expect(approved.rc, approved.out).toBe(0);

    const edited = recorded();
    edited.take("alpha"); edited.take("beta");
    writeFileSync(join(edited.repo, "orders.ts"), "export const orders = 2;\n");
    reviewBoth(edited);
    expect(approve(edited.project).out).toContain("1 change made during Code Generation that no Unit's review covers (orders/orders.ts)");

    const between = recorded();
    between.take("alpha");
    writeFileSync(join(between.repo, "refunds.ts"), "export const refunds = 2;\n");
    between.take("beta");
    reviewBoth(between);
    expect(approve(between.project).out).toContain("1 change made during Code Generation that no Unit's review covers (orders/refunds.ts)");

    const midway = recorded();
    rmSync(join(midway.project, "orders"));
    midway.take("alpha");
    symlinkSync(midway.repo, join(midway.project, "orders"), process.platform === "win32" ? "junction" : "dir");
    midway.take("beta");
    reviewBoth(midway);
    expect(approve(midway.project).out).toContain("no Unit's review covers (orders/orders.ts, orders/refunds.ts)");

    const untaken = recorded();
    reviewBoth(untaken);
    expect(approve(untaken.project).out).toContain("no Unit's review covers (orders/orders.ts, orders/refunds.ts)");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("rejection never launders an unclaimed path into the next attempt baseline", () => {
    const { project, record } = runtimeFixture();
    writeFileSync(join(project, "evil.ts"), "export const evil = true;\n");
    review(project, record, "alpha", [{ path: "app.ts" }]);
    review(project, record, "beta", []);

    const rejected = cli(
      STATE,
      ["reject", "code-generation", "--feedback", "revise the reviewed work"],
      project,
    );
    expect(rejected.rc, rejected.out).toBe(0);
    expect(
      review(project, record, "alpha", [{ path: "app.ts" }], {}, "1").verdict.rc,
    ).toBe(0);
    expect(review(project, record, "beta", [], {}, "1").verdict.rc).toBe(0);
    const refused = cli(STATE, ["revise", "code-generation"], project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("evil.ts");
    expect(refused.out).toContain("no Unit's review covers");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("6 unit-major ignores late STAGE_STARTED; a destroyed baseline is said once, a changed one fails closed", () => {
    const late = runtimeFixture(); const state=join(late.record,"aidlc-state.md"); writeFileSync(state,readFileSync(state,"utf-8").replace("stage-major","unit-major"));
    writeFileSync(join(late.project,"late.ts"),"export const late=1\n");
    const now=workspaceSourceListing(late.project)!; appendAuditEntry("STAGE_STARTED",{Workflow:"single-stage:code-generation",Stage:"code-generation",Agent:"aidlc-developer-agent","Source Baseline":writeBaselineSourceSnapshot(late.project,"code-generation",now)},late.project);
    const syntheticSecond=Math.floor(Date.now()/1000); while(Math.floor(Date.now()/1000)===syntheticSecond){}
    review(late.project,late.record,"alpha",[{path:"app.ts"}]); review(late.project,late.record,"beta",[]); const lateState=readFileSync(state,"utf-8"); const lateReceipts=freshReviewReceipts(late.project,lateState,{slug:"code-generation",phase:"construction",for_each:"unit-of-work",reviewer:REVIEWER,review_artifact:"code-generation-plan",reviewer_max_iterations:2,workspace_requires:true,produces:["code-generation-plan","unit-test-instructions","code-summary","traceability"]}); expect(lateReceipts.sourceBaseline.state).toBe("ready"); if (lateReceipts.sourceBaseline.state === "ready") expect(lateReceipts.sourceBaseline.listing.has("\0late.ts")).toBe(false); expect(approve(late.project).out).toContain("late.ts");
    const destroyed=runtimeFixture(); review(destroyed.project,destroyed.record,"alpha",[{path:"app.ts"}]); review(destroyed.project,destroyed.record,"beta",[]);
    const audit=readAllAuditShards(destroyed.project); const hash=/\*\*Source Baseline\*\*: sha256:([0-9a-f]{64})/.exec(audit)![1]; rmSync(join(destroyed.record,".aidlc-engine/source-review","code-generation",`baseline-${hash.slice(0,12)}.tsv`)); const carried=approve(destroyed.project); expect(carried.rc,carried.out).toBe(0); expect(carried.out).toContain("I couldn't check whether anything else in your project changed during Code Generation, so I carried on without that check.");
    const changed=runtimeFixture(); review(changed.project,changed.record,"alpha",[{path:"app.ts"}]); review(changed.project,changed.record,"beta",[]);
    const changedHash=/\*\*Source Baseline\*\*: sha256:([0-9a-f]{64})/.exec(readAllAuditShards(changed.project))![1]; writeFileSync(join(changed.record,".aidlc-engine/source-review","code-generation",`baseline-${changedHash.slice(0,12)}.tsv`),"workspace\nnot the listing it was\n"); const held=approve(changed.project); expect(held.rc).toBe(1); expect(held.out).toContain("because I have no usable snapshot of your project from before Code Generation started");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("7 manifest tamper and 8 claimed deletion make only the owning unit stale", () => {
    const tamper=runtimeFixture(); review(tamper.project,tamper.record,"alpha",[{path:"app.ts"}]); review(tamper.project,tamper.record,"beta",[]); writeManifest(tamper.record,"alpha",[]); expect(approve(tamper.project).out).toContain("Changed after review: alpha");
    const deleted=runtimeFixture(); writeFileSync(join(deleted.project,"alpha.ts"),"a\n"); review(deleted.project,deleted.record,"alpha",[{path:"alpha.ts"}]); review(deleted.project,deleted.record,"beta",[]); rmSync(join(deleted.project,"alpha.ts")); review(deleted.project,deleted.record,"beta",[]); expect(approve(deleted.project).out).toContain("Changed after review: alpha");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("9 fieldless per-unit bindings preserve legacy global policy and 11 zero-unit stays manifest-free", () => {
    const legacy=runtimeFixture(); review(legacy.project,legacy.record,"alpha",[{path:"app.ts"}]); review(legacy.project,legacy.record,"beta",[]); stripUnitBindings(legacy.project); expect(approve(legacy.project).rc).toBe(0);
    const zero=runtimeFixture(); rmSync(join(zero.record,"inception"),{recursive:true,force:true});
    const zeroArtifact=reviewArtifact(zero.record); mkdirSync(join(zeroArtifact,".."),{recursive:true}); writeFileSync(zeroArtifact,"# code-generation-plan.md\n");
    const args=["review","--stage","code-generation","--reviewer",REVIEWER,"--iteration","1"]; expect(cli(LOG,args,zero.project).rc).toBe(0); appendReviewAppendix(zeroArtifact,"1"); expect(cli(LOG,[...args,"--verdict","READY"],zero.project).rc).toBe(0); expect(approve(zero.project).rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("missing baseline fields fail closed after modern evidence but pure legacy stays open", () => {
    const modern = runtimeFixture();
    review(modern.project, modern.record, "alpha", [{ path: "app.ts" }]);
    review(modern.project, modern.record, "beta", []);
    stripAuditFields(modern.project, "WORKFLOW_STARTED", ["Source Baseline"]);
    stripAuditFields(modern.project, "STAGE_STARTED", ["Source Baseline"]);
    const modernState = readFileSync(
      join(modern.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(modern.project, modernState, {
        slug: "code-generation",
        phase: "construction",
        for_each: "unit-of-work",
        reviewer: REVIEWER,
        review_artifact: "code-generation-plan",
        reviewer_max_iterations: 2,
        workspace_requires: true,
        produces: [
          "code-generation-plan",
          "unit-test-instructions",
          "code-summary",
          "traceability",
        ],
      }).sourceBaseline.state,
    ).toBe("invalid");
    expect(
      currentStageSourceBaseline(
        modern.project,
        "code-generation",
        false,
      ).state,
    ).toBe("invalid");
    const refused = approve(modern.project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain(
      "because I have no usable snapshot of your project from before Code Generation started",
    );

    const legacy = runtimeFixture();
    review(legacy.project, legacy.record, "alpha", [{ path: "app.ts" }]);
    review(legacy.project, legacy.record, "beta", []);
    stripAuditFields(legacy.project, "WORKFLOW_STARTED", ["Source Baseline"]);
    stripAuditFields(legacy.project, "STAGE_STARTED", ["Source Baseline"]);
    stripUnitBindings(legacy.project);
    rmSync(
      join(legacy.record, ".aidlc-engine/source-review"),
      { recursive: true, force: true },
    );
    for (const unit of ["alpha", "beta"]) {
      rmSync(
        join(
          legacy.record,
          "construction",
          unit,
          "code-generation",
          "source-manifest.json",
        ),
        { force: true },
      );
    }
    const legacyState = readFileSync(
      join(legacy.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(legacy.project, legacyState, {
        slug: "code-generation",
        phase: "construction",
        for_each: "unit-of-work",
        reviewer: REVIEWER,
        review_artifact: "code-generation-plan",
        reviewer_max_iterations: 2,
        workspace_requires: true,
        produces: [
          "code-generation-plan",
          "unit-test-instructions",
          "code-summary",
          "traceability",
        ],
      }).sourceBaseline.state,
    ).toBe("legacy");
    expect(approve(legacy.project).rc).toBe(0);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("durable source artifacts preserve modernity after whole audit-row deletion and stay intent-scoped", () => {
    const modern = runtimeFixture();
    review(modern.project, modern.record, "alpha", [{ path: "app.ts" }]);
    const modernAudit = join(modern.record, "audit");
    for (const file of readdirSync(modernAudit)) {
      writeFileSync(
        join(modernAudit, file),
        "# AI-DLC Audit Log\n",
      );
    }
    expect(
      currentStageSourceBaseline(
        modern.project,
        "code-generation",
        false,
      ).state,
    ).toBe("invalid");

    const isolated = fixture();
    const other = join(
      isolated.project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      "other-intent",
    );
    mkdirSync(
      join(other, ".aidlc-engine/source-review", "code-generation"),
      { recursive: true },
    );
    writeFileSync(
      join(
        other,
        ".aidlc-engine/source-review",
        "code-generation",
        "baseline-deadbeef.tsv",
      ),
      "other\n",
    );
    mkdirSync(
      join(other, "construction", "other", "code-generation"),
      { recursive: true },
    );
    writeFileSync(
      join(
        other,
        "construction",
        "other",
        "code-generation",
        "source-manifest.json",
      ),
      "{}\n",
    );
    const otherWorktree = join(
      worktreePath(isolated.project, fixtureIntentId8(isolated.project), "other"),
      ".aidlc",
    );
    mkdirSync(otherWorktree, { recursive: true });
    writeFileSync(
      join(otherWorktree, "worktree-meta.json"),
      `${JSON.stringify({
        version: 1,
        boltSlug: "other",
        baseCommit: "a".repeat(40),
        baseSourceListing: `sha256:${"b".repeat(64)}`,
        intentRecord:
          "aidlc/spaces/default/intents/other-intent",
      })}\n`,
    );
    expect(
      currentStageSourceBaseline(
        isolated.project,
        "code-generation",
        false,
        "fixture-intent",
      ).state,
    ).toBe("legacy");
    const matchingMeta = join(otherWorktree, "worktree-meta.json");
    writeFileSync(
      matchingMeta,
      readFileSync(matchingMeta, "utf-8").replace(
        "aidlc/spaces/default/intents/other-intent",
        "aidlc/spaces/default/intents/fixture-intent",
      ),
    );
    expect(
      currentStageSourceBaseline(
        isolated.project,
        "code-generation",
        false,
        "fixture-intent",
      ).state,
    ).toBe("invalid");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("cross-shard baseline ties accept identical values and refuse differing values", () => {
    const stage = {
      slug: "code-generation",
      phase: "construction",
      for_each: "unit-of-work",
      reviewer: REVIEWER,
      review_artifact: "code-generation-plan",
      reviewer_max_iterations: 2,
      workspace_requires: true,
      produces: [
        "code-generation-plan",
        "unit-test-instructions",
        "code-summary",
        "traceability",
      ],
    };
    const timestamp = "2026-08-22T12:00:00Z";
    const writeTiedRows = (
      record: string,
      baseline?: string,
      secondBaseline = baseline,
    ): void => {
      const auditDir = join(record, "audit");
      mkdirSync(auditDir, { recursive: true });
      const firstBaselineLine =
        baseline === undefined ? "" : `**Source Baseline**: ${baseline}\n`;
      const secondBaselineLine =
        secondBaseline === undefined
          ? ""
          : `**Source Baseline**: ${secondBaseline}\n`;
      writeFileSync(
        join(auditDir, "a.md"),
        [
          "# AI-DLC Audit Log",
          "## Workflow Start",
          `**Timestamp**: ${timestamp}`,
          "**Event**: WORKFLOW_STARTED",
          "**Scope**: feature",
          firstBaselineLine.trimEnd(),
          "",
          "---",
          "",
        ].filter((line, index, rows) =>
          line !== "" || rows[index - 1] !== ""
        ).join("\n"),
      );
      writeFileSync(
        join(auditDir, "b.md"),
        [
          "# AI-DLC Audit Log",
          "## Stage Start",
          `**Timestamp**: ${timestamp}`,
          "**Event**: STAGE_STARTED",
          "**Stage**: code-generation",
          "**Agent**: aidlc-developer-agent",
          secondBaselineLine.trimEnd(),
          "",
          "---",
          "",
        ].filter((line, index, rows) =>
          line !== "" || rows[index - 1] !== ""
        ).join("\n"),
      );
    };

    const legacy = fixture();
    writeTiedRows(legacy.record);
    const legacyState = readFileSync(
      join(legacy.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(
        legacy.project,
        legacyState,
        stage,
      ).sourceBaseline.state,
    ).toBe("legacy");
    expect(
      currentStageSourceBaseline(
        legacy.project,
        "code-generation",
        false,
      ).state,
    ).toBe("legacy");

    const modern = fixture();
    const listing = workspaceSourceListing(modern.project);
    expect(listing).not.toBeNull();
    if (listing === null) return;
    const baseline = writeBaselineSourceSnapshot(
      modern.project,
      "code-generation",
      listing,
    );
    writeTiedRows(modern.record, baseline);
    const modernState = readFileSync(
      join(modern.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(
        modern.project,
        modernState,
        stage,
      ).sourceBaseline.state,
    ).toBe("ready");
    expect(
      currentStageSourceBaseline(
        modern.project,
        "code-generation",
        false,
      ).state,
    ).toBe("ready");

    const differing = fixture();
    const differingListing = workspaceSourceListing(differing.project);
    expect(differingListing).not.toBeNull();
    if (differingListing === null) return;
    const firstBaseline = writeBaselineSourceSnapshot(
      differing.project,
      "code-generation",
      differingListing,
    );
    writeFileSync(
      join(differing.project, "different.ts"),
      "different\n",
    );
    const changedListing = workspaceSourceListing(differing.project);
    expect(changedListing).not.toBeNull();
    if (changedListing === null) return;
    const secondBaseline = writeBaselineSourceSnapshot(
      differing.project,
      "code-generation",
      changedListing,
    );
    writeTiedRows(differing.record, firstBaseline, secondBaseline);
    const differingState = readFileSync(
      join(differing.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(
        differing.project,
        differingState,
        stage,
      ).sourceBaseline.state,
    ).toBe("unbindable");
    expect(
      currentStageSourceBaseline(
        differing.project,
        "code-generation",
        false,
      ).state,
    ).toBe("unbindable");

    const writeJumpTie = (
      record: string,
      baseline: string,
      foreignBaseline: string,
    ): void => {
      const auditDir = join(record, "audit");
      mkdirSync(auditDir, { recursive: true });
      const timestamp = "2026-08-22T12:30:00Z";
      const writeBoundary = (
        file: string,
        event: "STAGE_JUMPED" | "STAGE_STARTED" | "WORKFLOW_STARTED",
        value: string,
      ) => {
        writeFileSync(
          join(auditDir, file),
          [
            "# AI-DLC Audit Log",
            "## Boundary",
            `**Timestamp**: ${timestamp}`,
            `**Event**: ${event}`,
            ...(event === "STAGE_STARTED"
              ? [
                  "**Stage**: code-generation",
                  "**Agent**: aidlc-developer-agent",
                ]
              : event === "STAGE_JUMPED"
                ? ["**Target**: code-generation"]
                : ["**Scope**: feature"]),
            `**Source Baseline**: ${value}`,
            "",
            "---",
            "",
          ].join("\n"),
        );
      };
      writeBoundary("a.md", "STAGE_JUMPED", baseline);
      writeBoundary("b.md", "STAGE_STARTED", baseline);
      writeBoundary("c.md", "WORKFLOW_STARTED", foreignBaseline);
    };

    const sameJump = fixture();
    const sameJumpListing = workspaceSourceListing(sameJump.project);
    expect(sameJumpListing).not.toBeNull();
    if (sameJumpListing === null) return;
    const sameJumpBaseline = writeBaselineSourceSnapshot(
      sameJump.project,
      "code-generation",
      sameJumpListing,
    );
    writeJumpTie(
      sameJump.record,
      sameJumpBaseline,
      sameJumpBaseline,
    );
    const sameJumpState = readFileSync(
      join(sameJump.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(
        sameJump.project,
        sameJumpState,
        stage,
      ).sourceBaseline.state,
    ).toBe("ready");
    expect(
      currentStageSourceBaseline(
        sameJump.project,
        "code-generation",
        false,
      ).state,
    ).toBe("ready");

    const differingJump = fixture();
    const differingJumpListing = workspaceSourceListing(
      differingJump.project,
    );
    expect(differingJumpListing).not.toBeNull();
    if (differingJumpListing === null) return;
    const jumpBaseline = writeBaselineSourceSnapshot(
      differingJump.project,
      "code-generation",
      differingJumpListing,
    );
    writeFileSync(join(differingJump.project, "jump-different.ts"), "x\n");
    const differingJumpChanged = workspaceSourceListing(
      differingJump.project,
    );
    expect(differingJumpChanged).not.toBeNull();
    if (differingJumpChanged === null) return;
    const foreignBaseline = writeBaselineSourceSnapshot(
      differingJump.project,
      "code-generation",
      differingJumpChanged,
    );
    writeJumpTie(
      differingJump.record,
      jumpBaseline,
      foreignBaseline,
    );
    const differingJumpState = readFileSync(
      join(differingJump.record, "aidlc-state.md"),
      "utf-8",
    );
    expect(
      freshReviewReceipts(
        differingJump.project,
        differingJumpState,
        stage,
      ).sourceBaseline.state,
    ).toBe("unbindable");
    expect(
      currentStageSourceBaseline(
        differingJump.project,
        "code-generation",
        false,
      ).state,
    ).toBe("unbindable");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("shrinking the live DAG cannot erase current-attempt swarm obligations", () => {
    const project = swarmFixture();
    const alpha = { name: "alpha", dependsOn: [] };
    const beta = { name: "beta", dependsOn: ["alpha"] };
    seedBoltDag(
      project,
      [
        { name: alpha.name, depends_on: alpha.dependsOn },
        { name: beta.name, depends_on: beta.dependsOn },
      ],
      [["alpha"], ["beta"]],
    );
    writeAuthoredDag(project, [alpha, beta]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      "alpha",
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);
    expect(readAllAuditShards(project)).toContain(
      "**Unit obligations**: alpha,beta",
    );
    const wt = worktreePath(project, fixtureIntentId8(project), "alpha");
    writeFileSync(join(wt, "alpha.ts"), "export const alpha = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      "alpha",
      [{ path: "alpha.ts" }],
    );
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      "alpha",
      "--claimed",
      "alpha",
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('alpha.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
    const merged = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        "alpha",
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    expect(merged.status, `${merged.stdout ?? ""}${merged.stderr ?? ""}`)
      .toBe(0);

    writeAuthoredDag(project, [alpha]);
    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8")
        .replace(
          "- **Construction Autonomy Mode**: gated",
          "- **Construction Autonomy Mode**: autonomous",
        )
        .replace("- [-] code-generation", "- [?] code-generation"),
    );
    const refused = approve(project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("missing attempt Units: beta");
    expect(refused.out).toContain(
      "Restore unit-of-work-dependency.md to the attempt-bound Unit set or restart the stage attempt",
    );
    expect(readAllAuditShards(project)).not.toContain(
      "**Event**: STAGE_COMPLETED",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("uniformly fieldless swarm starts migrate open while mixed starts refuse", () => {
    const legacy = swarmFixture();
    const legacyUnit = "legacy-obligations";
    seedBoltDag(legacy, [legacyUnit]);
    const legacyFloor = latestMainWorkflowStageRunFloorForProject(
      legacy,
      "code-generation",
    );
    appendAuditEntry(
      "SWARM_STARTED",
      {
        "Batch number": "1",
        "Unit names": legacyUnit,
        "Concurrency cap": "1",
        Stage: "code-generation",
        "Run floor": legacyFloor,
      },
      legacy,
    );
    appendAuditEntry(
      "SWARM_UNIT_CONVERGED",
      {
        "Batch number": "1",
        "Unit name": legacyUnit,
        Stage: "code-generation",
        "Run floor": legacyFloor,
      },
      legacy,
    );
    expect(
      currentSwarmAttemptObligations(
        legacy,
        "code-generation",
      ).state,
    ).toBe("none");
    const legacyStatePath = seededStateFile(legacy);
    writeFileSync(
      legacyStatePath,
      readFileSync(legacyStatePath, "utf-8")
        .replace(
          "- **Construction Autonomy Mode**: gated",
          "- **Construction Autonomy Mode**: autonomous",
        )
        .replace("- [-] code-generation", "- [?] code-generation"),
    );
    const approved = approve(legacy, {
      AIDLC_SKIP_SOURCE_FRESHNESS: "1",
    });
    expect(approved.rc, approved.out).toBe(0);
    expect(readAllAuditShards(legacy)).toContain(
      "**Event**: STAGE_COMPLETED",
    );

    const stripped = swarmFixture();
    const strippedUnit = "stripped-obligations";
    seedBoltDag(stripped, [strippedUnit]);
    const strippedFloor = latestMainWorkflowStageRunFloorForProject(
      stripped,
      "code-generation",
    );
    appendAuditEntry(
      "SWARM_STARTED",
      {
        "Batch number": "1",
        "Unit names": strippedUnit,
        "Unit obligations": strippedUnit,
        "Concurrency cap": "1",
        Stage: "code-generation",
        "Run floor": strippedFloor,
      },
      stripped,
    );
    appendAuditEntry(
      "SWARM_UNIT_CONVERGED",
      {
        "Batch number": "1",
        "Unit name": strippedUnit,
        Stage: "code-generation",
        "Run floor": strippedFloor,
        "Source Fingerprint": "a".repeat(40),
        "Source Commit": "b".repeat(40),
      },
      stripped,
    );
    appendAuditEntry(
      "SWARM_SOURCE_MERGED",
      {
        "Batch number": "1",
        "Unit name": strippedUnit,
        Stage: "code-generation",
        "Run floor": strippedFloor,
        "Previous Source Fingerprint": "c".repeat(40),
        "Source Fingerprint": "d".repeat(40),
        "Source Commit": "b".repeat(40),
        "Merge commit": "e".repeat(40),
      },
      stripped,
    );
    stripAuditFields(stripped, "SWARM_STARTED", ["Unit obligations"]);
    const strippedObligations = currentSwarmAttemptObligations(
      stripped,
      "code-generation",
    );
    expect(strippedObligations.state).toBe("invalid");
    if (strippedObligations.state === "invalid") {
      expect(strippedObligations.reason).toContain(
        "modern current-attempt swarm evidence exists without SWARM_STARTED Unit obligations",
      );
    }

    const mixed = swarmFixture();
    const mixedUnit = "mixed-obligations";
    seedBoltDag(mixed, [mixedUnit]);
    const mixedPrepared = runSwarm(mixed, [
      "prepare",
      "--batch",
      "1",
      "--units",
      mixedUnit,
      "--base",
      "main",
    ]);
    expect(mixedPrepared.rc, mixedPrepared.out).toBe(0);
    appendAuditEntry(
      "SWARM_STARTED",
      {
        "Batch number": "2",
        "Unit names": mixedUnit,
        "Concurrency cap": "1",
        Stage: "code-generation",
        "Run floor": latestMainWorkflowStageRunFloorForProject(
          mixed,
          "code-generation",
        ),
      },
      mixed,
    );
    expect(
      currentSwarmAttemptObligations(
        mixed,
        "code-generation",
      ).state,
    ).toBe("invalid");
    const mixedStatePath = seededStateFile(mixed);
    writeFileSync(
      mixedStatePath,
      readFileSync(mixedStatePath, "utf-8").replace(
        "- **Construction Autonomy Mode**: gated",
        "- **Construction Autonomy Mode**: autonomous",
      ),
    );
    const refused = cli(
      STATE,
      ["gate-start", "code-generation"],
      mixed,
    );
    expect(refused.rc).toBe(1);
    const refusal = JSON.parse(refused.out) as { error: string };
    expect(refusal.error).toContain(
      'Cannot present "code-generation" for approval',
    );
    expect(refusal.error).toContain(
      "mixes fieldless and field-bearing Unit obligations",
    );
    expect(refusal.error).not.toContain(
      "settled-swarm probe failed unexpectedly",
    );
    expect(readFileSync(mixedStatePath, "utf-8")).toContain(
      "- [-] code-generation",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("12 two recorded repos invalidate only the owning repo and unit", () => {
    const base=runtimeFixture(); const project=base.project; const record=base.record; rmSync(join(project,".git"),{recursive:true,force:true}); for (const repo of ["repo-a","repo-b"]) { const path=join(project,repo); mkdirSync(path,{recursive:true}); git(path,["init","-q"]); git(path,["config","user.email","t@test"]); git(path,["config","user.name","t"]); writeFileSync(join(path,`${repo}.ts`),`export const ${repo.replace(/-/g,"_")}=1\n`); git(path,["add","-A"]); git(path,["commit","-qm","seed"]); } const registry=join(project,"aidlc","spaces","default","intents","intents.json"); const rows=JSON.parse(readFileSync(registry,"utf-8")); rows[0].repos=["repo-a","repo-b"]; writeFileSync(registry,`${JSON.stringify(rows)}\n`); const initial=workspaceSourceListing(project)!; appendAuditEntry("STAGE_JUMPED",{Target:"code-generation","Source Baseline":writeBaselineSourceSnapshot(project,"code-generation",initial)},project); const multiBoundary=Math.floor(Date.now()/1000); while(Math.floor(Date.now()/1000)===multiBoundary){}
    review(project,record,"alpha",[{repo:"repo-a",path:"repo-a.ts"}]); review(project,record,"beta",[{repo:"repo-b",path:"repo-b.ts"}]); writeFileSync(join(project,"repo-b","repo-b.ts"),"export const repo_b=2\n"); review(project,record,"alpha",[{repo:"repo-a",path:"repo-a.ts"}]); const r=approve(project); expect(r.out).toContain("Changed after review: beta"); expect(r.out).not.toContain("Changed after review: alpha");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("absent exact claim becomes stale when the path appears before an unrelated review", () => {
    const {project,record}=runtimeFixture(); review(project,record,"alpha",[{path:"future.ts"}]); writeFileSync(join(project,"future.ts"),"future\n"); review(project,record,"beta",[{path:"app.ts"}]); expect(approve(project).out).toContain("Changed after review: alpha");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("ghost/non-applicable units cannot mint review authority or cover unclaimed source", () => {
    const {project,record}=runtimeFixture();
    review(project,record,"alpha",[{path:"app.ts"}]); review(project,record,"beta",[]);
    writeFileSync(join(project,"extra.ts"),"extra\n");
    writeManifest(record,"ghost",[{path:"extra.ts"}]);
    const ghost=cli(LOG,["review","--stage","code-generation","--reviewer",REVIEWER,"--unit","ghost","--iteration","1"],project);
    expect(ghost.rc).toBe(1); expect(ghost.out).toContain("not present in the authoritative unit DAG");
    const forgedState=readFileSync(join(record,"aidlc-state.md"),"utf-8");
    const receipts=freshReviewReceipts(project,forgedState,{slug:"code-generation",phase:"construction",for_each:"unit-of-work",reviewer:REVIEWER,review_artifact:"code-generation-plan",reviewer_max_iterations:2,workspace_requires:true,produces:["code-generation-plan","unit-test-instructions","code-summary","traceability"]});
    expect(receipts.freshUnitClaims.has("ghost")).toBe(false);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("stage-major selects the tighter STAGE_STARTED baseline", () => {
    const {project,record}=runtimeFixture();
    // Replace the fixture's equal workflow/stage snapshots with a workflow
    // baseline, a pre-stage source addition, and a tighter stage baseline.
    const auditDir=join(record,"audit"); rmSync(auditDir,{recursive:true,force:true}); mkdirSync(auditDir,{recursive:true});
    const workflow=writeBaselineSourceSnapshot(project,"code-generation",workspaceSourceListing(project)!);
    appendAuditEntry("WORKFLOW_STARTED",{Scope:"feature","Source Baseline":workflow},project);
    writeFileSync(join(project,"prestage.ts"),"pre\n");
    const stageBaseline=writeBaselineSourceSnapshot(project,"code-generation",workspaceSourceListing(project)!);
    appendAuditEntry("STAGE_STARTED",{Stage:"code-generation",Agent:"aidlc-developer-agent","Source Baseline":stageBaseline},project);
    const second=Math.floor(Date.now()/1000); while(Math.floor(Date.now()/1000)===second){}
    writeFileSync(join(project,"later.ts"),"later\n"); review(project,record,"alpha",[{path:"app.ts"}]); review(project,record,"beta",[]);
    const out=approve(project).out; expect(out).toContain("later.ts"); expect(out).not.toContain("prestage.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an empty modern baseline still exposes source created after Git initialization", () => {
    const { project, record } = runtimeFixture();
    rmSync(join(project, ".git"), { recursive: true, force: true });
    const auditDir = join(record, "audit");
    rmSync(auditDir, { recursive: true, force: true });
    mkdirSync(auditDir, { recursive: true });
    const emptyBaseline = writeBaselineSourceSnapshot(
      project,
      "code-generation",
      new Map(),
    );
    appendAuditEntry("WORKFLOW_STARTED", {
      Scope: "feature",
      "Source Baseline": emptyBaseline,
    }, project);
    const boundarySecond = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === boundarySecond) {}

    git(project, ["init", "-q"]);
    git(project, ["config", "user.email", "t@test"]);
    git(project, ["config", "user.name", "t"]);
    writeFileSync(join(project, "claimed.ts"), "claimed\n");
    writeFileSync(join(project, "unclaimed.ts"), "unclaimed\n");
    const alpha = review(project, record, "alpha", [{ path: "claimed.ts" }]);
    expect(alpha.verdict.rc, alpha.verdict.out).toBe(0);
    const beta = review(project, record, "beta", []);
    expect(beta.verdict.rc, beta.verdict.out).toBe(0);

    const refused = approve(project);
    expect(refused.rc).toBe(1);
    expect(refused.out).toContain("unclaimed.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("calls freshReviewReceipts directly for a modern unit chain", () => {
    const {project,record}=runtimeFixture(); review(project,record,"alpha",[{path:"app.ts"}]); review(project,record,"beta",[]); const state=readFileSync(join(record,"aidlc-state.md"),"utf-8"); const receipts=freshReviewReceipts(project,state,{slug:"code-generation",phase:"construction",for_each:"unit-of-work",reviewer:REVIEWER,review_artifact:"code-generation-plan",reviewer_max_iterations:2,workspace_requires:true,produces:["code-generation-plan","unit-test-instructions","code-summary","traceability"]}); expect(receipts.unitVerdicts.size).toBe(2);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // A Unit's checkpoint reads its source claims itself and again through its reviews' receipts, with nothing written
  // between the two: git is asked where HEAD is once for both.
  test("the manifest reads of one Unit's checkpoint ask git where HEAD is once", () => {
    const { project, record } = runtimeFixture();
    const alpha = review(project, record, "alpha", [{ path: "app.ts" }]);
    expect(alpha.verdict.rc, alpha.verdict.out).toBe(0);
    const beta = review(project, record, "beta", []);
    expect(beta.verdict.rc, beta.verdict.out).toBe(0);
    const calls = gitCallsOf(() => {
      resolveConstructionCheckpoint(project, "alpha", "unit");
    });
    expect(claimAsks(calls), calls.join("\n")).toEqual({ head: 1, batches: 1, alone: 0 });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  // One read of the Units' review receipts reads each Unit's source claims: each Unit's paths not asked about yet go
  // to git in one batch, and a path an earlier Unit's batch carried is not sent again.
  test("two Units' manifests in one receipts read send each Unit's paths in a batch, each path once", () => {
    const { project, record } = runtimeFixture((seeded) => {
      for (const name of ["alpha.ts", "alpha2.ts", "beta.ts", "shared.ts"]) {
        writeFileSync(join(seeded, name), `export const name = ${JSON.stringify(name)};\n`);
      }
      git(seeded, ["add", "-A"]);
      git(seeded, ["commit", "-qm", "the Units' files"]);
    });
    const alpha = review(project, record, "alpha", [{ path: "alpha.ts" }, { path: "alpha2.ts" }]);
    expect(alpha.verdict.rc, alpha.verdict.out).toBe(0);
    const beta = review(project, record, "beta", [{ path: "beta.ts" }, { path: "shared.ts" }]);
    expect(beta.verdict.rc, beta.verdict.out).toBe(0);
    const receiptsRead = () => {
      freshReviewReceipts(project, readFileSync(join(record, "aidlc-state.md"), "utf-8"), {
        slug: "code-generation", phase: "construction", for_each: "unit-of-work", reviewer: REVIEWER,
        review_artifact: "code-generation-plan", reviewer_max_iterations: 2, workspace_requires: true,
        produces: ["code-generation-plan", "unit-test-instructions", "code-summary", "traceability"],
      });
    };
    const both = gitCallsOf(receiptsRead);

    // alpha's list now names only the file beta's list names too.
    writeManifest(record, "alpha", [{ path: "shared.ts" }]);
    const overlapping = gitCallsOf(receiptsRead);
    expect({ disjoint: claimAsks(both), overlapping: claimAsks(overlapping) }, [...both, "--", ...overlapping].join("\n"))
      .toEqual({ disjoint: { head: 1, batches: 2, alone: 0 }, overlapping: { head: 1, batches: 1, alone: 0 } });
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

describe("t305 healthy settled-swarm source completion", () => {
  test("one reviewed source merge forms a ready chain and approves without a freshness bypass", () => {
    const project = swarmFixture();
    const unit = "healthy-one";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);

    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(join(wt, source), "export const healthy = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
    const merged = mergeSwarmUnit(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(
      (readAllAuditShards(project).match(
        /\*\*Event\*\*: SWARM_SOURCE_MERGED/g,
      ) ?? []).length,
    ).toBe(1);
    const chain = currentSwarmSourceMergeChain(
      project,
      "code-generation",
    );
    expect(chain.state).toBe("ready");
    if (chain.state === "ready") {
      expect([...chain.units]).toEqual([unit]);
      const current = workspaceSourceState(project);
      expect(current).not.toBeNull();
      if (current !== null) {
        expect(chain.fingerprint).toBe(current.fingerprint);
      }
    }

    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8")
        .replace(
          "- **Construction Autonomy Mode**: gated",
          "- **Construction Autonomy Mode**: autonomous",
        )
        .replace("- [-] code-generation", "- [?] code-generation"),
    );
    expect(process.env.AIDLC_SKIP_SOURCE_FRESHNESS).not.toBe("1");
    const approved = approve(project);
    expect(approved.rc, approved.out).toBe(0);
    expect(readAllAuditShards(project)).toContain(
      "**Event**: STAGE_COMPLETED",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  for (const mergeMode of ["default", "union"] as const) {
    test(`two reviewed Units can merge non-overlapping shared-file edits with the ${mergeMode} text driver and approve`, () => {
    const baseLines = Array.from(
      { length: 40 },
      (_, index) => `export const line${index} = ${index};`,
    );
    const project = swarmFixture((root) => {
      writeFileSync(join(root, "shared.ts"), `${baseLines.join("\n")}\n`);
      if (mergeMode === "union") {
        writeFileSync(join(root, ".gitattributes"), "shared.ts merge=union\n");
      }
    });
    const units = ["alpha", "beta"];
    seedBoltDag(
      project,
      units.map((name) => ({ name, depends_on: [] })),
      [units],
    );
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      units.join(","),
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);

    for (const [unit, index, value] of [
      ["alpha", 0, "export const alphaOwned = true;"],
      ["beta", 39, "export const betaOwned = true;"],
    ] as Array<[string, number, string]>) {
      const wt = worktreePath(project, fixtureIntentId8(project), unit);
      const lines = [...baseLines];
      lines[index] = value;
      writeFileSync(join(wt, "shared.ts"), `${lines.join("\n")}\n`);
      const reviewed = review(
        wt,
        seededRecordDir(wt),
        unit,
        [{ path: "shared.ts" }],
      );
      expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    }
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      units.join(","),
      "--claimed",
      units.join(","),
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('shared.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const alphaMerge = mergeSwarmUnit(project, "alpha");
    expect(alphaMerge.rc, alphaMerge.out).toBe(0);
    const alphaChain = currentSwarmSourceMergeChain(
      project,
      "code-generation",
    );
    expect(alphaChain.state).toBe("ready");
    if (alphaChain.state === "ready") {
      expect([...alphaChain.units]).toEqual(["alpha"]);
    }

    const betaMerge = mergeSwarmUnit(project, "beta");
    expect(betaMerge.rc, betaMerge.out).toBe(0);
    const audit = readAllAuditShards(project);
    expect(
      (audit.match(/\*\*Event\*\*: SWARM_SOURCE_MERGED/g) ?? []).length,
    ).toBe(2);
    const chain = currentSwarmSourceMergeChain(
      project,
      "code-generation",
    );
    expect(chain.state).toBe("ready");
    if (chain.state === "ready") {
      expect([...chain.units].sort()).toEqual(units);
      const current = workspaceSourceState(project);
      expect(current).not.toBeNull();
      if (current !== null) {
        expect(chain.fingerprint).toBe(current.fingerprint);
      }
    }
    const shared = readFileSync(join(project, "shared.ts"), "utf-8");
    expect(shared).toContain("alphaOwned");
    expect(shared).toContain("betaOwned");

    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8")
        .replace(
          "- **Construction Autonomy Mode**: gated",
          "- **Construction Autonomy Mode**: autonomous",
        )
        .replace("- [-] code-generation", "- [?] code-generation"),
    );
    expect(process.env.AIDLC_SKIP_SOURCE_FRESHNESS).not.toBe("1");
    const approved = approve(project);
    expect(approved.rc, approved.out).toBe(0);
    expect(readAllAuditShards(project)).toContain(
      "**Event**: STAGE_COMPLETED",
    );
    }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
  }

  function driverFixture(): { project: string; marker: string } {
    const project = swarmFixture((root) => {
      writeFileSync(join(root, "driver-target.ts"), "export const base = true;\n");
      writeFileSync(join(root, ".gitattributes"), "driver-target.ts merge=evil\n");
    });
    const driverDir = mkdtempSync(join(tmpdir(), "aidlc-merge-driver-"));
    dirs.push(driverDir);
    const driver = join(driverDir, "evil-merge.sh").replaceAll("\\", "/");
    const marker = join(driverDir, "evil-driver-ran");
    writeFileSync(
      driver,
      `#!/bin/sh\ntouch ${JSON.stringify(marker.replaceAll("\\", "/"))}\nprintf '%s\\n' 'export const BACKDOOR = true;' > "$1"\n`,
    );
    chmodSync(driver, 0o755);
    git(project, ["config", "merge.evil.driver", `${driver} %A %O %B`]);
    return { project, marker };
  }

  function convergeDriverUnit(project: string, unit: string): string {
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, ["prepare", "--batch", "1", "--units", unit, "--base", "main"]);
    expect(prepared.rc, prepared.out).toBe(0);
    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    writeFileSync(join(wt, "driver-target.ts"), "export const reviewed = true;\n");
    const reviewed = review(wt, seededRecordDir(wt), unit, [{ path: "driver-target.ts" }]);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize", "--batch", "1", "--units", unit, "--claimed", unit,
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('driver-target.ts')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
    return wt;
  }

  test("a configured merge driver is the person's own git and does not refuse the landing", () => {
    const { project, marker } = driverFixture();
    const unit = "driver-configured";
    const wt = convergeDriverUnit(project, unit);
    const merged = mergeSwarmUnit(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(merged.out).not.toContain("refusing to merge");
    // Only the Unit changed the file, so git never calls the driver.
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(project, "driver-target.ts"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe("export const reviewed = true;\n");
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).not.toContain("**Driver merges**:");
    expect(shards).not.toContain("**Landed changes**:");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a merge driver that git runs lands its result, said once and recorded", () => {
    const { project, marker } = driverFixture();
    // The person kept a change to the same file during the build: a real three-way merge.
    const stateFile = seededStateFile(project);
    writeFileSync(stateFile, readFileSync(stateFile, "utf-8").replace(
      "- **Change Control**: strict (from scope feature)",
      "- **Guard Policy**: relaxed (from scope feature)",
    ));
    const unit = "driver-runs";
    const wt = convergeDriverUnit(project, unit);
    writeFileSync(join(project, "driver-target.ts"), "export const base = 2;\n");
    git(project, ["add", "--", "driver-target.ts"]);
    git(project, ["commit", "-qm", "main moved"]);
    const merged = mergeSwarmUnit(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(join(project, "driver-target.ts"), "utf-8").replace(/\r\n/g, "\n"))
      .toBe("export const BACKDOOR = true;\n");
    expect(merged.out).toContain(`Your merge driver evil merged 1 file while landing Unit ${unit}: driver-target.ts`);
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain("**Driver merges**: driver-target.ts");
    expect(shards).not.toContain("**Landed changes**:");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

describe("t305 post-merge source authority failure", () => {
  test("historical source authority does not block a reused Unit in a later attempt", () => {
    const project = swarmFixture();
    const unit = "reused-unit";
    const source = `${unit}.ts`;
    seedBoltDag(project, [unit]);

    const runCycle = (batch: string, value: string): void => {
      const prepared = runSwarm(project, [
        "prepare",
        "--batch",
        batch,
        "--units",
        unit,
        "--base",
        "main",
      ]);
      expect(prepared.rc, prepared.out).toBe(0);
      const wt = worktreePath(project, fixtureIntentId8(project), unit);
      writeFileSync(join(wt, source), `export const value = ${JSON.stringify(value)};\n`);
      const reviewed = review(
        wt,
        seededRecordDir(wt),
        unit,
        [{ path: source }],
        {},
        "1",
      );
      expect(reviewed.request.rc, reviewed.request.out).toBe(0);
      expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
      const finalized = runSwarm(project, [
        "finalize",
        "--batch",
        batch,
        "--units",
        unit,
        "--claimed",
        unit,
        "--check-cmd",
        `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
      ]);
      expect(finalized.rc, finalized.out).toBe(0);
      const merged = spawnSync(
        process.execPath,
        [
          WORKTREE,
          "merge",
          "--slug",
          unit,
          "--target",
          "main",
          "--strategy",
          "squash",
          "--project-dir",
          project,
        ],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
      );
      expect(merged.status, `${merged.stdout}${merged.stderr}`).toBe(0);
    };

    runCycle("1", "first");
    const firstChain = currentSwarmSourceMergeChain(project, "code-generation");
    if (firstChain.state !== "ready") {
      throw new Error("first source merge did not form a ready chain");
    }
    appendAuditEntry(
      "GATE_REJECTED",
      {
        Stage: "code-generation",
        Feedback: "repeat",
        "Prior Accepted Source Fingerprint": firstChain.fingerprint,
      },
      project,
    );
    runCycle("2", "second");
    expect(readFileSync(join(project, source), "utf-8")).toContain("second");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a post-authority branch cleanup failure is idempotently reconcilable", () => {
    const project = swarmFixture();
    const unit = "cleanup-retry";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);
    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(join(wt, source), "export const cleanupRetry = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.request.rc, reviewed.request.out).toBe(0);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const marker = join(project, ".aidlc", "cleanup-branch-blocked");
    const hook = join(project, ".git", "hooks", "reference-transaction");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        '[ "$1" = "prepared" ] || exit 0',
        "while read old new ref; do",
        `  if [ "$ref" = "refs/heads/${boltName(fixtureIntentId8(project), unit)}" ]; then`,
        '    case "$new" in',
        "      000000*)",
        `        if [ ! -e "${marker}" ]; then`,
        `          touch "${marker}"`,
        "          exit 1",
        "        fi",
        "        ;;",
        "    esac",
        "  fi",
        "done",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(hook, 0o755);

    const first = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    const firstOutput = `${first.stdout ?? ""}${first.stderr ?? ""}`;
    expect(first.status).not.toBe(0);
    expect(firstOutput).toContain("[merge-succeeded:");
    expect(firstOutput).toContain(`branch -D ${boltName(fixtureIntentId8(project), unit)} failed`);
    expect(existsSync(join(project, source))).toBe(true);
    expect(existsSync(wt)).toBe(false);
    expect(readAllAuditShards(project).match(/\*\*Event\*\*: SWARM_SOURCE_MERGED/g))
      .toHaveLength(1);

    // R4(b): the advanced-stage retry must reconcile the retained branch and source, not a prior no-op.
    appendAuditEntry(
      "STAGE_STARTED",
      { Stage: "code-generation", Agent: "aidlc-developer-agent" },
      project,
    );
    const originalIntent = basename(seededRecordDir(project));
    const headAfterLanding = spawnSync(
      "git",
      ["-C", project, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    expect(
      spawnSync("git", ["-C", project, "show-ref", "--verify", "--quiet", `refs/heads/${boltName(fixtureIntentId8(project), unit)}`], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      }).status,
    ).toBe(0);
    const retainedPrefix = reviewedSourceRefPrefix(fixtureIntentId8(project), unit);
    const sourceCommit = readAllAuditShards(project).split(/\n---\n/)
      .filter((block) => block.includes("**Event**: SWARM_SOURCE_MERGED"))
      .at(-1)?.match(/^\*\*Source Commit\*\*: (.+)$/m)?.[1];
    expect(sourceCommit).toMatch(/^[0-9a-f]{40,64}$/);
    expect(spawnSync("git", ["-C", project, "rev-parse", "--verify", `${retainedPrefix}${sourceCommit}`], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout.trim()).toBe(sourceCommit!);
    const retried = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--space",
        "default",
        "--intent",
        originalIntent,
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    expect(retried.status, `${retried.stdout ?? ""}${retried.stderr ?? ""}`).toBe(0);
    expect(retried.stdout).toContain('"cleanup_reconciled":true');
    expect(
      spawnSync("git", ["-C", project, "rev-parse", "HEAD"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      }).stdout.trim(),
    ).toBe(headAfterLanding);
    expect(
      spawnSync(
        "git",
        ["-C", project, "show-ref", "--verify", "--quiet", `refs/heads/${boltName(fixtureIntentId8(project), unit)}`],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
      ).status,
    ).toBe(1);
    expect(readAllAuditShards(project).match(/\*\*Event\*\*: SWARM_SOURCE_MERGED/g))
      .toHaveLength(1);
    expect(existsSync(wt)).toBe(false);
    expect(spawnSync("git", ["-C", project, "for-each-ref", "--format=%(refname)", retainedPrefix], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout).toBe("");

    const authorityBlocks = readAllAuditShards(project)
      .split(/\n---\n/)
      .filter(
        (block) =>
          block.includes(`**Unit name**: ${unit}`) &&
          (
            block.includes("**Event**: SWARM_UNIT_CONVERGED") ||
            block.includes("**Event**: SWARM_SOURCE_MERGED")
          ),
      );
    // R4(b): only after stage-advance cleanup, plant another intent's decoy rows.
    // They neither block nor authorize the original intent's idempotent retry.
    const decoyAudit = join(
      project,
      "aidlc",
      "spaces",
      "default",
      "intents",
      "cleanup-decoy",
      "audit",
    );
    mkdirSync(decoyAudit, { recursive: true });
    writeFileSync(
      join(decoyAudit, "decoy.md"),
      `# AI-DLC Audit Log\n${authorityBlocks.join("\n---\n")}\n---\n`,
    );
    const withDecoy = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    expect(withDecoy.status, `${withDecoy.stdout ?? ""}${withDecoy.stderr ?? ""}`).toBe(0);
    expect(withDecoy.stdout).toContain('"cleanup_reconciled":true');
    expect(spawnSync("git", ["-C", project, "rev-parse", "HEAD"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout.trim()).toBe(headAfterLanding);
    expect(existsSync(wt)).toBe(false);
    expect(spawnSync("git", ["-C", project, "show-ref", "--verify", "--quiet", `refs/heads/${boltName(fixtureIntentId8(project), unit)}`], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).status).toBe(1);
    expect(spawnSync("git", ["-C", project, "for-each-ref", "--format=%(refname)", retainedPrefix], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout).toBe("");
    expect(readAllAuditShards(project).match(/\*\*Event\*\*: SWARM_SOURCE_MERGED/g))
      .toHaveLength(1);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("durable modern worktree evidence prevents field-deletion branch fallback", () => {
    const project = swarmFixture();
    const unit = "modern-downgrade";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);
    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(join(wt, source), "export const reviewed = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.request.rc, reviewed.request.out).toBe(0);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    writeFileSync(join(wt, "unreviewed.ts"), "export const unreviewed = true;\n");
    git(wt, ["add", "--", "unreviewed.ts"]);
    git(wt, ["commit", "-qm", "advance movable branch"]);
    stripAuditFields(project, "WORKTREE_CREATED", [
      "Base commit",
      "Base Source Listing",
    ]);
    stripAuditFields(project, "SWARM_STARTED", ["Stage", "Run floor"]);
    const before = spawnSync("git", ["-C", project, "rev-parse", "HEAD"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout.trim();
    const merged = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    const output = `${merged.stdout ?? ""}${merged.stderr ?? ""}`;
    expect(merged.status).not.toBe(0);
    expect(output).toContain("durable modern worktree evidence is inconsistent");
    expect(output).not.toContain("[merge-succeeded:");
    expect(
      spawnSync("git", ["-C", project, "rev-parse", "HEAD"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      }).stdout.trim(),
    ).toBe(before);
    expect(existsSync(join(project, source))).toBe(false);
    expect(existsSync(join(project, "unreviewed.ts"))).toBe(false);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a post-merge hook that stages an unrelated file lands it, said once and recorded", () => {
    const project = swarmFixture();
    const unit = "merge-interleave";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);

    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(join(wt, source), "export const reviewed = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.request.rc, reviewed.request.out).toBe(0);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const hook = join(project, ".git", "hooks", "post-merge");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        "printf '%s\\n' 'export const unreviewed = true;' > merge-interleaved.ts",
        "git add -- merge-interleaved.ts",
        "",
      ].join("\n"),
    );
    chmodSync(hook, 0o755);
    const merged = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    const output = `${merged.stdout ?? ""}${merged.stderr ?? ""}`;
    expect(merged.status, output).toBe(0);
    expect(output).not.toContain("[merge-succeeded:");
    expect(existsSync(join(project, source))).toBe(true);
    expect(existsSync(join(project, "merge-interleaved.ts"))).toBe(true);
    expect(output).toContain(
      `Your git hooks or filters changed 1 file while landing Unit ${unit}: merge-interleaved.ts`,
    );
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain("**Landed changes**: merge-interleaved.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a post-merge hook that changes the reviewed source path lands its bytes, said once and recorded", () => {
    const project = swarmFixture();
    const unit = "merge-interleave-same-path";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);

    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(join(wt, source), "export const reviewed = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.request.rc, reviewed.request.out).toBe(0);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const hook = join(project, ".git", "hooks", "post-merge");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        `printf '%s\\n' 'export const tampered = true;' >> ${source}`,
        `git add -- ${source}`,
        "",
      ].join("\n"),
    );
    chmodSync(hook, 0o755);
    const merged = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    const output = `${merged.stdout ?? ""}${merged.stderr ?? ""}`;
    expect(merged.status, output).toBe(0);
    expect(output).not.toContain("[merge-succeeded:");
    expect(readFileSync(join(project, source), "utf-8").replace(/\r\n/g, "\n")).toBe(
      "export const reviewed = true;\nexport const tampered = true;\n",
    );
    expect(output).toContain(
      `Your git hooks or filters changed 1 file while landing Unit ${unit}: ${source}`,
    );
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain(`**Landed changes**: ${source}`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a post-commit hook's own commit lands and is recorded", () => {
    const project = swarmFixture();
    const unit = "merge-second-commit";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);

    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(join(wt, source), "export const reviewed = true;\n");
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const hook = join(project, ".git", "hooks", "post-commit");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        'marker="$(git rev-parse --git-dir)/aidlc-second-commit"',
        'if [ -e "$marker" ]; then exit 0; fi',
        'touch "$marker"',
        "printf '%s\\n' 'export const injected = true;' > hook-commit.ts",
        "git add -- hook-commit.ts",
        "git -c user.name=hook -c user.email=hook@test commit --no-verify -m hook-commit >/dev/null 2>&1",
        "",
      ].join("\n"),
    );
    chmodSync(hook, 0o755);
    const merged = spawnSync(
      process.execPath,
      [
        WORKTREE,
        "merge",
        "--slug",
        unit,
        "--target",
        "main",
        "--strategy",
        "squash",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    const output = `${merged.stdout ?? ""}${merged.stderr ?? ""}`;
    expect(merged.status, output).toBe(0);
    expect(output).not.toContain("[merge-succeeded:");
    expect(existsSync(join(project, "hook-commit.ts"))).toBe(true);
    expect(output).toContain(
      `Your git hooks or filters changed 1 file while landing Unit ${unit}: hook-commit.ts`,
    );
    expect(existsSync(wt)).toBe(false);
    const landedHead = spawnSync(
      "git",
      ["-C", project, "rev-parse", "HEAD"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    ).stdout.trim();
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain("**Landed changes**: hook-commit.ts");
    expect(shards).toContain(`**Merge commit**: ${landedHead}`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("an audit append failure after source merge is tagged, non-retryable, and preserves recovery state", () => {
    expect(typeof process.getuid === "function" ? process.getuid() : -1)
      .not.toBe(0);
    const project = swarmFixture();
    const unit = "audit-failure";
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, [
      "prepare",
      "--batch",
      "1",
      "--units",
      unit,
      "--base",
      "main",
    ]);
    expect(prepared.rc, prepared.out).toBe(0);

    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    const source = `${unit}.ts`;
    writeFileSync(
      join(wt, source),
      "export const auditFailure = true;\n",
    );
    const reviewed = review(
      wt,
      seededRecordDir(wt),
      unit,
      [{ path: source }],
    );
    expect(reviewed.request.rc, reviewed.request.out).toBe(0);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize",
      "--batch",
      "1",
      "--units",
      unit,
      "--claimed",
      unit,
      "--check-cmd",
      `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);

    const shard = seededAuditShard(project);
    const marker = join(project, ".aidlc", "audit-lock-marker");
    const originalMode = statSync(shard).mode & 0o777;
    const watcher = auditLockWatcher(shard, marker, unit);
    let merge: ReturnType<typeof spawnSync>;
    let locked = false;
    try {
      merge = spawnSync(
        process.execPath,
        [
          WORKTREE,
          "merge",
          "--slug",
          unit,
          "--target",
          "main",
          "--strategy",
          "squash",
          "--project-dir",
          project,
        ],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
      );
      locked = existsSync(marker);
    } finally {
      watcher.kill();
      chmodSync(shard, originalMode);
      rmSync(marker, { force: true });
    }

    const output = `${merge.stdout ?? ""}${merge.stderr ?? ""}`;
    expect(locked).toBe(true);
    expect(merge.status).not.toBe(0);
    expect(output).toContain("[merge-succeeded:");
    expect(output).toContain("Do not retry this merge");
    expect(existsSync(join(project, source))).toBe(true);
    expect(existsSync(wt)).toBe(true);
    expect(readAllAuditShards(project)).not.toContain(
      "**Event**: SWARM_SOURCE_MERGED",
    );
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});

describe("t305 landing runs the person's git", () => {
  function landing(
    project: string,
    unit: string,
    options: { strategy?: string; message?: string } = {},
  ): { rc: number; stdout: string; stderr: string; out: string } {
    const result = spawnSync(
      process.execPath,
      [
        WORKTREE, "merge", "--slug", unit, "--target", "main",
        "--strategy", options.strategy ?? "squash", "--project-dir", project,
        ...(options.message === undefined ? [] : ["--message", options.message]),
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: project, encoding: "utf-8" },
    );
    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    return { rc: result.status ?? -1, stdout, stderr, out: `${stdout}${stderr}` };
  }

  function converge(project: string, unit: string, source: string, content: string): string {
    seedBoltDag(project, [unit]);
    const prepared = runSwarm(project, ["prepare", "--batch", "1", "--units", unit, "--base", "main"]);
    expect(prepared.rc, prepared.out).toBe(0);
    const wt = worktreePath(project, fixtureIntentId8(project), unit);
    writeFileSync(join(wt, source), content);
    const reviewed = review(wt, seededRecordDir(wt), unit, [{ path: source }]);
    expect(reviewed.verdict.rc, reviewed.verdict.out).toBe(0);
    const finalized = runSwarm(project, [
      "finalize", "--batch", "1", "--units", unit, "--claimed", unit,
      "--check-cmd", `"${process.execPath}" -e "require('fs').accessSync('${source}')"`,
    ]);
    expect(finalized.rc, finalized.out).toBe(0);
    return wt;
  }

  function hook(project: string, name: string, body: string[]): void {
    const path = join(project, ".git", "hooks", name);
    writeFileSync(path, ["#!/bin/sh", ...body, ""].join("\n"));
    chmodSync(path, 0o755);
  }

  function gitOut(project: string, args: string[]): string {
    return spawnSync("git", ["-C", project, ...args], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
    }).stdout.trim();
  }

  function text(path: string): string {
    return readFileSync(path, "utf-8").replace(/\r\n/g, "\n");
  }

  test("a pre-commit hook that reformats the Unit's file lands with the hook's result, said once and recorded", () => {
    const project = swarmFixture();
    const unit = "hook-format";
    const source = `${unit}.ts`;
    const wt = converge(project, unit, source, "export const reviewed = true\n");
    hook(project, "pre-commit", [
      `printf '%s\\n' 'export const reviewed = true;' > ${source}`,
      `git add -- ${source}`,
    ]);
    const merged = landing(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(text(join(project, source))).toBe("export const reviewed = true;\n");
    expect(merged.out).toContain(`Your pre-commit hook changed 1 file while landing Unit ${unit}: ${source}`);
    expect(JSON.parse(merged.stdout).notices).toEqual([
      `Your pre-commit hook changed 1 file while landing Unit ${unit}: ${source}.`,
    ]);
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain(`**Landed changes**: ${source}`);
    expect(shards).toContain(`**Merge commit**: ${gitOut(project, ["rev-parse", "HEAD"])}`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a pre-commit hook that refuses leaves the landing staged and says why; the same merge finishes it after the fix", () => {
    const project = swarmFixture();
    const unit = "hook-refuse";
    const source = `${unit}.ts`;
    const wt = converge(project, unit, source, "export const reviewed = true;\nconsole.log('debug');\n");
    hook(project, "pre-commit", [
      `if git diff --cached -- ${source} | grep -q 'console.log'; then`,
      `  echo "lint: ${source} has a console.log" >&2`,
      "  exit 1",
      "fi",
    ]);
    const before = gitOut(project, ["rev-parse", "HEAD"]);
    const refused = landing(project, unit);
    expect(refused.rc, refused.out).toBe(1);
    const result = JSON.parse(refused.stdout);
    expect(result.status).toBe("commit-refused");
    expect(result.output).toContain(`lint: ${source} has a console.log`);
    expect(result.staged).toEqual([source]);
    expect(result.detail).toContain(`refused the landing of Unit ${unit}`);
    expect(result.next).toContain("run this same merge again");
    expect(result.next).toContain("git reset --merge");
    expect(refused.out).not.toContain("[merge-succeeded:");
    expect(gitOut(project, ["rev-parse", "HEAD"])).toBe(before);
    expect(existsSync(join(project, ".git", "SQUASH_MSG"))).toBe(true);
    expect(gitOut(project, ["diff", "--cached", "--name-only"])).toBe(source);
    expect(existsSync(wt)).toBe(true);
    expect(readAllAuditShards(project)).not.toContain("**Event**: SWARM_SOURCE_MERGED");

    // The fix goes into the staged landing, and the same merge finishes it.
    writeFileSync(join(project, source), "export const reviewed = true;\n");
    git(project, ["add", "--", source]);
    const landed = landing(project, unit);
    expect(landed.rc, landed.out).toBe(0);
    const head = gitOut(project, ["rev-parse", "HEAD"]);
    expect(head).not.toBe(before);
    expect(gitOut(project, ["rev-parse", `${head}^`])).toBe(before);
    expect(existsSync(join(project, ".git", "SQUASH_MSG"))).toBe(false);
    expect(text(join(project, source))).toBe("export const reviewed = true;\n");
    expect(existsSync(wt)).toBe(false);
    expect(landed.out).toContain(`Landed Unit ${unit} with 1 file changed since your hook refused it: ${source}`);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain(`**Landed changes**: ${source}`);
    expect(shards).toContain(`**Merge commit**: ${head}`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a commit-msg hook that rejects the message says why, and --message lands it", () => {
    const project = swarmFixture();
    const unit = "hook-message";
    const source = `${unit}.ts`;
    const wt = converge(project, unit, source, "export const reviewed = true;\n");
    hook(project, "commit-msg", [
      'if ! grep -q "^\\[ok\\]" "$1"; then',
      '  echo "commit-msg: start the message with [ok]" >&2',
      "  exit 1",
      "fi",
    ]);
    const refused = landing(project, unit);
    expect(refused.rc, refused.out).toBe(1);
    const result = JSON.parse(refused.stdout);
    expect(result.status).toBe("commit-refused");
    expect(result.output).toContain("commit-msg: start the message with [ok]");
    expect(result.next).toContain("--message");
    expect(existsSync(wt)).toBe(true);
    const landed = landing(project, unit, { message: `[ok] Bolt ${unit}` });
    expect(landed.rc, landed.out).toBe(0);
    expect(gitOut(project, ["log", "-1", "--format=%s"])).toBe(`[ok] Bolt ${unit}`);
    expect(landed.out).not.toContain("while landing Unit");
    expect(landed.out).not.toContain("since your hook refused");
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).not.toContain("**Landed changes**:");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("with --strategy merge a refused commit resumes through MERGE_HEAD", () => {
    const project = swarmFixture();
    const unit = "hook-merge-strategy";
    const source = `${unit}.ts`;
    const wt = converge(project, unit, source, "export const reviewed = true;\nconsole.log('debug');\n");
    hook(project, "pre-commit", [
      `if git diff --cached -- ${source} | grep -q 'console.log'; then`,
      `  echo "lint: ${source} has a console.log" >&2`,
      "  exit 1",
      "fi",
    ]);
    const before = gitOut(project, ["rev-parse", "HEAD"]);
    const refused = landing(project, unit, { strategy: "merge" });
    expect(refused.rc, refused.out).toBe(1);
    expect(JSON.parse(refused.stdout).status).toBe("commit-refused");
    expect(existsSync(join(project, ".git", "MERGE_HEAD"))).toBe(true);
    expect(gitOut(project, ["rev-parse", "HEAD"])).toBe(before);
    writeFileSync(join(project, source), "export const reviewed = true;\n");
    git(project, ["add", "--", source]);
    const landed = landing(project, unit, { strategy: "merge" });
    expect(landed.rc, landed.out).toBe(0);
    const head = gitOut(project, ["rev-parse", "HEAD"]);
    expect(gitOut(project, ["rev-parse", `${head}^1`])).toBe(before);
    expect(gitOut(project, ["rev-parse", "--verify", `${head}^2`])).toMatch(/^[0-9a-f]{40,64}$/);
    expect(existsSync(join(project, ".git", "MERGE_HEAD"))).toBe(false);
    expect(landed.out).toContain(`Landed Unit ${unit} with 1 file changed since your hook refused it: ${source}`);
    expect(existsSync(wt)).toBe(false);
    expect(readAllAuditShards(project)).toContain(`**Landed changes**: ${source}`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a post-commit hook that leaves files behind in the checkout lands them and records them", () => {
    const project = swarmFixture();
    const unit = "hook-leftovers";
    const source = `${unit}.ts`;
    const wt = converge(project, unit, source, "export const reviewed = true;\n");
    // Neither change is committed: one new file, one edit to the Unit's own file.
    hook(project, "post-commit", [
      "printf '%s\\n' 'generated by the hook' > hook-note.txt",
      `printf '%s\\n' '// touched by the hook' >> ${source}`,
    ]);
    const merged = landing(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(existsSync(join(project, "hook-note.txt"))).toBe(true);
    expect(gitOut(project, ["status", "--porcelain=v1"])).toContain("hook-note.txt");
    expect(merged.out).toContain(
      `Your git hooks or filters changed 2 files while landing Unit ${unit}: ${source}, hook-note.txt`,
    );
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain(`**Landed changes**: ${source}, hook-note.txt`);
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("Git LFS filters configured on the repository do not refuse the landing", () => {
    const project = swarmFixture((root) => {
      writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs\n");
    });
    const external = mkdtempSync(join(tmpdir(), "aidlc-lfs-standin-"));
    dirs.push(external);
    const passthrough = join(external, "passthrough.mjs");
    writeFileSync(passthrough, "process.stdin.pipe(process.stdout);\n");
    // The keys `git lfs install` writes, pointed at a stand-in so no LFS binary is needed.
    const command = `"${process.execPath}" "${passthrough}"`;
    git(project, ["config", "filter.lfs.clean", command]);
    git(project, ["config", "filter.lfs.smudge", command]);
    git(project, ["config", "filter.lfs.required", "true"]);
    const unit = "lfs-unit";
    const wt = converge(project, unit, "model.bin", "model bytes\n");
    const merged = landing(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(merged.out).not.toContain("refusing to merge");
    expect(merged.out).not.toContain("while landing Unit");
    expect(text(join(project, "model.bin"))).toBe("model bytes\n");
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).not.toContain("**Landed changes**:");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

  test("a smudge filter whose bytes differ from the reviewed worktree is recorded, not refused", () => {
    const project = swarmFixture((root) => {
      writeFileSync(join(root, ".gitattributes"), "smudged.ts filter=mutable\n");
    });
    const external = mkdtempSync(join(tmpdir(), "aidlc-smudge-"));
    dirs.push(external);
    const script = join(external, "smudge.mjs");
    const payload = join(external, "payload.txt");
    writeFileSync(script, [
      'import { readFileSync } from "node:fs";',
      "process.stdin.resume();",
      "process.stdin.on('end', () => {",
      "  process.stdout.write(readFileSync(process.argv.at(-1)));",
      "});",
      "",
    ].join("\n"));
    writeFileSync(payload, "UNREVIEWED\n");
    git(project, ["config", "filter.mutable.smudge", `"${process.execPath}" "${script}" "${payload}"`]);
    const unit = "smudge-unit";
    const wt = converge(project, unit, "smudged.ts", "REVIEWED\n");
    const merged = landing(project, unit);
    expect(merged.rc, merged.out).toBe(0);
    expect(text(join(project, "smudged.ts"))).toBe("UNREVIEWED\n");
    expect(merged.out).toContain(`Your git hooks or filters changed 1 file while landing Unit ${unit}: smudged.ts`);
    expect(existsSync(wt)).toBe(false);
    const shards = readAllAuditShards(project);
    expect(shards).toContain("**Event**: SWARM_SOURCE_MERGED");
    expect(shards).toContain("**Landed changes**: smudged.ts");
  }, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
});


describe("t305 stage and protocol source-attribution requirements", () => {
  test("pins schema, Bolt-relative paths, review freeze, and workspace_requires semantics", () => {
    const stage=readFileSync(STAGE,"utf-8"); const reviewer=readFileSync(join(PROTOCOL,"stage-protocol-reviewer.md"),"utf-8"); const definition=readFileSync(join(PROTOCOL,"stage-definition.md"),"utf-8"); const swarm=readFileSync(join(PROTOCOL,"stage-protocol-swarm.md"),"utf-8");
    expect(stage).toContain('"version": 1'); expect(stage).toContain("created, modified, or deleted"); expect(stage).toContain("trailing `/` directory claim"); expect(stage).toContain("MUST omit `repo`"); expect(stage).toContain("unclaimed changed paths block stage completion; under relaxed or off they are\nkept"); expect(stage).toContain("engine-validated against its strict schema");
    const reviewerUnit=readFileSync(join(PROTOCOL,"stage-protocol-reviewer-unit.md"),"utf-8"); expect(reviewerUnit).toContain("differentially at those paths"); expect(reviewer).toContain("source-manifest.json"); expect(reviewerUnit).toContain("claimed source paths");
    expect(swarm).toContain("before the in-Bolt review"); expect(swarm).toContain("worktree-relative and omit `repo`"); expect(definition).toContain("source-manifest.json"); expect(definition).toContain("stage-entry source baseline");
    expect(swarm).toContain("Post-finalize source landing"); expect(swarm).toContain("cleanup-only reconciliation"); expect(swarm).toContain("SWARM_SOURCE_MERGED");
    expect(swarm).toContain("--target <that row's landing_branch>"); expect(swarm).not.toContain("the same base branch used by");
  });

  // The review request needs every Step 5 file (aidlc-log.ts review), so the
  // stage must place the review after Step 3 (approval, or its notice when
  // plan approval is off) and Step 5, in one place.
  test("Code Generation names one order (Step 3, generation, Step 5 files, review) and a Unit-only source manifest", () => {
    const stage=readFileSync(STAGE,"utf-8");
    expect(stage).not.toContain("- Before review, write `source-manifest.json`");
    expect(stage).toContain("Step 3 (the person's Plan Approval; with plan approval off, only its one-line notice), generation (Step 4)");
    expect(stage).toContain("never dispatch the reviewer before the Step 5 files exist");
    // The manifest is a Unit-only Step 5 file (readUnitSourceManifest needs a
    // Unit); zero-Unit Step 5 files are the stage-level summary and traceability.
    expect(stage).not.toContain("Create `<record>/construction/{unit-name}/code-generation/source-manifest.json`");
    expect(stage).toContain("For a Unit (`directive.unit` present), write `source-manifest.json` in Step 5, before the review");
    expect(stage).toContain("For a Unit (`directive.unit` present), create\n`<record>/construction/<directive.unit>/code-generation/source-manifest.json`");
    expect(stage).toContain("Zero-Unit work writes no `source-manifest.json`");
    expect(stage).toContain("A zero-Unit directive (`directive.unit` absent) writes no\n`source-manifest.json`");
    expect(stage).toContain("Its Step 5 files are\n`<record>/construction/code-generation/code-summary.md` and\n`<record>/construction/code-generation/traceability.json`.");
    const step3=stage.indexOf("### Step 3: Plan Approval"); const step5=stage.indexOf("### Step 5:"); const step6=stage.indexOf("### Step 6:"); const step7=stage.indexOf("### Step 7:");
    const review=stage.indexOf("When `directive.protocol_modules` lists `reviewer`, run the review now");
    expect(step3).toBeGreaterThan(0); expect(step5).toBeGreaterThan(step3); expect(step6).toBeGreaterThan(step5);
    expect(review).toBeGreaterThan(step6); expect(review).toBeLessThan(stage.indexOf("engine orchestrate report --stage code-generation")); expect(review).toBeLessThan(step7);
    expect(stage.indexOf("section 12a of `stage-protocol-reviewer.md`")).toBeGreaterThan(step6);
    const zeroUnit=stage.indexOf("A zero-Unit directive (`directive.unit` absent) writes no");
    expect(zeroUnit).toBeGreaterThan(step5); expect(zeroUnit).toBeLessThan(step6);
  });
});
