// covers: file:tools/aidlc-ooxml.ts, function:officeText, function:readOfficeMain, function:listZip, function:readParts, function:extractDocument, function:shouldRetryExtraction, function:detectMimeType
//
// A person who adds a Word spec or an Excel mapping to the knowledge base used
// to get `unsupported_type` and no text: no stage could use it, and the
// harnesses' own agents asked for a shell command to open it. The knowledge
// index now reads both itself with Bun's built-ins (both are zipped XML), so
// `show` and the stages get the text. A configured extractor still wins, a
// document added before is read on the next sync, and a file it cannot open is
// recorded once as not readable, with the reason.
//
// The fixtures under tests/fixtures/documents/ are synthetic: made with
// xlsxwriter and python-docx from invented text only (no record or workshop
// file went into them). mapping-streamed.xlsx is the same workbook rewritten
// through Python's ZipFile over a non-seekable stream, so every part carries a
// data descriptor (bit 3), as Java, Apache POI and Go write zips.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { cleanupTestProject, createTestProject, DEFAULT_SPACE, FIXTURES_DIR, resetAidlcEnv } from "../harness/fixtures.ts";
import {
  detectMimeType,
  documentsDir,
  EXTRACT_OUTPUT_CHAR_CAP,
  onboard,
  readIndex,
  showDocument,
  syncDocuments,
  WORD_DOCX_MIME,
  writeIndex,
  XLSX_MIME,
} from "../../core/tools/aidlc-knowledge.ts";
import { listZip, officeText, OoxmlError, readParts, XLSX_COLUMNS_MAX } from "../../core/tools/aidlc-ooxml.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const DOCS = join(FIXTURES_DIR, "documents");
const DIST = join(import.meta.dir, "../../dist/claude/.claude/tools");
const NOW = "2026-11-05T00:00:00.000Z";
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) cleanupTestProject(dir);
});

function project(): string {
  resetAidlcEnv();
  const proj = createTestProject();
  made.push(proj);
  return proj;
}

