// covers: function:artifactFilename, stage:construction/functional-design

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  artifactFilename,
  parseStageFrontmatter,
  producesArtifactFile,
  writeRecordedSourceCheckouts,
} from "../../core/tools/aidlc-lib.ts";
import {
  cleanupTestProject,
  createTestProject,
  seededRecordDir,
  seededStateFile,
  seedWorkspaceShell,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SCRIPT = join(import.meta.dir, "../../core/tools/aidlc-sensor-traceability.ts");
const STAGE_GRAPH = join(import.meta.dir, "../../dist/claude/.claude/tools/data/stage-graph.json");
const STAGES = join(import.meta.dir, "../../core/aidlc-common/stages");
const projects: string[] = [];

interface SensorResult {
  pass: boolean;
  gaps: string[];
  orphans: string[];
  missing_from_table: string[];
  missing_from_upstream_ids: string[];
  invalid_entries: string[];
  invalid_targets: string[];
  findings_count: number;
  reason?: string;
}

function project(): string {
  const proj = createTestProject();
  projects.push(proj);
  mkdirSync(join(seededStateFile(proj), ".."), { recursive: true });
  writeFileSync(seededStateFile(proj), "# State\n");
  return proj;
}

afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop()!);
});

function write(proj: string, relative: string, content: string): string {
  const path = join(seededRecordDir(proj), ...relative.split("/"));
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function trace(
  proj: string,
  relative: string,
  value: unknown,
  raw = false,
): string {
  return write(proj, relative, raw ? String(value) : `${JSON.stringify(value, null, 2)}\n`);
}

interface RecordedId {
  id: string;
  kind: "functional" | "non-functional";
  of?: string;
}

// Requirements Analysis' own record of the IDs it wrote, as the stage writes it.
function record(proj: string, ids: RecordedId[]): string {
  return trace(proj, "inception/requirements-analysis/traceability.json", { stage: "requirements-analysis", ids });
}

// A fixture's requirements.md and the record its stage keeps beside it: the
// IDs the fixture text spells, FRs first, each sub-requirement `of` its
// requirement. The fixture is read here, not by the sensor.
function writeRequirements(proj: string, content: string): string {
  const ids = [...new Set(content.match(/\b(?:NFR|FR)\d+(?:\.\d+)?\b/g) ?? [])];
  const entries = ids.map((id): RecordedId => {
    const parent = /^((?:FR|NFR)\d+)\.\d+$/.exec(id)?.[1];
    return {
      id,
      kind: id.startsWith("NFR") ? "non-functional" : "functional",
      ...(parent !== undefined && ids.includes(parent) ? { of: parent } : {}),
    };
  });
  record(proj, [
    ...entries.filter((entry) => entry.kind === "functional"),
    ...entries.filter((entry) => entry.kind === "non-functional"),
  ]);
  return write(proj, "inception/requirements-analysis/requirements.md", content);
}

function run(
  proj: string,
  stage: string,
  outputPath: string,
  windowsPath = false,
): { status: number | null; result: SensorResult; stdout: string; stderr: string } {
  const argPath = windowsPath ? outputPath.replace(/\//g, "\\") : outputPath;
  const spawned = spawnSync("bun", [SCRIPT, "--stage", stage, "--output-path", argPath], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: proj,
    env: { ...process.env, AIDLC_PROJECT_DIR: proj, AIDLC_STAGE_GRAPH: STAGE_GRAPH },
  });
  const stdout = spawned.stdout ?? "";
  expect(stdout.trim().split(/\r?\n/)).toHaveLength(1);
  return {
    status: spawned.status,
    result: JSON.parse(stdout) as SensorResult,
    stdout,
    stderr: spawned.stderr ?? "",
  };
}

function seedUserStories(proj: string): void {
  writeRequirements(proj, [
    "# Requirements",
    "",
    "## Functional",
    "- FR1 Login",
    "- FR2 Recovery",
    "",
    "## Non-functional",
    "- NFR1 Security",
  ].join("\n"));
  write(proj, "inception/user-stories/stories.md", [
    "# Stories",
    "",
    "## US1.1 Login",
    "- AC1.1.1 accepts valid credentials",
    "- AC1.1.2 rejects invalid credentials",
    "",
    "## US1.2 Recovery",
    "- AC1.2.1 sends a reset link",
  ].join("\n"));
}

function seedUnits(proj: string): void {
  write(proj, "inception/units-generation/unit-of-work.md", [
    "# Units",
    "",
    "| Unit ID | Directory | Purpose |",
    "|---|---|---|",
    "| U1 | u1-auth | Authentication |",
    "| U2 | u2-profile | Profiles |",
  ].join("\n"));
  write(proj, "inception/units-generation/unit-of-work-dependency.md", [
    "# Dependencies",
    "",
    "```yaml",
    "units:",
    "  - name: u1-auth",
    "    kind: service",
    "    depends_on: []",
    "  - name: u2-profile",
    "    kind: service",
    "    depends_on: [u1-auth]",
    "```",
  ].join("\n"));
  write(proj, "inception/units-generation/unit-of-work-story-map.md", [
    "# Story Map",
    "",
    "| Story | Unit ID | Directory |",
    "|---|---|---|",
    "| US1.1 | U1 | u1-auth |",
    "| US1.2 | U2 | u2-profile |",
  ].join("\n"));
}

describe("t281 traceability artifact contract", () => {
  test("all emitting stages declare traceability.json as a required artifact", () => {
    const emitting = [
      ["inception", "user-stories"],
      ["inception", "domain-design"],
      ["inception", "units-generation"],
      ["construction", "functional-design"],
      ["construction", "nfr-requirements"],
      ["construction", "nfr-design"],
      ["construction", "infrastructure-design"],
      ["construction", "code-generation"],
    ];
    expect(artifactFilename("traceability")).toBe("traceability.json");
    expect(
      producesArtifactFile(
        { slug: "user-stories", produces: ["traceability"] },
        "/project/record/inception/user-stories/traceability.json",
        new Set(),
      ),
    ).toBe(true);
    expect(
      producesArtifactFile(
        { slug: "user-stories", produces: ["traceability"] },
        "/project/record/inception/user-stories/traceability.md",
        new Set(),
      ),
    ).toBe(false);
    for (const [phase, slug] of emitting) {
      const source = readFileSync(join(STAGES, phase, `${slug}.md`), "utf-8");
      expect(source.length).toBeGreaterThan(0);
      const frontmatter = parseStageFrontmatter(source);
      expect(frontmatter.produces).toContain("traceability");
      expect(frontmatter.sensors).toContain("traceability");
      expect(frontmatter.outputs).toContain("traceability.json");
    }
  });

  // #1086: the acceptance criteria functional-design traces are defined only in
  // stories.md. The stage declares it (optional: refactor and a skipped User
  // Stories leave it out), Step 1 reads it, the functional spec names it so the
  // stage's upstream check finds it cited, and the Sensors summary mirrors it.
  test("functional-design declares and reads stories.md, where the criteria it traces are defined", () => {
    const source = readFileSync(join(STAGES, "construction", "functional-design.md"), "utf-8").replace(/\r\n/g, "\n");
    const frontmatter = parseStageFrontmatter(source);
    const consumes = frontmatter.consumes as Array<{ artifact: string; required: boolean }>;
    expect(consumes).toContainEqual({ artifact: "stories", required: false });
    expect(String(frontmatter.inputs)).toContain("user-stories stories.md (if produced)");
    const body = source.replace(/^---\n[\s\S]*?\n---\n/, "");
    expect(body).toContain("`<record>/inception/user-stories/stories.md` (if it exists)");
    expect(body).toContain("When `stories.md` exists, name it beside the stories (`USx.y`) this Unit implements.");
    const targets = body.match(/^Upstream targets: (.+)\.$/m)?.[1].split(", ").map((slug) => slug.replaceAll("`", ""));
    expect(targets).toEqual(consumes.map((consume) => consume.artifact));
  });
});

describe("t281 runtime schema and status validation", () => {
  test("clean user-stories JSON passes with exactly one stdout JSON line", () => {
    const proj = project();
    seedUserStories(proj);
    const file = trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ["FR1", "FR2", "NFR1"],
      coverage: [
        { id: "FR1", status: "OK", target: "US1.1" },
        { id: "FR2", status: "OK", target: "US1.2" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    const out = run(proj, "user-stories", file);
    expect(out.status).toBe(0);
    expect(out.result.pass).toBe(true);
    expect(out.result.findings_count).toBe(0);
  });

  test("malformed JSON and wrong-shaped entries fail without crashing", () => {
    const proj = project();
    const malformed = trace(proj, "inception/user-stories/traceability.json", "{nope", true);
    let out = run(proj, "user-stories", malformed);
    expect(out.status).toBe(0);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain("invalid JSON");

    const wrong = trace(proj, "inception/user-stories/traceability.json", {
      upstream_ids: ["FR1"],
      coverage: [null],
    });
    out = run(proj, "user-stories", wrong);
    expect(out.status).toBe(0);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain("coverage[0]");
  });

  test("unknown statuses, reverse GAP, and OK without target are findings", () => {
    const proj = project();
    seedUserStories(proj);
    const file = trace(proj, "inception/user-stories/traceability.json", {
      upstream_ids: ["FR1", "FR2", "NFR1"],
      coverage: [
        { id: "FR1", status: "Covered", target: "US1.1" },
        { id: "FR2", status: "OK" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
      reverse: [{ id: "US9.9", status: "GAP" }],
    });
    const out = run(proj, "user-stories", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_entries.join("\n")).toContain("unknown status");
    expect(out.result.invalid_entries.join("\n")).toContain("status OK requires");
    expect(out.result.gaps).toContain("US9.9");
  });
});

describe("t281 upstream and target verification", () => {
  // Work begun before Requirements Analysis recorded its IDs, with no
  // requirements.md: the table's requirements are the ones it lists. A missing
  // stories.md still fails closed.
  test("with no Requirements Analysis record a table's requirements are taken as written; a missing stories.md fails closed", () => {
    const proj = project();
    const userStories = trace(proj, "inception/user-stories/traceability.json", {
      upstream_ids: ["FR1"],
      coverage: [{ id: "FR1", status: "OK", target: "US1.1" }],
    });
    let out = run(proj, "user-stories", userStories);
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.reason).toContain("stories.md");

    const domain = trace(proj, "inception/domain-design/traceability.json", {
      upstream_ids: ["FR1"],
      coverage: [{ id: "FR1", status: "OK", target: "AuthService" }],
    });
    out = run(proj, "domain-design", domain);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("user-stories verifies OK targets against stories.md", () => {
    const proj = project();
    seedUserStories(proj);
    const file = trace(proj, "inception/user-stories/traceability.json", {
      upstream_ids: ["FR1", "FR2", "NFR1"],
      coverage: [
        { id: "FR1", status: "OK", target: "US1.1" },
        { id: "FR2", status: "OK", target: "US9.9" },
        { id: "NFR1", status: "N/A", target: "not user-facing" },
      ],
    });
    const out = run(proj, "user-stories", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_targets).toContain("FR2: target US9.9 is absent from stories.md");
  });

  test("declared and extracted upstream sets are diffed both ways", () => {
    const proj = project();
    seedUserStories(proj);
    const file = trace(proj, "inception/user-stories/traceability.json", {
      upstream_ids: ["FR1", "NFR1", "FR9"],
      coverage: [
        { id: "FR1", status: "OK", target: "US1.1" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    const out = run(proj, "user-stories", file);
    expect(out.result.missing_from_table).toContain("FR9");
    expect(out.result.missing_from_upstream_ids).toContain("FR2");
  });

  test("units-generation derives Units and verifies every story-map join", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    const file = trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["US1.1", "US1.2"],
      coverage: [
        { id: "US1.1", status: "OK", target: "U1" },
        { id: "US1.2", status: "OK", target: "u2-profile" },
      ],
    });
    let out = run(proj, "units-generation", file);
    expect(out.result.pass).toBe(true);

    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Unit ID | Directory |",
      "|---|---|---|",
      "| US1.1 | U1 | u1-auth |",
    ].join("\n"));
    out = run(proj, "units-generation", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.gaps).toContain("US1.2");
  });

  // A story the team keeps out of every Unit (handled in a later phase) is
  // recorded as Deferred with its reason, and `none` on its story-map row.
  function seedKeptOutStory(proj: string, row: { status?: string; target?: string } | null): string {
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "inception/user-stories/stories.md", [
      "# Stories",
      "",
      "## US1.1 Login",
      "- AC1.1.1 accepts valid credentials",
      "",
      "## US1.2 Recovery",
      "- AC1.2.1 sends a reset link",
      "",
      "## US1.3 Audit export",
      "- AC1.3.1 exports the audit trail",
    ].join("\n"));
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Unit ID | Directory |",
      "|---|---|---|",
      "| US1.1 | U1 | u1-auth |",
      "| US1.2 | U2 | u2-profile |",
      "| US1.3 | none | none |",
    ].join("\n"));
    return trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: row === null ? ["US1.1", "US1.2"] : ["US1.1", "US1.2", "US1.3"],
      coverage: [
        { id: "US1.1", status: "OK", target: "U1" },
        { id: "US1.2", status: "OK", target: "u2-profile" },
        ...(row === null ? [] : [{ id: "US1.3", ...row }]),
      ],
    });
  }

  test("units-generation: a Deferred story with a reason, in no Unit, is settled", () => {
    const proj = project();
    const file = seedKeptOutStory(proj, { status: "Deferred", target: "handled in the Operation phase" });
    const out = run(proj, "units-generation", file);
    expect(out.result.gaps).toEqual([]);
    expect(out.result.invalid_targets).toEqual([]);
    expect(out.result.reason).toBeUndefined();
    expect(out.result.pass).toBe(true);
  });

  test("units-generation: a Deferred story with no reason is still reported", () => {
    const proj = project();
    const file = seedKeptOutStory(proj, { status: "Deferred", target: "" });
    const out = run(proj, "units-generation", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_entries).toContain("coverage:US1.3: status Deferred requires a non-empty target");
  });

  test("units-generation: a story in no Unit with no row, a GAP row, or an N/A row is still a gap", () => {
    const proj = project();
    let out = run(proj, "units-generation", seedKeptOutStory(proj, null));
    expect(out.result.pass).toBe(false);
    expect(out.result.gaps).toContain("US1.3");

    out = run(proj, "units-generation", seedKeptOutStory(proj, { status: "GAP" }));
    expect(out.result.pass).toBe(false);
    expect(out.result.gaps).toContain("US1.3");

    // N/A at this stage is where a hand-off to another Unit lands: it settles nothing.
    out = run(proj, "units-generation", seedKeptOutStory(proj, { status: "N/A", target: "built by U2 later" }));
    expect(out.result.pass).toBe(false);
    expect(out.result.gaps).toContain("US1.3");
  });

  // Units Generation writes Markdown, and an agent often sets IDs and
  // directories in inline code, several Units to a cell (#2488).
  test("story-map cells in inline code, several Units to a cell, still join", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Primary Unit | Participating Units |",
      "|---|---|---|",
      "| `US1.1` Sign in | `U1` / `u1-auth` | `U1` / `u1-auth`; `U2` / `u2-profile` |",
      "| `US1.2` Edit profile | `U2` / `u2-profile` | `U2` / `u2-profile` |",
    ].join("\n"));
    const file = trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["US1.1", "US1.2"],
      coverage: [
        { id: "US1.1", status: "OK", target: "U1" },
        { id: "US1.2", status: "OK", target: "u2-profile" },
      ],
    });
    const out = run(proj, "units-generation", file);
    expect(out.result.reason).toBeUndefined();
    expect(out.result.invalid_targets).toEqual([]);
    expect(out.result.pass).toBe(true);

    // u2-profile owns US1.2 and shares US1.1, which reaches it only through the
    // inline-code, several-Units cell: its Functional Design traces both.
    write(proj, "construction/u2-profile/functional-design/rules.md", "# Rules\n\n- BR1.1 Profile rules\n");
    const scoped = ["AC1.1.1", "AC1.1.2", "AC1.2.1"];
    const scopedFile = trace(proj, "construction/u2-profile/functional-design/traceability.json", {
      upstream_ids: scoped,
      coverage: scoped.map((id) => ({ id, status: "OK", target: "BR1.1" })),
    });
    const traced = run(proj, "functional-design", scopedFile);
    expect(traced.result.reason).toBeUndefined();
    expect(traced.result.pass).toBe(true);

    trace(proj, "construction/u2-profile/functional-design/traceability.json", {
      upstream_ids: ["AC1.1.2", "AC1.2.1"],
      coverage: ["AC1.1.2", "AC1.2.1"].map((id) => ({ id, status: "OK", target: "BR1.1" })),
    });
    const short = run(proj, "functional-design", scopedFile);
    expect(short.result.pass).toBe(false);
    expect(short.result.missing_from_upstream_ids).toEqual(["AC1.1.1"]);
  });

  // The stage guidance names each Unit's construction directory `u{n}-{description}`,
  // while the edge block names the Unit without that prefix (the engine names
  // construction/<unit>/ after the edge block). `U5`, `u5-identity-kyc` and
  // `identity-kyc` are one Unit to the sensor: by ID, by directory, or by name.
  test("U5, u5-identity-kyc and identity-kyc name the same Unit", () => {
    const proj = project();
    writeRequirements(proj, "# Requirements\n\n- FR1 Identity\n- NFR1 Security\n");
    write(proj, "inception/user-stories/stories.md", [
      "# Stories",
      "",
      "## US1.1 Verify identity",
      "- AC1.1.1 accepts a passport",
      "",
      "## US1.2 Open an account",
      "- AC1.2.1 creates the account",
    ].join("\n"));
    write(proj, "inception/units-generation/unit-of-work.md", [
      "# Units",
      "",
      "| Unit ID | Directory | Kind |",
      "|---|---|---|",
      "| U5 | u5-identity-kyc | service |",
      "| U6 | u6-accounts | service |",
    ].join("\n"));
    write(proj, "inception/units-generation/unit-of-work-dependency.md", [
      "# Dependencies",
      "",
      "```yaml",
      "units:",
      "  - name: identity-kyc",
      "    kind: service",
      "    depends_on: []",
      "  - name: accounts",
      "    kind: service",
      "    depends_on: [identity-kyc]",
      "```",
    ].join("\n"));
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Unit ID | Directory |",
      "|---|---|---|",
      "| US1.1 | U5 | u5-identity-kyc |",
      "| US1.2 | U6 | u6-accounts |",
    ].join("\n"));
    const file = trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["US1.1", "US1.2"],
      coverage: [
        { id: "US1.1", status: "OK", target: "U5" },
        { id: "US1.2", status: "OK", target: "u6-accounts" },
      ],
    });
    const units = run(proj, "units-generation", file);
    expect(units.result.invalid_targets).toEqual([]);
    expect(units.result.gaps).toEqual([]);
    expect(units.result.pass, units.result.reason).toBe(true);

    write(proj, "construction/identity-kyc/functional-design/rules.md", "# Rules\n\n- BR1.1 Passport must be valid\n");
    const design = trace(proj, "construction/identity-kyc/functional-design/traceability.json", {
      stage: "functional-design",
      unit: "identity-kyc",
      upstream_ids: ["AC1.1.1"],
      coverage: [{ id: "AC1.1.1", status: "OK", target: "BR1.1" }],
    });
    const out = run(proj, "functional-design", design);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  // When a scope skips user-stories the source ids fall back from US to FR
  // (stage prose: "otherwise enumerate every FR"), and the story map rows carry
  // FR ids. The assignment parse has to follow the same fallback, or every FR
  // is reported as a phantom gap even though each row maps it to a unit.
  // NFR rows are optional, but must join when present.
  test("units-generation joins FR rows when user-stories is skipped", () => {
    const proj = project();
    writeRequirements(proj, [
      "# Requirements",
      "",
      "## Functional",
      "- FR1 Login",
      "- FR2 Recovery",
      "",
      "## Non-functional",
      "- NFR1 Latency",
    ].join("\n"));
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Requirement | Unit ID | Directory |",
      "|---|---|---|",
      "| FR1 | U1 | u1-auth |",
      "| FR2 | U2 | u2-profile |",
      "| NFR1 | U2 | u2-profile |",
    ].join("\n"));
    const file = trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "U1" },
        { id: "FR2", status: "OK", target: "u2-profile" },
      ],
    });
    let out = run(proj, "units-generation", file);
    expect(out.result.pass).toBe(true);
    expect(out.result.gaps).toEqual([]);
    expect(out.result.missing_from_upstream_ids).toEqual([]);

    trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["FR1", "FR2", "NFR1"],
      coverage: [
        { id: "FR1", status: "OK", target: "U1" },
        { id: "FR2", status: "OK", target: "u2-profile" },
        { id: "NFR1", status: "OK", target: "U2" },
      ],
    });
    out = run(proj, "units-generation", file);
    expect(out.result.invalid_targets).toEqual([]);
    expect(out.result.pass).toBe(true);

    // Rows that map FR2 and NFR1 to the wrong unit are still broken joins.
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Requirement | Unit ID | Directory |",
      "|---|---|---|",
      "| FR1 | U1 | u1-auth |",
      "| FR2 | U1 | u1-auth |",
      "| NFR1 | U1 | u1-auth |",
    ].join("\n"));
    out = run(proj, "units-generation", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_targets).toContain(
      'FR2: target "u2-profile" is not mapped in unit-of-work-story-map.md',
    );
    expect(out.result.invalid_targets).toContain(
      'NFR1: target "U2" is not mapped in unit-of-work-story-map.md',
    );
  });
});

