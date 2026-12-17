// The launchdarkly-plan-check worker: what it reports on each record it reads,
// that the record examples the stages show the agent pass it, that it passes
// every other file through, and that it honors the main(argv) contract the
// native engine relies on when it imports a worker and calls main.
//
// Run: bash tests/run-tests.sh --integration --filter 'plugin-launchdarkly'

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkDesign,
  checkFile,
  checkStrategy,
  extractRecord,
} from "../tools/aidlc-sensor-launchdarkly-plan-check.ts";

const PLUGIN_ROOT = join(import.meta.dir, "..");
const WORKER = join(PLUGIN_ROOT, "tools", "aidlc-sensor-launchdarkly-plan-check.ts");

type Json = Record<string, unknown>;
// biome-ignore lint/suspicious/noExplicitAny: the cases edit records of loose shape
type Loose = any;

function strategy(): Json {
  return {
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
            { key: "production", intent: "hold", trigger: "manual", release_plan: "prod-guarded", not_before: null },
          ],
        },
        metrics: [
          { key: "checkout-error-rate", status: "exists" },
          {
            key: "checkout-completed",
            status: "planned",
            event_key: "checkout-completed",
            measure_type: "occurrence",
            success_criteria: "HigherThanBaseline",
          },
        ],
      },
    ],
    unflagged: [{ change: "FR7 receipt wording", reason: "Copy change with no new code path" }],
  };
}

function design(): Json {
  return {
    schema_version: 1,
    project_key: "support",
    configs: [
      {
        key: "ticket-summary",
        name: "Ticket summary",
        mode: "completion",
        units: ["support-api"],
        variations: [
          { key: "baseline", role: "baseline", provider: "Anthropic", model: "claude-sonnet-4-5" },
          { key: "haiku-cost-test", role: "candidate", provider: "Anthropic", model: "claude-haiku-4-5" },
        ],
        fallback: "baseline",
        judges: [{ metric: "$ld:ai:judge:relevance", sampling_rate: 0.1 }],
        rollout: { serve: "baseline", candidate: "haiku-cost-test", method: "percentage" },
      },
    ],
  };
}

function matrix(): Json {
  return {
    schema_version: 1,
    flags: [{ key: "new-checkout-flow", on: "pass", off: "pass", fallback: "pass", tests: ["checkout.test.ts: flag on"] }],
    configs: [{ key: "ticket-summary", served: "pass", fallback: "pass", tests: ["test_summary.py::test_served"] }],
  };
}

// Deep-edit a fresh copy without the record's own types getting in the way.
function edit(record: Json, change: (r: Loose) => void): Json {
  const copy = structuredClone(record);
  change(copy);
  return copy;
}

const recordMarkdown = (record: unknown): string =>
  `# Record test\n\n## Summary\n\nText.\n\n## Record\n\n\`\`\`json\n${JSON.stringify(record, null, 2)}\n\`\`\`\n`;

// The first json fence after the given marker in an authored plugin file: the
// example record a stage shows the agent.
function exampleRecord(relativePath: string, after: string): Json {
  const text = readFileSync(join(PLUGIN_ROOT, relativePath), "utf-8");
  const from = text.indexOf(after);
  expect(from, `${relativePath} has "${after}"`).toBeGreaterThan(-1);
  const match = text.slice(from).match(/```json\n([\s\S]*?)\n```/);
  expect(match, `${relativePath} has a json example`).not.toBeNull();
  return JSON.parse(match?.[1] ?? "null") as Json;
}

