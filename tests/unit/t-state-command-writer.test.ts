// covers: function:runStateCommand
//
// The engine runs the late gates' state changes (gate-start, approve) inside the
// process of each report their settle starts (runStateCommand in
// core/tools/aidlc-state.ts) and hands back what a child would have printed. That holds only while every line the
// state tool prints goes through its writer (printLine, printErrorLine,
// writeOut, writeErr): a print straight to a stream would land on the
// report's own stdout, where the report reads its reply. This file checks
// aidlc-state.ts itself: every direct console or process stream call in it is
// inside the writer. A print in a module the two commands call, a stream handed
// on as a callback or a write to a file descriptor is not seen here; none is
// on their way today. Read with the TypeScript parser, so a string or a comment
// is never taken for code.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

// Parsing the file takes most of a second, longer on a slow Windows box.
setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const STATE = join(REPO_ROOT, "core", "tools", "aidlc-state.ts");
const WRITER = new Set(["printLine", "printErrorLine", "writeOut", "writeErr"]);
const STREAM_CALL = /^(console\.(log|error|warn|info|debug|trace)|process\.(stdout|stderr)\.write)$/;

/** Each call straight to a stream, by line, outside the writer's own functions. */
function streamWritesOutsideWriter(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node, inWriter: boolean): void => {
    const writer = inWriter || (ts.isFunctionDeclaration(node) && node.name !== undefined && WRITER.has(node.name.text));
    if (!writer && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const callee = node.expression.getText(source);
      if (STREAM_CALL.test(callee)) {
        found.push(`${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${callee}`);
      }
    }
    ts.forEachChild(node, (child) => visit(child, writer));
  };
  visit(source, false);
  return found;
}

describe("t-state-command-writer", () => {
  test("the state tool prints only through its writer", () => {
    expect(streamWritesOutsideWriter("aidlc-state.ts", readFileSync(STATE, "utf8"))).toEqual([]);
  });

  test("the reader finds a stream write in code, never in a comment or a string, and none inside the writer", () => {
    const sample = [
      'function printLine(value: string): void { console.log(value); }',
      'function writeErr(text: string): void { process.stderr.write(text); }',
      'function handler(): void { console.log("x"); process.stdout.write("y"); }',
      '// console.error("in a comment")',
      'const text = "console.warn(1)";',
    ].join("\n");
    expect(streamWritesOutsideWriter("sample.ts", sample)).toEqual(["3: console.log", "3: process.stdout.write"]);
  });
});