describe("t281 per-Unit scope, reverse derivation, and code targets", () => {
  test("functional-design joins Windows-style paths through Unit artifacts", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "construction/u1-auth/functional-design/rules.md", [
      "# Rules",
      "",
      "## Authentication",
      "- BR1.1 Validate credentials",
      "- BR1.2 Rate-limit failures",
    ].join("\n"));
    const file = trace(proj, "construction/u1-auth/functional-design/traceability.json", {
      stage: "functional-design",
      unit: "u1-auth",
      upstream_ids: ["AC1.1.1", "AC1.1.2"],
      coverage: [
        { id: "AC1.1.1", status: "OK", target: "BR1.1" },
        { id: "AC1.1.2", status: "OK", target: "BR1.2" },
      ],
    });
    const out = run(proj, "functional-design", file, true);
    expect(out.status).toBe(0);
    expect(out.result.pass).toBe(true);
  });

  test("functional-design verifies BR targets and derives unexplained orphans", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "construction/u1-auth/functional-design/rules.md", [
      "# Rules",
      "",
      "## Authentication",
      "- BR1.1 Validate credentials",
      "- BR1.2 Rate-limit failures",
    ].join("\n"));
    const file = trace(proj, "construction/u1-auth/functional-design/traceability.json", {
      upstream_ids: ["AC1.1.1", "AC1.1.2"],
      coverage: [
        { id: "AC1.1.1", status: "OK", target: "BR1.1" },
        { id: "AC1.1.2", status: "OK", target: "BR9.9" },
      ],
    });
    const out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_targets).toContain("AC1.1.2: target BR9.9 is absent from rules.md");
    expect(out.result.orphans).toContain("BR1.2");
  });

  test("per-Unit stages fail closed when the scoped upstream set is empty", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Unit ID | Directory |",
      "|---|---|---|",
      "| US1.2 | U2 | u2-profile |",
    ].join("\n"));
    write(proj, "construction/u1-auth/functional-design/rules.md", "# Rules\n\n## Auth\n- BR1.1 Rule\n");
    const file = trace(proj, "construction/u1-auth/functional-design/traceability.json", {
      upstream_ids: ["AC1.1.1"],
      coverage: [{ id: "AC1.1.1", status: "OK", target: "BR1.1" }],
    });
    const out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain('no stories in unit-of-work-story-map.md map to unit "u1-auth"');
  });

  // #1086: the story map assigns whole stories to Units, so a Unit traces every
  // criterion of each story mapped to it. A shared story's criterion another
  // Unit delivers is N/A with that reason; leaving it out, or giving N/A no
  // reason, is a finding.
  test("functional-design asks a Unit for every criterion of its stories, a shared story's included", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Unit ID | Directory |",
      "|---|---|---|",
      "| US1.1 | U1 | u1-auth |",
      "| US1.2 | U1 | u1-auth |",
      "| US1.2 | U2 | u2-profile |",
    ].join("\n"));
    write(proj, "construction/u1-auth/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n- BR1.2 Rate-limit failures\n");
    const own = [
      { id: "AC1.1.1", status: "OK", target: "BR1.1" },
      { id: "AC1.1.2", status: "OK", target: "BR1.2" },
    ];
    const table = (coverage: Array<{ id: string; status: string; target?: string }>) =>
      trace(proj, "construction/u1-auth/functional-design/traceability.json", {
        stage: "functional-design",
        unit: "u1-auth",
        upstream_ids: coverage.map((entry) => entry.id),
        coverage,
      });
    let out = run(proj, "functional-design", table([...own, { id: "AC1.2.1", status: "N/A", target: "delivered by u2-profile" }]));
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "functional-design", table(own));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["AC1.2.1"]);

    out = run(proj, "functional-design", table([...own, { id: "AC1.2.1", status: "N/A" }]));
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_entries).toEqual(["coverage:AC1.2.1: status N/A requires a non-empty target"]);
  });

  test("code-generation verifies workspace-relative target files", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    const source = join(proj, "src", "auth.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const auth = true;\n");
    const file = trace(proj, "construction/u1-auth/code-generation/traceability.json", {
      upstream_ids: ["AC1.1.1", "AC1.1.2"],
      coverage: [
        { id: "AC1.1.1", status: "OK", target: "src/auth.ts" },
        { id: "AC1.1.2", status: "OK", target: "src/missing.ts" },
      ],
    });
    const out = run(proj, "code-generation", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_targets).toContain("AC1.1.2: target file does not exist: src/missing.ts");
  });

  test("code-generation reaches a repo repos.json maps beside the workspace, by either spelling; a target elsewhere still escapes", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    const repo = mkdtempSync(join(tmpdir(), "aidlc-t281-payments-api-"));
    try {
      mkdirSync(join(repo, "src"), { recursive: true });
      writeFileSync(join(repo, "src", "refund.ts"), "export const refund = 1;\n");
      const path = relative(proj, repo).split(sep).join("/");
      writeFileSync(join(proj, "repos.json"), JSON.stringify({ repos: [{ name: "payments-api", path }] }));
      const targets = (second: string) => trace(proj, "construction/u1-auth/code-generation/traceability.json", {
        upstream_ids: ["AC1.1.1", "AC1.1.2"],
        coverage: [
          { id: "AC1.1.1", status: "OK", target: "payments-api/src/refund.ts" },
          { id: "AC1.1.2", status: "OK", target: second },
        ],
      });
      expect(run(proj, "code-generation", targets(`${path}/src/refund.ts`)).result.invalid_targets).toEqual([]);
      expect(run(proj, "code-generation", targets("../not-a-mapped-repo/src/refund.ts")).result.invalid_targets)
        .toEqual(["AC1.1.2: target escapes the project directory"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  function seedExperience(proj: string): void {
    seedUserStories(proj);
    seedUnits(proj);
    const source = join(proj, "src", "auth.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const auth = true;\n");
  }

  function experienceTable(proj: string, unit: string, ids: string[]): string {
    return trace(proj, `construction/${unit}/code-generation/traceability.json`, {
      stage: "code-generation",
      unit,
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: "src/auth.ts" })),
    });
  }

  test("code-generation owes a Unit the experience decisions of its own stories", () => {
    const proj = project();
    seedExperience(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "- UX1.1.1 Sign in on one page, not a wizard [Q2]",
      "- UX1.1.2 A failed sign-in keeps the email and focuses the password [Q4]",
      "- UX1.2.1 The reset link opens the reset form directly [Q5]",
    ].join("\n"));
    let out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2"]));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["UX1.1.1", "UX1.1.2"]);

    out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2", "UX1.1.1", "UX1.1.2"]));
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "code-generation", experienceTable(proj, "u2-profile", ["AC1.2.1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["UX1.2.1"]);
  });

  test("code-generation asks for no experience decision without an interaction spec, or from a Unit whose stories own none", () => {
    const proj = project();
    seedExperience(proj);
    let out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2"]));
    expect(out.result.pass, out.result.reason).toBe(true);

    write(proj, "inception/refined-mockups/interaction-spec.md", "# Interaction Spec\n\n- UX1.1.1 Sign in on one page [Q2]\n");
    out = run(proj, "code-generation", experienceTable(proj, "u2-profile", ["AC1.2.1"]));
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  function kindUnits(proj: string, auth: string, profile: string): void {
    write(proj, "inception/units-generation/unit-of-work-dependency.md", [
      "```yaml",
      "units:",
      "  - name: u1-auth",
      `    kind: ${auth}`,
      "    depends_on: []",
      "  - name: u2-profile",
      `    kind: ${profile}`,
      "    depends_on: [u1-auth]",
      "```",
    ].join("\n"));
  }

  function designTable(proj: string, unit: string, coverage: Array<{ id: string; status: string; target?: string }>): string {
    return trace(proj, `construction/${unit}/functional-design/traceability.json`, {
      stage: "functional-design",
      unit,
      upstream_ids: coverage.map((row) => row.id),
      coverage,
    });
  }

  test("code-generation owes a spec Unit its stories' decisions, such as an API's error shape", () => {
    const proj = project();
    seedExperience(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", "# Interaction Spec\n\n- UX1.1.1 A failed sign-in returns one error object per field [Q2]\n");
    kindUnits(proj, "spec", "packaging");
    const out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["UX1.1.1"]);
  });

  test("code-generation owes every rendered UX ID, whatever its form, and none in code, a comment, or a link definition", () => {
    const proj = project();
    seedExperience(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "**UX1.1.1** Sign in on one page, not a wizard [Q2]",
      "",
      "| Component | Decision | States |",
      "|---|---|---|",
      "| LoginForm | UX1.1.2 A failed sign-in keeps the email [Q4] | error |",
      "",
      "## LoginForm states",
      "",
      "- UX1.1.1 default",
      "- UX1.1.2 error",
      "",
      "| ID | Built by |",
      "|---|---|",
      "| UX1.1.1 | LoginForm |",
      "",
      "```",
      "UX1.1.3 an example in code",
      "```",
      "<!-- UX1.1.4 a draft left in a comment -->",
      "",
      "[UX1.1.5]: https://example.com/a-link-reference-definition",
      "",
      "<div>",
      "UX1.1.6 A decision written in an HTML block [Q5]",
      "</div>",
      "",
      "- A list item with <!-- UX1.1.7 an inline comment --> in it",
    ].join("\n"));
    let out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["UX1.1.1", "UX1.1.2", "UX1.1.6"]);

    out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2", "UX1.1.1", "UX1.1.2", "UX1.1.6"]));
    expect(out.result.pass, "an ID mentioned again is the same decision, not a duplicate").toBe(true);
  });

  // A decision naming a story stories.md lacks is said at Refined Mockups'
  // own gate, before the person approves, not in every Unit's table after.
  test("refined-mockups' own check reports a decision naming a story stories.md lacks", () => {
    const proj = project();
    seedExperience(proj);
    const spec = write(proj, "inception/refined-mockups/interaction-spec.md",
      "# Interaction Spec\n\n- UX1.1.1 Sign in on one page [Q2]\n- UX1.9.1 A story nobody wrote [assumption]\n");
    let out = run(proj, "refined-mockups", spec);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_targets).toEqual([
      "interaction-spec.md's UX1.9.1 names story US1.9, which stories.md does not have (an app-wide decision is UX0.0.<n>); fix it at Refined Mockups",
    ]);

    write(proj, "inception/refined-mockups/interaction-spec.md",
      "# Interaction Spec\n\n- UX1.1.1 Sign in on one page [Q2]\n- UX0.0.1 Breakpoints at 600 and 1024 pixels [Q5]\n");
    out = run(proj, "refined-mockups", spec);
    expect(out.result.pass, "an app-wide decision belongs to no story").toBe(true);
    expect(out.result.findings_count).toBe(0);
  });

  test("code-generation does not repeat a decision naming a story stories.md lacks", () => {
    const proj = project();
    seedExperience(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", "# Interaction Spec\n\n- UX1.1.1 Sign in on one page [Q2]\n- UX1.9.1 A story nobody wrote [assumption]\n");
    const out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2", "UX1.1.1"]));
    expect(out.result.pass, out.stdout).toBe(true);
    expect(out.stdout).not.toContain("UX1.9.1");
  });

  test("code-generation owes an app-wide decision in every Unit that owes its stories' decisions", () => {
    const proj = project();
    seedExperience(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", "# Interaction Spec\n\n- UX1.1.1 Sign in on one page [Q2]\n- UX0.0.1 Breakpoints at 600 and 1024 pixels [Q5]\n");
    let out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2", "UX1.1.1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["UX0.0.1"]);
    out = run(proj, "code-generation", experienceTable(proj, "u1-auth", ["AC1.1.1", "AC1.1.2", "UX1.1.1", "UX0.0.1"]));
    expect(out.result.pass, out.stdout).toBe(true);
  });

  test("functional-design owes a Unit that writes frontend-components.md the decisions of its stories, cited there", () => {
    const proj = project();
    seedExperience(proj);
    kindUnits(proj, "ui", "ui");
    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "- UX1.1.1 Sign in on one page, not a wizard [Q2]",
      "- UX1.2.1 The reset link opens the reset form directly [Q5]",
    ].join("\n"));
    // A ui Unit writes no rules.md: its criteria are designed in components too.
    const criteria = [
      { id: "AC1.1.1", status: "OK", target: "frontend-components.md" },
      { id: "AC1.1.2", status: "OK", target: "frontend-components.md" },
    ];
    let out = run(proj, "functional-design", designTable(proj, "u1-auth", criteria));
    expect(out.result.missing_from_upstream_ids).toEqual(["UX1.1.1"]);

    out = run(proj, "functional-design", designTable(proj, "u1-auth", [...criteria, { id: "UX1.1.1", status: "OK", target: "construction/u1-auth/functional-design/rules.md" }]));
    expect(out.result.invalid_targets).toContain("UX1.1.1: target must be this Unit's frontend-components.md");

    write(proj, "construction/u1-auth/functional-design/frontend-components.md", "# Components\n\nOne page (UX1.1.1), AC1.1.1, AC1.1.2.\n");
    for (const target of ["bogus/frontend-components.md", "bogus/construction/u1-auth/functional-design/frontend-components.md", "construction/u2-profile/functional-design/frontend-components.md"]) {
      out = run(proj, "functional-design", designTable(proj, "u1-auth", [...criteria, { id: "UX1.1.1", status: "OK", target }]));
      expect(out.result.invalid_targets, target).toContain("UX1.1.1: target must be this Unit's frontend-components.md");
    }
    out = run(proj, "functional-design", designTable(proj, "u1-auth", [...criteria, { id: "UX1.1.1", status: "OK", target: "construction/u1-auth/functional-design/frontend-components.md" }]));
    expect(out.result.pass, out.result.reason).toBe(true);

    write(proj, "construction/u1-auth/functional-design/frontend-components.md", "# Components\n\n## LoginForm\n\nAccepts valid credentials (AC1.1.1) and rejects invalid ones (AC1.1.2).\n");
    out = run(proj, "functional-design", designTable(proj, "u1-auth", [...criteria, { id: "UX1.1.1", status: "OK", target: "frontend-components.md" }]));
    expect(out.result.invalid_targets).toContain("UX1.1.1: frontend-components.md does not cite UX1.1.1");

    write(proj, "construction/u1-auth/functional-design/frontend-components.md", "# Components\n\n## LoginForm\n\nOne page, not a wizard (UX1.1.1); AC1.1.1, AC1.1.2.\n");
    out = run(proj, "functional-design", designTable(proj, "u1-auth", [...criteria, { id: "UX1.1.1", status: "OK", target: "frontend-components.md" }]));
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("functional-design asks a Unit that writes no frontend-components.md for no experience decision", () => {
    const proj = project();
    seedExperience(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", "# Interaction Spec\n\n- UX1.1.1 Sign in on one page [Q2]\n");
    write(proj, "construction/u1-auth/functional-design/rules.md", "# Rules\n\n- BR1.1 Credentials must match\n");
    const out = run(proj, "functional-design", designTable(proj, "u1-auth", [
      { id: "AC1.1.1", status: "OK", target: "BR1.1" },
      { id: "AC1.1.2", status: "OK", target: "BR1.1" },
    ]));
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  // A zero-Unit directive (no Unit DAG: poc, bugfix, refactor, security-patch,
  // express) writes code-generation artifacts under construction/code-generation/
  // with no Unit segment. The sensor must resolve that stage-level location
  // instead of refusing to derive a Unit from it.
  test("code-generation resolves the zero-Unit stage-level location", () => {
    const proj = project();
    writeRequirements(proj, [
      "# Requirements",
      "",
      "## Functional",
      "- FR1 Login",
      "",
      "## Non-functional",
      "- NFR1 Security",
    ].join("\n"));
    write(proj, "construction/functional-design/rules.md", [
      "# Rules",
      "",
      "- BR1.1 Validate credentials",
    ].join("\n"));
    const source = join(proj, "src", "auth.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const auth = true;\n");
    const file = trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ["FR1", "NFR1", "BR1.1"],
      coverage: [
        { id: "FR1", status: "OK", target: "src/auth.ts" },
        { id: "NFR1", status: "OK", target: "src/auth.ts" },
        { id: "BR1.1", status: "OK", target: "src/auth.ts" },
      ],
    });
    let out = run(proj, "code-generation", file);
    expect(out.result.pass).toBe(true);
    expect(out.result.gaps).toEqual([]);

    // The stage-level rules file is part of the upstream set: a file that
    // omits BR1.1 is refused because the resolved upstream id is undeclared.
    const partial = trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ["FR1", "NFR1"],
      coverage: [
        { id: "FR1", status: "OK", target: "src/auth.ts" },
        { id: "NFR1", status: "OK", target: "src/auth.ts" },
      ],
    });
    out = run(proj, "code-generation", partial);
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toContain("BR1.1");
  });

  test("code-generation rejects a stage-level location when a Unit DAG exists", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    const source = join(proj, "src", "auth.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const auth = true;\n");
    const file = trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ["AC1.1.1", "AC1.1.2", "AC1.2.1"],
      coverage: [
        { id: "AC1.1.1", status: "OK", target: "src/auth.ts" },
        { id: "AC1.1.2", status: "OK", target: "src/auth.ts" },
        { id: "AC1.2.1", status: "OK", target: "src/auth.ts" },
      ],
    });
    const out = run(proj, "code-generation", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain("cannot derive the construction unit");
  });

  test("missing file and missing output-path keep the CLI error contract", () => {
    const proj = project();
    let spawned = spawnSync("bun", [SCRIPT, "--stage", "user-stories", "--output-path", join(proj, "missing.json")], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    expect(spawned.status).toBe(1);
    expect(spawned.stderr).toContain("not found");

    spawned = spawnSync("bun", [SCRIPT, "--stage", "user-stories"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    expect(spawned.status).toBe(1);
    expect(spawned.stderr).toContain("--output-path is required");
  });
});

// Every stage file that runs once per Unit and declares the traceability
// sensor, read from frontmatter so a new per-Unit stage is pinned as well.
function perUnitTraceabilityStages(): string[] {
  const slugs: string[] = [];
  for (const phase of readdirSync(STAGES, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    for (const file of readdirSync(join(STAGES, phase.name)).filter((name) => name.endsWith(".md"))) {
      const frontmatter = parseStageFrontmatter(readFileSync(join(STAGES, phase.name, file), "utf-8"));
      const sensors = Array.isArray(frontmatter.sensors) ? frontmatter.sensors : [];
      if (frontmatter.for_each === "unit-of-work" && sensors.includes("traceability")) {
        slugs.push(String(frontmatter.slug));
      }
    }
  }
  return slugs.sort();
}

function stageProgress(proj: string, lines: Array<[string, string, "EXECUTE" | "SKIP"]>): void {
  writeFileSync(seededStateFile(proj), [
    "# State",
    "",
    "## Stage Progress",
    ...lines.map(([mark, slug, action]) => `- [${mark}] ${slug} \u2014 ${action}`),
    "",
  ].join("\n"));
}

function seedRequirements(proj: string): void {
  writeRequirements(proj, [
    "# Requirements",
    "",
    "## Functional",
    "- FR1 Login",
    "- FR2 Recovery",
    "",
    "## Non-functional",
    "- NFR1 Latency",
    "- NFR2 Availability",
  ].join("\n"));
}

const UNITS_DECLARED =
  "cannot derive the construction unit from output path while unit-of-work-dependency.md declares Units";

// When the plan has no Units, the engine writes every per-Unit stage under
// construction/<stage>/ with no Unit segment. The sensor must resolve that
// location for each of them, not only code-generation.
describe("t281 zero-Unit plans: every per-Unit stage", () => {
  test("each per-Unit stage resolves its own stage-level folder, and only that folder", () => {
    const stages = perUnitTraceabilityStages();
    for (const known of ["code-generation", "functional-design", "infrastructure-design", "nfr-design", "nfr-requirements"]) {
      expect(stages).toContain(known);
    }
    for (const stage of stages) {
      const proj = project();
      seedRequirements(proj);
      const body = {
        stage,
        upstream_ids: ["FR1"],
        coverage: [{ id: "FR1", status: "OK", target: "covered" }],
      };
      const own = trace(proj, `construction/${stage}/traceability.json`, body);
      let out = run(proj, stage, own);
      expect(out.result.reason ?? "").not.toContain("cannot derive the construction unit");
      expect(out.result.reason ?? "").not.toContain("has no traceability upstream resolver");

      const other = stages.find((slug) => slug !== stage)!;
      const misplaced = trace(proj, `construction/${other}/traceability.json`, body);
      out = run(proj, stage, misplaced);
      // The reason names the path with forward slashes on every OS.
      expect(out.result.reason).toContain(
        `cannot derive the construction unit from output path: ${misplaced.replaceAll("\\", "/")}`,
      );

      seedUnits(proj);
      out = run(proj, stage, own);
      expect(out.result.pass).toBe(false);
      expect(out.result.reason).toContain(UNITS_DECLARED);
    }
  });

  // A scope change after Units Generation leaves the old Unit DAG on disk while
  // the plan now skips Units Generation. The engine then places artifacts at
  // stage level and ignores that DAG, so the sensor follows the plan too.
  test("a plan that skips Units Generation wins over a Unit DAG left on disk", () => {
    const proj = project();
    seedRequirements(proj);
    seedUnits(proj);
    write(proj, "construction/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n- BR1.2 Lock after failures\n");
    const file = trace(proj, "construction/functional-design/traceability.json", {
      stage: "functional-design",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "BR1.1" },
        { id: "FR2", status: "OK", target: "BR1.2" },
      ],
    });
    // Units Generation never ran in this plan: the DAG on disk is left over.
    const plan = (unitsAction: "EXECUTE" | "SKIP") => stageProgress(proj, [
      [" ", "units-generation", unitsAction],
      ["-", "functional-design", "EXECUTE"],
    ]);
    plan("SKIP");
    let out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(true);

    plan("EXECUTE");
    out = run(proj, "functional-design", file);
    expect(out.result.reason).toContain(UNITS_DECLARED);

    write(proj, "inception/units-generation/unit-of-work-dependency.md", "# Dependencies\n\nNo units block.\n");
    out = run(proj, "functional-design", file);
    expect(out.result.reason).toContain("unit-of-work-dependency.md is");

    plan("SKIP");
    out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(true);
  });

  test("Units Generation that already ran keeps its Units when a scope change skips it: a stage-level file is refused", () => {
    // #1401: the Units it made carry on per Unit, where the engine writes them.
    const proj = project();
    seedRequirements(proj);
    seedUnits(proj);
    write(proj, "construction/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n- BR1.2 Lock after failures\n");
    const file = trace(proj, "construction/functional-design/traceability.json", {
      stage: "functional-design",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "BR1.1" },
        { id: "FR2", status: "OK", target: "BR1.2" },
      ],
    });
    stageProgress(proj, [
      ["x", "units-generation", "SKIP"],
      ["-", "functional-design", "EXECUTE"],
    ]);
    const out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain(UNITS_DECLARED);
  });

  test("functional-design checks BR targets against the stage-level rules.md", () => {
    const proj = project();
    seedRequirements(proj);
    write(proj, "construction/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n- BR1.2 Lock after failures\n");
    const file = trace(proj, "construction/functional-design/traceability.json", {
      stage: "functional-design",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "BR1.1" },
        { id: "FR2", status: "OK", target: "BR1.2" },
      ],
    });
    let out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(true);

    trace(proj, "construction/functional-design/traceability.json", {
      stage: "functional-design",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "BR1.1" },
        { id: "FR2", status: "OK", target: "BR9.9" },
      ],
    });
    out = run(proj, "functional-design", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.invalid_targets).toContain("FR2: target BR9.9 is absent from rules.md");
    expect(out.result.orphans).toContain("BR1.2");
  });

  // #1086: only the story map says which stories, and so which criteria, are
  // this work's; with stories.md but no story map the stage traces every FR.
  test("functional-design with stories.md but no story map traces every FR in requirements.md", () => {
    const proj = project();
    seedUserStories(proj);
    write(proj, "construction/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n- BR1.2 Lock after failures\n");
    const file = trace(proj, "construction/functional-design/traceability.json", {
      stage: "functional-design",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "BR1.1" },
        { id: "FR2", status: "OK", target: "BR1.2" },
      ],
    });
    const out = run(proj, "functional-design", file);
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("nfr-requirements traces the NFRs in requirements.md", () => {
    const proj = project();
    seedRequirements(proj);
    const file = trace(proj, "construction/nfr-requirements/traceability.json", {
      stage: "nfr-requirements",
      upstream_ids: ["NFR1", "NFR2"],
      coverage: [
        { id: "NFR1", status: "OK", target: "NFR1.1" },
        { id: "NFR2", status: "OK", target: "NFR2.1" },
      ],
    });
    let out = run(proj, "nfr-requirements", file);
    expect(out.result.pass).toBe(true);

    trace(proj, "construction/nfr-requirements/traceability.json", {
      stage: "nfr-requirements",
      upstream_ids: ["NFR1"],
      coverage: [{ id: "NFR1", status: "OK", target: "NFR1.1" }],
    });
    out = run(proj, "nfr-requirements", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toContain("NFR2");
  });

  test("nfr-design reads the stage-level NFR requirements", () => {
    const proj = project();
    write(proj, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Encrypt at rest\n- NFR1.2 Rotate keys\n");
    const file = trace(proj, "construction/nfr-design/traceability.json", {
      stage: "nfr-design",
      upstream_ids: ["NFR1.1", "NFR1.2"],
      coverage: [
        { id: "NFR1.1", status: "OK", target: "KMS-backed storage" },
        { id: "NFR1.2", status: "OK", target: "Scheduled key rotation" },
      ],
    });
    let out = run(proj, "nfr-design", file);
    expect(out.result.pass).toBe(true);

    trace(proj, "construction/nfr-design/traceability.json", {
      stage: "nfr-design",
      upstream_ids: ["NFR1.1"],
      coverage: [{ id: "NFR1.1", status: "OK", target: "KMS-backed storage" }],
    });
    out = run(proj, "nfr-design", file);
    expect(out.result.missing_from_upstream_ids).toContain("NFR1.2");

    write(proj, "construction/nfr-requirements/security-requirements.md", "# Security\n\nNothing numbered yet.\n");
    out = run(proj, "nfr-design", file);
    expect(out.result.reason).toContain("NFR requirement artifacts for the zero-Unit run contain no NFRx.y IDs");
  });

  test("infrastructure-design reads the stage-level NFR design", () => {
    const proj = project();
    write(proj, "construction/nfr-design/security-design.md", "# Security design\n\n- NFR1.1 KMS-backed storage\n- NFR1.2 Key rotation\n");
    const file = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1.1", "NFR1.2"],
      coverage: [
        { id: "NFR1.1", status: "OK", target: "KMS key" },
        { id: "NFR1.2", status: "OK", target: "Rotation schedule" },
      ],
    });
    let out = run(proj, "infrastructure-design", file);
    expect(out.result.pass).toBe(true);

    trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1.1"],
      coverage: [{ id: "NFR1.1", status: "OK", target: "KMS key" }],
    });
    out = run(proj, "infrastructure-design", file);
    expect(out.result.missing_from_upstream_ids).toContain("NFR1.2");
  });

  test("nfr-design and infrastructure-design read the observability files (#4253)", () => {
    const proj = project();
    write(proj, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Encrypt at rest\n");
    write(proj, "construction/nfr-requirements/observability-requirements.md", "# Observability\n\n- NFR5.1 Structured logs\n");
    let file = trace(proj, "construction/nfr-design/traceability.json", {
      stage: "nfr-design",
      upstream_ids: ["NFR1.1"],
      coverage: [{ id: "NFR1.1", status: "OK", target: "KMS-backed storage" }],
    });
    let out = run(proj, "nfr-design", file);
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR5.1"]);

    write(proj, "construction/nfr-design/security-design.md", "# Security design\n\n- NFR1.1 KMS-backed storage\n");
    write(proj, "construction/nfr-design/observability-design.md", "# Observability design\n\n- NFR5.1 JSON log pipeline\n");
    file = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1.1"],
      coverage: [{ id: "NFR1.1", status: "OK", target: "KMS key" }],
    });
    out = run(proj, "infrastructure-design", file);
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR5.1"]);
  });
});

