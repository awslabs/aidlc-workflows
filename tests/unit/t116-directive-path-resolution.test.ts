// covers: subcommand:aidlc-orchestrate:next, stage:inception/domain-design, stage:inception/units-generation, stage:inception/delivery-planning
//
// CLI-contract port of tests/unit/t116-directive-path-resolution.sh (TAP plan
// 13), mechanism = cli. The .sh exercises the engine's run-stage directive
// builder's artifact-path RESOLUTION: it resolves the graph node's artifact
// VOCABULARY NAMES (produces = bare names; consumes = {artifact, required,
// conditional_on} objects) into canonical aidlc-docs/... paths at emit time,
// and drops conditional_on consumes-entries against the workflow's Project Type.
//   - produces resolve under the directive's OWN stage (the node IS the producer).
//   - consumes resolve under their PRODUCING stage (a consumed artifact lives in
//     the dir of the one stage that produces it — docs/reference/
//     16-artifact-vocabulary.md - not the consuming stage's dir).
//   - per-unit Construction stages (for_each: unit-of-work) inject a {unit-name}
//     segment, applied to whichever stage OWNS the file.
//
// Source under test (dist/claude/.claude/tools/aidlc-orchestrate.ts):
//   resolveArtifactPath(name, owner, unit)
//          - codekb owner: aidlc/spaces/<space>/codekb/<repo>/<name>.md (the
//            isCodekb arm — fires for produces[] AND consumes[] of a codekb stage
//            like reverse-engineering, dropping the per-intent record tail).
//          - non-per-unit: aidlc-docs/<owner.phase>/<owner.slug>/<name>.md
//          - per-unit:     aidlc-docs/construction/<unit>/<owner.slug>/<name>.md
//   resolveConsumePath(name, node, unit) - keys on producersOf(name)[0],
//          NOT the consuming node (1:1 producer rule); orphan fallback to node.
//   projectTypeFrom(stateContent) - reads "Project Type", lowercased to
//          "brownfield" | "greenfield" | null.
//   resolveConsumes(consumes, node, projectType, unit) - drops a consume
//          whose conditional_on != projectType (when projectType is non-null).
//   resolveProduces(node, unit) - every produces name resolves (no filter).
//   buildRunStageDirective(...) - assembles the directive with the resolved
//          consumes[]/produces[] arrays.
// NONE of these are exported (the tool has zero `export`s — verified), so the
// resolution is only observable on the directive the spawned engine emits to
// stdout. MECHANISM = cli: SPAWN the real `bun aidlc-orchestrate.ts next` via
// node:child_process spawnSync (BUN + the .ts path) and assert on the parsed
// JSON directive's produces[]/consumes[] arrays — the same process boundary the
// .sh drove (`bun "$TOOL" next ... 2>&1` then python-parsed the JSON). An
// in-process twin is IMPOSSIBLE here: the functions are unreachable from TS.
//
// VEHICLE (mirrors the .sh's emit_for, t116): a WITH-STATE jump also moves the
// workflow (aidlc-jump.ts execute; pinned by t114/t117/t118), so the
// path-resolution behaviour is reached via the Branch-10 happy
// path — seed a fixture, pivot Current Stage to the target slug AND mark its
// checkbox in-flight ([-]), then run bare `next`. That emits a run-stage for the
// in-flight stage with produces/consumes resolved. Scope MUST be one where the
// target EXECUTEs (feature scope does for domain-design/functional-design/
// code-generation). Project Type drives the conditional_on filter and is read
// from the fixture:
//   brownfield = state-brownfield-feature.md (Brownfield, feature)
//   greenfield = state-construction.md       (Greenfield, feature)
//
// Old TAP -> new test parity (1:1, every .sh assertion -> a named test();
// several STRONGER via exact path equality, exact produces COUNT, and the
// no-self-key directive-wide invariant rather than a single substring grep):
//   .sh test 1  (BF produces 'components' path)             -> "1: brownfield ..."
//   .sh test 2  (BF produces 'decisions' path)              -> "2: brownfield ..."
//   .sh test 3  (BF resolves all declared produces)         -> "3: brownfield ..."
//   .sh test 4  (BF consume 'architecture' under producer)  -> "4: brownfield ..."
//   .sh test 5  (BF consume 'component-inventory' under prod)-> "5: brownfield ..."
//   .sh test 6  (GF drops conditional 'architecture')        -> "6: greenfield ..."
//   .sh test 7  (GF drops conditional 'component-inventory')-> "7: greenfield ..."
//   .sh test 8  (GF non-conditional produces still resolves)-> "8: greenfield ..."
//   .sh test 9  (per-unit functional-design {unit-name})    -> "9: per-unit ..."
//   .sh test 10 (per-unit code-generation {unit-name})      -> "10: per-unit ..."
//   .sh test 11 (non-per-unit app-design NO {unit-name})    -> "11: non-per-unit ..."
//   .sh test 12 (consume 'requirements' under its producer) -> "12: ..."
//   .sh test 13 (NO consume under app-design's own dir)     -> "13: ..."
//
// FIXTURE DISCIPLINE (mirrors create_test_project + seed_state_file + the in-place
// sed pivots + cleanup_test_project per emit): each emit uses a FRESH temp project
// dir (createTestProject, toPortablePath on Windows so any path the tool
// round-trips through JSON survives). seedStateFile copies the named fixture to
// aidlc-docs/aidlc-state.md, then sedReplaceInFile pivots Current Stage to the
// target and flips its checkbox to [-]. All temp dirs cleaned in afterAll.
// resetAidlcEnv() clears AWS_AIDLC_DEFAULT_SCOPE so a developer's exported value
// can't shadow the fixture scope. Each fixture is emitted ONCE and the directive
// reused across its tests (the .sh emitted BF/GF/FD/CG once each too).

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  agentRulesLabel,
  AIDLC_MEMORY_SRC,
  cleanupTestProject,
  createTestProject,
  DEFAULT_RECORD_DIR,
  DEFAULT_SPACE,
  resetAidlcEnv,
  seededStateFile,
  seededAuditShard,
  seededRecordDir,
  seedStateFile,
  sedReplaceInFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath; // the bun running this test
const REPO_ROOT = join(import.meta.dir, "..", "..");
const ORCH = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-orchestrate.ts",
);
const FIXTURES_DIR = join(REPO_ROOT, "tests", "fixtures");

