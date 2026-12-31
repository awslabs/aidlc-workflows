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

const OFFICE_DOCUMENT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";

function relsTo(target: string, type = OFFICE_DOCUMENT): string {
  return `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${type}" Target="${target}"/></Relationships>`;
}

// The parts of a Word file whose main part is `main`, named by _rels/.rels as `target`.
function wordParts(main: string, target: string, type?: string): Array<readonly [string, string, boolean]> {
  return [
    ["[Content_Types].xml", `<Types><Override PartName="/${main}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`, true],
    ["_rels/.rels", relsTo(target, type), true],
    [main, "<w:document><w:body><w:p><w:r><w:t>Main part token KOALA-4640.</w:t></w:r></w:p></w:body></w:document>", true],
  ];
}

function wordAt(main: string, target: string, type?: string): Buffer {
  return zipOf(wordParts(main, target, type));
}

const run = (content: string) => `<w:r>${content}</w:r>`;
const words = (content: string) => run(`<w:t xml:space="preserve">${content}</w:t>`);
const para = (content: string, mark = "") => `<w:p><w:pPr><w:rPr>${mark}</w:rPr></w:pPr>${content}</w:p>`;
const from = (content: string) => `<w:moveFromRangeStart w:id="1" w:name="move1"/><w:moveFrom w:id="2" w:author="A">${content}</w:moveFrom><w:moveFromRangeEnd w:id="1"/>`;
const to = (content: string) => `<w:moveToRangeStart w:id="3" w:name="move1"/><w:moveTo w:id="4" w:author="A">${content}</w:moveTo><w:moveToRangeEnd w:id="3"/>`;
const FROM_MARK = '<w:moveFrom w:id="5" w:author="A"/>';
const TO_MARK = '<w:moveTo w:id="6" w:author="A"/>';
const grid = (rows: string[][]) => `<w:tbl>${rows.map((cells) => `<w:tr>${cells.map((c) => `<w:tc>${c}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
const CODES = [["Code", "Owner"], ["A1", "Ana"]];

const MOVES: ReadonlyArray<readonly [string, string, string]> = [
  ["a sentence",
    para(words("First.")) + para(from(words("Moved.")), FROM_MARK) + para(words("Second.")) + para(to(words("Moved.")), TO_MARK),
    "First.\n\nSecond.\nMoved."],
  ["a sentence edited after the move",
    para(from(words("Refunds take 14 days.")), FROM_MARK) + para(words("Policy. ") + to(words("Refunds take ")) + `<w:del w:id="7">${run("<w:delText>14</w:delText>")}</w:del><w:ins w:id="8">${words("30")}</w:ins>` + to(words(" days."))),
    "Policy. Refunds take 30 days."],
  ["part of a sentence, with a tab, a break and a nonbreaking hyphen in it",
    para(words("Keep ") + from(run("<w:t>10</w:t><w:noBreakHyphen/><w:t>20</w:t><w:tab/><w:t>days</w:t><w:br/><w:cr/>")) + words("this.")) + para(to(run("<w:t>10</w:t><w:noBreakHyphen/><w:t>20</w:t><w:tab/><w:t>days</w:t><w:br/><w:t>only</w:t>"))),
    "Keep this.\n10-20\tdays\nonly"],
  ["a paragraph that only carries the flag",
    para(words("Stays."), FROM_MARK) + para(words("Next.")),
    "Stays.\nNext."],
  ["a table, which leaves its empty grid",
    grid(CODES.map((cells) => cells.map((c) => para(from(words(c)), FROM_MARK)))) + para(words("Between.")) + grid(CODES.map((cells) => cells.map((c) => para(to(words(c)), TO_MARK)))),
    "|  |  |\n| --- | --- |\n|  |  |\n\nBetween.\n| Code | Owner |\n| --- | --- |\n| A1 | Ana |"],
  ["a cell's text, with the next value still under its heading",
    grid([[para(words("Code")), para(words("Owner"))], [para(from(words("A1")), FROM_MARK), para(words("Ana"))]]),
    "| Code | Owner |\n| --- | --- |\n|  | Ana |"],
  ["a text box that holds a move of its own",
    para(from(run(`<w:pict><w:txbxContent>${para(from(words("Inner.")))}${para(words("Box."))}</w:txbxContent></w:pict>`) + words("Outer."))) + para(words("After.")),
    "After."],
];

describe("t-knowledge-office-readers: the knowledge index reads Word and Excel files itself", () => {
  test("an Excel workbook is read: every sheet in order, shared strings, a formula's result, a multi-line cell", () => {
    const proj = project();
    put(proj, "mapping.xlsx", fixture("mapping.xlsx"));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    const r = row(proj, "mapping.xlsx");
    expect(r.extraction.state).toBe("extracted");
    expect(r.extraction.extractor).toEqual({ name: "builtin-ooxml", version: "6" });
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

  test("a Word nonbreaking hyphen is read as a plain hyphen", () => {
    const document = "<w:document><w:body><w:p><w:r><w:t>Retention: 10</w:t><w:noBreakHyphen/><w:t>20 days</w:t></w:r></w:p></w:body></w:document>";
    expect(officeText(wordFile(document), "word")).toBe("Retention: 10-20 days");
  });

  for (const [name, body, expected] of MOVES) {
    test(`a move made with Track Changes is read as accepted: ${name}`, () => {
      expect(officeText(wordFile(`<w:document><w:body>${body}</w:body></w:document>`), "word")).toBe(expected);
    });
  }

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

  // Word on the web can save the main part as word/document2.xml (#4640). The package's _rels/.rels names it.
  test("a Word document whose main part is word/document2.xml is recognised and read", () => {
    const proj = project();
    const buf = wordAt("word/document2.xml", "/word/document2.xml");
    expect(detectMimeType("/x/web.docx", buf)).toBe(WORD_DOCX_MIME);
    expect(officeText(buf, "word")).toBe("Main part token KOALA-4640.");
    put(proj, "web.docx", buf);
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(row(proj, "web.docx").extraction.state).toBe("extracted");
    expect(text(proj, "web.docx")).toContain("KOALA-4640");
  });

  test("the main part is the one the relationships name, however the target is written", () => {
    for (const target of ["word/document2.xml", "/word/document2.xml", "./word/document2.xml"]) {
      expect(officeText(wordAt("word/document2.xml", target), "word"), target).toContain("KOALA-4640");
    }
    const strict = wordAt("word/document2.xml", "word/document2.xml", "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument");
    expect(detectMimeType("/x/strict.docx", strict)).toBe(WORD_DOCX_MIME);
    // A stale word/document.xml beside the main part is not what the document says.
    const both = zipOf([...wordParts("word/document2.xml", "word/document2.xml"), ["word/document.xml", "<w:document><w:body><w:p><w:r><w:t>STALE</w:t></w:r></w:p></w:body></w:document>"]]);
    expect(officeText(both, "word")).toBe("Main part token KOALA-4640.");
    // Relationships that name no main part leave word/document.xml as the main part, as before.
    const other = zipOf([["[Content_Types].xml", "<Types/>"], ["_rels/.rels", '<Relationships><Relationship Id="rId1" Type="x/core-properties" Target="docProps/core.xml"/></Relationships>'], ["word/document.xml", "<w:p><w:r><w:t>PLAIN</w:t></w:r></w:p>"]]);
    expect(officeText(other, "word")).toBe("PLAIN");
  });

  test("a .docx whose named main part is missing, outside word/ or external is still not Word, and is refused", () => {
    const missing = zipOf(wordParts("word/document2.xml", "word/document2.xml").filter(([name]) => name !== "word/document2.xml"));
    const slides = zipOf([["[Content_Types].xml", "<Types/>"], ["_rels/.rels", relsTo("ppt/presentation.xml")], ["ppt/presentation.xml", "<p:presentation/>"]]);
    const external = zipOf([["[Content_Types].xml", "<Types/>"], ["_rels/.rels", relsTo("word/document2.xml").replace("/>", ' TargetMode="External"/>')], ["word/document2.xml", "<w:p/>"]]);
    const climbs = zipOf([["[Content_Types].xml", "<Types/>"], ["_rels/.rels", relsTo("word/../evil.xml")], ["word/../evil.xml", "<w:p/>"]]);
    for (const [name, buf] of [["missing", missing], ["slides", slides], ["external", external], ["climbs", climbs]] as const) {
      expect(detectMimeType(`/x/${name}.docx`, buf), name).toBe("application/octet-stream");
    }
    const proj = project();
    put(proj, "missing.docx", missing);
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(row(proj, "missing.docx").extraction.state).toBe("extraction_failed");
    expect(syncDocuments(proj, DEFAULT_SPACE, NOW).changes.some((change) => change.change === "retried")).toBe(false);
  });

  test("a document2.xml file refused before is read on the next sync, once", () => {
    const proj = project();
    put(proj, "web.docx", wordAt("word/document2.xml", "word/document2.xml"));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    // What the index held for it before: not an Office zip AI-DLC can open.
    const index = readIndex(proj, DEFAULT_SPACE);
    index.documents[0].extraction = {
      state: "extraction_failed",
      extractor: { name: "builtin-ooxml", version: "1" },
      reason: "it is not a Word or Excel file AI-DLC can open (it may be password-protected or in an older format)",
      detectedType: "application/octet-stream",
      source_revision: index.documents[0].sha256,
    };
    delete index.documents[0].content;
    delete index.documents[0].content_sha256;
    writeIndex(proj, DEFAULT_SPACE, index);
    const first = syncDocuments(proj, DEFAULT_SPACE, NOW).changes;
    expect(first.filter((change) => change.change === "retried").map((change) => change.path)).toEqual(["documents/web.docx"]);
    expect(row(proj, "web.docx").extraction.state).toBe("extracted");
    expect(text(proj, "web.docx")).toContain("KOALA-4640");
    expect(syncDocuments(proj, DEFAULT_SPACE, NOW).changes.some((change) => change.change === "retried")).toBe(false);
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

  test("a carriage return stored as _x000D_ reads like a line break, and a typed _x000D_ reads as typed", () => {
    const workbook = excelFile({
      workbook: '<workbook><sheets><sheet name="Notes_x000D__x000A_&amp;amp;_x0041_" r:id="rId1"/></sheets></workbook>',
      shared: "<si><t>Line one_x000D_</t><t>\nLine two</t></si><si><t>the code _x005F_x000d_ itself</t></si>",
      sheet: sheetOf(
        '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c t="inlineStr"><is><t>a_x000D_\nb</t></is></c><c t="str"><f>x</f><v>c_x000D_\nd</v></c><c t="inlineStr"><is><t>e_x000D_f</t></is></c></row>',
      ),
    });
    const t = officeText(workbook, "excel");
    expect(t).toContain("## Notes / &amp;A\n");
    expect(t).toContain("| Line one / Line two | the code _x000d_ itself | a / b | c / d | e / f |");
    expect(t).not.toMatch(/_x000D_|\r/);
  });

  test("a typed _x000D_ in a Word document is read as typed", () => {
    expect(officeText(wordFile("<w:body><w:p><w:r><w:t>the code _x000D_ itself</w:t></w:r></w:p></w:body>"), "word"))
      .toContain("the code _x000D_ itself");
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
  ["footnotes.xml: a footnote that never closes", "word", () => zipOf([
    ["[Content_Types].xml", "<Types/>"],
    ["word/document.xml", '<w:p><w:footnoteReference w:id="1"/></w:p>', true],
    ["word/_rels/document.xml.rels", '<Relationships><Relationship Id="rId1" Type="x/footnotes" Target="footnotes.xml"/></Relationships>'],
    ["word/footnotes.xml", '<w:footnote w:id="1">'.repeat(K), true],
  ])],
  ["_rels/.rels: Relationship that never reaches its >", "word", () =>
    zipOf([["_rels/.rels", "<Relationship".repeat(K), true], ["word/document.xml", "<w:p/>", true]])],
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

describe("t-knowledge-office-readers: an empty shared string keeps its place, however it is written", () => {
  const read = (items: string[], prefix = "") => {
    const cells = items.map((_, i) => `<c t="s"><v>${i}</v></c>`).join("");
    const shared = `<${prefix}sst>${items.join("")}</${prefix}sst>`;
    return officeText(excelFile({ shared, sheet: sheetOf(`<row>${cells}<c><v>9</v></c></row>`) }), "excel");
  };
  const PLACES: ReadonlyArray<readonly [string, ReadonlyArray<string | null>, string]> = [
    ["first", [null, "Region", "Owner"], "|  | Region | Owner | 9 |"],
    ["in the middle", ["Region", null, "Owner"], "| Region |  | Owner | 9 |"],
    ["last", ["Region", "Owner", null], "| Region | Owner |  | 9 |"],
    ["two in a row", ["Region", null, null, "Owner"], "| Region |  |  | Owner | 9 |"],
  ];
  for (const [prefix, empties] of [["", ["<si></si>", "<si/>", "<si />"]], ["x:", ["<x:si></x:si>", "<x:si/>", "<x:si />"]]] as const) {
    for (const empty of empties) {
      for (const [place, strings, expected] of PLACES) {
        test(`${empty} ${place}`, () => {
          const items = strings.map((s) => (s === null ? empty : `<${prefix}si><${prefix}t>${s}</${prefix}t></${prefix}si>`));
          expect(read(items, prefix)).toBe(`## S\n\n${expected}\n| --- |${" --- |".repeat(strings.length)}`);
        });
      }
    }
  }

  test("a list with no empty string reads each string in its place", () => {
    const items = ["<si><t>Region</t></si>", '<si><t xml:space="preserve">Own</t><phoneticPr fontId="1"/></si>', "<si><r><t>No</t></r><r><t>rth</t></r></si>"];
    expect(read(items)).toBe("## S\n\n| Region | Own | North | 9 |\n| --- | --- | --- | --- |");
  });
});

