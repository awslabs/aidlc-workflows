// covers: stage:inception/units-generation

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject, createTestProject, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SENSOR = join(import.meta.dir, "../../core/tools/aidlc-sensor-traceability.ts");
const projects: string[] = [];
afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop()!);
});

function write(proj: string, relative: string, content: string): string {
  const path = join(seededRecordDir(proj), ...relative.split("/"));
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function project(): string {
  const proj = createTestProject();
  projects.push(proj);
  mkdirSync(join(seededStateFile(proj), ".."), { recursive: true });
  writeFileSync(seededStateFile(proj), "# State\n");
  write(proj, "inception/units-generation/unit-of-work.md", [
    "| Unit ID | Directory | Purpose |",
    "|---|---|---|",
    "| U1 | u1-auth | Authentication |",
    "| U2 | u2-recovery | Recovery |",
  ].join("\n"));
  write(proj, "inception/units-generation/unit-of-work-dependency.md", [
    "```yaml",
    "units:",
    "  - name: u1-auth",
    "    kind: service",
    "    depends_on: []",
    "  - name: u2-recovery",
    "    kind: service",
    "    depends_on: [u1-auth]",
    "```",
  ].join("\n"));
  return proj;
}

function run(proj: string, stage: string, outputPath: string): { pass: boolean; invalid_targets: string[]; missing_from_upstream_ids: string[]; reason?: string } {
  const spawned = spawnSync("bun", [SENSOR, "--stage", stage, "--output-path", outputPath], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    cwd: proj,
    env: { ...process.env, AIDLC_PROJECT_DIR: proj },
  });
  return JSON.parse(spawned.stdout);
}

function storyMap(proj: string, rows: string[]): void {
  write(proj, "inception/units-generation/unit-of-work-story-map.md", [
    "| Item | Unit ID | Directory |",
    "|---|---|---|",
    ...rows,
  ].join("\n"));
}

function domainDesign(proj: string, ids: string[]): string {
  return write(proj, "inception/domain-design/traceability.json", JSON.stringify({
    stage: "domain-design",
    upstream_ids: ids,
    coverage: ids.map((id) => ({ id, status: "OK", target: "AuthService" })),
  }));
}

