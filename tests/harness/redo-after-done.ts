// A redo after the work finished, driven with no model through the real engine
// and hooks (tests/harness/scope-run.ts): a bugfix, or classic with two Units,
// with the stages after Code Generation skipped, so the work finishes at Code
// Generation. The t-scope-run-redo-after-done* files make the moves; these are
// the stages each skips and the read of the work list.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activeRecord } from "./scope-run.ts";

// The work's row on the work list (intents.json), which `intent list` and the
// running-work readers show: in flight while a redo runs, complete again at done.
export function listed(proj: string): string | undefined {
  const { space, intent } = activeRecord(proj);
  const rows = JSON.parse(readFileSync(join(proj, "aidlc", "spaces", space, "intents", "intents.json"), "utf-8")) as
    Array<{ dirName: string; status: string }>;
  return rows.find((row) => row.dirName === intent)?.status;
}

export const SKIP = ["--skip", "build-and-test,deployment-pipeline,deployment-execution"];
// Classic with two Units: the design stages that add no wiring skipped, and Build and Test, so it finishes at Code Generation.
export const CLASSIC_SKIP = [
  "--skip", ["practices-discovery", "user-stories", "refined-mockups", "domain-design", "contract-design", "delivery-planning",
    "nfr-requirements", "nfr-design", "infrastructure-design", "build-and-test"].join(","),
];