// Excel stores a date as a count of days and says it is one only in the cell's number format, so a due date was read
// as 46381. The counts here are Excel's own: 46381 is 25 December 2026, and .604166666666667 of a day is 14:30.
describe("t-knowledge-office-readers: an Excel date is read as a date", () => {
  const stylesOf = (formats: ReadonlyArray<number | string>) =>
    `<styleSheet><numFmts>${formats.map((f, i) => typeof f === "string" ? `<numFmt numFmtId="${164 + i}" formatCode="${f.replaceAll('"', "&quot;")}"/>` : "").join("")}</numFmts>` +
    `<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/>${formats.map((f, i) => `<xf numFmtId="${typeof f === "string" ? 164 + i : f}" applyNumberFormat="1"/>`).join("")}</cellXfs>` +
    '<dxfs><dxf><numFmt numFmtId="164" formatCode="0.00"/></dxf></dxfs></styleSheet>';
  // One row, a cell for each [format, stored value].
  const shown = (cells: ReadonlyArray<readonly [number | string, string]>, workbook = WORKBOOK): string[] => {
    const book = zipOf([
      ["[Content_Types].xml", "<Types/>"],
      ["xl/workbook.xml", workbook],
      ["xl/_rels/workbook.xml.rels", RELS.replace("</Rel", '<Relationship Id="rId2" Target="styles.xml"/></Rel')],
      ["xl/styles.xml", stylesOf(cells.map(([format]) => format))],
      ["xl/worksheets/sheet1.xml", sheetOf(`<row>${cells.map(([, v], i) => `<c s="${i + 1}"><v>${v}</v></c>`).join("")}</row>`)],
    ]);
    return officeText(book, "excel").split("\n")[2].slice(2, -2).split(" | ");
  };

  test("Excel's own date and time formats, and a sheet's custom ones", () => {
    expect(shown([
      [14, "46381"], [22, "46381.604166666664"], [20, "0.604166666666667"], [21, "46381.604224537"],
      ["yyyy\\-mm\\-dd", "46381"], ['[$-409]d" of "mmmm yyyy;@', "46381"], ["mmm", "46381"],
      ["dd/mm/yyyy h:mm AM/PM", "46381.604166666664"], ["[h]:mm", "1.5"],
    ])).toEqual([
      "2026-12-25", "2026-12-25 14:30", "14:30", "14:30:05",
      "2026-12-25", "2026-12-25", "2026-12-25",
      "2026-12-25 14:30", "36:00",
    ]);
  });

  test("a number stays the number the file stores, whatever letters its format quotes", () => {
    expect(shown([
      [0, "46381"], [9, "0.15"], [44, "46381"], ['0" days"', "46381"], ["0\\d", "46381"], ["[Red]0.00", "46381"], ["0.00E+00", "46381"], ["_d0", "46381"],
    ])).toEqual(["46381", "0.15", "46381", "46381", "46381", "46381", "46381", "46381"]);
  });

  test("a date shown with no time keeps its own day however late the time it hides", () => {
    expect(shown([[14, "46381.999999"]])).toEqual(["2026-12-25"]);
  });

  test("the first days of 1900, the workbook that counts from 1904, and a count with no date", () => {
    expect(shown([[14, "1"], [14, "59"], [14, "60"], [14, "61"], [14, "2958465"]]))
      .toEqual(["1900-01-01", "1900-02-28", "1900-02-29", "1900-03-01", "9999-12-31"]);
    expect(shown([[14, "44919"]], WORKBOOK.replace("<sheets>", '<workbookPr date1904="1"/><sheets>'))).toEqual(["2026-12-25"]);
    expect(shown([[14, "0"], [14, "-3"], [14, "2958466"], [14, "1e300"]])).toEqual(["0", "-3", "2958466", "1e300"]);
  });

  test("a workbook with no styles, and a cell that names a style it does not have, read as before", () => {
    expect(officeText(excelFile({ sheet: sheetOf('<row><c s="7"><v>46381</v></c></row>') }), "excel")).toContain("| 46381 |");
  });
});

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
    expect(row(proj, "tags.docx").extraction.extractor).toEqual({ name: "builtin-ooxml", version: "6" });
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