// A later NFR stage traces the nearest earlier NFR stage that ran. A stage the
// plan or the run skipped hands over to the one before it; without NFR
// Requirements the IDs are the NFRn ones in requirements.md.
describe("t281 skipped earlier NFR stages", () => {
  test("infrastructure-design traces NFR Requirements when NFR Design did not run", () => {
    const proj = project();
    seedUnits(proj);
    stageProgress(proj, [
      ["x", "units-generation", "EXECUTE"],
      ["x", "nfr-requirements", "EXECUTE"],
      [" ", "nfr-design", "SKIP"],
      ["-", "infrastructure-design", "EXECUTE"],
    ]);
    write(proj, "construction/u1-auth/nfr-requirements/performance-requirements.md", "# Performance\n\n- NFR2.1 p95 under 200ms\n- NFR2.2 1k rps\n");
    const file = trace(proj, "construction/u1-auth/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      unit: "u1-auth",
      upstream_ids: ["NFR2.1", "NFR2.2"],
      coverage: [
        { id: "NFR2.1", status: "OK", target: "CloudFront cache" },
        { id: "NFR2.2", status: "OK", target: "Autoscaling group" },
      ],
    });
    let out = run(proj, "infrastructure-design", file);
    expect(out.result.pass).toBe(true);

    trace(proj, "construction/u1-auth/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      unit: "u1-auth",
      upstream_ids: ["NFR2.1"],
      coverage: [{ id: "NFR2.1", status: "OK", target: "CloudFront cache" }],
    });
    out = run(proj, "infrastructure-design", file);
    expect(out.result.missing_from_upstream_ids).toContain("NFR2.2");

    // Unit runs keep naming the Unit in the empty-source message.
    write(proj, "construction/u1-auth/nfr-requirements/performance-requirements.md", "# Performance\n\nNothing numbered yet.\n");
    out = run(proj, "infrastructure-design", file);
    expect(out.result.reason).toContain('NFR requirement artifacts for unit "u1-auth" contain no NFRx.y IDs');

    // NFR Design files that do exist are read even though the plan skipped it.
    write(proj, "construction/u1-auth/nfr-design/security-design.md", "# Security design\n\n- NFR9.1 WAF\n");
    out = run(proj, "infrastructure-design", file);
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR9.1"]);
  });

  test("with both NFR stages skipped, infrastructure-design traces requirements.md", () => {
    const proj = project();
    seedRequirements(proj);
    stageProgress(proj, [
      [" ", "units-generation", "SKIP"],
      [" ", "nfr-requirements", "SKIP"],
      [" ", "nfr-design", "SKIP"],
      ["-", "infrastructure-design", "EXECUTE"],
    ]);
    const file = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1", "NFR2"],
      coverage: [
        { id: "NFR1", status: "OK", target: "Single small instance" },
        { id: "NFR2", status: "OK", target: "Multi-AZ deployment" },
      ],
    });
    let out = run(proj, "infrastructure-design", file);
    expect(out.result.pass).toBe(true);

    trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1"],
      coverage: [{ id: "NFR1", status: "OK", target: "Single small instance" }],
    });
    out = run(proj, "infrastructure-design", file);
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR2"]);
  });

  test("NFR Requirements skipped at runtime: both later NFR stages trace requirements.md", () => {
    const proj = project();
    seedRequirements(proj);
    stageProgress(proj, [
      [" ", "units-generation", "SKIP"],
      ["S", "nfr-requirements", "EXECUTE"],
      ["x", "nfr-design", "EXECUTE"],
      ["-", "infrastructure-design", "EXECUTE"],
    ]);
    // An NFR Design that ran without NFR Requirements cites NFRn, not NFRx.y.
    write(proj, "construction/nfr-design/security-design.md", "# Security design\n\n- NFR1 small instance\n- NFR2 multi-AZ\n");
    const body = (stage: string) => ({
      stage,
      upstream_ids: ["NFR1", "NFR2"],
      coverage: [
        { id: "NFR1", status: "OK", target: "Single small instance" },
        { id: "NFR2", status: "OK", target: "Multi-AZ deployment" },
      ],
    });
    const design = trace(proj, "construction/nfr-design/traceability.json", body("nfr-design"));
    let out = run(proj, "nfr-design", design);
    expect(out.result.pass).toBe(true);
    const infra = trace(proj, "construction/infrastructure-design/traceability.json", body("infrastructure-design"));
    out = run(proj, "infrastructure-design", infra);
    expect(out.result.pass).toBe(true);
  });

  test("an earlier NFR stage that ran but left no files still fails closed", () => {
    const proj = project();
    seedRequirements(proj);
    stageProgress(proj, [
      [" ", "units-generation", "SKIP"],
      ["x", "nfr-requirements", "EXECUTE"],
      ["x", "nfr-design", "EXECUTE"],
      ["-", "infrastructure-design", "EXECUTE"],
    ]);
    const design = trace(proj, "construction/nfr-design/traceability.json", {
      stage: "nfr-design",
      upstream_ids: ["NFR1"],
      coverage: [{ id: "NFR1", status: "OK", target: "Single small instance" }],
    });
    let out = run(proj, "nfr-design", design);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain("required upstream NFR requirement artifacts are missing under");

    write(proj, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Encrypt at rest\n");
    const infra = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1.1"],
      coverage: [{ id: "NFR1.1", status: "OK", target: "KMS key" }],
    });
    out = run(proj, "infrastructure-design", infra);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain("required upstream NFR design artifacts are missing under");

    // No Stage Progress at all reads as "ran": the same refusal.
    writeFileSync(seededStateFile(proj), "# State\n");
    out = run(proj, "infrastructure-design", infra);
    expect(out.result.reason).toContain("required upstream NFR design artifacts are missing under");

    // NFR Design ran with no files while NFR Requirements was skipped: still
    // red, not a fallback to requirements.md.
    stageProgress(proj, [
      [" ", "units-generation", "SKIP"],
      ["S", "nfr-requirements", "EXECUTE"],
      ["x", "nfr-design", "EXECUTE"],
      ["-", "infrastructure-design", "EXECUTE"],
    ]);
    rmSync(join(seededRecordDir(proj), "construction", "nfr-requirements"), { recursive: true });
    const nfrOnly = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1", "NFR2"],
      coverage: [
        { id: "NFR1", status: "OK", target: "Single small instance" },
        { id: "NFR2", status: "OK", target: "Multi-AZ deployment" },
      ],
    });
    out = run(proj, "infrastructure-design", nfrOnly);
    expect(out.result.pass).toBe(false);
    expect(out.result.reason).toContain("required upstream NFR design artifacts are missing under");
  });
});