// P9: the engine resolves a directive's produces/consumes RELATIVE to the active
// intent's record dir (relativeRecordDir). The fixtures seed one default intent,
// so the record prefix is deterministic. Every expected directive path below is
// rooted here (was the flat `aidlc-docs/` prefix pre-P9).
const RP = `aidlc/spaces/${DEFAULT_SPACE}/intents/${DEFAULT_RECORD_DIR}`;

// The reverse-engineering stage's artifacts live in the SPACE-LEVEL codekb store
// (`aidlc/spaces/<space>/codekb/<repo>/`), NOT under any intent's record dir —
// the codekb-determinism placement fix (isCodekb resolver branch). A consume of
// an RE-produced artifact therefore resolves under this prefix keyed by the
// repo NAME, which for these no-repo fixtures is basename(projectDir) (a dynamic
// temp dir name). We assert the SPACE PREFIX + artifact filename rather than the
// full path so the assertion is robust to the per-emit temp basename.
const CODEKB_PREFIX = `aidlc/spaces/${DEFAULT_SPACE}/codekb/`;

// reset_aidlc_env (t116 sources fixtures.sh): clear AWS_AIDLC_DEFAULT_SCOPE so
// the fixture's own scope drives stages-in-scope, not a leaked shell export.
resetAidlcEnv();

const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) cleanupTestProject(d);
});

interface RunStageDirective {
  kind: string;
  stage: string;
  stage_file: string;
  lead_agent: string;
  support_agents: string[];
  mode: string;
  inline_context_paths: string[];
  lead_persona?: { path: string; text: string };
  rules_in_context: string[];
  consumes: string[];
  consumes_absent?: Array<{ path: string; expected: boolean }>;
  produces: string[];
  receipt?: string;
  ceremony?: { summary_confirmation: "on" | "off"; plan_approval: "on" | "off" };
  ceremony_note?: string;
  protocol_modules?: string[];
}

/**
 * emit_for (t116): seed a state fixture into a fresh temp project, pivot
 * Current Stage to the target slug, mark the target's checkbox in-flight ([-]),
 * then run bare `next` and return the parsed run-stage directive.
 *
 * The .sh sed-pivots `Current Stage` and flips `[ ]/[x]/...` to `[-]` for the
 * target line; we replicate both edits via sedReplaceInFile (the TS port of
 * sed_i). The bare `next` lands on Branch 10 and emits the run-stage for the
 * in-flight stage with produces/consumes RESOLVED.
 */
