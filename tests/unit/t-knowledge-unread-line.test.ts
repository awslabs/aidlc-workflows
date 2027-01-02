// covers: file:tools/aidlc-knowledge.ts, function:unreadDocuments, function:unreadDocumentsNotice, function:markUnreadDocumentsSaid, subcommand:aidlc-orchestrate:next
//
// A file the person put in the space's knowledge documents folder that was
// never added, or was added with no text the agents can read, was skipped
// without a word: only `knowledge list` and `show` named it, and work went on
// to approvals without what it holds. The engine's next step now names such
// files in one line, once per work (a file it has already named is never named
// again in that work), and doctor shows the same set every time it is asked.
// No stop and no question: the person decides whether to carry on.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  DEFAULT_SPACE,
  FIXTURES_DIR,
  resetAidlcEnv,
  seedAidlcMemory,
  seedStateFile,
} from "../harness/fixtures.ts";
import {
  documentsCard,
  documentsDir,
  markUnreadDocumentsSaid,
  onboard,
  readIndex,
  rebindDocument,
  unreadDocuments,
  unreadDocumentsNotice,
  WORD_DOCX_MIME,
  writeIndex,
} from "../../core/tools/aidlc-knowledge.ts";
import { collectDoctorReport } from "../../core/tools/aidlc-utility.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const ORCHESTRATE = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const LEAD = "AI-DLC's knowledge base cannot read";
// An old Excel (.xls) file: an OLE compound file, which the knowledge base has no reader for.
const XLS_BYTES = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0xff, 0xfe, 0x00, 0x01]);

let proj: string;

