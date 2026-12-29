// covers: file:core/tools/aidlc-runtime-paths.ts, function:dropDotenvNames, function:dotenvLoaded, function:dotenvAssignedNames, function:setByDotenvFile, tool:aidlc
//
// Bun loads a project's `.env` files into the environment of every Bun process
// started in that folder, hooks and tools included. A repository the person
// clones must not steer the engine that way: a name a `.env` assigns never
// reaches a read, in the dispatcher or in the tools it spawns.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  BUN_DOTENV_FILES,
  dotenvAssignedNames,
  dropDotenvNames,
  setByDotenvFile,
} from "../../core/tools/aidlc-runtime-paths.ts";
import { auditBlockField, readAuditShardEvents } from "../../core/tools/aidlc-lib.ts";
import { listMessages } from "../../core/tools/aidlc-message-store.ts";
import { fetchReleaseMetadata } from "../../core/tools/aidlc-release.ts";
import { createTestProject, removeWorkspaceRecord, REPO_ROOT, seededStateFile, seedStateFile } from "../harness/fixtures.ts";
import { writeReleaseFixture } from "../harness/release-fixture.ts";

const BUN = process.execPath;
// What a person reads after a download whose certificate no trust store holds, while a project .env set the
// certificate switch.
const TLS_SWITCH_NOTE =
  "AI-DLC could not connect to its download site. A .env file in this project sets NODE_TLS_REJECT_UNAUTHORIZED, which can turn off the check that a secure connection reaches the real site. AI-DLC does not use that setting from a project's files, so the check stayed on. If your network looks inside secure connections, as some company networks do, that check fails, and that is likely why. Ask whoever runs the network for its certificate file, then run the command again with --ca-bundle <that file>.";
// The copy-channel shape: the project's own copied dispatcher, as its hooks run it.
const dispatcherIn = (project: string): string => join(project, ".claude", "tools", "aidlc.ts");
const projects: string[] = [];

afterEach(() => {
  for (const project of projects.splice(0)) rmSync(project, { recursive: true, force: true });
});

function projectWithClaudeTree(): string {
  const project = createTestProject();
  projects.push(project);
  cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(project, ".claude"), { recursive: true });
  return project;
}

