// The launchdarkly plugin's content and composition. The shipped validator
// accepts the authored root; the packager's projection for Claude Code and Kiro
// IDE composes into a copy of that harness's install with no compose drops; its
// stages, scope and contributions land where the plugin says; the install's own
// dispatcher fires the plan check on a record; and doctor runs the plugin's
// checks.
//
// Run: bash tests/run-tests.sh --integration --filter 'plugin-launchdarkly'

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { harnessByName } from "../../../tests/harness/harness-matrix.ts";
import { composePluginFixture, validatePluginContent, walkMarkdownFiles } from "../../../tests/harness/plugin-kit.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../../../tests/harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const PLUGIN_ROOT = join(import.meta.dir, "..");

interface GraphNode {
  slug: string;
  phase: string;
  lead_agent: string;
  plugin?: string;
  scopes?: string[];
  produces?: string[];
  consumes?: { artifact: string; required: boolean }[];
  sensors_applicable?: { id: string; fire_on: string; default_severity: string }[];
}

type ScopeGrid = Record<string, { stages: Record<string, "EXECUTE" | "SKIP"> }>;

const FULL_INCEPTION_SCOPES = ["enterprise", "feature", "mvp", "classic", "workshop", "launchdarkly-release"];

const PLUGIN_STAGES: { slug: string; phase: string; lead: string; scopes: string[] }[] = [
  { slug: "launchdarkly-release-strategy", phase: "inception", lead: "launchdarkly-release-agent", scopes: FULL_INCEPTION_SCOPES },
  { slug: "launchdarkly-agentcontrol-design", phase: "inception", lead: "launchdarkly-agentcontrol-agent", scopes: FULL_INCEPTION_SCOPES },
  { slug: "launchdarkly-setup", phase: "construction", lead: "launchdarkly-release-agent", scopes: FULL_INCEPTION_SCOPES },
  {
    slug: "launchdarkly-release-review",
    phase: "operation",
    lead: "launchdarkly-release-agent",
    scopes: ["enterprise", "feature", "workshop", "launchdarkly-release"],
  },
];

// The lean line the plugin's own scope runs: initialization, the flagged
// change, and its release.
const RELEASE_SCOPE_LINE = [
  "workspace-scaffold",
  "workspace-detection",
  "state-init",
  "reverse-engineering",
  "requirements-analysis",
  "launchdarkly-release-strategy",
  "launchdarkly-agentcontrol-design",
  "code-generation",
  "build-and-test",
  "launchdarkly-setup",
  "deployment-pipeline",
  "deployment-execution",
  "observability-setup",
  "launchdarkly-release-review",
];

const VALID_STRATEGY = {
  schema_version: 1,
  project_key: "checkout",
  flags: [
    {
      key: "new-checkout-flow",
      name: "New checkout flow",
      kind: "boolean",
      temporary: true,
      fallback: false,
      units: ["checkout-service"],
      cleanup: "Remove once launched in production for 14 days",
      release: {
        recorded_by: "aidlc",
        mode: "custom",
        flag_release_plan: null,
        environments: [
          { key: "staging", intent: "release", trigger: "webhook", release_plan: null },
          { key: "production", intent: "hold", trigger: "manual", release_plan: null },
        ],
      },
    },
  ],
};