function put(name: string, data: string | Buffer): void {
  const path = join(documentsDir(proj, DEFAULT_SPACE), name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
}

function add(): void {
  const result = onboard(proj, DEFAULT_SPACE, undefined, new Date().toISOString());
  expect(result.refused).toBeUndefined();
}

// `next`, then `continue <receipt>` through any rules parts, as the agent runs
// them: the step it acts on, which is where a line for the person is said.
function nextDirective(): Record<string, unknown> {
  let args = ["next"];
  for (let hop = 0; hop < 10; hop++) {
    const r = spawnSync(BUN, [ORCHESTRATE, ...args, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" },
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const line = out.split("\n").find((entry) => entry.startsWith("{"));
    expect(line, out).toBeDefined();
    const directive = JSON.parse(line as string) as Record<string, unknown>;
    if (directive.kind !== "load-steering") return directive;
    args = ["continue", String(directive.receipt ?? "")];
  }
  throw new Error("the rules parts did not reach the step in 10 hops");
}

function unreadLine(directive: Record<string, unknown>): string | undefined {
  return ((directive.change_notices as string[] | undefined) ?? []).find((line) => line.startsWith(LEAD));
}

async function doctorRow(): Promise<string | undefined> {
  const report = await collectDoctorReport(proj);
  return report.checks.find((check) => check.label.includes(LEAD) || check.label.startsWith("Documents AI-DLC's knowledge base"))?.label;
}

describe("t-knowledge-unread-line: documents the agents cannot read are named once per work, and by doctor", () => {
  beforeEach(() => {
    resetAidlcEnv();
    proj = createTestProject();
  });
  afterEach(() => cleanupTestProject(proj));

  test("a file never added is named once by the next step, with the way to add it, and not by the step after", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    put("rules.md", "# Refund rules\n\nRefunds close after 14 days.\n");
    const first = unreadLine(nextDirective());
    expect(first).toBeDefined();
    expect(first).toContain('"rules.md"');
    expect(first).toContain('"rules.md" is not in the knowledge base yet.');
    expect(first).toContain("knowledge sync` to add it.");
    expect(first).toContain("knowledge sync");
    // Plain words: no state name from the catalog.
    expect(first).not.toMatch(/unsupported_type|extractor_unavailable|extraction_failed|no_extractable_text|invalidated/);
    expect(unreadLine(nextDirective())).toBeUndefined();
  });

  test("an added spreadsheet with no reader is named once with what to do, and a new one later is named alone", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    put("mapping.xls", XLS_BYTES);
    add();
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([{ path: "documents/mapping.xls", reason: "no-reader" }]);
    const first = unreadLine(nextDirective());
    expect(first).toContain('"mapping.xls"');
    expect(first).toContain(".csv");
    expect(unreadLine(nextDirective())).toBeUndefined();
    put("codes.xls", Buffer.concat([XLS_BYTES, Buffer.from([0x01])]));
    const later = unreadLine(nextDirective());
    expect(later).toContain('"codes.xls"');
    expect(later).not.toContain('"mapping.xls"');
  });

  test("a .csv or .txt that is not UTF-8 is named with its encoding, not told to become the .csv or .txt it is", async () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    // "Cliente;Situação" as Excel's "CSV" and an "ANSI" Notepad file write it
    // (Windows-1252: ç is 0xE7, ã is 0xE3), and as a "Unicode" Notepad file does (UTF-16 with a BOM).
    const cp1252 = Buffer.from([...Buffer.from("Cliente;Situa"), 0xe7, 0xe3, ...Buffer.from("o\n")]);
    put("clientes.csv", cp1252);
    put("notas.TXT", cp1252);
    put("unicode.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Situação\n", "utf16le")]));
    put("mapping.xls", XLS_BYTES);
    add();
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([
      { path: "documents/clientes.csv", reason: "not-utf8" },
      { path: "documents/mapping.xls", reason: "no-reader" },
      { path: "documents/notas.TXT", reason: "not-utf8" },
      { path: "documents/unicode.txt", reason: "not-utf8" },
    ]);
    const line = unreadLine(nextDirective());
    expect(line).toContain('"clientes.csv", "notas.TXT" and "unicode.txt" are not UTF-8 text');
    expect(line).toContain("save each again as UTF-8");
    // The advice to save as .md, .txt or .csv is kept for the file it can help.
    expect(line).toContain('The knowledge base has no reader for "mapping.xls": save it as .md, .txt or .csv beside it.');
    expect(line).toContain("knowledge sync` after that.");
    expect(await doctorRow()).toContain('are not UTF-8 text');
    // Saved again as UTF-8, as the line asks, the file is read on the next sync.
    put("clientes.csv", "Cliente;Situação\n");
    add();
    expect(unreadDocuments(proj, DEFAULT_SPACE).map((file) => file.path)).not.toContain("documents/clientes.csv");
  });

  test("a Word or Excel file added before AI-DLC read them is named as one the next sync reads", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    put("spec.docx", readFileSync(join(FIXTURES_DIR, "documents", "spec.docx")));
    put("mapping.xlsx", readFileSync(join(FIXTURES_DIR, "documents", "mapping.xlsx")));
    add();
    // What the index held for these before AI-DLC read them: Word recognised but not read, Excel not recognised.
    const index = readIndex(proj, DEFAULT_SPACE);
    for (const entry of index.documents) {
      entry.extraction = { state: "unsupported_type", detectedType: entry.source.path.endsWith(".docx") ? WORD_DOCX_MIME : "application/octet-stream" };
      delete entry.content;
      delete entry.content_sha256;
    }
    writeIndex(proj, DEFAULT_SPACE, index);
    expect(unreadDocuments(proj, DEFAULT_SPACE).map((file) => file.reason)).toEqual(["office", "office"]);
    const line = unreadLine(nextDirective());
    expect(line).toContain("were added before AI-DLC could read Word, Excel, PowerPoint and HTML files.");
    expect(line).toContain("knowledge sync` to add them.");
  });

  test("a PDF added when this computer had no PDF reader is named as one the next sync reads", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    put("handbook.pdf", readFileSync(join(FIXTURES_DIR, "documents", "pdf-libreoffice.pdf")));
    add();
    // What the index held for it before AI-DLC read a PDF itself: no pdftotext on the computer.
    const index = readIndex(proj, DEFAULT_SPACE);
    for (const entry of index.documents) {
      entry.extraction = { state: "extractor_unavailable", extractor: { name: "pdftotext" }, detectedType: "application/pdf" };
      delete entry.content;
      delete entry.content_sha256;
    }
    writeIndex(proj, DEFAULT_SPACE, index);
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([{ path: "documents/handbook.pdf", reason: "pdf" }]);
    const line = unreadLine(nextDirective());
    expect(line).toContain("was added before AI-DLC could read a PDF without pdftotext.");
    expect(line).not.toContain("install");
    expect(line).toContain("knowledge sync` to add it.");
  });

  test("a folder where everything is readable says nothing, and doctor shows no row", async () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    put("rules.md", "# Refund rules\n");
    add();
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([]);
    expect(unreadLine(nextDirective())).toBeUndefined();
    expect(await doctorRow()).toBeUndefined();
  });

  test("doctor's row names the same files as the line, every time it is asked", async () => {
    seedStateFile(proj, "state-mid-ideation.md");
    seedAidlcMemory(proj);
    put("mapping.xls", XLS_BYTES);
    add();
    put("rules.md", "# Refund rules\n");
    const line = unreadLine(nextDirective()) as string;
    const row = (await doctorRow()) as string;
    for (const name of ['"mapping.xls"', '"rules.md"']) {
      expect(line).toContain(name);
      expect(row).toContain(name);
    }
    expect(await doctorRow()).toBe(row);
  });

  test("before the work exists nothing is said or kept, so the first step of the work says it", () => {
    put("rules.md", "# Refund rules\n");
    expect(unreadDocumentsNotice(proj)).toBeNull();
    seedStateFile(proj, "state-mid-ideation.md");
    const notice = unreadDocumentsNotice(proj);
    expect(notice?.line).toContain('"rules.md"');
    markUnreadDocumentsSaid(proj, notice!);
    expect(unreadDocumentsNotice(proj)).toBeNull();
  });

  test("a spreadsheet saved as .csv or .md beside it, as the line asks, is read through that copy", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    put("mapping.xls", XLS_BYTES);
    put("mapping-Rules.csv", "Section,Rule\n4.1,Second approver over 5000\n");
    put("sub/codes.xls", Buffer.concat([XLS_BYTES, Buffer.from([0x02])]));
    put("codes.md", "| Code |\n");
    add();
    // The copy beside mapping.xls covers it; codes.md is in another folder, so sub/codes.xls is still named.
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([{ path: "documents/sub/codes.xls", reason: "no-reader" }]);

    // The copy saved again before the next sync still stands for its original, also when that was saved again too.
    const named = (): string[][] => unreadDocuments(proj, DEFAULT_SPACE).map((file) => [file.path, file.reason]);
    const copyOnly = [["documents/mapping-Rules.csv", "changed"], ["documents/sub/codes.xls", "no-reader"]];
    put("mapping-Rules.csv", "Section,Rule\n4.1,Second approver over 9000\n");
    expect(named()).toEqual(copyOnly);
    put("mapping.xls", Buffer.concat([XLS_BYTES, Buffer.from([0x03])]));
    expect(named()).toEqual(copyOnly);

    // A copy that a rebind left to be read again has no text until the next sync, so its original is named too.
    const copy = readIndex(proj, DEFAULT_SPACE).documents.find((row) => row.source.path === "documents/mapping-Rules.csv")!;
    rebindDocument(proj, DEFAULT_SPACE, copy.id, join(documentsDir(proj, DEFAULT_SPACE), "mapping-Rules.csv"), new Date().toISOString());
    expect(named().map(([path]) => path)).toEqual(["documents/mapping-Rules.csv", "documents/mapping.xls", "documents/sub/codes.xls"]);

    // A deleted copy does not stand for its original either.
    rmSync(join(documentsDir(proj, DEFAULT_SPACE), "mapping-Rules.csv"));
    expect(named().map(([path]) => path)).toContain("documents/mapping.xls");
  });

  test("a document edited or deleted since it was added is named and its old text leaves the card; a touch is quiet", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    put("refunds.md", "Refunds are allowed within 30 days of purchase.\n");
    add();
    const path = join(documentsDir(proj, DEFAULT_SPACE), "refunds.md");
    const card = (): string => documentsCard(proj, DEFAULT_SPACE, null) ?? "";

    // Touched, or written again with the same bytes: nothing to say.
    utimesSync(path, new Date(), new Date(Date.now() + 60_000));
    put("refunds.md", "Refunds are allowed within 30 days of purchase.\n");
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([]);
    expect(card()).toContain("within 30 days");

    put("refunds.md", "Refunds are allowed within 14 days of purchase.\n");
    expect(unreadDocuments(proj, DEFAULT_SPACE).map((file) => [file.path, file.reason])).toEqual([["documents/refunds.md", "changed"]]);
    expect(card()).not.toContain("within 30 days");
    const line = (): string => unreadDocumentsNotice(proj)?.line ?? "";
    expect(line()).toContain('"refunds.md" changed since it was added, so this work does not use the old text.');
    expect(line()).toContain("knowledge sync` to pick up the new text.");
    expect(line()).not.toContain("cannot read");

    rmSync(path);
    expect(unreadDocuments(proj, DEFAULT_SPACE).map((file) => [file.path, file.reason])).toEqual([["documents/refunds.md", "removed"]]);
    expect(card()).not.toContain("within 30 days");
    expect(line()).toContain('"refunds.md" is gone since it was added, so this work does not use its text.');
    expect(line()).toContain("knowledge sync` to take it out of the knowledge base.");

    // A new file beside it keeps its own sentence.
    put("limits.md", "At most 80 characters.\n");
    expect(line()).toContain(`${LEAD} 1 file`);
    expect(line()).toContain('"limits.md" is not in the knowledge base yet.');
    expect(line()).toContain('"refunds.md" is gone');
  });

  test("a text document whose line endings alone changed is the same document; other bytes are not", () => {
    seedStateFile(proj, "state-mid-ideation.md");
    const stale = (): string[] => unreadDocuments(proj, DEFAULT_SPACE).map((file) => file.path);
    const word = readFileSync(join(FIXTURES_DIR, "documents", "spec.docx"));
    put("unix.md", "# Rules\nRefunds within 30 days.\n");
    put("windows.txt", "# Rules\r\nRefunds within 30 days.\r\n");
    put("old.xls", Buffer.concat([XLS_BYTES, Buffer.from("one\ntwo\n")]));
    put("spec.docx", word);
    add();
    const before = stale();
    put("unix.md", "# Rules\r\nRefunds within 30 days.\r\n");
    put("windows.txt", "# Rules\nRefunds within 30 days.\n");
    expect(stale()).toEqual(before);
    expect(documentsCard(proj, DEFAULT_SPACE, null)).toContain("within 30 days");

    // The old spreadsheet gave no text: edited, it keeps its own sentence, and no new text is promised.
    put("old.xls", Buffer.concat([XLS_BYTES, Buffer.from("one\r\ntwo\r\n")]));
    const line = unreadDocumentsNotice(proj)?.line;
    expect(line).toContain('The knowledge base has no reader for "old.xls": save it as .md, .txt or .csv beside it.');
    expect(line).not.toContain("to pick up the new text");
    expect(unreadDocuments(proj, DEFAULT_SPACE)).toEqual([{ path: "documents/old.xls", reason: "no-reader" }]);

    // A Word file's bytes are compared as they are.
    put("spec.docx", Buffer.from(word.toString("latin1").replace(/\n/g, "\r\n"), "latin1"));
    expect(unreadDocuments(proj, DEFAULT_SPACE).find((file) => file.path === "documents/spec.docx")?.reason).toBe("changed");
  });
});
