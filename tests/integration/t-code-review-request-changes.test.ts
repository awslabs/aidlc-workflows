// covers: stage:construction/code-review, hook:aidlc-plan-approval-guard, subcommand:aidlc-orchestrate:report
//
// Request Changes at Code Review's own approval, on the real engine and the
// real plan-approval hook, with no model (tests/harness/scope-run.ts). A
// person meets that approval in work without Units, and in work whose Units
// are built stage by stage; built one Unit at a time, the Unit's checkpoint is
// the approval instead. The developer the change goes to and the developer's
// write to the source both pass the hook, under a strict Guard Policy and with
// it off; `next` then leads to a fresh review pass and back to the approval,
// and never asks for Code Generation's review again.
//
// The hook is asked, not skipped: Code Generation is not the step there and
// the start names no Code Generation target, so it lets the call through before
// it reads the Guard Policy. Its checks that hold at every stage still run
// first: the integrity of AI-DLC's own records, that the chat is on this work,
// and, for a shell command, that no system package is installed unasked.
//
// The change follows the order of the stage's Step 6: the rejection is
// reported, then the developer works, then code-review.md is refreshed. A real
// host needs that order. Its review freeze, which this harness does not fire,
// holds a write to code-review.md after the review until the rejection lifts it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { MATRIX_SKIP, MATRIX_UNITS } from "../harness/guard-matrix.ts";
import {
  activeRecord,
  AgentStandIn,
  auditEvents,
  cleanupScopeProjects,
  createScopeProject,
  declaredScope,
  type Directive,
  field,
  PersonScript,
  SCOPE_RUN_TIMEOUT_MS,
  type StandInOptions,
} from "../harness/scope-run.ts";

afterAll(cleanupScopeProjects);

const CG = "code-generation";
const CR = "code-review";
const CHANGE = "also export the number as a word";

interface Form {
  name: string;
  scope: string;
  flags: string[];
  /** The source file the change goes to, and the Unit whose code-review.md is refreshed after it. */
  source: string;
  unit: string | null;
  /** Each fresh review after the change, by its Unit: a rejected stage is reviewed for every Unit. */
  reviewed: Array<string | null>;
  options: StandInOptions;
}

const FORMS: Form[] = [
  { name: "work without Units", scope: "bugfix", flags: ["--add", CR], source: "src/scope-run.ts", unit: null, reviewed: [null], options: {} },
  {
    name: "Units built stage by stage",
    scope: "classic",
    flags: ["--skip", MATRIX_SKIP.join(","), "--add", CR],
    source: `src/${MATRIX_UNITS[1]}.ts`,
    unit: MATRIX_UNITS[1],
    reviewed: MATRIX_UNITS,
    options: {
      units: MATRIX_UNITS,
      afterApproval: (stage, agent) => {
        if (stage === "units-generation") {
          agent.person.say("build it stage by stage: every Unit through each stage before the next");
          agent.must("state", "set-construction-iteration", "stage-major", "--message", agent.latestMessageId());
        }
        return undefined;
      },
    },
  },
];

/** The person asks for one change at the first approval of Code Review; from there every call goes through the hook. */
class AsksForAChange extends AgentStandIn {
  source = "";
  /** How many questions the person had been asked once they asked for the change; -1 before it. */
  askedBefore = -1;
  /** What the hook answered for the developer's start and its write (0 lets the call through). */
  readonly judged: number[] = [];

  override gate(d: Directive): void {
    if (d.stage !== CR || this.askedBefore >= 0) {
      super.gate(d);
      return;
    }
    const { host, source } = this;
    host.fullHost = true;
    this.report(CR, "--result", "awaiting-approval");
    this.askPerson("approval", CR, "code-review is ready for your review. How would you like to proceed?",
      ["Approve", "Request Changes"], `Request Changes: ${CHANGE}`);
    this.askedBefore = this.asked.length;
    this.report(CR, "--result", "rejected", "--user-input", "Request Changes");
    const from = host.calls.length;
    host.task("aidlc-developer-agent", `The person asked for this at the approval of Code Review: ${CHANGE}`, () =>
      host.write(source, `${readFileSync(join(host.proj, source), "utf-8")}export const word = (): string => "forty-two";\n`));
    this.judged.push(...host.calls.slice(from).filter((call) => call.what === "hook plan-approval-guard").map((call) => call.status));
    const dossier = (d.produces as string[]).find((path) => path.endsWith("code-review.md"));
    if (dossier === undefined) this.fail("Code Review names no code-review.md", d);
    host.write(dossier, `${readFileSync(join(host.proj, dossier), "utf-8")}\n## Checks\n\n` +
      `| Check | Command | Result |\n|---|---|---|\n| unit tests | bun test test/ | PASS |\n\n## Repairs\n\n- ${source}\n`);
  }
}

describe("Request Changes at Code Review's own approval", () => {
  for (const form of FORMS) {
    for (const policy of ["strict", "off"]) {
      test(`${form.name}, Guard Policy ${policy}: the developer makes the change, and a fresh review leads back to the approval`, () => {
        const { proj, host } = createScopeProject(declaredScope(form.scope).existingCode ? "code" : "empty");
        const agent = new AsksForAChange(host, new PersonScript(host), { ...form.options, until: (d) => d.stage === "build-and-test" });
        agent.source = form.source;
        const next = agent.drive(agent.begin("fix the number", ["--scope", form.scope, ...form.flags, "--guard-policy", policy]));

        expect(agent.judged, "the developer's start, then its write").toEqual([0, 0]);
        expect(host.refusals).toEqual([]);
        expect(readFileSync(join(proj, form.source), "utf-8")).toContain("forty-two");

        const events = auditEvents(proj);
        const rejected = events.findIndex((e) => e.event === "GATE_REJECTED");
        expect(field(events[rejected]?.block ?? "", "Stage")).toBe(CR);
        const since = events.slice(rejected + 1);
        const rows = (event: string) =>
          since.filter((e) => e.event === event).map((e) => [field(e.block, "Stage"), field(e.block, "Unit")]);
        const fresh = form.reviewed.map((unit) => [CR, unit]);
        expect(rows("REVIEW_REQUESTED")).toEqual(fresh);
        expect(rows("REVIEW_COMPLETED")).toEqual(fresh);
        // The fresh review is of the refreshed code-review.md, not of the one the first review read.
        const reviewOf = (from: typeof events) => {
          const row = from.find((e) => e.event === "REVIEW_COMPLETED" && field(e.block, "Stage") === CR && field(e.block, "Unit") === form.unit);
          return field(row?.block ?? "", "Artifact Fingerprint");
        };
        expect(reviewOf(events)).toBeTruthy();
        expect(reviewOf(since)).toBeTruthy();
        expect(reviewOf(since)).not.toBe(reviewOf(events));
        expect(rows("GATE_APPROVED").map(([stage]) => stage)).toEqual([CR]);
        expect(rows("GATE_REJECTED")).toEqual([]);

        // The person is asked for the approval once more, and nothing else.
        expect(agent.asked.slice(agent.askedBefore).map((q) => `${q.what} ${q.stage}`)).toEqual([`approval ${CR}`]);
        expect(next).toMatchObject({ kind: "run-stage", stage: "build-and-test" });
        const state = readFileSync(activeRecord(proj).state, "utf-8");
        expect(state).toMatch(new RegExp(`^- \\[x\\] ${CG} `, "m"));
        expect(state).toMatch(new RegExp(`^- \\[x\\] ${CR} `, "m"));
      }, SCOPE_RUN_TIMEOUT_MS);
    }
  }
});
