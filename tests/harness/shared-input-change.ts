// What the unit cases of starting early and of a change to a shared input share
// (t-unit-early-start, t-unit-shared-input-change and
// t-unit-shared-input-lead-change): the input they change, a step's change
// notices, the lead's own change said in their chat, and the shared-input
// cases' helpers that the cases of the lead's own change use too.

import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { AIDLC_SRC } from "./fixtures.ts";
import {
  codeGenerated,
  codeGeneratedAgain,
  fetchRecords,
  git,
  HOME_RECORD,
  hook,
  next,
  personsChat,
  type PlanHome,
  planWordAt,
  recordHostOf,
  type refundsTakenInClone,
  run,
  tempDir,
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

// What the cases of a text kept after the lead's no share (t-unit-kept-text-lead-line, t-unit-kept-text-not-said):
// alice sends a change to the requirements, the lead turns it down, and she builds with a text of her own.
export const TURNED_DOWN_LINE = "You turned down alice's change to the requirements, and when they pushed, their copy was not the same as your text: " +
  "what they built uses theirs.";
export const MADE_BEFORE_LINE = "alice's copy of the requirements has their own edit, made on the version before your change, and they kept it: " +
  "what they built uses theirs.";
export const SENT = "# Requirements\n\nFR1 refunds, partial amounts too.\n";
export const THREE_RULES = "# Requirements\n\nFR1 refunds.\n\nFR2 receipts.\n\nFR3 reports.\n";

export type Taken = ReturnType<typeof refundsTakenInClone>;
export type KeptText = Taken & { copy: string };

export function leadChangesInput({ home, alice }: Taken, text: string): void {
  const words = `change the requirements, ${text.length} letters`;
  leadSays(home.dir, words);
  const sent = leadsOwnChange(home.dir, "requirements.md", words, fileOf(home, text));
  expect(sent.status, sent.out).toBe(0);
  fetchRecords(alice);
}

// alice's build with the three rules on the plan, taken in before she changes anything.
export function withThreeRules(taken: Taken): Taken {
  leadChangesInput(taken, THREE_RULES);
  next(taken.alice);
  return taken;
}

export function sendsChange({ alice, home }: Taken): void {
  const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice);
  expect(sent.status, sent.out).toBe(0);
  fetchRecords(home.dir);
}

