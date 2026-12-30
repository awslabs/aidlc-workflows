// covers: function:readStdinText
import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";

test("readStdinText on its own waits for a late first write and decodes a character split across writes", async () => {
  const moduleUrl = pathToFileURL(join(import.meta.dir, "../../core/tools/aidlc-stdin.ts")).href;
  const child = Bun.spawn({
    cmd: [process.execPath, "--no-env-file", "-e", `
      import { writeSync } from "node:fs";
      import { readStdinText } from ${JSON.stringify(moduleUrl)};
      writeSync(2, "ready");
      // A CLI starts reading after module evaluation. Top-level await would
      // keep Bun alive on its own and hide the Windows early exit.
      void readStdinText().then((input) => writeSync(1, JSON.stringify(input)));
    `],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: NATIVE_STARTUP_TIMEOUT_MS,
  });
  try {
    const ready = await child.stderr.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toBe("ready");
    await Bun.sleep(100);

    const input = "first line\ncafé 🌏\n";
    const bytes = Buffer.from(input);
    const split = Buffer.byteLength("first line\ncaf") + 1;
    child.stdin.write(bytes.subarray(0, split));
    await child.stdin.flush();
    await Bun.sleep(25);
    child.stdin.write(bytes.subarray(split));
    child.stdin.end();

    expect(await child.exited).toBe(0);
    expect(await new Response(child.stdout).text()).toBe(JSON.stringify(input));
  } finally {
    if (child.exitCode === null) child.kill();
  }
}, NATIVE_STARTUP_TIMEOUT_MS);