// A Word file keeps its notes in parts of their own, so a condition a contract or a requirement puts in a footnote was
// left out, and the document was still `extracted` with no warning.
describe("t-knowledge-office-readers: a Word file's footnotes and endnotes are read", () => {
  const NOTE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const run = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
  const ref = (kind: "footnote" | "endnote", id: number) => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;
  const note = (kind: "footnote" | "endnote", id: number, ...paras: string[]) =>
    `<w:${kind} w:id="${id}">${paras.map((p) => `<w:p><w:r><w:${kind}Ref/></w:r>${run(` ${p}`)}</w:p>`).join("")}</w:${kind}>`;
  const separator = '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>';
  const file = (body: string, footnotes: string, endnotes = "", targets = ["footnotes.xml", "endnotes.xml"]) => zipOf([
    ["[Content_Types].xml", "<Types/>"],
    ["word/document.xml", `<w:document><w:body>${body}</w:body></w:document>`, true],
    ["word/_rels/document.xml.rels", `<Relationships><Relationship Id="rId1" Type="${NOTE_REL}footnotes" Target="${targets[0]}"/><Relationship Id="rId2" Type="${NOTE_REL}endnotes" Target="${targets[1]}"/></Relationships>`],
    [`word/${targets[0].replace("/word/", "")}`, `<w:footnotes>${separator}${footnotes}</w:footnotes>`, true],
    ["word/endnotes.xml", `<w:endnotes>${endnotes}</w:endnotes>`, true],
  ]);

  test("each note is marked where it belongs and written after the text, footnotes and endnotes numbered together", () => {
    const proj = project();
    const body = `<w:p>${run("Refunds take 14 days")}${ref("footnote", 2)}${run(".")}</w:p>` +
      `<w:tbl><w:tr><w:tc><w:p>${run("Limit")}${ref("endnote", 1)}</w:p></w:tc></w:tr></w:tbl>` +
      `<w:p>${run("Fees apply")}${ref("footnote", 1)}${run(", as above")}${ref("footnote", 2)}</w:p>`;
    put(proj, "contract.docx", file(body, note("footnote", 1, "Except in Aqaba.") + note("footnote", 2, "Business days only.", "Token NUTHATCH-3127."), note("endnote", 1, "Per customer.")));
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(text(proj, "contract.docx")).toBe([
      "Refunds take 14 days[^1].",
      "| Limit[^2] |",
      "| --- |",
      "",
      "Fees apply[^3], as above[^1]",
      "",
      "[^1]: Business days only. Token NUTHATCH-3127.",
      "[^2]: Per customer.",
      "[^3]: Except in Aqaba.",
    ].join("\n"));
  });

  test("a note whose reference was deleted with Track Changes, or that nothing refers to, is not read", () => {
    const body = `<w:p>${run("Kept")}<w:del w:id="9"><w:r><w:delText>gone</w:delText></w:r>${ref("footnote", 1)}</w:del>${ref("footnote", 2)}</w:p>`;
    const notes = note("footnote", 1, "Deleted.") + note("footnote", 2, "Stays.") + note("footnote", 3, "Orphan.");
    expect(officeText(file(body, notes), "word")).toBe("Kept[^1]\n\n[^1]: Stays.");
  });

  test("a note in text moved with Track Changes is read once and numbered at its new place", () => {
    const body = `<w:p><w:moveFrom w:id="1">${run("Fees")}${ref("footnote", 1)}</w:moveFrom>${run("Refunds")}${ref("footnote", 2)}</w:p>` +
      `<w:p><w:moveTo w:id="2">${run("Fees")}${ref("footnote", 1)}</w:moveTo></w:p>`;
    expect(officeText(file(body, note("footnote", 1, "Per order.") + note("footnote", 2, "Business days.")), "word"))
      .toBe("Refunds[^1]\nFees[^2]\n\n[^1]: Business days.\n[^2]: Per order.");
  });

  test("the notes part is the one the relationships name; a reference to a note that is not there leaves no mark", () => {
    const body = `<w:p>${run("A")}${ref("footnote", 1)}${ref("footnote", 8)}</w:p>`;
    for (const target of ["footnotes2.xml", "/word/footnotes2.xml"]) {
      expect(officeText(file(body, note("footnote", 1, "One.")), "word"), "footnotes.xml").toBe("A[^1]\n\n[^1]: One.");
      expect(officeText(file(body, note("footnote", 1, "Two."), "", [target, "endnotes.xml"]), "word"), target).toBe("A[^1]\n\n[^1]: Two.");
    }
  });

  // Notes, and symbols with check boxes, powers and equations, are read by one function: this holds the two together.
  test("a symbol, a check box, a power and an equation are read in a note as they are in the text", () => {
    const marks = `${run("Paid ")}<w:r><w:sym w:font="Wingdings" w:char="F0FC"/></w:r>${run(", signed ")}` +
      '<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox><w:checked/></w:checkBox></w:ffData></w:fldChar></w:r>' +
      `${run(", at most 10")}<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>6</w:t></w:r>${run(" records, fee ")}` +
      "<m:oMath><m:f><m:num><m:r><m:t>amount</m:t></m:r></m:num><m:den><m:r><m:t>100</m:t></m:r></m:den></m:f></m:oMath>";
    const seen = "Paid \u2714, signed \u2612, at most 10\u2076 records, fee (amount/100)";
    const own = (kind: "footnote" | "endnote") => `<w:${kind} w:id="1"><w:p>${marks}</w:p></w:${kind}>`;
    expect(officeText(file(`<w:p>${marks}${ref("footnote", 1)}${ref("endnote", 1)}</w:p>`, own("footnote"), own("endnote")), "word"))
      .toBe(`${seen}[^1][^2]\n\n[^1]: ${seen}\n[^2]: ${seen}`);
  });

  test("a symbol deleted with Track Changes in a note, or together with a note's reference, is not read", () => {
    const sym = (char: string) => `<w:r><w:sym w:font="Wingdings" w:char="${char}"/></w:r>`;
    const own = `<w:footnote w:id="1"><w:p>${run("Export to PDF: ")}<w:del w:id="7">${sym("F0FC")}</w:del><w:ins w:id="8">${sym("F0FB")}</w:ins></w:p></w:footnote>`;
    const body = `<w:p>${run("Limit")}<w:del w:id="9">${sym("F0FC")}${ref("footnote", 2)}</w:del>${ref("footnote", 1)}</w:p>`;
    expect(officeText(file(body, own + note("footnote", 2, "Gone.")), "word")).toBe("Limit[^1]\n\n[^1]: Export to PDF: \u2717");
  });
});