function emitForWithProject(
  fixture: string,
  slug: string,
  seedArtifacts?: (proj: string) => void,
  orch: string = ORCH,
): { directive: RunStageDirective; projectDir: string } {
  const proj = createTestProject();
  tempDirs.push(proj);
  // Required rules are no longer best-effort paths. Seed the shipped memory
  // tree so this path-resolution vehicle reaches run-stage.
  cpSync(AIDLC_MEMORY_SRC, join(proj, "aidlc"), { recursive: true });
  seedStateFile(proj, join(FIXTURES_DIR, fixture));
  seedArtifacts?.(proj);
  const state = seededStateFile(proj);
  // Pivot Current Stage to the target (matches any current value).
  sedReplaceInFile(
    state,
    /^- \*\*Current Stage\*\*:.*$/m,
    `- **Current Stage**: ${slug}`,
  );
  // Flip the target's checkbox to in-flight [-] (matches [ ]/[x]/[-]/[S]/etc.).
  sedReplaceInFile(
    state,
    new RegExp(`^- \\[.\\] ${slug} — EXECUTE`, "m"),
    `- [-] ${slug} — EXECUTE`,
  );
  const env = (() => {
    const e = { ...process.env };
    delete e.AWS_AIDLC_DEFAULT_SCOPE;
    return e;
  })();
  let res = spawnSync(BUN, [orch, "next", "--project-dir", proj], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  let dir: RunStageDirective;
  for (;;) {
    const out = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    try {
      dir = JSON.parse((res.stdout ?? "").trim());
    } catch {
      throw new Error(
        `emitFor(${fixture}, ${slug}) did not emit parseable JSON. status=${res.status}\n${out}`,
      );
    }
    if (dir.kind !== "load-steering") break;
    expect(dir.receipt).toBeString();
    res = spawnSync(
      BUN,
      [orch, "continue", dir.receipt ?? "", "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
  }
  // Sanity: the vehicle must land a run-stage for the target (else the path
  // arrays below assert against the wrong directive kind — fail loudly).
  expect(dir.kind, JSON.stringify(dir)).toBe("run-stage");
  expect(dir.stage).toBe(slug);
  return { directive: dir, projectDir: proj };
}

function emitFor(
  fixture: string,
  slug: string,
  seedArtifacts?: (proj: string) => void,
): RunStageDirective {
  return emitForWithProject(fixture, slug, seedArtifacts).directive;
}

// The union of a directive's PRESENT and ABSENT consume paths. This suite
// asserts path RESOLUTION (which producer dir a consume is keyed under), which
// is orthogonal to the presence split: the bare fixtures seed only
// aidlc-state.md, so every consumed artifact is absent on disk and lands in
// consumes_absent. Resolution assertions run over the union; the split's own
// contract (present vs absent membership) is asserted separately below.
function allConsumePaths(dir: RunStageDirective): string[] {
  return [...dir.consumes, ...(dir.consumes_absent ?? []).map((e) => e.path)];
}

function rewriteIntentRepos(proj: string, repos: string[]): void {
  const registry = join(
    proj,
    "aidlc",
    "spaces",
    DEFAULT_SPACE,
    "intents",
    "intents.json",
  );
  const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<
    Record<string, unknown>
  >;
  rows[0].repos = repos;
  writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
}

// ============================================================================
// Brownfield domain-design — produces resolve under the stage's own dir;
// the conditional_on:brownfield consumes are PRESENT and keyed on their
// producer (reverse-engineering), not on domain-design. (.sh tests 1-5)
// ============================================================================
describe("t116 brownfield domain-design (migrated from t116-directive-path-resolution.sh, plan 13)", () => {
  let BF: RunStageDirective;
  beforeAll(() => {
    // Seed every consumed artifact on disk so the RESOLUTION assertions below
    // observe all five paths in `consumes`. The presence SPLIT (absent
    // required → consumes_absent, absent optional → dropped) is asserted by
    // its own describe block below; this block tests WHERE paths resolve, so
    // all inputs are made present. The two RE artifacts live in the
    // space-level codekb keyed by repo name = basename(projectDir) (the
    // no-recorded-repos default).
    BF = emitFor("state-brownfield-feature.md", "domain-design", (proj) => {
      const rels = [
        `${RP}/inception/requirements-analysis/requirements.md`,
        `${RP}/inception/user-stories/stories.md`,
        `${RP}/inception/practices-discovery/team-practices.md`,
        `aidlc/spaces/${DEFAULT_SPACE}/codekb/${basename(proj)}/architecture.md`,
        `aidlc/spaces/${DEFAULT_SPACE}/codekb/${basename(proj)}/component-inventory.md`,
      ];
      for (const rel of rels) {
        const abs = join(proj, ...rel.split("/"));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, "# seeded\n", "utf-8");
      }
    });
  });

  // .sh test 1: a bare produces name resolves to the canonical non-per-unit path.
  // STRONGER: assert the exact path is a member, not a substring of stdout.
  test("1: brownfield produces 'components' → inception/domain-design/components.md", () => {
    expect(BF.produces).toContain(
      `${RP}/inception/domain-design/components.md`,
    );
  });

  // domain-design's produces (components + decisions) all resolve under its own dir.
  test("2: brownfield produces resolve under the stage's own inception/domain-design/ dir", () => {
    expect(BF.produces.every((p) => p.startsWith(`${RP}/inception/domain-design/`))).toBe(true);
  });

  // domain-design produces three artifacts: the consolidated component catalogue
  // `components` → inception/domain-design/components.md, the retained ADR log
  // `decisions` → inception/domain-design/decisions.md, and the traceability
  // coverage table `traceability` → inception/domain-design/traceability.json.
  test("3: brownfield resolves domain-design produces to components.md + decisions.md + traceability.json", () => {
    expect(BF.produces).toEqual([
      `${RP}/inception/domain-design/components.md`,
      `${RP}/inception/domain-design/decisions.md`,
      `${RP}/inception/domain-design/traceability.json`,
    ]);
    expect(BF.produces.length).toBe(3);
  });

  // .sh test 4: conditional_on:brownfield consume 'architecture' is PRESENT for a
  // Brownfield project and — because reverse-engineering is its PRODUCER and RE
  // is a codekb stage — resolves under the SPACE-LEVEL codekb store
  // (`aidlc/spaces/<space>/codekb/<repo>/architecture.md`), NOT the per-intent
  // record dir and NOT the consuming domain-design dir (the isCodekb
  // resolver branch, codekb-determinism placement fix).
  test("4: brownfield consume 'architecture' → space-level codekb/<repo>/architecture.md (codekb-keyed)", () => {
    const paths = allConsumePaths(BF);
    const hit = paths.find(
      (p) => p.startsWith(CODEKB_PREFIX) && p.endsWith("/architecture.md"),
    );
    expect(hit, `no codekb-resolved architecture.md in ${JSON.stringify(paths)}`).toBeDefined();
    // It must NOT carry the old record-dir RE tail.
    expect(paths).not.toContain(`${RP}/inception/reverse-engineering/architecture.md`);
  });

  // .sh test 5: the second conditional_on:brownfield consume 'component-inventory'
  // is PRESENT for Brownfield and ALSO resolves under the space-level codekb store.
  test("5: brownfield consume 'component-inventory' → space-level codekb/<repo>/component-inventory.md", () => {
    const paths = allConsumePaths(BF);
    const hit = paths.find(
      (p) => p.startsWith(CODEKB_PREFIX) && p.endsWith("/component-inventory.md"),
    );
    expect(hit, `no codekb-resolved component-inventory.md in ${JSON.stringify(paths)}`).toBeDefined();
    expect(paths).not.toContain(`${RP}/inception/reverse-engineering/component-inventory.md`);
  });

  // .sh test 12: the NON-conditional required consume 'requirements' also resolves
  // under its producer (requirements-analysis), proving producer-keying applies to
  // every consume, not just the conditional ones.
  test("12: consume 'requirements' → requirements-analysis/requirements.md (producer-keyed, not conditional)", () => {
    expect(allConsumePaths(BF)).toContain(
      `${RP}/inception/requirements-analysis/requirements.md`,
    );
  });

  // .sh test 13: a consume resolves to a DIFFERENT stage's dir than the consuming
  // stage. Every brownfield consume of domain-design is produced by some
  // OTHER stage, so NONE may resolve under domain-design's own dir. STRONGER
  // than the .sh's single assert_not_contains: assert the invariant over EVERY
  // consume entry, not the raw joined string.
  test("13: no domain-design consume resolves under its own dir — each lives under its producer", () => {
    const selfKeyed = allConsumePaths(BF).filter((p) =>
      p.startsWith(`${RP}/inception/domain-design/`),
    );
    expect(selfKeyed).toEqual([]);
  });
});

// ============================================================================
// Greenfield domain-design — the brownfield-conditional consumes DROP;
// non-conditional produces still resolve (the filter is consumes-only). (.sh 6-8)
// ============================================================================
describe("t116 greenfield domain-design — conditional_on drop", () => {
  let GF: RunStageDirective;
  beforeAll(() => {
    GF = emitFor("state-construction.md", "domain-design");
  });

  // .sh test 6: 'architecture' (conditional_on:brownfield) is DROPPED for greenfield.
  // STRONGER: assert NO consume path contains architecture.md (over the array).
  test("6: greenfield drops conditional_on:brownfield consume 'architecture'", () => {
    expect(allConsumePaths(GF).some((p) => p.includes("architecture.md"))).toBe(false);
  });

  // .sh test 7: 'component-inventory' (conditional_on:brownfield) is DROPPED for greenfield.
  test("7: greenfield drops conditional_on:brownfield consume 'component-inventory'", () => {
    expect(allConsumePaths(GF).some((p) => p.includes("component-inventory.md"))).toBe(
      false,
    );
  });

  // .sh test 8: a non-conditional produces name still resolves for greenfield —
  // the filter only touches conditional_on consumes-entries, not produces.
  test("8: greenfield produces 'components' still resolves (filter is consumes-only)", () => {
    expect(GF.produces).toContain(
      `${RP}/inception/domain-design/components.md`,
    );
  });
});

// ============================================================================
// Per-unit Construction stages (for_each: unit-of-work) inject {unit-name}.
// (.sh tests 9-11)
// ============================================================================
describe("t116 per-unit {unit-name} injection", () => {
  let FD: RunStageDirective;
  let CG: RunStageDirective;
  let AD: RunStageDirective;
  beforeAll(() => {
    FD = emitFor("state-construction.md", "functional-design");
    CG = emitFor("state-construction.md", "code-generation");
    // domain-design here is only used for the test-11 negative; greenfield
    // fixture so it EXECUTEs and is non-per-unit (inception phase).
    AD = emitFor("state-construction.md", "domain-design");
  });

  test("Code Generation owes Plan Approval but no summary confirmation in a summary-on scope", () => {
    expect(CG.ceremony?.summary_confirmation).toBe("off");
    expect(CG.ceremony?.plan_approval).toBe("on");
    expect(CG.ceremony_note).toContain("skip the stage file's Consolidated Summary step");
    expect(CG.ceremony_note).not.toContain("is off");
    expect(CG.ceremony_note).not.toMatch(/summary confirmation/i);
    expect(CG.ceremony_note).not.toContain("confirm the summary of the answers");
    expect(CG.protocol_modules ?? []).not.toContain("summary");
  });

  test("a stage declaring summary confirmation retains its confirmation note", () => {
    expect(FD.ceremony?.summary_confirmation).toBe("on");
    expect(FD.ceremony_note).toContain("confirm the summary of the answers with the person");
    expect(FD.protocol_modules).toContain("summary");
  });

  // .sh test 9: functional-design (per-unit) resolves a produces name to the
  // per-unit shape construction/{unit-name}/functional-design/<name>.md.
  test("9: per-unit functional-design injects {unit-name}: construction/{unit-name}/functional-design/functional-spec.md", () => {
    expect(FD.produces).toContain(
      `${RP}/construction/{unit-name}/functional-design/functional-spec.md`,
    );
  });

  // .sh test 10: code-generation (per-unit) also resolves under
  // construction/{unit-name}/code-generation/. STRONGER: assert at least one
  // produces path begins with the per-unit code-generation prefix (the .sh
  // grepped the joined string for the prefix).
  test("10: per-unit code-generation resolves under construction/{unit-name}/code-generation/", () => {
    expect(
      CG.produces.some((p) =>
        p.startsWith(`${RP}/construction/{unit-name}/code-generation/`),
      ),
    ).toBe(true);
  });

  // .sh test 11 (negative): a non-per-unit stage (domain-design) does NOT
  // get the construction/{unit-name}/ prefix — its produces stay under inception/.
  // STRONGER: assert the invariant over EVERY produces entry.
  test("11: non-per-unit domain-design produces NEVER carry construction/{unit-name}/", () => {
    const perUnit = AD.produces.filter((p) =>
      p.includes("construction/{unit-name}/"),
    );
    expect(perUnit).toEqual([]);
  });

  // PR #711 finding (leandro #2 / apackeer #2): code-generation now DECLARES
  // `contract-summary` as an optional consume, so once the workflow-level
  // contract exists on disk the resolved directive must carry it — keyed under
  // the PRODUCER's dir (inception/contract-design/), NOT a per-unit
  // construction path. Seed the artifact so it lands in the PRESENT `consumes`
  // split (an absent optional whose producer is off this fixture's scope grid
  // is dropped by design — see test 14 — which is why presence is seeded here).
  test("12: per-unit code-generation resolves contract-summary under inception/contract-design/", () => {
    const { directive } = emitForWithProject(
      "state-construction.md",
      "code-generation",
      (proj) => {
        const p = join(
          proj,
          RP,
          "inception",
          "contract-design",
          "contract-summary.md",
        );
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, "# Contract Summary\n\n## Contracts\n\n(none)\n");
      },
    );
    expect(directive.consumes).toContain(
      `${RP}/inception/contract-design/contract-summary.md`,
    );
  });

  test("13: a fresh code-generation worker receives every approved Refined Mockups artifact", () => {
    const artifacts = [
      "mockups.md",
      "interaction-spec.md",
      "design-system-mapping.md",
      "accessibility-checklist.md",
    ];
    const { directive } = emitForWithProject(
      "state-construction.md",
      "code-generation",
      (proj) => {
        const dir = join(proj, RP, "inception", "refined-mockups");
        mkdirSync(dir, { recursive: true });
        for (const artifact of artifacts) writeFileSync(join(dir, artifact), `# ${artifact}\n`);
      },
    );
    for (const artifact of artifacts) {
      expect(directive.consumes).toContain(`${RP}/inception/refined-mockups/${artifact}`);
    }
  });

  test("13b: a code-generation worker is pointed at the Unit's frontend-components.md", () => {
    const { directive } = emitForWithProject("state-construction.md", "code-generation");
    expect(allConsumePaths(directive)).toContain(
      `${RP}/construction/{unit-name}/functional-design/frontend-components.md`,
    );
  });

  test("14: brownfield Refined Mockups reads the code's UI inventory and writes its HTML preview", () => {
    const { directive, projectDir } = emitForWithProject(
      "state-brownfield-feature.md",
      "refined-mockups",
      (proj) => {
        const abs = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", basename(proj), "component-inventory.md");
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, "# Components\n\n## User Interface\n", "utf-8");
      },
    );
    expect(directive.consumes).toContain(`aidlc/spaces/${DEFAULT_SPACE}/codekb/${basename(projectDir)}/component-inventory.md`);
    expect(directive.produces).toContain(`${RP}/inception/refined-mockups/mockups-preview.html`);
  });
});

