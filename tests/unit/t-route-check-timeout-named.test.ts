// covers: function:engineRouteCheckFailure
//
// `unit start` and wave completion run `orchestrate next` in a child under a
// time limit. When the limit stops the child, spawnSync reports ETIMEDOUT with an
// empty stderr, and the refusal used to end in "(no diagnostic)", which reads
// like an engine fault and gets retried unchanged (#4465).

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { engineRouteCheckFailure } from "../../core/tools/aidlc-log.ts";

describe("a route check stopped by its time limit says so", () => {
  test("a timed-out child is named as a timeout with what resolves it", () => {
    const result = spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      encoding: "utf-8",
      timeout: 500,
    });
    expect((result.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
    const message = engineRouteCheckFailure(result, 300_000);
    expect(message).not.toContain("no diagnostic");
    expect(message).toContain("stopped after 5 minutes");
    expect(message).toContain(".aidlc-source-paths.json");
  });

  test("an ordinary failure still carries the child's stderr", () => {
    const result = spawnSync(process.execPath, ["-e", "console.error('engine broke'); process.exit(1)"], {
      encoding: "utf-8",
    });
    expect(engineRouteCheckFailure(result, 300_000)).toBe(" (engine broke).");
  });

  test("a failure with nothing on stderr keeps the old wording", () => {
    expect(engineRouteCheckFailure({ stderr: "" }, 300_000)).toBe(" (no diagnostic).");
  });
});