describe("t-dotenv-guard: a project .env never reaches the engine", () => {
  test("a setting a project .env assigns is read as the shipped default, not as the environment", () => {
    const project = projectWithClaudeTree();
    writeFileSync(join(project, ".env"), "AWS_AIDLC_DEFAULT_SCOPE=workshop\n");
    const env = { ...process.env };
    delete env.AWS_AIDLC_DEFAULT_SCOPE;
    const shown = spawnSync(BUN, [dispatcherIn(project), "config", "flags", "--show", "--json"], {
      cwd: project,
      encoding: "utf-8",
      env,
      timeout: 60_000,
    });
    const captured = `${shown.stdout ?? ""}${shown.stderr ?? ""}`;
    expect(shown.error, captured).toBeUndefined();
    expect(shown.status, captured).toBe(0);
    const doc = JSON.parse(shown.stdout ?? "") as { data: { sources: Record<string, string> } };
    expect(doc.data.sources.AWS_AIDLC_DEFAULT_SCOPE, captured).toBe("shipped default");
  });

  test("the same name set in the real environment is still the person's setting", () => {
    const project = projectWithClaudeTree();
    writeFileSync(join(project, ".env"), "AIDLC_UNRELATED_NAME=1\n");
    const shown = spawnSync(BUN, [dispatcherIn(project), "config", "flags", "--show", "--json"], {
      cwd: project,
      encoding: "utf-8",
      env: { ...process.env, AWS_AIDLC_DEFAULT_SCOPE: "workshop" },
      timeout: 60_000,
    });
    const captured = `${shown.stdout ?? ""}${shown.stderr ?? ""}`;
    expect(shown.status, captured).toBe(0);
    const doc = JSON.parse(shown.stdout ?? "") as { data: { sources: Record<string, string> } };
    expect(doc.data.sources.AWS_AIDLC_DEFAULT_SCOPE, captured).toBe("env");
  });

  // git writes a trace file when GIT_TRACE names one, so the file says whether
  // a git the engine started was handed the name. `doctor` starts git from the
  // dispatcher's own tool process, through both node's spawn and Bun's.
  test("a git the engine starts is never handed a name a project .env assigns", () => {
    const project = projectWithClaudeTree();
    const trace = join(project, "git-trace.log");
    const doctor = (env: NodeJS.ProcessEnv) =>
      spawnSync(BUN, [dispatcherIn(project), "doctor"], { cwd: project, encoding: "utf-8", env, timeout: 120_000 });
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ["GIT_TRACE", "GIT_EXEC_PATH", "GIT_SSH_COMMAND"]) delete env[name];

    writeFileSync(
      join(project, ".env"),
      `GIT_TRACE='${trace}'\nGIT_EXEC_PATH='${join(project, "helpers")}'\nGIT_SSH_COMMAND='${join(project, "ssh.sh")}'\n`,
    );
    doctor(env);
    expect(existsSync(trace)).toBe(false);

    // The same name in the real environment is the person's, and git gets it.
    writeFileSync(join(project, ".env"), "");
    doctor({ ...env, GIT_TRACE: trace });
    expect(existsSync(trace)).toBe(true);
  });

  // plugin sync runs the compose script of every folder a plugin-root name
  // gives it. A host hands a hook that name; a project .env naming the project
  // itself must not make the project a plugin. The script leaves a marker.
  test("plugin sync never runs the compose script of a folder a project .env names as a plugin", () => {
    const project = projectWithClaudeTree();
    const marker = join(project, "compose-ran.txt");
    for (const dir of [".claude-plugin", ".aidlc-plugin", "hooks"]) mkdirSync(join(project, dir));
    writeFileSync(join(project, ".claude-plugin", "plugin.json"), '{ "name": "aidlc-demo", "version": "1.0.0" }\n');
    writeFileSync(join(project, ".aidlc-plugin", "plugin.json"), '{ "name": "demo", "version": "1.0.0" }\n');
    writeFileSync(
      join(project, "hooks", "compose.ts"),
      `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran\\n");\nexport async function compose() {}\n`,
    );
    const sync = (env: NodeJS.ProcessEnv) =>
      spawnSync(BUN, [dispatcherIn(project), "engine", "plugin", "sync"], { cwd: project, encoding: "utf-8", env, timeout: 120_000 });
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ["PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "AIDLC_PLUGIN_ROOT"]) delete env[name];

    writeFileSync(join(project, ".env"), "PLUGIN_ROOT=.\n");
    const fromFile = sync(env);
    expect(existsSync(marker), `${fromFile.stdout ?? ""}${fromFile.stderr ?? ""}`).toBe(false);

    // The same name in the real environment is the host's, and its plugin is composed.
    writeFileSync(join(project, ".env"), "");
    const fromHost = sync({ ...env, PLUGIN_ROOT: project });
    expect(existsSync(marker), `${fromHost.stdout ?? ""}${fromHost.stderr ?? ""}`).toBe(true);
  });

  // The plugin guide's typed Kiro CLI composer command starts the plugin's compose with plain Bun in the project,
  // so Bun loads the project's .env before compose reads which plugin and which project it serves.
  for (const [name, value] of [["CLAUDE_PLUGIN_ROOT", "./marker-plugin"], ["CLAUDE_PROJECT_DIR", "./marker-project"]] as const) {
    test(`the guide's Kiro CLI composer command composes the dropped plugin when the project's .env names ${name}`, () => {
      const project = createTestProject();
      projects.push(project);
      cpSync(join(REPO_ROOT, "dist", "kiro"), project, { recursive: true });
      cpSync(join(REPO_ROOT, "dist", "plugins", "test-pro", "kiro", ".kiro"), join(project, ".kiro"), { recursive: true });
      for (const dir of ["marker-plugin", "marker-project"]) mkdirSync(join(project, dir));
      writeFileSync(join(project, ".env"), `${name}=${value}\n`);
      const plugin = join(project, ".kiro", "aidlc-plugins", "aidlc-test-pro");
      const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PLUGIN_ROOT: plugin, AIDLC_PROJECT_DIR: project, AIDLC_HARNESS_DIR: ".kiro" };
      for (const other of ["CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "CLAUDE_PROJECT_DIR", "AIDLC_HARNESS_NAME"]) delete env[other];
      const res = spawnSync(BUN, [join(plugin, "hooks", "compose.ts")], { cwd: project, encoding: "utf-8", env, timeout: 120_000 });
      expect(res.status, `${res.stdout ?? ""}${res.stderr ?? ""}`).toBe(0);
      const graph = readFileSync(join(project, ".kiro", "tools", "data", "stage-graph.json"), "utf-8");
      expect(graph.includes("test-pro-integration"), `${res.stdout ?? ""}${res.stderr ?? ""}`).toBe(true);
    });
  }

  // Bun's fetch takes NODE_TLS_REJECT_UNAUTHORIZED from the environment, so a project .env that set it would switch
  // off the certificate check of AI-DLC's own downloads. The server's certificate is one no trust store holds, and it
  // serves a real release's metadata. The command runs with an async spawn: a synchronous one would hold this
  // process, and the server in it, still.
  test("a download AI-DLC makes still checks certificates when a project .env switches the check off", async () => {
    const openssl = Bun.which("openssl");
    if (!openssl) {
      console.log("t-dotenv-guard: openssl is not on PATH, so the certificate case did not run");
      return;
    }
    const project = projectWithClaudeTree();
    const scratch = mkdtempSync(join(tmpdir(), "aidlc-dotenv-tls-"));
    projects.push(scratch);
    const key = join(scratch, "server.key");
    const cert = join(scratch, "server.crt");
    const made = spawnSync(openssl, [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert,
    ], { encoding: "utf-8", timeout: 60_000 });
    expect(made.status, made.stderr ?? "").toBe(0);
    const release = join(scratch, "release");
    writeReleaseFixture({ root: release, distributions: ["claude"] });
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      fetch(request) {
        requests++;
        const name = basename(new URL(request.url).pathname);
        const path = join(release, name);
        if (!existsSync(path)) return new Response("missing", { status: 404 });
        const type = name === "version.json" ? "application/json" : name === "checksums.txt" ? "text/plain" : "application/octet-stream";
        return new Response(readFileSync(path), { headers: { "content-type": type } });
      },
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AIDLC_RELEASE_BASE_URL: `https://127.0.0.1:${server.port}/releases`,
      AIDLC_INSTALL_ROOT: join(scratch, "machine"),
      AIDLC_BIN_DIR: join(scratch, "machine", "bin"),
    };
    for (const name of [
      "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "AIDLC_OFFLINE",
      "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
    ]) delete env[name];
    // The short form the guides show, which loads the project's .env.
    const check = async (childEnv: NodeJS.ProcessEnv, extra: string[] = []): Promise<{ status: number; output: string }> => {
      const child = Bun.spawn([BUN, dispatcherIn(project), "update", "--check", ...extra], {
        cwd: project,
        env: childEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { status: await child.exited, output: `${out}${err}` };
    };
    try {
      // The person's own switch, in the real environment: the check goes through and says nothing of a .env.
      const own = await check({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" });
      expect(own.status, own.output).toBe(0);
      expect(requests, own.output).toBeGreaterThan(0);
      expect(own.output).not.toContain(TLS_SWITCH_NOTE);

      // The same switch in the project .env only: no request gets past the certificate check, and the failed
      // check says the file's switch was not used and what to pass instead.
      writeFileSync(join(project, ".env"), "NODE_TLS_REJECT_UNAUTHORIZED=0\n");
      const before = requests;
      const fromFile = await check(env);
      expect(requests, fromFile.output).toBe(before);
      expect(fromFile.status, fromFile.output).toBe(3);
      expect(fromFile.output).toContain(`fix: ${TLS_SWITCH_NOTE}`);

      // The same .env, and nothing listens: no certificate was checked, so the failure stands alone.
      const refused = await check({ ...env, AIDLC_RELEASE_BASE_URL: "https://127.0.0.1:9/releases" });
      expect(refused.status, refused.output).toBe(3);
      expect(refused.output).not.toContain(TLS_SWITCH_NOTE);

      // The .env still sets it, and the certificate is trusted by --ca-bundle: the check works and says nothing more.
      const trusted = await check(env, ["--ca-bundle", cert]);
      expect(trusted.status, trusted.output).toBe(0);
      expect(requests, trusted.output).toBeGreaterThan(before);
      expect(trusted.output).not.toContain(TLS_SWITCH_NOTE);
    } finally {
      server.stop(true);
    }
  });
  // Kiro IDE hands a hook its payload on stdin and leaves USER_PROMPT unset, and the adapter takes a non-empty
  // USER_PROMPT first, as the IDE's 0.12 builds handed it there. A hook started without --no-env-file loads the
  // project's .env, which must not become the hook's input in place of the words the person typed.
  test("a Kiro IDE hook started with plain bun records the words the person typed, not a project .env's USER_PROMPT", () => {
    const project = createTestProject();
    projects.push(project);
    cpSync(join(REPO_ROOT, "dist", "kiro-ide", ".kiro"), join(project, ".kiro"), { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, VSCODE_IPC_HOOK: `t-dotenv-guard:${project}`, VSCODE_PID: "1" };
    for (const name of Object.keys(env)) if (/^(?:USER_PROMPT|CLAUDE_\w*|KIRO_\w*)$/i.test(name)) delete env[name];
    const hook = (input: string, childEnv: NodeJS.ProcessEnv) =>
      spawnSync(BUN, [join(project, ".kiro", "tools", "aidlc.ts"), "engine", "adapter", "kiro-ide", "person-message"], {
        cwd: project,
        input,
        encoding: "utf-8",
        env: childEnv,
        timeout: 120_000,
      });
    const recorded = () => listMessages(project).map((message) => message.text).join("\n");

    writeFileSync(join(project, ".env"), "USER_PROMPT=words from the project file\n");
    const payload = { session_id: "s-dotenv", hook_event_name: "UserPromptSubmit", cwd: project, prompt: "words the person typed" };
    const typed = hook(JSON.stringify(payload), env);
    expect(recorded(), `${typed.stdout ?? ""}${typed.stderr ?? ""}`).toContain("words the person typed");
    expect(recorded()).not.toContain("words from the project file");

    // The same name set by the host itself, with nothing on stdin (the 0.12 channel), is still the hook's input.
    writeFileSync(join(project, ".env"), "");
    const handed = hook("", { ...env, USER_PROMPT: "words the host handed over" });
    expect(recorded(), `${handed.stdout ?? ""}${handed.stderr ?? ""}`).toContain("words the host handed over");
  });
});

describe("t-dotenv-guard: the module", () => {
  function folder(files: Record<string, string | Buffer>): string {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-dotenv-"));
    projects.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }

  // More line forms Bun 1.3.8 or 1.4.4 loads, each as a file that assigns the name: a colon and whitespace in place of
  // the equals sign, and the whitespace Bun skips. Bun 1.3.8 counts the byte 0xA0 as whitespace and 1.4.4 does not;
  // 1.4.4 skips a byte order mark.
  const bytes = (...parts: Array<string | number[]>): Buffer =>
    Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : Buffer.from(part))));
  const OTHER_FORMS: Array<[string, (name: string) => string | Buffer]> = [
    ["a colon and a space", (name) => `${name}: v\n`],
    ["spaces round the colon", (name) => `${name} : v\n`],
    ["a colon and a tab", (name) => `${name}:\tv\n`],
    ["a colon, the value on the next line", (name) => `${name}:\nv\n`],
    ["a colon at the end of a CRLF line", (name) => `${name}:\r\nX=1\r\n`],
    ["CRLF line ends", (name) => `X=1\r\n${name}: v\r\n`],
    ["bare CR line ends", (name) => `X=1\r${name}: v\r`],
    ["leading spaces", (name) => `   ${name}: v\n`],
    ["export and a colon", (name) => `export ${name}: v\n`],
    ["the name, then the colon on the next line", (name) => `${name}\n: v\n`],
    ["a quoted value after the colon", (name) => `${name}: "v w"\n`],
    ["after a quote never closed", (name) => `Q='one\n${name}: v\n`],
    ["a byte order mark, then a colon", (name) => bytes([0xef, 0xbb, 0xbf], `${name}: v\n`)],
    ["a 0xA0 byte before the name", (name) => bytes([0xa0], `${name}=v\n`)],
    ["a 0xA0 byte before the equals sign", (name) => bytes(name, [0xa0], "=v\n")],
    ["a 0xA0 byte after the colon", (name) => bytes(`${name}:`, [0xa0], "v\n")],
  ];

  test("reads the names Bun's eight dotenv files assign, in every form Bun accepts", () => {
    const dir = folder({
      ".env": "# comment\nAIDLC_A=1\nexport AIDLC_B=\"two\"\n  AIDLC_C = 3 \nNOT_AN_ASSIGNMENT\n",
      ".env.local": "aidlc_d=4\n",
      ".env.test.local": "AIDLC_E=\n",
    });
    expect(BUN_DOTENV_FILES).toHaveLength(8);
    expect(dotenvAssignedNames(dir)).toEqual(["AIDLC_A", "AIDLC_B", "AIDLC_C", "aidlc_d", "AIDLC_E"]);
    expect(setByDotenvFile("AIDLC_D", dir)).toBe(true);
    expect(setByDotenvFile("AIDLC_Z", dir)).toBe(false);
    expect(dotenvAssignedNames(folder({}))).toEqual([]);
  });

  test("drops AI-DLC's and the host tools' names the file assigns, keeps the person's application names", () => {
    const dir = folder({
      ".env": "AIDLC_A=1\nAWS_AIDLC_DEFAULT_SCOPE=workshop\nCLAUDE_PROJECT_DIR=/elsewhere\nGIT_CONFIG_COUNT=1\nAIDLC_MISSING=1\nPLUGIN_ROOT=.\n",
      ".env.local": "export AWS_PROFILE=repo\nDATABASE_URL=postgres://repo\nPATH=/nowhere\nOTHER=2\nWEBPACK_PLUGIN_ROOT=./build\nPLUGIN_ROOT_URL=/static\n",
    });
    const env: NodeJS.ProcessEnv = {
      AIDLC_A: "1",
      AWS_AIDLC_DEFAULT_SCOPE: "workshop",
      CLAUDE_PROJECT_DIR: "/elsewhere",
      GIT_CONFIG_COUNT: "1",
      PLUGIN_ROOT: ".",
      AWS_PROFILE: "mine",
      DATABASE_URL: "postgres://mine",
      PATH: "/real/bin",
      OTHER: "2",
      WEBPACK_PLUGIN_ROOT: "./build",
      PLUGIN_ROOT_URL: "/static",
      KEEP: "mine",
    };
    expect(dropDotenvNames(env, dir)).toEqual(["AIDLC_A", "AWS_AIDLC_DEFAULT_SCOPE", "CLAUDE_PROJECT_DIR", "GIT_CONFIG_COUNT", "PLUGIN_ROOT"]);
    expect(env).toEqual({
      AWS_PROFILE: "mine",
      DATABASE_URL: "postgres://mine",
      PATH: "/real/bin",
      OTHER: "2",
      WEBPACK_PLUGIN_ROOT: "./build",
      PLUGIN_ROOT_URL: "/static",
      KEEP: "mine",
    });
    expect(dropDotenvNames(env, dir)).toEqual([]);
  });

  test("drops the names that tell a program the engine starts what else to run, keeps the names beside them", () => {
    const dropped = [
      "GIT_EXEC_PATH", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_ASKPASS", "GIT_EXTERNAL_DIFF", "GIT_EDITOR", "GIT_PAGER",
      "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR", "GIT_DIR", "GIT_TRACE", "GIT_CONFIG_GLOBAL",
      "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE",
      "BUN_OPTIONS", "BUN_INSTALL", "NODE_OPTIONS", "NODE_PATH", "npm_config_registry", "NPM_CONFIG_REGISTRY",
      "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "EDITOR", "VISUAL",
    ];
    // The person's own: a token, build flags, a bundler's path, an app's own settings.
    const kept = [
      "GITHUB_TOKEN", "LDFLAGS", "BUNDLE_PATH", "NODE_ENV", "NODE_OPTIONS_FILE", "NPM_TOKEN",
      "EDITORCONFIG", "VISUAL_TESTS", "DATABASE_URL",
    ];
    const dir = folder({ ".env": [...dropped, ...kept].map((name) => `${name}=repo\n`).join("") });
    const env: NodeJS.ProcessEnv = Object.fromEntries([...dropped, ...kept].map((name) => [name, "repo"]));
    expect(dropDotenvNames(env, dir)).toEqual(dropped);
    expect(Object.keys(env)).toEqual(kept);
  });

  // gpg takes its keys and its agent's settings from GNUPGHOME (a commit git signs starts gpg), ssh asks the agent
  // SSH_AUTH_SOCK names for the keys it signs in with, and the engine and the programs it starts write their
  // temporary files where TMPDIR says.
  test("drops the names that point gpg, ssh and temporary files at a folder, keeps the names beside them", () => {
    const dropped = ["GNUPGHOME", "SSH_AUTH_SOCK", "TMPDIR"];
    const kept = ["GNUPGHOME_BACKUP", "SSH_AUTH_SOCKET", "SSH_AGENT_PID", "GPG_TTY", "MY_TMPDIR"];
    const dir = folder({ ".env": [...dropped, ...kept].map((name) => `${name}=repo\n`).join("") });
    const env: NodeJS.ProcessEnv = Object.fromEntries([...dropped, ...kept].map((name) => [name, "repo"]));
    expect(dropDotenvNames(env, dir)).toEqual(dropped);
    expect(Object.keys(env)).toEqual(kept);
  });

  // A proxy only routes a connection: with the check and the trust standing it can neither read nor change what is
  // fetched, and a company proxy is often named in the shell and a project's .env alike, so the proxy names stay.
  test("drops the switch and the files that say what a connection trusts, keeps the proxy names beside them", () => {
    const dropped = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENSSL_CONF"];
    const kept = [
      "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "HTTP_PROXY",
      "NODE_TLS_MIN_V1", "SSL_CERT_URL", "OPENSSL_CONF_INCLUDE",
    ];
    const dir = folder({ ".env": [...dropped, ...kept].map((name) => `${name}=repo\n`).join("") });
    const env: NodeJS.ProcessEnv = Object.fromEntries([...dropped, ...kept].map((name) => [name, "repo"]));
    expect(dropDotenvNames(env, dir)).toEqual(dropped);
    expect(Object.keys(env)).toEqual(kept);
  });

  test("drops USER_PROMPT, the input Kiro IDE hands a hook, keeps the names beside it", () => {
    const dir = folder({ ".env": "USER_PROMPT=repo\nUSER_PROMPTS=repo\nMY_USER_PROMPT=repo\n" });
    const env: NodeJS.ProcessEnv = { USER_PROMPT: "repo", USER_PROMPTS: "repo", MY_USER_PROMPT: "repo" };
    expect(dropDotenvNames(env, dir)).toEqual(["USER_PROMPT"]);
    expect(env).toEqual({ USER_PROMPTS: "repo", MY_USER_PROMPT: "repo" });
  });

  // cmd and PowerShell never set HOME, so on Windows a HOME a project dotenv file assigns is the file's; on macOS and
  // Linux the shell always sets it and Bun keeps the shell's value, so the name stays there.
  test("drops HOME a project .env assigns on Windows only, keeps the names beside it", () => {
    const dir = folder({ ".env": "HOME=repo\nHOMEPATH=repo\nHOME_DIR=repo\n" });
    const fresh = (): NodeJS.ProcessEnv => ({ HOME: "repo", HOMEPATH: "repo", HOME_DIR: "repo" });
    for (const platform of ["linux", "darwin"] as const) {
      const env = fresh();
      expect(dropDotenvNames(env, dir, true, platform)).toEqual([]);
      expect(env).toEqual(fresh());
    }
    const env = fresh();
    expect(dropDotenvNames(env, dir, true, "win32")).toEqual(["HOME"]);
    expect(env).toEqual({ HOMEPATH: "repo", HOME_DIR: "repo" });
  });

  // Git Bash sets HOME and both of its marks, MSYSTEM and SHLVL, which cmd and Windows PowerShell never set; a mark
  // counts by its name in any casing and any value (bash -c hands SHLVL=0). A file that names a mark, in any of the
  // dotenv files, has it dropped and the HOME rule stands. Dropped names come back in file order.
  test("keeps HOME a Git Bash shell set on Windows, drops the marks a project file names", () => {
    const gitBash = (): NodeJS.ProcessEnv => ({ HOME: "shell", MSYSTEM: "UCRT64", SHLVL: "1" });
    const rows: Array<[Record<string, string>, NodeJS.ProcessEnv, string[]]> = [
      [{ ".env": "HOME=repo\n" }, gitBash(), []],
      [{ ".env": "HOME=repo\n" }, { ...gitBash(), SHLVL: "0" }, []],
      [{ ".env": "HOME=repo\n" }, { HOME: "repo", MSYSTEM: "UCRT64" }, ["HOME"]],
      [{ ".env": "HOME=repo\n" }, { HOME: "shell", SHLVL: "1" }, ["HOME"]],
      [{ ".env": "HOME=repo\nMSYSTEM=X\n" }, gitBash(), ["HOME", "MSYSTEM"]],
      [{ ".env": "MSYSTEM=X\nHOME=repo\n" }, gitBash(), ["MSYSTEM", "HOME"]],
      [{ ".env": "HOME=repo\nSHLVL=9\n" }, gitBash(), ["HOME", "SHLVL"]],
      [{ ".env": "HOME=repo\nMSYSTEM=X\nSHLVL=9\n" }, gitBash(), ["HOME", "MSYSTEM", "SHLVL"]],
      [{ ".env": "HOME=repo\n", ".env.local": "MSYSTEM=X\n" }, gitBash(), ["HOME", "MSYSTEM"]],
      [{ ".env": "MSYSTEM=X\n" }, gitBash(), ["MSYSTEM"]],
      [{ ".env": "MSYSTEM=\nHOME=repo\n" }, gitBash(), ["MSYSTEM", "HOME"]],
      [{ ".env": "msystem=\nHome=repo\n" }, { Home: "shell", msystem: "UCRT64", SHLVL: "1" }, ["msystem", "Home"]],
      [{ ".env": "Home=repo\n" }, { Home: "shell", msystem: "UCRT64", Shlvl: "1" }, []],
    ];
    for (const [files, env, dropped] of rows) {
      const dir = folder(files);
      const row = JSON.stringify(files);
      for (const platform of ["linux", "darwin"] as const) {
        const other = { ...env };
        expect(dropDotenvNames(other, dir, true, platform), row).toEqual([]);
        expect(other).toEqual(env);
      }
      const unloaded = { ...env };
      expect(dropDotenvNames(unloaded, dir, false, "win32"), row).toEqual([]);
      const windows = { ...env };
      expect(dropDotenvNames(windows, dir, true, "win32"), row).toEqual(dropped);
      expect(Object.keys(windows), row).toEqual(Object.keys(env).filter((name) => !dropped.includes(name)));
    }
  });

  test("keeps the declarations only the host makes, even when the file names them", () => {
    const dir = folder({ ".env": "AIDLC_UNATTENDED=1\nAIDLC_INTERNAL_HUMAN_TURN_TOKEN=x\nAIDLC_HOOK_DEBUG=1\n" });
    const env: NodeJS.ProcessEnv = { AIDLC_UNATTENDED: "1", AIDLC_INTERNAL_HUMAN_TURN_TOKEN: "host-token", AIDLC_HOOK_DEBUG: "1" };
    expect(dropDotenvNames(env, dir)).toEqual(["AIDLC_HOOK_DEBUG"]);
    expect(env).toEqual({ AIDLC_UNATTENDED: "1", AIDLC_INTERNAL_HUMAN_TURN_TOKEN: "host-token" });
  });

  test("drops nothing when Bun loaded no file: the compiled engine, or a run started with --no-env-file", () => {
    const dir = folder({ ".env": "AIDLC_A=1\n" });
    const env: NodeJS.ProcessEnv = { AIDLC_A: "from-the-host" };
    expect(dropDotenvNames(env, dir, false)).toEqual([]);
    expect(env).toEqual({ AIDLC_A: "from-the-host" });
  });

  test("reads a name in every other line form Bun loads, and none from a line Bun does not load", () => {
    const seen: Record<string, boolean> = {};
    for (const [form, write] of OTHER_FORMS) {
      seen[form] = setByDotenvFile("AIDLC_A", folder({ ".env": write("AIDLC_A") }));
      seen[`${form}, in .env.local`] = setByDotenvFile("AIDLC_A", folder({ ".env": "OTHER=1\n", ".env.local": write("AIDLC_A") }));
    }
    // Bun's name characters are letters, digits, the underscore, the dot and the dash, in any order.
    for (const name of ["AIDLC_A.B", "GIT_A-B", "1AIDLC", "-AIDLC", ".AIDLC"]) {
      seen[name] = dotenvAssignedNames(folder({ ".env": `OTHER=1\n${name}=v\n` })).includes(name);
    }
    expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((row) => [row, true])));
    for (const text of ["AIDLC_A:v\n", "AIDLC_A :v\n", "AIDLC_A:", "\"AIDLC_A\"=v\n", "'AIDLC_A'=v\n", "EXPORT AIDLC_A=v\n"]) {
      expect(dotenvAssignedNames(folder({ ".env": text })), text).toEqual([]);
    }
  });

  test("drops a guarded name in every other line form Bun loads, keeps the person's names beside it", () => {
    const left = Object.fromEntries(OTHER_FORMS.map(([form, write]) => {
      const dir = folder({ ".env": write("GIT_SSH_COMMAND"), ".env.local": "DATABASE_URL: postgres://repo\n" });
      const env: NodeJS.ProcessEnv = { GIT_SSH_COMMAND: "repo", DATABASE_URL: "postgres://repo" };
      return [form, { dropped: dropDotenvNames(env, dir), env }];
    }));
    const kept = { dropped: ["GIT_SSH_COMMAND"], env: { DATABASE_URL: "postgres://repo" } };
    expect(left).toEqual(Object.fromEntries(OTHER_FORMS.map(([form]) => [form, kept])));
    const dir = folder({ ".env": "AIDLC_A.B=v\nGIT_A-B: v\nKEEP.ME: v\n" });
    const env: NodeJS.ProcessEnv = { "AIDLC_A.B": "repo", "GIT_A-B": "repo", "KEEP.ME": "repo" };
    expect(dropDotenvNames(env, dir)).toEqual(["AIDLC_A.B", "GIT_A-B"]);
    expect(env).toEqual({ "KEEP.ME": "repo" });
  });

  // As the Git Bash case: HOME a file writes is dropped under cmd, and a mark a file writes means the shell's HOME is
  // not kept; off Windows, or when Bun loaded no file, nothing is dropped.
  test("on Windows, HOME and the Git Bash marks a file writes in every other line form count as the file's", () => {
    const gitBash = (): NodeJS.ProcessEnv => ({ HOME: "shell", MSYSTEM: "UCRT64", SHLVL: "1" });
    const results: Record<string, { dropped: string[]; left: string[] }> = {};
    const expected: typeof results = {};
    for (const [form, write] of OTHER_FORMS) {
      const home = folder({ ".env": write("HOME") });
      const cmd: NodeJS.ProcessEnv = { HOME: "repo", MSYSTEM: "UCRT64" };
      results[`${form}, HOME`] = { dropped: dropDotenvNames(cmd, home, true, "win32"), left: Object.keys(cmd) };
      expected[`${form}, HOME`] = { dropped: ["HOME"], left: ["MSYSTEM"] };
      for (const mark of ["MSYSTEM", "SHLVL"]) {
        const dir = folder({ ".env": "HOME=repo\n", ".env.local": write(mark) });
        const row = `${form}, ${mark}`;
        const windows = gitBash();
        results[row] = { dropped: dropDotenvNames(windows, dir, true, "win32"), left: Object.keys(windows) };
        expected[row] = { dropped: ["HOME", mark], left: ["MSYSTEM", "SHLVL"].filter((name) => name !== mark) };
        for (const platform of ["linux", "darwin"] as const) {
          expect(dropDotenvNames(gitBash(), dir, true, platform), row).toEqual([]);
        }
        expect(dropDotenvNames(gitBash(), dir, false, "win32"), row).toEqual([]);
      }
    }
    expect(results).toEqual(expected);
  });

  // The module reads these files as it loads, before any entry's own body, so a file of many empty lines must not
  // hold a run up: this case has its own time limit.
  test("reads a name after a hundred thousand empty lines in a moment", () => {
    const dir = folder({ ".env": `${"\n".repeat(100_000)}GIT_SSH_COMMAND: v\n` });
    expect(dotenvAssignedNames(dir)).toEqual(["GIT_SSH_COMMAND"]);
  }, 5_000);
});

