// covers: subcommand:aidlc-unit:adopt, subcommand:aidlc-unit:claim, subcommand:aidlc-unit:release, subcommand:aidlc-unit:participate, subcommand:aidlc-unit:status, subcommand:aidlc-utility:claim, subcommand:aidlc-utility:release, subcommand:aidlc-utility:participate, subcommand:aidlc-state:sync-unit-scope-stage, subcommand:aidlc-orchestrate:next, function:UNIT_SCOPE_FILE, function:UNIT_PARKED_FILE, function:CLAIM_GENERATIONS_FILE, function:UNIT_PARTICIPANT_FILE, function:CLAIM_REGISTRY_CACHE_FILE, function:UNIT_RELEASE_PENDING_FILE, function:unitScopePath, function:unitParkedPath, function:claimGenerationsPath, function:unitParticipantPath, function:claimRegistryCachePath, function:unitReleasePendingPath, function:readUnitScopeStamp, function:readApplicableTeamUnitScopeStamp, function:writeUnitScopeStamp, function:clearUnitScopeStamp, function:readClaimGenerations, function:writeClaimGeneration, function:clearClaimGeneration, function:readUnitClaimRegistryCache, function:writeUnitClaimRegistryCache, function:claimAttemptFields, function:eventMatchesClaimAttempt, function:effectiveUnitGateRhythm, function:hasAnyUnitClaimRefs, function:validateLiveUnitScope, function:requireLiveClaimForTeamUnit, function:isWalkingSkeletonUnitOnMain, function:teamSkeletonOn, function:worktreeClaimBoundaryMatches, function:ensureCloneId, function:invalidateLiveClaimPayloadCache

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  worktreePath,
  activeIntentUuid,
  artifactFilename,
  eventMatchesClaimAttempt,
  auditBlockField,
  getField,
  hooksHealthDir,
  readAllAuditShards,
  readAuditShardEvents,
  unitReleasePendingPath,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  fixtureIntentId8,
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  runOrchestrateNext,
  seedAidlcMemory,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

// Several independent Git trees and CLI sessions share each case. Use the
// generous workload backstop for both its work and its afterEach cleanup.
setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const UNIT = join(AIDLC_SRC, "tools", "aidlc-unit.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const AUDIT = join(AIDLC_SRC, "tools", "aidlc-audit.ts");
const RUNTIME = join(AIDLC_SRC, "tools", "aidlc-runtime.ts");
const WORKTREE = join(AIDLC_SRC, "tools", "aidlc-worktree.ts");
const BOLT = join(AIDLC_SRC, "tools", "aidlc-bolt.ts");
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    // Clones and bare remotes need the same Windows removal retries as seeds.
    cleanupTestProject(tempDirs.pop()!);
  }
});

function git(cwd: string, args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if ((result.status ?? 1) !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return (result.stdout ?? "").trim();
}

function stateBody(
  scope = "feature",
  skeletonComplete = true,
  rhythm = "per-stage",
  stance = "on",
): string {
  const skeletonMarker = skeletonComplete ? "[x]" : "[ ]";
  return `# AI-DLC State Tracking

## Project Information
- **Project**: inc2 claims
- **Project Type**: Greenfield
- **Scope**: ${scope}
- **State Version**: 8
- **Skeleton Stance**: ${stance}

## Runtime State
- **Revision Count**: 0
- **Construction Iteration**: unit-major
- **Unit Ownership**: team
- **Unit Gate Rhythm**: ${rhythm}
- **Review Override**: none
- **Worktree Path**:
- **Bolt Refs**:

## Stage Progress

### CONSTRUCTION PHASE
- [-] functional-design — EXECUTE
- [ ] nfr-requirements — EXECUTE
- [ ] nfr-design — EXECUTE
- [ ] infrastructure-design — EXECUTE
- [ ] code-generation — EXECUTE
- [ ] build-and-test — EXECUTE

## Unit Progress
| unit | owner | functional-design | nfr-requirements | nfr-design | infrastructure-design | code-generation | gate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| skeleton | - | ${skeletonMarker} | ${skeletonMarker} | ${skeletonMarker} | ${skeletonMarker} | ${skeletonMarker} | ${skeletonMarker} |
| alpha | - | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| beta | - | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |
| gamma | - | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |

## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
- **Last Updated**: 2026-08-20T00:00:00Z
`;
}

function dependencyBody(): string {
  return `# Unit dependencies

\`\`\`yaml
units:
  - name: skeleton
    depends_on: []
  - name: alpha
    depends_on: [skeleton]
  - name: beta
    depends_on: [alpha]
  - name: gamma
    depends_on: [skeleton]
\`\`\`
`;
}

function makeSeed(options: {
  scope?: string;
  skeletonComplete?: boolean;
  rhythm?: "per-stage" | "unit-end";
  stance?: "on" | "off" | "scope-dependent";
} = {}): { seed: string; remote: string } {
  const seed = createTestProject();
  tempDirs.push(seed);
  seedAidlcMemory(seed);
  writeFileSync(
    seededStateFile(seed),
    stateBody(options.scope, options.skeletonComplete, options.rhythm, options.stance),
  );
  const depDir = join(seededRecordDir(seed), "inception", "units-generation");
  mkdirSync(depDir, { recursive: true });
  writeFileSync(join(depDir, "unit-of-work-dependency.md"), dependencyBody());
  writeFileSync(
    join(seed, ".gitignore"),
    "aidlc/.aidlc-engine/clone-id\naidlc/.aidlc-engine/units/claimed.json\naidlc/.aidlc-engine/units/parked\n" +
      "aidlc/.aidlc-engine/units/claim-generations.json\naidlc/.aidlc-engine/units/participant\n" +
      "aidlc/.aidlc-engine/units/claim-registry.json\naidlc/.aidlc-engine/units/releases/\n",
  );
  git(seed, ["init", "-b", "main"]);
  git(seed, ["config", "user.name", "seed"]);
  git(seed, ["config", "user.email", "seed@example.test"]);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "seed"]);
  const remote = mkdtempSync(join(tmpdir(), "aidlc-inc2-remote-"));
  tempDirs.push(remote);
  git(remote, ["init", "--bare"]);
  git(seed, ["remote", "add", "origin", remote]);
  git(seed, ["push", "-u", "origin", "main"]);
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  return { seed, remote };
}

function clone(remote: string, label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `aidlc-inc2-${label}-`));
  rmSync(dir, { recursive: true, force: true });
  git(tmpdir(), ["clone", remote, dir]);
  tempDirs.push(dir);
  git(dir, ["config", "user.name", label]);
  git(dir, ["config", "user.email", `${label}@example.test`]);
  return dir;
}

function partialClone(remote: string, label: string): string {
  git(remote, ["config", "uploadpack.allowFilter", "true"]);
  const dir = mkdtempSync(join(tmpdir(), `aidlc-inc2-${label}-`));
  rmSync(dir, { recursive: true, force: true });
  git(tmpdir(), [
    "clone",
    "--filter=blob:none",
    "--no-local",
    `file://${remote}`,
    dir,
  ]);
  tempDirs.push(dir);
  git(dir, ["config", "user.name", label]);
  git(dir, ["config", "user.email", `${label}@example.test`]);
  return dir;
}

function run(
  tool: string,
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
) {
  const result = spawnSync(process.execPath, [tool, ...args, "--project-dir", cwd], {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      ...extraEnv,
    },
  });
  return {
    status: result.status ?? -1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    stdout: result.stdout ?? "",
  };
}

function nextDirective(
  cwd: string,
  extraEnv: Record<string, string> = {},
): Record<string, unknown> {
  const first = run(ORCH, ["next"], cwd, extraEnv);
  expect(first.status, first.out).toBe(0);
  const directive = JSON.parse(first.stdout) as Record<string, unknown>;
  if (
    directive.kind === "load-steering" &&
    typeof directive.receipt === "string"
  ) {
    const continued = run(
      ORCH,
      ["continue", directive.receipt],
      cwd,
      extraEnv,
    );
    expect(continued.status, continued.out).toBe(0);
    return JSON.parse(continued.stdout) as Record<string, unknown>;
  }
  return directive;
}

function writeFunctionalArtifacts(projectDir: string, unit: string): void {
  const functionalDir = join(
    seededRecordDir(projectDir),
    "construction",
    unit,
    "functional-design",
  );
  mkdirSync(functionalDir, { recursive: true });
  for (const artifact of [
    "entities",
    "rules",
    "functional-spec",
    "frontend-components",
    "traceability",
  ]) {
    writeFileSync(
      join(functionalDir, artifactFilename(artifact)),
      `# ${artifact}\n`,
    );
  }
}

function fetchClaimRefs(projectDir: string): void {
  git(projectDir, [
    "fetch",
    "origin",
    "+refs/heads/claim/*:refs/remotes/origin/claim/*",
  ]);
}

function localRuntimeSnapshot(projectDir: string): Record<string, string | null> {
  const paths = [
    seededStateFile(projectDir),
    join(projectDir, "aidlc", ".aidlc-engine", "units", "claimed.json"),
    join(projectDir, "aidlc", ".aidlc-engine", "units", "parked"),
    join(projectDir, "aidlc", ".aidlc-engine", "units", "claim-generations.json"),
    join(projectDir, "aidlc", ".aidlc-engine", "units", "claim-registry.json"),
    join(projectDir, "aidlc", ".aidlc-engine", "units", "participant"),
    unitReleasePendingPath(projectDir, "alpha"),
    unitReleasePendingPath(projectDir, "beta"),
    join(seededRecordDir(projectDir), ".aidlc-engine/active-directive.json"),
    join(seededRecordDir(projectDir), ".aidlc-engine/steering-token-key"),
  ];
  return Object.fromEntries(
    paths.map((path) => [path, exists(path) ? readFileSync(path, "utf-8") : null]),
  );
}