// When User Stories is skipped the story map carries FR rows (NFR rows are
// optional) keyed to a Unit, the join Units Generation verifies. A Unit's own
// stage traces exactly its rows: another Unit's requirements are never asked of
// it (#2282), a shared row is asked of every Unit on it, and the Unit's own
// detailed NFRx.y / BRx.y stay required. The requirements-wide set remains only
// for a run with no Unit or no story map.
describe("t281 User Stories skipped: a Unit traces its own story-map rows", () => {
  function seedUnitsWithoutStories(proj: string, nfrRows: boolean): void {
    writeRequirements(proj, [
      "# Requirements",
      "",
      "## Functional",
      "- FR1 Login",
      "- FR2 Recovery",
      "- FR3 Profile view",
      "- FR4 Profile edit",
      "",
      "## Non-functional",
      "- NFR1 Security",
      "- NFR2 Latency",
    ].join("\n"));
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Requirement | Unit ID | Directory |",
      "|---|---|---|",
      "| FR1 | U1 | u1-auth |",
      "| FR2 | U1 | u1-auth |",
      "| FR3 | U2 | u2-profile |",
      "| FR4 | U2 | u2-profile |",
      ...(nfrRows ? ["| NFR1 | U1 | u1-auth |", "| NFR1 | U2 | u2-profile |", "| NFR2 | U2 | u2-profile |"] : []),
    ].join("\n"));
    const source = join(proj, "src", "auth.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const auth = true;\n");
  }

  function codeTable(proj: string, unit: string, ids: string[]): string {
    return trace(proj, `construction/${unit}/code-generation/traceability.json`, {
      stage: "code-generation",
      unit,
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: "src/auth.ts" })),
    });
  }

  test("code-generation asks a Unit for its own FR rows only", () => {
    const proj = project();
    seedUnitsWithoutStories(proj, false);
    let out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1", "FR2"]));
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1"]));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["FR2"]);

    out = run(proj, "code-generation", codeTable(proj, "u2-profile", ["FR3", "FR4"]));
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("code-generation asks every Unit on a shared NFR row, and keeps the Unit's own NFRx.y and BRx.y", () => {
    const proj = project();
    seedUnitsWithoutStories(proj, true);
    let out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1", "FR2"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR1"]);

    out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1", "FR2", "NFR1"]));
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "code-generation", codeTable(proj, "u2-profile", ["FR3", "FR4", "NFR2"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR1"]);

    write(proj, "construction/u1-auth/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n");
    write(proj, "construction/u1-auth/functional-design/rules.md", "# Rules\n\n- BR1.1 Lock after five failures\n");
    out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1", "FR2", "NFR1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["BR1.1", "NFR1.1"]);
    out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1", "FR2", "NFR1", "NFR1.1", "BR1.1"]));
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("code-generation keeps the requirements-wide set when there is no story map", () => {
    const proj = project();
    seedUnitsWithoutStories(proj, true);
    rmSync(join(seededRecordDir(proj), "inception", "units-generation", "unit-of-work-story-map.md"));
    const out = run(proj, "code-generation", codeTable(proj, "u1-auth", ["FR1", "FR2"]));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["FR3", "FR4", "NFR1", "NFR2"]);
  });

  test("functional-design asks a Unit for its own FR rows only", () => {
    const proj = project();
    seedUnitsWithoutStories(proj, true);
    write(proj, "construction/u1-auth/functional-design/rules.md", "# Rules\n\n- BR1.1 Lock after five failures\n- BR1.2 Reset links expire\n");
    const table = (ids: string[]) => trace(proj, "construction/u1-auth/functional-design/traceability.json", {
      stage: "functional-design",
      unit: "u1-auth",
      upstream_ids: ids,
      coverage: ids.map((id, index) => ({ id, status: "OK", target: `BR1.${index + 1}` })),
    });
    let out = run(proj, "functional-design", table(["FR1", "FR2"]));
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "functional-design", table(["FR1"]));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["FR2"]);

    rmSync(join(seededRecordDir(proj), "inception", "units-generation", "unit-of-work-story-map.md"));
    out = run(proj, "functional-design", table(["FR1", "FR2"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["FR3", "FR4"]);
  });
});

