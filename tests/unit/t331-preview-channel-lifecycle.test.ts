// t331: the preview release channel on the consumer side. `aidlc config
// --channel` persists the machine channel beside the update cache and pin
// registry; `aidlc update` follows it (or a one-shot `--channel`), resolving the
// newest published preview through the releases-list API and installing it
// through the explicit-version path; `update --check` reports "behind" against
// the channel's newest release with the documented exit codes; API failure is
// "unavailable", never a crash and never a fall back to stable; explicitly
// switching back with `update --channel stable` converges on the newest stable
// even though it sorts lower; and previews prune harder than stable releases.
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
} from "../harness/test-budget.ts";
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PREVIEW_CHANNEL, STABLE_CHANNEL } from "../../core/tools/aidlc-channel.ts";
import { humanLifecycleNarration, resolvePinnedDispatch } from "../../core/tools/aidlc-lifecycle.ts";
import { updateCheck } from "../../core/tools/aidlc-doctor.ts";
import { channelPath, updateCachePath } from "../../core/tools/aidlc-machine-config.ts";
import { cachedUpdateState } from "../../core/tools/aidlc-update.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { refreshUpdateState } from "../../core/tools/aidlc-update.ts";
import {
  type FixtureRelease,
  type ReleaseServerFault,
  serveReleaseFixture,
  writeReleaseFixture,
} from "../harness/release-fixture.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(fileURLToPath(new URL("../..", import.meta.url)));
const DISPATCHER = join(REPO_ROOT, "core", "tools", "aidlc.ts");
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const LIFECYCLE = join(REPO_ROOT, "core", "tools", "aidlc-lifecycle.ts");

const [MAJOR, MINOR, PATCH] = AIDLC_VERSION.split(".").map(Number);
const NEXT_STABLE = `${MAJOR}.${MINOR}.${PATCH + 1}`;
const PREVIEW_0 = `${NEXT_STABLE}-${PREVIEW_CHANNEL}.20260902.1`;
const PREVIEW_1 = `${NEXT_STABLE}-${PREVIEW_CHANNEL}.20260903.1`;
const PREVIEW_2 = `${NEXT_STABLE}-${PREVIEW_CHANNEL}.20260903.2`;
const PREVIEW_3 = `${NEXT_STABLE}-${PREVIEW_CHANNEL}.20260904.1`;
const DRAFT_PREVIEW = `${NEXT_STABLE}-${PREVIEW_CHANNEL}.20260905.1`;

const temporary: string[] = [];
const servers: Array<{ stop(): void }> = [];
const originalPath = process.env.PATH;

beforeAll(() => {
  process.env.PATH = `${join(REPO_ROOT, "tests", "fixtures", "bin")}${delimiter}${
    originalPath ?? ""
  }`;
});

afterAll(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  for (const server of servers.splice(0)) server.stop();
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  temporary.push(path);
  return path;
}

function fixture(version: string): string {
  const root = temp("aidlc-t331-release-");
  writeReleaseFixture({
    root,
    repoRoot: REPO_ROOT,
    version,
    distributions: ["claude"],
  });
  return root;
}

function serve(
  root: string,
  releases: readonly FixtureRelease[],
  fault: ReleaseServerFault = { kind: "none" },
): { baseUrl: string; apiUrl: string; requests: string[]; stop(): void } {
  const server = serveReleaseFixture(root, fault, releases);
  servers.push(server);
  return server;
}

