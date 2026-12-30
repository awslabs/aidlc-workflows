// covers: file:tools/aidlc-testing-posture.ts, file:aidlc-common/stages/construction/code-generation.md, file:aidlc-common/stages/inception/practices-discovery.md, file:aidlc-common/protocols/stage-protocol-construction.md, file:aidlc-common/protocols/stage-protocol-swarm.md, file:agents/aidlc-developer-agent.md, file:memory/org.md
//
// t299 - TESTING POSTURE CONTRACT. Deterministic behavior tests for additive
// posture resolution, methodology-specific plan profiles, strategy/scope
// combination, approval fingerprinting, and the normal/swarm authored surfaces
// that consume the contract.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  approvalFingerprint,
  buildPlanProfile,
  combineTestObligations,
  evaluateCodeGenerationApproval,
  parseTestingContract,
  questionsFileApprovalFingerprint,
  questionsFileHasPendingPlanApproval,
  renderTestingContract,
  resolveCodeGenerationAuthority,
  resolveTestingPosture,
  resolveTestingPostureFromSections,
  testingContractCurrent,
  type ProjectType,
  type TestStrategy,
  type TestingMethodology,
} from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  extractMarkdownSection,
  toPosix,
  writeActiveDirectiveMarker,
  writePlanApprovalReceipt,
  stateDigest,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { readConductorSurface } from "../harness/conductor-skill.ts";

const STAGE_REL = "core/aidlc-common/stages/construction/code-generation.md";
const PRACTICES_REL =
  "core/aidlc-common/stages/inception/practices-discovery.md";
const SWARM_PROTOCOL_REL =
  "core/aidlc-common/protocols/stage-protocol-swarm.md";
const AGENT_REL = "core/agents/aidlc-developer-agent.md";
const ORG_REL = "core/memory/org.md";
const TEAM_REL = "core/memory/team.md";
const PROJECT_REL = "core/memory/project.md";

function read(rel: string): string {
  return readConductorSurface(rel);
}

const ORG = [
  "- **Methodology**: test-after",
  "- **Ordering**: implement each layer, then test it.",
].join("\n");
const AUTHORITY = {
  targetId: "unit:auth",
  intentId: "intent-1",
  directiveEpoch: `sha256:${"d".repeat(64)}`,
  runFloor: "STAGE_STARTED:2026-08-23T00:00:00Z#1",
  sourceFloor: "a".repeat(40),
};
const LEGACY_ORG = `We treat tests as a first-class deliverable in every Bolt. Specific
methodology — TDD, BDD, ATDD, or classic test-after — is captured by the
testing-strategy stage when it ships.

Until then, our default per scope is:
- \`mvp\`, \`enterprise\`, \`feature\`, \`infra\` → tests written alongside
  code; minimum 80% line coverage; tests run in CI before merge.
- \`bugfix\`, \`security-patch\` → regression test for the specific
  bug/vulnerability; existing test suite must remain green.
- \`poc\`, \`refactor\`, \`workshop\` → existing test suite remains green;
  no new test floor required.

Affirm a stricter posture in \`team.md\` if the team commits to one.`;

function resolve(
  sections: { org?: string; team?: string; project?: string },
  overrides: Partial<{
    scope: string;
    testStrategy: TestStrategy;
    projectType: ProjectType;
  }> = {},
) {
  return resolveTestingPostureFromSections(sections, {
    scope: overrides.scope ?? "feature",
    testStrategy: overrides.testStrategy ?? "standard",
    projectType: overrides.projectType ?? "greenfield",
  });
}