// #2210: requirements.md gives a requirement sub-requirements (`### FR1:` with
// `**FR1.1**` under it). Tracing every sub-requirement traces the requirement,
// so a table of sub-requirements passes, and one that names only the parent
// still hears about each sub-requirement it left out.
describe("t281 a requirement and its sub-requirements", () => {
  const GROUPED = [
    "# Requirements",
    "",
    "## Functional",
    "### FR1: Login",
    "**FR1.1** Accept email and password",
    "**FR1.2** Lock after five failures",
    "### FR2: Recovery",
    "**FR2.1** Send a reset link",
    "",
    "## Non-functional",
    "- NFR1 Security",
  ].join("\n");

  function storiesTable(proj: string, ids: string[]): string {
    return trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ids,
      coverage: ids.map((id) =>
        id === "NFR1"
          ? { id, status: "Deferred", target: "nfr-requirements" }
          : { id, status: "OK", target: id.startsWith("FR2") ? "US1.2" : "US1.1" }),
    });
  }

  test("every stage that lists FR IDs says a requirement is traced through its sub-requirements", () => {
    const RULE = "traced through its `FR{n}.{m}` IDs";
    for (const stage of [
      "inception/user-stories.md",
      "inception/domain-design.md",
      "inception/units-generation.md",
      "construction/functional-design.md",
      "construction/code-generation.md",
    ]) {
      expect(readFileSync(join(STAGES, stage), "utf-8"), stage).toContain(RULE);
    }
  });

  test("user-stories: the sub-requirements alone pass; the parents alone still miss each sub-requirement", () => {
    const proj = project();
    seedUserStories(proj);
    writeRequirements(proj, GROUPED);
    let out = run(proj, "user-stories", storiesTable(proj, ["FR1.1", "FR1.2", "FR2.1", "NFR1"]));
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "user-stories", storiesTable(proj, ["FR1", "FR1.1", "FR1.2", "FR2", "FR2.1", "NFR1"]));
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "user-stories", storiesTable(proj, ["FR1.1", "FR2.1", "NFR1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["FR1.2"]);

    out = run(proj, "user-stories", storiesTable(proj, ["FR1", "FR2", "NFR1"]));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["FR1.1", "FR1.2", "FR2.1"]);
  });

  test("user-stories: a requirement listed in upstream_ids needs no coverage row of its own when its sub-requirements have theirs", () => {
    const proj = project();
    seedUserStories(proj);
    writeRequirements(proj, GROUPED);
    const file = trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ["FR1", "FR1.1", "FR1.2", "FR2", "FR2.1", "NFR1"],
      coverage: [
        { id: "FR1.1", status: "OK", target: "US1.1" },
        { id: "FR1.2", status: "OK", target: "US1.1" },
        { id: "FR2.1", status: "OK", target: "US1.2" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    const out = run(proj, "user-stories", file);
    expect(out.result.missing_from_table).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("without stories: domain-design and a story map keyed by sub-requirements pass", () => {
    const proj = project();
    writeRequirements(proj, GROUPED);
    const leaves = ["FR1.1", "FR1.2", "FR2.1"];
    const domain = trace(proj, "inception/domain-design/traceability.json", {
      stage: "domain-design",
      upstream_ids: leaves,
      coverage: leaves.map((id) => ({ id, status: "OK", target: "AuthService" })),
    });
    let out = run(proj, "domain-design", domain);
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);

    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Requirement | Unit ID | Directory |",
      "|---|---|---|",
      "| FR1.1 | U1 | u1-auth |",
      "| FR1.2 | U1 | u1-auth |",
      "| FR2.1 | U2 | u2-profile |",
    ].join("\n"));
    const units = trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: leaves,
      coverage: leaves.map((id) => ({ id, status: "OK", target: id === "FR2.1" ? "U2" : "U1" })),
    });
    out = run(proj, "units-generation", units);
    expect(out.result.gaps).toEqual([]);
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("zero-Unit code-generation: FR sub-requirements, and NFR1 through its NFR1.x, need no parent row", () => {
    const proj = project();
    writeRequirements(proj, GROUPED);
    write(proj, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n- NFR1.2 Lock out\n");
    const source = join(proj, "src", "app.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const app = true;\n");
    const table = (ids: string[]) => trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: "src/app.ts" })),
    });
    let out = run(proj, "code-generation", table(["FR1.1", "FR1.2", "FR2.1", "NFR1.1", "NFR1.2"]));
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "code-generation", table(["FR1.1", "FR1.2", "FR2.1", "NFR1.1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR1.2"]);
  });
});

