// Token-free calibration of the public driver commands, using real native PTYs.
import { setDefaultTimeout, afterAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bunSessionPaths, createBunBackend } from "../harness/tui-bun-backend.ts";
import { publishSupervisorStop } from "../harness/tui-bun-process.ts";
import { TUI_TEST_FIXTURE_MARKER } from "../harness/tui-drive.ts";
import { acquireNativeLock, getNativeProcessIdentity } from "../harness/tui-process-identity.ts";
import { ensurePrivateRoot, privateDirectoryIdentity, publishTuiRecord, readPrivateRecord } from "../harness/tui-record-file.ts";
import { physicalTuiText, type TuiSnapshot } from "../harness/tui-screen.ts";
import {
  LIVE_CLEANUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS,
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const PROGRAM_BACKSTOP_MS = NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS;

const supported = process.platform === "linux" || process.platform === "win32" || process.platform === "darwin";
const scratch = mkdtempSync(join(tmpdir(), "aidlc-tui-native-calibration-"));
const root = join(scratch, "private");
ensurePrivateRoot(root);
const driver = join(import.meta.dir, "../harness/tui-drive.ts");
const target = join(root, "terminal target.ts");
const env = { ...process.env, AIDLC_TUI_BACKEND: "bun", AIDLC_TUI_BUN_ROOT: root };
const sessions = new Set<string>();
writeFileSync(target, `
const label = process.argv[2];
if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.TERM !== "xterm-256color") process.exit(42);
process.stdin.setRawMode(true);
let input = Buffer.alloc(0);
function paint() {
  process.stdout._refreshSize?.();
  const cols = process.stdout.columns, rows = process.stdout.rows;
  process.stdout.write("\\x1b[2J\\x1b[HREADY " + label + " 界✓\\r\\n" +
    "INPUT " + input.toString("hex") + "\\r\\nSIZE " + cols + "x" + rows +
    "\\x1b[" + rows + ";1H\\x1b[32mSTATUS " + label + "\\x1b[0m");
}
process.stdin.on("data", (data) => {
  if (data.equals(Buffer.from("Q"))) {
    process.stdout.write("\\x1b[2J\\x1b[HFINAL " + label + " 界✓");
    process.exit(7);
  }
  input = Buffer.concat([input, data]); paint();
});
process.stdout.on("resize", paint);
process.stdout.write("\\x1b[?2004h");
paint();
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);

type Run = { code: number; stdout: string; stderr: string };
async function drive(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  const child = Bun.spawn([process.execPath, driver, ...args], {
    env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe",
    timeout: args[0] === "kill" || args[0] === "wait-dead"
      ? NATIVE_FIXTURE_SETUP_TIMEOUT_MS
      : remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function ok(args: string[]): Promise<string> {
  const result = await drive(args);
  if (result.code !== 0) throw new Error(`${args[0]} failed (${result.code}): ${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

async function start(label: string = randomUUID(), session = `native-${randomUUID()}`): Promise<string> {
  sessions.add(session);
  await ok(["start", "--session", session, "--cwd", root, "--width", "80", "--height", "16",
    "--", process.execPath, target, label]);
  await ok(["wait", "--session", session, "--pattern", `READY ${label}`, "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
  return session;
}

async function stop(session: string): Promise<void> {
  await ok(["kill", "--session", session]);
  await ok(["wait-dead", "--session", session, "--timeout-ms", String(NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS)]);
  sessions.delete(session);
}

async function frame(session: string): Promise<TuiSnapshot> {
  return JSON.parse(await ok(["capture", "--session", session, "--json"])) as TuiSnapshot;
}

async function inputMatches(session: string, hex: string): Promise<void> {
  await ok(["wait", "--session", session, "--pattern", `INPUT ${hex}`, "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
}

function record(session: string) {
  return JSON.parse(readFileSync(bunSessionPaths(session, env).record, "utf8"));
}

async function request(session: string, body: string, options: {
  allowReset?: boolean;
  label?: string;
  openSocket?: () => Socket;
} = {}): Promise<string> {
  return new Promise((accept, reject) => {
    const socket = options.openSocket?.() ?? connect(record(session).endpoint);
    let response = "";
    let offset = 0;
    let completedWrites = 0;
    let settled = false;
    let fragmentTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(fragmentTimer);
      socket.destroy();
      if (error) reject(error);
      else accept(response);
    };
    const deadline = setTimeout(() => finish(new Error(
      `probe IPC timed out (${options.label ?? "request"}; sent=${offset}/${body.length}; ` +
      `completedWrites=${completedWrites}; received=${response.length}; readableEnded=${socket.readableEnded})`,
    )), remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS));
    const onError = (error: NodeJS.ErrnoException) => {
      // The daemon refuses by closing without a reply; a write racing that close
      // reports ECONNRESET or EPIPE on Linux and can report ENOTCONN on macOS.
      if (options.allowReset && response === "" && ["ECONNRESET", "EPIPE", "ENOTCONN"].includes(error.code ?? "")) finish();
      else finish(error);
    };
    socket.setEncoding("utf8");
    socket.on("error", onError);
    socket.on("data", (data) => {
      response += data;
      // The protocol completes a reply at its newline, independently of socket teardown.
      if (response.includes("\n")) finish();
    });
    const receiveClosed = () => finish(
      options.allowReset && response === ""
        ? undefined
        : new Error(`probe IPC closed before a complete reply (${options.label ?? "request"})`),
    );
    // A rejecting peer can send EOF while our final fragment's write callback
    // is still pending. Waiting for local writable teardown can then time out.
    socket.on("end", receiveClosed);
    socket.on("close", receiveClosed);
    socket.on("connect", () => {
      const size = Math.max(1, Math.min(Math.floor(body.length / 2), 16 * 1024));
      const writeFragment = () => {
        if (settled) return;
        const fragment = body.slice(offset, offset + size);
        offset += fragment.length;
        // Bound queued output so a peer rejecting a large request can close promptly.
        socket.write(fragment, (error) => {
          completedWrites++;
          if (error) onError(error);
          else if (!settled && offset < body.length) fragmentTimer = setTimeout(writeFragment, 10);
        });
      };
      writeFragment();
    });
  });
}

afterAll(async () => {
  // Retain records and the fixture when cleanup fails; they are the evidence.
  const cleanup = await Promise.allSettled([...sessions].map(stop));
  const failed = cleanup.filter((result) => result.status === "rejected");
  if (failed.length) throw new Error(`native calibration cleanup failed; inspect ${root}: ${JSON.stringify(failed)}`);
  rmSync(scratch, { recursive: true, force: true });
}, LIVE_CLEANUP_TIMEOUT_MS);

describe("native IPC probe completion", () => {
  for (const allowReset of [true, false]) {
    test(`peer EOF settles a pending write for ${allowReset ? "oversized rejection" : "incomplete reply"}`, async () => {
      let pendingWrite = false;
      let closed = false;
      class EofSocket extends EventEmitter {
        readableEnded = false;
        setEncoding() { return this; }
        write(_fragment: string, _callback: unknown) {
          pendingWrite = true;
          // Model peer EOF while the final local write callback cannot
          // complete. Receiving EOF must settle independently of that callback.
          queueMicrotask(() => { this.readableEnded = true; this.emit("end"); });
          return false;
        }
        destroy() { closed = true; this.emit("close"); return this; }
      }
      const socket = new EofSocket();
      const result = request("synthetic-peer", "x".repeat(300_000), {
        allowReset, label: "pending-write EOF",
        openSocket: () => {
          queueMicrotask(() => socket.emit("connect"));
          return socket as unknown as Socket;
        },
      });
      if (allowReset) expect(await result).toBe("");
      else await expect(result).rejects.toThrow("closed before a complete reply");
      expect(pendingWrite).toBe(true);
      expect(closed).toBe(true);
    }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  }
});

describe.skipIf(!supported)("native launch namespace security", () => {
  test("an explicit root symlink/junction is refused without touching its target", async () => {
    const temp = mkdtempSync(join(root, "linked-root-"));
    const destination = join(temp, "destination");
    ensurePrivateRoot(destination);
    const alias = join(temp, "alias");
    symlinkSync(destination, alias, process.platform === "win32" ? "junction" : "dir");
    const result = await drive(["start", "--session", "refuse-linked-root", "--cwd", root,
      "--", process.execPath, "-e", "process.exit(0)"], { AIDLC_TUI_BUN_ROOT: alias });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("symlink/reparse");
    expect(readdirSync(destination)).toEqual([]);
  });

  for (const replaced of ["session", "parent"]) {
    test(`daemon refuses a replaced ${replaced} before PTY/supervisor creation`, async () => {
      const privateRoot = join(root, `replacement-${randomUUID()}`);
      ensurePrivateRoot(privateRoot);
      const childEnv = { ...env, AIDLC_TUI_BUN_ROOT: privateRoot };
      const session = `replaced-${randomUUID()}`;
      const paths = bunSessionPaths(session, childEnv);
      ensurePrivateRoot(paths.directory);
      const directoryIdentity = privateDirectoryIdentity(paths.directory);
      const marker = join(root, `${session}-executed`);
      const record = {
        schema: 1, backend: "bun", session, token: randomUUID(), generation: randomUUID(), endpoint: paths.endpoint,
        rootIdentity: privateDirectoryIdentity(privateRoot), directoryIdentity,
        phase: "starting", cwd: root, fixtureCwd: null, width: 80, height: 16,
        command: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`],
      };
      publishTuiRecord(paths.record, record, directoryIdentity);
      renameSync(replaced === "parent" ? privateRoot : paths.directory,
        `${replaced === "parent" ? privateRoot : paths.directory}-old`);
      if (replaced === "parent") ensurePrivateRoot(privateRoot);
      ensurePrivateRoot(paths.directory);
      publishTuiRecord(paths.record, record, privateDirectoryIdentity(paths.directory));
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../harness/tui-bun-backend.ts"), "--daemon", paths.directory, record.generation], {
        env: childEnv, stdout: "pipe", stderr: "pipe", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code).not.toBe(0);
      expect(stderr).toContain("directory identity mismatch");
      expect(existsSync(paths.status)).toBe(false);
      expect(existsSync(join(paths.directory, "supervisor-config.json"))).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(JSON.parse(readFileSync(paths.record, "utf8"))).toMatchObject({ phase: "error", cleanupComplete: true });
    });
  }

});

describe.skipIf(!supported)("native record publication races", () => {
  function fixture() {
    const parent = join(root, `record-race-${randomUUID()}`);
    const directory = join(parent, "session");
    ensurePrivateRoot(parent);
    ensurePrivateRoot(directory);
    const directoryIdentity = privateDirectoryIdentity(directory);
    const file = join(directory, "session.json");
    const value = { directoryIdentity, token: randomUUID(), phase: "starting" };
    publishTuiRecord(file, value, directoryIdentity);
    return { parent, directory, directoryIdentity, file, value };
  }

  test("a reader retries atomic publications and returns only a fully validated record", () => {
    const f = fixture();
    const open = fs.openSync;
    let attempts = 0;
    const hook = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (String(path) === f.file && ++attempts <= 2) {
        publishTuiRecord(f.file, { ...f.value, phase: `update-${attempts}` }, f.directoryIdentity);
      }
      return open(path, flags, mode);
    });
    try {
      expect(readPrivateRecord<typeof f.value>(f.directory, f.file)).toEqual({ ...f.value, phase: "update-2" });
      expect(attempts).toBe(3);
    } finally { hook.mockRestore(); }
  });

  test("continuous replacement is bounded and closes every discarded descriptor", () => {
    const f = fixture();
    const open = fs.openSync;
    const close = fs.closeSync;
    const pending = new Set<number>();
    let attempts = 0;
    const opener = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      const reading = String(path) === f.file;
      if (reading) publishTuiRecord(f.file, { ...f.value, update: ++attempts }, f.directoryIdentity);
      const fd = open(path, flags, mode);
      if (reading) pending.add(fd);
      return fd;
    });
    const closer = spyOn(fs, "closeSync").mockImplementation((fd) => {
      close(fd);
      pending.delete(fd);
    });
    try {
      expect(() => readPrivateRecord(f.directory, f.file)).toThrow("record identity changed while opening");
      expect(attempts).toBe(3);
      expect(pending.size).toBe(0);
    } finally { opener.mockRestore(); closer.mockRestore(); }
  });

  for (const replaced of ["session", "parent"]) {
    test(`a retry cannot adopt a replaced ${replaced} directory`, () => {
      const f = fixture();
      const open = fs.openSync;
      let attempts = 0;
      const hook = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
        if (String(path) === f.file && ++attempts === 1) {
          const moved = replaced === "parent" ? f.parent : f.directory;
          renameSync(moved, `${moved}-old`);
          if (replaced === "parent") ensurePrivateRoot(f.parent);
          ensurePrivateRoot(f.directory);
          const replacement = privateDirectoryIdentity(f.directory);
          publishTuiRecord(f.file, { ...f.value, directoryIdentity: replacement }, replacement);
        }
        return open(path, flags, mode);
      });
      try {
        expect(() => readPrivateRecord(f.directory, f.file)).toThrow("directory identity mismatch");
        expect(attempts).toBe(1);
      } finally { hook.mockRestore(); }
    });
  }

  test("a replacement still needs the pinned directory identity in its content", () => {
    const f = fixture();
    const open = fs.openSync;
    let attempts = 0;
    const hook = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (String(path) === f.file && ++attempts === 1) {
        publishTuiRecord(f.file, { ...f.value, directoryIdentity: { dev: "other", ino: "other" } }, f.directoryIdentity);
      }
      return open(path, flags, mode);
    });
    try {
      expect(() => readPrivateRecord(f.directory, f.file)).toThrow("directory identity mismatch");
      expect(attempts).toBe(2);
    } finally { hook.mockRestore(); }
  });

  test("open failures propagate immediately without retrying or consuming record content", () => {
    const f = fixture();
    const open = fs.openSync;
    const failure = Object.assign(new Error("record access denied"), { code: "EACCES" });
    let attempts = 0;
    const hook = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (String(path) === f.file) { attempts++; throw failure; }
      return open(path, flags, mode);
    });
    try {
      expect(() => readPrivateRecord(f.directory, f.file)).toThrow(failure);
      expect(attempts).toBe(1);
    } finally { hook.mockRestore(); }
  });
});

describe.skipIf(!supported)("native Bun terminal driver commands", () => {
  test("wrap-spanning wait patterns keep logical compatibility and both views share one snapshot", async () => {
    const session = `wrapped-${randomUUID()}`;
    const program = join(root, `${session}.ts`);
    writeFileSync(program, `
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("\\x1b[2J\\x1b[Habcdefghijklmnop");
process.stdin.on("data", () => process.stdout.write("\\x1b[2J\\x1b[Hqrstuvwxyzabcdef"));
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
    sessions.add(session);
    const previousRoot = process.env.AIDLC_TUI_BUN_ROOT;
    try {
      await ok(["start", "--session", session, "--cwd", root, "--width", "12", "--height", "8",
        "--", process.execPath, program]);
      await ok(["wait", "--session", session, "--pattern", "abcdefghijklmnop", "--stable-ms", "100", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      await ok(["wait", "--session", session, "--pattern", "\\nmnop", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      await ok(["startup", "--session", session, "--ready-pattern", "abcdefghijklmnop", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      await ok(["wait", "--session", session, "--pattern", "abcdefghijklmnop", "--view", "logical", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      await ok(["wait", "--session", session, "--pattern", "\\nmnop", "--view", "physical", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      const wrongView = await drive(["wait", "--session", session, "--pattern", "abcdefghijklmnop",
        "--view", "physical", "--stable-ms", "0", "--timeout-ms", "250"]);
      expect(wrongView.code).toBe(1);
      expect(wrongView.stderr).toContain("timed out");
      const wrongLogicalView = await drive(["wait", "--session", session, "--pattern", "\\nmnop",
        "--view", "logical", "--stable-ms", "0", "--timeout-ms", "250"]);
      expect(wrongLogicalView.code).toBe(1);
      const notEmpty = await drive(["startup", "--session", session, "--ready-pattern", "^$", "--timeout-ms", "250"]);
      expect(notEmpty.code).toBe(1);
      const invalid = await drive(["wait", "--session", session, "--pattern", "abc", "--view", "unknown"]);
      expect(invalid.code).toBe(2);
      expect(invalid.stderr).toContain("--view requires");
      const first = await frame(session);
      expect(first.text).toBe("abcdefghijklmnop");
      expect(physicalTuiText(first)).toBe("abcdefghijkl\nmnop");
      await ok(["send", "--session", session, "--keys", "x", "--literal", "--no-enter"]);
      await ok(["wait", "--session", session, "--pattern", "qrstuvwxyzabcdef", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      const second = await frame(session);
      // The transport can deliver a different real frame on each call. A
      // physical read followed by a logical read would mix these observations.
      let reads = 0;
      process.env.AIDLC_TUI_BUN_ROOT = root;
      const backend = createBunBackend({ fixtureCwd: () => null }, async (_owner, method) => {
        expect(method).toBe("capture");
        return reads++ === 0 ? first : second;
      });
      expect(await backend.captureViews(session)).toEqual({
        physical: physicalTuiText(first), logical: first.text,
      });
      expect(reads).toBe(1);
    } finally {
      if (previousRoot === undefined) delete process.env.AIDLC_TUI_BUN_ROOT;
      else process.env.AIDLC_TUI_BUN_ROOT = previousRoot;
      if (sessions.has(session)) await stop(session);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("physical repaint rows drive wait, startup and approval while public logical capture stays compatible", async () => {
    const session = `physical-${randomUUID()}`;
    const approved = join(root, `${session}-approved`);
    const unexpected = join(root, `${session}-unexpected`);
    const trace = join(process.env.AIDLC_TEST_LOG_DIR ?? root, `${session}.ndjson`);
    const program = join(root, `${session}.ts`);
    // The labels are from a retained Windows approval frame.
    // Initial wrapping + cursor-addressed row replacement creates real stale
    // wrap metadata in the emulator; no internal xterm properties are assigned.
    writeFileSync(program, `
import { writeFileSync } from "node:fs";
process.stdin.setRawMode(true);
process.stdin.resume();
const esc = String.fromCharCode(27);
let state = "stale";
const stale = ["Earlier output mentioned ❯ 1. Approve", "Enter to select · old footer", "GRID_READY"];
const menu = ["─".repeat(120), " ☐ Approve RE", "",
  "│ The code knowledge base is ready. Approve it and continue to Requirements Analysis, or request changes?", "",
  "❯ 1. Approve", "     Accept the knowledge base and continue to Requirements Analysis.",
  "  2. Request Changes", "  3. Type something.", "  4. Chat about this",
  "Enter to select · ↑/↓ to navigate · Esc to cancel"];
function paint(rows) {
  for (let row=0; row<14; row++) process.stdout.write(esc+"["+(row+1)+";1H"+(rows[row]??"").padEnd(120));
}
process.stdout.write("old wrapped output ".repeat(90));
paint(stale);
process.stdin.on("data", bytes => {
  for (const byte of bytes) {
    if (byte === 112 || byte === 114) { state="menu"; paint(menu); }
    else if (byte === 115) { state="stale"; paint(stale); }
    else if (byte === 13 && state === "menu") {
      state="accepted";
      writeFileSync(${JSON.stringify(approved)}, "menu:Enter");
      paint(["Current result", "MENU_ACCEPTED"]);
    } else {
      writeFileSync(${JSON.stringify(unexpected)}, state+":"+byte);
    }
  }
});
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
    sessions.add(session);
    let answering: Promise<Run> | undefined;
    try {
      await ok(["start", "--session", session, "--cwd", root, "--width", "120", "--height", "14",
        "--", process.execPath, program]);
      await ok(["startup", "--session", session, "--ready-pattern", "\\nGRID_READY", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      await ok(["send", "--session", session, "--keys", "p", "--literal", "--no-enter"]);
      await ok(["wait", "--session", session, "--pattern", "\\n❯ 1\\. Approve", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      const snapshot = await frame(session);
      expect(await ok(["capture", "--session", session])).toBe(snapshot.text);
      expect(await ok(["capture", "--session", session, "--physical"])).toBe(physicalTuiText(snapshot));
      expect(await ok(["capture", "--session", session, "--ansi"])).toBe(snapshot.ansi);
      expect(physicalTuiText(snapshot)).toContain("\n❯ 1. Approve\n");
      const conflicting = await drive(["capture", "--session", session, "--physical", "--json"]);
      expect(conflicting.code).not.toBe(0);
      expect(conflicting.stderr).toContain("--physical selects plain text");
      await ok(["send", "--session", session, "--keys", "s", "--literal", "--no-enter"]);
      await ok(["wait", "--session", session, "--pattern", "\\nGRID_READY", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      answering = drive(["answer-gate", "--session", session, "--project-dir", root,
        "--until-file", approved, "--overall-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS), "--per-gate-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)], {
        AIDLC_TUI_TRACE_FILE: trace,
      });
      // Observe a real poll of the stale screen before allowing the live menu.
      const deadline = Date.now() + remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)!;
      let observedStale = false;
      while (Date.now() < deadline && !observedStale) {
        if (existsSync(trace)) {
          observedStale = readFileSync(trace, "utf8").split("\n").filter(Boolean).some((line) => {
            const event = JSON.parse(line);
            return event.event === "answer_gate_poll" && event.hasMenu === false &&
              event.screen.includes("Earlier output mentioned ❯ 1. Approve");
          });
        }
        if (!observedStale) await Bun.sleep(20);
      }
      expect(observedStale).toBe(true);
      expect(existsSync(approved)).toBe(false);
      expect(existsSync(unexpected)).toBe(false);
      await ok(["send", "--session", session, "--keys", "r", "--literal", "--no-enter"]);
      const result = await answering;
      expect(result.code, result.stderr).toBe(0);
      expect(readFileSync(approved, "utf8")).toBe("menu:Enter");
      expect(existsSync(unexpected)).toBe(false);
      await ok(["wait", "--session", session, "--pattern", "\\nMENU_ACCEPTED", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      await stop(session);
      const final = await frame(session);
      expect(await ok(["capture", "--session", session])).toBe(final.text);
      expect(await ok(["capture", "--session", session, "--physical"])).toBe(physicalTuiText(final));
      expect(physicalTuiText(final)).not.toContain("Request Changes");
    } finally {
      if (sessions.has(session)) await stop(session);
      await answering;
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an answered menu that repaints slowly or partially is not answered again", async () => {
    // A loaded Windows host repainted one row of the answered menu after the gate's
    // settle, so the gate answered it twice. Each program takes longer than the
    // settle to handle an answer's final key, then repaints only the first row,
    // leaving the menu below it on screen, before or after it writes the signal. A
    // compound answer's first key (Space ticks a box, Down moves the caret) repaints
    // at once. A step with no repaint and no finish is a lost key: the program reads
    // and ignores it. The approval gate pauses mid-paint, when its caret sits above
    // the previous menu's footer on Windows.
    type Step = { key: string; rows?: [number, string][]; finish?: true };
    const footer = "Enter to select · ↑/↓ to navigate · Esc to cancel";
    const strip = "←  ☐ Areas  ☐ Approve RE  ✔ Submit  →";
    const approval = ["─".repeat(120), " ☐ Approve RE", "",
      "│ The code knowledge base is ready. Approve it and continue to Requirements Analysis, or request changes?", "",
      "❯ 1. Approve", "     Accept the knowledge base and continue to Requirements Analysis.",
      "  2. Request Changes", "  3. Type something.", "  4. Chat about this", footer];
    const areas = ["", "", "│ Which areas apply?", "", "❯ 1. [ ] Storage", "     Keep the data.", "  2. [ ] Network", footer];
    const prep = ["", "", "│ Which layout should the report use?", "", "❯ 1. Compact", "     One page.", "  2. Detailed", footer];
    const tick: [number, string][] = [[4, "❯ 1. [✔] Storage"]];
    const cases: {
      answer: string; menu: string[]; steps: Step[]; finish: "signal-first" | "repaint-first" | "approval";
      flags: string[]; expected: string; animateMs?: number;
    }[] = [
      { answer: "Enter, signal first", menu: approval, steps: [{ key: "\r", finish: true }], finish: "signal-first", flags: [], expected: "after 1 answer(s)" },
      { answer: "Enter", menu: approval, steps: [{ key: "\r", finish: true }], finish: "repaint-first", flags: [], expected: "after 1 answer(s)" },
      {
        answer: "Space then Right", menu: [strip, ...areas.slice(1)],
        steps: [{ key: " ", rows: tick }, { key: "\x1b[C", finish: true }], finish: "repaint-first", flags: [], expected: "after 1 answer(s)",
      },
      {
        answer: "Space then Enter", menu: areas,
        steps: [{ key: " ", rows: tick }, { key: "\r", finish: true }], finish: "repaint-first", flags: [], expected: "after 1 answer(s)",
      },
      {
        answer: "Down then Enter", menu: [strip, ...approval.slice(1)],
        steps: [{ key: "\x1b[B", rows: [[5, "  1. Approve"], [7, "❯ 2. Request Changes"]] }, { key: "\r", finish: true }],
        finish: "repaint-first", flags: ["--reject-first-gate"], expected: "after 1 answer(s)",
      },
      {
        answer: "Space, a lost Right, then Right", menu: [strip, ...areas.slice(1)],
        steps: [{ key: " ", rows: tick }, { key: "\x1b[C" }, { key: "\x1b[C", finish: true }],
        finish: "signal-first", flags: [], expected: "after 2 answer(s)",
      },
      {
        answer: "Space, a lost Enter, then Enter", menu: areas,
        steps: [{ key: " ", rows: tick }, { key: "\r" }, { key: "\r", finish: true }],
        finish: "signal-first", flags: [], expected: "after 2 answer(s)",
      },
      {
        answer: "Enter before an approval gate", menu: prep, steps: [{ key: "\r", finish: true }],
        finish: "approval", flags: ["--stop-at-approval-gate"], expected: "after 1 preparatory answer(s)",
      },
      {
        // Its footer changes every 100 ms past the settle cap; a key before it stops is unexpected.
        answer: "Enter once a changing menu holds still", menu: approval, steps: [{ key: "\r", finish: true }],
        finish: "signal-first", flags: [], expected: "after 1 answer(s)", animateMs: 6500,
      },
    ];
    for (const { answer, menu, steps, finish, flags, expected, animateMs = 0 } of cases) {
      const session = `repaint-${randomUUID()}`;
      const approved = join(root, `${session}-approved`);
      const unexpected = join(root, `${session}-unexpected`);
      const trace = join(process.env.AIDLC_TEST_LOG_DIR ?? root, `${session}.ndjson`);
      const program = join(root, `${session}.ts`);
      // Stopping at the approval gate ignores a terminator that is already met.
      if (finish === "approval") writeFileSync(approved, "preexisting");
      writeFileSync(program, `
import { writeFileSync } from "node:fs";
process.stdin.setRawMode(true);
process.stdin.resume();
const esc = String.fromCharCode(27);
const steps = ${JSON.stringify(steps)};
const put = (row, text) => process.stdout.write(esc+"["+(row+1)+";1H"+text.padEnd(120));
const paint = (rows, from = 0, to = 14) => { for (let row=from; row<to; row++) put(row, rows[row] ?? ""); };
const menu = ${JSON.stringify(menu)};
paint(menu);
let animating = ${animateMs} > 0;
if (animating) {
  const footer = menu.length - 1;
  let frame = 0;
  // Every frame is new: a repeating frame (such as zero trailing dots, which a
  // capture trims to the final footer) can read as settled on a slow host.
  const timer = setInterval(() => put(footer, menu[footer] + " #" + (++frame)), 100);
  setTimeout(() => { clearInterval(timer); animating = false; put(footer, menu[footer]); }, ${animateMs});
}
const signal = () => writeFileSync(${JSON.stringify(approved)}, "menu:Enter");
const repaint = () => put(0, "Current result");
const finish = ${JSON.stringify(finish)};
let input = "", step = 0;
process.stdin.on("data", bytes => {
  if (animating) {
    writeFileSync(${JSON.stringify(unexpected)}, "animating:"+JSON.stringify(String(bytes)));
    return;
  }
  input += String(bytes).replaceAll(esc+"O", esc+"[");
  while (input) {
    const next = steps[step];
    if (next !== undefined && input.startsWith(next.key)) {
      input = input.slice(next.key.length);
      step++;
      for (const [row, text] of next.rows ?? []) put(row, text);
      if (!next.finish) continue;
      if (finish === "signal-first") {
        setTimeout(() => { signal(); repaint(); }, 1500);
      } else {
        setTimeout(repaint, 1000);
        // The approval gate paints its caret, then its options and footer.
        const approval = ${JSON.stringify(approval)};
        setTimeout(finish === "approval" ? () => { paint(approval, 0, 7); setTimeout(() => paint(approval, 7), 300); } : signal, 2500);
      }
    } else if (next !== undefined && next.key.startsWith(input)) {
      break;
    } else {
      writeFileSync(${JSON.stringify(unexpected)}, step+":"+JSON.stringify(input));
      input = "";
    }
  }
});
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
      sessions.add(session);
      try {
        await ok(["start", "--session", session, "--cwd", root, "--width", "120", "--height", "14",
          "--", process.execPath, program]);
        await ok(["startup", "--session", session, "--ready-pattern", "\\n❯ 1\\. ", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
        const result = await drive(["answer-gate", "--session", session, "--project-dir", root, ...flags,
          "--until-file", approved, "--overall-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS), "--per-gate-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)], {
          AIDLC_TUI_TRACE_FILE: trace,
        });
        expect(result.code, `${answer}: ${result.stderr}`).toBe(0);
        expect(result.stdout, answer).toContain(expected);
        expect(existsSync(unexpected) ? `${answer}: ${readFileSync(unexpected, "utf8")}` : null).toBeNull();
        if (finish === "approval") {
          expect(readFileSync(approved, "utf8")).toBe("preexisting");
          expect(await ok(["capture", "--session", session, "--physical"])).toContain("\n❯ 1. Approve");
        } else {
          expect(readFileSync(approved, "utf8")).toBe("menu:Enter");
        }
      } finally {
        if (sessions.has(session)) await stop(session);
      }
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The person-turn check backs an answer the agent records quoting the
  // person's pick only with a turn that holds the pick's words (run
  // 38809298225 on Windows).
  test("a pick on a lone menu goes into the drive's record of the person's turns in its own words", async () => {
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-tui-")));
    writeFileSync(join(fixture, TUI_TEST_FIXTURE_MARKER), JSON.stringify({ cwd: fixture, ownerPid: process.pid }));
    const personTurns = { AIDLC_PERSON_TURNS_DIR: mkdtempSync(join(scratch, "person-turns-")) };
    const session = `lone-pick-${randomUUID()}`;
    const picked = join(root, `${session}-picked`);
    const program = join(root, `${session}.ts`);
    writeFileSync(program, `
import { writeFileSync } from "node:fs";
process.stdin.setRawMode(true);
process.stdin.resume();
const esc = String.fromCharCode(27);
const menu = ["─".repeat(120), " ☐ Answer mode", "", "│ How would you like to answer the questions?", "",
  "❯ 1. Guide me", "     I'll walk you through each question here.", "  2. Chat", "  3. Type something.",
  "Enter to select · ↑/↓ to navigate · Esc to cancel"];
for (let row=0; row<14; row++) process.stdout.write(esc+"["+(row+1)+";1H"+(menu[row]??"").padEnd(120));
process.stdin.on("data", bytes => {
  if (!bytes.includes(13)) return;
  process.stdout.write(esc+"[2J"+esc+"[HPICKED");
  writeFileSync(${JSON.stringify(picked)}, "Enter");
});
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
    sessions.add(session);
    try {
      const started = await drive(["start", "--session", session, "--cwd", fixture, "--width", "120", "--height", "14",
        "--", process.execPath, program], personTurns);
      expect(started.code, started.stderr).toBe(0);
      await ok(["startup", "--session", session, "--ready-pattern", "\\n❯ 1\\. ", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      const answered = await drive(["answer-gate", "--session", session, "--project-dir", fixture,
        "--until-file", picked, "--overall-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS), "--per-gate-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)], personTurns);
      expect(answered.code, answered.stderr).toBe(0);
      const folder = personTurns.AIDLC_PERSON_TURNS_DIR;
      const [ledger] = readdirSync(folder).filter((name) => name.startsWith("ledger-"));
      const lines = readFileSync(join(folder, ledger), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      expect(lines.filter((line) => line.kind === "turn")).toEqual([{ kind: "turn", words: "Guide me", cursor: [], selections: 1 }]);
    } finally {
      if (sessions.has(session)) await stop(session);
      rmSync(fixture, { recursive: true, force: true });
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Claude Code's skill asks a question with more choices than its question box
  // takes as a numbered list in the agent's own text, and the turn then ends at
  // an empty prompt with no menu. Each program shows the agent at work until the
  // gate has polled, then its last screen; the question program shows the agent
  // at work again for ten seconds after an answer, so the gate on a loaded host
  // still sees it, then the same list.
  test("a question asked as a numbered list at an idle prompt is answered once by its default choice's number, and a numbered summary is not", async () => {
    const rule = "\u2500".repeat(120);
    const prompt = [rule, "\u276f ", rule, "  \u23f5\u23f5 bypass permissions on (shift+tab to cycle)"];
    const working = ["\u23fa Writing the questions file.", "", "\u273b Charting\u2026 (3s \u00b7 esc to interrupt)", "", ...prompt];
    const question = ["\u23fa Which chart should the weekly report open with?", "",
      "  1. Bar chart", "  2. Line chart (Recommended)", "  3. Pie chart", "  4. Table only", "  5. Heat map", "",
      "  Reply with a number (or just tell me).", "", "\u273b Worked for 41s", "", ...prompt];
    const summary = ["\u23fa Update(report/notes.md)", "  \u23bf  Added 1 line", "      11  Which chart should it open with?",
      "      12  1. Bar chart", "      13 +2. Line chart", "", "\u23fa The report now has:", "",
      "  1. A bar chart", "  2. A table", "  3. A summary", "", "\u273b Worked for 41s", "", ...prompt];
    // An owned fixture sits in the temporary folder itself, as the lone pick's does; it holds only its marker.
    const fixture = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-tui-")));
    const marker = join(fixture, TUI_TEST_FIXTURE_MARKER);
    writeFileSync(marker, JSON.stringify({ cwd: fixture, ownerPid: process.pid }));
    const personTurns = { AIDLC_PERSON_TURNS_DIR: mkdtempSync(join(scratch, "person-turns-")) };
    const events = (trace: string): Record<string, unknown>[] => existsSync(trace)
      ? readFileSync(trace, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    // The question run is checked last, so a red on it comes after the other three have passed.
    const runs: { name: string; idle: string[]; cwd: string; flags: string[]; replies: string[] }[] = [
      { name: "a numbered summary", idle: summary, cwd: root, flags: [], replies: [] },
      { name: "a question before an approval stop", idle: question, cwd: root, flags: ["--stop-at-approval-gate"], replies: [] },
      { name: "a question before the gate to send back", idle: question, cwd: root, flags: ["--reject-first-gate"], replies: [] },
      { name: "a question", idle: question, cwd: fixture, flags: [], replies: ["2"] },
    ];
    // The case's own failure comes first: a fixture folder that cannot be removed after it must not replace it.
    let failure: unknown = null;
    try {
      const results = await Promise.all(runs.map(async ({ name, idle, cwd, flags }) => {
        const session = `numbered-${randomUUID()}`;
        const go = join(root, `${session}-go`);
        const replies = join(root, `${session}-replies`);
        const trace = join(process.env.AIDLC_TEST_LOG_DIR ?? root, `${session}.ndjson`);
        const program = join(root, `${session}.ts`);
        writeFileSync(program, `
import { appendFileSync, existsSync } from "node:fs";
process.stdin.setRawMode(true);
process.stdin.resume();
const esc = String.fromCharCode(27);
const paint = (rows) => process.stdout.write(esc + "[2J" + rows.map((row, at) => esc + "[" + (at + 1) + ";1H" + row).join(""));
const working = ${JSON.stringify(working)};
const idle = ${JSON.stringify(idle)};
paint(working);
const finish = () => existsSync(${JSON.stringify(go)}) ? paint(idle) : setTimeout(finish, 50);
finish();
let typed = "";
process.stdin.on("data", (bytes) => {
  for (const key of String(bytes)) {
    if (key !== "\\r") { typed += key; continue; }
    appendFileSync(${JSON.stringify(replies)}, typed + "\\n");
    typed = "";
    paint(working);
    setTimeout(() => paint(idle), 10000);
  }
});
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
        sessions.add(session);
        try {
          const started = await drive(["start", "--session", session, "--cwd", cwd, "--width", "120", "--height", "24",
            "--", process.execPath, program], personTurns);
          expect(started.code, `${name}: ${started.stderr}`).toBe(0);
          await ok(["wait", "--session", session, "--pattern", "Charting", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
          const answering = drive(["answer-gate", "--session", session, "--project-dir", cwd, ...flags,
            "--until-file", join(root, `${session}-never`), "--overall-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS),
            "--per-gate-timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)], { ...personTurns, AIDLC_TUI_TRACE_FILE: trace });
          // The screen of the gate's first poll row was captured before the go file is written, so the gate has
          // seen the agent at work.
          const deadline = Date.now() + remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS)!;
          while (!events(trace).some((event) => event.event === "answer_gate_poll") && Date.now() < deadline) await Bun.sleep(20);
          writeFileSync(go, "");
          const result = await answering;
          return {
            name, result, events: events(trace),
            replies: existsSync(replies) ? readFileSync(replies, "utf8").split("\n").filter(Boolean) : [],
          };
        } finally {
          if (sessions.has(session)) await stop(session);
        }
      }));
      for (const { name, result, events: rows, replies } of results) {
        const expected = runs.find((run) => run.name === name)!.replies;
        expect(result.code, `${name}: ${result.stdout}${result.stderr}`).toBe(1);
        expect(result.stderr, name).toContain("the agent ended its turn with no menu");
        expect(replies, name).toEqual(expected);
        const answers = rows.filter((row) => row.event === "answer_gate_action" && row.action === "numbered_question_default");
        expect(answers.map(({ choice, reply }) => ({ choice, reply })), name)
          .toEqual(expected.map((reply) => ({ choice: "Line chart (Recommended)", reply })));
      }
      const folder = personTurns.AIDLC_PERSON_TURNS_DIR;
      const [ledger] = readdirSync(folder).filter((entry) => entry.startsWith("ledger-"));
      const lines = readFileSync(join(folder, ledger), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      expect(lines.filter((line) => line.kind === "turn")).toEqual([{ kind: "turn", words: "2", cursor: [] }]);
    } catch (error) {
      failure = error;
    }
    try {
      rmSync(marker, { force: true });
      rmdirSync(fixture);
    } catch (error) {
      failure ??= error;
    }
    if (failure !== null) throw failure;
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro CLI 2.33.1 paints its V3 offer before the chat, with the caret on
  // "Switch to V3 and upgrade my configs"; the live Kiro files only wait.
  // After the answer the offer stays painted while Kiro starts its chat, whose
  // first screen (the trust-all-tools warning) takes a stray Enter as "No, exit".
  test("Kiro's V3 offer at launch is answered Remind me later before the wait matches", async () => {
    const session = `kiro-v3-${randomUUID()}`;
    const picked = join(root, `${session}-picked`);
    const unexpected = join(root, `${session}-unexpected`);
    const program = join(root, `${session}.ts`);
    writeFileSync(program, `
import { writeFileSync } from "node:fs";
process.stdin.setRawMode(true);
process.stdin.resume();
const esc = String.fromCharCode(27);
const options = ["Switch to V3 and upgrade my configs", "Remind me later", "Don't ask again"];
let caret = 0, answered = false;
const paint = () => process.stdout.write(esc+"[2J"+esc+"[H"+"You're using Kiro CLI V2. Switch to V3 today.\\r\\n"+
  "V3 adds workflows, cloud sessions, and specs. To try it in a new session, run kiro-cli --v3. Learn more: https://kiro.dev/docs/cli/v3/\\r\\n"+
  options.map((option, index) => (index === caret ? "❯ " : "  ")+option).join("\\r\\n"));
paint();
process.stdin.on("data", bytes => {
  const key = String(bytes).replaceAll(esc+"O", esc+"[");
  if (answered) writeFileSync(${JSON.stringify(unexpected)}, "after the answer:"+JSON.stringify(key));
  else if (key === esc+"[B" && caret < 2) { caret++; paint(); }
  else if (key === esc+"[A" && caret > 0) { caret--; paint(); }
  else if (key === "\\r") {
    answered = true;
    writeFileSync(${JSON.stringify(picked)}, options[caret]);
    setTimeout(() => process.stdout.write(esc+"[2J"+esc+"[H"+"›  ask a question or describe a task ↵"), 1500);
  } else writeFileSync(${JSON.stringify(unexpected)}, JSON.stringify(key));
});
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
    sessions.add(session);
    try {
      await ok(["start", "--session", session, "--cwd", root, "--width", "200", "--height", "50",
        "--", process.execPath, program]);
      // The answer takes about two settles; the bound keeps a red run short.
      const waited = await drive(["wait", "--session", session, "--pattern", "ask a question or describe a task",
        "--stable-ms", "0", "--timeout-ms", "120000"]);
      expect(waited.code, waited.stderr).toBe(0);
      expect(existsSync(picked) ? readFileSync(picked, "utf8") : null).toBe("Remind me later");
      expect(existsSync(unexpected) ? readFileSync(unexpected, "utf8") : null).toBeNull();
    } finally {
      if (sessions.has(session)) await stop(session);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // Kiro CLI 3.14.0 asks about full screen at the first start in a home: at once on its V2 engine, after the trust
  // question on V3. The picture under the question never stops moving. Esc skips it; Enter takes the first choice,
  // which writes the person's settings. "panels" is a question of the same shape that the drive does not know.
  const KIRO_CHAT = "ask a question or describe a task";
  async function kiroStart(
    screens: ("trust" | "fullscreen" | "panels")[],
    check: (session: string, keys: () => string[]) => Promise<void>,
  ): Promise<void> {
    const session = `kiro-start-${randomUUID()}`;
    const log = join(root, `${session}-keys`);
    const program = join(root, `${session}.ts`);
    writeFileSync(program, `
import { appendFileSync } from "node:fs";
process.stdin.setRawMode(true);
process.stdin.resume();
const esc = String.fromCharCode(27);
const screens = ${JSON.stringify([...screens, "chat"])};
let at = 0, picture = 0, leaving = false;
const question = (title, options) => [title, "* one made-up reason", "* another made-up reason", "",
  "❯ "+options[0], "  "+options[1], "  "+options[2], "-".repeat(60), "esc to skip · ↑↓ to navigate · ↵ to select", "",
  "| "+"=".repeat(4 + picture % 12).padEnd(16)+" |  | "+"=".repeat(15 - picture % 12).padEnd(16)+" |",
  "| › ask a question |  | › ask a question |"];
const lines = {
  trust: () => ["Trust this workspace?", "❯ Trust, continue", "  Don't trust, exit", "esc to exit · ↑↓ to navigate · ↵ to select"],
  fullscreen: () => question("Fullscreen is here. We suggest it:", ["Use fullscreen", "Skip for now", "Keep inline, don't ask again"]),
  panels: () => question("Side panels are here. We suggest them:", ["Use side panels", "Not today", "Keep one panel, don't ask again"]),
  chat: () => ["›  ask a question or describe a task ↵"],
};
// Only a new screen clears the old one. The picture's rows keep their width and are painted over, so that no read of
// the screen falls on an empty one.
const paint = clear => process.stdout.write((clear ? esc+"[2J" : "")+esc+"[H"+lines[screens[at]]().join("\\r\\n"));
const next = () => { at++; leaving = false; paint(true); };
paint(true);
setInterval(() => { picture++; if (["fullscreen", "panels"].includes(screens[at])) paint(false); }, 100);
process.stdin.on("data", bytes => {
  const key = { "\\r": "enter", [esc]: "esc" }[String(bytes)] ?? JSON.stringify(String(bytes));
  appendFileSync(${JSON.stringify(log)}, screens[at]+":"+key+"\\n");
  if (screens[at] === "chat" || leaving) return;
  if (screens[at] === "trust") { if (key === "esc") process.exit(3); if (key === "enter") next(); return; }
  // The answered question stays painted, its picture still moving, while Kiro starts its chat.
  if (key === "esc" || key === "enter") { leaving = true; setTimeout(next, 1000); }
});
setTimeout(() => process.exit(99), ${PROGRAM_BACKSTOP_MS});
`);
    sessions.add(session);
    try {
      await ok(["start", "--session", session, "--cwd", root, "--width", "200", "--height", "50", "--", process.execPath, program]);
      await check(session, () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
    } finally {
      if (sessions.has(session)) await stop(session);
    }
  }
  // The answer takes about two settles; the bound keeps a red run short.
  const kiroWait = (session: string, pattern: string, timeoutMs = 60_000) =>
    drive(["wait", "--session", session, "--pattern", pattern, "--stable-ms", "0", "--timeout-ms", String(timeoutMs)]);

  test("Kiro's full screen question is skipped with one Esc before the wait matches", () =>
    kiroStart(["fullscreen"], async (session, keys) => {
      const waited = await kiroWait(session, KIRO_CHAT);
      expect(waited.code, waited.stderr).toBe(0);
      expect(keys()).toEqual(["fullscreen:esc"]);
    }), NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("Kiro's full screen question after the trust question is skipped with one Esc, and the trust question gets none", () =>
    kiroStart(["trust", "fullscreen"], async (session, keys) => {
      const asked = await kiroWait(session, `Trust this workspace|${KIRO_CHAT}`);
      expect(asked.code, asked.stderr).toBe(0);
      expect(keys()).toEqual([]);
      await ok(["send", "--session", session, "--keys", "Enter", "--no-enter"]);
      const waited = await kiroWait(session, KIRO_CHAT);
      expect(waited.code, waited.stderr).toBe(0);
      expect(keys()).toEqual(["trust:enter", "fullscreen:esc"]);
    }), NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a Kiro that asks nothing at its start gets no key", () =>
    kiroStart([], async (session, keys) => {
      const waited = await kiroWait(session, KIRO_CHAT);
      expect(waited.code, waited.stderr).toBe(0);
      expect(keys()).toEqual([]);
    }), NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A new question of Kiro has to stop a live journey with its screen, so that a person decides its answer.
  test("a start question the drive does not know gets no key and ends the wait with its screen", () =>
    kiroStart(["panels"], async (session, keys) => {
      const painted = await kiroWait(session, "Side panels are here");
      expect(painted.code, painted.stderr).toBe(0);
      const waited = await kiroWait(session, KIRO_CHAT, 5_000);
      expect(waited.code).toBe(1);
      expect(waited.stderr).toContain("Side panels are here. We suggest them:");
      expect(keys()).toEqual([]);
      // Esc would have closed it, so the wait failed because no key was sent.
      await ok(["send", "--session", session, "--keys", "Escape", "--no-enter"]);
      const after = await kiroWait(session, KIRO_CHAT);
      expect(after.code, after.stderr).toBe(0);
      expect(keys()).toEqual(["panels:esc"]);
    }), NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("plain/ANSI/cell capture, literal/named input, bracketed paste, and real resize", async () => {
    const session = await start("interaction");
    try {
      let snapshot = await frame(session);
      expect(snapshot.cols).toBe(80);
      expect(snapshot.rows).toBe(16);
      expect(snapshot.lines[15].cells[0].fg).toEqual({ mode: "palette", value: 2 });
      expect(snapshot.text).toContain("READY interaction 界✓");
      expect(await ok(["capture", "--session", session, "--ansi"])).toContain("\x1b[32m");
      await ok(["send", "--session", session, "--keys", "abc", "--literal", "--no-enter"]);
      await inputMatches(session, "616263");
      await ok(["send", "--session", session, "--keys", "Down", "--no-enter"]);
      await inputMatches(session, "6162631b5b42");
      await ok(["send", "--session", session, "--keys", "C-c", "--no-enter"]);
      await inputMatches(session, "6162631b5b4203");
      await ok(["paste", "--session", session, "--text", "x\ny"]);
      await inputMatches(session, "6162631b5b42031b5b3230307e780d791b5b3230317e");
      await ok(["resize", "--session", session, "--width", "100", "--height", "20"]);
      // Input causes an application repaint even when its cached Windows stdout
      // dimensions have not refreshed through a resize event yet.
      await ok(["send", "--session", session, "--keys", "z", "--literal", "--no-enter"]);
      await ok(["wait", "--session", session, "--pattern", "SIZE 100x20", "--stable-ms", "0", "--timeout-ms", String(NATIVE_STARTUP_TIMEOUT_MS)]);
      snapshot = await frame(session);
      expect(snapshot.cols).toBe(100);
      expect(snapshot.rows).toBe(20);
      expect(snapshot.lines[19].cells.slice(0, 6).map((cell) => cell.chars).join("")).toBe("STATUS");
    } finally { await stop(session); }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("eight concurrent sessions isolate their screens, input, and teardown", async () => {
    const labels = Array.from({ length: 8 }, (_, i) => `worker-${i}-${randomUUID().slice(0, 8)}`);
    const started = await Promise.all(labels.map((label) => start(label)));
    try {
      await Promise.all(started.map(async (session, i) => {
        await ok(["send", "--session", session, "--keys", labels[i], "--literal", "--no-enter"]);
        await inputMatches(session, Buffer.from(labels[i]).toString("hex"));
        const snapshot = await frame(session);
        expect(snapshot.text).toContain(labels[i]);
        for (const label of labels.filter((_, j) => i !== j)) expect(snapshot.text).not.toContain(label);
      }));
      await stop(started[0]);
      for (const session of started.slice(1)) expect((await frame(session)).text).toContain("STATUS");
    } finally { await Promise.all(started.filter((session) => sessions.has(session)).map(stop)); }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("natural exit drains final UTF-8, preserves the target exit code, and permits same-name restart", async () => {
    const session = `restart-${randomUUID()}`;
    for (let i = 0; i < 3; i++) {
      await start(`generation-${i}`, session);
      await ok(["send", "--session", session, "--keys", "Q", "--literal", "--no-enter"]);
      await ok(["wait-dead", "--session", session, "--timeout-ms", String(NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS)]);
      expect((await frame(session)).text).toBe(`FINAL generation-${i} 界✓`);
      expect(record(session)).toMatchObject({ phase: "exited", targetExitCode: 7, cleanupComplete: true });
    }
    await stop(session);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a delayed old-generation kill fallback cannot stop or overwrite a replacement's stop", async () => {
    const session = await start("old-generation");
    const old = record(session);
    const paths = bunSessionPaths(session, env);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const previousRoot = process.env.AIDLC_TUI_BUN_ROOT;
    // Inject only the pending transport outcome, after kill has captured the
    // real generation. The replacement still uses the full public native CLI.
    process.env.AIDLC_TUI_BUN_ROOT = root;
    const backend = createBunBackend({ fixtureCwd: () => null }, async (owner, method) => {
      expect(owner.token).toBe(old.token);
      expect(method).toBe("kill");
      entered.resolve();
      await release.promise;
      throw new Error("old transport closed after retirement");
    });
    const pending = backend.kill(session);
    const failed = pending.then(() => undefined, (error: unknown) => error);
    try {
      await Promise.race([
        entered.promise,
        failed.then((error) => { throw error ?? new Error("kill never entered the transport"); }),
      ]);
      await start("replacement-generation", session);
      const replacement = record(session);
      expect(replacement.token).not.toBe(old.token);
      release.resolve();
      expect(String(await failed)).toContain("old transport closed");
      await Bun.sleep(150); // Several supervisor polls must observe and ignore the stale request.
      expect((await frame(session)).text).toContain("READY replacement-generation");
      expect(record(session).cleanupComplete).not.toBe(true);
      const requests = () => readdirSync(paths.stop).map((file) =>
        JSON.parse(readFileSync(join(paths.stop, file), "utf8")));
      expect(requests().map((value) => value.token)).toEqual([old.token]);
      const fresh = { token: replacement.token, requestId: randomUUID() };
      publishSupervisorStop(paths.stop, fresh);
      publishSupervisorStop(paths.stop, { token: old.token, requestId: randomUUID() });
      expect(requests()).toContainEqual(fresh); // Old publication cannot erase the new request.
      await ok(["wait-dead", "--session", session, "--timeout-ms", String(NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS)]);
      expect(record(session)).toMatchObject({ token: replacement.token, cleanupComplete: true });
    } finally {
      release.resolve();
      await failed;
      if (previousRoot === undefined) delete process.env.AIDLC_TUI_BUN_ROOT;
      else process.env.AIDLC_TUI_BUN_ROOT = previousRoot;
      await stop(session);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("kill completes while its caller already holds the native session lock", async () => {
    const session = await start("caller-owned-lock");
    const unlock = await acquireNativeLock(`${bunSessionPaths(session, env).directory}.lock`);
    try {
      await stop(session);
      expect(record(session).cleanupComplete).toBe(true);
    } finally {
      unlock();
      if (sessions.has(session)) await stop(session);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("framed IPC accepts fragmented requests and refuses invalid ownership, malformed and oversized messages", async () => {
    const session = await start("protocol");
    try {
      const { token } = record(session);
      const reply = JSON.parse(await request(session, `${JSON.stringify({ id: "fragmented", token, method: "capture" })}\n`, { label: "fragmented capture" }));
      expect(reply).toMatchObject({ id: "fragmented", ok: true });
      expect(reply.result.text).toContain("READY protocol");
      const refused = JSON.parse(await request(session, `${JSON.stringify({ id: "wrong", token: randomUUID(), method: "kill" })}\n`, { label: "wrong ownership" }));
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain("ownership");
      expect(JSON.parse(await request(session, "{malformed}\n", { label: "malformed JSON" })).ok).toBe(false);
      expect(await request(session, `${"x".repeat(300_000)}\n`, { allowReset: true, label: "oversized request" })).toBe("");
      expect((await frame(session)).text).toContain("READY protocol");
      const invalidResize = await drive(["resize", "--session", session, "--width", "1", "--height", "20"]);
      expect(invalidResize.code).not.toBe(0);
      expect((await frame(session)).cols).toBe(80);
    } finally { await stop(session); }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("failed target launch leaves a cleaned record and allows a same-name retry", async () => {
    const session = `bad-command-${randomUUID()}`;
    sessions.add(session);
    const result = await drive(["start", "--session", session, "--cwd", root,
      "--", join(root, `missing-executable-${randomUUID()}`)]);
    expect(result.code).not.toBe(0);
    await ok(["wait-dead", "--session", session, "--timeout-ms", String(NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS)]);
    expect(record(session)).toMatchObject({ phase: "error", cleanupComplete: true });
    expect((await drive(["capture", "--session", session])).code).not.toBe(0);
    await start("after-failed-launch", session);
    await stop(session);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("an unfinished client cannot delay daemon retirement or produce a premature wait-dead", async () => {
    const session = await start("open-client");
    const owner = record(session);
    const socket = connect(owner.endpoint);
    socket.on("error", () => {});
    await new Promise<void>((accept) => socket.once("connect", accept));
    socket.write("{");
    const trickle = setInterval(() => socket.write(" "), 20);
    try {
      await stop(session);
      // Query the OS independently of the driver's cleanupComplete record.
      expect(await getNativeProcessIdentity(owner.daemonPid)).not.toBe(owner.daemonIdentity);
    } finally {
      clearInterval(trickle);
      socket.destroy();
      if (sessions.has(session)) await stop(session);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