describe("t299 (1) additive methodology resolution", () => {
  test("shipped commented examples fall through to the org default", () => {
    const sections = {
      org: extractMarkdownSection(read(ORG_REL), "## Testing Posture"),
      team: extractMarkdownSection(read(TEAM_REL), "## Testing Posture"),
      project: extractMarkdownSection(read(PROJECT_REL), "## Testing Posture"),
    };
    const contract = resolve(sections);

    expect(contract.methodology).toBe("test-after");
    expect(contract.source).toBe("org");
    expect(contract.applicable_notes.map((note) => note.layer)).toEqual([
      "org",
    ]);
  });

  test("visible structured fields remain authoritative beside comments", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "<!-- Example: Methodology: bdd -->",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first, then implementation.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
    expect(contract.ordering).toBe("tests first, then implementation.");
  });

  // Markdown authors and formatters wrap long bullets onto an indented
  // continuation line. The Ordering that reaches the fingerprinted contract
  // must be the whole sentence, not the first physical line of it - the
  // shipped org.md default is itself written that way.
  test("a wrapped Ordering bullet reaches the contract whole", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "- **Methodology**: bdd",
        "- **Ordering**: write Gherkin scenarios from acceptance criteria first,",
        "  then implement each layer until scenarios pass.",
        "- **Coverage**: 80% line coverage before merge.",
      ].join("\n"),
    });
    expect(contract.methodology).toBe("bdd");
    expect(contract.source).toBe("team");
    expect(contract.ordering).toBe(
      "write Gherkin scenarios from acceptance criteria first, then implement each layer until scenarios pass.",
    );

    const shipped = resolve({
      org: extractMarkdownSection(read(ORG_REL), "## Testing Posture"),
    });
    expect(shipped.source).toBe("org");
    expect(shipped.ordering).toBe(
      "implement each applicable testable layer, then write and run that layer's tests.",
    );
  });

  test("nested notes and sibling fields beneath a Methodology bullet do not become its value", () => {
    for (const tail of ["  - Use bun test.", "  + Use bun test.", "  1. Use bun test.", "  > Use bun test."]) {
      const contract = resolve({
        org: ORG,
        team: ["- **Methodology**: tdd", tail, "- **Ordering**: tests first."].join("\n"),
      });
      expect(contract.methodology).toBe("tdd");
      expect(contract.source).toBe("team");
      expect(contract.ordering).toBe("tests first.");
    }

    const plain = resolve({
      org: ORG,
      team: "  Methodology: tdd\n  Ordering: tests first.",
    });
    expect(plain.methodology).toBe("tdd");
    expect(plain.ordering).toBe("tests first.");

    const noSpace = resolve({
      org: ORG,
      team: "  Methodology: tdd\n  Ordering:tests first.",
    });
    expect(noSpace.methodology).toBe("tdd");
    expect(noSpace.ordering).toBe("tests first.");

    const prose = resolve({
      org: ORG,
      team: [
        "- **Methodology**: custom",
        "- **Ordering**: run the suite from",
        "  C:\\tests, then track issue:ABC-123 before implementation.",
      ].join("\n"),
    });
    expect(prose.methodology).toBe("custom");
    expect(prose.ordering).toBe(
      "run the suite from C:\\tests, then track issue:ABC-123 before implementation.",
    );
  });

  test("multi-line comments cannot affirm a methodology", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "<!-- Example posture:",
        "We use BDD scenarios before implementation.",
        "Unit tests use TDD.",
        "-->",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("test-after");
    expect(contract.source).toBe("org");
    expect(contract.applicable_notes.map((note) => note.layer)).toEqual([
      "org",
    ]);
  });

  test("a fence inside a multi-line comment cannot expose hidden methodology", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "<!-- Hidden example:",
        "```yaml",
        "Methodology: bdd",
        "```",
        "-->",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
  });

  test("an HTML comment token in a fence info string stays literal", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "~~~text <!-- literal token",
        "example content",
        "~~~",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
    expect(contract.applicable_notes.find((note) => note.layer === "team")?.text)
      .toContain("<!-- literal token");
  });

  test("visible fenced notes remain in applicable_notes", () => {
    const contract = resolve({
      org: ORG,
      project: [
        "Run the package-specific test command:",
        "```bash",
        "bun test packages/payments",
        "```",
      ].join("\n"),
    });

    expect(
      contract.applicable_notes.find((note) => note.layer === "project")?.text,
    ).toContain("bun test packages/payments");
  });

  test("a fenced methodology example remains a note but does not affirm the methodology", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "Example only:",
        "~~~yaml",
        "Methodology: bdd",
        "Ordering: scenarios before implementation",
        "~~~",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("test-after");
    expect(contract.source).toBe("org");
    expect(contract.applicable_notes.find((note) => note.layer === "team")?.text)
      .toContain("Methodology: bdd");
  });

  test("HTML comment tokens inside inline code remain visible and do not hide later fields", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "Snapshot the literal `<!--` and `-->` tokens in parser tests.",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
    expect(contract.applicable_notes.find((note) => note.layer === "team")?.text)
      .toContain("`<!--`");
  });

  test("mixed fence markers do not close a fenced methodology example", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "~~~~yaml",
        "Example setup",
        "~~~~`",
        "Methodology: bdd",
        "~~~~",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("test-after");
    expect(contract.source).toBe("org");
  });

  test("unmatched backticks and escaped comment openers do not hide later fields", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "Document the unmatched ` marker.",
        "Snapshot the escaped \\<!-- token.",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
    expect(contract.applicable_notes.find((note) => note.layer === "team")?.text)
      .toContain("\\<!--");
  });

  test("escaped backticks do not turn a real HTML comment into inline code", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "Escaped delimiters \\` <!-- Methodology: bdd --> \\` stay prose.",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
    expect(contract.applicable_notes.find((note) => note.layer === "team")?.text)
      .not.toContain("Methodology: bdd");
  });

  test("an invalid backtick fence info string does not hide visible methodology", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "```bad`info",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
  });

  test("comment removal cannot synthesize a fence that hides later fields", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "<!-- hidden prefix -->```yaml",
        "example: true",
        "- **Methodology**: tdd",
        "- **Ordering**: tests first.",
      ].join("\n"),
    });

    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
  });

  test("commented headings cannot select or truncate the visible Testing Posture section", () => {
    const project = mkdtempSync(join(tmpdir(), "t299-comment-heading-"));
    try {
      const memoryDir = join(project, "aidlc", "spaces", "default", "memory");
      mkdirSync(memoryDir, { recursive: true });
      writeFileSync(
        join(memoryDir, "org.md"),
        `# Org\n\n## Testing Posture\n\n${ORG}\n`,
      );
      writeFileSync(
        join(memoryDir, "team.md"),
        [
          "# Team",
          "",
          "<!-- Hidden example section:",
          "## Testing Posture -->",
          "- **Methodology**: bdd",
          "",
          "## Testing Posture <!-- real section -->",
          "",
          "<!-- Hidden nested example:",
          "## Example",
          "- **Methodology**: bdd",
          "-->",
          "<!-- hidden prefix -->## Deployment",
          "- **Methodology**: tdd",
          "- **Ordering**: tests first, then implementation.",
          "",
          "## Deployment <!-- next section -->",
          "- **Methodology**: bdd",
        ].join("\n"),
      );
      writeFileSync(join(memoryDir, "project.md"), "# Project\n");

      const contract = resolveTestingPosture(project);
      expect(contract.methodology).toBe("tdd");
      expect(contract.source).toBe("team");
      expect(contract.ordering).toBe("tests first, then implementation.");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  // A comment block is the editor's note and never reaches the agent (the
  // stage's rules drop it), so it binds nothing; a comment inside a line is
  // handed to the agent with the rest of the line, so it is bound, but it is
  // no note a person sees.
  test("a comment block changes nothing; a comment inside a line is bound, not shown", () => {
    const block = (word: string) => resolve({
      org: ORG,
      team: `<!-- ${word} -->\n- **Methodology**: tdd\n- **Ordering**: tests first.`,
    });
    expect(block("beta").contract_sha256).toBe(block("alpha").contract_sha256);

    const inline = (word: string) => resolve({
      org: ORG,
      team: `- **Methodology**: tdd <!-- ${word} -->\n- **Ordering**: tests first.`,
    });
    expect(inline("beta").methodology).toBe("tdd");
    expect(inline("beta").applicable_notes).toEqual(inline("alpha").applicable_notes);
    expect(inline("beta").input_sha256).not.toBe(inline("alpha").input_sha256);
    expect(inline("alpha").applicable_notes.find((note) => note.layer === "team")?.text)
      .toBe("- **Methodology**: tdd\n- **Ordering**: tests first.");

    // A comment block that shows text after its close is shown whole.
    const shown = resolve({ org: ORG, team: "<!-- note --> Always write tests first." });
    expect(shown.applicable_notes.find((note) => note.layer === "team")?.text)
      .toBe("<!-- note --> Always write tests first.");
  });

  test("a project coverage note does not erase team TDD", () => {
    const contract = resolve({
      org: ORG,
      team: "- **Methodology**: tdd\n- **Ordering**: tests first.",
      project: "The legacy adapter requires an integration regression suite.",
    });
    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
    expect(contract.applicable_notes.map((n) => n.layer)).toEqual([
      "org",
      "team",
      "project",
    ]);
  });

  test("ancillary custom coverage wording is not a custom methodology", () => {
    const contract = resolve({
      org: ORG,
      team: "- **Methodology**: tdd\n- **Ordering**: tests first.",
      project: "Use a custom coverage threshold for the legacy adapter.",
    });
    expect(contract.methodology).toBe("tdd");
    expect(contract.source).toBe("team");
  });

  test("a structured Methodology field must contain one canonical value", () => {
    expect(() =>
      resolve({
        org: ORG,
        team:
          "- **Methodology**: tdd | bdd | atdd | test-after | custom\n- **Ordering**: choose later.",
      }),
    ).toThrow("Invalid Testing Posture Methodology");
  });

  // The learnings tool once wrote its visible date after the text of every
  // line it kept, a field line too. Such a line already in memory is read as
  // its value; the Ordering, which takes any text, keeps it, and anything else
  // after a Methodology value is still refused.
  test("a Methodology the learnings tool wrote with its date is read as its value", () => {
    const contract = resolve({
      org: ORG,
      project: [
        "<!-- Project-specific specialisation. -->",
        "",
        "- Methodology: tdd (learned 2026-10-26) <!-- cid:unscoped:user-stories:5a3af90e -->",
        "- Ordering: tests first (learned 2026-10-26) <!-- cid:unscoped:user-stories:620da805 -->",
      ].join("\n"),
    });
    expect([contract.methodology, contract.source]).toEqual(["tdd", "project"]);
    expect(contract.ordering).toBe("tests first (learned 2026-10-26)");

    for (const value of ["tdd (learned yesterday)", "tdd (learned 2026-10-26) then bdd", "tdd(learned 2026-10-26)"]) {
      expect(() => resolve({ org: ORG, project: `- Methodology: ${value}` })).toThrow(
        "Invalid Testing Posture Methodology",
      );
    }
  });

  test("structured TDD remains authoritative when Ordering contains before and after", () => {
    const contract = resolve({
      org: ORG,
      team: [
        "- **Methodology**: tdd",
        "- **Ordering**: Write each layer's failing tests before implementing; refactor after each green run.",
      ].join("\n"),
    });
    expect(contract.methodology).toBe("tdd");
    expect(contract.plan_profile.steps[2]).toContain("Red");
  });

  test("the pre-2.6.8 org enumeration falls through to test-after", () => {
    const contract = resolve({ org: LEGACY_ORG });
    expect(contract.methodology).toBe("test-after");
    expect(contract.source).toBe("fallback");
    expect(contract.plan_profile.steps[2]).toContain("implement");
  });

  test("a contradictory project methodology is rejected, not treated as override", () => {
    expect(() =>
      resolve({
        org: ORG,
        team: "- **Methodology**: tdd\n- **Ordering**: tests first.",
        project:
          "- **Methodology**: test-after\n- **Ordering**: implementation first.",
      }),
    ).toThrow("strict-additive");
  });

  test("a BDD project specialization can preserve scenario-first plus unit-test-after ordering", () => {
    const contract = resolve({
      org: ORG,
      team:
        "- **Methodology**: bdd\n- **Ordering**: behavior scenarios before implementation.",
      project: "BDD scenarios first; unit tests after implementation.",
    });
    expect(contract.methodology).toBe("custom");
    expect(contract.source).toBe("project");
    expect(contract.ordering).toContain("unit tests after implementation");
  });
});

describe("t299 (2) methodology-specific plan profiles", () => {
  const profile = (
    methodology: TestingMethodology,
    ordering = "Preserve the custom sequence.",
  ) => buildPlanProfile(methodology, ordering, "greenfield");

  test("TDD covers every testable layer with Red, Green, and Refactor", () => {
    const tdd = profile("tdd");
    expect(tdd.testable_layers).toEqual([
      "Data model / database behavior",
      "Repository / data access",
      "Business logic",
      "API / endpoint",
      "Frontend behavior",
    ]);
    for (const layer of tdd.testable_layers) {
      expect(tdd.steps).toContain(
        `${layer} - Red: write the failing tests and record the failing command output.`,
      );
      expect(tdd.steps).toContain(
        `${layer} - Green: implement only enough behavior to pass.`,
      );
      expect(tdd.steps).toContain(
        `${layer} - Refactor: improve the implementation while tests stay green.`,
      );
    }
  });

  test("BDD is scenario-first across a feature slice, not layer-local TDD", () => {
    const bdd = profile("bdd");
    expect(bdd.steps[2]).toContain("Behavior scenarios");
    expect(bdd.steps[3]).toContain("Feature slice");
    expect(bdd.steps.some((step) => step.includes("Business logic - Red"))).toBe(
      false,
    );
  });

  test("ATDD puts acceptance tests before the complete cross-layer feature", () => {
    const atdd = profile("atdd");
    const acceptance = atdd.steps.findIndex((step) =>
      step.startsWith("Acceptance Red"),
    );
    const implementation = atdd.steps.findIndex((step) =>
      step.startsWith("Feature implementation"),
    );
    expect(acceptance).toBeGreaterThan(0);
    expect(acceptance).toBeLessThan(implementation);
    expect(atdd.steps[acceptance]).toBe(
      "Acceptance Red - write executable acceptance tests for the complete feature before implementation, run them, and record the failing command output.",
    );
  });

  test("custom/mixed preserves its exact ordering without TDD coercion", () => {
    const ordering = "BDD scenarios first; unit tests after implementation.";
    const custom = profile("custom", ordering);
    expect(custom.steps[2]).toContain(ordering);
    expect(custom.steps.some((step) => step.includes(" - Red:"))).toBe(false);
  });

  test("test-after pairs implementation and tests for every testable layer", () => {
    const after = profile("test-after");
    for (const layer of after.testable_layers) {
      expect(after.steps).toContain(`${layer} - implement.`);
      expect(after.steps).toContain(
        `${layer} - write and run its tests after implementation.`,
      );
    }
  });
});

describe("t299 (3) runner bootstrap and test obligations", () => {
  test("greenfield runner setup precedes the first executable test step", () => {
    const profile = buildPlanProfile("tdd", "tests first", "greenfield");
    expect(profile.runner_ready_before_first_test).toBe(true);
    expect(profile.steps[1]).toContain("Bootstrap the minimal test runner");
    expect(profile.steps[2]).toContain("Red");
  });

  test("brownfield verifies the exact command instead of bootstrapping", () => {
    const profile = buildPlanProfile("bdd", "scenarios first", "brownfield");
    expect(profile.steps[1]).toContain("Verify the existing test runner");
  });

  test("every scope/strategy pair retains both strategy volume and scope floors", () => {
    const scopes = [
      "mvp",
      "enterprise",
      "feature",
      "infra",
      "bugfix",
      "security-patch",
      "poc",
      "refactor",
      "workshop",
    ];
    const strategies: TestStrategy[] = [
      "minimal",
      "standard",
      "comprehensive",
    ];
    for (const scope of scopes) {
      for (const strategy of strategies) {
        const obligations = combineTestObligations(scope, strategy);
        expect(obligations.strategy_volume.length).toBeGreaterThan(0);
        expect(obligations.scope_floor.length).toBeGreaterThan(0);
        expect(obligations.combination_rule).toContain("neither replaces");
      }
    }
    expect(
      combineTestObligations("bugfix", "minimal").scope_floor.join(" "),
    ).toContain("targeted regression");
    expect(
      combineTestObligations("bugfix", "minimal").combination_rule,
    ).toContain("narrowest necessary test type");
    expect(
      combineTestObligations("poc", "minimal").scope_floor.join(" "),
    ).toContain("no extra new-test floor");
  });

  // The CI obligation stays in the rendered contract for every plan: whether
  // it applies is decided where the targets are judged (Build and Test, by the
  // plan's CI Pipeline row), not here. Dropping it here would change
  // contract_sha256 for every plan without CI Pipeline, and an approved plan
  // under way would read as stale and be put back to the person.
  test("the CI obligation is rendered for every scope that carries it, so no in-flight contract goes stale", () => {
    for (const scope of ["mvp", "enterprise", "feature", "infra"]) {
      expect(combineTestObligations(scope, "standard").scope_floor).toContain(
        "Run the selected tests in CI before merge.",
      );
    }
  });
});

describe("t299 (4) structured contract and approval fingerprint", () => {
  test("contract JSON round-trips and changes when an applicable note changes", () => {
    const first = resolve({
      org: ORG,
      team: "- **Methodology**: tdd\n- **Ordering**: tests first.",
    });
    const rendered = renderTestingContract(first);
    expect(parseTestingContract(`# Plan\n\n${rendered}`)).toEqual(first);

    const specialized = resolve({
      org: ORG,
      team: "- **Methodology**: tdd\n- **Ordering**: tests first.",
      project: "Add an integration regression suite.",
    });
    expect(specialized.methodology).toBe("tdd");
    expect(specialized.contract_sha256).not.toBe(first.contract_sha256);
  });

  test("approval fingerprint binds content, target, intent, and stage attempt", () => {
    const hash = `sha256:${"a".repeat(64)}`;
    const baseline = approvalFingerprint("plan", "instructions", hash, AUTHORITY);
    expect(baseline.startsWith("sha256:v3:")).toBe(true);
    expect(approvalFingerprint("plan changed", "instructions", hash, AUTHORITY)).not.toBe(
      baseline,
    );
    expect(approvalFingerprint("plan", "instructions changed", hash, AUTHORITY)).not.toBe(
      baseline,
    );
    expect(
      approvalFingerprint(
        "plan",
        "instructions",
        `sha256:${"b".repeat(64)}`,
        AUTHORITY,
      ),
    ).not.toBe(baseline);
    expect(
      approvalFingerprint("plan", "instructions", hash, {
        ...AUTHORITY,
        targetId: "unit:other",
      }),
    ).not.toBe(baseline);
    expect(
      approvalFingerprint("plan", "instructions", hash, {
        ...AUTHORITY,
        intentId: "other-intent",
      }),
    ).not.toBe(baseline);
    // The stage attempt is the one lifecycle input: a jump, a rejected gate, or a
    // fresh workflow moves the run floor and legitimately reopens approval.
    expect(
      approvalFingerprint("plan", "instructions", hash, {
        ...AUTHORITY,
        runFloor: "STAGE_JUMPED:2026-09-01T00:00:00Z#9",
      }),
    ).not.toBe(baseline);
    // And the inputs that are DELIBERATELY not bound: which directive asked the
    // question, and the directive's sticky source floor. Re-issuing the same
    // directive, or a probe that rotated its epoch, must not reopen an approval.
    expect(
      approvalFingerprint("plan", "instructions", hash, {
        ...AUTHORITY,
        directiveEpoch: `sha256:${"e".repeat(64)}`,
      } as typeof AUTHORITY),
    ).toBe(baseline);
    expect(
      approvalFingerprint("plan", "instructions", hash, {
        ...AUTHORITY,
        sourceFloor: "b".repeat(40),
      } as typeof AUTHORITY),
    ).toBe(baseline);
  });

  test("inline comments do not break Plan Approval recognition", () => {
    const fingerprint = `sha256:${"a".repeat(64)}`;
    const questions = [
      "## Plan <!-- heading -->Approval",
      `[Approval Fingerprint]: ${fingerprint}<!-- fingerprint -->`,
      "A. Approve Plan",
      "B. Request Changes",
      "[Answer]: A. Approve <!-- answer -->Plan",
      "",
    ].join("\n");

    expect(questionsFileApprovalFingerprint(questions)).toBe(fingerprint);
  });

  // The section runs to the next heading at its own depth or shallower, the way
  // a Markdown section ends. Closing it on ANY heading let a sub-heading written
  // inside the section hide the [Answer] and [Approval Fingerprint] beneath it,
  // and the resulting null fingerprint surfaced as a fingerprint mismatch -
  // an error naming a cause that was not the condition.
  test("a sub-heading inside Plan Approval does not end the section", () => {
    const fingerprint = `sha256:v3:${"a".repeat(64)}`;
    const withSubheading = (subheading: string) =>
      [
        "## Plan Approval",
        "",
        "Approve the plan before code generation proceeds.",
        "",
        subheading,
        "The plan touches three files.",
        "",
        `[Approval Fingerprint]: ${fingerprint}`,
        "[Answer]: Approve Plan",
        "",
      ].join("\n");

    for (const subheading of ["### Scope", "#### Scope", "###### Scope"]) {
      expect(questionsFileApprovalFingerprint(withSubheading(subheading)), subheading)
        .toBe(fingerprint);
    }

    // A heading at the section's own depth still ends it: that is the next
    // question, and its answer is not the plan's.
    const sibling = [
      "## Plan Approval",
      "",
      `[Approval Fingerprint]: ${fingerprint}`,
      "[Answer]: Approve Plan",
      "",
      "## Testing Posture",
      "",
      `[Approval Fingerprint]: sha256:v3:${"c".repeat(64)}`,
      "[Answer]: tdd",
      "",
    ].join("\n");
    expect(questionsFileApprovalFingerprint(sibling)).toBe(fingerprint);

    // Safety: a sub-heading may not turn a pending gate into an approval.
    // A numbered heading is the next question however deeply it was nested,
    // and a prose sub-heading may only FILL tags the section lacks, never
    // replace ones it already carried.
    const pendingThen = (subheading: string) =>
      [
        "## Plan Approval",
        "",
        "A. Approve Plan",
        "B. Request Changes",
        "[Answer]:",
        "",
        subheading,
        "[Answer]: A. Approve Plan",
        `[Approval Fingerprint]: ${fingerprint}`,
        "",
      ].join("\n");
    for (const subheading of ["### 5. Follow-up", "### Follow-up", "## Other question"]) {
      expect(questionsFileHasPendingPlanApproval(pendingThen(subheading)), subheading)
        .toBe(true);
    }

    // The numbered form puts the label under the heading, so the section it
    // opens has that heading's depth and its own sub-headings stay inside.
    const numbered = [
      "### 3.",
      "Plan Approval",
      "",
      "#### Scope",
      "three files",
      "",
      `[Approval Fingerprint]: ${fingerprint}`,
      "[Answer]: Approve Plan",
      "",
    ].join("\n");
    expect(questionsFileApprovalFingerprint(numbered)).toBe(fingerprint);
  });

  test("a memory change after approval invalidates the unit contract", () => {
    const project = mkdtempSync(join(tmpdir(), "t299-contract-"));
    try {
      const memoryDir = join(project, "aidlc", "spaces", "default", "memory");
      const recordDir = join(
        project,
        "aidlc",
        "spaces",
        "default",
        "intents",
      );
      const stageDir = join(
        recordDir,
        "construction",
        "auth",
        "code-generation",
      );
      mkdirSync(memoryDir, { recursive: true });
      mkdirSync(stageDir, { recursive: true });
      writeFileSync(
        join(memoryDir, "org.md"),
        `# Org\n\n## Testing Posture\n\n${ORG}\n`,
      );
      writeFileSync(
        join(memoryDir, "team.md"),
        "# Team\n\n## Testing Posture\n\n- **Methodology**: tdd\n- **Ordering**: tests first.\n",
      );
      writeFileSync(join(memoryDir, "project.md"), "# Project\n");
      writeFileSync(
        join(recordDir, "aidlc-state.md"),
        [
          "# State",
          "- **Project Type**: Greenfield",
          "- **Scope**: feature",
          "- **Test Strategy**: Standard",
          "- **Current Stage**: code-generation",
          "",
        ].join("\n"),
      );
      const state = readFileSync(join(recordDir, "aidlc-state.md"), "utf-8");
      writeActiveDirectiveMarker(project, {
        kind: "run-stage",
        stage: "code-generation",
        unit: "auth",
        state_sha256: stateDigest(state),
      });

      const contract = resolveTestingPosture(project);
      const authority = resolveCodeGenerationAuthority(project, { unit: "auth" });
      const plan = `# Plan\n\n${renderTestingContract(contract)}\n## Steps\n\n- [ ] Run profile\n`;
      const instructions =
        "# Unit Test Instructions\n\n## Command\n\n`bun test auth.test.ts`\n";
      writeFileSync(join(stageDir, "code-generation-plan.md"), plan);
      writeFileSync(
        join(stageDir, "unit-test-instructions.md"),
        instructions,
      );
      const fingerprint = approvalFingerprint(
        plan,
        instructions,
        contract.contract_sha256,
        authority,
      );
      writeFileSync(
        join(stageDir, "code-generation-questions.md"),
        [
          "## Plan Approval",
          `[Approval Fingerprint]: ${fingerprint}`,
          "A. Approve Plan",
          "B. Request Changes",
          "[Answer]: Approve Plan",
          "",
        ].join("\n"),
      );
      const questionsPath = join(stageDir, "code-generation-questions.md");
      const questions = readFileSync(questionsPath, "utf-8");
      writePlanApprovalReceipt(project, {
        version: 1,
        targetId: authority.targetId,
        intentId: authority.intentId,
        directiveEpoch: authority.directiveEpoch,
        runFloor: authority.runFloor,
        fingerprint,
        questionsFile: toPosix(relative(project, questionsPath)),
        promptSha256: createHash("sha256")
          .update(
            `${questions
              .replace(/^\[Answer\]:[ \t]*.*$/gm, "[Answer]:")
              .trimEnd()}\n`,
          )
          .digest("hex"),
        sourceFloor: authority.sourceFloor,
        markerRevision: authority.markerRevision,
        plannedSourceSha256: authority.sourceFloor,
        session: "fixture-session",
        challengeId: "fixture-challenge",
        choice: "Approve Plan",
        questionsSha256: createHash("sha256").update(questions).digest("hex"),
        certifiedSourceSha256: authority.sourceFloor,
        status: "approved",
      });
      expect(evaluateCodeGenerationApproval(project, { unit: "auth" }).ok).toBe(true);

      writeFileSync(
        join(memoryDir, "project.md"),
        "# Project\n\n## Testing Posture\n\nAdd an integration regression suite.\n",
      );
      const stale = evaluateCodeGenerationApproval(project, { unit: "auth" });
      expect(stale.ok).toBe(false);
      expect(stale.reason).toContain("stale");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("t299 (5) authored consumers use the same contract", () => {
  test("Code Generation creates, fingerprints, and dispatches the contract", () => {
    const stage = read(STAGE_REL);
    expect(stage).toContain("aidlc-testing-posture.ts render");
    expect(stage).toContain("aidlc-testing-posture.ts fingerprint");
    expect(stage).toContain("the current Testing Contract in the tool-produced brief is\n  authoritative for Part 2");
    expect(stage).toContain("BDD");
    expect(stage).toContain("ATDD");
    expect(stage).toContain("Custom/mixed");
  });

  test("developer treats the current brief's contract as authoritative and conditionally refactors", () => {
    const agent = read(AGENT_REL);
    expect(agent).toContain(
      "`## Testing Contract` in the current tool-produced brief is authoritative for methodology and ordering",
    );
    expect(agent).toContain("do not independently re-resolve");
    expect(agent).toContain(
      "Perform Refactor during initial generation when the current Testing Contract includes that step",
    );
  });

  test("Practices Discovery emits structured Methodology and Ordering fields", () => {
    const practices = read(PRACTICES_REL);
    expect(practices).toContain("- **Methodology**: tdd | bdd | atdd | test-after | custom");
    expect(practices).toContain("- **Ordering**:");
  });

  // The additive scope and strategy combination is the Testing Contract's
  // (combineTestObligations' combination_rule, pinned above); org.md states the
  // default methodology and no second copy of the floors.
  test("org defaults state the default methodology and leave the scope floors to the Testing Contract", () => {
    const org = read(ORG_REL);
    expect(org).toContain("- **Methodology**: test-after");
    expect(org).not.toContain("Scope floors are additive");
    expect(org).not.toContain("add an 80% line-coverage");
    expect(org).not.toContain("testing-strategy stage");
  });

  test("the shared protocol and every harness require approved swarm worker markers", () => {
    const swarm = read(SWARM_PROTOCOL_REL);
    expect(swarm).toContain("### 12b. Autonomous Code Generation Plan Contract");
    expect(swarm).toContain("AIDLC-TESTING-CONTRACT: <contract_sha256");
    expect(swarm).toContain('read and follow §12b "Autonomous Code Generation Plan Contract" above');
    for (const harness of [
      "claude",
      "kiro",
      "kiro-ide",
      "codex",
      "cursor",
      "opencode",
      "copilot",
    ]) {
      // The swarm step names its modules; the skill's row loads them.
      const row = read(`harness/${harness}/skills/aidlc/SKILL.md`).split("\n").find((line) => line.startsWith("| `invoke-swarm` |"));
      expect(row, harness).toContain("plus `construction` and `swarm`");
    }
  });
});

// What an approved plan's Testing Contract binds: the Testing Posture as the
// agent is handed it, its spacing aside. An edit that changes nothing the agent
// is handed or a person sees leaves the approval holding; a change to what
// either reads brings the plan back.
describe("t299 (6) what an approved plan's Testing Contract binds", () => {
  const BASE = {
    org: "\nWe treat tests as a deliverable.\n\n- **Methodology**: test-after\n- **Ordering**: implement each layer, then\n  test it.\n\nCoverage is measured in CI.\n",
    team: "\n- **Methodology**: tdd\n- **Ordering**: tests first.\n\nUnit tests live beside the code.\n\n```sh\nbun test\n\nbun run lint\n```\n",
    project: "\nThe legacy adapter keeps its regression suite.\n\nRun it before each release.\n",
  };
  type Layer = keyof typeof BASE;
  const LAYERS: Layer[] = ["org", "team", "project"];
  const hashWith = (layer: Layer, edit: (text: string) => string): string =>
    resolve({ ...BASE, [layer]: edit(BASE[layer]) }).contract_sha256;
  const before = resolve(BASE).contract_sha256;

  const FORMATTING: Array<[string, (text: string) => string]> = [
    ["a blank line beside a blank line", (text) => text.replace("\n\n", "\n\n\n")],
    ["a blank line at the start", (text) => `\n${text}`],
    ["a blank line at the end", (text) => `${text}\n`],
    ["trailing spaces", (text) => text.replace(/^(.+)$/m, "$1  ")],
    ["a trailing tab", (text) => text.replace(/^(.+)$/m, "$1\t")],
    ["a comment line between two paragraphs", (text) => text.replace(/\n\n(?=[A-Z])/, "\n\n<!-- reviewed with the team -->\n\n")],
    ["a comment line after the heading", (text) => `\n<!-- reviewed with the team -->${text}`],
    ["a comment block over two lines", (text) => text.replace(/\n\n(?=[A-Z])/, "\n\n<!-- reviewed\nwith the team -->\n")],
  ];
  for (const layer of LAYERS) {
    for (const [name, edit] of FORMATTING) {
      test(`${layer}.md, ${name}: the contract is the one approved`, () => {
        expect(edit(BASE[layer])).not.toBe(BASE[layer]);
        expect(hashWith(layer, edit)).toBe(before);
      });
    }
  }

  const MEANING: Array<[string, Layer, (text: string) => string]> = [
    ["a changed word", "team", (text) => text.replace("beside", "next to")],
    ["a comment added inside a line", "project", (text) => text.replace("suite.", "suite. <!-- since 2026 -->")],
    ["a changed fenced line", "team", (text) => text.replace("bun run lint", "bun run check")],
    ["a blank line inside a fence", "team", (text) => text.replace("bun test\n", "bun test\n\n")],
    ["a trailing space inside a fence", "team", (text) => text.replace("bun test\n", "bun test \n")],
    ["two lines swapped", "project", () => "\nRun it before each release.\n\nThe legacy adapter keeps its regression suite.\n"],
    ["a changed indentation", "org", (text) => text.replace("\n  test it.", "\n    test it.")],
    ["a paragraph split", "org", (text) => text.replace("then\n  test it.", "then\n\n  test it.")],
  ];
  for (const [name, layer, edit] of MEANING) {
    test(`${layer}.md, ${name}: the contract moves`, () => {
      expect(hashWith(layer, edit)).not.toBe(before);
    });
  }

  test("a hard break in the wrapped Ordering value the contract carries: the contract is the one approved", () => {
    const wrapped = "\n- **Methodology**: tdd\n- **Ordering**: write the failing test first, then\n  the code that passes it.\n";
    const plain = resolve({ ...BASE, team: wrapped });
    expect(resolve({ ...BASE, team: wrapped.replace("then\n", "then  \n") }).contract_sha256).toBe(plain.contract_sha256);
  });

  // The engine reads a wrapped value only up to a comment line inside it, so
  // in the layer the contract takes its Ordering from, that line moves it.
  test("a comment line inside the wrapped Ordering value the contract carries: the contract moves", () => {
    const wrapped = "\n- **Methodology**: tdd\n- **Ordering**: write the failing test first, then\n  the code that passes it.\n";
    const plain = resolve({ ...BASE, team: wrapped });
    const commented = resolve({ ...BASE, team: wrapped.replace("then\n", "then\n<!-- note -->\n") });
    expect(plain.ordering).toBe("write the failing test first, then the code that passes it.");
    expect(commented.contract_sha256).not.toBe(plain.contract_sha256);
  });

  // A plan approved on v2.11.4 or a preview since carries a contract computed
  // over the raw section text; the earlier reading is kept byte for byte, so
  // that approval still holds after the update for the same text, and only for it.
  function earlierProject(): string {
    const project = mkdtempSync(join(tmpdir(), "t299-earlier-form-"));
    const memoryDir = join(project, "aidlc", "spaces", "default", "memory");
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, "org.md"),
      "# Org\n\n## Testing Posture\n\n- **Methodology**: test-after\n- **Ordering**: implement each layer, then\n  test it.\n\n## Guard Policy\n");
    writeFileSync(join(memoryDir, "team.md"),
      "# Team\r\n\r\n## Testing Posture\r\n\r\n<!-- Affirmed during practices-discovery. -->\r\n- **Methodology**: tdd  \r\n" +
        "- **Ordering**: tests first.\r\n\r\n\r\n```sh\r\nbun test  \r\n```\r\n\r\n## Deployment\r\n");
    writeFileSync(join(memoryDir, "project.md"),
      "# Project\n\n## Testing Posture\n\nThe legacy adapter keeps its regression suite. <!-- since 2026 -->\n");
    return project;
  }

  test("the earlier reading is the contract v2.11.4 rendered for the same memory", () => {
    const project = earlierProject();
    try {
      // Rendered by v2.11.4 (61fdb122) for this memory.
      expect(resolveTestingPosture(project, "raw").contract_sha256)
        .toBe("sha256:bdfa140c465ef5c5a2f5234eed8a95dcadba8c482a45b20a70a0cc5f3b6acfc7");
      expect(resolveTestingPosture(project).contract_sha256)
        .not.toBe("sha256:bdfa140c465ef5c5a2f5234eed8a95dcadba8c482a45b20a70a0cc5f3b6acfc7");
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a plan rendered the earlier way stays current for the same text, and only for it", () => {
    const project = earlierProject();
    try {
      const team = join(project, "aidlc", "spaces", "default", "memory", "team.md");
      const text = readFileSync(team, "utf-8");
      const earlier = resolveTestingPosture(project, "raw");
      const now = resolveTestingPosture(project);
      expect(testingContractCurrent(project, earlier)).toBe(true);
      expect(testingContractCurrent(project, now)).toBe(true);
      expect(testingContractCurrent(project, null)).toBe(false);

      writeFileSync(team, text.replace("## Testing Posture\r\n", "## Testing Posture\r\n\r\n"));
      expect(testingContractCurrent(project, earlier)).toBe(false);
      expect(testingContractCurrent(project, now)).toBe(true);

      writeFileSync(team, text.replace("tests first.", "tests first, always."));
      expect(testingContractCurrent(project, earlier)).toBe(false);
      expect(testingContractCurrent(project, now)).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