// #2210: which inception NFRs a Unit owes at NFR Requirements. When User Stories
// did not run and the story map gives the Unit NFR rows, those are its NFRs (the
// join Code Generation reads); otherwise it owes every NFR in requirements.md,
// and one that does not apply is N/A with the reason as its target.
describe("t281 nfr-requirements: the NFRs a Unit owes", () => {
  function seedNfrUnits(proj: string, mapRows: string[], stories: boolean): void {
    if (stories) seedUserStories(proj);
    writeRequirements(proj, [
      "# Requirements",
      "",
      "## Functional",
      "- FR1 Login",
      "- FR2 Profile",
      "",
      "## Non-functional",
      "- NFR1 Security",
      "- NFR2 Latency",
      "- NFR3 Availability",
    ].join("\n"));
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Item | Unit ID | Directory |",
      "|---|---|---|",
      ...mapRows,
    ].join("\n"));
  }

  function nfrTable(proj: string, unit: string, rows: Array<{ id: string; status: string; target?: string }>): string {
    return trace(proj, `construction/${unit}/nfr-requirements/traceability.json`, {
      stage: "nfr-requirements",
      unit,
      upstream_ids: rows.map((row) => row.id),
      coverage: rows,
    });
  }

  const ok = (id: string) => ({ id, status: "OK", target: `${id}.1` });
  const notApplicable = (id: string) => ({ id, status: "N/A", target: "no runtime in this Unit" });

  test("User Stories skipped: a Unit owes the NFRs on its own story-map rows", () => {
    const proj = project();
    seedNfrUnits(proj, [
      "| FR1 | U1 | u1-auth |",
      "| FR2 | U2 | u2-profile |",
      "| NFR1 | U1; U2 | u1-auth; u2-profile |",
      "| NFR2 | U2 | u2-profile |",
    ], false);
    let out = run(proj, "nfr-requirements", nfrTable(proj, "u1-auth", [ok("NFR1")]));
    expect(out.result.missing_from_upstream_ids).toEqual([]);
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "nfr-requirements", nfrTable(proj, "u2-profile", [ok("NFR1")]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR2"]);
  });

  test("a Unit no NFR row names, or a map with no NFR rows, owes every NFR", () => {
    const proj = project();
    seedNfrUnits(proj, ["| FR1 | U1 | u1-auth |", "| FR2 | U2 | u2-profile |", "| NFR2 | U2 | u2-profile |"], false);
    let out = run(proj, "nfr-requirements", nfrTable(proj, "u1-auth", [ok("NFR1")]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR2", "NFR3"]);

    seedNfrUnits(proj, ["| FR1 | U1 | u1-auth |", "| FR2 | U2 | u2-profile |"], false);
    out = run(proj, "nfr-requirements", nfrTable(proj, "u2-profile", [ok("NFR2")]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR1", "NFR3"]);
  });

  test("with stories, a library Unit lists every NFR and marks the ones that do not apply N/A with a reason", () => {
    const proj = project();
    seedNfrUnits(proj, ["| US1.1 | U1 | u1-auth |", "| US1.2 | U2 | u2-profile |"], true);
    let out = run(proj, "nfr-requirements", nfrTable(proj, "u2-profile", [ok("NFR1")]));
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR2", "NFR3"]);

    out = run(proj, "nfr-requirements", nfrTable(proj, "u2-profile", [ok("NFR1"), notApplicable("NFR2"), notApplicable("NFR3")]));
    expect(out.result.pass, out.result.reason).toBe(true);
  });
});

// #2210: an upstream ID lives in `upstream_ids` and `coverage` (N/A there, with
// the reason as its target); `reverse` holds only what the stage produced that
// traces to nothing upstream. An upstream ID put in `reverse` is pointed back.
describe("t281 where an N/A row goes", () => {
  const POINTER = "reverse:NFR2.1: NFR2.1 is an upstream ID; list it in upstream_ids with a coverage row (N/A takes its reason as the target)";

  test("an upstream ID in reverse is pointed at coverage; there, N/A with its reason passes", () => {
    const proj = project();
    write(proj, "construction/nfr-design/security-design.md", "# Security design\n\n- NFR1.1 KMS-backed storage\n- NFR2.1 Response cache\n");
    let file = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1.1"],
      coverage: [{ id: "NFR1.1", status: "OK", target: "KMS key" }],
      reverse: [{ id: "NFR2.1", status: "N/A" }],
    });
    let out = run(proj, "infrastructure-design", file);
    expect(out.result.invalid_entries).toEqual([POINTER]);
    expect(out.result.missing_from_upstream_ids).toEqual(["NFR2.1"]);

    file = trace(proj, "construction/infrastructure-design/traceability.json", {
      stage: "infrastructure-design",
      upstream_ids: ["NFR1.1", "NFR2.1"],
      coverage: [
        { id: "NFR1.1", status: "OK", target: "KMS key" },
        { id: "NFR2.1", status: "N/A", target: "no cache tier in this deployment" },
      ],
    });
    out = run(proj, "infrastructure-design", file);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("a business rule that traces to nothing stays in reverse, N/A with its reason", () => {
    const proj = project();
    seedRequirements(proj);
    write(proj, "construction/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n- BR1.2 Trim input\n");
    const table = (reverse: Array<{ id: string; status: string; target?: string }>) =>
      trace(proj, "construction/functional-design/traceability.json", {
        stage: "functional-design",
        upstream_ids: ["FR1", "FR2"],
        coverage: [
          { id: "FR1", status: "OK", target: "BR1.1" },
          { id: "FR2", status: "Deferred", target: "code-generation" },
        ],
        reverse,
      });
    let out = run(proj, "functional-design", table([{ id: "BR1.2", status: "N/A", target: "technical validation rule" }]));
    expect(out.result.pass, out.result.reason).toBe(true);

    out = run(proj, "functional-design", table([{ id: "BR1.2", status: "N/A" }]));
    expect(out.result.invalid_entries).toEqual(["reverse:BR1.2: status N/A requires a non-empty target"]);
  });
});

// Build and Test's cross-Unit coverage: every requirement and criterion the run
// traced, built or not. With stories, Code Generation traces criteria, not FRs,
// so a requirement is built through the criteria of the stories User Stories
// traced it to; a requirement with sub-requirements is built through them.
describe("t281 Build and Test: every requirement and criterion is built", () => {
  interface FinalRow {
    id: string;
    covered: boolean;
    built_in?: string[];
    through?: string[];
    not_built?: string[];
    not_applicable?: string[];
  }
  interface FinalCoverage {
    pass: boolean;
    uncovered: string[];
    reason?: string;
    coverage: FinalRow[];
  }

  const GROUPED = [
    "# Requirements",
    "",
    "## Functional",
    "### FR1: Login",
    "**FR1.1** Accept email and password",
    "**FR1.2** Lock after five failures",
    "### FR2: Recovery",
    "**FR2.1** Send a reset link",
    "",
    "## Non-functional",
    "- NFR1 Security",
  ].join("\n");

  function runFinal(proj: string): FinalCoverage {
    const spawned = spawnSync("bun", [SCRIPT, "--stage", "build-and-test"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    expect(spawned.stderr ?? "").toBe("");
    expect(spawned.status).toBe(0);
    const stdout = spawned.stdout ?? "";
    expect(stdout.trim().split(/\r?\n/)).toHaveLength(1);
    return JSON.parse(stdout) as FinalCoverage;
  }

  function row(out: FinalCoverage, id: string): FinalRow | undefined {
    return out.coverage.find((entry) => entry.id === id);
  }

  function source(proj: string, relative: string): void {
    const path = join(proj, ...relative.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "export {};\n");
  }

  // A feature-shaped record: User Stories, two Units, NFR Requirements per Unit.
  function seedStoryPath(proj: string, recovery: { status: string; target: string }): { auth: string; profile: string } {
    seedUserStories(proj);
    seedUnits(proj);
    writeRequirements(proj, GROUPED);
    trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ["FR1.1", "FR1.2", "FR2.1", "NFR1"],
      coverage: [
        { id: "FR1.1", status: "OK", target: "US1.1" },
        { id: "FR1.2", status: "OK", target: "US1.1" },
        { id: "FR2.1", status: "OK", target: "US1.2" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    write(proj, "construction/u1-auth/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n");
    write(proj, "construction/u2-profile/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.2 Sign reset links\n");
    source(proj, "src/auth/login.ts");
    source(proj, "src/profile/reset.ts");
    const auth = trace(proj, "construction/u1-auth/code-generation/traceability.json", {
      stage: "code-generation",
      unit: "u1-auth",
      upstream_ids: ["AC1.1.1", "AC1.1.2", "NFR1.1"],
      coverage: [
        { id: "AC1.1.1", status: "OK", target: "src/auth/login.ts" },
        { id: "AC1.1.2", status: "OK", target: "src/auth/login.ts" },
        { id: "NFR1.1", status: "OK", target: "src/auth/login.ts" },
      ],
    });
    const profile = trace(proj, "construction/u2-profile/code-generation/traceability.json", {
      stage: "code-generation",
      unit: "u2-profile",
      upstream_ids: ["AC1.2.1", "NFR1.2"],
      coverage: [
        { id: "AC1.2.1", ...recovery },
        { id: "NFR1.2", status: "OK", target: "src/profile/reset.ts" },
      ],
    });
    return { auth, profile };
  }

  test("with stories, a requirement is built through its stories' criteria, and NFR1 through its NFR1.x", () => {
    const proj = project();
    const tables = seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    // Each Unit's table is the one its own check asks for: criteria and NFR1.x, no FR rows.
    for (const table of [tables.auth, tables.profile]) {
      const unit = run(proj, "code-generation", table);
      expect(unit.result.pass, unit.result.reason).toBe(true);
    }

    const out = runFinal(proj);
    expect(out.reason).toBeUndefined();
    expect(out.uncovered).toEqual([]);
    expect(out.pass).toBe(true);
    expect(out.coverage.map((entry) => entry.id)).toEqual(["FR1.1", "FR1.2", "FR2.1", "NFR1", "AC1.1.1", "AC1.1.2", "AC1.2.1"]);
    expect(row(out, "FR1.1")).toEqual({ id: "FR1.1", covered: true, through: ["AC1.1.1", "AC1.1.2"] });
    expect(row(out, "FR2.1")).toEqual({ id: "FR2.1", covered: true, through: ["AC1.2.1"] });
    expect(row(out, "NFR1")).toEqual({ id: "NFR1", covered: true, through: ["u1-auth: NFR1.1", "u2-profile: NFR1.2"] });
    expect(row(out, "AC1.2.1")).toEqual({ id: "AC1.2.1", covered: true, built_in: ["u2-profile: src/profile/reset.ts"] });
  });

  test("with stories, a story left out of the build leaves its criteria and requirement unbuilt", () => {
    const proj = project();
    seedStoryPath(proj, { status: "Deferred", target: "skip the remaining stories" });
    const out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.uncovered).toEqual(["FR2.1", "AC1.2.1"]);
    expect(row(out, "FR2.1")).toEqual({ id: "FR2.1", covered: false, through: ["AC1.2.1"], not_built: ["AC1.2.1"] });
    expect(row(out, "AC1.2.1")).toEqual({ id: "AC1.2.1", covered: false });
    expect(row(out, "FR1.1")?.covered).toBe(true);
  });

  test("reports every owed experience decision as built or not", () => {
    const proj = project();
    const tables = seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "- UX1.1.1 Sign in on one page, not a wizard [Q2]",
      "- UX1.2.1 The reset link opens the reset form directly [Q5]",
    ].join("\n"));

    const auth = JSON.parse(readFileSync(tables.auth, "utf-8"));
    auth.upstream_ids.push("UX1.1.1");
    auth.coverage.push({ id: "UX1.1.1", status: "OK", target: "src/auth/login.ts" });
    writeFileSync(tables.auth, JSON.stringify(auth));

    let out = runFinal(proj);
    expect(out.uncovered).toEqual(["UX1.2.1"]);
    expect(row(out, "UX1.1.1")).toEqual({ id: "UX1.1.1", covered: true, built_in: ["u1-auth: src/auth/login.ts"] });
    expect(row(out, "UX1.2.1")).toEqual({ id: "UX1.2.1", covered: false });

    const profile = JSON.parse(readFileSync(tables.profile, "utf-8"));
    profile.upstream_ids.push("UX1.2.1");
    profile.coverage.push({ id: "UX1.2.1", status: "OK", target: "src/profile/reset.ts" });
    writeFileSync(tables.profile, JSON.stringify(profile));

    out = runFinal(proj);
    expect(out.pass, out.reason).toBe(true);
    expect(out.uncovered).toEqual([]);
    expect(row(out, "UX1.2.1")).toEqual({ id: "UX1.2.1", covered: true, built_in: ["u2-profile: src/profile/reset.ts"] });
  });

  test("reports a decision a spec Unit builds, and one naming a story stories.md lacks", () => {
    const proj = project();
    const tables = seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "- UX1.1.1 Sign in on one page, not a wizard [Q2]",
      "- UX1.2.1 The reset link opens the reset form directly [Q5]",
    ].join("\n"));
    write(proj, "inception/units-generation/unit-of-work-dependency.md", [
      "```yaml",
      "units:",
      "  - name: u1-auth",
      "    kind: service",
      "    depends_on: []",
      "  - name: u2-profile",
      "    kind: spec",
      "    depends_on: [u1-auth]",
      "```",
    ].join("\n"));
    const auth = JSON.parse(readFileSync(tables.auth, "utf-8"));
    auth.upstream_ids.push("UX1.1.1");
    auth.coverage.push({ id: "UX1.1.1", status: "OK", target: "src/auth/login.ts" });
    writeFileSync(tables.auth, JSON.stringify(auth));

    let out = runFinal(proj);
    expect(out.uncovered).toEqual(["UX1.2.1"]);

    const profile = JSON.parse(readFileSync(tables.profile, "utf-8"));
    profile.upstream_ids.push("UX1.2.1");
    profile.coverage.push({ id: "UX1.2.1", status: "OK", target: "src/profile/reset.ts" });
    writeFileSync(tables.profile, JSON.stringify(profile));
    out = runFinal(proj);
    expect(out.pass, out.reason).toBe(true);
    expect(row(out, "UX1.2.1")).toEqual({ id: "UX1.2.1", covered: true, built_in: ["u2-profile: src/profile/reset.ts"] });

    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "- UX1.1.1 Sign in on one page, not a wizard [Q2]",
      "- UX1.2.1 The reset link opens the reset form directly [Q5]",
      "- UX9.9.1 A decision for a story nobody wrote [assumption]",
    ].join("\n"));
    out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.reason).toContain("interaction-spec.md's UX9.9.1 names story US9.9, which stories.md does not have");
  });

  // A story the team keeps out of every Unit at Units Generation: `none` on its
  // story-map row and a `Deferred` row with its reason, the shape that stage
  // settles. FR3.1 is traced to it by User Stories. `laterU2` is a row for its
  // criterion in u2-profile's Code Generation table, when a Unit lists it after all.
  function seedKeptOutStory(proj: string, keptOut: { status: string; target: string }, laterU2?: { status: string; target?: string }): string {
    seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    writeRequirements(proj, `${GROUPED}\n### FR3: Audit\n**FR3.1** Export the audit trail\n`);
    write(proj, "inception/user-stories/stories.md", [
      "# Stories",
      "",
      "## US1.1 Login",
      "- AC1.1.1 accepts valid credentials",
      "- AC1.1.2 rejects invalid credentials",
      "",
      "## US1.2 Recovery",
      "- AC1.2.1 sends a reset link",
      "",
      "## US1.3 Audit export",
      "- AC1.3.1 exports the audit trail",
    ].join("\n"));
    trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ["FR1.1", "FR1.2", "FR2.1", "FR3.1", "NFR1"],
      coverage: [
        { id: "FR1.1", status: "OK", target: "US1.1" },
        { id: "FR1.2", status: "OK", target: "US1.1" },
        { id: "FR2.1", status: "OK", target: "US1.2" },
        { id: "FR3.1", status: "OK", target: "US1.3" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Story | Unit ID | Directory |",
      "|---|---|---|",
      "| US1.1 | U1 | u1-auth |",
      "| US1.2 | U2 | u2-profile |",
      "| US1.3 | none | none |",
    ].join("\n"));
    if (laterU2) {
      trace(proj, "construction/u2-profile/code-generation/traceability.json", {
        stage: "code-generation",
        unit: "u2-profile",
        upstream_ids: ["AC1.2.1", "AC1.3.1", "NFR1.2"],
        coverage: [
          { id: "AC1.2.1", status: "OK", target: "src/profile/reset.ts" },
          { id: "AC1.3.1", ...laterU2 },
          { id: "NFR1.2", status: "OK", target: "src/profile/reset.ts" },
        ],
      });
    }
    return trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["US1.1", "US1.2", "US1.3"],
      coverage: [
        { id: "US1.1", status: "OK", target: "U1" },
        { id: "US1.2", status: "OK", target: "U2" },
        { id: "US1.3", ...keptOut },
      ],
    });
  }

  test("with stories, a story kept out of every Unit at Units Generation is not uncovered at Build and Test", () => {
    const proj = project();
    const units = seedKeptOutStory(proj, { status: "Deferred", target: "handled in the Operation phase" });
    const planned = run(proj, "units-generation", units);
    expect(planned.result.pass, planned.result.reason).toBe(true);

    const out = runFinal(proj);
    expect(out.uncovered).toEqual([]);
    expect(out.pass, out.reason).toBe(true);
    expect(row(out, "AC1.3.1")).toEqual({
      id: "AC1.3.1",
      covered: true,
      not_applicable: ["units-generation: handled in the Operation phase"],
    });
    expect(row(out, "FR3.1")).toEqual({ id: "FR3.1", covered: true, through: ["AC1.3.1"] });
  });

  test("with stories, a Unit that lists the kept-out story's criterion later still decides it", () => {
    let proj = project();
    seedKeptOutStory(proj, { status: "Deferred", target: "handled in the Operation phase" }, { status: "OK", target: "src/profile/reset.ts" });
    let out = runFinal(proj);
    expect(out.pass, out.reason).toBe(true);
    expect(row(out, "AC1.3.1")).toEqual({ id: "AC1.3.1", covered: true, built_in: ["u2-profile: src/profile/reset.ts"] });

    proj = project();
    seedKeptOutStory(proj, { status: "Deferred", target: "handled in the Operation phase" }, { status: "GAP" });
    out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.uncovered).toEqual(["FR3.1", "AC1.3.1"]);
    expect(row(out, "AC1.3.1")).toEqual({ id: "AC1.3.1", covered: false });
  });

  test("with stories, a kept-out story whose Deferred row has no reason settles nothing at Build and Test", () => {
    const proj = project();
    seedKeptOutStory(proj, { status: "Deferred", target: "" });
    const out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.uncovered).toEqual(["FR3.1", "AC1.3.1"]);
    expect(row(out, "AC1.3.1")).toEqual({ id: "AC1.3.1", covered: false });
  });

  test("with stories, an N/A row at Units Generation settles nothing at Build and Test", () => {
    const proj = project();
    seedKeptOutStory(proj, { status: "N/A", target: "built by U2 later" });
    const out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.uncovered).toEqual(["FR3.1", "AC1.3.1"]);
  });

  // Without stories the story map is keyed by requirement; only an FR no Unit's
  // row names is kept out, so an NFR row's own `Deferred` there settles nothing.
  test("without stories, a requirement kept out of every Unit is not uncovered at Build and Test", () => {
    const proj = project();
    writeRequirements(proj, [
      "# Requirements",
      "",
      "## Functional",
      "- FR1 Login",
      "- FR2 Recovery",
      "- FR3 Audit export",
      "",
      "## Non-functional",
      "- NFR1 Security",
    ].join("\n"));
    seedUnits(proj);
    write(proj, "inception/units-generation/unit-of-work-story-map.md", [
      "# Story Map",
      "",
      "| Requirement | Unit ID | Directory |",
      "|---|---|---|",
      "| FR1 | U1 | u1-auth |",
      "| FR2 | U2 | u2-profile |",
      "| FR3 | none | none |",
    ].join("\n"));
    trace(proj, "inception/units-generation/traceability.json", {
      stage: "units-generation",
      upstream_ids: ["FR1", "FR2", "FR3", "NFR1"],
      coverage: [
        { id: "FR1", status: "OK", target: "U1" },
        { id: "FR2", status: "OK", target: "U2" },
        { id: "FR3", status: "Deferred", target: "handled in the Operation phase" },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    source(proj, "src/auth.ts");
    for (const [unit, id] of [["u1-auth", "FR1"], ["u2-profile", "FR2"]]) {
      trace(proj, `construction/${unit}/code-generation/traceability.json`, {
        stage: "code-generation",
        unit,
        upstream_ids: [id],
        coverage: [{ id, status: "OK", target: "src/auth.ts" }],
      });
    }
    const out = runFinal(proj);
    expect(row(out, "FR3")).toEqual({ id: "FR3", covered: true, not_applicable: ["units-generation: handled in the Operation phase"] });
    expect(out.uncovered).toEqual(["NFR1"]);
  });

  test("without stories (security-patch shape), FR leaves are built by their own rows and NFR1 through NFR1.1", () => {
    const proj = project();
    writeRequirements(proj, GROUPED);
    write(proj, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n");
    source(proj, "src/app.ts");
    const ids = ["FR1.1", "FR1.2", "FR2.1", "NFR1.1"];
    const table = trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: "src/app.ts" })),
    });
    const unit = run(proj, "code-generation", table);
    expect(unit.result.pass, unit.result.reason).toBe(true);

    let out = runFinal(proj);
    expect(out.reason).toBeUndefined();
    expect(out.pass).toBe(true);
    expect(out.coverage.map((entry) => entry.id)).toEqual(["FR1.1", "FR1.2", "FR2.1", "NFR1"]);
    expect(row(out, "FR1.1")).toEqual({ id: "FR1.1", covered: true, built_in: ["code-generation: src/app.ts"] });
    expect(row(out, "NFR1")).toEqual({ id: "NFR1", covered: true, through: ["code-generation: NFR1.1"] });

    trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ids,
      coverage: [
        { id: "FR1.1", status: "OK", target: "src/app.ts" },
        { id: "FR2.1", status: "OK", target: "src/missing.ts" },
        { id: "NFR1.1", status: "GAP" },
      ],
    });
    out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.uncovered).toEqual(["FR1.2", "FR2.1", "NFR1"]);
    expect(row(out, "NFR1")).toEqual({ id: "NFR1", covered: false, through: ["code-generation: NFR1.1"], not_built: ["code-generation: NFR1.1"] });
    expect(out.reason).toContain("FR2.1: target file does not exist: src/missing.ts");
  });

  test("a Unit owes the NFRx.y its NFR Requirements wrote, even when its table leaves one out or carries the parent row", () => {
    const proj = project();
    seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    write(proj, "construction/u2-profile/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.2 Sign reset links\n- NFR1.3 Expire reset links\n");
    let out = runFinal(proj);
    expect(out.uncovered).toEqual(["NFR1"]);
    expect(row(out, "NFR1")).toEqual({
      id: "NFR1",
      covered: false,
      through: ["u1-auth: NFR1.1", "u2-profile: NFR1.2", "u2-profile: NFR1.3"],
      not_built: ["u2-profile: NFR1.3"],
    });

    // The same ID in two Units is two requirements: one Unit's built NFR1.1
    // does not stand in for another's.
    write(proj, "construction/u2-profile/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Rate-limit reset requests\n- NFR1.2 Sign reset links\n");
    out = runFinal(proj);
    expect(row(out, "NFR1")?.not_built).toEqual(["u2-profile: NFR1.1"]);

    const direct = project();
    writeRequirements(direct, GROUPED);
    write(direct, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n- NFR1.2 Lock out\n");
    source(direct, "src/app.ts");
    const ids = ["FR1.1", "FR1.2", "FR2.1", "NFR1", "NFR1.1"];
    trace(direct, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: "src/app.ts" })),
    });
    out = runFinal(direct);
    expect(out.uncovered).toEqual(["NFR1"]);
    expect(row(out, "NFR1")).toEqual({
      id: "NFR1",
      covered: false,
      through: ["code-generation: NFR1.1", "code-generation: NFR1.2"],
      not_built: ["code-generation: NFR1.2"],
    });
  });

  // An N/A with its reason is settled, not unbuilt; one with no reason is not.
  test("with stories, an N/A with its reason at User Stories, or in every Unit's NFR Requirements, is settled", () => {
    const proj = project();
    seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    writeRequirements(proj, `${GROUPED}\n- NFR2 Data retention\n- FR3 Admin console\n`);
    type Row = { status: string; target?: string };
    const stories = (fr3: Row) => trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ["FR1.1", "FR1.2", "FR2.1", "FR3", "NFR1", "NFR2"],
      coverage: [
        { id: "FR1.1", status: "OK", target: "US1.1" },
        { id: "FR1.2", status: "OK", target: "US1.1" },
        { id: "FR2.1", status: "OK", target: "US1.2" },
        { id: "FR3", ...fr3 },
        { id: "NFR1", status: "Deferred", target: "nfr-requirements" },
        { id: "NFR2", status: "Deferred", target: "nfr-requirements" },
      ],
    });
    const nfr = (unit: string, child: string, nfr2: Row) => trace(proj, `construction/${unit}/nfr-requirements/traceability.json`, {
      stage: "nfr-requirements",
      unit,
      upstream_ids: ["NFR1", "NFR2"],
      coverage: [{ id: "NFR1", status: "OK", target: child }, { id: "NFR2", ...nfr2 }],
    });
    const tables = [
      ["user-stories", stories({ status: "N/A", target: "the admin console is another team's product" })],
      ["nfr-requirements", nfr("u1-auth", "NFR1.1", { status: "N/A", target: "this Unit stores no personal data" })],
      ["nfr-requirements", nfr("u2-profile", "NFR1.2", { status: "N/A", target: "reset tokens are never stored" })],
    ];
    for (const [stage, table] of tables) {
      const own = run(proj, stage, table);
      expect(own.result.pass, own.result.reason).toBe(true);
    }

    let out = runFinal(proj);
    expect(out.reason).toBeUndefined();
    expect(out.uncovered).toEqual([]);
    expect(out.pass).toBe(true);
    expect(row(out, "FR3")).toEqual({ id: "FR3", covered: true, not_applicable: ["user-stories: the admin console is another team's product"] });
    expect(row(out, "NFR2")).toEqual({
      id: "NFR2",
      covered: true,
      not_applicable: ["u1-auth/nfr-requirements: this Unit stores no personal data", "u2-profile/nfr-requirements: reset tokens are never stored"],
    });

    stories({ status: "N/A" });
    nfr("u2-profile", "NFR1.2", { status: "Deferred", target: "operations" });
    out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.uncovered).toEqual(["FR3", "NFR2"]);
    expect(row(out, "FR3")).toEqual({ id: "FR3", covered: false });
    expect(row(out, "NFR2")).toEqual({ id: "NFR2", covered: false });
  });

  test("a Code Generation N/A with its reason settles its criterion, what is built through it, and an FR's own row", () => {
    const proj = project();
    const tables = seedStoryPath(proj, { status: "N/A", target: "the identity provider sends reset links" });
    let own = run(proj, "code-generation", tables.profile);
    expect(own.result.pass, own.result.reason).toBe(true);
    let out = runFinal(proj);
    expect(out.uncovered).toEqual([]);
    expect(out.pass).toBe(true);
    expect(row(out, "FR2.1")).toEqual({ id: "FR2.1", covered: true, through: ["AC1.2.1"] });
    expect(row(out, "AC1.2.1")).toEqual({ id: "AC1.2.1", covered: true, not_applicable: ["u2-profile/code-generation: the identity provider sends reset links"] });

    // A Unit's own sub-requirement, settled in its own table.
    trace(proj, "construction/u2-profile/code-generation/traceability.json", {
      stage: "code-generation",
      unit: "u2-profile",
      upstream_ids: ["AC1.2.1", "NFR1.2"],
      coverage: [
        { id: "AC1.2.1", status: "OK", target: "src/profile/reset.ts" },
        { id: "NFR1.2", status: "N/A", target: "TLS ends at the load balancer" },
      ],
    });
    out = runFinal(proj);
    expect(out.pass).toBe(true);
    expect(row(out, "NFR1")).toEqual({
      id: "NFR1",
      covered: true,
      through: ["u1-auth: NFR1.1", "u2-profile: NFR1.2"],
      not_applicable: ["u2-profile: NFR1.2: TLS ends at the load balancer"],
    });
    write(proj, "construction/u2-profile/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.2 Sign reset links\n- NFR1.3 Expire reset links\n");
    expect(row(runFinal(proj), "NFR1")).toEqual({
      id: "NFR1",
      covered: false,
      through: ["u1-auth: NFR1.1", "u2-profile: NFR1.2", "u2-profile: NFR1.3"],
      not_built: ["u2-profile: NFR1.3"],
      not_applicable: ["u2-profile: NFR1.2: TLS ends at the load balancer"],
    });

    // Without stories, the latest stage that traced an ID decides: Code
    // Generation's Deferred after NFR Requirements' N/A leaves NFR2 unbuilt.
    const direct = project();
    writeRequirements(direct, `${GROUPED}\n- NFR2 Data retention\n`);
    write(direct, "construction/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n");
    const nfrTable = trace(direct, "construction/nfr-requirements/traceability.json", {
      stage: "nfr-requirements",
      upstream_ids: ["NFR1", "NFR2"],
      coverage: [{ id: "NFR1", status: "OK", target: "NFR1.1" }, { id: "NFR2", status: "N/A", target: "nothing is stored" }],
    });
    source(direct, "src/app.ts");
    const codeTable = (nfr2: { status: string; target?: string }) => trace(direct, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ["FR1.1", "FR1.2", "FR2.1", "NFR2", "NFR1.1"],
      coverage: [
        { id: "FR1.1", status: "OK", target: "src/app.ts" },
        { id: "FR1.2", status: "N/A", target: "the identity provider locks accounts" },
        { id: "FR2.1", status: "OK", target: "src/app.ts" },
        { id: "NFR2", ...nfr2 },
        { id: "NFR1.1", status: "OK", target: "src/app.ts" },
      ],
    });
    for (const [stage, table] of [["nfr-requirements", nfrTable], ["code-generation", codeTable({ status: "Deferred", target: "operations" })]]) {
      own = run(direct, stage, table);
      expect(own.result.pass, own.result.reason).toBe(true);
    }
    out = runFinal(direct);
    expect(out.uncovered).toEqual(["NFR2"]);
    expect(row(out, "FR1.2")).toEqual({ id: "FR1.2", covered: true, not_applicable: ["code-generation: the identity provider locks accounts"] });
    expect(row(out, "NFR2")).toEqual({ id: "NFR2", covered: false });

    codeTable({ status: "N/A", target: "the service keeps no records" });
    out = runFinal(direct);
    expect(out.pass).toBe(true);
    expect(row(out, "NFR2")).toEqual({ id: "NFR2", covered: true, not_applicable: ["code-generation: the service keeps no records"] });
  });

  test("a missing input is said, never read as built", () => {
    const proj = project();
    seedStoryPath(proj, { status: "OK", target: "src/profile/reset.ts" });
    rmSync(join(seededRecordDir(proj), "inception", "user-stories", "traceability.json"));
    const out = runFinal(proj);
    expect(out.pass).toBe(false);
    expect(out.reason).toContain("required upstream artifact is missing");
    expect(out.uncovered).toEqual(["FR1.1", "FR1.2", "FR2.1"]);
  });

  test("Build and Test's coverage gate runs this check instead of listing the IDs itself", () => {
    const stage = readFileSync(join(STAGES, "construction", "build-and-test.md"), "utf-8");
    expect(stage).toContain("{{INVOKE}} engine sensor-traceability --stage build-and-test");
    expect(stage).not.toContain("every `FR` and `NFR` from");
  });
});

