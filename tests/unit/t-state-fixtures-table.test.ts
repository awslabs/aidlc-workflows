// covers: docs-gate:state-fixtures-used-by
//
// The "State Fixtures" table in docs/reference/09-testing.md is where a
// contributor picks a state fixture and a test to copy. This checks that each
// test its "Used By" column names exists and loads the fixture of its row, so a
// renamed test or a changed fixture fails here. The column is not a full list
// of users, so a test it leaves out is not a failure.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES_DIR, REPO_ROOT } from "../harness/fixtures.ts";

const DOC = join(REPO_ROOT, "docs", "reference", "09-testing.md");

const testFiles = ["smoke", "unit", "integration", "e2e"].flatMap((tier) =>
  readdirSync(join(REPO_ROOT, "tests", tier))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => ({ name, path: join(REPO_ROOT, "tests", tier, name) })),
);

function tableRows(): Array<{ fixture: string; usedBy: string[] }> {
  const section = readFileSync(DOC, "utf8").split(/^## State Fixtures\r?$/m)[1]?.split(/^## /m)[0] ?? "";
  const [header, , ...rows] = section
    .split(/\r?\n/)
    .filter((line) => line.startsWith("|"))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
  const fixture = header?.indexOf("Fixture") ?? -1;
  const usedBy = header?.indexOf("Used By") ?? -1;
  if (fixture < 0 || usedBy < 0) throw new Error("State Fixtures table with Fixture and Used By columns not found");
  return rows.map((row) => ({
    fixture: row[fixture].replaceAll("`", ""),
    usedBy: row[usedBy].split(",").map((name) => name.trim()),
  }));
}

/** Whether a line other than a comment names the fixture: headers often list fixtures the test does not load. */
function loads(path: string, fixture: string): boolean {
  return readFileSync(path, "utf8")
    .split("\n")
    .some((line) => !/^\s*(?:\/\/|\/?\*)/.test(line) && line.includes(fixture));
}

describe("t-state-fixtures-table", () => {
  test("each test in the Used By column exists and loads the fixture of its row", () => {
    const rows = tableRows();
    expect(rows.length).toBeGreaterThan(0);
    const findings: string[] = [];
    for (const { fixture, usedBy } of rows) {
      if (!existsSync(join(FIXTURES_DIR, fixture))) findings.push(`${fixture}: no such file in tests/fixtures/`);
      for (const name of usedBy) {
        // A number can be shared across tiers (unit/t11, e2e/t11-...), so one match that loads it is enough.
        const matches = testFiles.filter((file) => file.name.startsWith(`${name}.`) || file.name.startsWith(`${name}-`));
        if (matches.length === 0) findings.push(`${fixture}: no test file is named ${name}`);
        else if (!matches.some((file) => loads(file.path, fixture))) findings.push(`${fixture}: ${name} does not load it`);
      }
    }
    expect(findings).toEqual([]);
  });
});