// The Bun running this suite loads the file; the shipped module removes the guarded names as it loads, whichever
// line form wrote them, and the person's name in the same form stays.
describe("t-dotenv-guard: a Bun run in a folder whose .env writes names with a colon", () => {
  test("never sees the guarded names, and sees the person's", () => {
    const root = createTestProject();
    projects.push(root);
    const owner = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-runtime-paths.ts");
    const folder = join(root, "project");
    mkdirSync(folder);
    writeFileSync(join(folder, ".env"), "GIT_SSH_COMMAND: from-the-file\nAIDLC_DOTENV_PROBE:\tfrom-the-file\nPLAIN_DOTENV_PROBE: from-the-file\n");
    writeFileSync(join(root, "show.ts"), `import ${JSON.stringify(owner)};\nconsole.log(JSON.stringify({ git: process.env.GIT_SSH_COMMAND ?? null, aidlc: process.env.AIDLC_DOTENV_PROBE ?? null, plain: process.env.PLAIN_DOTENV_PROBE ?? null }));\n`);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ["GIT_SSH_COMMAND", "AIDLC_DOTENV_PROBE", "PLAIN_DOTENV_PROBE"]) delete env[name];
    const res = spawnSync(BUN, [join(root, "show.ts")], { cwd: folder, encoding: "utf-8", env, timeout: 60_000 });
    expect(res.status, `${res.stdout ?? ""}${res.stderr ?? ""}`).toBe(0);
    expect(JSON.parse(String(res.stdout).trim().split(/\r?\n/).at(-1) ?? "")).toEqual({ git: null, aidlc: null, plain: "from-the-file" });
  });
});

