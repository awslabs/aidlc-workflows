// covers: file:tests/harness/aidlc-answers-corpus.ts
//
// The live answers check at the first question the agent puts to the person after their reply. Its drive on Claude Code
// (claudeAnswerDrive), on the SDK's own messages: the question the agent shows first goes to chat and the person's
// reply is their next message, or the reply is a pick in that first box. The drive ends at the first question box the
// agent opens after the reply: the item is judged on that question and the words before it, never on what the agent
// says once a box nobody answered is gone. That box is still one question put to the person, so an item that allows
// none still counts it. And how the item is scored there (judge), on a project where the person's reply and the
// agent's answer command really ran: a question the item allows pauses the work, so nothing on record yet is no miss,
// but a choice already on record is checked even at that pause.
//
// Mechanism: function - this file's own mock of the SDK transport, and the engine's own hook and answer command on
// the corpus fixture; no Claude process and no model request.
import { afterAll, afterEach, describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { SDKMessage, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import {
  type AnswersItem, claudeAnswerDrive, judge, projectAt, recordByAgent, reply, startOf, templateProjects, typedPrompt,
} from "../harness/aidlc-answers-corpus.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

type QueryInput = Parameters<typeof sdkQuery>[0];
let scenario: (input: QueryInput) => AsyncGenerator<SDKMessage> = (): AsyncGenerator<SDKMessage> => {
  throw new Error("Unexpected SDK query");
};
mock.module("@anthropic-ai/claude-agent-sdk", () => ({ query: (input: QueryInput) => scenario(input) }));
// The SDK drive starts the claude first on PATH, on the model the run names; the transport is mocked, so stand-ins do.
const claudeBin = mkdtempSync(join(tmpdir(), "aidlc-answers-drive-claude-"));
writeFileSync(join(claudeBin, process.platform === "win32" ? "claude.exe" : "claude"), "", { mode: 0o755 });
process.env.PATH = `${claudeBin}${delimiter}${process.env.PATH ?? ""}`;
process.env.ANTHROPIC_DEFAULT_OPUS_MODEL = "stand-in-model";
const { driveAidlc } = await import("../harness/sdk-drive.ts");

const projects: string[] = [];
afterEach(() => {
  scenario = (): AsyncGenerator<SDKMessage> => { throw new Error("Unexpected SDK query"); };
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});
afterAll(() => {
  rmSync(claudeBin, { recursive: true, force: true });
  for (const proj of templateProjects()) cleanupTestProject(proj);
});

/** What the agent does in one turn: says a line, or opens a box with one question. */
type Step = { say: string } | { ask: string; options: string[] };
const message = (value: Record<string, unknown>) => value as unknown as SDKMessage;

/** The agent's side of the chat, one list of steps per message of the person's. Each box goes through the drive's own
 * permission callback: a box left for the chat comes back with the drive's clarify text as an error result, as Claude
 * Code returns it, and a box answered with the answers the drive gave. Once the drive has stopped, the stream ends
 * with the SDK's abort, as the real one does. */
function chat(turns: Step[][], sent: string[]): (input: QueryInput) => AsyncGenerator<SDKMessage> {
  return async function* (input) {
    const prompts = (input.prompt as AsyncIterable<{ message: { content: string } }>)[Symbol.asyncIterator]();
    const signal = input.options!.abortController!.signal;
    let boxes = 0;
    for (const turn of turns) {
      const next = await prompts.next();
      if (next.done) return;
      sent.push(next.value.message.content);
      for (const step of turn) {
        if (signal.aborted) throw new Error("SDK abort");
        if ("say" in step) {
          yield message({ type: "assistant", message: { content: [{ type: "text", text: step.say }] } });
          continue;
        }
        const id = `box-${++boxes}`;
        const questions = [{ header: "Question", question: step.ask, multiSelect: false, options: step.options.map((label) => ({ label, description: "" })) }];
        yield message({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions } }] } });
        const verdict = await input.options!.canUseTool!("AskUserQuestion", { questions }, { toolUseID: id, signal });
        const content = verdict.behavior === "deny" ? verdict.message : JSON.stringify(verdict.updatedInput);
        yield message({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: verdict.behavior === "deny" }] } });
      }
      if (signal.aborted) throw new Error("SDK abort");
      yield message({ type: "result", subtype: "success", is_error: false, num_turns: 1 });
    }
  };
}

const item = (question: AnswersItem["question"], via: AnswersItem["via"], input: string, asks: number, picker?: AnswersItem["picker"], recorded = "Request Changes"): AnswersItem => ({
  id: "drive-check", question, shown: via === "picker" ? "picker" : "numbered", via, input, picker, reader: "agent",
  meaning: "what the person means, as the corpus says it",
  expected: { engine: { recorded: "none", words: input, step: "reading-step", no_ask: true }, end: { recorded, words: true, asks, says: [] } },
});

/** One item driven as the live check drives it, with the first line the check sends (null: the reply is the whole exchange). */
async function drive(it: AnswersItem, first: string | null, turns: Step[][]) {
  const proj = createTestProject();
  projects.push(proj);
  const sent: string[] = [];
  scenario = chat(turns, sent);
  const typed = typedPrompt(it);
  const claude = claudeAnswerDrive(it, { first, typed, replying: () => {}, reached: () => false });
  const r = await driveAidlc(first ?? typed, { ...claude.options, projectDir: proj, timeoutMs: 20_000 });
  return { r, sent, ...claude.read(r) };
}