describe("t-traceability-id-boundary a longer token is not read as the ID it starts with", () => {
  test("requirements.md: FR2.7a and FR3.1.2 add no FR2 or FR3.1 and are reported with the form to write", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", [
      "- FR1 Login",
      "- FR2.7a Reset by email",
      "- FR3.1.2 Lock after five failures",
    ].join("\n"));
    const out = run(proj, "domain-design", domainDesign(proj, ["FR1"]));
    expect(out.missing_from_upstream_ids).toEqual([]);
    expect(out.pass).toBe(false);
    expect(out.reason).toBe(
      "requirements.md writes FR2.7a, which is not read as an ID: write it as FR{n} or FR{n}.{m}; " +
        "requirements.md writes FR3.1.2, which is not read as an ID: write it as FR{n} or FR{n}.{m}",
    );
  });

  test("requirements.md: IDs in the forms the sensor reads are not reported", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", [
      "- **FR1** Login (see FR1.2)",
      "- FR1.2 Remember me, as in FR1.",
      "- NFR3 Fast, and NFR3.1 under 200 ms",
      "- US1.2.3 and AC1.1.1a are not read here",
    ].join("\n"));
    const out = run(proj, "domain-design", domainDesign(proj, ["FR1.2"]));
    expect(out.reason).toBeUndefined();
    expect(out.pass).toBe(true);
  });

  test("stories.md: US1.1a is reported with the form to write", () => {
    const proj = project();
    write(proj, "inception/user-stories/stories.md", "## US1.1 Login\n## US1.1a Login with a passkey\n");
    const out = run(proj, "domain-design", domainDesign(proj, ["US1.1"]));
    expect(out.reason).toBe("stories.md writes US1.1a, which is not read as an ID: write it as US{n}.{m}");
  });

  test("story map: a FR2.7a row does not map FR2, a US1.2.3 row does not map US1.2, and each is reported", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", "- FR1 Login\n- FR2 Recovery\n");
    storyMap(proj, ["| FR1 | U1 | u1-auth |", "| FR2.7a | U2 | u2-recovery |"]);
    const file = write(proj, "inception/units-generation/traceability.json", JSON.stringify({
      stage: "units-generation",
      upstream_ids: ["FR1", "FR2"],
      coverage: [
        { id: "FR1", status: "OK", target: "U1" },
        { id: "FR2", status: "OK", target: "U2" },
      ],
    }));
    let out = run(proj, "units-generation", file);
    expect(out.invalid_targets).toEqual(['FR2: target "U2" is not mapped in unit-of-work-story-map.md']);
    expect(out.reason).toBe("unit-of-work-story-map.md writes FR2.7a, which is not read as an ID: write it as FR{n} or FR{n}.{m}");

    write(proj, "inception/user-stories/stories.md", "## US1.1 Login\n## US1.2 Recovery\n");
    storyMap(proj, ["| US1.1 | U1 | u1-auth |", "| US1.2.3 | U2 | u2-recovery |"]);
    write(proj, "inception/units-generation/traceability.json", JSON.stringify({
      stage: "units-generation",
      upstream_ids: ["US1.1", "US1.2"],
      coverage: [
        { id: "US1.1", status: "OK", target: "U1" },
        { id: "US1.2", status: "OK", target: "U2" },
      ],
    }));
    out = run(proj, "units-generation", file);
    expect(out.invalid_targets).toEqual(['US1.2: target "U2" is not mapped in unit-of-work-story-map.md']);
    expect(out.reason).toBe("unit-of-work-story-map.md writes US1.2.3, which is not read as an ID: write it as US{n}.{m}");
  });

  test("requirements.md: a longer token the table lists as its own ID is read and not reported", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", "- FR1 Login\n- FR2.7a Reset by email\n");
    const out = run(proj, "domain-design", domainDesign(proj, ["FR1", "FR2.7a"]));
    expect(out.reason).toBeUndefined();
    expect(out.pass).toBe(true);
  });

  test("interaction-spec.md: UX1.1.1.2 is not read as UX1.1.1 and is reported with the form to write", () => {
    const proj = project();
    write(proj, "inception/user-stories/stories.md", "## US1.1 Login\n- AC1.1.1 Signs in with an email and a password\n");
    storyMap(proj, ["| US1.1 | U1 | u1-auth |"]);
    const spec = write(proj, "inception/refined-mockups/interaction-spec.md", "# Interaction Spec\n\n- UX1.1.1.2 A failed sign-in keeps the email\n");
    let out = run(proj, "refined-mockups", spec);
    expect(out.pass).toBe(false);
    expect(out.reason).toBe("interaction-spec.md writes UX1.1.1.2, which is not read as an ID: write it as UX{x}.{y}.{n}");

    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "auth.ts"), "export const auth = true;\n");
    const table = write(proj, "construction/u1-auth/code-generation/traceability.json", JSON.stringify({
      stage: "code-generation",
      unit: "u1-auth",
      upstream_ids: ["AC1.1.1"],
      coverage: [{ id: "AC1.1.1", status: "OK", target: "src/auth.ts" }],
    }));
    out = run(proj, "code-generation", table);
    expect(out.missing_from_upstream_ids).toEqual([]);
  });

  test("units-generation: a target naming two Units says to name exactly one from the ID's row", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", "- FR1 Login\n");
    storyMap(proj, ["| FR1 | U1; U2 | u1-auth; u2-recovery |"]);
    const file = write(proj, "inception/units-generation/traceability.json", JSON.stringify({
      stage: "units-generation",
      upstream_ids: ["FR1"],
      coverage: [{ id: "FR1", status: "OK", target: "U1, U2" }],
    }));
    const out = run(proj, "units-generation", file);
    expect(out.invalid_targets).toEqual([
      'FR1: target "U1, U2" must name exactly one Unit from FR1\'s row in unit-of-work-story-map.md, by its ID or directory; ' +
        "every Unit on that row is still asked for FR1",
    ]);
  });
});