describe("the example records the plugin shows the agent pass the check", () => {
  test("the release strategy example", () => {
    expect(checkStrategy(exampleRecord("stages/inception/launchdarkly-release-strategy.md", "`## Record`"))).toEqual([]);
  });

  test("the AgentControl design example", () => {
    expect(checkDesign(exampleRecord("stages/inception/launchdarkly-agentcontrol-design.md", "`## Record`"))).toEqual([]);
  });

  test("the flag test matrix example", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-ld-matrix-example-"));
    try {
      const path = join(dir, "construction", "build-and-test", "launchdarkly-flag-test-matrix.md");
      mkdirSync(join(dir, "construction", "build-and-test"), { recursive: true });
      writeFileSync(path, recordMarkdown(exampleRecord("contributions/construction/build-and-test.md", "`## Record`")));
      expect(checkFile(path).findings).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release strategy", () => {
  test("a sound strategy passes", () => {
    expect(checkStrategy(strategy())).toEqual([]);
  });

  const cases: [string, (r: Loose) => void, string][] = [
    ["a key LaunchDarkly refuses", (r) => { r.flags[0].key = "new checkout"; }, "key must use only letters"],
    ["the same flag twice", (r) => { r.flags.push(structuredClone(r.flags[0])); }, "flag new-checkout-flow is listed twice"],
    ["no fallback", (r) => { delete r.flags[0].fallback; }, "fallback is missing"],
    ["a boolean flag with a string fallback", (r) => { r.flags[0].fallback = "off"; }, "fallback must be true or false"],
    ["a temporary flag that falls back to the new behavior", (r) => { r.flags[0].fallback = true; }, "should fall back to false"],
    ["a temporary flag with no way out", (r) => { delete r.flags[0].cleanup; }, "needs a cleanup condition"],
    ["a held environment with a trigger that starts it", (r) => { r.flags[0].release.environments[1].trigger = "webhook"; }, "production is held but its webhook trigger would start it"],
    ["a released environment that waits for a person", (r) => { r.flags[0].release.environments[0].trigger = "manual"; }, "staging is marked release but its manual trigger waits for a person"],
    ["a promotion first", (r) => { r.flags[0].release.environments[0].trigger = "promotion"; }, "the first environment of a release cannot use the promotion trigger"],
    [
      "a release that promotes from a held environment",
      (r) => {
        r.flags[0].release.environments.push({ key: "eu-production", intent: "release", trigger: "promotion", release_plan: null });
      },
      "eu-production is marked release but promotes from a held environment",
    ],
    ["a dated start on a trigger that ignores dates", (r) => { r.flags[0].release.environments[0].not_before = "2027-01-04"; }, "a dated environment needs the manual trigger"],
    ["a plan release with no plan", (r) => { r.flags[0].release.mode = "plan"; }, "a plan release names its flag release plan key"],
    ["a custom release naming a plan", (r) => { r.flags[0].release.flag_release_plan = "standard"; }, "a custom release names no flag release plan"],
    ["an unknown recorder", (r) => { r.flags[0].release.recorded_by = "someone"; }, "recorded_by must be aidlc or github-app"],
    ["an immediate environment with a plan", (r) => { r.flags[0].release.environments[1].immediate = true; }, "an immediate environment names no release plan"],
    ["the same environment twice", (r) => { r.flags[0].release.environments[1].key = "staging"; }, "staging is listed twice"],
    ["a planned metric create-metric cannot create", (r) => { delete r.flags[0].metrics[1].success_criteria; }, "success_criteria must be HigherThanBaseline or LowerThanBaseline"],
    ["a planned metric with no event", (r) => { delete r.flags[0].metrics[1].event_key; }, "needs the event_key the code sends"],
    ["an unflagged change with no reason", (r) => { delete r.unflagged[0].reason; }, "needs the change and the reason"],
    ["no project", (r) => { r.project_key = ""; }, "project_key must be a LaunchDarkly project key"],
  ];

  for (const [name, change, finding] of cases) {
    test(`reports ${name}`, () => {
      const findings = checkStrategy(edit(strategy(), change));
      expect(findings.some((f) => f.includes(finding)), findings.join("\n")).toBe(true);
    });
  }

  test("an excluded environment needs no trigger", () => {
    const record = edit(strategy(), (r) => {
      r.flags[0].release.environments.push({ key: "sandbox", intent: "excluded" });
    });
    expect(checkStrategy(record)).toEqual([]);
  });
});

describe("AgentControl design", () => {
  test("a sound design passes", () => {
    expect(checkDesign(design())).toEqual([]);
  });

  const cases: [string, (r: Loose) => void, string][] = [
    ["an unknown mode", (r) => { r.configs[0].mode = "chat"; }, "mode must be completion or agent"],
    ["a variation the SDK refuses", (r) => { delete r.configs[0].variations[0].provider; }, "variation baseline names no provider"],
    ["a variation with no model", (r) => { delete r.configs[0].variations[1].model; }, "variation haiku-cost-test names no model"],
    ["a fallback that is no variation", (r) => { r.configs[0].fallback = "gpt"; }, 'fallback must name one of its variations, or be "disabled"'],
    ["a rollout with no candidate", (r) => { delete r.configs[0].rollout.candidate; }, "a percentage rollout names its candidate variation"],
    ["a candidate already served", (r) => { r.configs[0].rollout.candidate = "baseline"; }, "the candidate variation is the one already served"],
    ["a judge with no metric key", (r) => { r.configs[0].judges[0].metric = "relevance"; }, 'starts with "$ld:ai:judge:"'],
    ["a judge sampling every response twice", (r) => { r.configs[0].judges[0].sampling_rate = 2; }, "sampling_rate above 0 and at most 1"],
    ["no variations", (r) => { r.configs[0].variations = []; }, "at least one variation is needed"],
  ];

  for (const [name, change, finding] of cases) {
    test(`reports ${name}`, () => {
      const findings = checkDesign(edit(design(), change));
      expect(findings.some((f) => f.includes(finding)), findings.join("\n")).toBe(true);
    });
  }

  test('a "disabled" fallback with no rollout passes', () => {
    const record = edit(design(), (r) => {
      r.configs[0].fallback = "disabled";
      r.configs[0].rollout = { serve: "baseline", method: "none" };
    });
    expect(checkDesign(record)).toEqual([]);
  });
});

describe("flag test matrix", () => {
  let work = "";
  let matrixPath = "";

  // A work's record folder with the strategy and design beside the matrix.
  function writeWork(matrixRecord: Json, withPlans = true): void {
    rmSync(work, { recursive: true, force: true });
    const put = (parts: string[], record: Json): string => {
      const dir = join(work, ...parts.slice(0, -1));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, parts[parts.length - 1]);
      writeFileSync(path, recordMarkdown(record));
      return path;
    };
    if (withPlans) {
      put(["inception", "launchdarkly-release-strategy", "launchdarkly-release-strategy.md"], strategy());
      put(["inception", "launchdarkly-agentcontrol-design", "launchdarkly-agentcontrol-design.md"], design());
    }
    matrixPath = put(["construction", "build-and-test", "launchdarkly-flag-test-matrix.md"], matrixRecord);
  }

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "aidlc-ld-matrix-"));
  });

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  test("every planned flag and config tested on every path passes", () => {
    writeWork(matrix());
    expect(checkFile(matrixPath)).toEqual({ pass: true, findings: [], findings_count: 0 });
  });

  test("reports a planned flag the matrix leaves out, and an entry nothing plans", () => {
    writeWork(edit(matrix(), (r) => { r.flags[0].key = "old-checkout-flow"; }));
    const { findings } = checkFile(matrixPath);
    expect(findings).toContain("flag new-checkout-flow is in the release strategy but not in the test matrix");
    expect(findings).toContain("flag old-checkout-flow is in the test matrix but not in the release strategy");
  });

  test("reports a failing path, an untested path, and an entry with no tests", () => {
    writeWork(
      edit(matrix(), (r) => {
        r.flags[0].off = "fail";
        r.configs[0].fallback = "not-run";
        r.configs[0].tests = [];
      }),
    );
    const { findings } = checkFile(matrixPath);
    expect(findings).toContain("flag new-checkout-flow: the off path is failing");
    expect(findings).toContain("config ticket-summary: the fallback path is not tested");
    expect(findings).toContain("config ticket-summary: name the tests that cover it");
  });

  test("without the plans on disk it checks the matrix alone", () => {
    writeWork(edit(matrix(), (r) => { r.flags[0].key = "old-checkout-flow"; }), false);
    expect(checkFile(matrixPath).findings).toEqual([]);
  });

  test("nothing planned and nothing listed passes", () => {
    writeWork({ schema_version: 1, flags: [], configs: [] }, false);
    expect(checkFile(matrixPath).pass).toBe(true);
  });
});