// alice's change on her Unit's record as a release before leaves it: with no word of the version it was made on.
export function sentWithoutItsVersion({ home }: Taken): void {
  const host = recordHostOf(home, "refunds");
  const ref = `refs/aidlc/claims/${home.id8}/refunds`;
  const scratch = tempDir("record-before");
  git(scratch, ["init", "-q"]);
  git(scratch, ["config", "user.name", "alice"]);
  git(scratch, ["config", "user.email", "alice@example.test"]);
  git(scratch, ["fetch", "-q", host, `${ref}:refs/tip`]);
  git(scratch, ["read-tree", "refs/tip"]);
  const json = JSON.parse(git(scratch, ["show", "refs/tip:unit.json"])) as { proposals: Array<{ taken?: string }> };
  expect(json.proposals.map((proposal) => typeof proposal.taken)).toEqual(["string"]);
  for (const proposal of json.proposals) delete proposal.taken;
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: scratch, input: `${JSON.stringify(json, null, 2)}\n`, encoding: "utf-8" });
  git(scratch, ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},unit.json`]);
  git(scratch, ["push", "-q", host, `${git(scratch, ["commit-tree", git(scratch, ["write-tree"]), "-p", "refs/tip", "-m", "made again"])}:${ref}`]);
  fetchRecords(home.dir);
}

// `meanwhile` is what happens before the lead's answer.
export function changeTurnedDown(taken: Taken, text = SENT, meanwhile?: () => void): KeptText {
  const copy = join(taken.record, ...REQUIREMENTS.split("/"));
  writeFileSync(copy, text);
  sendsChange(taken);
  meanwhile?.();
  next(taken.home.dir);
  const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], taken.home.dir);
  expect(down.status, down.out).toBe(0);
  fetchRecords(taken.alice);
  return { ...taken, copy };
}

// Past the second it is now: the times on the record are to the second, and a person's next step is seconds away.
export const pastThisSecond = () => Bun.sleepSync(1_000 - (Date.now() % 1_000) + 10);

// alice's next look, then the text she wants to build with, and the look after it.
export function keepsText({ alice, copy }: KeptText, text: string): void {
  next(alice);
  writeFileSync(copy, text);
  next(alice);
}

// `again`: a review fix on a Unit pushed before.
export function pushesUnit({ alice, record, home }: Taken, again = false): void {
  if (again) codeGeneratedAgain(alice);
  else codeGenerated(alice, record);
  pastThisSecond();
  const sent = run(UNIT, ["push"], alice);
  expect(sent.status, sent.out).toBe(0);
  fetchRecords(home.dir);
}

// The lead's lines about alice's text in a new chat, in their order; a second look in that chat says none of them again.
export function leadReads({ home }: Taken): string[] {
  const chat = personsChat("lead-look");
  const look = () => notices(next(home.dir, chat)).filter((line) => line.includes("alice's"));
  const said = look();
  expect(look()).toEqual([]);
  return said;
}

// What the cases of the question whether to compare share (t-unit-lead-change-asked, t-unit-lead-change-reply): the
// lead changes a shared input of which alice's copy has a change of her own.
export const COMPARE = "unit-lead-change";
export const OWN_RULES = THREE_RULES.replace("FR1 refunds.", "FR1 refunds, partial amounts too.");
export const MONTHLY = THREE_RULES.replace("FR3 reports.", "FR3 monthly reports.");
export const COMPARE_FIRST = "Compare them first (Recommended)";
export const GO_ON = "Go on with my copy as it is";
export const besideOf = (copy: string) => `${copy.replace(/\.md$/, "")}.from-lead.md`;

export interface ChoiceShown { label: string; detail?: string; command?: string }

// What the question says of her copy: that it has an edit of hers, or that it is the text her build took last.
const OWN_CHANGE = "Your copy has a change of your own";
const OLDER_KEPT = "Your copy is the lead's earlier text, which you kept";

// The question as the maintainer worded it, for lines that are new in the lead's text.
export function compareQuestion(lines: string[], by = "lead changed the requirements", unit = "refunds", copyIs = OWN_CHANGE): string {
  const one = lines.length === 1;
  return `${by}. ${copyIs}, so I left it alone. The new text is next to it, in requirements.from-lead.md, ` +
    `and ${one ? "this line is" : "these lines are"} new there:\n\n${lines.map((line) => `"${line}"`).join("\n")}\n\n` +
    `Do you want to compare the two before I go on with ${unit}? I would: as it stands, ${unit} is built without ${one ? "that line" : "them"}.`;
}

// The same where no line is shown: what is told in place of it, or nothing.
export const compareCounted = (told: string, by = "lead changed the requirements", unit = "refunds"): string =>
  `${by}. ${OWN_CHANGE}, so I left it alone. The new text is next to it, in requirements.from-lead.md.${told}\n\n` +
  `Do you want to compare the two before I go on with ${unit}? I would: as it stands, ${unit} is built without that change.`;

// The question about lines that are new while her copy is the text her build took last.
export const compareOlder = (...lines: string[]): string => compareQuestion(lines, undefined, undefined, OLDER_KEPT);

// alice's own change, on the three rules, and the question whether to send it asked before: what is asked after this is
// about the lead's change alone.
export function withOwnChange(taken: Taken, text = OWN_RULES): KeptText {
  withThreeRules(taken);
  const copy = join(taken.record, ...REQUIREMENTS.split("/"));
  writeFileSync(copy, text);
  expect(next(taken.alice).ask_type).toBe("unit-propose");
  return { ...taken, copy };
}

// A chat on a host that names it to the agent's commands itself, as Claude Code, Codex, Kiro CLI and opencode do.
export const namedChat = (session: string): NodeJS.ProcessEnv => ({ ...personsChat(session), AIDLC_SESSION_OVERRIDE_SOURCE: "payload" });

// What she types in a chat, through its prompt hook, and the step the agent then takes. A reply is always said this
// way: which chat it came from is what the hook writes.
export function says(dir: string, session: string, words: string): void {
  const said = hook(dir, namedChat(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words });
  expect(said.status, said.out).toBe(0);
}
export function stepAfter(dir: string, session: string, words = "/aidlc"): Record<string, unknown> {
  says(dir, session, words);
  return next(dir, namedChat(session));
}

export const rowsOf = (dir: string, event: string, type: string) => readAuditShardEvents(dir)
  .filter((row) => row.event === event && auditBlockField(row.block, "Question Type") === type);
export const marksOf = (record: string) => readdirSync(join(record, ".aidlc-engine")).filter((name) => name.startsWith(`${COMPARE}-`)).sort();

// Her pick in Claude Code's question box, as the host's hook gets it.
export function picks(dir: string, session: string, question: string, choices: ChoiceShown[], label: string): void {
  const envelope = {
    cwd: dir, hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", session_id: session,
    tool_input: { questions: [{ question, options: choices.map((choice) => ({ label: choice.label, description: choice.detail })) }] },
    tool_response: { answers: { [question]: label } },
  };
  const sent = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: dir, encoding: "utf-8", env: { ...namedChat(session), CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir }, input: JSON.stringify(envelope),
  });
  expect(sent.status, `${sent.stdout}${sent.stderr}`).toBe(0);
}

// The step is the question, with nothing of today's line beside it.
export function expectAsked(step: Record<string, unknown>, question: string): void {
  expect([step.kind, step.ask_type], JSON.stringify(step).slice(0, 600)).toEqual(["ask", COMPARE]);
  expect(step.question).toBe(question);
  expect(notices(step).join(" ")).not.toContain("put the new version beside it");
}

export const leftItsTime = (record: string, hook: string) => existsSync(join(record, ".aidlc-engine", "hooks-health", `${hook}.last`));

// The host's hook before each command of the agent: with the hooks at work one has run between two steps.
export function hooksRun({ alice, record }: KeptText, session = "alice-chat"): void {
  const ran = hook(alice, namedChat(session), {
    hook_event_name: "PreToolUse", session_id: session, tool_name: "Bash", tool_input: { command: "aidlc engine orchestrate next" },
  });
  expect(ran.status, ran.out).toBe(0);
  expect(leftItsTime(record, "plan-approval-guard")).toBe(true);
}