// Word shows these to a person and stores none of them as text: an inserted symbol is an element naming a font
// and a code, a form's check box is a field with a state, a power is formatting, and an equation keeps its
// fraction and its power as structure. Real files read "Export to CSV | (nothing)", "checked: (nothing)",
// 10 to the sixth as 106 and amount over 100 as amount100.
describe("t-knowledge-office-readers: a Word file's symbols, check boxes, powers and equations are read as a person sees them", () => {
  const read = (body: string) => officeText(wordFile(`<w:document><w:body>${body}</w:body></w:document>`), "word");
  const run = (text: string, props = "") =>
    `<w:r>${props === "" ? "" : `<w:rPr>${props}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r>`;
  const sym = (font: string, char: string) => `<w:r><w:sym w:font="${font}" w:char="${char}"/></w:r>`;
  const para = (inner: string) => `<w:p>${inner}</w:p>`;
  const mr = (text: string) => `<m:r><m:t>${text}</m:t></m:r>`;
  const math = (inner: string) => para(`<m:oMath>${inner}</m:oMath>`);

  test("an inserted symbol is read as its sign, in a table cell too", () => {
    const cellOf = (inner: string) => `<w:tc>${para(inner)}</w:tc>`;
    const table = "<w:tbl>" +
      `<w:tr>${cellOf(run("Feature"))}${cellOf(run("In scope"))}</w:tr>` +
      `<w:tr>${cellOf(run("Export to CSV"))}${cellOf(sym("Wingdings", "F0FC"))}</w:tr>` +
      `<w:tr>${cellOf(run("Export to PDF"))}${cellOf(sym("Wingdings", "F0FB"))}</w:tr></w:tbl>`;
    expect(read(table).split("\n")).toEqual([
      "| Feature | In scope |", "| --- | --- |", "| Export to CSV | ✔ |", "| Export to PDF | ✗ |",
    ]);
    expect(read(para(sym("Wingdings", "F0FE") + run(" Signed off ") + sym("Wingdings", "F0A8") + run(" Deployed"))))
      .toBe("☑ Signed off ☐ Deployed");
    expect(read(para(sym("Wingdings 2", "F052") + sym("Wingdings 2", "0051") + sym("wingdings 2", "F050")))).toBe("☑☒✓");
    expect(read(para(run("Uptime ") + sym("Symbol", "F0B3") + run(" 99.9%, drift ") + sym("Symbol", "F0B1") + run(" 2 ms"))))
      .toBe("Uptime ≥ 99.9%, drift ± 2 ms");
  });

  test("a symbol with no reading is marked, never dropped; one from an ordinary font is its own character", () => {
    expect(read(para(run("Monitoring") + sym("Wingdings", "F021") + run("ISO14644")))).toBe("Monitoring\uFFFDISO14644");
    expect(read(para(run("A") + sym("Some Dingbats", "F041") + run("B")))).toBe("A\uFFFDB");
    expect(read(para(run("caf") + sym("Arial", "00E9")))).toBe("café");
    expect(read(para(run("done ") + sym("Segoe UI Symbol", "2713")))).toBe("done ✓");
    // A code that is no number names no character.
    expect(read(para(run("A") + '<w:r><w:sym w:font="Wingdings" w:char="zz"/></w:r><w:r><w:sym w:font="Wingdings"/></w:r>' + run("B")))).toBe("AB");
  });

  test("a form's check box is read with its state: checked, else its default, else clear", () => {
    const box = (inner: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="Check1"/><w:enabled/>${inner}</w:ffData></w:fldChar></w:r>` +
      '<w:r><w:instrText xml:space="preserve"> FORMCHECKBOX </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>';
    expect(read(
      para(run("Security review: ") + box('<w:checkBox><w:sizeAuto/><w:default w:val="0"/><w:checked/></w:checkBox>')) +
        para(run("Load test: ") + box('<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>')) +
        para(run("Backups: ") + box('<w:checkBox><w:default w:val="1"/></w:checkBox>')) +
        para(run("Rollback plan: ") + box('<w:checkBox><w:default w:val="1"/><w:checked w:val="0"/></w:checkBox>')) +
        para(run("Runbook: ") + box("<w:checkBox/>")),
    )).toBe("Security review: ☒\nLoad test: ☐\nBackups: ☒\nRollback plan: ☐\nRunbook: ☐");
    // A text field's default is not a box, and a content control's box is already text.
    expect(read(para(
      run("Name: ") + '<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:textInput><w:default w:val="n/a"/></w:textInput></w:ffData></w:fldChar></w:r>' +
        '<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/></w14:checkbox></w:sdtPr><w:sdtContent>' + run("☒") + "</w:sdtContent></w:sdt>",
    ))).toBe("Name: ☒");
  });

  test("a symbol or a form's check box deleted with Track Changes is not read, and the one put in its place is", () => {
    const del = (inner: string) => `<w:del w:id="1" w:author="A">${inner}</w:del>`;
    const ins = (inner: string) => `<w:ins w:id="2" w:author="A">${inner}</w:ins>`;
    const box = '<w:r><w:fldChar w:fldCharType="begin"><w:ffData><w:checkBox><w:checked/></w:checkBox></w:ffData></w:fldChar></w:r>';
    const endDeleted = '<w:pPr><w:rPr><w:del w:id="3" w:author="A"/></w:rPr></w:pPr>';
    expect([
      read(para(run("Export to PDF: ") + del(sym("Wingdings", "F0FC")) + ins(sym("Wingdings", "F0FB")))),
      read(para(run("Load test") + del(box))),
      // The mark of a deleted paragraph end wraps nothing, so the symbol after it is still read.
      read(para(endDeleted + sym("Wingdings", "F0FC"))),
    ]).toEqual(["Export to PDF: \u2717", "Load test", "\u2714"]);
  });

  test("raised and lowered digits are read in that form; other raised text is read as before", () => {
    const up = '<w:vertAlign w:val="superscript"/>';
    const down = '<w:vertAlign w:val="subscript"/>';
    expect(read(para(run("Maximum records per tenant: 10") + run("6", up)))).toBe("Maximum records per tenant: 10⁶");
    expect(read(para(run("Area in m") + run("2", up) + run(", CO") + run("2", down) + run(" below 10") + run("-3", up) + run(", delay 2") + run("n", up))))
      .toBe("Area in m², CO₂ below 10⁻³, delay 2ⁿ");
    expect(read(para(run("Due on the 1") + run("st", up) + run(" of March, Acme") + run("TM", up)))).toBe("Due on the 1st of March, AcmeTM");
    expect(read(para(run("x") + run("2", '<w:vertAlign w:val="baseline"/>')))).toBe("x2");
    // A paragraph mark's own properties and the formatting from before a tracked change raise nothing.
    expect(read(`<w:p><w:pPr><w:rPr>${up}</w:rPr></w:pPr>${run("Limit 10")}${run("6")}</w:p>`)).toBe("Limit 106");
    expect(read(para(run("Limit 10") + run("6", `<w:rPrChange><w:rPr>${up}</w:rPr></w:rPrChange>`)))).toBe("Limit 106");
    expect(read(para(run("10") + run("6", up) + run("0")))).toBe("10⁶0");
  });

  test("an equation is read on one line: a fraction, a power, an index, a root and its brackets", () => {
    const frac = (num: string, den: string) => `<m:f><m:fPr/><m:num>${num}</m:num><m:den>${den}</m:den></m:f>`;
    const sup = (base: string, power: string) => `<m:sSup><m:e>${base}</m:e><m:sup>${power}</m:sup></m:sSup>`;
    const sub = (base: string, index: string) => `<m:sSub><m:e>${base}</m:e><m:sub>${index}</m:sub></m:sSub>`;
    expect(read(math(mr("fee=") + frac(mr("amount"), mr("100"))))).toBe("fee=(amount/100)");
    expect(read(math(mr("d=") + sup(mr("2"), mr("n"))))).toBe("d=2ⁿ");
    expect(read(math(sup(mr("e"), mr("x")) + mr("+") + sub(mr("a"), mr("0")) + mr("+") + sub(mr("a"), mr("k"))))).toBe("e^(x)+a₀+a_(k)");
    expect(read(math(
      mr("x=") + frac(
        mr("-b±") + `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>${sup(mr("b"), mr("2"))}${mr("-4ac")}</m:e></m:rad>`,
        mr("2a"),
      ),
    ))).toBe("x=((-b±√(b²-4ac))/(2a))");
    expect(read(math(`<m:rad><m:deg>${mr("3")}</m:deg><m:e>${mr("v")}</m:e></m:rad>`))).toBe("√[3](v)");
    expect(read(math(`<m:d><m:e>${mr("a+b")}</m:e></m:d>` + mr("c")))).toBe("(a+b)c");
    expect(read(math(`<m:d><m:dPr><m:begChr m:val="["/><m:endChr m:val=")"/><m:sepChr m:val=";"/></m:dPr><m:e>${mr("0")}</m:e><m:e>${mr("1")}</m:e></m:d>`)))
      .toBe("[0;1)");
    expect(read(math(
      `<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub>${mr("i=1")}</m:sub><m:sup>${mr("n")}</m:sup><m:e>${sub(mr("x"), mr("i"))}</m:e></m:nary>`,
    ))).toBe("∑_(i=1)ⁿ x_(i)");
    // Text around an equation, and a shape's own formula list, read as before.
    expect(read(para(run("Late fee: ") + `<m:oMath>${frac(mr("1"), mr("12"))}</m:oMath>` + run(" of annual")))).toBe("Late fee: (1/12) of annual");
    expect(read(para('<w:r><w:pict><v:shapetype><v:formulas><v:f eqn="sum 1 2 3"/></v:formulas></v:shapetype></w:pict></w:r>' + run("Kept"))))
      .toBe("Kept");
    // An equation cut off inside a part keeps the text it had.
    expect(read(para("<m:oMath><m:f><m:num>" + mr("a") + "</m:oMath>" + run(" end")))).toBe("a end");
  });

  test("a stack without a bar, as in a binomial, is read with a space and not as a division", () => {
    const stack = (type: string, over: string, under: string) =>
      `<m:f><m:fPr><m:type m:val="${type}"/><m:ctrlPr><w:rPr/></m:ctrlPr></m:fPr><m:num>${mr(over)}</m:num><m:den>${mr(under)}</m:den></m:f>`;
    expect([
      read(math(`<m:d><m:dPr><m:ctrlPr><w:rPr/></m:ctrlPr></m:dPr><m:e>${stack("noBar", "n", "k")}</m:e></m:d>`)),
      read(math(stack("noBar", "10", "2"))),
      // Any other type is a division: this one is a fraction Word sets on one line.
      read(math(stack("lin", "1", "2"))),
    ]).toEqual(["(n k)", "(10 2)", "(1/2)"]);
  });
});