// Async on purpose: the release fixture server runs in this process, and a
// blocking spawnSync would starve it while the child waits for a response.
async function run(
  tool: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, tool, ...args], {
    cwd,
    env: { ...process.env, NO_PROXY: "127.0.0.1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

function machineEnv(): { machine: string; project: string; env: NodeJS.ProcessEnv } {
  const machine = temp("aidlc-t331-machine-");
  const project = temp("aidlc-t331-project-");
  mkdirSync(join(project, ".git"));
  return {
    machine,
    project,
    env: { AIDLC_INSTALL_ROOT: machine, AIDLC_BIN_DIR: join(machine, "bin") },
  };
}

function retained(machine: string): string[] {
  const root = join(machine, "versions");
  return existsSync(root) ? readdirSync(root).sort() : [];
}

describe("t331 preview release channel", () => {
  test("preview discovery and metadata share one cumulative refresh deadline", async () => {
    const release = fixture(PREVIEW_2);
    const { machine, env } = machineEnv();
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push(path);
        if (path === "/api/releases") {
          await Bun.sleep(1200);
          return Response.json([{ tag_name: `v${PREVIEW_2}`, draft: false, prerelease: true }]);
        }
        if (path.endsWith("/version.json")) {
          await Bun.sleep(1200);
          return new Response(Bun.file(join(release, "version.json")), {
            headers: { "content-type": "application/json" },
          });
        }
        if (path.endsWith("/checksums.txt")) {
          return new Response(Bun.file(join(release, "checksums.txt")), {
            headers: { "content-type": "text/plain" },
          });
        }
        return new Response("missing", { status: 404 });
      },
    });
    const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const started = performance.now();
      const result = await refreshUpdateState(2000, {
        channel: PREVIEW_CHANNEL,
        baseUrl,
        apiUrl: `${baseUrl}/api/releases`,
        offline: false,
      });
      const elapsed = performance.now() - started;
      expect(result.state).toBe("unavailable");
      expect(elapsed).toBeLessThan(2500);
      expect(requests).toEqual(["/api/releases", `/download/v${PREVIEW_2}/version.json`]);
      expect(existsSync(join(machine, "update-check.json"))).toBe(false);
    } finally {
      server.stop(true);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("config --channel persists the machine channel beside the update cache and pins", async () => {
    const { machine, project, env } = machineEnv();
    const shown = await run(DISPATCHER, ["config", "--channel", "--json"], project, env);
    expect(shown.status, shown.stdout + shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout).data).toEqual({ channel: STABLE_CHANNEL, source: "default" });
    expect(existsSync(join(machine, "channel"))).toBe(false);

    const set = await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL, "--json"], project, env);
    expect(set.status, set.stdout + set.stderr).toBe(0);
    expect(JSON.parse(set.stdout).data).toEqual({ channel: PREVIEW_CHANNEL, source: "machine" });
    expect(readFileSync(join(machine, "channel"), "utf-8")).toBe(`${PREVIEW_CHANNEL}\n`);

    const reread = await run(DISPATCHER, ["config", "--channel"], project, env);
    expect(reread.status).toBe(0);
    expect(reread.stdout).toContain(`release channel: ${PREVIEW_CHANNEL}`);

    const invalid = await run(DISPATCHER, ["config", "--channel", "nightly"], project, env);
    expect(invalid.status).toBe(2);
    expect(invalid.stdout + invalid.stderr).toContain("--channel must be stable or preview");
    expect(readFileSync(join(machine, "channel"), "utf-8")).toBe(`${PREVIEW_CHANNEL}\n`);

    const mixed = await run(DISPATCHER, ["config", "--channel", "stable", "--pin", NEXT_STABLE], project, env);
    expect(mixed.status).toBe(2);
    expect(mixed.stdout + mixed.stderr).toContain("--channel cannot be combined with --pin or --unpin");

    const back = await run(DISPATCHER, ["config", "--channel", STABLE_CHANNEL, "--quiet"], project, env);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(readFileSync(join(machine, "channel"), "utf-8")).toBe(`${STABLE_CHANNEL}\n`);

    // A damaged version pointer is doctor's to report: the channel is saved,
    // and config says so.
    mkdirSync(join(machine, "active-version"));
    const damaged = await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL], project, env);
    expect(damaged.status, damaged.stdout + damaged.stderr).toBe(0);
    expect(damaged.stdout).toContain(`release channel set to ${PREVIEW_CHANNEL}`);
    expect(readFileSync(join(machine, "channel"), "utf-8")).toBe(`${PREVIEW_CHANNEL}\n`);
    rmSync(join(machine, "active-version"), { recursive: true, force: true });
    writeFileSync(join(machine, "channel"), `${STABLE_CHANNEL}\n`);

    writeFileSync(join(machine, "channel"), "beta\n");
    const malformed = await run(LIFECYCLE, ["update", "--check", "--json"], project, env);
    expect(malformed.status).toBe(4);
    expect(malformed.stdout).toContain("must contain one release channel");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("update --check follows the channel, ignores drafts and stable, and treats API failure as unavailable", async () => {
    const release = fixture(PREVIEW_2);
    const listed: FixtureRelease[] = [
      { tag_name: `v${DRAFT_PREVIEW}`, prerelease: true, draft: true },
      { tag_name: `v${NEXT_STABLE}`, prerelease: false },
      { tag_name: `v${PREVIEW_1}`, prerelease: true },
      { tag_name: `v${PREVIEW_2}`, prerelease: true },
      { tag_name: "v9.9.9-rc.1", prerelease: true },
    ];
    const server = serve(release, listed);
    const { machine, project, env } = machineEnv();
    const base = ["--release-base-url", server.baseUrl, "--release-api-url", server.apiUrl];

    const behind = await run(DISPATCHER, ["update", "--check", "--channel", PREVIEW_CHANNEL, ...base, "--json"], project, env);
    expect(behind.status, behind.stdout + behind.stderr).toBe(5);
    const state = JSON.parse(behind.stdout);
    expect(state.data.state).toBe("behind");
    expect(state.data.channel).toBe(PREVIEW_CHANNEL);
    expect(state.data.latestVersion).toBe(PREVIEW_2);
    expect(state.message).toContain(`${PREVIEW_CHANNEL} channel newest ${PREVIEW_2}`);
    expect(server.requests).toContain("/api/releases");
    expect(server.requests.some((path) => path.includes("/latest/download/"))).toBe(false);
    expect(server.requests).toContain(`/download/v${PREVIEW_2}/version.json`);
    const cache = JSON.parse(readFileSync(join(machine, "update-check.json"), "utf-8"));
    expect(cache.channel).toBe(PREVIEW_CHANNEL);
    expect(cache.latestVersion).toBe(PREVIEW_2);

    // The persisted channel is what a bare --check follows.
    expect((await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL], project, env)).status).toBe(0);
    const persisted = await run(DISPATCHER, ["update", "--check", ...base, "--json"], project, env);
    expect(persisted.status).toBe(5);
    expect(JSON.parse(persisted.stdout).data.latestVersion).toBe(PREVIEW_2);

    // Rate limiting or an outage is exit 3 with the valid cache left in place;
    // stable's latest/download is never consulted as a fallback.
    const failing = serve(release, listed, { kind: "api-failure", status: 403 });
    const before = readFileSync(join(machine, "update-check.json"), "utf-8");
    const unavailable = await run(DISPATCHER, [
      "update", "--check", "--release-base-url", failing.baseUrl, "--release-api-url", failing.apiUrl, "--json",
    ], project, env);
    expect(unavailable.status, unavailable.stdout + unavailable.stderr).toBe(3);
    expect(JSON.parse(unavailable.stdout).message).toContain(`found ${PREVIEW_CHANNEL} ${PREVIEW_2} as the newest`);
    expect(readFileSync(join(machine, "update-check.json"), "utf-8")).toBe(before);
    expect(failing.requests.some((path) => path.includes("/latest/download/"))).toBe(false);

    const empty = serve(release, [{ tag_name: `v${NEXT_STABLE}`, prerelease: false }]);
    // The list came and holds no preview: that is no failure to get it, so the line keeps its words.
    const listedNone = await run(DISPATCHER, [
      "update", "--check", "--release-base-url", empty.baseUrl, "--release-api-url", empty.apiUrl, "--json",
    ], project, env);
    expect(listedNone.status).toBe(3);
    expect(JSON.parse(listedNone.stdout).message).toContain("could not check for a newer release");
    expect(JSON.parse(listedNone.stdout).message).not.toContain("couldn't get the version list");
    rmSync(join(machine, "update-check.json"));
    const none = await run(DISPATCHER, [
      "update", "--check", "--release-base-url", empty.baseUrl, "--release-api-url", empty.apiUrl, "--json",
    ], project, env);
    expect(none.status).toBe(3);
    expect(JSON.parse(none.stdout).message).toContain(`no ${PREVIEW_CHANNEL} release is published`);

    // A non-github.com base URL without an explicit API URL cannot be derived.
    const derived = await run(DISPATCHER, [
      "update", "--check", "--release-base-url", server.baseUrl, "--json",
    ], project, env);
    expect(derived.status).toBe(3);
    expect(JSON.parse(derived.stdout).message).toContain("--release-api-url");

    // Grammar: the channel value is closed and cannot combine with an exact version.
    const bad = await run(DISPATCHER, ["update", "--channel", "nightly"], project, env);
    expect(bad.status).toBe(2);
    expect(bad.stdout + bad.stderr).toContain("--channel must be stable or preview");
    const both = await run(DISPATCHER, ["update", "--channel", PREVIEW_CHANNEL, "--version", PREVIEW_2], project, env);
    expect(both.status).toBe(2);
    expect(both.stdout + both.stderr).toContain("--channel cannot be combined with --version");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("update installs the newest preview, then switching back converges on the lower stable id", async () => {
    if (process.platform === "win32") return;
    const previewRelease = fixture(PREVIEW_2);
    const preview = serve(previewRelease, [
      { tag_name: `v${PREVIEW_1}`, prerelease: true },
      { tag_name: `v${PREVIEW_2}`, prerelease: true },
    ]);
    const stableRelease = fixture(AIDLC_VERSION);
    const stable = serve(stableRelease, []);
    const { machine, project, env } = machineEnv();

    const installed = await run(LIFECYCLE, [
      "update", "--channel", PREVIEW_CHANNEL,
      "--release-base-url", preview.baseUrl, "--release-api-url", preview.apiUrl, "--json",
    ], project, env);
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    const installedData = JSON.parse(installed.stdout).data;
    expect(installedData.version).toBe(PREVIEW_2);
    expect(installedData.channel).toBe(PREVIEW_CHANNEL);
    expect(installedData.channelSwitch).toBeUndefined();
    expect(readFileSync(join(machine, "active-version"), "utf-8").trim()).toBe(PREVIEW_2);
    expect(preview.requests).toContain(
      `/download/v${PREVIEW_2}/aidlc-runtime-${PREVIEW_2}.tar.gz`,
    );

    const noop = await run(LIFECYCLE, [
      "update", "--channel", PREVIEW_CHANNEL,
      "--release-base-url", preview.baseUrl, "--release-api-url", preview.apiUrl,
    ], project, env);
    expect(noop.status, noop.stdout + noop.stderr).toBe(0);
    expect(noop.stdout).toContain(`You're on the latest ${PREVIEW_CHANNEL} version of aidlc (${PREVIEW_2}).`);

    // Back to stable is a lower id. A plain update never installs a release
    // older than the one running: it changes nothing and names both ways on.
    const followStable = await run(DISPATCHER, ["config", "--channel", STABLE_CHANNEL], project, {
      ...env,
      AIDLC_RELEASE_BASE_URL: stable.baseUrl,
    });
    expect(followStable.status).toBe(0);
    expect(followStable.stdout).toContain(
      `release channel set to ${STABLE_CHANNEL}; aidlc update moves to a ${STABLE_CHANNEL} release once one is newer ` +
        `than ${PREVIEW_2}; to go to the newest ${STABLE_CHANNEL} release now, run aidlc update --channel ${STABLE_CHANNEL}`,
    );
    const plainBack = await run(LIFECYCLE, ["update", "--release-base-url", stable.baseUrl], project, env);
    expect(plainBack.status, plainBack.stdout + plainBack.stderr).toBe(0);
    expect(plainBack.stdout).toContain(
      `You're on ${PREVIEW_2}, newer than the latest ${STABLE_CHANNEL} ${AIDLC_VERSION}, so there's nothing to update. ` +
        `To go back to ${STABLE_CHANNEL} ${AIDLC_VERSION}: aidlc update --channel ${STABLE_CHANNEL}. ` +
        `To keep getting previews: aidlc config --channel ${PREVIEW_CHANNEL}.`,
    );
    expect(readFileSync(join(machine, "active-version"), "utf-8").trim()).toBe(PREVIEW_2);
    // Asked by name, it goes back. Config switched the channel, so the update
    // claims no switch of its own.
    const switched = await run(LIFECYCLE, [
      "update", "--channel", STABLE_CHANNEL, "--release-base-url", stable.baseUrl,
    ], project, env);
    expect(switched.status, switched.stdout + switched.stderr).toBe(0);
    expect(switched.stdout).toContain(`Checking for releases ... ${PREVIEW_2} -> ${AIDLC_VERSION}`);
    expect(switched.stdout).not.toContain("Switched release channel");
    expect(switched.stdout).toContain(`Updated aidlc from ${PREVIEW_2} to ${AIDLC_VERSION}.`);
    expect(switched.stdout).not.toContain("downgrade");
    expect(readFileSync(join(machine, "active-version"), "utf-8").trim()).toBe(AIDLC_VERSION);
    expect(stable.requests).toContain("/latest/download/version.json");
    expect(stable.requests.some((path) => path.includes("/api/releases"))).toBe(false);
    // The prior preview stays retained as the rollback target.
    expect(retained(machine)).toEqual([AIDLC_VERSION, PREVIEW_2].sort());

    const json = await run(LIFECYCLE, [
      "update", "--channel", PREVIEW_CHANNEL,
      "--release-base-url", preview.baseUrl, "--release-api-url", preview.apiUrl, "--json",
    ], project, env);
    expect(json.status, json.stdout + json.stderr).toBe(0);
    expect(JSON.parse(json.stdout).data.channelSwitch).toEqual({
      from: STABLE_CHANNEL,
      to: PREVIEW_CHANNEL,
    });
    expect(JSON.parse(json.stdout).message).toContain(
      `updated ${AIDLC_VERSION} -> ${PREVIEW_2} (switched channel ${STABLE_CHANNEL} -> ${PREVIEW_CHANNEL})`,
    );
    // `--channel` lasts one run: the machine still follows stable, and the
    // update says so, with both ways on.
    expect(JSON.parse(json.stdout).data.follows).toBe(STABLE_CHANNEL);
    expect((await run(LIFECYCLE, ["use", AIDLC_VERSION], project, env)).status).toBe(0);
    const oneRun = await run(LIFECYCLE, [
      "update", "--channel", PREVIEW_CHANNEL,
      "--release-base-url", preview.baseUrl, "--release-api-url", preview.apiUrl,
    ], project, env);
    expect(oneRun.status, oneRun.stdout + oneRun.stderr).toBe(0);
    expect(oneRun.stdout).toContain(
      `This machine follows ${STABLE_CHANNEL} releases. To go back to ${STABLE_CHANNEL}: aidlc update --channel ` +
        `${STABLE_CHANNEL}. To keep getting previews: aidlc config --channel ${PREVIEW_CHANNEL}.`,
    );
    expect(oneRun.stdout).not.toContain("Switched release channel");
    const followed = await run(DISPATCHER, ["config", "--channel"], project, env);
    expect(followed.stdout).toContain(`release channel: ${STABLE_CHANNEL}`);

    // From stable with a newer preview out: config says the plain update goes
    // there now, and the update that does it claims no switch of its own.
    expect((await run(LIFECYCLE, ["use", AIDLC_VERSION], project, env)).status).toBe(0);
    const followPreview = await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL], project, {
      ...env,
      AIDLC_RELEASE_BASE_URL: preview.baseUrl,
      AIDLC_RELEASE_API_URL: preview.apiUrl,
    });
    expect(followPreview.status, followPreview.stdout + followPreview.stderr).toBe(0);
    expect(followPreview.stdout).toContain(
      `release channel set to ${PREVIEW_CHANNEL}; aidlc update moves to ${PREVIEW_2} now`,
    );
    const plainPreview = await run(LIFECYCLE, [
      "update", "--release-base-url", preview.baseUrl, "--release-api-url", preview.apiUrl,
    ], project, env);
    expect(plainPreview.status, plainPreview.stdout + plainPreview.stderr).toBe(0);
    expect(plainPreview.stdout).toContain(`Checking for ${PREVIEW_CHANNEL} releases ... ${AIDLC_VERSION} -> ${PREVIEW_2}`);
    expect(plainPreview.stdout).toContain(`Updated aidlc from ${AIDLC_VERSION} to ${PREVIEW_2}.`);
    expect(plainPreview.stdout).not.toContain("Switched release channel");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Setting the channel says what the next plain update does with the releases
  // out now; with no way to check, it says what main always said.
  test("config --channel says the next update moves to a newer release of that channel now, or waits", async () => {
    const { machine, project, env } = machineEnv();
    writeFileSync(join(machine, "active-version"), `${AIDLC_VERSION}\n`);
    const newer = serve(fixture(PREVIEW_2), [{ tag_name: `v${PREVIEW_2}`, prerelease: true }]);
    const at = (server: { baseUrl: string; apiUrl: string }) => ({
      ...env,
      AIDLC_RELEASE_BASE_URL: server.baseUrl,
      AIDLC_RELEASE_API_URL: server.apiUrl,
    });
    const waiting = `release channel set to ${PREVIEW_CHANNEL}; aidlc update moves to a ${PREVIEW_CHANNEL} release ` +
      `once one is newer than ${AIDLC_VERSION}; to go to the newest ${PREVIEW_CHANNEL} release now, run aidlc ` +
      `update --channel ${PREVIEW_CHANNEL}`;

    const moves = await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL], project, at(newer));
    expect(moves.status, moves.stdout + moves.stderr).toBe(0);
    expect(moves.stdout).toContain(`release channel set to ${PREVIEW_CHANNEL}; aidlc update moves to ${PREVIEW_2} now`);
    expect(moves.stdout).not.toContain("once one is newer");

    // The same channel the running release is on: unchanged, and no lookup.
    const asked = newer.requests.length;
    const same = await run(DISPATCHER, ["config", "--channel", STABLE_CHANNEL], project, at(newer));
    expect(same.stdout).toContain(`release channel set to ${STABLE_CHANNEL}; run aidlc update to install its newest release`);

    const offline = await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL], project, {
      ...at(newer),
      AIDLC_OFFLINE: "1",
    });
    expect(offline.status, offline.stdout + offline.stderr).toBe(0);
    expect(offline.stdout).toContain(waiting);
    expect(newer.requests.length).toBe(asked);

    // Only a preview older than the stable running: the plain update waits.
    const olderPreview = `${AIDLC_VERSION}-${PREVIEW_CHANNEL}.20260901.1`;
    const older = serve(fixture(olderPreview), [{ tag_name: `v${olderPreview}`, prerelease: true }]);
    const waits = await run(DISPATCHER, ["config", "--channel", PREVIEW_CHANNEL], project, at(older));
    expect(waits.status, waits.stdout + waits.stderr).toBe(0);
    expect(waits.stdout).toContain(waiting);
    expect(older.requests).toContain("/api/releases");
    expect(readFileSync(join(machine, "channel"), "utf-8")).toBe(`${PREVIEW_CHANNEL}\n`);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Only `config --channel` changes the channel the machine follows, so an
  // update onto that channel from a release of the other one claims no switch.
  test("an update onto the channel the machine follows claims no channel switch", () => {
    const result = {
      ok: true,
      code: 0,
      status: "ok",
      message: "",
      data: {
        version: PREVIEW_2,
        channel: PREVIEW_CHANNEL,
        channelSwitch: { from: STABLE_CHANNEL, to: PREVIEW_CHANNEL },
      },
    } as never;
    const narrated = humanLifecycleNarration("update", ["update"], AIDLC_VERSION, result) ?? "";
    expect(narrated).toContain(`Updated aidlc from ${AIDLC_VERSION} to ${PREVIEW_2}.`);
    expect(narrated).not.toContain("Switched release channel");
    expect(narrated).not.toContain("This machine follows");
    const planned = humanLifecycleNarration("update", ["update", "--dry-run"], AIDLC_VERSION, result) ?? "";
    expect(planned).toContain(`Would update aidlc from ${AIDLC_VERSION} to ${PREVIEW_2}.`);
    expect(planned).not.toContain("switching");
  });

  // With the machine's channel marker unreadable, the update cannot say which
  // channel the machine follows, so it says nothing about a switch.
  test("an update that cannot read the machine's channel claims no channel switch", () => {
    const narrated = humanLifecycleNarration("update", ["update", "--channel", PREVIEW_CHANNEL], AIDLC_VERSION, {
      ok: true,
      code: 0,
      status: "ok",
      message: "",
      data: {
        version: PREVIEW_2,
        channel: PREVIEW_CHANNEL,
        channelSwitch: { from: STABLE_CHANNEL, to: PREVIEW_CHANNEL },
        followsUnknown: true,
      },
    } as never) ?? "";
    expect(narrated).toContain(`Updated aidlc from ${AIDLC_VERSION} to ${PREVIEW_2}.`);
    expect(narrated).not.toContain("Switched release channel");
    expect(narrated).not.toContain("This machine follows");
  });

  // The same narration on every system, Windows included: a one-run move to
  // the other channel says which channel the machine follows, never a switch.
  test("a one-run move to the other channel says the machine still follows its own", () => {
    const narrated = humanLifecycleNarration("update", ["update", "--channel", PREVIEW_CHANNEL], AIDLC_VERSION, {
      ok: true,
      code: 0,
      status: "ok",
      message: "",
      data: {
        version: PREVIEW_2,
        channel: PREVIEW_CHANNEL,
        channelSwitch: { from: STABLE_CHANNEL, to: PREVIEW_CHANNEL },
        follows: STABLE_CHANNEL,
      },
    } as never) ?? "";
    expect(narrated).toContain(`This machine follows ${STABLE_CHANNEL} releases.`);
    expect(narrated).toContain(`Updated aidlc from ${AIDLC_VERSION} to ${PREVIEW_2}.`);
    expect(narrated).not.toContain("Switched release channel");
  });

  // An update goes to the channel the machine follows, which can be older
  // than a preview it runs, so doctor names both ways and lets the person pick.
  test("doctor's fix for a binary of the other channel names going to that channel and keeping this one", () => {
    const check = updateCheck({
      state: "behind",
      currentVersion: PREVIEW_2,
      channel: STABLE_CHANNEL,
      latestVersion: AIDLC_VERSION,
      message: "",
    });
    expect(check.fix).toContain(`update\` to go to the newest ${STABLE_CHANNEL} release, or \``);
    expect(check.fix).toContain(`config --channel ${PREVIEW_CHANNEL}\` to keep ${PREVIEW_CHANNEL} releases`);
    const same = updateCheck({
      state: "behind",
      currentVersion: AIDLC_VERSION,
      channel: STABLE_CHANNEL,
      latestVersion: "99.0.0",
      message: "",
    });
    expect(same.fix).toMatch(/^run `.*update`$/);
  });

  // A plain update never installs an older release, so a binary newer than the
  // newest release the machine follows is current: doctor passes it and names
  // both ways on instead of telling the person to update.
  test("a binary newer than the newest release of the channel the machine follows is current, with both ways on", () => {
    const { machine } = machineEnv();
    const saved = process.env.AIDLC_INSTALL_ROOT;
    process.env.AIDLC_INSTALL_ROOT = machine;
    try {
      const older = "2.9.1-preview.20260920.1";
      writeFileSync(channelPath(), `${PREVIEW_CHANNEL}\n`);
      writeFileSync(updateCachePath(), `${JSON.stringify({
        schemaVersion: 1,
        checkedAt: new Date().toISOString(),
        latestVersion: older,
        releaseDate: "2026-09-20",
        channel: PREVIEW_CHANNEL,
      })}\n`);
      const state = cachedUpdateState();
      expect(state.state).toBe("current");
      expect(state.message).toBe(
        `You're on ${AIDLC_VERSION}, newer than the latest ${PREVIEW_CHANNEL} ${older}. ` +
          `To go back to ${PREVIEW_CHANNEL} ${older}: aidlc update --channel ${PREVIEW_CHANNEL}. ` +
          `To keep getting ${STABLE_CHANNEL} releases: aidlc config --channel ${STABLE_CHANNEL}.`,
      );
      expect(updateCheck(state).pass).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.AIDLC_INSTALL_ROOT;
      else process.env.AIDLC_INSTALL_ROOT = saved;
    }
  });

  test("previews keep the newest two on top of the active, rollback, in-use, and pinned protection", async () => {
    if (process.platform === "win32") return;
    const oldest = fixture(PREVIEW_0);
    const first = fixture(PREVIEW_1);
    const second = fixture(PREVIEW_2);
    const third = fixture(PREVIEW_3);
    const stableRelease = fixture(AIDLC_VERSION);
    const { machine, project, env } = machineEnv();

    expect((await run(LIFECYCLE, ["update", "--version", AIDLC_VERSION, "--from", stableRelease], project, env)).status).toBe(0);
    expect((await run(LIFECYCLE, ["update", "--version", PREVIEW_1, "--from", first], project, env)).status).toBe(0);
    expect((await run(LIFECYCLE, ["versions", "install", PREVIEW_0, "--from", oldest], project, env)).status).toBe(0);
    expect((await run(LIFECYCLE, ["versions", "install", PREVIEW_2, "--from", second], project, env)).status).toBe(0);
    expect(retained(machine)).toEqual([AIDLC_VERSION, PREVIEW_0, PREVIEW_1, PREVIEW_2].sort());

    const updated = await run(LIFECYCLE, ["update", "--version", PREVIEW_3, "--from", third, "--json"], project, env);
    expect(updated.status, updated.stdout + updated.stderr).toBe(0);
    const data = JSON.parse(updated.stdout).data;
    // PREVIEW_3 is active and PREVIEW_1 is the rollback marker (protected as for
    // any release). PREVIEW_2 has no protection of its own but is one of the
    // two newest previews, so the window keeps it. PREVIEW_0 is an older
    // preview outside the window and the stable release lost its rollback
    // protection to PREVIEW_1: both are pruned.
    expect(readFileSync(join(machine, "rollback-version"), "utf-8").trim()).toBe(PREVIEW_1);
    expect(data.pruned.sort()).toEqual([AIDLC_VERSION, PREVIEW_0].sort());
    expect(retained(machine)).toEqual([PREVIEW_1, PREVIEW_2, PREVIEW_3].sort());

    const listed = await run(LIFECYCLE, ["versions", "prune", "--json"], project, env);
    expect(listed.status, listed.stdout + listed.stderr).toBe(0);
    const message = JSON.parse(listed.stdout).message;
    expect(message).toContain(`${PREVIEW_1} (rollback)`);
    expect(message).toContain(`${PREVIEW_2} (recent ${PREVIEW_CHANNEL})`);
    expect(message).toContain(`${PREVIEW_3} (active, recent ${PREVIEW_CHANNEL})`);
    expect(retained(machine)).toEqual([PREVIEW_1, PREVIEW_2, PREVIEW_3].sort());
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("use and config --pin accept preview ids and project pins keep overriding the channel", async () => {
    if (process.platform === "win32") return;
    const previewRelease = fixture(PREVIEW_1);
    const stableRelease = fixture(AIDLC_VERSION);
    const { machine, project, env } = machineEnv();
    expect((await run(LIFECYCLE, ["update", "--version", AIDLC_VERSION, "--from", stableRelease], project, env)).status).toBe(0);

    const used = await run(LIFECYCLE, ["use", PREVIEW_1, "--from", previewRelease], project, env);
    expect(used.status, used.stdout + used.stderr).toBe(0);
    expect(used.stdout).toContain(`Now using aidlc ${PREVIEW_1} (was ${AIDLC_VERSION}`);
    expect((await run(LIFECYCLE, ["use", AIDLC_VERSION], project, env)).status).toBe(0);

    const pinned = await run(INIT, ["config", "--pin", PREVIEW_1, "--project-dir", project, "--json"], project, env);
    expect(pinned.status, pinned.stdout + pinned.stderr).toBe(0);
    expect(readFileSync(join(project, ".aidlc-version"), "utf-8")).toBe(`${PREVIEW_1}\n`);
    const pins = JSON.parse(readFileSync(join(machine, "pins.json"), "utf-8")) as Record<string, string>;
    expect(Object.values(pins)).toEqual([PREVIEW_1]);

    const saved = { root: process.env.AIDLC_INSTALL_ROOT, bin: process.env.AIDLC_BIN_DIR };
    process.env.AIDLC_INSTALL_ROOT = machine;
    process.env.AIDLC_BIN_DIR = join(machine, "bin");
    try {
      expect(resolvePinnedDispatch(["version"], project)).toEqual({
        kind: "execute",
        executable: join(machine, "versions", PREVIEW_1, "aidlc"),
        version: PREVIEW_1,
      });
    } finally {
      if (saved.root === undefined) delete process.env.AIDLC_INSTALL_ROOT;
      else process.env.AIDLC_INSTALL_ROOT = saved.root;
      if (saved.bin === undefined) delete process.env.AIDLC_BIN_DIR;
      else process.env.AIDLC_BIN_DIR = saved.bin;
    }

    const malformed = await run(INIT, ["config", "--pin", "2.7.2-rc.1", "--project-dir", project], project, env);
    expect(malformed.status).toBe(2);
    expect(malformed.stdout + malformed.stderr).toContain("invalid version");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A real-sized list (release-note body plus ~15 asset records per entry) is
  // far larger than a page cap when asked for 100 at once. Paged in small
  // chunks, every page stays under its own cap, so the newest preview is still
  // found and installed even when it sits on a later page. On a build that asks
  // for 100 per page under the 1 MiB cap, the first page alone overflows.
  test("a large release list is paged, so the newest preview is still found and installed", async () => {
    if (process.platform === "win32") return;
    const previewRelease = fixture(PREVIEW_3);
    // 40 preview entries at today's shape. The newest (PREVIEW_3) sorts last by
    // id, so GitHub's newest-first list puts it on the first page; the oldest
    // land on the second. Each entry carries a real body and 15 asset records.
    const listed: FixtureRelease[] = [];
    listed.push({ tag_name: `v${PREVIEW_3}`, prerelease: true, bodyBytes: 20_000 });
    listed.push({ tag_name: `v${PREVIEW_2}`, prerelease: true, bodyBytes: 20_000 });
    for (let i = 0; i < 38; i++) {
      listed.push({
        tag_name: `v${NEXT_STABLE}-${PREVIEW_CHANNEL}.202608${String(10 + Math.floor(i / 5)).padStart(2, "0")}.${(i % 5) + 1}`,
        prerelease: true,
        bodyBytes: 20_000,
      });
    }
    const server = serve(previewRelease, listed);
    const { machine, project, env } = machineEnv();
    const base = ["--release-base-url", server.baseUrl, "--release-api-url", server.apiUrl];

    const checked = await run(
      DISPATCHER,
      ["update", "--check", "--channel", PREVIEW_CHANNEL, ...base, "--json"],
      project,
      env,
    );
    expect(checked.status, checked.stdout + checked.stderr).toBe(5);
    const state = JSON.parse(checked.stdout);
    expect(state.data.state).toBe("behind");
    expect(state.data.latestVersion).toBe(PREVIEW_3);
    // The first page of 20 holds the newest preview, so the check reads only it.
    const listRequests = server.requests.filter((path) => path === "/api/releases");
    expect(listRequests.length).toBe(1);

    const installed = await run(
      LIFECYCLE,
      ["update", "--channel", PREVIEW_CHANNEL, ...base, "--json"],
      project,
      env,
    );
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    expect(JSON.parse(installed.stdout).data.version).toBe(PREVIEW_3);
    expect(readFileSync(join(machine, "active-version"), "utf-8").trim()).toBe(PREVIEW_3);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // GitHub lists releases newest first, so the first page that holds a preview
  // holds the newest one. Each further page would cost one of GitHub's 60
  // unauthenticated requests an hour and time from doctor's 750 ms refresh, so
  // the lookup stops there, and reads on only past pages with no preview.
  test("the lookup stops at the first page that holds a preview", async () => {
    const previewRelease = fixture(PREVIEW_3);
    // The fixture pages in array order, as GitHub does newest first.
    const previews: FixtureRelease[] = [{ tag_name: `v${PREVIEW_3}`, prerelease: true }];
    for (let i = 0; i < 39; i++) {
      previews.push({
        tag_name: `v${NEXT_STABLE}-${PREVIEW_CHANNEL}.202608${String(10 + Math.floor(i / 5)).padStart(2, "0")}.${(i % 5) + 1}`,
        prerelease: true,
      });
    }
    const stablesFirst: FixtureRelease[] = [];
    for (let i = 0; i < 25; i++) {
      stablesFirst.push({ tag_name: `v${MAJOR}.${MINOR}.${PATCH + 1 + i}`, prerelease: false });
    }
    stablesFirst.push({ tag_name: `v${PREVIEW_3}`, prerelease: true });

    for (const [listed, requests] of [[previews, 1], [stablesFirst, 2]] as const) {
      const server = serve(previewRelease, listed);
      const { project, env } = machineEnv();
      const base = ["--release-base-url", server.baseUrl, "--release-api-url", server.apiUrl];
      const checked = await run(
        DISPATCHER,
        ["update", "--check", "--channel", PREVIEW_CHANNEL, ...base, "--json"],
        project,
        env,
      );
      expect(checked.status, checked.stdout + checked.stderr).toBe(5);
      expect(JSON.parse(checked.stdout).data.latestVersion).toBe(PREVIEW_3);
      const listRequests = server.requests.filter((path) => path === "/api/releases");
      expect(listRequests.length).toBe(requests);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A page that is itself larger than the list's own cap is refused, and the
  // failure tells the user how to update now instead of printing the API URL.
  test("a list page past its own cap is refused with actionable guidance", async () => {
    const previewRelease = fixture(PREVIEW_2);
    // 20 entries (one page) each with a ~300 KB body is well over the 4 MiB
    // list cap, so even the first page cannot be read.
    const listed: FixtureRelease[] = Array.from({ length: 20 }, (_, i) => ({
      tag_name: `v${NEXT_STABLE}-${PREVIEW_CHANNEL}.202608${String(10 + Math.floor(i / 5)).padStart(2, "0")}.${(i % 5) + 1}`,
      prerelease: true,
      bodyBytes: 300_000,
    }));
    const server = serve(previewRelease, listed);
    const { project, env } = machineEnv();
    const base = ["--release-base-url", server.baseUrl, "--release-api-url", server.apiUrl];

    const checked = await run(
      DISPATCHER,
      ["update", "--check", "--channel", PREVIEW_CHANNEL, ...base, "--json"],
      project,
      env,
    );
    expect(checked.status, checked.stdout + checked.stderr).toBe(3);
    const message = JSON.parse(checked.stdout).message as string;
    expect(message).toContain("too large");
    expect(message).toContain("aidlc update --version");
    expect(message).not.toContain("byte download limit");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