// ============================================================================
// consumes presence split — the directive's `consumes` carries only inputs
// that EXIST on disk; declared-but-missing inputs move to `consumes_absent`
// with an `expected` annotation (producer off the scope path = true, producer
// on the path but file missing = false). Paths still carrying the {unit-name}
// placeholder are exempt from the split (existence unknowable pre-Bolt).
// ============================================================================
describe("t116 consumes presence split (consumes_absent)", () => {
  // domain-design (brownfield feature) declares ONE required consume
  // (requirements) and four optional ones (stories, team-practices, and the
  // two brownfield-conditional RE artifacts). Seeding team-practices while
  // leaving the rest unseeded exercises all three split outcomes at once:
  // present-optional → consumes, absent-required → consumes_absent, and
  // absent-optional → dropped from the directive entirely.
  test("14: present optional stays in consumes; absent required lands in consumes_absent; absent optional is dropped", () => {
    const teamPracticesRel = `${RP}/inception/practices-discovery/team-practices.md`;
    const reqRel = `${RP}/inception/requirements-analysis/requirements.md`;
    const dir = emitFor(
      "state-brownfield-feature.md",
      "domain-design",
      (proj) => {
        const abs = join(proj, ...teamPracticesRel.split("/"));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, "# Team Practices\n\nseeded\n", "utf-8");
      },
    );
    // The seeded optional input is PRESENT.
    expect(dir.consumes).toContain(teamPracticesRel);
    // The unseeded REQUIRED input (requirements) is absent — and its
    // producer requirements-analysis is EXECUTE for feature scope, so it is
    // a should-have-existed gap: expected=false. (The optional consumes'
    // producers — user-stories, practices-discovery, reverse-engineering —
    // are also all on the feature path, but optional entries never reach
    // consumes_absent regardless.)
    const absent = dir.consumes_absent ?? [];
    expect(absent).toEqual([{ path: reqRel, expected: false }]);
    // The unseeded OPTIONAL inputs (stories + the two brownfield RE
    // artifacts) appear in NEITHER array — absent optional means dropped.
    const everywhere = [...dir.consumes, ...absent.map((e) => e.path)];
    expect(everywhere.some((p) => p.endsWith("/stories.md"))).toBe(false);
    expect(everywhere.some((p) => p.endsWith("/architecture.md"))).toBe(false);
  });

  test("15: with nothing seeded, consumes is empty and consumes_absent carries only the required consume", () => {
    const dir = emitFor("state-brownfield-feature.md", "domain-design");
    expect(dir.consumes).toEqual([]);
    expect(dir.consumes_absent).toEqual([
      {
        path: `${RP}/inception/requirements-analysis/requirements.md`,
        expected: false,
      },
    ]);
  });

  // nfr-requirements consumes functional-spec/rules, produced by
  // the PER-UNIT functional-design — with no Bolt context the resolved consume
  // paths keep the {unit-name} placeholder, so they must stay in `consumes`
  // (existence is unknowable), while the resolvable-but-unseeded requirements
  // consume still splits to consumes_absent.
  test("16: {unit-name}-placeholder consume paths are exempt from the split (stay in consumes)", () => {
    const dir = emitFor("state-construction.md", "nfr-requirements");
    const placeholder = dir.consumes.filter((p) =>
      p.includes("{unit-name}"),
    );
    expect(placeholder.length).toBeGreaterThan(0);
    const absentPlaceholder = (dir.consumes_absent ?? []).filter((e) =>
      e.path.includes("{unit-name}"),
    );
    expect(absentPlaceholder).toEqual([]);
    // The line that says which Units a path stands for is a run-once stage's.
    expect(dir).not.toHaveProperty("units_note");
    expect((dir.consumes_absent ?? []).map((e) => e.path)).toContain(
      `${RP}/inception/requirements-analysis/requirements.md`,
    );
  });

  test("17: multi-repo codekb consumes name each present artifact once, for every registered repo", () => {
    const repos = ["repo-a", "repo-b"];
    const dir = emitFor(
      "state-brownfield-feature.md",
      "domain-design",
      (proj) => {
        rewriteIntentRepos(proj, repos);
        const regular = [
          `${RP}/inception/requirements-analysis/requirements.md`,
          `${RP}/inception/user-stories/stories.md`,
          `${RP}/inception/practices-discovery/team-practices.md`,
        ];
        for (const rel of regular) {
          const abs = join(proj, ...rel.split("/"));
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, "# seeded\n", "utf-8");
        }
        for (const repo of repos) {
          for (const artifact of ["architecture", "component-inventory"]) {
            const abs = join(
              proj,
              "aidlc",
              "spaces",
              DEFAULT_SPACE,
              "codekb",
              repo,
              `${artifact}.md`,
            );
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, "# seeded\n", "utf-8");
          }
        }
      },
    );

    const codekb = allConsumePaths(dir).filter((path) => path.includes("/codekb/"));
    expect(codekb.sort()).toEqual([
      `aidlc/spaces/${DEFAULT_SPACE}/codekb/{repo}/architecture.md`,
      `aidlc/spaces/${DEFAULT_SPACE}/codekb/{repo}/component-inventory.md`,
    ]);
    expect(dir.consumes).toEqual(expect.arrayContaining(codekb));
  });

  test.each(["units-generation", "delivery-planning"])(
    "%s gets the existing code design when Domain Design is conditionally skipped",
    (slug) => {
      const { directive, projectDir } = emitForWithProject(
        "state-brownfield-feature.md",
        slug,
        (proj) => {
          sedReplaceInFile(
            seededStateFile(proj),
            "- [ ] domain-design — EXECUTE",
            "- [S] domain-design — EXECUTE",
          );
          cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
          const health = join(seededRecordDir(proj), ".aidlc-engine", "hooks-health");
          mkdirSync(health, { recursive: true });
          writeFileSync(join(health, "rebuild-stage-graph.last"), new Date().toISOString(), "utf-8");
          const audit = seededAuditShard(proj);
          mkdirSync(dirname(audit), { recursive: true });
          writeFileSync(audit, [
            "# AI-DLC Audit Log", "", "## Domain Design skipped",
            "**Timestamp**: 2025-08-20T10:00:00Z",
            "**Event**: STAGE_SKIPPED", "**Stage**: domain-design",
            "**Skip Kind**: conditional-runtime", "",
          ].join("\n"), "utf-8");
          for (const artifact of ["architecture", "component-inventory"]) {
            const path = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", basename(proj), `${artifact}.md`);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, "# Existing design\n", "utf-8");
          }
        },
      );
      expect(directive.consumes_absent).toContainEqual({
        path: `${RP}/inception/domain-design/components.md`,
        expected: true,
      });
      for (const artifact of ["architecture", "component-inventory"]) {
        expect(directive.consumes).toContain(
          `aidlc/spaces/${DEFAULT_SPACE}/codekb/${basename(projectDir)}/${artifact}.md`,
        );
      }
      // The stage file is the instruction delivered to the worker. Its fallback
      // must explain how to proceed with the code knowledge, not a missing file.
      const instruction = readFileSync(join(projectDir, directive.stage_file), "utf-8");
      expect(instruction).toContain("its catalogue is absent by design");
      expect(instruction).toContain("Read the architecture and component inventory if present");
      expect(instruction).toContain("Never invent the content of a missing artifact.");
    },
  );

  test.each(["units-generation", "delivery-planning"])(
    "%s retains a produced catalogue on a greenfield project without code knowledge",
    (slug) => {
      const catalogue = `${RP}/inception/domain-design/components.md`;
      const directive = emitFor("state-construction.md", slug, (proj) => {
        const path = join(proj, ...catalogue.split("/"));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, "# New design\n", "utf-8");
        const codekb = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", basename(proj));
        mkdirSync(codekb, { recursive: true });
        writeFileSync(join(codekb, "architecture.md"), "# Old design\n", "utf-8");
        writeFileSync(join(codekb, "component-inventory.md"), "# Old components\n", "utf-8");
      });
      expect(directive.consumes).toContain(catalogue);
      expect(allConsumePaths(directive).some((path) => path.includes("/codekb/"))).toBe(false);
    },
  );

  test("18: [S] without conditional-skip provenance does not make an on-path producer's absence expected", () => {
    const dir = emitFor("state-operation.md", "deployment-execution", (proj) => {
      sedReplaceInFile(
        seededStateFile(proj),
        "- [-] deployment-pipeline — EXECUTE",
        "- [S] deployment-pipeline — EXECUTE",
      );
    });
    const expectedByPath = new Map(
      (dir.consumes_absent ?? []).map((entry) => [
        basename(entry.path),
        entry.expected,
      ]),
    );

    expect(expectedByPath.get("cd-config.md")).toBe(false);
    expect(expectedByPath.get("deployment-strategy.md")).toBe(false);
    expect(expectedByPath.get("environment-inventory.md")).toBe(false);
    expect(expectedByPath.get("test-results.md")).toBe(false);
  });

  // "On the path" is this work's plan, not its scope's stock grid: the state's
  // EXECUTE/SKIP suffixes carry the stage changes made at creation (--skip /
  // --add) and by recompose. A producer the person left out of the plan owns
  // its absence (expected); one they put on it does not.
  test("19: a producer the plan skips makes its missing output expected, though the scope runs it", () => {
    const reqRel = `${RP}/inception/requirements-analysis/requirements.md`;
    const dir = emitFor("state-brownfield-feature.md", "domain-design", (proj) => {
      sedReplaceInFile(
        seededStateFile(proj),
        /^- \[.\] requirements-analysis — EXECUTE/m,
        "- [ ] requirements-analysis — SKIP",
      );
    });
    expect(dir.consumes_absent).toEqual([{ path: reqRel, expected: true }]);
  });

  test("20: a producer the plan adds makes its missing output a real gap, though the scope skips it", () => {
    // poc skips units-generation; this plan runs it (its suffix says EXECUTE),
    // so the unit-of-work code-generation needs should have been written.
    const dir = emitFor("state-construction.md", "code-generation", (proj) => {
      sedReplaceInFile(seededStateFile(proj), /^- \*\*Scope\*\*: feature$/m, "- **Scope**: poc");
    });
    const units = (dir.consumes_absent ?? []).find((entry) => basename(entry.path) === "unit-of-work.md");
    expect(units).toEqual({ path: `${RP}/inception/units-generation/unit-of-work.md`, expected: false });
  });
});

