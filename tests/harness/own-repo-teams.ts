// Teams on the workspace's own repository, the fixture t-unit-push-own-repo and t-unit-lead-signoff share: the plan's
// three Units, teams chosen with the remote recorded as the work's home and the plan shared there, and a team's take
// and Code Generation in the workspace itself.
import { expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureIntentId8, seededStateFile } from "./fixtures.ts";
import { git, makeHome, run, STATE, takeIn, UNIT } from "./team-build.ts";

export const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
  "  - name: refunds\n    kind: service\n    depends_on: []\n" +
  "  - name: checkout-ui\n    kind: ui\n    depends_on: []\n" +
  "  - name: reporting\n    kind: service\n    depends_on: [refunds]\n```\n";

// Teams chosen on the workspace's own repository, with its remote recorded
// as the work's home, as choosing teams on a remote records it.
export function oneRepoTeams(dependencies = UNITS): ReturnType<typeof makeHome> {
  const home = makeHome({ repos: {}, dependencies });
  expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
  const path = seededStateFile(home.dir);
  const state = readFileSync(path, "utf-8");
  if (!state.includes("- **Home Location**:")) {
    writeFileSync(path, state.replace("## Runtime State\n", `## Runtime State\n- **Home Location**: ${home.remote}\n`));
  }
  git(home.dir, ["add", "-A"]);
  git(home.dir, ["commit", "-q", "-m", "teams"]);
  git(home.dir, ["push", "-q", "origin", "main"]);
  // The plan shared in the workspace's own repository, the work's one repository.
  const shared = run(UNIT, ["share", "--plan"], home.dir);
  expect(shared.status, shared.out).toBe(0);
  return home;
}

// The team's take of a Unit and its Code Generation, in the workspace itself; the build's record folder.
export function builtHere(dir: string, unit: string, file: string, space = "payments"): string {
  const took = takeIn(space, [unit, "--plan", fixtureIntentId8(dir, undefined, "default"), "--from", git(dir, ["remote", "get-url", "origin"])], dir);
  expect(took.status, took.out).toBe(0);
  const intents = join(dir, "aidlc", "spaces", space, "intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith(`-${unit}`))!);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", file), `export const built = "${unit}";\n`);
  const stage = join(record, "construction", unit, "code-generation");
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({
    stage: "code-generation", unit, version: 1, writes: [{ path: `src/${file}` }],
  })}\n`);
  writeFileSync(join(stage, "code-summary.md"), `# Code summary\n\n${unit}.\n`);
  return record;
}