describe("t325 atomic team Unit claims", () => {
  const removableStages = [
    "nfr-requirements", "nfr-design", "infrastructure-design",
    "deployment-pipeline", "environment-provisioning", "observability-setup",
    "incident-response", "performance-validation", "deployment-execution",
    "feedback-optimization",
  ].join(",");
  // #1401: the person's plan change goes through whatever another clone
  // holds, and no network read can stop it.
  test("a plan change goes through while another clone holds a claim published after this clone was made", () => {
    const { remote } = makeSeed();
    const planner = clone(remote, "planner");
    const owner = clone(remote, "owner");
    const claimed = run(UNIT, ["claim", "alpha", "--team", "owner"], owner);
    expect(claimed.status, claimed.out).toBe(0);
    const changed = run(UTILITY, ["recompose", "--skip", removableStages], planner);
    expect(changed.status, changed.out).toBe(0);
    expect(readFileSync(seededStateFile(planner), "utf8")).toContain("- [ ] nfr-requirements \u2014 SKIP");
    // Nothing was fetched to decide it.
    expect(git(planner, ["for-each-ref", "--format=%(refname)", "refs/remotes/origin/claim/"]))
      .toBe("");
  });
  test("a plan change goes through when the remote cannot be reached", () => {
    const { remote } = makeSeed();
    const planner = clone(remote, "offline-planner");
    git(planner, ["remote", "set-url", "origin", join(planner, "missing-remote")]);
    const changed = run(UTILITY, ["recompose", "--skip", removableStages], planner);
    expect(changed.status, changed.out).toBe(0);
    expect(changed.out).not.toContain("claim registry");
    expect(readFileSync(seededStateFile(planner), "utf8")).toContain("- [ ] nfr-requirements \u2014 SKIP");
  });
  test("a fresh clone can adopt the checked-out live claim and publish", () => {
    const { remote } = makeSeed();
    const owner = clone(remote, "adopt-owner");
    const claimed = run(UNIT, ["claim", "alpha", "--team", "adopt-team"], owner);
    expect(claimed.status, claimed.out).toBe(0);
    const claim = JSON.parse(claimed.stdout);

    const teammate = clone(remote, "adopt-teammate");
    git(teammate, [
      "fetch",
      "origin",
      `${claim.claim_ref}:${claim.claim_ref}`,
    ]);
    git(teammate, ["switch", claim.claim_ref.replace("refs/heads/", "")]);
    const adopted = run(UNIT, ["adopt", "alpha"], teammate);
    expect(adopted.status, adopted.out).toBe(0);
    expect(JSON.parse(adopted.stdout)).toMatchObject({
      adopted: true,
      unit: "alpha",
      generation: claim.generation,
      nonce: claim.nonce,
      audit_shard: claim.audit_shard,
    });
    writeFileSync(join(teammate, "adopted.txt"), "continued by teammate\n");
    git(teammate, ["add", "adopted.txt"]);
    git(teammate, ["commit", "-m", "continue adopted Unit"]);
    const published = run(UNIT, ["publish", "alpha"], teammate);
    expect(published.status, published.out).toBe(0);
  });

  test("claim opening enforces skeleton and dependency blockers", () => {
    const skeletonOn = makeSeed({ skeletonComplete: false });
    const cloneOn = clone(skeletonOn.remote, "blocked");
    const blocked = run(
      UNIT,
      ["claim", "skeleton", "--team", "blocked"],
      cloneOn,
    );
    expect(blocked.status).not.toBe(0);
    expect(JSON.parse(blocked.out).error).toBe(
      'the walking skeleton, Unit "skeleton", is not complete on origin/main yet',
    );

    const skeletonOff = makeSeed({
      scope: "express",
      skeletonComplete: false,
    });
    const cloneOff = clone(skeletonOff.remote, "open");
    const open = run(UNIT, ["claim", "skeleton", "--team", "open"], cloneOff);
    expect(open.status, open.out).toBe(0);

    const dependency = makeSeed();
    const dependencyClone = clone(dependency.remote, "waiting");
    const waiting = run(
      UNIT,
      ["claim", "beta", "--team", "waiting"],
      dependencyClone,
    );
    expect(waiting.status).not.toBe(0);
    expect(waiting.out).toContain("beta waits on alpha");
  });

  // #1288: the team path walks the skeleton on main through its Unit gates and
  // records it in Unit Progress; it writes no Bolt rows. The picker and the
  // claim read that same row.
  test("a skeleton Unit done on main opens the claims the picker offers (#1288)", () => {
    const { remote } = makeSeed({ scope: "workshop" });
    const team = clone(remote, "after-skeleton");
    const status = run(UNIT, ["status"], team);
    expect(status.status, status.out).toBe(0);
    expect(JSON.parse(status.stdout).claimable).toEqual(["alpha", "gamma"]);
    expect(run(UNIT, ["participate"], team).status).toBe(0);
    expect(nextDirective(team)).toMatchObject({
      kind: "ask",
      ask_type: "unit-claim",
      claimable_units: ["alpha", "gamma"],
    });
    const claimed = run(UNIT, ["claim", "alpha", "--team", "after-skeleton"], team);
    expect(claimed.status, claimed.out).toBe(0);
  });

  test("a recorded Skeleton Stance off opens claims at once on a skeleton-on scope", () => {
    const { remote } = makeSeed({ skeletonComplete: false, stance: "off" });
    const team = clone(remote, "stance-off");
    const status = run(UNIT, ["status"], team);
    expect(status.status, status.out).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      claimable: ["skeleton"],
      waiting: [
        { unit: "alpha", blockedBy: ["skeleton"] },
        { unit: "beta", blockedBy: ["alpha"] },
        { unit: "gamma", blockedBy: ["skeleton"] },
      ],
    });
    const claimed = run(UNIT, ["claim", "skeleton", "--team", "stance-off"], team);
    expect(claimed.status, claimed.out).toBe(0);
  });

  test("malformed public claim flags fail closed instead of advancing", () => {
    const { seed } = makeSeed();
    for (const args of [
      ["next", "--claim"],
      ["next", "--release"],
      ["next", "--team", "x"],
      ["next", "--claim", "alpha", "--rhythm"],
    ]) {
      const result = run(ORCH, args, seed);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).kind).toBe("error");
    }
  });

  test("participant-first picker and Stop-hook probes are local, pure, and directive-identical", () => {
    const fresh = makeSeed({ scope: "express", skeletonComplete: false });
    const participant = clone(fresh.remote, "first-participant");
    expect(run(UNIT, ["participate"], participant).status).toBe(0);
    git(participant, ["remote", "set-url", "origin", join(participant, "dead-remote")]);
    expect(
      nextDirective(participant, { AIDLC_STOP_HOOK_PROBE: "1" }),
    ).toMatchObject({
      kind: "ask",
      ask_type: "unit-claim",
      claimable_units: ["skeleton"],
    });

    const claimless = makeSeed();
    git(claimless.seed, [
      "remote",
      "set-url",
      "origin",
      join(claimless.seed, "dead-remote"),
    ]);
    const claimlessAudit = readAllAuditShards(claimless.seed);
    const claimlessRuntime = localRuntimeSnapshot(claimless.seed);
    const claimlessDirective = nextDirective(claimless.seed, {
      AIDLC_STOP_HOOK_PROBE: "1",
    });
    // The lead's claim-less walk with a remote: before its first Unit, the
    // offer to share the plan with the teams; the probe writes nothing.
    expect(claimlessDirective).toMatchObject({ kind: "ask", ask_type: "team-handover", handovers: ["share"] });
    expect(localRuntimeSnapshot(claimless.seed)).toEqual(claimlessRuntime);
    expect(readAllAuditShards(claimless.seed)).toBe(claimlessAudit);

    const knobOff = clone(claimless.remote, "stray-stamp");
    writeFileSync(
      seededStateFile(knobOff),
      readFileSync(seededStateFile(knobOff), "utf-8").replace(
        "- **Unit Ownership**: team",
        "- **Unit Ownership**: solo",
      ),
    );
    const beforeStamp = nextDirective(knobOff, { AIDLC_STOP_HOOK_PROBE: "1" });
    writeFileSync(
      join(knobOff, "aidlc", ".aidlc-engine", "units", "claimed.json"),
      `${JSON.stringify({
        version: 1,
        space: "wrong",
        intent_uuid: "wrong-intent",
        intent_id8: "deadbeef",
        unit: "beta",
        owner: "stray",
        generation: 99,
        nonce: "stray",
        claim_ref: "refs/heads/claim/deadbeef/beta",
        claim_oid: "1".repeat(40),
        claimed_from_oid: "2".repeat(40),
        integration_ref: "refs/heads/main",
        gate_rhythm: "unit-end",
      })}\n`,
    );
    const knobState = readFileSync(seededStateFile(knobOff), "utf-8");
    const knobAudit = readAllAuditShards(knobOff);
    expect(nextDirective(knobOff, { AIDLC_STOP_HOOK_PROBE: "1" })).toEqual(
      beforeStamp,
    );
    expect(readFileSync(seededStateFile(knobOff), "utf-8")).toBe(knobState);
    expect(readAllAuditShards(knobOff)).toBe(knobAudit);
    expect(
      eventMatchesClaimAttempt(
        knobOff,
        "**Event**: UNIT_COMPLETED\n**Unit**: alpha\n**Attempt Generation**: 1\n",
        "alpha",
      ),
    ).toBe(true);

    const fanout = makeSeed();
    const claimant = clone(fanout.remote, "fanout");
    expect(run(UNIT, ["claim", "alpha", "--team", "fanout"], claimant).status).toBe(0);
    fetchClaimRefs(fanout.seed);
    const actual = nextDirective(fanout.seed);
    expect(actual.kind).toBe("notice");
    const runtimeBefore = localRuntimeSnapshot(fanout.seed);
    const auditBefore = readAllAuditShards(fanout.seed);
    git(fanout.seed, [
      "remote",
      "set-url",
      "origin",
      join(fanout.seed, "dead-remote"),
    ]);
    const probe = nextDirective(fanout.seed, {
      AIDLC_STOP_HOOK_PROBE: "1",
    });
    expect(probe).toEqual(actual);
    expect(localRuntimeSnapshot(fanout.seed)).toEqual(runtimeBefore);
    expect(readAllAuditShards(fanout.seed)).toBe(auditBefore);
  });

  // A look at the teams' claims the remote did not answer is said before the
  // walk goes on without any claim seen, never silently.
  test("a team walk whose remote does not answer says so before it walks with no claim seen", () => {
    const { seed } = makeSeed();
    git(seed, ["remote", "set-url", "origin", join(seed, "dead-remote")]);
    const directive = nextDirective(seed);
    expect(directive).toMatchObject({ stage: "functional-design", unit: "skeleton" });
    expect(directive.change_notices).toContain(
      "The shared repository did not answer just now, so this shows the Units as this clone last saw them.",
    );
  });

  test("scoped receipt writes and claim-sensitive forks are offline-first", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "offline");
    expect(run(UNIT, ["claim", "alpha", "--team", "offline"], checkout).status).toBe(0);
    git(checkout, [
      "remote",
      "set-url",
      "origin",
      join(checkout, "dead-remote"),
    ]);
    writeFileSync(
      seededStateFile(checkout),
      readFileSync(seededStateFile(checkout), "utf-8").replace(
        "- **Review Override**: none",
        "- **Review Override**: adversarial",
      ),
    );
    const scopedActual = nextDirective(checkout);
    expect(scopedActual).toMatchObject({
      kind: "run-stage",
      stage: "functional-design",
      unit: "alpha",
    });
    const scopedRuntimeBefore = localRuntimeSnapshot(checkout);
    const firstProbe = run(
      ORCH,
      ["next"],
      checkout,
      { AIDLC_STOP_HOOK_PROBE: "1" },
    );
    expect(firstProbe.status, firstProbe.out).toBe(0);
    let probeDirective = JSON.parse(firstProbe.stdout) as Record<string, unknown>;
    expect(localRuntimeSnapshot(checkout)).toEqual(scopedRuntimeBefore);
    while (
      probeDirective.kind === "load-steering" &&
      typeof probeDirective.receipt === "string"
    ) {
      const continued = run(
        ORCH,
        ["continue", probeDirective.receipt],
        checkout,
        { AIDLC_STOP_HOOK_PROBE: "1" },
      );
      expect(continued.status, continued.out).toBe(0);
      probeDirective = JSON.parse(continued.stdout) as Record<string, unknown>;
    }
    expect(probeDirective).toEqual(scopedActual);
    expect(
      run(
        STATE,
        ["unit", "start", "--stage", "functional-design", "--unit", "alpha"],
        checkout,
      ).status,
    ).toBe(0);
    writeFunctionalArtifacts(checkout, "alpha");
    expect(
      run(
        LOG,
        [
          "decision",
          "--stage",
          "functional-design",
          "--decision",
          "Offline choice",
          "--unit",
          "alpha",
        ],
        checkout,
      ).status,
    ).toBe(0);
    expect(
      run(
        LOG,
        [
          "answer",
          "--stage",
          "functional-design",
          "--details",
          "Offline answer",
          "--unit",
          "alpha",
        ],
        checkout,
      ).status,
    ).toBe(0);
    expect(
      run(
        LOG,
        [
          "review",
          "--stage",
          "functional-design",
          "--reviewer",
          "aidlc-architecture-reviewer-agent",
          "--iteration",
          "1",
          "--unit",
          "alpha",
        ],
        checkout,
      ).status,
    ).toBe(0);
    // Completion validates a canonical reviewer appendix appended to the
    // stage's review_artifact after the request.
    appendFileSync(
      join(
        seededRecordDir(checkout),
        "construction",
        "alpha",
        "functional-design",
        artifactFilename("functional-spec"),
      ),
      "\n## Review\n\n" +
        "**Verdict:** READY\n" +
        "**Reviewer:** aidlc-architecture-reviewer-agent\n" +
        "**Iteration:** 1\n\n" +
        "### Findings\n\nNo blocking findings.\n",
    );
    const verdict = run(
      LOG,
      [
        "review",
        "--stage",
        "functional-design",
        "--reviewer",
        "aidlc-architecture-reviewer-agent",
        "--iteration",
        "1",
        "--verdict",
        "READY",
        "--unit",
        "alpha",
      ],
      checkout,
    );
    expect(verdict.status, verdict.out).toBe(0);
    // The verdict's step records the Unit's completion first, the step the
    // route itself names for it; following it reaches the Unit gate.
    const step = String(JSON.parse(verdict.stdout.trim().split("\n").at(-1) ?? "{}").agent_note);
    const named = [...step.matchAll(/`([^`]+)`/g)].map((match) => match[1].replace(/^.* engine /, ""));
    expect(named, step).toEqual(["state unit complete --stage functional-design --unit alpha", "orchestrate next"]);
    expect(
      run(
        STATE,
        ["unit", "complete", "--stage", "functional-design", "--unit", "alpha"],
        checkout,
      ).status,
    ).toBe(0);
    expect(nextDirective(checkout)).toMatchObject({
      kind: "run-stage", stage: "functional-design", unit: "alpha", gate: true, unit_gate: "per-stage",
    });
    expect(
      JSON.parse(
        run(
          ORCH,
          [
            "report",
            "--stage",
            "functional-design",
            "--unit",
            "alpha",
            "--result",
            "awaiting-approval",
          ],
          checkout,
        ).stdout,
      ).kind,
    ).toBe("print");

    expect(
      run(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout)
        .status,
    ).toBe(0);
    const fork = run(STATE, ["fork", "--slug", "alpha"], checkout);
    expect(fork.status, fork.out).toBe(0);
    expect(fork.out).toContain("registry is unavailable");
    const auditFork = run(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    expect(auditFork.status, auditFork.out).toBe(0);
    const fragmentFork = run(
      RUNTIME,
      ["fragment-fork", "--slug", "alpha"],
      checkout,
    );
    expect(fragmentFork.status, fragmentFork.out).toBe(0);
  });

  test("claim-time rhythm overrides are authoritative in both directions", () => {
    const claimWithDiagnostics = (cwd: string, args: string[]) => {
      const traceDir = mkdtempSync(join(tmpdir(), "aidlc-inc2-claim-trace-"));
      tempDirs.push(traceDir);
      const tracePath = join(traceDir, "git-events.ndjson");
      const claimed = run(UNIT, args, cwd, {
        GIT_TRACE2_EVENT: tracePath.replaceAll("\\", "/"),
      });
      if (claimed.status !== 0) {
        console.error(`t325 claim diagnostics:\n${JSON.stringify({ args, cwd, ...claimed }, null, 2)}`);
        try {
          console.error(`t325 claim Git trace:\n${readFileSync(tracePath, "utf-8")}`);
        } catch (error) {
          console.error(`t325 claim Git trace unavailable: ${String(error)}`);
        }
      }
      return claimed;
    };
    const perStageState = makeSeed({ rhythm: "unit-end" });
    const perStage = clone(perStageState.remote, "override-per-stage");
    const perStageClaim = claimWithDiagnostics(
      perStage,
      ["claim", "alpha", "--team", "per-stage", "--rhythm", "per-stage"],
    );
    expect(perStageClaim.status, perStageClaim.out).toBe(0);
    expect(nextDirective(perStage)).toMatchObject({
      kind: "run-stage",
      stage: "functional-design",
      unit: "alpha",
    });
    expect(
      run(
        STATE,
        ["unit", "start", "--stage", "functional-design", "--unit", "alpha"],
        perStage,
      ).status,
    ).toBe(0);
    writeFunctionalArtifacts(perStage, "alpha");
    expect(
      run(
        STATE,
        ["unit", "complete", "--stage", "functional-design", "--unit", "alpha"],
        perStage,
      ).status,
    ).toBe(0);
    expect(nextDirective(perStage)).toMatchObject({
      kind: "run-stage",
      stage: "functional-design",
      unit: "alpha",
      unit_gate: "per-stage",
    });
    expect(
      JSON.parse(
        run(
          ORCH,
          [
            "report",
            "--stage",
            "functional-design",
            "--unit",
            "alpha",
            "--result",
            "awaiting-approval",
          ],
          perStage,
        ).stdout,
      ).kind,
    ).toBe("print");
    expect(
      JSON.parse(
        run(
          ORCH,
          [
            "report",
            "--stage",
            "functional-design",
            "--unit",
            "alpha",
            "--result",
            "approved",
            "--user-input",
            "Approve",
          ],
          perStage,
        ).stdout,
      ).kind,
    ).toBe("done");
    expect(nextDirective(perStage)).toMatchObject({
      kind: "run-stage",
      stage: "nfr-requirements",
      unit: "alpha",
    });

    const unitEndState = makeSeed({ rhythm: "per-stage" });
    const unitEnd = clone(unitEndState.remote, "override-unit-end");
    const unitEndClaim = claimWithDiagnostics(
      unitEnd,
      ["claim", "alpha", "--team", "unit-end", "--rhythm", "unit-end"],
    );
    expect(unitEndClaim.status, unitEndClaim.out).toBe(0);
    expect(nextDirective(unitEnd)).toMatchObject({
      kind: "run-stage",
      stage: "functional-design",
      unit: "alpha",
    });
    expect(
      run(
        STATE,
        ["unit", "start", "--stage", "functional-design", "--unit", "alpha"],
        unitEnd,
      ).status,
    ).toBe(0);
    writeFunctionalArtifacts(unitEnd, "alpha");
    expect(
      run(
        STATE,
        ["unit", "complete", "--stage", "functional-design", "--unit", "alpha"],
        unitEnd,
      ).status,
    ).toBe(0);
    expect(nextDirective(unitEnd)).toMatchObject({
      kind: "run-stage",
      stage: "nfr-requirements",
      unit: "alpha",
    });
    const earlyGate = run(
      ORCH,
      [
        "report",
        "--stage",
        "functional-design",
        "--unit",
        "alpha",
        "--result",
        "awaiting-approval",
      ],
      unitEnd,
    );
    expect(JSON.parse(earlyGate.stdout).kind).toBe("error");
    expect(earlyGate.stdout).toContain("must be reported against");
  });

  test("remote CAS has one winner; release preserves history; safe re-claim works", async () => {
    const { seed, remote } = makeSeed();
    const alice = clone(remote, "alice");
    const bob = clone(remote, "bob");

    expect(nextDirective(seed)).toMatchObject({
      kind: "run-stage",
      unit: "skeleton",
    });

    const command = (cwd: string, team: string) =>
      Bun.spawn([
        process.execPath,
        UNIT,
        "claim",
        "alpha",
        "--team",
        team,
        "--project-dir",
        cwd,
      ], { cwd, stdout: "pipe", stderr: "pipe" });
    const contenders = [command(alice, "alice"), command(bob, "bob")];
    const outcomes = await Promise.all(
      contenders.map(async (proc) => ({
        code: await proc.exited,
        stdout: await new Response(proc.stdout).text(),
        stderr: await new Response(proc.stderr).text(),
      })),
    );
    expect(outcomes.filter((outcome) => outcome.code === 0)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.code !== 0)).toHaveLength(1);
    const winnerName = outcomes[0].code === 0 ? "alice" : "bob";
    const loser = outcomes.find((outcome) => outcome.code !== 0)!;
    expect(loser.stderr).toContain(winnerName);
    const winner = winnerName === "alice" ? alice : bob;
    const loserDir = winnerName === "alice" ? bob : alice;
    expect(exists(join(winner, "aidlc", ".aidlc-engine", "units", "claimed.json"))).toBe(true);
    const recoveredClaim = run(
      UNIT,
      ["claim", "alpha", "--team", winnerName],
      winner,
    );
    expect(recoveredClaim.status, recoveredClaim.out).toBe(0);
    expect(JSON.parse(recoveredClaim.stdout).recovered).toBe(true);
    const participant = clone(remote, "participant");
    expect(run(UNIT, ["participate"], participant).status).toBe(0);
    expect(run(UTILITY, ["participate"], participant).status).toBe(0);
    const status = run(UNIT, ["status"], participant);
    expect(status.status, status.out).toBe(0);
    expect(JSON.parse(status.stdout).claimed).toContainEqual({
      unit: "alpha",
      owner: winnerName,
      generation: 1,
    });
    expect(nextDirective(participant)).toMatchObject({
      kind: "ask",
      ask_type: "unit-claim",
      claimable_units: ["gamma"],
      claimed_units: [{ unit: "alpha", holder: winnerName }],
      waiting_units: [{ unit: "beta", blocked_by: ["alpha"] }],
    });
    writeFileSync(
      seededStateFile(winner),
      readFileSync(seededStateFile(winner), "utf-8").replace(
        "- **Revision Count**: 0",
        "- **Revision Count**: 0\n- **Parked**: inherited\n- **Parked At Stage**: functional-design",
      ),
    );

    expect(nextDirective(winner)).toMatchObject({
      kind: "run-stage",
      stage: "functional-design",
      unit: "alpha",
    });
    expect(readFileSync(seededStateFile(winner), "utf-8")).toContain(
      "- **Current Stage**: functional-design",
    );
    const foreignStart = run(
      STATE,
      ["unit", "start", "--stage", "functional-design", "--unit", "beta"],
      winner,
    );
    expect(foreignStart.status).not.toBe(0);
    expect(foreignStart.out).toContain("scoped to Unit");
    const foreignReport = run(
      ORCH,
      [
        "report",
        "--stage",
        "functional-design",
        "--unit",
        "beta",
        "--result",
        "awaiting-approval",
      ],
      winner,
    );
    expect(JSON.parse(foreignReport.stdout).kind).toBe("error");
    const started = run(
      STATE,
      ["unit", "start", "--stage", "functional-design", "--unit", "alpha"],
      winner,
    );
    expect(started.status, started.out).toBe(0);
    expect(readAllAuditShards(winner)).toContain("**Attempt Generation**: 1");
    writeFunctionalArtifacts(winner, "alpha");
    const completed = run(
      STATE,
      ["unit", "complete", "--stage", "functional-design", "--unit", "alpha"],
      winner,
    );
    expect(completed.status, completed.out).toBe(0);
    const unitGate = nextDirective(winner);
    expect(unitGate).toMatchObject({
      kind: "run-stage",
      stage: "functional-design",
      unit: "alpha",
      unit_gate: "per-stage",
    });
    expect(
      JSON.parse(
        run(
          ORCH,
          [
            "report",
            "--stage",
            "functional-design",
            "--unit",
            "alpha",
            "--result",
            "awaiting-approval",
          ],
          winner,
        ).stdout,
      ).kind,
    ).toBe("print");
    expect(
      JSON.parse(
        run(
          ORCH,
          [
            "report",
            "--stage",
            "functional-design",
            "--unit",
            "alpha",
            "--result",
            "approved",
            "--user-input",
            "Approve",
          ],
          winner,
        ).stdout,
      ).kind,
    ).toBe("done");
    expect(nextDirective(winner)).toMatchObject({
      kind: "run-stage",
      stage: "nfr-requirements",
      unit: "alpha",
    });
    expect(readFileSync(seededStateFile(winner), "utf-8")).toContain(
      "- **Current Stage**: nfr-requirements",
    );

    fetchClaimRefs(seed);
    const notice = nextDirective(seed);
    expect(notice.kind).toBe("notice");
    expect(JSON.stringify(notice)).toContain(`alpha (${winnerName})`);
    writeFileSync(
      seededStateFile(seed),
      readFileSync(seededStateFile(seed), "utf-8").replace(
        "| alpha | - |",
        `| alpha | ${winnerName} |`,
      ),
    );

    const released = run(UTILITY, ["release", "alpha"], seed);
    expect(released.status, released.out).toBe(0);
    const releasedPayload = JSON.parse(released.stdout);
    expect(releasedPayload.generation).toBe(2);
    expect(readFileSync(seededStateFile(seed), "utf-8")).toContain(
      "| alpha | - |",
    );
    const retriedRelease = run(UNIT, ["release", "alpha"], seed);
    expect(retriedRelease.status, retriedRelease.out).toBe(0);
    expect(JSON.parse(retriedRelease.stdout).recovered).toBe(true);
    expect(
      git(seed, ["ls-remote", "origin", "refs/heads/claim/*/alpha"]),
    ).toContain("refs/heads/claim/");

    expect(
      eventMatchesClaimAttempt(
        seed,
        "**Event**: UNIT_COMPLETED\n**Unit**: alpha\n**Attempt Generation**: 1\n",
        "alpha",
      ),
    ).toBe(true);
    expect(
      run(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], winner)
        .status,
    ).toBe(0);
    const staleFork = run(STATE, ["fork", "--slug", "alpha"], winner);
    expect(staleFork.status).not.toBe(0);
    expect(staleFork.out).toContain("stale or released");
    const stalePark = run(ORCH, ["park"], winner);
    expect(stalePark.status, stalePark.out).toBe(0);
    expect(JSON.parse(stalePark.stdout).kind).toBe("parked");
    expect(exists(join(winner, "aidlc", ".aidlc-engine", "units", "parked"))).toBe(true);
    rmSync(join(winner, "aidlc", ".aidlc-engine", "units", "parked"), { force: true });
    expect(nextDirective(winner).kind).not.toBe("error");

    const reclaimed = run(
      UNIT,
      ["claim", "alpha", "--team", "replacement"],
      loserDir,
    );
    expect(reclaimed.status, reclaimed.out).toBe(0);
    expect(JSON.parse(reclaimed.stdout).generation).toBe(2);
    const unsafeRetry = run(UNIT, ["release", "alpha"], seed);
    expect(unsafeRetry.status).not.toBe(0);
    expect(unsafeRetry.out).toContain("successor claim");
  });

  test("claim recovery preserves its local stamp while the registry is transiently unavailable", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "recovery-offline");
    const claimed = run(
      UNIT,
      ["claim", "alpha", "--team", "recovery-offline"],
      checkout,
    );
    expect(claimed.status, claimed.out).toBe(0);
    const stampPath = join(checkout, "aidlc", ".aidlc-engine", "units", "claimed.json");
    const stampBefore = readFileSync(stampPath, "utf-8");

    git(checkout, [
      "remote",
      "set-url",
      "origin",
      join(checkout, "dead-remote"),
    ]);
    const offline = run(
      UNIT,
      ["claim", "alpha", "--team", "recovery-offline"],
      checkout,
    );
    expect(offline.status).not.toBe(0);
    expect(offline.out).toContain("claim registry read failed");
    expect(readFileSync(stampPath, "utf-8")).toBe(stampBefore);

    git(checkout, ["remote", "set-url", "origin", remote]);
    const recovered = run(
      UNIT,
      ["claim", "alpha", "--team", "recovery-offline"],
      checkout,
    );
    expect(recovered.status, recovered.out).toBe(0);
    expect(JSON.parse(recovered.stdout).recovered).toBe(true);
  });

  test("release recovery journals are isolated by Unit and identity", () => {
    const { seed, remote } = makeSeed();
    const dependencyPath = join(
      seededRecordDir(seed),
      "inception",
      "units-generation",
      "unit-of-work-dependency.md",
    );
    writeFileSync(
      dependencyPath,
      readFileSync(dependencyPath, "utf-8").replace(
        "depends_on: [alpha]",
        "depends_on: [skeleton]",
      ),
    );
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "-m", "open parallel releases"]);
    git(seed, ["push", "origin", "main"]);

    const alpha = clone(remote, "release-alpha");
    const beta = clone(remote, "release-beta");
    expect(
      run(UNIT, ["claim", "alpha", "--team", "release-alpha"], alpha).status,
    ).toBe(0);
    expect(
      run(UNIT, ["claim", "beta", "--team", "release-beta"], beta).status,
    ).toBe(0);
    expect(run(UNIT, ["release", "alpha"], seed).status).toBe(0);
    const betaRelease = run(UNIT, ["release", "beta"], seed);
    expect(betaRelease.status, betaRelease.out).toBe(0);

    const intentUuid = activeIntentUuid(seed, "default")!;
    const alphaPath = unitReleasePendingPath(
      seed,
      "alpha",
      "default",
      intentUuid,
    );
    const betaPath = unitReleasePendingPath(
      seed,
      "beta",
      "default",
      intentUuid,
    );
    expect(alphaPath).not.toBe(betaPath);
    expect(readFileSync(alphaPath, "utf-8")).toContain('"unit": "alpha"');
    expect(readFileSync(betaPath, "utf-8")).toContain('"unit": "beta"');
    expect(
      unitReleasePendingPath(
        seed,
        "alpha",
        "other-space",
        "00000000-0000-7000-8000-000000000099",
      ),
    ).not.toBe(alphaPath);
  });

  test("partial clones explicitly hydrate claim payload blobs with lazy fetch disabled", () => {
    // Two clones plus claim/release/reclaim/publish share this case's Git budget.
    const { remote } = makeSeed();
    const owner = clone(remote, "payload-owner");
    const partial = partialClone(remote, "payload-partial");
    const claimed = run(
      UNIT,
      ["claim", "alpha", "--team", "payload-owner"],
      owner,
    );
    expect(claimed.status, claimed.out).toBe(0);

    const released = run(
      UNIT,
      ["release", "alpha"],
      partial,
      { GIT_NO_LAZY_FETCH: "1" },
    );
    expect(released.status, released.out).toBe(0);
    expect(released.out).not.toContain("payload is invalid");
    expect(released.out).not.toContain("missing the claim payload blob");

    const reclaimed = run(
      UNIT,
      ["claim", "alpha", "--team", "payload-partial"],
      partial,
      { GIT_NO_LAZY_FETCH: "1" },
    );
    expect(reclaimed.status, reclaimed.out).toBe(0);
    writeFileSync(join(partial, "partial-candidate.txt"), "candidate\n");
    // Reclaim also updates the tracked workflow state; publish requires both
    // that state and the candidate to be committed.
    git(partial, ["add", "-A"]);
    git(partial, ["commit", "-m", "partial candidate"]);
    expect(git(partial, ["status", "--short"])).toBe("");
    const published = run(
      UNIT,
      ["publish", "alpha"],
      partial,
      { GIT_NO_LAZY_FETCH: "1" },
    );
    expect(published.status, published.out).toBe(0);
    expect(published.out).not.toContain("payload is invalid");
  });

  test("release refuses completed rows and claim metadata is ref/table safe", () => {
    const unsafe = makeSeed();
    const unsafeClone = clone(unsafe.remote, "unsafe");
    const badRef = run(
      UNIT,
      ["claim", "a..b", "--team", "unsafe"],
      unsafeClone,
    );
    expect(badRef.status).not.toBe(0);
    expect(badRef.out).toContain("claim-ref safe");
    const badOwner = run(
      UNIT,
      ["claim", "alpha", "--team", "bad|owner"],
      unsafeClone,
    );
    expect(badOwner.status).not.toBe(0);
    expect(badOwner.out).toContain("pipes or newlines");

    const headerName = makeSeed();
    writeFileSync(
      seededStateFile(headerName.seed),
      readFileSync(seededStateFile(headerName.seed), "utf-8").replace(
        "| alpha | - |",
        "| unit | - |",
      ),
    );
    const dependencyPath = join(
      seededRecordDir(headerName.seed),
      "inception",
      "units-generation",
      "unit-of-work-dependency.md",
    );
    writeFileSync(
      dependencyPath,
      readFileSync(dependencyPath, "utf-8")
        .replace("name: alpha", "name: unit")
        .replace("depends_on: [alpha]", "depends_on: [unit]"),
    );
    git(headerName.seed, ["add", "-A"]);
    git(headerName.seed, ["commit", "-m", "unit header collision"]);
    git(headerName.seed, ["push", "origin", "main"]);
    const headerClone = clone(headerName.remote, "unit-header");
    const headerClaim = run(
      UNIT,
      ["claim", "unit", "--team", "header"],
      headerClone,
    );
    expect(headerClaim.status, headerClaim.out).toBe(0);

    const completed = makeSeed();
    const claimant = clone(completed.remote, "completed");
    const claimed = run(
      UNIT,
      ["claim", "alpha", "--team", "completed"],
      claimant,
    );
    expect(claimed.status, claimed.out).toBe(0);
    writeFileSync(
      seededStateFile(completed.seed),
      readFileSync(seededStateFile(completed.seed), "utf-8").replace(
        "| alpha | - | [ ] | [ ] | [ ] | [ ] | [ ] | [ ] |",
        "| alpha | completed | [x] | [x] | [x] | [x] | [x] | [x] |",
      ),
    );
    git(completed.seed, ["add", seededStateFile(completed.seed)]);
    git(completed.seed, ["commit", "-m", "complete alpha"]);
    git(completed.seed, ["push", "origin", "main"]);
    const refused = run(UNIT, ["release", "alpha"], completed.seed);
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("already complete/merged");
  });

  test("unreadable local claim refs stop routing instead of falling through", () => {
    const { seed, remote } = makeSeed();
    const claimant = clone(remote, "corrupt-local");
    const claim = run(
      UNIT,
      ["claim", "alpha", "--team", "corrupt-local"],
      claimant,
    );
    expect(claim.status, claim.out).toBe(0);
    const payload = JSON.parse(claim.stdout);
    const localRef = `refs/remotes/origin/claim/${payload.intent_id8}/alpha`;
    git(seed, ["update-ref", localRef, "HEAD"]);
    const directive = nextDirective(seed, { AIDLC_STOP_HOOK_PROBE: "1" });
    expect(directive.kind).toBe("notice");
    expect(JSON.stringify(directive)).toContain(
      "could not compose its local board",
    );
    expect(JSON.stringify(directive)).toContain(
      "claim registry payload is unavailable or invalid",
    );
    expect(JSON.stringify(directive)).not.toContain('"kind":"run-stage"');
  });

  test("scoped park remains checkout-local and still honors autonomous refusal", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "park");
    expect(run(UNIT, ["claim", "alpha", "--team", "park"], checkout).status).toBe(0);
    const stateBefore = readFileSync(seededStateFile(checkout), "utf-8");
    const parked = run(ORCH, ["park"], checkout);
    expect(parked.status, parked.out).toBe(0);
    expect(JSON.parse(parked.stdout).kind).toBe("parked");
    // The person is told which Unit is parked, never an empty stage name.
    expect(JSON.parse(parked.stdout).reason).toContain('Unit "alpha" is parked in this checkout');
    expect(parked.stdout).not.toContain('parked at \\"\\"');
    expect(readFileSync(seededStateFile(checkout), "utf-8")).toBe(stateBefore);
    expect(exists(join(checkout, "aidlc", ".aidlc-engine", "units", "parked"))).toBe(true);
    rmSync(join(checkout, "aidlc", ".aidlc-engine", "units", "parked"), { force: true });
    writeFileSync(
      seededStateFile(checkout),
      stateBefore.replace(
        "- **Revision Count**: 0",
        "- **Revision Count**: 0\n- **Construction Autonomy Mode**: autonomous",
      ),
    );
    // The agent's own park: the run goes on, and the agent is told its step.
    const refused = run(ORCH, ["park"], checkout);
    expect(refused.status, refused.out).toBe(0);
    expect(JSON.parse(refused.stdout).kind).toBe("print");
    expect(refused.stdout).toContain("autonomous");
    expect(exists(join(checkout, "aidlc", ".aidlc-engine", "units", "parked"))).toBe(false);
    // The person's stop with no reply of theirs on record is still refused.
    const asked = run(ORCH, ["park", "--person-asked"], checkout);
    expect(asked.status, asked.out).toBe(0);
    expect(JSON.parse(asked.stdout).kind).toBe("error");
    expect(asked.stdout).toContain("autonomous");
    expect(exists(join(checkout, "aidlc", ".aidlc-engine", "units", "parked"))).toBe(false);
  });

  test("no-remote sibling worktree claim uses the shared local ref namespace", () => {
    const { seed } = makeSeed();
    git(seed, ["remote", "remove", "origin"]);
    const sibling = join(dirname(seed), `${basename(seed)}-unit-wt`);
    git(seed, ["worktree", "add", sibling, "-b", "unit-work", "main"]);
    tempDirs.push(sibling);
    const claim = run(
      UTILITY,
      ["claim", "alpha", "--team", "local"],
      sibling,
    );
    expect(claim.status, claim.out).toBe(0);
    const claimResult = JSON.parse(claim.stdout);
    expect(
      git(seed, [
        "show-ref",
        `refs/heads/claim/${claimResult.intent_id8}/alpha`,
      ]),
    ).toContain("refs/heads/claim/");
  });

  test("team fork primitives bind to the live claimed Unit and mint a fresh worktree clone id", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "fork-team");
    const claim = run(UNIT, ["claim", "alpha", "--team", "fork-team"], checkout);
    expect(claim.status, claim.out).toBe(0);
    const scopedRelease = run(UNIT, ["release", "alpha"], checkout);
    expect(scopedRelease.status).not.toBe(0);
    expect(scopedRelease.out).toContain("unscoped checkout");

    const slugless = run(
      BOLT,
      ["start", "--name", "Alpha", "--batch", "1"],
      checkout,
    );
    expect(slugless.status, slugless.out).toBe(0);
    expect(readAllAuditShards(checkout)).toContain("**Attempt Generation**: 1");
    expect(readAllAuditShards(checkout)).toContain("**Bolt slug**: alpha");

    expect(
      run(WORKTREE, ["create", "--slug", "beta", "--base", "main"], checkout)
        .status,
    ).toBe(0);
    for (const direct of [
      run(STATE, ["fork", "--slug", "beta"], checkout),
      run(AUDIT, ["audit-fork", "--slug", "beta"], checkout),
      run(RUNTIME, ["fragment-fork", "--slug", "beta"], checkout),
    ]) {
      expect(direct.status).not.toBe(0);
      expect(direct.out).toContain("scoped to Unit");
    }

    const foreign = run(
      BOLT,
      [
        "start",
        "--name",
        "beta",
        "--batch",
        "1",
        "--worktree",
        "--slug",
        "beta",
      ],
      checkout,
    );
    expect(foreign.status).not.toBe(0);
    expect(foreign.out).toContain("scoped to Unit");
    expect(foreign.out).toContain("alpha");

    expect(
      run(AUDIT, [
        "append",
        "HEALTH_CHECKED",
        "--field",
        "Details=claim fixture",
      ], checkout).status,
    ).toBe(0);
    const created = run(
      WORKTREE,
      ["create", "--slug", "alpha", "--base", "main"],
      checkout,
    );
    expect(created.status, created.out).toBe(0);
    const stateFork = run(STATE, ["fork", "--slug", "alpha"], checkout);
    expect(stateFork.status, stateFork.out).toBe(0);
    expect(
      run(AUDIT, ["audit-fork", "--slug", "alpha"], checkout).status,
    ).toBe(0);
    expect(
      run(RUNTIME, ["fragment-fork", "--slug", "alpha"], checkout).status,
    ).toBe(0);
    const wt = worktreePath(checkout, fixtureIntentId8(checkout), "alpha");
    const mainCloneId = readFileSync(
      join(checkout, "aidlc", ".aidlc-engine", "clone-id"),
      "utf-8",
    );
    const worktreeCloneId = readFileSync(
      join(wt, "aidlc", ".aidlc-engine", "clone-id"),
      "utf-8",
    );
    expect(worktreeCloneId).not.toBe(mainCloneId);
    // Minted with its host recorded, like every clone identity.
    expect(worktreeCloneId).toMatch(/^[a-z0-9]{12}\n[a-z0-9][a-z0-9-]*\n$/);
    const retriedFork = run(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    expect(retriedFork.status, retriedFork.out).toBe(0);
    expect(
      readFileSync(join(wt, "aidlc", ".aidlc-engine", "clone-id"), "utf-8"),
    ).toBe(worktreeCloneId);
    const workerEvent = run(AUDIT, [
      "append",
      "HEALTH_CHECKED",
      "--field",
      "Details=claimed worktree delta",
    ], wt);
    expect(workerEvent.status, workerEvent.out).toBe(0);
    // The Unit's receipt for an artifact the worker wrote in the claimed
    // worktree, as the write hook records it there.
    const artifact = join(seededRecordDir(wt), "construction", "alpha", "functional-design", "business-logic-model.md");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(artifact, "# Business Logic Model\n\nclaimed worktree receipt\n");
    const hooked = spawnSync(process.execPath, [join(AIDLC_SRC, "hooks", "aidlc-write-audit-log.ts")], {
      cwd: wt,
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: artifact } }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: wt },
      encoding: "utf-8",
    });
    expect(hooked.status, `${hooked.stdout}${hooked.stderr}`).toBe(0);
    const mergedAudit = run(AUDIT, ["audit-merge", "--slug", "alpha"], checkout);
    expect(mergedAudit.status, mergedAudit.out).toBe(0);
    const mergedLedger = readAllAuditShards(checkout);
    expect(mergedLedger).toContain("claimed worktree delta");
    expect(mergedLedger.match(/Details\*\*: claim fixture/g) ?? []).toHaveLength(1);
    // The worktree's rows come back once: the checkout's tracked shard has one
    // copy of the receipt, and the worktree's own tracked shard none, so the
    // Bolt's landing meets no second copy.
    const receipt = /\*\*Event\*\*: ARTIFACT_CREATED/g;
    const wtLocal = JSON.parse(retriedFork.stdout).worktree_audit as string;
    expect(basename(dirname(dirname(wtLocal)))).toBe(".aidlc-engine");
    const claimShard = JSON.parse(claim.stdout).audit_shard as string;
    expect(readFileSync(join(seededRecordDir(checkout), "audit", claimShard), "utf-8").match(receipt) ?? []).toHaveLength(1);
    const wtTracked = join(dirname(dirname(dirname(wtLocal))), "audit", basename(wtLocal));
    expect(existsSync(wtTracked) ? readFileSync(wtTracked, "utf-8") : "").not.toMatch(receipt);

    const facilitator = clone(remote, "fork-facilitator");
    const released = run(UNIT, ["release", "alpha"], facilitator);
    expect(released.status, released.out).toBe(0);
    const staleMerge = run(
      BOLT,
      [
        "complete",
        "--name",
        "alpha",
        "--batch",
        "1",
        "--merge",
        "--slug",
        "alpha",
      ],
      checkout,
    );
    expect(staleMerge.status).not.toBe(0);
    expect(staleMerge.out).toContain("stale or released");
  });

  test("walking-skeleton bypass is main-only and bound to the first DAG Unit", () => {
    const { seed } = makeSeed({ skeletonComplete: false });
    const wrong = run(
      BOLT,
      [
        "start",
        "--name",
        "beta",
        "--batch",
        "1",
        "--walking-skeleton",
        "true",
      ],
      seed,
    );
    expect(wrong.status).not.toBe(0);
    expect(wrong.out).toContain("first DAG Unit");

    const valid = run(
      BOLT,
      [
        "start",
        "--name",
        "skeleton",
        "--batch",
        "1",
        "--walking-skeleton",
        "true",
      ],
      seed,
    );
    expect(valid.status, valid.out).toBe(0);

    // A recorded Skeleton Stance off has the same answer on the Bolt path as
    // on the claim path: no skeleton, so the first Unit takes a claim too.
    const off = makeSeed({ skeletonComplete: false, stance: "off" });
    const noSkeleton = run(
      BOLT,
      ["start", "--name", "skeleton", "--batch", "1", "--walking-skeleton", "true"],
      off.seed,
    );
    expect(noSkeleton.status).not.toBe(0);
    expect(noSkeleton.out).toContain("first DAG Unit");
  });

  test("direct audit fork and merge use the same claimed shard authority", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "audit-direct");
    const claimed = run(UNIT, ["claim", "alpha", "--team", "audit-direct"], checkout);
    expect(claimed.status, claimed.out).toBe(0);
    const shard = JSON.parse(claimed.stdout).audit_shard as string;
    expect(
      run(AUDIT, [
        "append",
        "HEALTH_CHECKED",
        "--field",
        "Details=direct audit fixture",
      ], checkout).status,
    ).toBe(0);
    expect(
      run(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout)
        .status,
    ).toBe(0);
    const fork = run(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    expect(fork.status, fork.out).toBe(0);
    const wt = worktreePath(checkout, fixtureIntentId8(checkout), "alpha");
    expect(
      run(AUDIT, [
        "append",
        "HEALTH_CHECKED",
        "--field",
        "Details=direct audit delta",
      ], wt).status,
    ).toBe(0);
    // The Unit's receipt for an artifact the worker wrote in the worktree, as
    // the write hook records it there.
    const artifact = join(seededRecordDir(wt), "construction", "alpha", "functional-design", "business-logic-model.md");
    mkdirSync(dirname(artifact), { recursive: true });
    writeFileSync(artifact, "# Business Logic Model\n\ndirect audit receipt\n");
    const hooked = spawnSync(process.execPath, [join(AIDLC_SRC, "hooks", "aidlc-write-audit-log.ts")], {
      cwd: wt,
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: artifact } }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: wt },
      encoding: "utf-8",
    });
    expect(hooked.status, `${hooked.stdout}${hooked.stderr}`).toBe(0);
    const merge = run(AUDIT, ["audit-merge", "--slug", "alpha"], checkout);
    expect(merge.status, merge.out).toBe(0);
    expect(readAllAuditShards(checkout)).toContain("direct audit delta");
    // The worktree's rows come back once: the checkout's local record has them
    // all, and its tracked shard one copy of the Unit's receipt.
    const tracked = (dir: string) => {
      try {
        return readFileSync(join(seededRecordDir(dir), "audit", shard), "utf-8");
      } catch {
        return "";
      }
    };
    const receipt = /\*\*Event\*\*: ARTIFACT_CREATED/g;
    expect(readAllAuditShards(checkout).match(receipt) ?? []).toHaveLength(1);
    expect(tracked(checkout).match(receipt) ?? []).toHaveLength(1);
    expect(tracked(checkout)).not.toContain("direct audit delta");
    expect(readFileSync(join(seededRecordDir(checkout), ".aidlc-engine", "audit", shard), "utf-8"))
      .toContain("direct audit delta");
  });

  test("a Bolt forked before the claim's local record existed merges back after the upgrade", () => {
    const { remote } = makeSeed();
    const checkout = clone(remote, "audit-legacy");
    const claimed = run(UNIT, ["claim", "alpha", "--team", "audit-legacy"], checkout);
    expect(claimed.status, claimed.out).toBe(0);
    const shard = JSON.parse(claimed.stdout).audit_shard as string;
    expect(
      run(AUDIT, ["append", "HEALTH_CHECKED", "--field", "Details=legacy fixture"], checkout).status,
    ).toBe(0);
    expect(run(WORKTREE, ["create", "--slug", "alpha", "--base", "main"], checkout).status).toBe(0);
    expect(run(STATE, ["fork", "--slug", "alpha"], checkout).status).toBe(0);
    const fork = run(AUDIT, ["audit-fork", "--slug", "alpha"], checkout);
    expect(fork.status, fork.out).toBe(0);
    const wt = worktreePath(checkout, fixtureIntentId8(checkout), "alpha");
    // Both records as an earlier AI-DLC kept them: in the tracked shards.
    const wtLocal = JSON.parse(fork.stdout).worktree_audit as string;
    expect(basename(dirname(dirname(wtLocal)))).toBe(".aidlc-engine");
    for (const local of [join(seededRecordDir(checkout), ".aidlc-engine", "audit", shard), wtLocal]) {
      const tracked = join(dirname(dirname(dirname(local))), "audit", basename(local));
      mkdirSync(dirname(tracked), { recursive: true });
      writeFileSync(tracked, readFileSync(local));
      rmSync(local);
    }
    expect(
      run(AUDIT, ["append", "HEALTH_CHECKED", "--field", "Details=legacy delta"], wt).status,
    ).toBe(0);
    const merge = run(AUDIT, ["audit-merge", "--slug", "alpha"], checkout);
    expect(merge.status, merge.out).toBe(0);
    const ledger = readAllAuditShards(checkout);
    expect(ledger).toContain("legacy delta");
    expect(ledger.match(/Details\*\*: legacy fixture/g) ?? []).toHaveLength(1);
  });

  // #2116: the integration branch the team wrote down under Way of Working is
  // the one claims use, whatever it is called; a name that cannot be used is
  // named with its file instead of being silently replaced by org.md's `main`.
  test("team mode uses the integration branch named under Way of Working and names the file when the name cannot be used", () => {
    const { seed, remote } = makeSeed();
    // Gitflow shape: `dev` holds the intent; `main` carries only releases.
    git(seed, ["push", "origin", "main:dev"]);
    git(seed, ["checkout", "-q", "--orphan", "releases"]);
    git(seed, ["rm", "-r", "-q", "--cached", "."]);
    writeFileSync(join(seed, "README.md"), "# releases only\n");
    git(seed, ["add", "README.md"]);
    git(seed, ["commit", "-q", "-m", "release only"]);
    git(seed, ["push", "-q", "--force", "origin", "releases:main"]);
    const gitflow = clone(remote, "gitflow");
    git(gitflow, ["switch", "-q", "dev"]);
    const teamMd = join(gitflow, "aidlc", "spaces", "default", "memory", "team.md");
    const wayOfWorking = (branch: string) =>
      writeFileSync(
        teamMd,
        readFileSync(teamMd, "utf-8").replace(
          "## Way of Working\n",
          "## Way of Working\n\nWe use gitflow. Integration tests live in `tests/integration`.\n" +
            "Integration branch: `" + branch + "`.\n",
        ),
      );
    wayOfWorking("dev");
    git(gitflow, ["commit", "-q", "-am", "team: integration branch dev"]);
    git(gitflow, ["push", "-q", "origin", "dev"]);

    const status = run(UNIT, ["status"], gitflow);
    expect(status.status, status.out).toBe(0);
    expect([...JSON.parse(status.stdout).claimable].sort()).toEqual(["alpha", "gamma"]);
    const claimed = run(UNIT, ["claim", "alpha", "--team", "gitflow"], gitflow);
    expect(claimed.status, claimed.out).toBe(0);
    expect(JSON.parse(claimed.stdout).integration_ref).toBe("refs/remotes/origin/dev");

    const original = readFileSync(teamMd, "utf-8");
    writeFileSync(teamMd, original.replace("`dev`", "`bad..name`"));
    const invalid = run(UNIT, ["status"], gitflow);
    expect(invalid.status).not.toBe(0);
    expect(invalid.out).toContain("bad..name");
    expect(invalid.out).toContain("memory/team.md");
    expect(invalid.out).toContain("not a valid git branch name");

    writeFileSync(teamMd, original.replace("`dev`", "`integration`"));
    const absent = run(UNIT, ["status"], gitflow);
    expect(absent.status).not.toBe(0);
    expect(absent.out).toContain('branch \\"integration\\"');
    expect(absent.out).toContain("memory/team.md");
    expect(absent.out).toContain("could not be fetched from origin");
  });

  // #2117: a claim is the claimant's own commit, so a remote that only takes
  // the pusher's own committer email accepts it; a push the remote refuses is
  // reported with the remote's reason, never as a lost race.
  test("claim commits carry the claimant's git identity and a refused push is reported with the remote's reason", () => {
    const { seed, remote } = makeSeed();
    // The forge rule: the committer email must be one of the pusher's own.
    const hook = join(remote, "hooks", "pre-receive");
    writeFileSync(
      hook,
      [
        "#!/bin/sh",
        "while read old new ref; do",
        '  for c in $(git rev-list "$new" --not --all); do',
        '    email=$(git log -1 --format=%ce "$c")',
        '    case "$email" in',
        "      *@example.test) ;;",
        "      *) echo \"GL-HOOK-ERR: You cannot push commits for '$email'. You can only push commits if the committer email is one of your own verified emails.\" >&2; exit 1 ;;",
        "    esac",
        "  done",
        "done",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(hook, 0o755);

    const alice = clone(remote, "alice");
    const claimed = run(UNIT, ["claim", "alpha", "--team", "alice"], alice);
    expect(claimed.status, claimed.out).toBe(0);
    const stamp = JSON.parse(claimed.stdout) as { claim_ref: string };
    expect(git(remote, ["log", "-1", "--format=%an <%ae> %cn <%ce>", stamp.claim_ref])).toBe(
      "alice <alice@example.test> alice <alice@example.test>",
    );
    const released = run(UNIT, ["release", "alpha"], seed);
    expect(released.status, released.out).toBe(0);
    expect(git(remote, ["log", "-1", "--format=%ce", stamp.claim_ref])).toBe("seed@example.test");

    const outsider = clone(remote, "outsider");
    git(outsider, ["config", "user.email", "outsider@example.org"]);
    const refused = run(UNIT, ["claim", "gamma", "--team", "outsider"], outsider);
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain('Unit \\"gamma\\" claim was rejected by origin: ');
    expect(refused.out).toContain("You cannot push commits for 'outsider@example.org'");
    expect(refused.out).not.toContain("compare-and-swap");
    expect(exists(join(outsider, "aidlc", ".aidlc-engine", "units", "claimed.json"))).toBe(false);
    const second = clone(remote, "second");
    const accepted = run(UNIT, ["claim", "gamma", "--team", "second"], second);
    expect(accepted.status, accepted.out).toBe(0);

    const nameless = clone(remote, "nameless");
    git(nameless, ["config", "--unset", "user.name"]);
    git(nameless, ["config", "--unset", "user.email"]);
    git(nameless, ["config", "user.useConfigOnly", "true"]);
    const unknown = run(UNIT, ["claim", "alpha", "--team", "nameless"], nameless, {
      GIT_CONFIG_GLOBAL: join(nameless, "no-global-gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    });
    expect(unknown.status).not.toBe(0);
    expect(unknown.out).toContain("Git has no name and email for your commits yet.");
    expect(unknown.out).toContain("git config --global user.email");
    expect(unknown.out).not.toContain("Please tell me who you are");

    // The person's signing setting applies to these commits too.
    git(seed, ["config", "commit.gpgsign", "true"]);
    git(seed, ["config", "gpg.format", "ssh"]);
    git(seed, ["config", "user.signingkey", "no-such-signing-key"]);
    expect(run(UNIT, ["release", "gamma"], seed).status).not.toBe(0);
  });
});

// `--claim <unit>` typed as the first message in a teammate's new clone, where
// nothing is selected yet (#3808): the one piece of work here with a Unit by
// that name is claimed and left selected; none or several are said in one line.
describe("t325 a claim typed with no work selected", () => {
  const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
  const MATE = "01995000-7a11-7000-8000-00000000b2b2";

  // A team project as a real one is committed: each person's selection stays
  // out of git, so a teammate's new clone has none. `others` adds pieces of
  // work beside the seed's, each by slug, with the seed's Units renamed.
  function teamProject(others: Array<{ slug: string; uuid: string; rename?: [string, string] }> = []) {
    const made = makeSeed();
    const intents = join(made.seed, "aidlc", "spaces", "default", "intents");
    const registry = JSON.parse(readFileSync(join(intents, "intents.json"), "utf-8")) as unknown[];
    for (const { slug, uuid, rename = ["gamma", "gamma"] } of others) {
      const dirName = `${slug}-${uuid.replace(/-/g, "").slice(-16)}`;
      const units = join(intents, dirName, "inception", "units-generation");
      mkdirSync(units, { recursive: true });
      writeFileSync(join(intents, dirName, "aidlc-state.md"), stateBody().replaceAll(`| ${rename[0]} |`, `| ${rename[1]} |`));
      writeFileSync(join(units, "unit-of-work-dependency.md"), dependencyBody().replace(new RegExp(`\\b${rename[0]}\\b`, "g"), rename[1]));
      registry.push({ uuid, slug, dirName, status: "in-flight" });
    }
    writeFileSync(join(intents, "intents.json"), `${JSON.stringify(registry, null, 2)}\n`);
    const selection = ["aidlc/active-space", "aidlc/spaces/default/intents/active-intent"];
    git(made.seed, ["rm", "--cached", "-q", ...selection]);
    appendFileSync(join(made.seed, ".gitignore"), `${selection.join("\n")}\n`);
    git(made.seed, ["add", "-A"]);
    git(made.seed, ["commit", "-qm", "the team's work"]);
    git(made.seed, ["push", "-q", "origin", "main"]);
    return made;
  }

  // The command the agent runs for `/aidlc --claim ...`, in a chat of its own
  // (or none, as from a terminal or a tool whose commands name no chat).
  function typed(dir: string, args: string[], chat: string | null = MATE) {
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", AIDLC_UNATTENDED: "0", AIDLC_PROJECT_DIR: dir };
    for (const key of ["AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "CODEX_THREAD_ID", "KIRO_SESSION_ID"]) {
      delete env[key];
    }
    if (chat) env.AIDLC_SESSION_OVERRIDE = chat;
    const result = spawnSync(process.execPath, [DISPATCHER, ...args], { cwd: dir, encoding: "utf-8", env });
    return { status: result.status ?? -1, stdout: result.stdout ?? "", out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  const claimKeys = (stdout: string): string[] => {
    expect(stdout.trim().split("\n")).toHaveLength(1);
    return Object.keys(JSON.parse(stdout)).sort();
  };
  const NOTHING_SELECTED = "No work is selected in this conversation.";
  const statusOf = (dir: string, chat: string | null = MATE) => typed(dir, ["--status"], chat).out;

  test("with work selected, a claim and a refusal say what they say today", () => {
    const { remote } = makeSeed();
    const selected = clone(remote, "selected");
    const claimed = typed(selected, ["--claim", "alpha"]);
    expect(claimed.status, claimed.out).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "alpha" });
    expect(claimKeys(claimed.stdout)).toEqual([
      "audit_shard", "claim_oid", "claim_ref", "claimed", "claimed_from_oid", "gate_rhythm", "generation",
      "integration_ref", "intent_id8", "intent_uuid", "nonce", "owner", "space", "unit", "version",
    ]);
    const unknown = typed(clone(remote, "selected-zeta"), ["--claim", "zeta"]);
    expect(unknown.status).toBe(1);
    expect(JSON.parse(unknown.out).error).toBe('Unit "zeta" is not in the authoritative Unit DAG.');
  });

  test("first message in a new clone: the one piece of work with that Unit is claimed and stays selected", () => {
    const { remote } = teamProject();
    const mate = clone(remote, "first-claim");
    expect(statusOf(mate)).toContain(NOTHING_SELECTED);
    const claimed = typed(mate, ["--claim", "alpha"]);
    expect(claimed.status, claimed.out).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "alpha", intent_id8: "00000001" });
    expect(claimKeys(claimed.stdout)).toEqual([
      "audit_shard", "claim_oid", "claim_ref", "claimed", "claimed_from_oid", "gate_rhythm", "generation",
      "integration_ref", "intent_id8", "intent_uuid", "nonce", "owner", "space", "unit", "version",
    ]);
    expect(statusOf(mate)).not.toContain(NOTHING_SELECTED);
  });

  test("the form AI-DLC names, with --team and --rhythm, takes the same way", () => {
    const { remote } = teamProject();
    const mate = clone(remote, "first-claim-team");
    const claimed = typed(mate, ["--claim", "gamma", "--team", "payments", "--rhythm", "unit-end"]);
    expect(claimed.status, claimed.out).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "gamma", owner: "payments", gate_rhythm: "unit-end" });
  });

  test("two pieces of work, the Unit in one: it is claimed there, in a chat and from a terminal", () => {
    const { remote } = teamProject([{ slug: "payments", uuid: "00000000-0000-7000-8000-0000000000b2", rename: ["gamma", "delta"] }]);
    for (const chat of [MATE, null]) {
      const mate = clone(remote, chat ? "two-works-chat" : "two-works-terminal");
      expect(statusOf(mate, chat)).toContain(NOTHING_SELECTED);
      const claimed = typed(mate, ["--claim", "delta"], chat);
      expect(claimed.status, claimed.out).toBe(0);
      expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "delta", intent_id8: "000000b2" });
      expect(statusOf(mate, chat)).not.toContain(NOTHING_SELECTED);
      git(remote, ["rev-parse", "--verify", "refs/heads/claim/000000b2/delta"]);
      git(remote, ["update-ref", "-d", "refs/heads/claim/000000b2/delta"]);
    }
  });

  // A setting typed before any work is picked is kept "for the work you pick up
  // or start next" (t-kept-setting-follows-the-pick); the claim's pick is that
  // work, and its line is said on the next step, not inside the claim's own.
  test("a setting kept for the work picked next goes to the work the claim picks", () => {
    const { remote } = teamProject();
    const mate = clone(remote, "kept-setting");
    const chat = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: MATE };
    mkdirSync(hooksHealthDir(mate), { recursive: true });
    writeFileSync(join(hooksHealthDir(mate), "record-human-turn.last"), new Date().toISOString());
    const said = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: mate, encoding: "utf-8", env: { ...chat, CLAUDE_PROJECT_DIR: mate, AIDLC_PROJECT_DIR: mate },
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: MATE, prompt: "/aidlc --guard.review-freeze off" }),
    });
    expect(said.status, said.stderr).toBe(0);
    const setter = runOrchestrateNext(ORCH, mate, ["--guard.review-freeze", "off"], { cwd: mate, env: chat }).directive;
    // The copy tree's two Bun options first, its config taken from the shipped tree as the tool is.
    const named = /Run `bun (?:--config=\.claude\/tools\/(\S+) --no-env-file )?\.claude\/tools\/(aidlc[a-z-]*\.ts) ([^`]+)`/
      .exec(String(setter?.message));
    expect(named, JSON.stringify(setter).slice(0, 300)).not.toBeNull();
    const options = named![1] ? [`--config=${join(AIDLC_SRC, "tools", named![1])}`, "--no-env-file"] : [];
    const kept = spawnSync(process.execPath, [...options, join(AIDLC_SRC, "tools", named![2]), ...named![3].split(" ")], {
      cwd: mate, encoding: "utf-8", env: { ...chat, CLAUDE_PROJECT_DIR: mate, AIDLC_PROJECT_DIR: mate },
    });
    expect(`${kept.stdout}${kept.stderr}`).toContain("for the work you pick up or start next");
    const claimed = typed(mate, ["--claim", "alpha"]);
    expect(claimed.status, claimed.out).toBe(0);
    expect(claimKeys(claimed.stdout)).toContain("claimed");
    expect(getField(readFileSync(seededStateFile(mate), "utf-8"), "Guards Off") ?? "").toContain("review-freeze");
    const after = runOrchestrateNext(ORCH, mate, [], { cwd: mate, env: chat });
    expect(after.out).toContain("The review freeze check is off for this piece of work");
  });

  test("no piece of work with that Unit: one line, nothing selected", () => {
    const { remote } = teamProject();
    const mate = clone(remote, "no-such-unit");
    const refused = typed(mate, ["--claim", "zeta"]);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.out).error).toBe("zeta is not a Unit of any piece of work here.");
    expect(statusOf(mate)).toContain(NOTHING_SELECTED);
  });

  test("more than one piece of work with that Unit: named as intent takes them, nothing selected", () => {
    const { remote } = teamProject([
      { slug: "payments", uuid: "00000000-0000-7000-8000-0000000000b2" },
      { slug: "fixture", uuid: "00000000-0000-7000-8000-0000000000b3", rename: ["alpha", "epsilon"] },
    ]);
    const mate = clone(remote, "several");
    const refused = typed(mate, ["--claim", "alpha"]);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.out).error).toBe(
      "alpha is a Unit of more than one piece of work here (fixture-8000000000000001, payments); say which one.",
    );
    expect(statusOf(mate)).toContain(NOTHING_SELECTED);
  });
});

