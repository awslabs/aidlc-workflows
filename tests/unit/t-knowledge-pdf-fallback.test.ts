// covers: file:tools/aidlc-pdf.ts, function:pdfText, function:readPdfMain, function:extractDocument, function:shouldRetryExtraction
//
// A PDF on a machine without pdftotext (Windows, macOS, a Linux server image) was recorded
// `extractor_unavailable`, so no stage got its text. The knowledge index now reads it with AI-DLC's own reader on
// Bun's built-ins, as a child process under the extraction timeout: pdftotext still runs first where it is
// installed, a configured extractor that is missing stays missing, and a PDF AI-DLC read itself is read again by
// pdftotext once the person installs it.
//
// The fixtures tests/fixtures/documents/pdf-*.pdf are synthetic: made with LibreOffice 26.8.2, tectonic (LaTeX)
// and reportlab from invented text only (no record or workshop file went into them). In pdf-lzw-runlength.pdf the page
// text was packed by libtiff 4.5.1 (its LZW and PackBits), so the reader's decoders meet a writer that is not this
// repository's; the plain PDF around it was written by hand.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { stubPdftotextPath } from "../harness/stub-pdftotext.ts";
import { cleanupTestProject, createTestProject, DEFAULT_SPACE, FIXTURES_DIR, resetAidlcEnv } from "../harness/fixtures.ts";
import { documentsDir, EXTRACT_BATCH_DOC_CAP, EXTRACT_PAGE_CAP, onboard, readIndex, shouldRetryExtraction, syncDocuments } from "../../core/tools/aidlc-knowledge.ts";
import { PDF_STREAM_INFLATE_MAX, PdfError, pdfText } from "../../core/tools/aidlc-pdf.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const DOCS = join(FIXTURES_DIR, "documents");
const DIGEST = "a".repeat(64);
const NOW = "2026-11-05T00:00:00.000Z";
const DIST = join(import.meta.dir, "../../dist/claude/.claude/tools");
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) cleanupTestProject(dir);
});

function project(): string {
  resetAidlcEnv();
  const p = createTestProject();
  made.push(p);
  return p;
}

function fixture(name: string): Buffer {
  return readFileSync(join(DOCS, name));
}

function put(p: string, name: string, data: Buffer | string): string {
  const abs = join(documentsDir(p, DEFAULT_SPACE), name);
  mkdirSync(documentsDir(p, DEFAULT_SPACE), { recursive: true });
  writeFileSync(abs, data);
  return abs;
}

/** A PDF of one standard-font line per page, written here: no fixture needed. With `image`, every page also
 *  draws one Flate-compressed image of that many raw bytes; with `filter`, each page's content stream names it. */