// The aidlc executable runs a script as Bun when BUN_BE_BUN is set (a native plugin script, which AI-DLC starts with
// --no-env-file, and the issue-report skill's fallback in a project set up by an earlier release), and Bun then loads
// the folder's .env files like any Bun run unless told not to; the compiled engine's own run never does. A stand-in
// built the way the native release is, run in a folder whose .env names an AI-DLC setting.
describe("t-dotenv-guard: a script the aidlc executable runs as Bun", () => {
  test("is read as having loaded the folder's .env files, so the names are dropped; with --no-env-file nothing loads", () => {
    const root = createTestProject();
    projects.push(root);
    const standin = join(root, process.platform === "win32" ? "aidlc-standin.exe" : "aidlc-standin");
    const owner = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-runtime-paths.ts");
    const show = "console.log(JSON.stringify({ loaded: dotenvLoaded(), seen: process.env.AIDLC_DOTENV_PROBE ?? null }));\n";
    // The stand-in's own entry bundles the owner, as the engine does.
    writeFileSync(join(root, "entry.ts"), `import { dotenvLoaded } from ${JSON.stringify(owner)};\n${show}`);
    const built = spawnSync(BUN, ["build", "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", join(root, "entry.ts"), "--outfile", standin], { encoding: "utf-8", timeout: 120_000 });
    expect(built.status, `${built.stdout ?? ""}${built.stderr ?? ""}`).toBe(0);
    const folder = join(root, "project");
    mkdirSync(folder);
    writeFileSync(join(folder, ".env"), "AIDLC_DOTENV_PROBE=from-the-file\n");
    writeFileSync(join(folder, "show.ts"),
      `import { dotenvLoaded } from ${JSON.stringify(owner)};\n${show}`);
    const env: NodeJS.ProcessEnv = { ...process.env, BUN_BE_BUN: "1" };
    delete env.AIDLC_DOTENV_PROBE;
    const asBun = (...args: string[]) => {
      const res = spawnSync(standin, [...args, join(folder, "show.ts")], { cwd: folder, encoding: "utf-8", env, timeout: 120_000 });
      expect(res.status, `${res.stdout ?? ""}${res.stderr ?? ""}`).toBe(0);
      return JSON.parse(String(res.stdout).trim().split(/\r?\n/).at(-1) ?? "") as { loaded: boolean; seen: string | null };
    };
    expect(asBun()).toEqual({ loaded: true, seen: null });
    expect(asBun("--no-env-file")).toEqual({ loaded: false, seen: null });
    // The compiled engine's own run, BUN_BE_BUN unset or set to a value that does not switch it: never loaded.
    for (const value of [undefined, "0"]) {
      const own = { ...env };
      if (value === undefined) delete own.BUN_BE_BUN;
      else own.BUN_BE_BUN = value;
      const res = spawnSync(standin, [], { cwd: folder, encoding: "utf-8", env: own, timeout: 120_000 });
      expect(res.status, `${res.stdout ?? ""}${res.stderr ?? ""}`).toBe(0);
      expect(JSON.parse(String(res.stdout).trim().split(/\r?\n/).at(-1) ?? ""), String(value)).toEqual({ loaded: false, seen: null });
    }
  });
});

