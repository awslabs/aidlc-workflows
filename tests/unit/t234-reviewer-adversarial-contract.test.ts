// Pins the adversarial review contract (reviewer-as-verifier) in the
// three authored surfaces that carry it:
//   - core/aidlc-common/protocols/stage-protocol-reviewer.md §12a step 2 (the shared
//     contract - written once so any future reviewer inherits it)
//   - core/agents/aidlc-product-lead-agent.md (domain-voiced restatement)
//   - core/agents/aidlc-architecture-reviewer-agent.md (domain-voiced restatement)
// plus the shipped dist/claude projection of the protocol (the other dist
// trees come from the same generated source, so one projection pin suffices).
//
// Mechanism = none: pure text invariants over files already on disk, exactly
// like t68's metadata greps. A refactor that rewords the contract should
// update these pins deliberately, not silently drop the posture.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";

const CORE_PROTOCOL = join(
  REPO_ROOT,
  "core",
  "aidlc-common",
  "protocols",
  "stage-protocol-reviewer.md",
);
const DIST_PROTOCOL = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "aidlc-common",
  "protocols",
  "stage-protocol-reviewer.md",
);
const CORE_STATIC_PROTOCOL = join(
  REPO_ROOT,
  "core",
  "aidlc-common",
  "protocols",
  "stage-protocol.md",
);
const DIST_STATIC_PROTOCOL = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "aidlc-common",
  "protocols",
  "stage-protocol.md",
);
const PRODUCT_LEAD = join(
  REPO_ROOT,
  "core",
  "agents",
  "aidlc-product-lead-agent.md",
);
const ARCH_REVIEWER = join(
  REPO_ROOT,
  "core",
  "agents",
  "aidlc-architecture-reviewer-agent.md",
);
const INTENT_CAPTURE = join(
  REPO_ROOT,
  "core",
  "aidlc-common",
  "stages",
  "ideation",
  "intent-capture.md",
);