// One approval at the Unit's end, where the work approves after every stage, is
// fewer approvals: the claim takes it only on the person's own word, as the
// approval setting for the Units does. Each command a case runs itself, the
// seed's setup aside, runs with a home folder the case made.
describe("t325 a claim for one approval at the Unit's end", () => {
  const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
  const SESSION = "01995000-7a11-7000-8000-00000000c1a1";
  const chat = (): Record<string, string> => {
    const home = mkdtempSync(join(tmpdir(), "t325-claim-home-"));
    tempDirs.push(home);
    return { HOME: home, USERPROFILE: home, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION };
  };
  // The person's line in their chat, as the prompt hook records it; its message id.
  const says = (dir: string, env: Record<string, string>, prompt: string): string => {
    const said = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "record-human-turn"], {
      cwd: dir, encoding: "utf-8", env: { ...process.env, ...env, CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir },
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    });
    expect(said.status, said.stderr).toBe(0);
    const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Session") === SESSION);
    return auditBlockField(turn!.block, "Message Id") ?? "";
  };
  const claims = (remote: string): string => git(remote, ["for-each-ref", "--format=%(refname)", "refs/heads/claim/"]);

  test("with no message of the person's named, it is refused and nothing is claimed", () => {
    const { remote } = makeSeed({ rhythm: "per-stage" });
    const mate = clone(remote, "once-unasked");
    const env = chat();
    const id = says(mate, env, "which Units are open?");
    const claimed = run(UNIT, ["claim", "alpha", "--rhythm", "unit-end"], mate, env);
    expect(claimed.status, claimed.out).not.toBe(0);
    const refusal = String(JSON.parse(claimed.stdout || claimed.out).error);
    expect(refusal).toStartWith(`If their message ${id} (sent `);
    expect(refusal).toEndWith(" asked for it, run the same command with --message <id>. Otherwise: No message of the person's " +
      "that asks to change the approval setting for the Units is named. Change it only when they ask for it, never to clear " +
      "a refusal or on your own.");
    expect(claims(remote)).toBe("");
  });

  test("on the person's own message, named, it is claimed once at its end", () => {
    const { remote } = makeSeed({ rhythm: "per-stage" });
    const mate = clone(remote, "once-asked");
    const env = chat();
    const id = says(mate, env, "I'll take alpha, and approve it just once when it's done");
    const claimed = run(UNIT, ["claim", "alpha", "--rhythm", "unit-end", "--message", id], mate, env);
    expect(claimed.status, claimed.out).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "alpha", gate_rhythm: "unit-end" });
  });

  test("typed as their own /aidlc --claim line, the claim AI-DLC runs takes it once at its end with no message named", () => {
    const { remote } = makeSeed({ rhythm: "per-stage" });
    const mate = clone(remote, "once-typed");
    const env = chat();
    says(mate, env, "/aidlc --claim alpha --rhythm unit-end");
    const claimed = spawnSync(process.execPath, [DISPATCHER, "--claim", "alpha", "--rhythm", "unit-end"], {
      cwd: mate, encoding: "utf-8", env: { ...process.env, ...env, AIDLC_PROJECT_DIR: mate },
    });
    expect(claimed.status, `${claimed.stdout}${claimed.stderr}`).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "alpha", gate_rhythm: "unit-end" });
  });

  test("approvals after every stage need nobody's word", () => {
    const { remote } = makeSeed({ rhythm: "per-stage" });
    const mate = clone(remote, "every-stage");
    const claimed = run(UNIT, ["claim", "alpha", "--rhythm", "per-stage"], mate, chat());
    expect(claimed.status, claimed.out).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({ claimed: true, unit: "alpha", gate_rhythm: "per-stage" });
  });
});

function exists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
