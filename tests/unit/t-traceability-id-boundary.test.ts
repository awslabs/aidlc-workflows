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

function run(proj: string, stage: string, outputPath: string): { pass: boolean; invalid_targets: string[]; missing_from_upstream_ids: string[] } {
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

describe("t-traceability-id-boundary a longer token is not read as the ID it starts with", () => {
  test("requirements.md: FR2.7a and FR3.1.2 add no FR2 or FR3.1", () => {
    const proj = project();
    write(proj, "inception/requirements-analysis/requirements.md", [
      "- FR1 Login",
      "- FR2.7a Reset by email",
      "- FR3.1.2 Lock after five failures",
    ].join("\n"));
    const file = write(proj, "inception/domain-design/traceability.json", JSON.stringify({
      stage: "domain-design",
      upstream_ids: ["FR1"],
      coverage: [{ id: "FR1", status: "OK", target: "AuthService" }],
    }));
    const out = run(proj, "domain-design", file);
    expect(out.missing_from_upstream_ids).toEqual([]);
    expect(out.pass).toBe(true);
  });

  test("story map: a FR2.7a row does not map FR2, a US1.2.3 row does not map US1.2", () => {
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
  });
});
