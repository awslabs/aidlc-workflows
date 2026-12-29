// covers: harness-instrument:e2e-temporary-root
//
// Where the runner puts each test file's fixtures. On Windows they sit under
// the shorter of the runner's TEMP and the system's temp folder, so a test
// project is as deep as a person's; a live Codex leg keeps the runner's own
// TEMP, because Codex's Windows sandbox refuses AI-DLC's writes under
// %SystemRoot%. The first two cases read the pick from a fresh runner
// process, since the helper keeps its first answer; off Windows those two hold
// as they did.
// The root itself is a plain numbered folder, like a person's own folder and
// with no random name above a test project, and two files' roots never share
// a folder: each is made new, and a name already there is passed over.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { isE2eTemporaryRootName } from "../lib/e2e-deferred-cleanup.ts";
import { createE2eTemporaryRoot } from "../lib/e2e-workers.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const WORKERS = pathToFileURL(join(import.meta.dir, "..", "lib", "e2e-workers.ts")).href;
const made: string[] = [];

afterAll(() => {
  for (const path of made.reverse()) rmSync(path, { recursive: true, force: true });
});

// A runner TEMP deeper than %SystemRoot%\Temp, outside any Git marker.
async function runnerTemp(): Promise<string> {
  const base = await createE2eTemporaryRoot();
  made.push(base);
  const temp = join(base, "a-runner-temp-deeper-than-the-system-one");
  mkdirSync(temp);
  return realpathSync(temp);
}

// The fixture root a fresh runner process makes with this TEMP.
function fixtureRoot(temp: string, codexLive: boolean): string {
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  if (codexLive) env.AIDLC_CODEX_EXEC_LIVE = "1";
  else delete env.AIDLC_CODEX_EXEC_LIVE;
  const script = "const { createE2eTemporaryRoot } = await import(process.argv[1]);" +
    "console.log(await createE2eTemporaryRoot());";
  const child = spawnSync(process.execPath, ["-e", script, WORKERS], {
    env, encoding: "utf8", timeout: NATIVE_STARTUP_TIMEOUT_MS,
  });
  expect(child.status, `${child.stdout}${child.stderr}`).toBe(0);
  const root = child.stdout.trim();
  made.push(root);
  return realpathSync(root);
}

test("a live Codex leg's fixtures stay in the runner's own temp folder, never the system one", async () => {
  const temp = await runnerTemp();
  expect(dirname(fixtureRoot(temp, true))).toBe(temp);
});

test("every other file still gets the shorter temp folder", async () => {
  const temp = await runnerTemp();
  expect(dirname(fixtureRoot(temp, false)).length).toBeLessThanOrEqual(temp.length);
});

test("each file's fixtures get a plain numbered folder of their own, never one that was already there", async () => {
  const base = await runnerTemp();
  const first = await createE2eTemporaryRoot([base]);
  expect(dirname(first)).toBe(base);
  const named = /^e2e-(\d+)-(\d+)$/.exec(basename(first));
  expect(named?.[1]).toBe(String(process.pid));
  // The handover to the host's cleanup on Windows takes the name the maker gives.
  expect(isE2eTemporaryRootName(basename(first))).toBe(true);
  if (process.platform !== "win32") expect(statSync(first).mode & 0o777).toBe(0o700);
  // Two made at once never share a folder.
  const pair = await Promise.all([createE2eTemporaryRoot([base]), createE2eTemporaryRoot([base])]);
  expect(new Set([first, ...pair]).size).toBe(3);
  // A name already there, a folder or a link, is passed over and left as it was.
  const taken = join(base, "taken");
  mkdirSync(taken);
  const count = Number(named?.[2]) + 3;
  mkdirSync(join(taken, `e2e-${process.pid}-${count}`));
  if (process.platform !== "win32") symlinkSync(first, join(taken, `e2e-${process.pid}-${count + 1}`), "dir");
  const next = await createE2eTemporaryRoot([taken]);
  expect(basename(next)).toBe(`e2e-${process.pid}-${process.platform === "win32" ? count + 1 : count + 2}`);
  expect(readdirSync(join(taken, `e2e-${process.pid}-${count}`))).toEqual([]);
});