// A merged cell is one w:tc in the markup: gridSpan says how many grid columns it covers, gridBefore how many a
// row skips before its first cell. Read as one column each, they moved every later value left, under the wrong
// heading, and the document was still `extracted` with no warning (#4639). Each now takes its columns, with the
// value in the first and the rest blank, as the Excel reader stores a merged range.
describe("t-knowledge-office-readers: a merged Word cell keeps every value under its own heading", () => {
  const cellOf = (value: string, props = "") =>
    `<w:tc>${props === "" ? "" : `<w:tcPr>${props}</w:tcPr>`}${value === "" ? "<w:p/>" : `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`}</w:tc>`;
  const span = (n: string) => `<w:gridSpan w:val="${n}"/>`;
  const rowOf = (cells: string, props = "") => `<w:tr>${props === "" ? "" : `<w:trPr>${props}</w:trPr>`}${cells}</w:tr>`;
  const docOf = (body: string) =>
    wordFile(`<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Before</w:t></w:r></w:p><w:tbl>${body}</w:tbl></w:body></w:document>`);
  const lines = (buf: Buffer) => officeText(buf, "word").split("\n").filter((line) => line.startsWith("|"));

  // The issue's table: two years merged over their quarters, and Region and Owner merged down over the quarter row.
  const QUARTERS = docOf(
    rowOf(cellOf("Region", '<w:vMerge w:val="restart"/>') + cellOf("2025", span("2")) + cellOf("2026", span("2")) +
      cellOf("Owner", '<w:vMerge w:val="restart"/>')) +
      rowOf(cellOf("", "<w:vMerge/>") + ["Q3", "Q4", "Q1", "Q2"].map((q) => cellOf(q)).join("") + cellOf("", "<w:vMerge/>")) +
      rowOf(["North", "10", "20", "30", "40", "Ana"].map((v) => cellOf(v)).join("")),
  );

  test("columns merged in the header row, and cells merged down, as onboard and show store them", () => {
    const proj = project();
    put(proj, "quarters.docx", QUARTERS);
    expect(onboard(proj, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
    expect(row(proj, "quarters.docx").extraction.state).toBe("extracted");
    expect(text(proj, "quarters.docx")).toBe([
      "Before",
      "| Region | 2025 |  | 2026 |  | Owner |",
      "| --- | --- | --- | --- | --- | --- |",
      "|  | Q3 | Q4 | Q1 | Q2 |  |",
      "| North | 10 | 20 | 30 | 40 | Ana |",
    ].join("\n"));
  });

  test("a cell merged across columns in a body row, at its start, middle and end", () => {
    const heads = rowOf(["A", "B", "C", "D"].map((v) => cellOf(v)).join(""));
    expect(lines(docOf(heads + rowOf(cellOf("ab", span("2")) + cellOf("c") + cellOf("d")) +
      rowOf(cellOf("a") + cellOf("bc", span("2")) + cellOf("d")) + rowOf(cellOf("a") + cellOf("b") + cellOf("cd", span("2"))) +
      rowOf(cellOf("all", span("4")))))).toEqual([
      "| A | B | C | D |",
      "| --- | --- | --- | --- |",
      "| ab |  | c | d |",
      "| a | bc |  | d |",
      "| a | b | cd |  |",
      "| all |  |  |  |",
    ]);
  });

  test("a row that starts past the first grid column (gridBefore) keeps its cells under their headings", () => {
    expect(lines(docOf(rowOf(["A", "B", "C"].map((v) => cellOf(v)).join("")) +
      rowOf(cellOf("b") + cellOf("c"), '<w:gridBefore w:val="1"/>') + rowOf(cellOf("c"), '<w:gridBefore w:val="2"/><w:gridAfter w:val="0"/>') +
      rowOf(cellOf("a") + cellOf("b"), '<w:gridBefore w:val="0"/><w:gridAfter w:val="1"/>')))).toEqual([
      "| A | B | C |",
      "| --- | --- | --- |",
      "|  | b | c |",
      "|  |  | c |",
      "| a | b |  |",
    ]);
  });

  test("a span inside a nested table, or in a tracked change's old properties, does not widen the outer cell", () => {
    const nested = `<w:tbl>${rowOf(cellOf("in", span("3")))}</w:tbl>`;
    const outer = `<w:tc><w:p><w:r><w:t>x</w:t></w:r></w:p>${nested}</w:tc>`;
    const changed = `<w:tcPrChange w:id="1"><w:tcPr>${span("3")}</w:tcPr></w:tcPrChange>`;
    expect(lines(docOf(rowOf(cellOf("A") + cellOf("B")) + rowOf(outer + cellOf("b")) + rowOf(cellOf("a", changed) + cellOf("b")) +
      rowOf(cellOf("ab", span("2") + changed) + cellOf("c"))))).toEqual([
      "| A | B |  |",
      "| --- | --- | --- |",
      "| x / in | b |  |",
      "| a | b |  |",
      "| ab |  | c |",
    ]);
  });

  test("a span that is not a whole number of one or more reads as one column; a huge one is capped", () => {
    const heads = rowOf(cellOf("A") + cellOf("B"));
    for (const val of ["0", "-2", "abc", ""]) {
      expect(lines(docOf(heads + rowOf(cellOf("a", span(val)) + cellOf("b")))), val).toEqual(["| A | B |", "| --- | --- |", "| a | b |"]);
    }
    const huge = lines(docOf(heads + rowOf(cellOf("a", span("999999999")) + cellOf("b"))));
    expect(huge[2].split(" | ").length).toBe(1001);
    expect(huge[2].endsWith("| b |")).toBe(true);
    // Many wide merges in one row stop adding blanks at the cap: its 100 cells and 999 blanks, not 100,000 columns.
    const wide = lines(docOf(rowOf(cellOf("w", span("1000")).repeat(100)) + rowOf(cellOf("x")).repeat(200)));
    expect(wide[0].split(" | ").length).toBe(1099);
    expect(wide).toHaveLength(202);
  });

  test("the blanks a merge leaves at the end of a row do not widen the table", () => {
    const heads = rowOf(["A", "B", "C"].map((v) => cellOf(v)).join(""));
    const body = rowOf(["1", "2", "3"].map((v) => cellOf(v)).join(""));
    const full = rowOf(cellOf("full", span("100")));
    const [H, B, F, RULE] = ["| A | B | C |", "| 1 | 2 | 3 |", "| full |  |  |", "| --- | --- | --- |"];
    expect(lines(docOf(full + heads + body))).toEqual([F, RULE, H, B]);
    expect(lines(docOf(heads + full + body))).toEqual([H, RULE, F, B]);
    expect(lines(docOf(heads + body + full))).toEqual([H, RULE, B, F]);
    // Merged to the end in the header, its columns stay where a row below fills them, and only there.
    expect(lines(docOf(rowOf(cellOf("A") + cellOf("BC", span("2"))) + body))).toEqual(["| A | BC |  |", RULE, B]);
    expect(lines(docOf(rowOf(cellOf("A") + cellOf("BC", span("2"))) + rowOf(cellOf("1") + cellOf("23", span("2")))))).toEqual([
      "| A | BC |", "| --- | --- |", "| 1 | 23 |",
    ]);
    // A cell after the merge is filled, so the row stays as wide as that; a real empty last cell keeps its column.
    expect(lines(docOf(heads + rowOf(cellOf("ab", span("4")) + cellOf("e"))))).toEqual([
      "| A | B | C |  |  |", "| --- | --- | --- | --- | --- |", "| ab |  |  |  | e |",
    ]);
    expect(lines(docOf(rowOf(cellOf("A") + cellOf("")) + full))).toEqual(["| A |  |", "| --- | --- |", "| full |  |"]);
  });

  test("a tracked change left open in one cell does not hide the spans of the cells after it", () => {
    const open = '<w:tcPrChange w:id="1"><w:tcPr/>';
    expect(lines(docOf(rowOf(cellOf("A") + cellOf("B") + cellOf("C")) + rowOf(cellOf("a", open) + cellOf("b") + cellOf("c")) +
      rowOf(cellOf("ab", span("2")) + cellOf("c"))))).toEqual([
      "| A | B | C |",
      "| --- | --- | --- |",
      "| a | b | c |",
      "| ab |  | c |",
    ]);
  });
});