// Requirements Analysis records the IDs it wrote in its own traceability.json,
// spelled as requirements.md spells them, each with its kind and a
// sub-requirement `of` its requirement. Every later reader takes FR and NFR IDs
// from that record, so a team's own form (FR-1) is traced as it is and nothing
// is reworded to fit a pattern.
describe("t281 the IDs Requirements Analysis records", () => {
  const TEAM_FORM = "# Requirements\n\n## Functional\n### FR-1: Sign up\n### FR-2: Browse\n\n## Non-functional\n### NFR-1: Security\n";
  const teamRecord: RecordedId[] = [
    { id: "FR-1", kind: "functional" },
    { id: "FR-2", kind: "functional" },
    { id: "NFR-1", kind: "non-functional" },
  ];

  function usTable(proj: string, ids: string[]): string {
    return trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ids,
      coverage: ids.map((id) =>
        id.startsWith("NFR") ? { id, status: "Deferred", target: "nfr-requirements" } : { id, status: "OK", target: "US1.1" }),
    });
  }

  test("a team's own spelling is traced as recorded", () => {
    const proj = project();
    seedUserStories(proj);
    write(proj, "inception/requirements-analysis/requirements.md", TEAM_FORM);
    record(proj, teamRecord);
    let out = run(proj, "user-stories", usTable(proj, ["FR-1", "FR-2", "NFR-1"]));
    expect(out.result.reason).toBeUndefined();
    expect(out.result.pass).toBe(true);

    out = run(proj, "user-stories", usTable(proj, ["FR-1", "NFR-1"]));
    expect(out.result.pass).toBe(false);
    expect(out.result.missing_from_upstream_ids).toEqual(["FR-2"]);
    expect(out.result.reason ?? "").not.toContain("no traceable IDs");
  });

  test("with no record a table also owes the IDs requirements.md spells as FR1 and NFR1; a team's own form adds no finding", () => {
    const proj = project();
    seedUserStories(proj);
    write(proj, "inception/requirements-analysis/requirements.md", TEAM_FORM);
    rmSync(join(seededRecordDir(proj), "inception", "requirements-analysis", "traceability.json"));
    let out = run(proj, "user-stories", usTable(proj, ["FR-1", "FR-2", "NFR-1"]));
    expect(out.result.reason).toBeUndefined();
    expect(out.result.pass).toBe(true);

    // As before the record, the ID patterns read requirements.md: FR2 is asked for.
    write(proj, "inception/requirements-analysis/requirements.md", "# Requirements\n\n- FR1 Sign up\n- FR2 Browse\n");
    out = run(proj, "user-stories", usTable(proj, ["FR1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["FR2"]);
    expect(out.result.pass).toBe(false);
  });

  test("a stage that traces one kind takes only that kind from the record", () => {
    const proj = project();
    record(proj, [{ id: "FR-1", kind: "functional" }, { id: "Q-SEC", kind: "non-functional" }]);
    const nfr = (ids: string[]) => trace(proj, "construction/nfr-requirements/traceability.json", {
      stage: "nfr-requirements",
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: `${id}.1` })),
    });
    let out = run(proj, "nfr-requirements", nfr(["Q-SEC"]));
    expect(out.result.pass, out.result.reason).toBe(true);
    write(proj, "construction/nfr-requirements/traceability.json", JSON.stringify({
      stage: "nfr-requirements",
      upstream_ids: ["FR-1"],
      coverage: [{ id: "FR-1", status: "N/A", target: "a functional requirement" }],
    }));
    out = run(proj, "nfr-requirements", join(seededRecordDir(proj), "construction", "nfr-requirements", "traceability.json"));
    expect(out.result.missing_from_upstream_ids).toEqual(["Q-SEC"]);

    const domain = trace(proj, "inception/domain-design/traceability.json", {
      stage: "domain-design",
      upstream_ids: ["FR-1"],
      coverage: [{ id: "FR-1", status: "OK", target: "Accounts" }],
    });
    out = run(proj, "domain-design", domain);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("a recorded sub-requirement's requirement comes from `of`, not from its spelling", () => {
    const proj = project();
    seedUserStories(proj);
    record(proj, [
      { id: "FR-1", kind: "functional" },
      { id: "FR-1a", kind: "functional", of: "FR-1" },
      { id: "FR-1b", kind: "functional", of: "FR-1" },
      { id: "NFR-1", kind: "non-functional" },
    ]);
    let out = run(proj, "user-stories", usTable(proj, ["FR-1a", "FR-1b", "NFR-1"]));
    expect(out.result.pass, out.result.reason).toBe(true);
    out = run(proj, "user-stories", usTable(proj, ["FR-1", "NFR-1"]));
    expect(out.result.missing_from_upstream_ids).toEqual(["FR-1a", "FR-1b"]);
  });

  test("a record whose shape is not exact is read as no record", () => {
    for (const ids of [
      [{ id: "FR-1", kind: "functional" }, { id: "FR-1", kind: "functional" }],
      [{ id: "FR-1", kind: "feature" }],
      [{ id: "FR-1", kind: "functional", of: "FR-9" }],
      [{ id: "", kind: "functional" }],
    ]) {
      const proj = project();
      seedUserStories(proj);
      write(proj, "inception/requirements-analysis/requirements.md", TEAM_FORM);
      record(proj, [...ids, { id: "FR-2", kind: "functional" }] as RecordedId[]);
      const out = run(proj, "user-stories", usTable(proj, ["FR-2"]));
      expect(out.result.pass, `${JSON.stringify(ids)}: ${out.result.reason}`).toBe(true);
    }
  });

  test("Build and Test reports the recorded IDs as they are spelled; with no record, the IDs the tables traced", () => {
    const proj = project();
    record(proj, teamRecord);
    const source = join(proj, "src", "app.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const app = true;\n");
    const ids = ["FR-1", "FR-2", "NFR-1"];
    trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ids,
      coverage: ids.map((id) => ({ id, status: "OK", target: "src/app.ts" })),
    });
    const final = () => JSON.parse(spawnSync("bun", [SCRIPT, "--stage", "build-and-test"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    }).stdout) as { pass: boolean; reason?: string; uncovered: string[]; coverage: Array<{ id: string; covered: boolean }> };
    let out = final();
    expect(out.reason).toBeUndefined();
    expect(out.pass).toBe(true);
    expect(out.coverage.map((entry) => entry.id)).toEqual(ids);

    rmSync(join(seededRecordDir(proj), "inception", "requirements-analysis", "traceability.json"));
    out = final();
    expect(out.reason).toBeUndefined();
    expect(out.pass).toBe(true);
    expect(out.coverage.map((entry) => entry.id)).toEqual(ids);
  });

  test("with no record and no stories, Build and Test reports a requirement requirements.md spells as FR2 that no table traced", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", "# Requirements\n\n- FR1 Sign up\n- FR2 Browse\n");
    const source = join(proj, "src", "app.ts");
    mkdirSync(join(source, ".."), { recursive: true });
    writeFileSync(source, "export const app = true;\n");
    trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ["FR1"],
      coverage: [{ id: "FR1", status: "OK", target: "src/app.ts" }],
    });
    const out = JSON.parse(spawnSync("bun", [SCRIPT, "--stage", "build-and-test"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    }).stdout) as { pass: boolean; reason?: string; uncovered: string[] };
    expect(out.reason).toBeUndefined();
    expect(out.uncovered).toEqual(["FR2"]);
    expect(out.pass).toBe(false);
  });

  test("Requirements Analysis declares the record and says how to write it; later stages start their table with the tool", () => {
    const source = readFileSync(join(STAGES, "inception", "requirements-analysis.md"), "utf-8").replace(/\r\n/g, "\n");
    const frontmatter = parseStageFrontmatter(source);
    // Not a required output: a run with no record still reviews and approves.
    expect(frontmatter.produces).not.toContain("traceability");
    expect(frontmatter.optional_produces).toContain("traceability");
    expect(frontmatter.sensors).not.toContain("traceability");
    expect(frontmatter.outputs).toContain("traceability.json");
    const step10 = source.slice(source.indexOf("### Step 10"), source.indexOf("### Step 11"));
    expect(step10).toContain('"ids"');
    expect(step10).toContain('"kind": "non-functional"');
    expect(step10).toContain('"of": "FR1"');
    for (const stage of [
      "inception/user-stories.md",
      "inception/domain-design.md",
      "inception/units-generation.md",
      "construction/functional-design.md",
      "construction/nfr-requirements.md",
      "construction/nfr-design.md",
      "construction/infrastructure-design.md",
      "construction/code-generation.md",
    ]) {
      const slug = stage.split("/")[1].replace(/\.md$/, "");
      expect(readFileSync(join(STAGES, stage), "utf-8"), stage).toContain(
        `{{INVOKE}} engine sensor-traceability --stage ${slug} --output-path`,
      );
      expect(readFileSync(join(STAGES, stage), "utf-8"), stage).toContain("--write-upstream");
    }
  });
});