describe("t234 adversarial review contract pins (reviewer-as-verifier)", () => {
  test("stage-protocol-reviewer.md §12a step 2 carries the shared adversarial contract", () => {
    const src = readFileSync(CORE_PROTOCOL, "utf-8");
    // Posture: refute, not confirm; READY is failed-to-refute, not default.
    expect(src).toContain("adversarial review contract");
    expect(src).toContain("refute the artifact, not to confirm it");
    expect(src).toContain(
      "READY is the verdict it fails to reach after trying to break the artifact",
    );
    // Evidence: machine-checkable grounding; opinion is not NOT-READY grounds.
    expect(src).toContain("machine-checkable evidence");
    expect(src).toContain(
      "A finding backed only by opinion is a suggestion, not grounds for NOT-READY",
    );
  });

  test("shipped dist/claude protocol carries the same contract", () => {
    const src = readFileSync(DIST_PROTOCOL, "utf-8");
    expect(src).toContain("adversarial review contract");
    expect(src).toContain("machine-checkable evidence");
  });

  test("the revision path re-runs the reviewer on changed artifacts (Part 0 + module)", () => {
    // A rejection-driven revision edits produces[] AFTER the reviewer's
    // verdict landed; without this binding the gate reopens on a stale READY.
    // With learnings on, the change asked for is a correction the learnings
    // step asks about before the revised gate - pin both so neither drifts.
    for (const path of [CORE_STATIC_PROTOCOL, DIST_STATIC_PROTOCOL]) {
      const src = readFileSync(path, "utf-8");
      expect(src).toContain(
        "re-run the `stage-protocol-reviewer.md` section 12a reviewer step before reporting revised",
      );
      expect(src).toContain(
        "fresh `## Review` verdict replacing the stale one",
      );
      expect(src).toMatch(
        /`learnings` module, the change they asked for is a correction: [^.]*learnings step before `report --result revised`/,
      );
      // With learnings enabled, Part 0 opens the gate AFTER the logged answer;
      // without the module, it opens directly after the completion summary.
      // Core carries the {{INVOKE}} token; dist carries its channel expansion.
      expect(src).toMatch(
        /After the learnings answer is logged[^:\n]*when the step asks nothing: `(?:\{\{INVOKE\}\}|bun |aidlc )/,
      );
      expect(src).not.toContain(
        "Before showing the completion message",
      );
    }
    const skill = readFileSync(
      join(REPO_ROOT, "harness", "claude", "skills", "aidlc", "SKILL.md"),
      "utf-8",
    );
    // The detailed reviewer contract is loaded from its conditional module;
    // the static SKILL pins the obligation and module path.
    expect(skill).toContain(
      "stage-protocol-reviewer.md",
    );
  });

  test("product-lead persona restates the contract in domain voice", () => {
    const src = readFileSync(PRODUCT_LEAD, "utf-8");
    expect(src).toContain("## Adversarial Posture");
    expect(src).toContain("REFUTE this artifact, not to confirm it");
    expect(src).toContain("not grounds for NOT-READY");
    expect(src).toContain("**Reviewer:** aidlc-product-lead-agent");
  });

  test("intent-capture binds product-lead review to the grounded artifact contract", () => {
    const stage = readFileSync(INTENT_CAPTURE, "utf-8");
    expect(stage).toContain("reviewer: aidlc-product-lead-agent");
    expect(stage).toContain("reviewer_max_iterations: 2");
    expect(stage).toMatch(/sensors:\n\s+- claim-sources/);
    expect(stage).toContain("## Sources");
    expect(stage).toContain("Every substantive claim block");
    expect(stage).toContain("## Assumptions & Open Questions");
    expect(stage).toContain("Do not invoke the reviewer");
    expect(stage).toContain("post-summary confirmation to a blank");
    expect(stage).toContain("record a fresh standard");
    expect(stage).toContain("reuse that single section");

    const reviewer = readFileSync(PRODUCT_LEAD, "utf-8");
    expect(reviewer).toContain("## Intent Capture Grounding Review");
    expect(reviewer).toContain(
      "Apply this section only when reviewing `intent-capture`",
    );
    expect(reviewer).toMatch(
      /Other stages do not\s+produce this source register or inline citation format/,
    );
    expect(reviewer).toContain(
      "Does every substantive claim trace to a permitted source",
    );
    expect(reviewer).toContain(
      "An unresolved citation or an unsourced claim presented as fact is",
    );
  });

  test("reviewer guidance asks only for commands named in the brief", () => {
    for (const root of [join(REPO_ROOT, "core"), join(REPO_ROOT, "dist", "claude", ".claude")]) {
      const read = (...path: string[]) => readFileSync(join(root, ...path), "utf-8");
      const protocol = read("aidlc-common", "protocols", "stage-protocol-reviewer.md");
      const unit = read("aidlc-common", "protocols", "stage-protocol-reviewer-unit.md");
      const product = read("agents", "aidlc-product-lead-agent.md");
      const persona = read("agents", "aidlc-architecture-reviewer-agent.md");
      const guidance = read("knowledge", "aidlc-architecture-reviewer-agent", "reviewing.md");
      for (const text of [protocol, unit, product, persona, guidance]) {
        expect(text).not.toMatch(/validation tools/i);
      }
      for (const text of [persona, guidance]) {
        expect(text).not.toMatch(/sensor results?/i);
        expect(text).not.toContain("validate-domain-model");
        expect(text).not.toContain("validate-entities");
        expect(text).toContain("commands the brief names");
      }
      expect(guidance).not.toContain("### Validation Tool Results");
      expect(protocol).toContain("test_command");
      expect(unit).toContain("unit-test-instructions.md");
      expect(unit).toContain("Construction Verification Command");
      expect(persona).toContain("Unit's test command");
      expect(persona).toContain("recorded verification command");
      expect(persona).toContain("a missing run is never by itself grounds for NOT-READY");
    }
  });

  test("architecture-reviewer persona restates the contract in domain voice", () => {
    const src = readFileSync(ARCH_REVIEWER, "utf-8");
    expect(src).toContain("## Adversarial Posture");
    expect(src).toContain("REFUTE this design, not to confirm it");
    expect(src).toContain("not grounds for NOT-READY");
    expect(src).toContain("**Reviewer:** aidlc-architecture-reviewer-agent");
  });
});
