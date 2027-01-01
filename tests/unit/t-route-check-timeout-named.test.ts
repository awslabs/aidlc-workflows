// covers: function:engineRouteCheckFailure
//
// `unit start` and wave completion run `orchestrate next` in a child under a
// time limit. When the limit stops the child, spawnSync reports ETIMEDOUT with an
// empty stderr, and the refusal used to end in "(no diagnostic)", which reads
// like an engine fault and gets retried unchanged (#4465).

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineRouteCheckFailure } from "../../core/tools/aidlc-log.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const unattended = process.env.AIDLC_UNATTENDED;
const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
  if (unattended === undefined) delete process.env.AIDLC_UNATTENDED;
  else process.env.AIDLC_UNATTENDED = unattended;
});
/** A project with this many files in each of the folders, and one of the person's own. */
function project(files: number, folders = ["data/cache"]): string {
  const root = createTestProject();
  created.push(root);
  for (const folder of folders) {
    mkdirSync(join(root, folder), { recursive: true });
    for (let at = 0; at < files; at++) writeFileSync(join(root, folder, `${at}.bin`), "x\n");
  }
  writeFileSync(join(root, "main.ts"), "export const main = 1;\n");
  return root;
}
const STOPPED = { error: Object.assign(new Error("spawnSync"), { code: "ETIMEDOUT" }) };
const HEAD = ": its route check (`orchestrate next`) was stopped after 5 minutes, before it finished, because routing takes longer than that in " +
  "this workspace. Running the same command again stops the same way";

describe("a route check stopped by its time limit says so", () => {
  test("a timed-out child is named as a timeout with what resolves it", () => {
    const result = spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      encoding: "utf-8",
      timeout: 500,
    });
    expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
    const message = engineRouteCheckFailure(result, 300_000, project(3));
    expect(message).not.toContain("no diagnostic");
    expect(message).toStartWith(HEAD);
  });

  // What is their code is the person's to say, so the agent asks and does not write the list by itself.
  test("somebody is there: the largest folders by name, whom to ask, and what to run on a yes", () => {
    process.env.AIDLC_UNATTENDED = "0";
    const named = engineRouteCheckFailure(STOPPED, 300_000, project(3));
    expect(named).toStartWith(`${HEAD}. The largest folder it reads is data/cache (3 files). Unless they already said no, ask the person whether it is not ` +
      "their code and can be left out; on a yes run `");
    expect(named).toEndWith(" engine source leave-out <folder> --message <id>`, then this command again.");
    const two = engineRouteCheckFailure(STOPPED, 300_000, project(3, ["data/cache", "docs"]));
    expect(two).toMatch(/The largest folders it reads are (?:data\/cache|docs) \(3 files\) and (?:data\/cache|docs) \(3 files\)\. Unless they already said no, ask the person whether one of them is not their code/);
    const flat = engineRouteCheckFailure(STOPPED, 300_000, project(0));
    expect(flat).toContain("stops the same way. Unless they already said no, ask the person whether a large folder in this project is not their code " +
      "and can be left out; on a yes run `");
    for (const message of [named, two, flat]) expect(message).not.toContain(".aidlc-source-paths.json");
  });

  test("nobody attends: it does not decide by itself, and stops with one line that names the folder", () => {
    process.env.AIDLC_UNATTENDED = "1";
    expect(engineRouteCheckFailure(STOPPED, 300_000, project(3))).toBe(`${HEAD}. The largest folder it reads is data/cache (3 files). Only the person can say ` +
      "whether it is not their code, and nobody attends this run: stop here and name it in your report.");
    expect(engineRouteCheckFailure(STOPPED, 300_000, project(3, ["data/cache", "docs"]))).toEndWith("Only the person can say whether one of them is not " +
      "their code, and nobody attends this run: stop here and name them in your report.");
    expect(engineRouteCheckFailure(STOPPED, 300_000, project(0))).toBe(`${HEAD}. Only the person can say whether a large folder here is not their code, and ` +
      "nobody attends this run: stop here and say so in your report.");
  });

  test("an ordinary failure still carries the child's stderr", () => {
    const result = spawnSync(process.execPath, ["-e", "console.error('engine broke'); process.exit(1)"], {
      encoding: "utf-8",
    });
    expect(engineRouteCheckFailure(result, 300_000, ".")).toBe(" (engine broke).");
  });

  test("a failure with nothing on stderr keeps the old wording", () => {
    expect(engineRouteCheckFailure({ stderr: "" }, 300_000, ".")).toBe(" (no diagnostic).");
  });
});