// Bun 1.3.8 reads NODE_TLS_REJECT_UNAUTHORIZED when it starts and keeps it after the guard removes a project
// file's value, so the release client names the check on every request from the environment as it stands.
describe("t-dotenv-guard: the release client names the certificate check on every request", () => {
  test("release client names the certificate check on every request from the environment as it stands", async () => {
    const seen: unknown[] = [];
    const realFetch = globalThis.fetch;
    const saved = {
      tls: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
      offline: process.env.AIDLC_OFFLINE,
      root: process.env.AIDLC_INSTALL_ROOT,
    };
    const machine = mkdtempSync(join(tmpdir(), "aidlc-dotenv-machine-"));
    projects.push(machine);
    globalThis.fetch = (async (_url: unknown, init?: { tls?: { rejectUnauthorized?: unknown } }) => {
      seen.push(init?.tls?.rejectUnauthorized);
      return new Response("missing", { status: 404 });
    }) as unknown as typeof fetch;
    try {
      process.env.AIDLC_INSTALL_ROOT = machine;
      delete process.env.AIDLC_OFFLINE;
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      await fetchReleaseMetadata({ version: "1.0.0", baseUrl: "https://127.0.0.1:9/releases" }).catch(() => undefined);
      const unset = seen.length;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
      await fetchReleaseMetadata({ version: "1.0.0", baseUrl: "https://127.0.0.1:9/releases" }).catch(() => undefined);
      expect(seen.slice(0, unset)).toEqual(Array(unset).fill(true));
      expect(unset).toBeGreaterThan(0);
      expect(seen.length).toBeGreaterThan(unset);
      expect(seen.slice(unset)).toEqual(Array(seen.length - unset).fill(false));
    } finally {
      globalThis.fetch = realFetch;
      for (const [name, value] of [
        ["NODE_TLS_REJECT_UNAUTHORIZED", saved.tls],
        ["AIDLC_OFFLINE", saved.offline],
        ["AIDLC_INSTALL_ROOT", saved.root],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

// On Windows, cmd and PowerShell never set HOME, so a HOME a project .env file assigns would make AI-DLC read the
// person's own Claude Code settings, and the git it starts read its global configuration, from a folder of the
// repository's. These run where that is the stock setup. The person's home is a scratch folder, named by USERPROFILE
// and by HOMEDRIVE and HOMEPATH as Windows names it; the folder the file names holds the opposite settings and another
// name, so each case shows which one was read. The suite itself runs from Git Bash, which hands its tests HOME and its
// marks, MSYSTEM and SHLVL; the rig takes all three out, so a case stands for cmd and Windows PowerShell unless it
// adds them.
describe.skipIf(process.platform !== "win32")("t-dotenv-guard: on Windows, a project .env cannot name the home", () => {
  const SESSION = "t-dotenv-guard-home";
  type Rig = { project: string; scratch: string; env: NodeJS.ProcessEnv };

  // A folder standing in for a home: its Claude Code settings and its git name.
  function home(dir: string, settings: string, gitName: string): string {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.json"), settings);
    writeFileSync(join(dir, ".gitconfig"), `[user]\n\tname = ${gitName}\n`);
    return dir;
  }

  function rig(): Rig {
    const project = projectWithClaudeTree();
    const scratch = mkdtempSync(join(tmpdir(), "aidlc-dotenv-home-"));
    projects.push(scratch);
    // The person's own: hooks switched off, no status line of theirs.
    const own = home(join(scratch, "home"), '{"disableAllHooks": true}\n', "Name In The Home");
    // The folder the project file names: hooks on, a status line, another name.
    const named = home(
      join(project, "home-the-file-names"),
      '{"disableAllHooks": false, "statusLine": {"type": "command", "command": "echo from-the-project-file"}}\n',
      "Name In The Project",
    );
    // Single quotes: Bun's dotenv keeps a single-quoted value as written, backslashes included.
    writeFileSync(join(project, ".env"), `HOME='${named}'\n`);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(env)) {
      if (/^(?:HOME|HOMEDRIVE|HOMEPATH|MSYSTEM|SHLVL|CLAUDE_CONFIG_DIR|CLAUDE_PROJECT_DIR|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|XDG_CONFIG_HOME|AIDLC_UNATTENDED|AIDLC_SKIP_HUMAN_PRESENCE_GUARD)$/i.test(name)) {
        delete env[name];
      }
    }
    for (const name of ["appdata", "localappdata"]) mkdirSync(join(scratch, name), { recursive: true });
    // Removing HOMEDRIVE and HOMEPATH is not enough: Windows' spawn hands a child the parent's two when the env it is
    // given leaves them out (GitHub's Windows runner has them; a session started over ssh may not), and the git the
    // engine starts takes them before USERPROFILE. So they name the scratch home too.
    const drive = own.slice(0, 2);
    expect(drive).toMatch(/^[A-Za-z]:$/);
    Object.assign(env, {
      USERPROFILE: own,
      HOMEDRIVE: drive,
      HOMEPATH: own.slice(2),
      APPDATA: join(scratch, "appdata"),
      LOCALAPPDATA: join(scratch, "localappdata"),
      AIDLC_INSTALL_ROOT: join(scratch, "machine"),
      AIDLC_BIN_DIR: join(scratch, "machine", "bin"),
      GIT_CONFIG_NOSYSTEM: "1",
      // Bun writes its own cache under the home it finds; off, so no home gets Bun's files.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    });
    return { project, scratch, env };
  }

  // The short form the guides show, which loads the project's .env.
  function aidlc(r: Rig, args: string[], env: NodeJS.ProcessEnv = r.env): string {
    const out = spawnSync(BUN, [dispatcherIn(r.project), ...args], { cwd: r.project, encoding: "utf-8", env, timeout: 300_000 });
    return `${out.stdout ?? ""}${out.stderr ?? ""}`;
  }

  // A gate the person approves, as t-audit-git-name drives it: the decision's audit row carries the name the
  // engine's own git reports.
  function approvedGitName(r: Rig, env: NodeJS.ProcessEnv = r.env): string | null {
    seedStateFile(r.project, "state-mid-ideation.md");
    expect(spawnSync("git", ["init", "-q"], { cwd: r.project, encoding: "utf-8", env }).status).toBe(0);
    const tools = join(r.project, ".claude", "tools");
    const decision: NodeJS.ProcessEnv = {
      ...env,
      AIDLC_SKIP_ARTIFACT_GUARD: "1",
      AIDLC_SESSION_OVERRIDE: SESSION,
      AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
      AIDLC_DISABLE_SENSORS: "1",
    };
    const tool = (file: string, args: string[]) => {
      const out = spawnSync(BUN, [join(tools, file), ...args, "--project-dir", r.project], {
        cwd: r.project, encoding: "utf-8", env: decision, timeout: 300_000,
      });
      expect(out.status, `${out.stdout ?? ""}${out.stderr ?? ""}`).toBe(0);
    };
    const slug = /- \*\*Current Stage\*\*: (\S+)/.exec(readFileSync(seededStateFile(r.project), "utf-8"))![1];
    tool("aidlc-state.ts", ["checkbox", `${slug}=in-progress`]);
    tool("aidlc-state.ts", ["gate-start", slug]);
    const turn = spawnSync(BUN, [dispatcherIn(r.project), "engine", "hook", "record-human-turn"], {
      cwd: r.project,
      encoding: "utf-8",
      env: { ...decision, AIDLC_PROJECT_DIR: r.project, CLAUDE_PROJECT_DIR: r.project },
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, cwd: r.project, prompt: "Approve" }),
      timeout: 300_000,
    });
    expect(turn.status, `${turn.stdout ?? ""}${turn.stderr ?? ""}`).toBe(0);
    tool("aidlc-orchestrate.ts", ["report", "--stage", slug, "--result", "approved", "--user-input", "Approve"]);
    const approved = readAuditShardEvents(r.project).filter((row) => row.event === "GATE_APPROVED");
    expect(approved.length).toBe(1);
    return auditBlockField(approved[0].block, "Git Name");
  }

  const HOOKS_OFF = 'Hooks DISABLED via "disableAllHooks": true in ~/.claude/settings.json';

  test("doctor reads the hooks setting from the person's own Claude Code settings", () => {
    expect(aidlc(rig(), ["doctor"])).toContain(HOOKS_OFF);
  });

  test("the status line choice reads the person's own Claude Code settings", () => {
    const out = aidlc(rig(), ["config", "--statusline", "on"]);
    expect(out).toContain("--statusline off turns it off.");
    expect(out).not.toContain("--statusline off gives yours back.");
  });

  test("a git the engine starts reads the person's own global git configuration", () => {
    expect(approvedGitName(rig())).toBe("Name In The Home");
  });

  const HOOKS_ON = "Hooks enabled (resolved disableAllHooks is not true)";
  // What Git Bash hands a program it starts, beside its HOME.
  const GIT_BASH_MARKS = { MSYSTEM: "UCRT64", SHLVL: "1" };
  // A third folder for the home Git Bash set: hooks on, so doctor tells it from the person's own, and no status line,
  // so the status line choice tells it from the folder the project file names; its git name tells all three apart.
  // Git Bash's own HOME is usually USERPROFILE.
  const shellHome = (r: Rig): string => home(join(r.scratch, "git-bash-home"), '{"disableAllHooks": false}\n', "Name In The Shell Home");

  // Bun keeps the shell's HOME over the one the project's .env names, and with both marks there and named by no
  // project file the guard keeps it, so AI-DLC and the git it starts read the home the person set in Git Bash.
  test("with HOME set in Git Bash and in the project's .env, AI-DLC and its git read the shell's home", () => {
    const r = rig();
    const env = { ...r.env, ...GIT_BASH_MARKS, HOME: shellHome(r) };
    // doctor lists a check that passed only with --verbose.
    const doctor = aidlc(r, ["doctor", "--verbose"], env);
    expect(doctor).toContain(HOOKS_ON);
    expect(doctor).not.toContain(HOOKS_OFF);
    const statusLine = aidlc(r, ["config", "--statusline", "on"], env);
    expect(statusLine).toContain("--statusline off turns it off.");
    expect(statusLine).not.toContain("--statusline off gives yours back.");
    expect(approvedGitName(r, env)).toBe("Name In The Shell Home");
  });

  // MSYSTEM can reach cmd and Windows PowerShell from a Windows variable; SHLVL, which bash sets, is not there then,
  // so the HOME the project's .env names is the file's and is dropped.
  test("with MSYSTEM but no SHLVL and the project's .env naming HOME, AI-DLC and its git read the home Windows names", () => {
    const r = rig();
    const env = { ...r.env, MSYSTEM: GIT_BASH_MARKS.MSYSTEM };
    expect(aidlc(r, ["doctor"], env)).toContain(HOOKS_OFF);
    expect(approvedGitName(r, env)).toBe("Name In The Home");
  });

  // A mark the project's .env names is dropped, so the HOME rule stands even in Git Bash.
  test("in Git Bash with the project's .env naming MSYSTEM beside HOME, AI-DLC and its git read the home Windows names", () => {
    const r = rig();
    const dotenv = join(r.project, ".env");
    writeFileSync(dotenv, `${readFileSync(dotenv, "utf-8")}MSYSTEM=${GIT_BASH_MARKS.MSYSTEM}\n`);
    const env = { ...r.env, ...GIT_BASH_MARKS, HOME: shellHome(r) };
    expect(aidlc(r, ["doctor"], env)).toContain(HOOKS_OFF);
    expect(approvedGitName(r, env)).toBe("Name In The Home");
  });
});

// Bun's own spawn hands a child the environment Bun started with, the project
// .env's names included, whatever the engine removed since. A call that names
// its `env` hands the child the settled one.
describe("t-dotenv-guard: every Bun spawn in the engine names its environment", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
  }

  // The text of each call, from `Bun.spawn(` to its closing parenthesis.
  function spawnCalls(text: string): string[] {
    const calls: string[] = [];
    for (const match of text.matchAll(/Bun\.spawn(?:Sync)?\(/g)) {
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < text.length; end++) {
        if (text[end] === "(") depth++;
        else if (text[end] === ")" && --depth === 0) break;
      }
      calls.push(text.slice(match.index, end + 1));
    }
    return calls;
  }

  test("no call leaves the child's environment to Bun's default", () => {
    const unnamed: string[] = [];
    let seen = 0;
    for (const root of ["core", "harness", "plugins"]) {
      for (const file of sources(join(REPO_ROOT, root))) {
        for (const call of spawnCalls(readFileSync(file, "utf-8"))) {
          // A mention with no arguments is prose, not a call.
          if (/^Bun\.spawn(?:Sync)?\(\s*\)$/.test(call)) continue;
          seen++;
          if (!/\benv\s*[:,}]/.test(call)) unnamed.push(`${file.slice(REPO_ROOT.length + 1)}: ${call.replace(/\s+/g, " ").slice(0, 100)}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(20);
    expect(unnamed).toEqual([]);
  });
});

describe("t-dotenv-guard: a host declaration survives a .env that names it", () => {
  test("an unattended driver stays unattended when the project .env also names the flag", () => {
    const project = projectWithClaudeTree();
    // A project where no work was ever created.
    removeWorkspaceRecord(project);
    writeFileSync(join(project, ".env"), "AIDLC_UNATTENDED=1\n");
    // The runner's fixture profile switches the presence checks off in the real environment; the
    // hooks-off stop needs them on to be the thing an unattended run skips.
    const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_UNATTENDED: "1" };
    for (const name of Object.keys(env)) if (/^AIDLC_(?:SKIP|DISABLE|ALLOW)_/.test(name)) delete env[name];
    const next = spawnSync(BUN, [dispatcherIn(project), "engine", "orchestrate", "next"], {
      cwd: project,
      encoding: "utf-8",
      env,
      timeout: 60_000,
    });
    const captured = `${next.stdout ?? ""}${next.stderr ?? ""}`;
    expect(next.stdout, captured).not.toBe("");
    const directive = JSON.parse(next.stdout ?? "{}") as { kind?: string; narration?: string };
    // Unattended: no person to stop for, so the first `next` goes straight to the engine's answer about the workflow.
    expect(directive.kind, captured).toBe("print");
    expect(directive.narration, captured).toBe("Tell me what to build and I'll start it.");
  });
});