describe("t116 inline context roster", () => {
  test("17: inline directives enumerate lead, every support, shipped knowledge, and active-space knowledge", () => {
    const customPaths = [
      `aidlc/spaces/${DEFAULT_SPACE}/knowledge/aidlc-shared/team-context.md`,
      `aidlc/spaces/${DEFAULT_SPACE}/knowledge/aidlc-architect-agent/architecture-context.md`,
      `aidlc/spaces/${DEFAULT_SPACE}/knowledge/aidlc-aws-platform-agent/platform-context.md`,
      `aidlc/spaces/${DEFAULT_SPACE}/knowledge/aidlc-design-agent/design-context.md`,
    ];
    const { directive, projectDir } = emitForWithProject(
      "state-construction.md",
      "domain-design",
      (proj) => {
        cpSync(AIDLC_MEMORY_SRC, join(proj, "aidlc"), { recursive: true });
        // feature ships collaborators off; this case asserts the full inline
        // roster, so pin the switch on for the directive it builds.
        const sp = seededStateFile(proj);
        writeFileSync(sp, `${readFileSync(sp, "utf-8")}- **Collaborators**: on (set by you)\n`);
        for (const relative of customPaths) {
          const absolute = join(proj, ...relative.split("/"));
          mkdirSync(dirname(absolute), { recursive: true });
          writeFileSync(absolute, "# Custom knowledge\n", "utf-8");
        }
      },
    );

    expect(directive.mode).toBe("inline");
    expect(directive.lead_agent).toBe("aidlc-architect-agent");
    expect(directive.support_agents).toEqual([
      "aidlc-aws-platform-agent",
      "aidlc-design-agent",
    ]);
    expect(directive.rules_in_context).toEqual([
      agentRulesLabel(".claude"),
      `aidlc/spaces/${DEFAULT_SPACE}/memory/org.md`,
      `aidlc/spaces/${DEFAULT_SPACE}/memory/phases/inception.md`,
    ]);
    // Each memory path names a file of the project; AI-DLC's own rules name a
    // section of the installed stage protocol, which this fixture runs from dist.
    for (const path of directive.rules_in_context.slice(1)) {
      expect(existsSync(join(projectDir, ...path.split("/"))), path).toBe(true);
    }
    // The step carries the lead's persona; the supports' personas are listed.
    expect(directive.lead_persona?.path).toBe(`.claude/agents/${directive.lead_agent}.md`);
    expect(directive.inline_context_paths).not.toContain(`.claude/agents/${directive.lead_agent}.md`);
    for (const agent of [
      directive.lead_agent,
      ...directive.support_agents,
    ]) {
      if (agent !== directive.lead_agent) {
        expect(directive.inline_context_paths).toContain(
          `.claude/agents/${agent}.md`,
        );
      }
      expect(
        directive.inline_context_paths.some((path) =>
          path.startsWith(`.claude/knowledge/${agent}/`)
        ),
        `missing shipped knowledge for ${agent}`,
      ).toBe(true);
    }
    expect(
      directive.inline_context_paths.some((path) =>
        path.startsWith(".claude/knowledge/aidlc-shared/")
      ),
    ).toBe(true);
    for (const path of customPaths) {
      expect(directive.inline_context_paths).toContain(path);
    }
    // The project's own knowledge comes right after the personas, before any
    // shipped knowledge, so it is read second and trimmed only after the
    // shipped knowledge.
    const roster: string[] = directive.inline_context_paths;
    const lastPersona = Math.max(...roster.map((path, i) => (path.startsWith(".claude/agents/") ? i : -1)));
    const firstShipped = roster.findIndex((path) => path.startsWith(".claude/knowledge/"));
    for (const path of customPaths) {
      expect(roster.indexOf(path), path).toBeGreaterThan(lastPersona);
      expect(roster.indexOf(path), path).toBeLessThan(firstShipped);
    }
    expect(new Set(directive.inline_context_paths).size).toBe(
      directive.inline_context_paths.length,
    );
    for (const path of directive.inline_context_paths) {
      const root = path.startsWith(".claude/")
        ? join(REPO_ROOT, "dist", "claude")
        : projectDir;
      expect(existsSync(join(root, ...path.split("/"))), path).toBe(true);
    }
  });

  test("18: mob directives carry lead-only inline context", () => {
    const directive = emitFor("state-construction.md", "user-stories");
    expect(directive.mode).toBe("mob");
    expect(directive.lead_agent).toBe("aidlc-product-agent");
    expect(directive.lead_persona?.path).toBe(".claude/agents/aidlc-product-agent.md");
    expect(directive.inline_context_paths).not.toContain(
      ".claude/agents/aidlc-product-agent.md",
    );
    expect(
      directive.inline_context_paths.some((path) =>
        path.startsWith(".claude/knowledge/aidlc-product-agent/")
      ),
    ).toBe(true);
    for (const support of directive.support_agents) {
      expect(directive.inline_context_paths).not.toContain(
        `.claude/agents/${support}.md`,
      );
      expect(
        directive.inline_context_paths.some((path) =>
          path.startsWith(`.claude/knowledge/${support}/`)
        ),
      ).toBe(false);
    }
  });

  test("18b: a mob stage's lead gets its persona in the step and reads its project knowledge first", () => {
    const own = `aidlc/spaces/${DEFAULT_SPACE}/knowledge/aidlc-product-agent/stories-conventions.md`;
    const { directive } = emitForWithProject("state-construction.md", "user-stories", (proj) => {
      const absolute = join(proj, ...own.split("/"));
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, "# Story conventions\n", "utf-8");
    });
    expect(directive.mode).toBe("mob");
    expect(directive.lead_persona?.path).toBe(".claude/agents/aidlc-product-agent.md");
    expect(directive.inline_context_paths[0]).toBe(own);
  });

  // Kiro IDE's lead gets the persona copy without the tool permissions, in the
  // step, and reads the team's knowledge first.
  test("18c: on Kiro IDE a mob lead gets its persona copy in the step, then reads its project knowledge", () => {
    const own = `aidlc/spaces/${DEFAULT_SPACE}/knowledge/aidlc-product-agent/stories-conventions.md`;
    const { directive } = emitForWithProject("state-construction.md", "user-stories", (proj) => {
      const absolute = join(proj, ...own.split("/"));
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, "# Story conventions\n", "utf-8");
    }, join(REPO_ROOT, "dist", "kiro-ide", ".kiro", "tools", "aidlc-orchestrate.ts"));
    expect(directive.mode).toBe("mob");
    expect(directive.lead_persona?.path).toBe(".kiro/aidlc-common/personas/aidlc-product-agent.md");
    expect(directive.inline_context_paths[0]).toBe(own);
  });

  test("19: fully-dispatched modes carry no inline context; the code plan step is the conductor's own, with nothing to read", () => {
    // Reverse Engineering is dispatched end to end (pipeline): nothing is read inline.
    const dispatched = emitFor("state-brownfield-feature.md", "reverse-engineering");
    expect(dispatched.mode).toBe("pipeline");
    expect(dispatched.inline_context_paths).toEqual([]);
    // Code Generation's graph mode is subagent, but the step before the person's
    // approval is the conductor's own plan: it says inline, and its context list
    // stays as the dispatched node built it, so nothing new is read.
    const planning = emitFor("state-construction.md", "code-generation");
    expect(planning.mode).toBe("inline");
    expect(planning.inline_context_paths).toEqual([]);
  });
});