describe("reading the record", () => {
  test("finds the json block under ## Record and counts every json block", () => {
    const text = "# T\n\n```json\n{\"a\":1}\n```\n\n## Record\n\n```json\n{\"b\":2}\n```\n";
    const record = extractRecord(text);
    expect(record.json).toBe('{"b":2}');
    expect(record.jsonFences).toBe(2);
    expect(record.hasRecordHeading).toBe(true);
  });

  test("ignores a heading or a fence inside another fence", () => {
    const text = "# T\n\n````markdown\n## Record\n\n```json\n{\"inner\":true}\n```\n````\n\n## Record\n\n```json\n{\"outer\":true}\n```\n";
    const record = extractRecord(text);
    expect(record.json).toBe('{"outer":true}');
    expect(record.jsonFences).toBe(1);
  });

  test("reads a Record heading with an emoji in front and CRLF line ends", () => {
    const record = extractRecord("# T\r\n\r\n## 🧾 Record\r\n\r\n```json\r\n{\"c\":3}\r\n```\r\n");
    expect(record.json).toBe('{"c":3}');
  });

  test("reports a missing section, a missing block, two blocks, and invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-ld-record-"));
    try {
      const path = join(dir, "launchdarkly-release-strategy.md");
      const findingsFor = (text: string): string[] => {
        writeFileSync(path, text);
        return checkFile(path).findings;
      };
      expect(findingsFor("# T\n\n## Flags\n")).toEqual(['launchdarkly-release-strategy.md: no "## Record" section']);
      expect(findingsFor("# T\n\n## Record\n\nNone.\n")).toEqual([
        'launchdarkly-release-strategy.md: the "## Record" section has no json block',
      ]);
      expect(findingsFor(`# T\n\n\`\`\`json\n{}\n\`\`\`\n\n${recordMarkdown(strategy())}`)).toEqual([
        "launchdarkly-release-strategy.md: 2 json blocks; keep the record as the only one",
      ]);
      expect(findingsFor("# T\n\n## Record\n\n```json\n{not json}\n```\n")[0]).toContain("the record is not valid JSON");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("passes through any other file, and a file that is not there", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-ld-other-"));
    try {
      const other = join(dir, "build-instructions.md");
      writeFileSync(other, "# Build\n\n## Record\n\n```json\n{not json}\n```\n");
      expect(checkFile(other).pass).toBe(true);
      expect(checkFile(join(dir, "launchdarkly-release-strategy.md")).pass).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("main(argv) contract", () => {
  test("exports main and does not run on import under engine argv", () => {
    const probe = [
      `const mod = await import(${JSON.stringify(WORKER)});`,
      `if (typeof mod.main !== "function") { console.error("no-main"); process.exit(3); }`,
      `console.log("imported");`,
    ].join("\n");
    const result = spawnSync(process.execPath, ["-e", probe, "engine", "--stage", "launchdarkly-setup"], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("imported");
    expect(result.stdout).not.toContain('"pass"');
  });

  test("parses the argv it is handed, not process.argv", () => {
    const probe = [
      `const mod = await import(${JSON.stringify(WORKER)});`,
      `mod.main(["--stage", "build-and-test", "--output-path", "/nonexistent/build-instructions.md"]);`,
    ].join("\n");
    const result = spawnSync(process.execPath, ["-e", probe, "engine", "--unknown-engine-flag"], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('"pass":true');
  });

  test("refuses to run without --output-path", () => {
    const result = spawnSync(process.execPath, [WORKER, "--stage", "build-and-test"], { encoding: "utf-8", timeout: 60_000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--output-path is required");
  });
});
