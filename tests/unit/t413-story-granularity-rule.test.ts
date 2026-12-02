// covers: file:aidlc-common/stages/inception/user-stories.md
//
// t413-story-granularity-rule - the User Stories stage always asks how finely
// to cut the stories, with three fixed choices, and writes the choice as one
// fixed line in stories.md, which the run report reads.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const FILES: Record<string, string> = {
  core: join(ROOT, "core", "aidlc-common", "stages", "inception", "user-stories.md"),
  dist: join(ROOT, "dist", "claude", ".claude", "aidlc-common", "stages", "inception", "user-stories.md"),
};

describe("t413 story granularity rule", () => {
  for (const [where, file] of Object.entries(FILES)) {
    const text = readFileSync(file, "utf8");
    test(`fixes the three choices (${where})`, () => {
      expect(text).toContain("`A. Coarse`");
      expect(text).toContain("`B. In between`");
      expect(text).toContain("`C. Fine`");
    });
    test(`names the line stories.md carries (${where})`, () => {
      for (const value of ["coarse", "in-between", "fine"]) expect(text).toContain(`\`**Granularity:** ${value}\``);
    });
  }
});