// ============================================================================
// A stage that runs once, in work with Units: each document a per-Unit stage
// wrote is named once, and units_note says which Units have it. The step goes by
// the files on disk and never asks a Unit's kind; the lists here, written out by
// hand, are what a service and a user interface get from the design stages.
// ============================================================================
describe("t116 a stage that runs once names each Unit's documents once (units_note)", () => {
  type Step = RunStageDirective & { units_note?: string };
  type PlannedUnit = { name: string; kind: string; after?: string[]; files: string[] };

  // What each stage is handed of the per-Unit stages, in the step's own order.
  const DEPLOYMENT_UI = [
    "infrastructure-design/infrastructure-specification.md",
    "infrastructure-design/cicd-pipeline.md",
    "infrastructure-design/monitoring-design.md",
    "nfr-design/performance-design.md",
    "nfr-design/security-design.md",
    "nfr-design/logical-components.md",
  ];
  const DEPLOYMENT_SERVICE_ONLY = [
    "nfr-design/scalability-design.md",
    "nfr-design/reliability-design.md",
    "nfr-design/observability-design.md",
  ];
  const DEPLOYMENT_SERVICE = [...DEPLOYMENT_UI, ...DEPLOYMENT_SERVICE_ONLY];
  const PERFORMANCE_UI = [
    "nfr-requirements/performance-requirements.md",
    "nfr-design/performance-design.md",
    "nfr-requirements/security-requirements.md",
    "nfr-requirements/tech-stack-decisions.md",
    "nfr-design/security-design.md",
    "nfr-design/logical-components.md",
  ];
  const PERFORMANCE_SERVICE = [
    ...PERFORMANCE_UI,
    "nfr-requirements/scalability-requirements.md",
    "nfr-requirements/reliability-requirements.md",
    "nfr-requirements/observability-requirements.md",
    "nfr-design/scalability-design.md",
    "nfr-design/reliability-design.md",
    "nfr-design/observability-design.md",
  ];

  function stepFor(slug: string, units: PlannedUnit[], plan = true): Step {
    return emitFor("state-operation.md", slug, (proj) => {
      const write = (rel: string, text: string) => {
        const abs = join(proj, ...`${RP}/${rel}`.split("/"));
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text, "utf-8");
      };
      if (plan) {
        write("inception/units-generation/unit-of-work-dependency.md", [
          "# Unit Dependencies", "", "```yaml", "units:",
          ...units.flatMap(({ name, kind, after }) => [
            `  - name: ${name}`, `    kind: ${kind}`, `    depends_on: [${(after ?? []).join(", ")}]`,
          ]),
          "```", "",
        ].join("\n"));
      }
      for (const { name, files } of units) {
        for (const file of files) write(`construction/${name}/${file}`, "# seeded\n");
      }
    });
  }
  const perUnit = (step: Step) => step.consumes.filter((path) => path.includes("/construction/"));
  const once = (files: string[]) => files.map((file) => `${RP}/construction/{unit-name}/${file}`);

  test("20: a service and a user interface: each of the nine documents once, and each file only where the Unit has it", () => {
    const step = stepFor("deployment-pipeline", [
      { name: "orders", kind: "service", files: DEPLOYMENT_SERVICE },
      { name: "web", kind: "ui", files: DEPLOYMENT_UI },
    ]);
    expect(perUnit(step).sort()).toEqual(once(DEPLOYMENT_SERVICE).sort());
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit that has it: orders has all of them; " +
        "web has infrastructure-specification.md, cicd-pipeline.md, monitoring-design.md, " +
        "performance-design.md, security-design.md and logical-components.md.",
    );
  });

  test("21: the same two Units where required inputs are among the documents only the service has", () => {
    const step = stepFor("performance-validation", [
      { name: "orders", kind: "service", files: PERFORMANCE_SERVICE },
      { name: "web", kind: "ui", files: PERFORMANCE_UI },
    ]);
    expect(perUnit(step).sort()).toEqual(once(PERFORMANCE_SERVICE).sort());
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit that has it: orders has all of them; " +
        "web has performance-requirements.md, performance-design.md, security-requirements.md, " +
        "tech-stack-decisions.md, security-design.md and logical-components.md.",
    );
  });

  test("22: Units with the same documents are named together; a Unit that has none is said to have none, whatever its kind", () => {
    const step = stepFor("deployment-pipeline", [
      { name: "orders", kind: "service", files: DEPLOYMENT_SERVICE },
      { name: "web", kind: "ui", files: DEPLOYMENT_UI },
      { name: "payments", kind: "service", files: DEPLOYMENT_SERVICE },
      { name: "admin", kind: "ui", files: DEPLOYMENT_UI },
      { name: "docs", kind: "service", after: ["orders"], files: [] },
    ]);
    expect(perUnit(step).sort()).toEqual(once(DEPLOYMENT_SERVICE).sort());
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit that has it: " +
        "admin and web have infrastructure-specification.md, cicd-pipeline.md, monitoring-design.md, " +
        "performance-design.md, security-design.md and logical-components.md; " +
        "orders and payments have all of them; docs has none of them.",
    );
  });

  test("23: Units that all have every document are only named", () => {
    const step = stepFor("deployment-pipeline", [
      { name: "orders", kind: "service", files: DEPLOYMENT_SERVICE },
      { name: "payments", kind: "service", files: DEPLOYMENT_SERVICE },
    ]);
    expect(perUnit(step).sort()).toEqual(once(DEPLOYMENT_SERVICE).sort());
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit this work covers: orders and payments.",
    );
  });

  test("24: a document no Unit has is not in the step, and the line does not speak of it", () => {
    const step = stepFor("deployment-pipeline", [
      { name: "admin", kind: "ui", files: DEPLOYMENT_UI },
      { name: "web", kind: "ui", files: DEPLOYMENT_UI },
    ]);
    expect(perUnit(step).sort()).toEqual(once(DEPLOYMENT_UI).sort());
    expect((step.consumes_absent ?? []).filter((entry) => entry.path.includes("/construction/{unit-name}/"))).toEqual([]);
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit this work covers: admin and web.",
    );
    const undesigned = stepFor("deployment-pipeline", [
      { name: "orders", kind: "service", files: [] },
      { name: "web", kind: "ui", files: [] },
    ]);
    expect(perUnit(undesigned)).toEqual([]);
    expect(undesigned).not.toHaveProperty("units_note");
  });

  test("25: a required document no Unit has leaves the step too, and is not told as absent", () => {
    // Scalability's two documents are required inputs of this stage and a service's alone.
    const step = stepFor("performance-validation", [
      { name: "admin", kind: "ui", files: PERFORMANCE_UI },
      { name: "web", kind: "ui", files: PERFORMANCE_UI },
    ]);
    expect(perUnit(step).sort()).toEqual(once(PERFORMANCE_UI).sort());
    expect((step.consumes_absent ?? []).filter((entry) => entry.path.includes("/scalability-"))).toEqual([]);
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit this work covers: admin and web.",
    );
  });

  test("26: one Unit is named alone; with no Unit plan the paths stand without a line", () => {
    const orders = { name: "orders", kind: "service", files: DEPLOYMENT_SERVICE };
    expect(stepFor("deployment-pipeline", [orders]).units_note).toBe(
      "Each path with {unit-name} is one file per Unit this work covers: orders.",
    );
    const unplanned = stepFor("deployment-pipeline", [orders], false);
    expect(perUnit(unplanned).sort()).toEqual(once(DEPLOYMENT_SERVICE).sort());
    expect(unplanned).not.toHaveProperty("units_note");
  });

  test("27: Build and Test, whose inputs come from Code Generation, gets the line too", () => {
    const files = [
      "code-generation/code-generation-plan.md",
      "code-generation/unit-test-instructions.md",
      "code-generation/code-summary.md",
    ];
    const step = stepFor("build-and-test", [
      { name: "orders", kind: "service", files },
      { name: "web", kind: "ui", files },
    ]);
    expect(perUnit(step).sort()).toEqual(once(files).sort());
    expect(step.units_note).toBe(
      "Each path with {unit-name} is one file per Unit this work covers: orders and web.",
    );
  });
});