// A later stage starts its table with the tool: every ID the check asks this
// stage for goes in `upstream_ids` with a GAP row, so the agent sets each row's
// status and target and cannot leave one out.
describe("t281 the table the tool starts (--write-upstream)", () => {
  interface Started {
    path?: string;
    written: boolean;
    upstream_ids: string[];
    added: string[];
    reason?: string;
  }

  function start(proj: string, stage: string, outputPath: string, windowsPath = false): { status: number | null; reply: Started; stderr: string } {
    const argPath = windowsPath ? outputPath.replace(/\//g, "\\") : outputPath;
    const spawned = spawnSync("bun", [SCRIPT, "--stage", stage, "--output-path", argPath, "--write-upstream"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    const stdout = spawned.stdout ?? "";
    expect(stdout.trim().split(/\r?\n/), spawned.stderr).toHaveLength(1);
    return { status: spawned.status, reply: JSON.parse(stdout) as Started, stderr: spawned.stderr ?? "" };
  }

  const GROUPED = "# Requirements\n\n## Functional\n### FR1: Login\n**FR1.1** Email\n**FR1.2** Lockout\n### FR2: Recovery\n**FR2.1** Reset link\n\n## Non-functional\n- NFR1 Security\n";

  test("writes every ID the check asks for, each with a GAP row, from the record", () => {
    const proj = project();
    seedUserStories(proj);
    writeRequirements(proj, GROUPED);
    const path = join(seededRecordDir(proj), "inception", "user-stories", "traceability.json");
    const started = start(proj, "user-stories", path, true);
    expect(started.status).toBe(0);
    expect(started.reply.written).toBe(true);
    expect(started.reply.upstream_ids).toEqual(["FR1.1", "FR1.2", "FR2.1", "NFR1"]);
    expect(started.reply.reason).toBeUndefined();
    const table = JSON.parse(readFileSync(path, "utf-8"));
    expect(table).toEqual({
      stage: "user-stories",
      upstream_ids: ["FR1.1", "FR1.2", "FR2.1", "NFR1"],
      coverage: ["FR1.1", "FR1.2", "FR2.1", "NFR1"].map((id) => ({ id, status: "GAP" })),
    });
    // Left as written, every row is a gap the check reports.
    expect(run(proj, "user-stories", path).result.gaps).toEqual(["FR1.1", "FR1.2", "FR2.1", "NFR1"]);
    table.coverage = table.coverage.map((row: { id: string }) =>
      row.id === "NFR1" ? { id: row.id, status: "Deferred", target: "nfr-requirements" } : { id: row.id, status: "OK", target: "US1.1" });
    writeFileSync(path, JSON.stringify(table));
    const out = run(proj, "user-stories", path);
    expect(out.result.pass, out.result.reason).toBe(true);
  });

  test("keeps what the table has, and writes nothing when nothing is missing", () => {
    const proj = project();
    seedUserStories(proj);
    writeRequirements(proj, GROUPED);
    const path = trace(proj, "inception/user-stories/traceability.json", {
      stage: "user-stories",
      upstream_ids: ["FR1.1"],
      coverage: [{ id: "FR1.1", status: "OK", target: "US1.1" }],
      reverse: [{ id: "US1.2", status: "N/A", target: "a support story" }],
    });
    const first = start(proj, "user-stories", path);
    expect(first.reply.written).toBe(true);
    expect(first.reply.added).toEqual(["FR1.2", "FR2.1", "NFR1"]);
    const table = JSON.parse(readFileSync(path, "utf-8"));
    expect(table.coverage[0]).toEqual({ id: "FR1.1", status: "OK", target: "US1.1" });
    expect(table.reverse).toEqual([{ id: "US1.2", status: "N/A", target: "a support story" }]);
    expect(table.upstream_ids).toEqual(["FR1.1", "FR1.2", "FR2.1", "NFR1"]);

    const bytes = readFileSync(path, "utf-8");
    const again = start(proj, "user-stories", path);
    expect(again.reply.written).toBe(false);
    expect(again.reply.added).toEqual([]);
    expect(readFileSync(path, "utf-8")).toBe(bytes);
  });

  test("a Unit's table lists its criteria, experience decisions, rules and NFR detail, with the Unit named", () => {
    const proj = project();
    seedUserStories(proj);
    seedUnits(proj);
    write(proj, "inception/refined-mockups/interaction-spec.md", [
      "# Interaction Spec",
      "",
      "- UX1.1.1 Sign in on one page, not a wizard [Q2]",
      "- UX1.1.2 A failed sign-in keeps the email and focuses the password [Q4]",
      "- UX1.2.1 The reset link opens the reset form directly [Q5]",
    ].join("\n"));
    write(proj, "construction/u1-auth/functional-design/rules.md", "# Rules\n\n- BR1.1 Validate credentials\n");
    write(proj, "construction/u1-auth/nfr-requirements/security-requirements.md", "# Security\n\n- NFR1.1 Hash passwords\n");
    const path = join(seededRecordDir(proj), "construction", "u1-auth", "code-generation", "traceability.json");
    const started = start(proj, "code-generation", path);
    expect(started.reply.upstream_ids).toEqual(["AC1.1.1", "AC1.1.2", "UX1.1.1", "UX1.1.2", "NFR1.1", "BR1.1"]);
    const table = JSON.parse(readFileSync(path, "utf-8"));
    expect(table.stage).toBe("code-generation");
    expect(table.unit).toBe("u1-auth");
  });

  test("never writes anything but this stage's own table in the record", () => {
    const proj = project();
    seedUserStories(proj);
    writeRequirements(proj, GROUPED);
    const outside = join(proj, "elsewhere", "user-stories", "traceability.json");
    const wrongFolder = join(seededRecordDir(proj), "inception", "domain-design", "traceability.json");
    const wrongName = join(seededRecordDir(proj), "inception", "user-stories", "stories.md");
    const before = readFileSync(wrongName, "utf-8");
    for (const path of [outside, wrongFolder, wrongName]) {
      const started = start(proj, "user-stories", path);
      expect(started.status, path).toBe(0);
      expect(started.reply.written, path).toBe(false);
      expect(started.reply.reason, path).toBeDefined();
    }
    expect(readdirSync(proj)).not.toContain("elsewhere");
    expect(readdirSync(join(seededRecordDir(proj), "inception"))).not.toContain("domain-design");
    expect(readFileSync(wrongName, "utf-8")).toBe(before);

    const notAnObject = trace(proj, "inception/user-stories/traceability.json", "[1, 2]", true);
    const started = start(proj, "user-stories", notAnObject);
    expect(started.reply.written).toBe(false);
    expect(started.reply.reason).toContain("JSON object");
    expect(readFileSync(notAnObject, "utf-8")).toBe("[1, 2]");
  });

  test("with no record it lists the IDs requirements.md spells as FR1 and NFR1, and says what to list when it finds none", () => {
    const proj = project();
    seedUserStories(proj);
    rmSync(join(seededRecordDir(proj), "inception", "requirements-analysis", "traceability.json"));
    const path = join(seededRecordDir(proj), "inception", "user-stories", "traceability.json");
    let started = start(proj, "user-stories", path);
    expect(started.reply.written).toBe(true);
    expect(started.reply.upstream_ids).toEqual(["FR1", "FR2", "NFR1"]);
    expect(started.reply.reason).toBeUndefined();

    const fresh = project();
    seedUserStories(fresh);
    rmSync(join(seededRecordDir(fresh), "inception", "requirements-analysis", "traceability.json"));
    write(fresh, "inception/requirements-analysis/requirements.md", "# Requirements\n\n### FR-1: Sign up\n\n### NFR-1: Security\n");
    started = start(fresh, "user-stories", join(seededRecordDir(fresh), "inception", "user-stories", "traceability.json"));
    expect(started.reply.written).toBe(false);
    expect(started.reply.upstream_ids).toEqual([]);
    expect(readdirSync(join(seededRecordDir(fresh), "inception", "user-stories"))).not.toContain("traceability.json");
    expect(started.reply.reason).toContain("Requirements Analysis recorded no requirement IDs");
    expect(started.reply.reason).toContain("every FR and NFR ID requirements.md defines");

    const nfr = start(fresh, "nfr-requirements", join(seededRecordDir(fresh), "construction", "nfr-requirements", "traceability.json"));
    expect(nfr.reply.reason).toContain("every NFR ID requirements.md defines");
  });

  test("the write mode needs a stage and an output path", () => {
    const proj = project();
    const spawned = spawnSync("bun", [SCRIPT, "--write-upstream", "--output-path", join(proj, "traceability.json")], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    expect(spawned.status).toBe(1);
    expect(spawned.stderr).toContain("--stage is required");
  });
});

// A repository beside the project that the work records for its review
// (`intent add-checkout ../shop-web`): a Code Generation target there is
// followed to its file by its path from the project or by the listing name the
// source listing gives it (`shop-web@checkout/<path>`). A target outside the
// project and every recorded checkout, and every target in a clone with no such
// record, keeps its finding.
describe("t281 a checkout recorded for the work's review", () => {
  // The shop project with its web repository beside it, recorded through the
  // record's one writer, in the shape `intent add-checkout ../shop-web` writes.
  function shop(recorded = true): { proj: string; web: string } {
    const base = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "t281-shop-")));
    projects.push(base);
    const proj = join(base, "shop");
    mkdirSync(proj);
    seedWorkspaceShell(proj);
    mkdirSync(join(seededStateFile(proj), ".."), { recursive: true });
    writeFileSync(seededStateFile(proj), "# State\n");
    const web = join(base, "shop-web");
    mkdirSync(join(web, "test"), { recursive: true });
    writeFileSync(join(web, "app.js"), "export const app = 1;\n");
    writeFileSync(join(web, "test", "app.test.js"), "// app\n");
    // Beside both folders: a listing name that climbs out of its checkout must not reach it.
    writeFileSync(join(base, "app.js"), "export const outside = 1;\n");
    if (recorded) writeRecordedSourceCheckouts(proj, [{ label: "shop-web", path: "../shop-web", real: web }]);
    return { proj, web };
  }

  function unitTable(proj: string, targets: string[]): string {
    seedUserStories(proj);
    seedUnits(proj);
    const ids = targets.map((_, n) => `AC1.1.${n + 1}`);
    return trace(proj, "construction/u1-auth/code-generation/traceability.json", {
      upstream_ids: ids,
      coverage: targets.map((target, n) => ({ id: ids[n], status: "OK", target })),
    });
  }

  test("a file there is found by its path from the project and by its listing name", () => {
    const { proj } = shop();
    const out = run(proj, "code-generation", unitTable(proj, [
      "../shop-web/app.js",
      "shop-web@checkout/app.js",
      "../shop-web/test/app.test.js",
      "shop-web@checkout/test/app.test.js",
    ]));
    expect(out.result.invalid_targets).toEqual([]);
  });

  test("a missing file there is said not to exist, by either spelling", () => {
    const { proj } = shop();
    const out = run(proj, "code-generation", unitTable(proj, ["../shop-web/missing.js", "shop-web@checkout/missing.js"]));
    expect(out.result.invalid_targets).toEqual([
      "AC1.1.1: target file does not exist: ../shop-web/missing.js",
      "AC1.1.2: target file does not exist: shop-web@checkout/missing.js",
    ]);
  });

  test("a target that is no recorded checkout's file keeps its finding", () => {
    const { proj, web } = shop();
    const out = run(proj, "code-generation", unitTable(proj, [
      "../elsewhere/app.js",
      join(web, "app.js"),
      "shop-api@checkout/app.js",
      "shop-web@checkout/../app.js",
      "shop-web@checkout//etc/app.js",
    ]));
    expect(out.result.invalid_targets).toEqual([
      "AC1.1.1: target escapes the project directory",
      "AC1.1.2: target must be a workspace-relative file path",
      "AC1.1.3: target file does not exist: shop-api@checkout/app.js",
      "AC1.1.4: target file does not exist: shop-web@checkout/../app.js",
      "AC1.1.5: target file does not exist: shop-web@checkout//etc/app.js",
    ]);
  });

  test("with no record, as in a teammate's clone, both spellings read as before", () => {
    const { proj } = shop(false);
    const out = run(proj, "code-generation", unitTable(proj, ["../shop-web/app.js", "shop-web@checkout/app.js"]));
    expect(out.result.invalid_targets).toEqual([
      "AC1.1.1: target escapes the project directory",
      "AC1.1.2: target file does not exist: shop-web@checkout/app.js",
    ]);
  });

  test("at Build and Test a requirement built there is built", () => {
    const { proj } = shop();
    writeRequirements(proj, "# Requirements\n\n## Functional\n- FR1 Wishlist\n- FR2 Wishlist count\n");
    trace(proj, "construction/code-generation/traceability.json", {
      stage: "code-generation",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "../shop-web/app.js" },
        { id: "FR2", status: "OK", target: "shop-web@checkout/app.js" },
      ],
    });
    const spawned = spawnSync("bun", [SCRIPT, "--stage", "build-and-test"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env: { ...process.env, AIDLC_PROJECT_DIR: proj },
    });
    expect(spawned.status, spawned.stderr).toBe(0);
    const out = JSON.parse(spawned.stdout) as { pass: boolean; reason?: string; coverage: Array<Record<string, unknown>> };
    expect(out.reason).toBeUndefined();
    expect(out.coverage).toEqual([
      { id: "FR1", covered: true, built_in: ["code-generation: ../shop-web/app.js"] },
      { id: "FR2", covered: true, built_in: ["code-generation: shop-web@checkout/app.js"] },
    ]);
  });
});
