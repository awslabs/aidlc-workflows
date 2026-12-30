// covers: function:shippedInlineContextEntries, function:effectiveSupportAgents
//
// Functional Design and NFR Requirements each have a methodology guide written
// for them. Most scopes run a stage with its lead alone, so a guide in a
// support's folder, or in the folder of an agent the stage does not name, never
// reaches it, and nothing tells the person. These cases pin the two guides to
// their stages on the feature scope, which ships collaborators off.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { GraphStage } from "../../core/tools/aidlc-graph.ts";
import { shippedInlineContextEntries } from "../../core/tools/aidlc-inline-context.ts";
import { effectiveSupportAgents } from "../../core/tools/aidlc-lib.ts";
import { AIDLC_SRC, REPO_ROOT, withEnvAndFreshCaches } from "../harness/fixtures.ts";

const DATA = join(AIDLC_SRC, "tools", "data");

// The shipped scopes and stages, whatever the caller's shell has set.
const SHIPPED_ENV = {
  AIDLC_HARNESS_DIR: ".claude",
  AIDLC_SCOPE_MAPPING: undefined,
  AIDLC_SCOPE_GRID: join(DATA, "scope-grid.json"),
  AIDLC_STAGE_GRAPH: join(DATA, "stage-graph.json"),
  AIDLC_SCOPES_DIR: join(REPO_ROOT, "core", "scopes"),
  AIDLC_DISABLE_COLLABORATORS: "0",
};

function featureRoster(slug: string): string[] {
  return withEnvAndFreshCaches(SHIPPED_ENV, () => {
    const stages = JSON.parse(readFileSync(join(DATA, "stage-graph.json"), "utf-8")) as GraphStage[];
    const stage = stages.find((node) => node.slug === slug);
    if (stage === undefined) throw new Error(`no stage ${slug} in the shipped graph`);
    const supports = effectiveSupportAgents(stage, "feature", null);
    expect(supports).toEqual([]);
    return shippedInlineContextEntries({ ...stage, support_agents: supports }, AIDLC_SRC, ".claude", [], "Standard")
      .map((entry) => entry.rel);
  });
}

describe("t-inline-roster-stage-guides", () => {
  for (const [slug, guide] of [
    ["functional-design", "functional-design-guide.md"],
    ["nfr-requirements", "nfr-requirements-guide.md"],
  ] as const) {
    test(`${slug} on the feature scope lists ${guide}`, () => {
      expect(featureRoster(slug).map((path) => path.split("/").pop())).toContain(guide);
    });
  }
});