function put(proj: string, name: string, data: Buffer | string): void {
  const path = join(documentsDir(proj, DEFAULT_SPACE), name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function fixture(name: string): Buffer {
  return readFileSync(join(DOCS, name));
}

function row(proj: string, name: string) {
  const found = readIndex(proj, DEFAULT_SPACE).documents.find((entry) => entry.source.path === `documents/${name}`);
  expect(found, name).toBeDefined();
  return found!;
}

function text(proj: string, name: string): string {
  return showDocument(proj, DEFAULT_SPACE, row(proj, name).id).content ?? "";
}

// A zip with a real central directory, for parts written in the test; a part marked true is deflated.
function zipOf(parts: ReadonlyArray<readonly [string, string | Buffer, boolean?]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, body, deflate] of parts) {
    const nameBuf = Buffer.from(name, "utf-8");
    const plain = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf-8");
    const data = deflate ? deflateRawSync(plain) : plain;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(plain.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(plain.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(parts.length, 8);
  eocd.writeUInt16LE(parts.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

describe("t-knowledge-office-readers: the knowledge index reads Word and Excel files itself", () => {
  test("an Excel workbook is read: every sheet in order, shared strings, a formula's result, a multi-line cell", () => {
    const proj = project();
    put(proj, "mapping.xlsx", fixture("mapping.xlsx"));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    const r = row(proj, "mapping.xlsx");
    expect(r.extraction.state).toBe("extracted");
    expect(r.extraction.extractor).toEqual({ name: "builtin-ooxml", version: "1" });
    const t = text(proj, "mapping.xlsx");
    expect(t.indexOf("## Rules")).toBeGreaterThanOrEqual(0);
    expect(t.indexOf("## Rules")).toBeLessThan(t.indexOf("## Codes"));
    for (const token of ["QUOKKA-7731", "NUMBAT-5519", "MARMOT-2284", "Refund window is 14 days"]) expect(t).toContain(token);
    expect(t).toContain("| Total weight | 17 |");
  });

  test("a Word document is read: its paragraphs, and its table as rows", () => {
    const proj = project();
    put(proj, "spec.docx", fixture("spec.docx"));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(row(proj, "spec.docx").extraction.state).toBe("extracted");
    const t = text(proj, "spec.docx");
    expect(t).toContain("Paragraph token WOMBAT-3306.");
    expect(t).toContain("| Legacy field | New field | Rule |");
    expect(t).toContain("| AMT_CENTS | amount | table token DINGO-8842 |");
  });

  test("a workbook written as a streamed zip (data descriptors) is recognised and read", () => {
    const buf = fixture("mapping-streamed.xlsx");
    expect(buf.readUInt16LE(6) & 0x0008).toBe(0x0008);
    expect(detectMimeType("/x/mapping-streamed.xlsx", buf)).toBe(XLSX_MIME);
    expect(officeText(buf, "excel")).toContain("QUOKKA-7731");
  });

  test("a document added before is read on the next sync, once", () => {
    const proj = project();
    put(proj, "spec.docx", fixture("spec.docx"));
    put(proj, "mapping.xlsx", fixture("mapping.xlsx"));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    // What the index held for these before: Word recognised but not read, Excel not even recognised.
    const index = readIndex(proj, DEFAULT_SPACE);
    for (const entry of index.documents) {
      const docx = entry.source.path.endsWith(".docx");
      entry.extraction = { state: "unsupported_type", detectedType: docx ? WORD_DOCX_MIME : "application/octet-stream" };
      delete entry.content;
      delete entry.content_sha256;
    }
    writeIndex(proj, DEFAULT_SPACE, index);
    const first = syncDocuments(proj, DEFAULT_SPACE, NOW).changes;
    expect(first.filter((change) => change.change === "retried").map((change) => change.path).sort())
      .toEqual(["documents/mapping.xlsx", "documents/spec.docx"]);
    expect(row(proj, "spec.docx").extraction.state).toBe("extracted");
    expect(row(proj, "mapping.xlsx").extraction.state).toBe("extracted");
    expect(text(proj, "mapping.xlsx")).toContain("NUMBAT-5519");
    const second = syncDocuments(proj, DEFAULT_SPACE, NOW).changes;
    expect(second.some((change) => change.change === "retried")).toBe(false);
  });

  test("an .xlsx that is not an Office zip is recorded once as not readable, and the next sync leaves it", () => {
    const proj = project();
    // An OLE compound file header: what a password-protected workbook is.
    put(proj, "locked.xlsx", Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]));
    put(proj, "rules.md", "# Rules\n");
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    const r = row(proj, "locked.xlsx");
    expect(r.extraction.state).toBe("extraction_failed");
    expect(r.extraction.reason).toContain("password-protected");
    expect(row(proj, "rules.md").extraction.state).toBe("extracted");
    expect(syncDocuments(proj, DEFAULT_SPACE, NOW).changes.some((change) => change.change === "retried")).toBe(false);
  });

  test("a damaged part is not readable and the rest of the batch is indexed", () => {
    const proj = project();
    const buf = Buffer.from(fixture("mapping.xlsx"));
    const sheet = listZip(buf).find((entry) => entry.name === "xl/worksheets/sheet1.xml")!;
    const dataAt = sheet.localOffset + 30 + buf.readUInt16LE(sheet.localOffset + 26) + buf.readUInt16LE(sheet.localOffset + 28);
    buf.fill(0xff, dataAt, dataAt + Math.min(64, sheet.compressedSize));
    put(proj, "broken.xlsx", buf);
    put(proj, "spec.docx", fixture("spec.docx"));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    const r = row(proj, "broken.xlsx");
    expect(r.extraction.state).toBe("extraction_failed");
    expect(r.extraction.reason).toContain("AI-DLC could not read it as an Excel file");
    expect(row(proj, "spec.docx").extraction.state).toBe("extracted");
  });

  test("a part that inflates past the cap is refused, not read", () => {
    const archive = zipOf([["[Content_Types].xml", "<Types/>"], ["word/document.xml", Buffer.alloc(2_000_000), true]]);
    const word = (n: string) => n === "word/document.xml";
    expect(() => readParts(archive, word, { entryMax: 1_000_000 })).toThrow(OoxmlError);
    expect(() => readParts(archive, word, { entryMax: 1_000_000 })).toThrow(/too large to read/);
    expect(() => readParts(archive, word, { totalMax: 1_000_000 })).toThrow(/too large to read/);
    expect(readParts(archive, word).get("word/document.xml")?.length).toBe(2_000_000);
  });

  test("a zip whose directory lies about its offsets is refused, not followed", () => {
    const archive = Buffer.from(zipOf([["[Content_Types].xml", "<Types/>"], ["word/document.xml", "<w:document/>"]]));
    archive.writeUInt32LE(archive.length * 2, archive.length - 22 + 16);
    expect(() => listZip(archive)).toThrow(OoxmlError);
    expect(detectMimeType("/x/a.docx", archive)).toBe("application/octet-stream");
  });

  test("a sheet written with a namespace prefix, cells with no reference, and inline strings are read", () => {
    const workbook = zipOf([
      ["[Content_Types].xml", "<Types/>"],
      ["xl/workbook.xml", '<x:workbook xmlns:x="m" xmlns:r="r"><x:sheets><x:sheet name="Mapping &amp; rules" sheetId="1" r:id="rId1"/></x:sheets></x:workbook>'],
      ["xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Type="t" Target="/xl/sheets/first.xml"/></Relationships>'],
      ["xl/sheets/first.xml", '<x:worksheet><x:sheetData><x:row r="1"><x:c t="inlineStr"><x:is><x:t>Field</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:r><x:t>Ru</x:t></x:r><x:r><x:t>le</x:t></x:r></x:is></x:c></x:row><x:row r="2"><x:c r="A2" t="b"><x:v>1</x:v></x:c><x:c r="C2"><x:v>42</x:v></x:c></x:row></x:sheetData></x:worksheet>'],
    ]);
    expect(detectMimeType("/x/w.xlsx", workbook)).toBe(XLSX_MIME);
    const t = officeText(workbook, "excel");
    expect(t).toContain("## Mapping & rules");
    expect(t).toContain("| Field | Rule |");
    expect(t).toContain("| TRUE |  | 42 |");
  });
});

// A lazy pattern searched to the end of the part from every opening tag that never closes, so these parts took
// seconds to minutes in process with no time limit (#4298), and a 64 MB part far longer. Each one finishes in
// milliseconds now. The time bound is generous: the old reader took over 25 seconds on the fastest of them.
const K = 200_000;
const WORKBOOK = '<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>';
const RELS = '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>';
const sheetOf = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;

function wordFile(document: string): Buffer {
  return zipOf([["[Content_Types].xml", "<Types/>"], ["word/document.xml", document, true]]);
}

function excelFile(parts: { workbook?: string; rels?: string; shared?: string; sheet?: string }): Buffer {
  return zipOf([
    ["[Content_Types].xml", "<Types/>"],
    ["xl/workbook.xml", parts.workbook ?? WORKBOOK, true],
    ["xl/_rels/workbook.xml.rels", parts.rels ?? RELS, true],
    ...(parts.shared === undefined ? [] : [["xl/sharedStrings.xml", parts.shared, true] as const]),
    ["xl/worksheets/sheet1.xml", parts.sheet ?? sheetOf('<row><c t="s"><v>0</v></c></row>'), true],
  ]);
}

const PATHOLOGICAL: ReadonlyArray<readonly [string, "word" | "excel", () => Buffer]> = [
  ["document.xml: tags that never reach their >", "word", () => wordFile(`<w:p>${"<a".repeat(K)}`)],
  ["document.xml: mc:Fallback that never closes", "word", () => wordFile("<mc:Fallback>".repeat(K))],
  ["document.xml: one long dotted tag name that never reaches its >", "word", () => wordFile(`<w:p><a${".a".repeat(K)}`)],
  ["document.xml: one long dashed tag name that never reaches its >", "word", () => wordFile(`<w:p><a${"-a".repeat(K)}`)],
  ["workbook.xml.rels: Relationship that never reaches its >", "excel", () => excelFile({ rels: "<Relationship".repeat(K) })],
  ["workbook.xml: sheet that never reaches its >", "excel", () => excelFile({ workbook: "<sheet".repeat(K) })],
  ["sharedStrings.xml: si that never closes", "excel", () => excelFile({ shared: "<si>".repeat(K) })],
  ["sharedStrings.xml: si that never reaches its >", "excel", () => excelFile({ shared: "<si".repeat(K) })],
  ["sharedStrings.xml: rPh that never closes", "excel", () => excelFile({ shared: `<si>${"<rPh>".repeat(K)}</si>` })],
  ["sharedStrings.xml: t that never closes", "excel", () => excelFile({ shared: `<si>${"<t>".repeat(K)}</si>` })],
  ["sharedStrings.xml: t that never reaches its >", "excel", () => excelFile({ shared: `<si>${"<t ".repeat(K)}</si>` })],
  ["sheet: row that never closes", "excel", () => excelFile({ sheet: sheetOf("<row>".repeat(K)) })],
  ["sheet: row that never reaches its >", "excel", () => excelFile({ sheet: sheetOf("<row".repeat(K)) })],
  ["sheet: c that never closes", "excel", () => excelFile({ sheet: sheetOf(`<row>${"<c>".repeat(K)}</row>`) })],
  ["sheet: c that never reaches its >", "excel", () => excelFile({ sheet: sheetOf(`<row>${"<c".repeat(K)}</row>`) })],
  ["sheet: v that never closes", "excel", () => excelFile({ sheet: sheetOf(`<row><c r="A1">${"<v>".repeat(K)}</c></row>`) })],
  ["sheet: a cell holding a long run of spaces", "excel", () =>
    excelFile({ sheet: sheetOf(`<row><c t="inlineStr"><is><t>a${" ".repeat(K * 4)}b</t></is></c></row>`) })],
];

describe("t-knowledge-office-readers: a file the reader is slow on cannot hold onboard or sync", () => {
  for (const [name, kind, make] of PATHOLOGICAL) {
    test(`${name}: read in linear time`, () => {
      const buf = make();
      const started = performance.now();
      officeText(buf, kind);
      expect(performance.now() - started).toBeLessThan(5_000);
    });
  }

  test("a large shared-string table is read whole, and fast", () => {
    const n = 200_000;
    const shared = Array.from({ length: n }, (_, i) => `<si><t>s${i}</t></si>`).join("");
    const cells = [0, 1, n - 1].map((i) => `<c t="s"><v>${i}</v></c>`).join("");
    const started = performance.now();
    const t = officeText(excelFile({ shared, sheet: sheetOf(`<row>${cells}</row>`) }), "excel");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(t).toContain(`| s0 | s1 | s${n - 1} |`);
  });

  test("onboard reads Word and Excel files in a child process: pathological parts are indexed and the batch goes on", () => {
    const proj = project();
    put(proj, "tags.docx", wordFile(`<w:p><w:r><w:t>WALLABY-4298</w:t></w:r></w:p>${"<a".repeat(K)}`));
    put(proj, "rels.xlsx", excelFile({ rels: `${RELS}${"<Relationship".repeat(K)}`, shared: "<si><t>BILBY-4298</t></si>" }));
    put(proj, "rules.md", "# Rules\n");
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(row(proj, "tags.docx").extraction.extractor).toEqual({ name: "builtin-ooxml", version: "1" });
    expect(text(proj, "tags.docx")).toContain("WALLABY-4298");
    expect(text(proj, "rels.xlsx")).toContain("BILBY-4298");
    expect(row(proj, "rules.md").extraction.state).toBe("extracted");
  });

  const sheetText = (cells: string) => officeText(excelFile({ sheet: sheetOf(`<row>${cells}</row>`) }), "excel");

  test("a cell in Excel's last column, XFD, is read in its place", () => {
    const columns = sheetText('<c r="XFD1"><v>7</v></c>').split("\n")[2].slice(2, -2).split(" | ");
    expect(columns.length).toBe(XLSX_COLUMNS_MAX);
    expect(columns.at(-1)).toBe("7");
  });

  test("a cell whose reference is missing or has no column letters takes the next column", () => {
    const t = sheetText('<c r="B1"><v>1</v></c><c><v>2</v></c><c r=""><v>3</v></c><c r="1"><v>4</v></c><c r="?"><v>5</v></c>');
    expect(t).toContain("|  | 1 | 2 | 3 | 4 | 5 |");
  });

  for (const [name, cells, line] of [
    ["XFE, the first column past it", '<c r="A1"><v>1</v></c><c r="XFE1"><v>7</v></c><c r="C1"><v>3</v></c>', "| 1 |  | 3 |"],
    ["xfe in lower case", '<c r="A1"><v>1</v></c><c r="xfe1"><v>7</v></c><c r="C1"><v>3</v></c>', "| 1 |  | 3 |"],
    ["ZZZZ", '<c r="A1"><v>1</v></c><c r="ZZZZ1"><v>7</v></c><c r="C1"><v>3</v></c>', "| 1 |  | 3 |"],
    ["an empty cell at XFE", '<c r="A1"><v>1</v></c><c r="XFE1"/><c r="C1"><v>3</v></c>', "| 1 |  | 3 |"],
    ["a cell with no reference after XFE", '<c r="A1"><v>1</v></c><c r="XFE1"><v>7</v></c><c><v>8</v></c><c r="C1"><v>3</v></c>', "| 1 |  | 3 |"],
    ["a cell with no reference after XFD", '<c r="XFD1"><v>7</v></c><c><v>8</v></c>', `|${"  |".repeat(XLSX_COLUMNS_MAX - 1)} 7 |`],
  ] as const) {
    test(`a cell past Excel's last column is skipped and the others keep their places: ${name}`, () => {
      expect(sheetText(cells).split("\n")[2]).toBe(line);
    });
  }

  test("onboard reads the rest of a workbook with a cell past column XFD", () => {
    const proj = project();
    const sheet = sheetOf('<row><c r="A1"><v>1</v></c><c r="ZZZZ1"><v>7</v></c></row><row><c r="B2"><v>2</v></c></row>');
    put(proj, "wide.xlsx", excelFile({ sheet }));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(row(proj, "wide.xlsx").extraction.state).toBe("extracted");
    expect(text(proj, "wide.xlsx")).toContain("| 1 |  |\n| --- | --- |\n|  | 2 |");
  });

  test("the child's text is cut at the output cap and recorded as truncated, as the in-process reader cut it", () => {
    const proj = project();
    const para = `<w:p><w:r><w:t>${"x".repeat(1000)}</w:t></w:r></w:p>`;
    put(proj, "long.docx", wordFile(para.repeat(Math.ceil(EXTRACT_OUTPUT_CHAR_CAP / 1000) + 10)));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    const r = row(proj, "long.docx");
    expect(r.extraction.state).toBe("extracted");
    expect(r.extraction.truncated).toBe(true);
    expect(r.extraction.chars).toBe(EXTRACT_OUTPUT_CHAR_CAP);
    expect(text(proj, "long.docx").length).toBe(EXTRACT_OUTPUT_CHAR_CAP);
  });

  test("the reader answers through the engine's own command, as a compiled binary runs it", () => {
    const proj = project();
    const read = (kind: string, input: Buffer) =>
      spawnSync(process.execPath, [join(DIST, "aidlc.ts"), "engine", "knowledge", "read-office", "--kind", kind, "--char-cap", "20"], {
        cwd: proj,
        input,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
    const word = read("word", fixture("spec.docx"));
    expect(word.status, word.stderr).toBe(0);
    expect(word.stdout.length).toBe(21);
    const broken = read("excel", wordFile("<w:document/>"));
    expect(broken.status).toBe(2);
    expect(broken.stderr).toBe("it has no workbook part");
  });
});
