// What the unit cases of starting early and of a change to a shared input share
// (t-unit-early-start, t-unit-shared-input-change and
// t-unit-shared-input-lead-change): the input they change, a step's change
// notices, the lead's own change said in their chat, and the shared-input
// cases' helpers that the cases of the lead's own change use too.

import { expect } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  git,
  HOME_RECORD,
  hook,
  personsChat,
  type PlanHome,
  planWordAt,
  run,
  UNIT,
  planRefOf,
} from "./team-build.ts";

export const REQUIREMENTS = "inception/requirements-analysis/requirements.md";

export function notices(step: Record<string, unknown>): string[] {
  return (step.change_notices ?? []) as string[];
}

// The lead's own change to a shared input: they say it in their chat (its prompt hook keeps the message), and on
// their word the agent runs the one step with no Unit and no answer.
export const LEAD_CHAT = "lead-own-change";
export function leadSays(dir: string, words: string): string {
  const said = hook(dir, personsChat(LEAD_CHAT), { hook_event_name: "UserPromptSubmit", session_id: LEAD_CHAT, prompt: words });
  expect(said.status, said.out).toBe(0);
  const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Session") === LEAD_CHAT);
  return auditBlockField(turn?.block ?? "", "Message Id") ?? "";
}
export const leadsOwnChange = (dir: string, input: string, words: string, file?: string) =>
  run(UNIT, ["amend", "--input", input, ...(file === undefined ? [] : ["--file", file]), "--person-words", words], dir, personsChat(LEAD_CHAT));
export const amendedRows = (dir: string) => readAuditShardEvents(dir).filter((row) => row.event === "SHARED_INPUT_AMENDED");

export const planText = (home: PlanHome): string => git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:inputs/${REQUIREMENTS}`]);

export function receiptHere(dir: string) {
  const basis = JSON.stringify({ schema: 3, graphContract: "g", projectType: null, inputs: [], outputs: [{ artifact: "requirements", producer: "requirements-analysis", required: true, instanceCount: 1, presentCount: 1, structureHash: "a", contentHash: "a" }] });
  appendAuditEntry("STAGE_COMPLETED", { Stage: "requirements-analysis", "Validation Basis": basis }, dir);
}

export const homeCopyOf = (home: { dir: string }) => join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
export const STORE_CREDIT = "# Requirements\n\nFR1 refunds, by store credit too.\n";
export const amendmentsOf = (home: PlanHome, unit: string) => ((planWordAt(home, unit) as { amendments?: unknown[] } | undefined)?.amendments ?? []).length;
// A file of the lead's own from before their message (their text, a draft they were shown), dated an hour back: one
// written at or after their message waits for their yes, and the cases that call this are about what a send does.
export function fileOf(home: { dir: string }, text: string, name = "new-requirements.md"): string {
  const file = join(home.dir, name);
  writeFileSync(file, text);
  const before = new Date(Date.now() - 3_600_000);
  utimesSync(file, before, before);
  return file;
}
