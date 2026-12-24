import { expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  auditBlockField, getField, type IntentRegistryEntry, listIntents,
  readAuditShardEvents, readIntentRegistry,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { codexExecDiagnostic, type CodexExecution } from "./codex-test-lifecycle.ts";
import { turnEvidence } from "./codex-turn-evidence.ts";
import { carriedAgentRulesText, memoryCopyText } from "./fixtures.ts";

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODEX_TOOL = /^(?:\.\/)?\.codex\/tools\/aidlc\.ts$|^\/[^\s'"]*\/\.codex\/tools\/aidlc\.ts$/;
const UNQUOTED_WORD = /^[A-Za-z0-9_./:=@,+%-]+$/;

/** The argv of ONE literal `bun .codex/tools/aidlc.ts ...` invocation, or null. */
export function exactCodexUtilityArgv(command: string): string[] | null {
  const chain = exactCodexUtilityChain(command);
  return chain !== null && chain.length === 1 ? chain[0] : null;
}

/** The argv of each literal `bun .codex/tools/aidlc.ts ...` invocation in one
 * command, or null.
 * Codex reports commands through its own `<shell> -lc '<command>'` wrapper, or
 * `"C:\\...\\pwsh.exe" -Command '<command>'` on Windows. The model chooses per
 * call whether the shell is a login shell; a non-login call is `<shell> -c` or
 * `pwsh.exe -NoProfile -Command`. The wrapped text must be one invocation, or
 * several, each on its own line or joined by a standalone `&&`, with plain
 * words and quotes only. Any other shell composition, substitutions,
 * redirections, comments, globs, expansions, an empty link, and any other
 * executable leave nothing to attribute the route to.
 * Codex reports the whole chain with one exit code, the last line's: an exit 0
 * means every link on the last line ran and exited 0, since `&&` stops at the
 * first failure. A failed call before the last line break is not seen: only the
 * caller's disk checks hold it, and they pass when the state is right at the
 * end, whatever built it. A failing last line still fails the chain. */
function exactCodexUtilityChain(command: string): string[][] | null {
  const wrapped = /^(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c|"[A-Za-z]:(?:\\\\[^"\\]+)*\\\\pwsh\.exe" (?:-NoProfile )?-Command) (?:'([^']*)'|"((?:[^"\\$`]|\\")*)")$/.exec(command);
  const text = (wrapped ? (wrapped[1] ?? wrapped[2].replaceAll('\\"', '"')) : command);
  if (/[\0\r]/.test(text)) return null;
  const chain: string[][] = [];
  let words: string[] = [];
  const endLink = () => {
    const argv = utilityArgv(words);
    words = [];
    return argv !== null && chain.push(argv) > 0;
  };
  for (let i = 0; i < text.length;) {
    if (text[i] === " " || text[i] === "\t") { i++; continue; }
    const joiner = text[i] === "\n" ? 1
      : text.startsWith("&&", i) && (i + 2 === text.length || " \t\n".includes(text[i + 2])) ? 2 : 0;
    if (joiner > 0) {
      if (!endLink()) return null;
      i += joiner;
      continue;
    }
    let word = "";
    while (i < text.length && !" \t\n".includes(text[i])) {
      const quote = text[i];
      if (quote === "'" || quote === '"') {
        const end = text.indexOf(quote, i + 1);
        if (end < 0) return null;
        const quoted = text.slice(i + 1, end);
        if (quoted.includes("\n") || (quote === '"' && /[$`\\]/.test(quoted))) return null;
        word += quoted;
        i = end + 1;
      } else {
        const start = i;
        while (i < text.length && !" \t\n'\"".includes(text[i])) i++;
        const bare = text.slice(start, i);
        if (!UNQUOTED_WORD.test(bare)) return null;
        word += bare;
      }
    }
    words.push(word);
  }
  return endLink() ? chain : null;
}

function utilityArgv(words: string[]): string[] | null {
  if (words[0] !== "bun") return null;
  // The copy launch's two Bun options, its config file beside the tool's.
  const at = /^--config=(?:\.\/)?(?:\/[^\s'"]*\/)?\.codex\/tools\/aidlc-bunfig\.toml$/.test(words[1] ?? "") && words[2] === "--no-env-file" ? 3 : 1;
  if (!CODEX_TOOL.test(words[at] ?? "")) return null;
  return words.slice(at + 1);
}

/** Codex can omit aggregated_output even when the CLI wrote its summary.
 * Require completed execution AND the caller's disk assertions on every path. */
export function expectCliSuccess<T>(
  result: CodexExecution & { stdout: string }, route: RegExp, verifyState: () => T,
): T {
  const diagnostic = codexExecDiagnostic(result);
  expect(result.rc, diagnostic).toBe(0);
  expect(result.signal ?? null, diagnostic).toBeNull();
  expect(result.error, diagnostic).toBeUndefined();
  turnEvidence(result.stdout);
  const commands = new Map<string, {
    completed: boolean; status: unknown; exitCode: unknown; turn: number;
  }>();
  let turn = 0;
  for (const line of result.stdout.split("\n").filter(line => line.trim())) {
    const event = JSON.parse(line);
    if (event.type === "turn.started") turn++;
    const item = event.item;
    if (item?.type !== "command_execution" || typeof item.command !== "string" ||
      !item.command.includes(".codex/tools/aidlc.ts")) continue;
    // Only exact utility invocations, alone or chained, can carry the route. Any
    // other compound or decoy command naming the route could build the disk
    // state by other means.
    const chain = exactCodexUtilityChain(item.command);
    if (chain === null) {
      expect(route.test(item.command), `${diagnostic}\nnot one exact utility invocation: ${item.command}`).toBe(false);
      continue;
    }
    if (!chain.some(argv => route.test(argv.join(" ")))) continue;
    expect(typeof item.id, diagnostic).toBe("string");
    expect(item.id.length, diagnostic).toBeGreaterThan(0);
    if (event.type === "item.completed") {
      // A later successful event must not hide an earlier failed invocation.
      expect(item.status, diagnostic).toBe("completed");
      expect(item.exit_code, diagnostic).toBe(0);
    }
    commands.set(item.id, {
      completed: event.type === "item.completed", status: item.status,
      exitCode: item.exit_code, turn,
    });
  }
  expect(commands.size, diagnostic).toBeGreaterThan(0);
  for (const command of commands.values()) {
    expect(command.completed, diagnostic).toBe(true);
    expect(command.status, diagnostic).toBe("completed");
    expect(command.exitCode, diagnostic).toBe(0);
  }
  expect([...commands.values()].some(command => command.turn === turn), diagnostic).toBe(true);
  return verifyState();
}

export function expectSpaceInclude(root: string, space: string): void {
  expect(readFileSync(join(root, "aidlc", "active-space"), "utf-8").trim()).toBe(space);
  // The engine's copy every harness include reads holds this space's memory
  // files, each behind one line that names the file to edit; org.md's after
  // AI-DLC's own rules, and without the copy of them it carries.
  const org = readFileSync(join(root, "aidlc", "spaces", space, "memory", "org.md"), "utf-8");
  expect(readFileSync(join(root, "aidlc", ".aidlc-engine", "active-memory", "org.md"), "utf-8"))
    .toBe(`${copyHeader(space, "org.md")}${org.replace(carriedAgentRulesText(), "")}`);
}

/** What the engine's copy of a memory file holds before the file's own text. */
export function copyHeader(space: string, rel: string): string {
  return memoryCopyText(space, rel, "");
}

/** Session hooks may append audit rows; count creation events, not shard bytes. */
export function workflowStartedCount(recordDir: string): number {
  let count = 0;
  for (const file of readdirSync(join(recordDir, "audit"))) {
    if (!file.endsWith(".md")) continue;
    const body = readFileSync(join(recordDir, "audit", file), "utf-8");
    count += (body.match(/^\*\*Event\*\*:\s*WORKFLOW_STARTED\s*$/gm) ?? []).length;
  }
  return count;
}

/** Bind completed bootstrap to the newly registered, active workspace intent.
 * A header-only state/registry can exist before include repointing and state-init. */
export function expectCreatedIntent(
  root: string,
  before: IntentRegistryEntry[],
  expected: { space: string; project: string; scope: string; stopAfterCreate: boolean },
): { dir: string; state: string } {
  const { space, project, scope, stopAfterCreate } = expected;
  expectSpaceInclude(root, space);
  const registry = readIntentRegistry(root, space);
  expect(new Set(registry.map(entry => entry.uuid)).size).toBe(registry.length);
  for (const entry of registry) expect(entry.uuid).toMatch(UUIDV7_RE);
  const priorIds = new Set(before.map(entry => entry.uuid));
  expect(registry.filter(entry => priorIds.has(entry.uuid))).toEqual(before);
  const added = registry.filter(entry => !priorIds.has(entry.uuid));
  expect(added).toHaveLength(1);
  expect(registry).toHaveLength(before.length + 1);
  const created = added[0];
  expect(created.scope).toBe(scope);
  expect(created.status).toBe("in-flight");
  expect(created.repos).toEqual(["repo-a", "repo-b"]);
  const active = listIntents(root, space).filter(intent => intent.active);
  expect(active).toHaveLength(1);
  expect(active[0].uuid).toBe(created.uuid);
  expect(typeof active[0].dirName).toBe("string");
  expect(readFileSync(join(root, "aidlc", "spaces", space, "intents", "active-intent"), "utf-8").trim())
    .toBe(active[0].dirName!);
  const dir = join(root, "aidlc", "spaces", space, "intents", active[0].dirName!);
  const state = readFileSync(join(dir, "aidlc-state.md"), "utf-8");
  expect(getField(state, "Project")).toBe(project);
  expect(getField(state, "Scope")).toBe(scope);
  expect(getField(state, "Initialization")).toBe("Verified");
  for (const stage of ["workspace-scaffold", "workspace-detection", "state-init"]) {
    expect(state).toContain(`- [x] ${stage} — EXECUTE`);
  }
  // A newly created in-flight intent is Running whether or not the beat stopped.
  expect(getField(state, "Status")).toBe("Running");
  // The skill-driven first beat may legitimately advance after bootstrap.
  // Direct "run then stop" beats must retain the exact initial handoff.
  if (stopAfterCreate) {
    expect(getField(state, "Current Stage")).toBe("intent-capture");
    expect(getField(state, "Last Completed Stage")).toBe("state-init");
    expect(state).toContain("- [-] intent-capture — EXECUTE");
  }
  expect(workflowStartedCount(dir)).toBe(1);
  const unreadable: string[] = [];
  const audit = readAuditShardEvents(root, active[0].dirName!, space, unreadable);
  expect(unreadable).toEqual([]);
  expect(audit.some(row => row.event === "WORKSPACE_INITIALISED" &&
    auditBlockField(row.block, "Scope") === scope)).toBe(true);
  expect(audit.some(row => row.event === "STAGE_COMPLETED" &&
    auditBlockField(row.block, "Stage") === "state-init")).toBe(true);
  return { dir, state };
}