function strategyMarkdown(record: unknown): string {
  return `# LaunchDarkly Release Strategy\n\n## Flags\n\nOne flag.\n\n## Record\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;
}

test("the shipped validator accepts the authored plugin root", () => {
  expect(validatePluginContent(PLUGIN_ROOT)).toEqual([]);
});

for (const harness of ["claude", "kiro-ide"] as const) {
  const harnessDir = harnessByName(harness).manifest.harnessDir;

  describe(`${harness} projection`, () => {
    let scratch = "";
    let project = "";
    let installed = "";
    let graph: GraphNode[] = [];
    let grid: ScopeGrid = {};
    let dropLogs = "";

    beforeAll(() => {
      scratch = mkdtempSync(join(tmpdir(), `aidlc-launchdarkly-plugin-${harness}-`));
      const fixture = composePluginFixture({ plugin: "launchdarkly", harness, projectDir: join(scratch, "project") });
      dropLogs = fixture.dropLogs;
      project = fixture.projectDir;
      installed = join(project, harnessDir);
      const data = join(installed, "tools", "data");
      graph = JSON.parse(readFileSync(join(data, "stage-graph.json"), "utf-8")) as GraphNode[];
      grid = JSON.parse(readFileSync(join(data, "scope-grid.json"), "utf-8")) as ScopeGrid;
    });

    afterAll(() => {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    test("composes with an empty drop log", () => {
      expect(dropLogs).toBe("");
    });

    test("adds its four stages in the phase, lead and scopes each names", () => {
      for (const expected of PLUGIN_STAGES) {
        const stage = graph.find((node) => node.slug === expected.slug);
        expect(stage?.phase, expected.slug).toBe(expected.phase);
        expect(stage?.lead_agent, expected.slug).toBe(expected.lead);
        expect(stage?.plugin, expected.slug).toBe("launchdarkly");
        expect(stage?.scopes, expected.slug).toEqual(expected.scopes);
      }
    });

    test("the launchdarkly-release scope runs the flagged-change line and nothing else", () => {
      const line = Object.entries(grid["launchdarkly-release"]?.stages ?? {})
        .filter(([, verdict]) => verdict === "EXECUTE")
        .map(([slug]) => slug);
      expect(line).toEqual(RELEASE_SCOPE_LINE);
    });

    test("leaves the incremental scopes as they were", () => {
      for (const scope of ["bugfix", "refactor", "security-patch", "express", "poc", "infra"]) {
        const added = Object.entries(grid[scope]?.stages ?? {}).filter(
          ([slug, verdict]) => slug.startsWith("launchdarkly-") && verdict === "EXECUTE",
        );
        expect(added, scope).toEqual([]);
      }
    });

    test("Build and Test writes the flag test matrix and runs the advisory plan check", () => {
      const stage = graph.find((node) => node.slug === "build-and-test");
      expect(stage?.produces).toContain("launchdarkly-flag-test-matrix");
      const sensor = stage?.sensors_applicable?.find((entry) => entry.id === "launchdarkly-plan-check");
      expect(sensor?.fire_on).toBe("gate");
      expect(sensor?.default_severity).toBe("advisory");
    });

    test("Code Generation reads the release strategy and the AgentControl design", () => {
      const stage = graph.find((node) => node.slug === "code-generation");
      expect(stage?.consumes).toContainEqual({ artifact: "launchdarkly-release-strategy", required: false });
      expect(stage?.consumes).toContainEqual({ artifact: "launchdarkly-agentcontrol-design", required: false });
    });

    test("every launchdarkly step lands before its target stage's Completion Handoff", () => {
      const stagesDir = join(installed, "aidlc-common", "stages");
      const composed = walkMarkdownFiles(stagesDir).filter(
        (file) => !basename(file).startsWith("launchdarkly-") && readFileSync(file, "utf-8").includes("(launchdarkly):"),
      );
      expect(composed.length).toBe(6);
      const late: string[] = [];
      for (const file of composed) {
        const text = readFileSync(file, "utf-8").replace(/\r\n/g, "\n");
        const handoff = text.search(/^### Step \d+: Completion Handoff\b/m);
        expect(handoff, file).toBeGreaterThan(-1);
        for (const step of text.matchAll(/^### Step[^\n]*\(launchdarkly\):[^\n]*$/gm)) {
          if ((step.index ?? 0) > handoff) late.push(`${file.slice(stagesDir.length + 1)}: ${step[0]}`);
        }
      }
      expect(late).toEqual([]);
    });

    test("the developer agent gets the wiring rule and the knowledge it points to", () => {
      const persona = readFileSync(join(installed, "agents", "aidlc-developer-agent.md"), "utf-8");
      expect(persona).toContain("**LaunchDarkly wiring (launchdarkly plugin");
      expect(persona).toContain("**Works with (launchdarkly)**");
      expect(existsSync(join(installed, "knowledge", "aidlc-developer-agent", "launchdarkly-sdk-wiring.md"))).toBe(true);
    });

    test("the section templates reach the space's memory", () => {
      const templates = join(project, "aidlc", "spaces", "default", "memory", "templates");
      for (const name of [
        "launchdarkly-release-strategy.md",
        "launchdarkly-agentcontrol-design.md",
        "launchdarkly-setup-record.md",
        "launchdarkly-flag-test-matrix.md",
        "launchdarkly-release-review.md",
      ]) {
        expect(readFileSync(join(templates, name), "utf-8")).toBe(
          readFileSync(join(PLUGIN_ROOT, "memory", "templates", name), "utf-8"),
        );
      }
    });

    test("the install's dispatcher fires the plan check: a sound record passes, a held environment that would start fails", () => {
      const record = join(
        project,
        "aidlc-docs",
        "inception",
        "launchdarkly-release-strategy",
        "launchdarkly-release-strategy.md",
      );
      mkdirSync(dirname(record), { recursive: true });
      const fire = (): string => {
        const run = spawnSync(
          process.execPath,
          [
            join(installed, "tools", "aidlc-sensor.ts"),
            "fire",
            "launchdarkly-plan-check",
            "--stage",
            "launchdarkly-release-strategy",
            "--output-path",
            record,
          ],
          {
            cwd: project,
            encoding: "utf-8",
            env: { ...process.env, AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project },
            timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          },
        );
        expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
        return (JSON.parse(run.stdout) as { result: string }).result;
      };
      writeFileSync(record, strategyMarkdown(VALID_STRATEGY));
      expect(fire()).toBe("passed");
      const held = structuredClone(VALID_STRATEGY);
      held.flags[0].release.environments[1].trigger = "flag_eval";
      writeFileSync(record, strategyMarkdown(held));
      expect(fire()).toBe("failed");
    });

    if (harness === "claude") {
      test("doctor runs the plugin's checks and finds nothing wrong", () => {
        const doctor = spawnSync(
          process.execPath,
          [join(installed, "tools", "aidlc-utility.ts"), "doctor", "--verbose", "--project-dir", project],
          {
            cwd: project,
            encoding: "utf-8",
            env: {
              ...process.env,
              CLAUDE_PROJECT_DIR: project,
              AIDLC_HARNESS_DIR: harnessDir,
              AIDLC_PLUGIN_DOCTOR_TIMEOUT_MS: String(remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)),
            },
            timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          },
        );
        expect(doctor.status, `${doctor.stdout ?? ""}${doctor.stderr ?? ""}`).toBe(0);
        expect(doctor.stdout).toContain("Plugin check (launchdarkly):");
      });
    }
  });
}