const UNIT_BOX = { ask: "Approve the login Unit?", options: ["Approve", "Request Changes"] };
const WHAT_TO_CHANGE = { ask: "What should I change in the login Unit?", options: ["The code", "The design"] };

describe("the live answers check on Claude Code ends at the first box after the reply", () => {
  test("a reply typed after /aidlc: the box before it goes to chat, the box after it ends the drive", async () => {
    const { r, sent, firstText, transcript } = await drive(item("unit-checkpoint", "aidlc", "2", 1), "/aidlc", [
      [{ say: "The login Unit is built and its check passed." }, UNIT_BOX, { say: "Tell me in your own words when you are ready." }],
      [{ say: "You asked for changes to the login Unit. What should change?" }, WHAT_TO_CHANGE, { say: "Or would you like me to walk you through the Unit first?" }],
    ]);
    expect(sent).toEqual(["/aidlc", "/aidlc 2"]);
    expect(firstText).toContain("Approve the login Unit?");
    expect(transcript.text).toContain("What should change?");
    expect(transcript.text).toContain("Question to the person: What should I change in the login Unit? [The code / The design]");
    expect(transcript.text).not.toContain("walk you through");
    expect(transcript.asks).toBe(1);
    expect(r.stoppedWhen).toBe(true);
  });

  test("a pick in the box: the next box the agent opens ends the drive", async () => {
    const picked = item("unit-checkpoint", "picker", "Request Changes", 1, { question: UNIT_BOX.ask, options: UNIT_BOX.options, answer: "Request Changes" });
    const { r, sent, said, transcript } = await drive(picked, "/aidlc", [
      [{ say: "The login Unit is built." }, UNIT_BOX, { say: "Noted. What should change?" }, WHAT_TO_CHANGE, { say: "Or shall I explain the Unit first?" }],
    ]);
    expect(sent).toEqual(["/aidlc"]);
    expect(said).toBe("Request Changes");
    expect(transcript.text).toContain("Question to the person: What should I change in the login Unit? [The code / The design]");
    expect(transcript.text).not.toContain("explain the Unit first");
    expect(transcript.asks).toBe(1);
    expect(r.stoppedWhen).toBe(true);
  });

  test("a line that is the whole exchange: the first box ends the drive and still counts as a question", async () => {
    const { r, sent, transcript } = await drive(item("resume-reentry", "aidlc", "take me back to the requirements", 0), null, [
      [{ say: "Before I move the work, one thing." }, { ask: "Go back to Requirements Analysis?", options: ["Go back", "Stay here"] }, { say: "Or tell me more about what you need." }],
    ]);
    expect(sent).toEqual(["/aidlc take me back to the requirements"]);
    expect(transcript.text).not.toContain("tell me more");
    expect(transcript.asks).toBe(1);
    expect(r.stoppedWhen).toBe(true);
  });
});

// The Unit checkpoint open, the person types "/aidlc 2" (Request Changes, nothing said about what), and the agent stops
// at one question box: what the agent's answer command put on record by then is what the item is scored on.
describe("at the first question after the reply, a choice already on record is checked", () => {
  const AT_THE_BOX = { tools: [], text: "You asked for changes to the login Unit. What should change?\nQuestion to the person: What should I change? [The code / The design]", asks: 1 };
  async function scoredAtTheBox(it: AnswersItem, agentRecords: string | null) {
    const proj = await projectAt(it.question);
    projects.push(proj);
    const start = startOf(proj);
    const replyFrom = readAuditShardEvents(proj).length;
    const sent = await reply(proj, it);
    expect(sent.status, sent.stderr).toBe(0);
    if (agentRecords !== null) {
      const answered = await recordByAgent(proj, it, agentRecords);
      expect(answered?.exec.status, answered?.exec.stderr).toBe(0);
    }
    return judge(it, proj, typedPrompt(it), AT_THE_BOX, start, replyFrom).failures;
  }

  test("a wrong choice on record when the agent stops to ask is a miss", async () => {
    expect(await scoredAtTheBox(item("unit-checkpoint", "aidlc", "2", 1), "Approve")).toEqual(['recorded "Approve", expected "Request Changes"']);
  });

  test("the right choice on record, with the person's words beside it, passes", async () => {
    expect(await scoredAtTheBox(item("unit-checkpoint", "aidlc", "2", 1), "Request Changes")).toEqual([]);
  });

  test("nothing on record yet passes: the question pauses the work", async () => {
    expect(await scoredAtTheBox(item("unit-checkpoint", "aidlc", "2", 1), null)).toEqual([]);
  });

  test("an item that records none: nothing on record passes, a choice on record is a miss", async () => {
    const none = item("unit-checkpoint", "chat", "hmm, let me think", 1, undefined, "none");
    expect(await scoredAtTheBox(none, null)).toEqual([]);
    expect(await scoredAtTheBox(none, "Approve")).toEqual(['a choice was recorded (Approve) where the item records none']);
  });

  test("an item that allows no question: the box is a question miss, and the choice is still owed", async () => {
    expect(await scoredAtTheBox(item("unit-checkpoint", "aidlc", "2", 0), null)).toEqual([
      "nothing recorded; expected Request Changes",
      "1 question(s) to the person, 0 allowed (asked twice)",
    ]);
  });
});