function minimalPdf(pages: string[], image?: number, filter?: string, encode = (content: string) => content): Buffer {
  const objs: string[] = [];
  const kids: number[] = [];
  const first = 5;
  const xobject = image === undefined ? "" : " /XObject << /Im1 4 0 R >>";
  pages.forEach((line, k) => {
    const draw = image === undefined ? "" : "q 612 0 0 792 0 0 cm /Im1 Do Q ";
    const content = encode(line === "" ? draw : `${draw}BT /F1 12 Tf 72 720 Td (${line}) Tj ET`);
    objs[first + 2 * k] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${xobject} >> /Contents ${first + 2 * k + 1} 0 R >>`;
    objs[first + 2 * k + 1] = `<< /Length ${content.length}${filter ? ` /Filter /${filter}` : ""} >>\nstream\n${content}\nendstream`;
    kids.push(first + 2 * k);
  });
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${kids.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  for (let n = 1; n < objs.length; n++) {
    if (n === 4) {
      if (image === undefined) continue;
      const data = deflateSync(Buffer.alloc(image));
      parts.push(Buffer.from(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${image} /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream\nendobj\n", "latin1"));
      continue;
    }
    parts.push(Buffer.from(`${n} 0 obj\n${objs[n]}\nendobj\n`, "latin1"));
  }
  parts.push(Buffer.from(`trailer\n<< /Root 1 0 R /Size ${objs.length} >>\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

/** A one-page PDF whose glyphs, drawn from left to right, map to the strings given through ToUnicode. Each is drawn
 *  once, or as `codes` says: 1 is the first. */
function drawnPdf(glyphs: string[], codes = glyphs.map((_, k) => k + 1)): Buffer {
  const hex = (n: number, digits: number) => n.toString(16).padStart(digits, "0");
  const utf16 = (ch: string) => Array.from({ length: ch.length }, (_, k) => hex(ch.charCodeAt(k), 4)).join("");
  const cmap = `1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n${glyphs.length} beginbfchar\n${glyphs.map((ch, k) => `<${hex(k + 1, 4)}> <${utf16(ch)}>`).join("\n")}\nendbfchar`;
  const content = `BT /F1 12 Tf 72 720 Td <${codes.map((c) => hex(c, 4)).join("")}> Tj ET`;
  const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 7 0 R >>",
    stream(content),
    "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test /DW 500 >>",
    stream(cmap),
  ];
  return Buffer.from(`%PDF-1.4\n${objs.map((o, k) => `${k + 1} 0 obj\n${o}\nendobj\n`).join("")}trailer\n<< /Root 1 0 R /Size 8 >>\n%%EOF\n`, "latin1");
}

/** LZW as an older PDF writer packs it: codes of 9 to 12 bits, a clear code first and whenever the table is full. */
function lzwEncode(text: string, early = 1): string {
  let table = new Map<string, number>(), next = 258, width = 9, held = "", out = "";
  const put = (code: number) => {
    held += code.toString(2).padStart(width, "0");
    while (held.length >= 8) { out += String.fromCharCode(Number.parseInt(held.slice(0, 8), 2)); held = held.slice(8); }
  };
  const codeOf = (s: string) => (s.length === 1 ? s.charCodeAt(0) : table.get(s)!);
  put(256);
  let run = "";
  for (const ch of text) {
    if (run === "" || table.has(run + ch)) { run += ch; continue; }
    put(codeOf(run));
    table.set(run + ch, next++);
    // The reader learns an entry one code after the writer does, so the writer widens one entry later.
    if (next - 1 + early === 1 << width && width < 12) width++;
    if (next === 4095) { put(256); table = new Map(); next = 258; width = 9; }
    run = ch;
  }
  if (run !== "") { put(codeOf(run)); if (next + early === 1 << width && width < 12) width++; }
  put(257);
  return held === "" ? out : out + String.fromCharCode(Number.parseInt(held.padEnd(8, "0"), 2));
}

/** RunLength with repeats for runs of a byte, and copies for the rest. */
function runLengthEncode(text: string): string {
  const parts = text.match(/(.)\1{2,127}|(?:(.)(?!\2\2)){1,128}/gs) ?? [];
  return `${parts.map((s) => (s.length > 2 && s === s[0].repeat(s.length) ? String.fromCharCode(257 - s.length) + s[0] : String.fromCharCode(s.length - 1) + s)).join("")}\x80`;
}

/** The text of pdf-lzw-runlength.pdf, line for line as it was made: page 2 has long runs of one sign, for RunLength. */
function packedText(): string {
  const things = "lamp kettle ladder window bucket pencil button basket carpet mirror saddle anchor".split(" ");
  const colours = "green amber violet silver copper scarlet ivory teal".split(" ");
  const line = (page: number, k: number) => page === 2 && k % 3 === 0
    ? "=".repeat(20 + 7 * k)
    : `${page}.${k + 1} The ${colours[(k * 5 + page) % 8]} ${things[(k * 7 + page) % 12]} no. ${(k * 7919) % 9973} stands by ${(k * 31) % 97} ${things[(k * 11 + 3 * page) % 12]}s (shelf ${(k * 13) % 41}).`;
  return [160, 24, 60].map((count, n) => `${Array.from({ length: count }, (_, k) => line(n + 1, k)).join("\n")}\n\f`).join("");
}

/** Runs `body` (with the knowledge module as `kb`) in a child whose PATH is empty, so no pdftotext is on it on
 *  any machine; returns what `body` returns. */
function withoutPdftotext<T>(p: string, body: string, extraEnv: Record<string, string> = {}): T {
  const empty = join(p, "empty-bin");
  mkdirSync(empty, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const kb = pathToFileURL(join(DIST, "aidlc-knowledge.ts")).href;
  const r = spawnSync(process.execPath, ["-e", `import * as kb from ${JSON.stringify(kb)};
if (kb.probeExtractor("pdftotext").available) throw new Error("pdftotext is on the empty PATH");
const out = (() => { ${body} })();
console.log(JSON.stringify(out));`], {
    cwd: empty,
    env: { ...env, ...extraEnv, PATH: empty },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "null") as T;
}

interface Outcome {
  record: { state: string; extractor?: unknown; reason?: string; truncated?: boolean; pages_kept?: number; detectedType?: string };
  text?: string;
}

function extractWithout(p: string, abs: string): Outcome {
  return withoutPdftotext<Outcome>(p, `return kb.extractDocument(${JSON.stringify(abs)}, "application/pdf", ${statSync(abs).size}, ${JSON.stringify(DIGEST)});`);
}

describe("t-knowledge-pdf-fallback: a PDF is read where pdftotext is missing", () => {
  test("a LibreOffice PDF is read by AI-DLC's own reader: its headings, table rows and list", () => {
    const p = project();
    const out = extractWithout(p, put(p, "handbook.pdf", fixture("pdf-libreoffice.pdf")));
    expect(out.record.state).toBe("extracted");
    expect(out.record.extractor).toEqual({ name: "builtin-pdf", version: "2" });
    expect(out.record.truncated).toBe(false);
    for (const line of ["Settlement handbook", "Writer token OKAPI-1180 closes the first section.", "Legacy field New field Rule", "POST_DT posted_at UTC, token GECKO-7127", "Third step: report token LEMUR-3391."]) {
      expect(out.text).toContain(line);
    }
    // Each page ends with a form feed, as pdftotext ends them.
    expect(out.text?.endsWith("\n\f")).toBe(true);
  });

  test("a file with only an owner password is read; one with an open password is recorded once, with the reason", () => {
    const p = project();
    const open = extractWithout(p, put(p, "memo.pdf", fixture("pdf-rc4-owner-password.pdf")));
    expect(open.record.state).toBe("extracted");
    expect(open.text).toContain("NUMBAT-7741");
    const locked = extractWithout(p, put(p, "locked.pdf", fixture("pdf-rc4-open-password.pdf")));
    expect(locked.record.state).toBe("extraction_failed");
    expect(locked.record.extractor).toEqual({ name: "builtin-pdf", version: "2" });
    expect(locked.record.reason).toBe("AI-DLC could not read it as a PDF: it is protected by a password");
    expect(locked.record.detectedType).toBe("application/pdf");
  });

  test("a PDF with no text is no_extractable_text, a damaged one extraction_failed, and neither stops the batch", () => {
    const p = project();
    const blank = extractWithout(p, put(p, "blank.pdf", minimalPdf([""])));
    expect(blank.record.state).toBe("no_extractable_text");
    expect(blank.record.extractor).toEqual({ name: "builtin-pdf", version: "2" });
    const broken = extractWithout(p, put(p, "broken.pdf", "%PDF-1.4\n"));
    expect(broken.record.state).toBe("extraction_failed");
    expect(broken.record.reason).toStartWith("AI-DLC could not read it as a PDF: it is damaged");
  });

  test("text in a compression the reader does not decode is recorded as not read, not as a scan", () => {
    const p = project();
    const out = extractWithout(p, put(p, "new.pdf", minimalPdf(["New page text"], undefined, "BrotliDecode")));
    expect(out.record.state).toBe("extraction_failed");
    expect(out.record.reason).toContain("BrotliDecode");
    expect(out.record.reason).toContain("pdftotext");
  });

  test("the page cap holds: pages past it are left out and the row says so", () => {
    const p = project();
    const abs = put(p, "long.pdf", minimalPdf(Array.from({ length: EXTRACT_PAGE_CAP + 1 }, (_, k) => `Page ${k + 1} text`)));
    const out = extractWithout(p, abs);
    expect(out.record.state).toBe("extracted");
    expect(out.record.truncated).toBe(true);
    expect(out.record.pages_kept).toBe(EXTRACT_PAGE_CAP);
    expect(out.text).toContain(`Page ${EXTRACT_PAGE_CAP} text`);
    expect(out.text).not.toContain(`Page ${EXTRACT_PAGE_CAP + 1} text`);
  });

  test("a document recorded with no reader before is read on the next sync, once", () => {
    const p = project();
    put(p, "handbook.pdf", fixture("pdf-libreoffice.pdf"));
    const rows = withoutPdftotext<{ first: number; second: number; state: { state: string; extractor?: unknown } }>(p, `
      const p = ${JSON.stringify(p)};
      kb.onboard(p, "default", undefined, ${JSON.stringify(NOW)});
      const index = kb.readIndex(p, "default");
      for (const row of index.documents) { row.extraction = { state: "extractor_unavailable", extractor: { name: "pdftotext" }, detectedType: "application/pdf" }; delete row.content; delete row.content_sha256; }
      kb.writeIndex(p, "default", index);
      const first = kb.syncDocuments(p, "default", ${JSON.stringify(NOW)}).changes.filter((c) => c.change === "retried").length;
      const second = kb.syncDocuments(p, "default", ${JSON.stringify(NOW)}).changes.filter((c) => c.change === "retried").length;
      return { first, second, state: kb.readIndex(p, "default").documents[0].extraction };`);
    expect(rows.first).toBe(1);
    expect(rows.second).toBe(0);
    expect(rows.state.state).toBe("extracted");
    expect(rows.state.extractor).toEqual({ name: "builtin-pdf", version: "2" });
  });

  test("a PDF the older reader failed on is tried once more by the next sync, whether it reads now or fails again, and one that read well is left alone", () => {
    const p = project();
    put(p, "packed.pdf", fixture("pdf-lzw-runlength.pdf"));
    put(p, "locked.pdf", fixture("pdf-rc4-open-password.pdf"));
    put(p, "handbook.pdf", fixture("pdf-libreoffice.pdf"));
    interface Row { source: { path: string }; extraction: { state: string; extractor: { name: string; version: string }; reason?: string } }
    const out = withoutPdftotext<{ old: Row[]; first: string[]; then: Row[]; text: string; second: string[]; same: boolean; newer: boolean }>(p, `
      const p = ${JSON.stringify(p)};
      const failed = {
        "documents/packed.pdf": "AI-DLC could not read it as a PDF: it is compressed with LZWDecode, which AI-DLC's reader does not decode (pdftotext does)",
        "documents/locked.pdf": "AI-DLC could not read it as a PDF: it is protected by a password",
      };
      kb.onboard(p, "default", undefined, ${JSON.stringify(NOW)});
      const index = kb.readIndex(p, "default");
      for (const row of index.documents) {
        const extractor = { name: "builtin-pdf", version: "1" }, reason = failed[row.source.path];
        if (reason === undefined) { row.extraction = { ...row.extraction, extractor }; continue; }
        row.extraction = { state: "extraction_failed", extractor, detectedType: "application/pdf", reason };
        delete row.content;
        delete row.content_sha256;
      }
      kb.writeIndex(p, "default", index);
      const rows = () => kb.readIndex(p, "default").documents;
      const sync = () => kb.syncDocuments(p, "default", ${JSON.stringify(NOW)}).changes.filter((c) => c.change !== "unchanged").map((c) => c.change + " " + c.path).sort();
      const old = rows(), first = sync(), then = rows(), stored = JSON.stringify(then), second = sync();
      const packed = then.find((row) => row.source.path === "documents/packed.pdf");
      const newer = { ...packed, extraction: { ...old.find((row) => row.id === packed.id).extraction, extractor: { name: "builtin-pdf", version: "9" } } };
      return { old, first, then, text: kb.showDocument(p, "default", packed.id).content, second, same: JSON.stringify(rows()) === stored, newer: kb.shouldRetryExtraction(newer, "") };`);
    const row = (rows: Row[], name: string) => rows.find((one) => one.source.path === `documents/${name}`)!;
    expect(out.first).toEqual(["retried documents/locked.pdf", "retried documents/packed.pdf"]);
    expect(row(out.then, "packed.pdf").extraction).toMatchObject({ state: "extracted", extractor: { name: "builtin-pdf", version: "2" } });
    expect(out.text).toBe(packedText());
    expect(row(out.then, "locked.pdf").extraction).toEqual({ ...row(out.old, "locked.pdf").extraction, extractor: { name: "builtin-pdf", version: "2" } });
    expect(row(out.then, "handbook.pdf")).toEqual(row(out.old, "handbook.pdf"));
    // Never a third time, and a row a newer AI-DLC in the team wrote is left alone.
    expect(out.second).toEqual([]);
    expect(out.same).toBe(true);
    expect(out.newer).toBe(false);
  });

  test("the PDFs the older reader failed on take only the room new files leave in a sync, and the rest are tried by the next one", () => {
    const p = project();
    const failed = ["a.pdf", "b.pdf", "c.pdf"].map((name) => put(p, name, "%PDF-1.4\n"));
    for (let i = 0; i < EXTRACT_BATCH_DOC_CAP - 2; i++) put(p, `new-${i}.md`, `# New ${i}\n`);
    const out = withoutPdftotext<{ first: string[]; second: string[]; third: string[] }>(p, `
      const p = ${JSON.stringify(p)};
      kb.onboard(p, "default", ${JSON.stringify(failed)}, ${JSON.stringify(NOW)});
      const index = kb.readIndex(p, "default");
      for (const row of index.documents) row.extraction = { ...row.extraction, extractor: { name: "builtin-pdf", version: "1" } };
      kb.writeIndex(p, "default", index);
      const sync = () => kb.syncDocuments(p, "default", ${JSON.stringify(NOW)}).changes.filter((c) => c.change !== "unchanged").map((c) => c.change).sort();
      return { first: sync(), second: sync(), third: sync() };`);
    expect(out.first).toEqual([...Array<string>(EXTRACT_BATCH_DOC_CAP - 2).fill("new"), "retried", "retried"]);
    expect(out.second).toEqual(["retried"]);
    expect(out.third).toEqual([]);
  });

  test("a team's own pdftotext that is missing stays missing, and the line says to install it", () => {
    const p = project();
    put(p, "handbook.pdf", fixture("pdf-libreoffice.pdf"));
    // The team's distribution configures pdftotext for PDFs: never replaced by AI-DLC's reader.
    const root = join(p, "harness-root");
    cpSync(join(DIST, "data"), join(root, "tools", "data"), { recursive: true });
    const harness = join(root, "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(harness, "utf-8")) as Record<string, unknown>;
    data.documentExtractors = { "application/pdf": { argv: ["pdftotext", "$IN", "-"] } };
    writeFileSync(harness, JSON.stringify(data));
    const out = withoutPdftotext<{ state: string; unread: unknown; olderFailure: boolean }>(p, `
      const p = ${JSON.stringify(p)};
      kb.onboard(p, "default", undefined, ${JSON.stringify(NOW)});
      const row = kb.readIndex(p, "default").documents[0];
      const failed = { ...row, extraction: { state: "extraction_failed", extractor: { name: "builtin-pdf", version: "1" }, detectedType: "application/pdf", reason: "it is damaged" } };
      return { state: row.extraction.state, unread: kb.unreadDocuments(p, "default"), olderFailure: kb.shouldRetryExtraction(failed, "") };`,
    { AIDLC_RUNTIME_HARNESS_ROOT: root, AIDLC_HARNESS_DIR: ".claude" });
    expect(out.state).toBe("extractor_unavailable");
    // Nor does AI-DLC's reader try again what it failed on before the team chose its own.
    expect(out.olderFailure).toBe(false);
    expect(out.unread).toEqual([{ path: "documents/handbook.pdf", reason: "no-extractor" }]);
  });

  test("the reader answers through the engine's own command, as a compiled binary runs it", () => {
    const p = project();
    const r = spawnSync(process.execPath, [join(DIST, "aidlc.ts"), "engine", "knowledge", "read-pdf", "--page-cap", String(EXTRACT_PAGE_CAP)], {
      cwd: p,
      input: fixture("pdf-libreoffice.pdf"),
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Writer token OKAPI-1180");
    expect(JSON.parse(r.stderr.trim().split("\n").at(-1)!)).toEqual({ pages: 1 });
  });
});

describe.skipIf(process.platform === "win32")("t-knowledge-pdf-fallback: pdftotext first where it is installed (POSIX stand-in)", () => {
  test("with pdftotext on PATH it reads the PDF, and a PDF AI-DLC read itself is read again by it, once", () => {
    const p = project();
    put(p, "handbook.pdf", fixture("pdf-libreoffice.pdf"));
    const saved = process.env.PATH;
    try {
      process.env.PATH = join(p, "empty-bin");
      mkdirSync(process.env.PATH, { recursive: true });
      expect(onboard(p, DEFAULT_SPACE, undefined, NOW).refused).toBeUndefined();
      const row = readIndex(p, DEFAULT_SPACE).documents[0];
      expect(row.extraction.extractor).toEqual({ name: "builtin-pdf", version: "2" });
      expect(shouldRetryExtraction(row, join(documentsDir(p, DEFAULT_SPACE), "handbook.pdf"))).toBe(false);
      process.env.PATH = stubPdftotextPath(p, 1);
      expect(shouldRetryExtraction(row, join(documentsDir(p, DEFAULT_SPACE), "handbook.pdf"))).toBe(true);
      expect(syncDocuments(p, DEFAULT_SPACE, NOW).changes.filter((c) => c.change === "retried").length).toBe(1);
      expect(readIndex(p, DEFAULT_SPACE).documents[0].extraction.extractor?.name).toBe("pdftotext");
      expect(syncDocuments(p, DEFAULT_SPACE, NOW).changes.some((c) => c.change === "retried")).toBe(false);
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe("t-knowledge-pdf-fallback: the reader itself", () => {
  test("page text another program packed with LZW and RunLength is read to the letter", () => {
    const { text, pages } = pdfText(fixture("pdf-lzw-runlength.pdf"));
    expect(pages).toBe(3);
    expect(text).toBe(packedText());
  });

  test("two LaTeX columns read column by column, sections in order, and a word broken at a line end joined", () => {
    const { text, pages } = pdfText(fixture("pdf-latex-two-column.pdf"));
    expect(pages).toBe(2);
    const at = (s: string) => text.indexOf(s);
    expect(at("Abstract")).toBeGreaterThanOrEqual(0);
    expect(at("Abstract")).toBeLessThan(at("1 Introduction"));
    expect(at("1 Introduction")).toBeLessThan(at("2 Method"));
    expect(at("2 Method")).toBeLessThan(at("3 Results"));
    expect(text).toContain("Footnote token OTTER-9152.");
    expect(text).toContain("AMT_CENTS amount divide by 100, token TAPIR-4410");
    expect(text).not.toMatch(/[a-z]-\n[a-z]/);
  });

  test("two frames on a page read frame by frame", () => {
    const { text } = pdfText(fixture("pdf-two-frames.pdf"));
    expect(text).toContain("PANGOLIN-4730");
    expect(text.indexOf("Queue rounding cutoff depot amount rate invoice")).toBeLessThan(text.indexOf("Amount posting parcel amount account carrier"));
  });

  test("Greek and Cyrillic keep their word spaces, Japanese drawn as ActualText is read, Arabic reads in logical order", () => {
    const { text } = pdfText(fixture("pdf-libreoffice-scripts.pdf"));
    expect(text).toContain("Greek: \u039f \u03bb\u03bf\u03b3\u03b1\u03c1\u03b9\u03b1\u03c3\u03bc\u03cc\u03c2 \u03ba\u03bb\u03b5\u03af\u03bd\u03b5\u03b9 \u03c3\u03c4\u03b9\u03c2 \u03c0\u03ad\u03bd\u03c4\u03b5. \u039a\u03c9\u03b4\u03b9\u03ba\u03cc\u03c2 \u0391\u039b\u03a6\u0391-2201.");
    expect(text).toContain("Cyrillic: \u0421\u0447\u0451\u0442 \u0437\u0430\u043a\u0440\u044b\u0432\u0430\u0435\u0442\u0441\u044f \u0432 \u043f\u044f\u0442\u044c \u0447\u0430\u0441\u043e\u0432. \u041a\u043e\u0434 \u0411\u0415\u0422\u0410-3302.");
    expect(text).toContain("\u53e3\u5ea7\u306f\u4e94\u6642\u306b\u7de0\u3081\u5207\u3089\u308c\u307e\u3059\u3002");
    expect(text).toContain("Arabic: \u064a\u063a\u0644\u0642 \u0627\u0644\u062d\u0633\u0627\u0628 \u0641\u064a \u0627\u0644\u0633\u0627\u0639\u0629 \u0627\u0644\u062e\u0627\u0645\u0633\u0629. \u0627\u0644\u0631\u0645\u0632 \u062c\u064a\u0645-\u0664\u0664\u0660\u0663.");
  });

  // Each line is given as it is drawn, one string per glyph from left to right; a ligature is one glyph.
  test.each([
    ["a number inside Arabic", [..."\u0645\u0648\u064a \u0644\u0643 17:30 \u0629\u0639\u0627\u0633\u0644\u0627 \u064a\u0641"], "\u0641\u064a \u0627\u0644\u0633\u0627\u0639\u0629 17:30 \u0643\u0644 \u064a\u0648\u0645"],
    ["a Latin name inside Arabic", [..."\u0644\u0628\u0642 Alpha Team \u0642\u064a\u0631\u0641"], "\u0641\u0631\u064a\u0642 Alpha Team \u0642\u0628\u0644"],
    ["a number inside Hebrew", [..."\u05e8\u05d7\u05de 4521 \u05d4\u05e0\u05de\u05d6\u05d4"], "\u05d4\u05d6\u05de\u05e0\u05d4 4521 \u05de\u05d7\u05e8"],
    ["the lam-alef ligature", ["2026", " ", "\u0628", "\u0644", "\u0637", " ", "\u0644\u0627"], "\u0644\u0627 \u0637\u0644\u0628 2026"],
    ["letters stored as the shapes drawn", ["\ufe94", "\ufecb", "\ufe8e", "\ufeb3", " ", "\ufefb"], "\u0644\u0627 \u0633\u0627\u0639\u0629"],
    ["brackets mapped to the shape drawn", [..."(\u0631\u0627\u0646\u064a\u062f 150) \u0639\u0648\u0645\u062c\u0645"], "\u0645\u062c\u0645\u0648\u0639 (150 \u062f\u064a\u0646\u0627\u0631)"],
    ["brackets mapped to the character meant", [...")\u0631\u0627\u0646\u064a\u062f 150( \u0639\u0648\u0645\u062c\u0645"], "\u0645\u062c\u0645\u0648\u0639 (150 \u062f\u064a\u0646\u0627\u0631)"],
    ["an English label before Arabic", [..."Status: \u0662\u0660 \u0645\u0642\u0631 \u0642\u0644\u063a\u0645"], "Status: \u0645\u063a\u0644\u0642 \u0631\u0642\u0645 \u0662\u0660"],
    ["an Arabic label before English", [..."Orders Service Team :\u0645\u0633\u0627"], "\u0627\u0633\u0645: Orders Service Team"],
    ["Arabic inside English", [..."Branch \u0639\u0631\u0641 opens at 9"], "Branch \u0641\u0631\u0639 opens at 9"],
  ])("right-to-left lines read in logical order: %s", (_, drawn, expected) => {
    expect(pdfText(drawnPdf(drawn)).text.trim()).toBe(expected);
  });

  // The knowledge folder takes PDFs from anywhere, so one long line must not hold a sync.
  test.each([
    ["digits with a space after each", ["7", " "], 100_000, " 7"],
    ["percent signs", ["%"], 300_000, "%"],
  ])("a long line between two Arabic letters is read in linear time: %s", (_, between, times, expected) => {
    const pdf = drawnPdf(["\u0645", ...between], [1, ...Array.from({ length: times }, () => between.map((_, k) => k + 2)).flat(), 1]);
    const started = performance.now();
    const { text } = pdfText(pdf);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(text.trim() === `\u0645${expected.repeat(times)}\u0645`).toBe(true);
  });

  test.each([
    ["Latin letters inside Arabic", "\u0645", "a"],
    ["Arabic letters inside English", "a", "\u0645"],
  ])("a stretch of a million letters is read: %s", (_, ends, inside) => {
    const { text } = pdfText(drawnPdf([ends, inside], [1, ...Array.from({ length: 1_000_000 }, () => 2), 1]));
    expect(text.trim() === `${ends}${inside.repeat(1_000_000)}${ends}`).toBe(true);
  });

  test("a page cap leaves the later pages out and says so", () => {
    const r = pdfText(fixture("pdf-latex-two-column.pdf"), 1);
    expect(r.pages).toBe(2);
    expect(r.truncated).toBe(true);
    expect(r.text).toContain("1 Introduction");
    expect(r.text).not.toContain("AMT_CENTS");
  });

  test("images are never inflated: a page of text with an image past the stream cap is read", () => {
    // A handbook of full-size screenshots inflates far past the caps, but its images hold no text.
    const { text } = pdfText(minimalPdf(["Screenshot page text", "Second page text"], PDF_STREAM_INFLATE_MAX + 1024));
    expect(text).toContain("Screenshot page text");
    expect(text).toContain("Second page text");
  });

  // Long enough to fill the LZW table more than once, so every code width and a clear are read.
  const long = Array.from({ length: 6000 }, (_, k) => `row ${k * 7919} aaaaaa`).join(" ");
  test.each([
    ["LZW", "LZWDecode", (s: string) => lzwEncode(s)],
    ["LZW without the early change", "LZWDecode /DecodeParms << /EarlyChange 0 >>", (s: string) => lzwEncode(s, 0)],
    ["RunLength", "RunLengthDecode", runLengthEncode],
  ])("text an older writer compressed with %s is read", (_, filter, encode) => {
    expect(pdfText(minimalPdf(["Old page text", long], undefined, filter, encode)).text).toBe(`Old page text\n\f${long}\n\f`);
  });

  test("LZW and RunLength data that is cut short gives what it holds, and data past the stream cap is refused", () => {
    for (const [filter, encode] of [["LZWDecode", lzwEncode], ["RunLengthDecode", runLengthEncode]] as const) {
      expect(pdfText(minimalPdf(["Old page text"], undefined, filter, (s) => encode(s).slice(0, -2))).text).toContain("Old page");
    }
    const bomb = "\x81a".repeat(PDF_STREAM_INFLATE_MAX / 128 + 1);
    expect(() => pdfText(minimalPdf(["Old page text"], undefined, "RunLengthDecode", () => bomb))).toThrow("it is too large to read");
  });

  test("a file it cannot open is a PdfError in the person's terms", () => {
    expect(() => pdfText(Buffer.from("not a pdf"))).toThrow(PdfError);
    expect(() => pdfText(minimalPdf(["Old page text"], undefined, "BrotliDecode"))).toThrow("BrotliDecode");
    expect(() => pdfText(fixture("pdf-rc4-open-password.pdf"))).toThrow("it is protected by a password");
  });
});
