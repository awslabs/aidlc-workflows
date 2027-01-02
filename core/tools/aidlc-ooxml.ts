// aidlc-ooxml.ts - the text of a Word (.docx), Excel (.xlsx) or PowerPoint
// (.pptx) file for the knowledge index, read with Bun's built-ins only. All are
// zip archives of XML. Bytes in, text out, no I/O, except `readOfficeMain`, the reader as the
// child process the knowledge index runs under its extraction timeout.
//
// Every size, offset and count the file states is the author's to choose, so
// each is checked against the buffer before it is used, and the reader fails
// closed (an error) rather than guessing. The central directory is the one
// listing used, for detection and for reading: its sizes are real even in a
// streamed zip (bit 3, as Java, Apache POI and Go write them), where a local
// header carries zeros.
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { inflateRawSync } from "node:zlib";

export const OOXML_ENTRIES_MAX = 4096;
export const OOXML_ENTRY_INFLATE_MAX = 64 * 1024 * 1024;
export const OOXML_TOTAL_INFLATE_MAX = 128 * 1024 * 1024;
export const XLSX_COLUMNS_MAX = 16_384;

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_MARK = 0xffffffff;

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

export class OoxmlError extends Error {}

export type OfficeKind = "word" | "excel" | "powerpoint";

/** The archive's entries from its central directory (names only, nothing inflated). Throws on anything it cannot trust. */
export function listZip(buf: Buffer, entriesMax = OOXML_ENTRIES_MAX): ZipEntry[] {
  if (buf.length < 22) throw new OoxmlError("it is not a zip archive");
  let eocd = -1;
  for (let at = buf.length - 22, stop = Math.max(0, buf.length - 22 - 0xffff); at >= stop; at--) {
    if (buf.readUInt32LE(at) === EOCD_SIG) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new OoxmlError("it is not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  const dirSize = buf.readUInt32LE(eocd + 12);
  const dirAt = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirSize === ZIP64_MARK || dirAt === ZIP64_MARK) throw new OoxmlError("it is a zip64 archive");
  if (count > entriesMax) throw new OoxmlError(`it holds more than ${entriesMax} parts`);
  if (dirAt + dirSize > eocd) throw new OoxmlError("its zip directory is damaged");
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let at = dirAt;
  for (let i = 0; i < count; i++) {
    if (at + 46 > eocd || buf.readUInt32LE(at) !== CENTRAL_SIG) throw new OoxmlError("its zip directory is damaged");
    const nameLen = buf.readUInt16LE(at + 28);
    const end = at + 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (end > eocd) throw new OoxmlError("its zip directory is damaged");
    const compressedSize = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const localOffset = buf.readUInt32LE(at + 42);
    if (compressedSize === ZIP64_MARK || size === ZIP64_MARK || localOffset === ZIP64_MARK) {
      throw new OoxmlError("it is a zip64 archive");
    }
    const name = buf.toString("utf-8", at + 46, at + 46 + nameLen);
    // The first of a repeated name is the part; a second copy is never read.
    if (!seen.has(name)) {
      seen.add(name);
      entries.push({ name, method: buf.readUInt16LE(at + 10), compressedSize, size, localOffset });
    }
    at = end;
  }
  return entries;
}

const PACKAGE_RELS = "_rels/.rels";
const PACKAGE_RELS_MAX = 1024 * 1024;

/** A Word or PowerPoint file's main part: the part in `folder` that the package's relationships name as its
 *  officeDocument (Word on the web may save it as word/document2.xml), else `usual`. Null when the archive has neither. */
function mainPart(buf: Buffer, names: Set<string>, folder: "word" | "ppt", usual: string): string | null {
  let rels = "";
  try {
    rels = readParts(buf, (name) => name === PACKAGE_RELS, { entryMax: PACKAGE_RELS_MAX }).get(PACKAGE_RELS) ?? "";
  } catch (e) {
    if (!(e instanceof OoxmlError)) throw e;
  }
  for (const m of rels.matchAll(/<(?:[\w.-]+:)?Relationship\b([^<>]*)>/g)) {
    if (!(attr(m[1], "Type") ?? "").endsWith("/officeDocument") || attr(m[1], "TargetMode") === "External") continue;
    const target = (attr(m[1], "Target") ?? "").replace(/^\.?\//, "");
    if (posix.dirname(target) === folder && target.endsWith(".xml") && names.has(target)) return target;
  }
  return names.has(usual) ? usual : null;
}

function wordMainPart(buf: Buffer, names: Set<string>): string | null {
  return mainPart(buf, names, "word", "word/document.xml");
}

function powerpointMainPart(buf: Buffer, names: Set<string>): string | null {
  return mainPart(buf, names, "ppt", "ppt/presentation.xml");
}

/** Word, Excel, PowerPoint, or none of them, from the archive's part names and its package relationships. */
export function ooxmlKind(buf: Buffer): OfficeKind | null {
  let names: Set<string>;
  try {
    names = new Set(listZip(buf).map((entry) => entry.name));
  } catch {
    return null;
  }
  if (!names.has("[Content_Types].xml")) return null;
  if (wordMainPart(buf, names) !== null) return "word";
  if (names.has("xl/workbook.xml")) return "excel";
  if (powerpointMainPart(buf, names) !== null) return "powerpoint";
  return null;
}

interface Budget {
  left: number;
}

function entryBytes(buf: Buffer, entry: ZipEntry, budget: Budget, entryMax: number): Buffer {
  const at = entry.localOffset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL_SIG) throw new OoxmlError(`its part ${entry.name} is damaged`);
  const dataAt = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  if (dataAt + entry.compressedSize > buf.length) throw new OoxmlError(`its part ${entry.name} is damaged`);
  const raw = buf.subarray(dataAt, dataAt + entry.compressedSize);
  const max = Math.min(entryMax, budget.left);
  let out: Buffer;
  if (entry.method === 0) {
    if (raw.length > max) throw new OoxmlError(`its part ${entry.name} is too large to read`);
    out = raw;
  } else if (entry.method === 8) {
    try {
      out = inflateRawSync(raw, { maxOutputLength: max });
    } catch (e) {
      const tooLarge = (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE";
      throw new OoxmlError(tooLarge ? `its part ${entry.name} is too large to read` : `its part ${entry.name} is damaged`);
    }
  } else {
    throw new OoxmlError(`its part ${entry.name} uses a compression AI-DLC does not read`);
  }
  budget.left -= out.length;
  return out;
}

/** Reads the named parts (and only those), as UTF-8 text; a part that is not there is absent from the map. */
export function readParts(
  buf: Buffer,
  wanted: (name: string) => boolean,
  caps: { entriesMax?: number; entryMax?: number; totalMax?: number } = {},
): Map<string, string> {
  const budget = { left: caps.totalMax ?? OOXML_TOTAL_INFLATE_MAX };
  const parts = new Map<string, string>();
  for (const entry of listZip(buf, caps.entriesMax)) {
    if (!wanted(entry.name)) continue;
    parts.set(entry.name, entryBytes(buf, entry, budget, caps.entryMax ?? OOXML_ENTRY_INFLATE_MAX).toString("utf-8"));
  }
  return parts;
}

// --- XML ---------------------------------------------------------------------
// Element names are matched without their prefix: Word writes w:p, the Open XML
// SDK may write x:c where Excel writes c.

function decode(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#[0-9]+);/g, (whole, name: string) => {
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    if (name === "quot") return '"';
    if (name === "apos") return "'";
    if (name === "amp") return "&";
    const code = name.startsWith("#x") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

// Excel stores a character XML cannot hold, such as a carriage return, as _xHHHH_ (ECMA-376 Part 1, 22.9.2.19), and
// a typed "_xHHHH_" as _x005F_xHHHH_. One pass turns each code back into its character, so _x005F_x000D_ reads
// _x000D_. Word text has no such codes: a typed _x000D_ there is the text itself.
function unescapeXlsx(text: string): string {
  return text.replace(/_x([0-9A-Fa-f]{4})_/g, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  return m ? decode(m[1]) : undefined;
}

// A lazy `<x>([\s\S]*?)</x>` searches to the end of the part from every
// opening tag whose closing tag never comes: quadratic in a part the file
// controls. `elements` looks for the closing tag once, since one missing after
// an opening tag is missing after every later one too. Tag patterns stop at `<`
// as well as `>` for the same reason; well-formed XML has no `<` inside a tag,
// so a real part reads as it did. The Word tokenizer takes a tag's name whole:
// a `\b` there let a long dotted or dashed name end at every `.` or `-`.

/** What matchAll over `open`, a lazy `([\s\S]*?)` and `close` finds, in one pass: each match of `open` with the
 *  text up to the first `close` after it. An opening tag `bodyless` accepts (a self-closing one) has no body.
 *  Both patterns are global, and their lastIndex is this scan's. */
function* elements(
  xml: string,
  open: RegExp,
  close: RegExp,
  bodyless: (tag: RegExpExecArray) => boolean = () => false,
): Generator<{ tag: RegExpExecArray; body?: string; end: number }> {
  let closes = true;
  for (let tag = open.exec(xml); tag !== null; tag = open.exec(xml)) {
    if (bodyless(tag)) {
      yield { tag, end: open.lastIndex };
      continue;
    }
    if (!closes) continue;
    close.lastIndex = open.lastIndex;
    const shut = close.exec(xml);
    if (shut === null) {
      closes = false;
      continue;
    }
    yield { tag, body: xml.slice(open.lastIndex, shut.index), end: close.lastIndex };
    open.lastIndex = close.lastIndex;
  }
}

/** The part with every `open` ... `close` element taken out, as `replace` with a lazy body would leave it. */
function without(xml: string, open: RegExp, close: RegExp): string {
  let out = "";
  let at = 0;
  for (const { tag, end } of elements(xml, open, close)) {
    out += xml.slice(at, tag.index);
    at = end;
  }
  return out + xml.slice(at);
}

// mc:AlternateContent carries the same content twice (Choice, then Fallback): only the Choice is read.
function dropFallbacks(xml: string): string {
  return without(xml, /<(?:[\w.-]+:)?Fallback\b/g, /<\/(?:[\w.-]+:)?Fallback>/g);
}

// Each whitespace run that holds a line break (LF, or a carriage return on its own) becomes " / ", whole, as
// `\s*\n\s*` replaced it; that pattern was quadratic on a long run of spaces.
function oneLine(text: string): string {
  return text.replace(/\s+/g, (run) => /[\r\n]/.test(run) ? " / " : run);
}

function cell(text: string): string {
  return oneLine(text).replace(/\|/g, "\\|").trim();
}

/** The widest a merged cell makes a row: HTML's own cap on `colspan` (a Word table has at most 63 columns). The
 *  blanks a merge adds stop there, so a few bytes of markup cannot make every row of a table a million cells wide. */
export const TABLE_SPAN_MAX = 1000;

/** How many columns (or rows) a merged cell's attribute says it takes: a whole number from `least` to `max`, the
 *  leading digits of the value as a browser reads `colspan`, else `least`. */
export function spanOf(value: string | null | undefined, max = TABLE_SPAN_MAX, least = 1): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isNaN(n) || n < least ? least : Math.min(n, max);
}

/** Rows as a Markdown table, the first row its header: the HTML reader's tables read as a Word file's do. */
export function table(rows: string[][]): string[] {
  if (rows.length === 0) return [];
  const width = Math.max(...rows.map((row) => row.length));
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(row[i] ?? "")).join(" | ")} |`;
  return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)];
}

// A tag (closing slash, name, attributes, self-closing slash) or the text between two tags.
const MARKUP = /<(\/?)(?:[\w.-]+:)?([\w.-]+)(?![\w.-])([^<>]*?)(\/?)>|([^<]+)/g;

/** A Word file's footnotes and endnotes parts, where it has them. */
export interface WordNotes {
  footnote?: string;
  endnote?: string;
}

/** A Word document's text, from its main part: paragraphs as lines, tables as Markdown tables, and its footnotes and
 *  endnotes after them, numbered together in the order the text refers to them. */
export function docxText(parts: Map<string, string>, main = "word/document.xml", notes: WordNotes = {}): string {
  const xml = parts.get(main);
  if (xml === undefined) throw new OoxmlError("it has no document part");
  const out: string[] = [];
  let para = "";
  let inText = false;
  let depth = 0;
  let rows: string[][] = [];
  let row: string[] = [];
  let cellParas: string[] = [];
  // A merged cell is one w:tc: its gridSpan is how many grid columns it covers, and a row's gridBefore how many it
  // skips before its first cell. The cells they cover are written blank, so each later value stays under its
  // heading. A tracked change's tcPrChange or trPrChange holds the properties from before it, never read.
  // Blanks after a row's last cell are left out: they fill in where another row has a cell, and never widen the table.
  let span = 1;
  let filled = 0;
  let changes = 0;
  let deleted = 0;
  const cited: string[] = [];
  const noteTexts = new Map([...wordNotes(notes.footnote, "footnote"), ...wordNotes(notes.endnote, "endnote")]);
  const numbers = new Map<string, number>();
  let movedAway = 0;
  const add = (piece: string) => {
    if (movedAway === 0) para += piece;
  };
  for (const m of dropFallbacks(xml).matchAll(MARKUP)) {
    const [, closing, name, attrs, selfClosing, text] = m;
    if (text !== undefined) {
      if (inText) add(decode(text));
      continue;
    }
    if (name === "t") inText = closing !== "/" && selfClosing !== "/";
    else if (name === "tab" && closing !== "/") add("\t");
    else if (name === "noBreakHyphen" && closing !== "/") add("-");
    // A tracked deletion keeps its note's reference, though its text (w:delText) is not read; moved text keeps it at both places.
    else if (name === "del" && selfClosing !== "/") deleted = closing === "/" ? Math.max(0, deleted - 1) : deleted + 1;
    else if ((name === "footnoteReference" || name === "endnoteReference") && closing !== "/" && deleted === 0 && movedAway === 0) {
      const key = `${name.slice(0, -"Reference".length)} ${attr(attrs, "id")}`;
      const note = noteTexts.get(key);
      if (note === undefined) continue;
      if (!numbers.has(key)) {
        numbers.set(key, numbers.size + 1);
        cited.push(`[^${numbers.size}]: ${note}`);
      }
      add(`[^${numbers.get(key)}]`);
    } else if ((name === "br" || name === "cr") && closing !== "/") add("\n");
    else if (name === "p" && closing === "/") {
      if (depth > 0) cellParas.push(para);
      else out.push(para);
      para = "";
    } else if (name === "p" && selfClosing === "/") {
      if (depth === 0) out.push("");
    } else if (name === "tbl") {
      if (closing !== "/") {
        depth++;
        if (depth === 1) rows = [];
      } else if (--depth === 0) {
        out.push(...table(rows), "");
      }
    } else if (name === "tr" && depth === 1) {
      if (closing !== "/") {
        row = [];
        filled = 0;
        changes = 0;
      } else rows.push(row.slice(0, filled));
    } else if (name === "tc" && depth === 1) {
      if (closing !== "/") {
        cellParas = [];
        span = 1;
        changes = 0;
      } else {
        filled = row.push(cellParas.join("\n"));
        for (let i = 1; i < span && row.length < TABLE_SPAN_MAX; i++) row.push("");
      }
    } else if (name === "tcPrChange" || name === "trPrChange") {
      if (selfClosing !== "/") changes = closing === "/" ? Math.max(0, changes - 1) : changes + 1;
    } else if (name === "moveFrom") {
      if (selfClosing !== "/") movedAway = closing === "/" ? Math.max(0, movedAway - 1) : movedAway + 1;
    } else if (name === "gridSpan" && depth === 1 && changes === 0 && closing !== "/") {
      span = spanOf(attr(attrs, "val"));
    } else if (name === "gridBefore" && depth === 1 && changes === 0 && closing !== "/") {
      for (let i = spanOf(attr(attrs, "val"), TABLE_SPAN_MAX, 0); i > 0 && row.length < TABLE_SPAN_MAX; i--) row.push("");
    }
  }
  return [...out, "", ...cited].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Each note's text on one line, by its kind and id. The separator lines Word keeps in the same part have none. */
function* wordNotes(xml: string | undefined, kind: keyof WordNotes): Generator<[string, string]> {
  if (xml === undefined) return;
  const open = new RegExp(`<(?:[\\w.-]+:)?${kind}\\b([^<>]*?)(/?)>`, "g");
  for (const { tag, body } of elements(xml, open, new RegExp(`</(?:[\\w.-]+:)?${kind}>`, "g"), (t) => t[2] === "/")) {
    const text = docxText(new Map([["note", body ?? ""]]), "note").split("\n").map((line) => line.trim()).filter(Boolean).join(" ");
    if (text !== "") yield [`${kind} ${attr(tag[1], "id")}`, text];
  }
}

/** The part a Word file's main part names as its footnotes or endnotes (word/footnotes.xml, or another name in word/). */
function wordNotesPart(rels: string, kind: keyof WordNotes): string | undefined {
  for (const m of rels.matchAll(/<(?:[\w.-]+:)?Relationship\b([^<>]*)>/g)) {
    if (!(attr(m[1], "Type") ?? "").endsWith(`/${kind}s`) || attr(m[1], "TargetMode") === "External") continue;
    const target = (attr(m[1], "Target") ?? "").replace(/^(?:\.\/|\/word\/)/, "");
    if (/^[^/]+\.xml$/.test(target)) return `word/${target}`;
  }
  return undefined;
}

function columnIndex(ref: string): number | null {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1];
  if (letters === undefined) return null;
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function runsText(xml: string): string {
  const runs = without(xml, /<(?:[\w.-]+:)?rPh\b/g, /<\/(?:[\w.-]+:)?rPh>/g);
  return [...elements(runs, /<(?:[\w.-]+:)?t(?:\s[^<>]*)?>/g, /<\/(?:[\w.-]+:)?t>/g)]
    .map((t) => unescapeXlsx(decode(t.body ?? ""))).join("");
}

// --- Excel dates ---------------------------------------------------------------
// Excel stores a date as a count of days, and only the cell's number format says it is one: read as stored, a due
// date of 25 December 2026 is 46381, which nobody can check against the sheet.

interface DateFormat {
  date: boolean;
  time: boolean;
  /** `[h]:mm`: hours that go on past 24. */
  elapsed: boolean;
}

// The formats Excel knows by number and leaves out of the file, the East Asian ones included (ECMA-376, 18.8.30).
function builtinDateFormat(id: number): DateFormat | null {
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 54) || id === 57 || id === 58) {
    return { date: true, time: false, elapsed: false };
  }
  if ((id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47 || id === 55 || id === 56) {
    return { date: false, time: true, elapsed: false };
  }
  if (id === 22) return { date: true, time: true, elapsed: false };
  if (id === 46) return { date: false, time: true, elapsed: true };
  return null;
}

/** What a format code shows of a date, from its first section; null for a number, an amount or text. */
function dateFormatOf(code: string): DateFormat | null {
  // Excel's own limit on a format code: a longer one is not a format it wrote.
  if (code.length > 255) return null;
  // Text in quotes, an escaped or padding character, and AM/PM hold letters that are not date parts.
  const plain = code.replace(/"[^"]*"|[\\_*]./g, "").replace(/am\/pm|a\/p/gi, "").split(";")[0];
  const elapsed = /\[(?:h+|m+|s+)\]/i.test(plain);
  const parts = plain.replace(/\[[^\]]*\]/g, "");
  const time = elapsed || /[hs]/i.test(parts);
  // An m beside hours or seconds is minutes; on its own it is a month.
  const date = /[yd]/i.test(parts) || (!time && /m/i.test(parts));
  return date || time ? { date, time, elapsed } : null;
}

/** For each cell style, by its place in cellXfs: how it shows a date, or null when it shows a number. */
function dateStyles(xml: string): Array<DateFormat | null> {
  const section = (name: string) =>
    elements(xml, new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^<>]*>`, "g"), new RegExp(`</(?:[\\w.-]+:)?${name}>`, "g")).next().value?.body ?? "";
  const custom = new Map<number, DateFormat | null>();
  for (const m of section("numFmts").matchAll(/<(?:[\w.-]+:)?numFmt\b([^<>]*)>/g)) {
    custom.set(Number(attr(m[1], "numFmtId")), dateFormatOf(attr(m[1], "formatCode") ?? ""));
  }
  return [...section("cellXfs").matchAll(/<(?:[\w.-]+:)?xf\b([^<>]*)>/g)].map((m) => {
    const id = Number(attr(m[1], "numFmtId") ?? 0);
    return custom.has(id) ? custom.get(id) ?? null : builtinDateFormat(id);
  });
}

const DAY_SECONDS = 86_400;
const LAST_DAY = 2_958_465; // 9999-12-31, the last date Excel has.

/** A date cell's stored count as the date it is (2026-12-25, 2026-12-25 14:30, 14:30), or null for a count Excel has
 *  no date for. ISO order, whatever the format: 03/04 is two different days to two readers. */
function dateText(stored: string, format: DateFormat, from1904: boolean): string | null {
  const count = stored.trim() === "" ? Number.NaN : Number(stored);
  if (!(count >= 0 && count <= LAST_DAY + 1)) return null;
  const two = (n: number) => String(n).padStart(2, "0");
  const clock = (seconds: number) => {
    const s = seconds % 60;
    return `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}${s === 0 ? "" : `:${two(s)}`}`;
  };
  // A time is a fraction no binary number holds exactly: 14:30 comes back as 14:29:59.99 unless it is rounded first.
  const seconds = Math.round(count * DAY_SECONDS);
  if (format.elapsed && !format.date) return clock(seconds);
  if (!format.date) return clock(seconds % DAY_SECONDS);
  const day = (format.time ? Math.floor(seconds / DAY_SECONDS) : Math.floor(count)) + (from1904 ? 1462 : 0);
  if (day < 1 || day > LAST_DAY) return null;
  // Excel counts a 29 February 1900 that never was, so the days before it are one off.
  const date = day === 60
    ? "1900-02-29"
    : new Date(Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * DAY_SECONDS * 1000).toISOString().slice(0, 10);
  return format.time ? `${date} ${clock(seconds % DAY_SECONDS)}` : date;
}

/** An Excel workbook's text: each sheet, in workbook order, as a "## <name>" section and a Markdown table. */
export function xlsxText(parts: Map<string, string>): string {
  const workbook = parts.get("xl/workbook.xml");
  if (workbook === undefined) throw new OoxmlError("it has no workbook part");
  const rels = new Map<string, string>();
  for (const m of (parts.get("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<(?:[\w.-]+:)?Relationship\b([^<>]*)>/g)) {
    const id = attr(m[1], "Id");
    const target = attr(m[1], "Target");
    if (id !== undefined && target !== undefined) {
      rels.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`);
    }
  }
  const stringTags = /<(?:[\w.-]+:)?si\b[^<>]*?(\/?)>/g;
  const shared = [...elements(parts.get("xl/sharedStrings.xml") ?? "", stringTags, /<\/(?:[\w.-]+:)?si>/g, (tag) => tag[1] === "/")]
    .map((si) => runsText(si.body ?? ""));
  const styles = dateStyles(parts.get("xl/styles.xml") ?? "");
  const from1904 = ["1", "true"].includes(attr(/<(?:[\w.-]+:)?workbookPr\b([^<>]*)>/.exec(workbook)?.[1] ?? "", "date1904") ?? "");
  const out: string[] = [];
  for (const m of workbook.matchAll(/<(?:[\w.-]+:)?sheet\b([^<>]*?)\/?>/g)) {
    const name = oneLine(unescapeXlsx(attr(m[1], "name") ?? "Sheet"));
    const path = rels.get(attr(m[1], "id") ?? "");
    const xml = path === undefined ? undefined : parts.get(path);
    if (xml === undefined) continue;
    const rows: string[][] = [];
    const rowTags = /<(?:[\w.-]+:)?row\b[^<>]*?(\/?)>/g;
    for (const r of elements(xml, rowTags, /<\/(?:[\w.-]+:)?row>/g, (tag) => tag[1] === "/")) {
      const cells: string[] = [];
      let next = 0;
      const cellTags = /<(?:[\w.-]+:)?c\b([^<>]*?)(\/?)>/g;
      for (const c of elements(r.body ?? "", cellTags, /<\/(?:[\w.-]+:)?c>/g, (tag) => tag[2] === "/")) {
        const attrs = c.tag[1];
        const at = columnIndex(attr(attrs, "r") ?? "") ?? next;
        if (at >= XLSX_COLUMNS_MAX) {
          next = at;
          continue;
        }
        const body = c.body ?? "";
        const type = attr(attrs, "t");
        const v = elements(body, /<(?:[\w.-]+:)?v>/g, /<\/(?:[\w.-]+:)?v>/g).next().value?.body;
        const format = type === undefined || type === "n" ? styles[Number(attr(attrs, "s") ?? 0)] ?? null : null;
        const value = type === "s" && v !== undefined
          ? (shared[Number(v)] ?? "")
          : type === "inlineStr"
          ? runsText(body)
          : type === "b" && v !== undefined
          ? (v.trim() === "1" ? "TRUE" : "FALSE")
          : (format !== null && v !== undefined ? dateText(v, format, from1904) : null) ?? unescapeXlsx(decode(v ?? ""));
        while (cells.length < at) cells.push("");
        cells[at] = value;
        next = at + 1;
      }
      while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
      if (cells.length > 0) rows.push(cells);
    }
    out.push(`## ${name}`, "", ...table(rows), "");
  }
  return out.join("\n").trim();
}

// What a slide repeats from its layout: its number, date, footer and header, as a Word file's headers are not read.
const SLIDE_FURNITURE = new Set(["sldNum", "dt", "ftr", "hdr"]);

/** The text of a slide, or of its notes page: each shape's paragraphs as lines, its tables as Markdown tables. */
function slideText(xml: string): string {
  const out: string[] = [];
  let para = "";
  let inText = false;
  let furniture = false;
  let inTable = false;
  let rows: string[][] = [];
  let row: string[] = [];
  let cellParas: string[] = [];
  let covered = false;
  for (const m of dropFallbacks(xml).matchAll(MARKUP)) {
    const [, closing, name, attrs, selfClosing, text] = m;
    if (text !== undefined) {
      if (inText) para += decode(text);
      continue;
    }
    if (name === "t") inText = closing !== "/" && selfClosing !== "/";
    else if (name === "br" && closing !== "/") para += "\n";
    else if (name === "sp") furniture = false;
    else if (name === "ph" && closing !== "/") furniture = SLIDE_FURNITURE.has(attr(attrs, "type") ?? "");
    else if (name === "p" && closing === "/") {
      if (inTable) cellParas.push(para);
      else if (!furniture) out.push(para);
      para = "";
    } else if (name === "tbl") {
      if (closing !== "/") rows = [];
      else out.push(...table(rows), "");
      inTable = closing !== "/";
    } else if (name === "tr") {
      if (closing !== "/") row = [];
      else rows.push(row);
    } else if (name === "tc") {
      // Unlike Word, PowerPoint writes a cell for every column: one a merge covers is marked, and may keep text
      // from before the merge that the slide does not show.
      if (closing !== "/") {
        cellParas = [];
        covered = [attr(attrs, "hMerge"), attr(attrs, "vMerge")].some((v) => v === "1" || v === "true");
      } else row.push(covered ? "" : cellParas.join("\n"));
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

interface PartLink {
  id: string;
  type: string;
  /** The part it names, from the archive's root. */
  target: string;
}

function relsOf(part: string): string {
  return posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
}

/** The parts of the archive that `part` links to, from its relationships. */
function partLinks(rels: string | undefined, part: string): PartLink[] {
  const links: PartLink[] = [];
  for (const m of (rels ?? "").matchAll(/<(?:[\w.-]+:)?Relationship\b([^<>]*)>/g)) {
    const id = attr(m[1], "Id");
    const target = attr(m[1], "Target");
    if (id === undefined || target === undefined || attr(m[1], "TargetMode") === "External") continue;
    links.push({
      id,
      type: attr(m[1], "Type") ?? "",
      target: target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(part), target),
    });
  }
  return links;
}

/** A presentation's text: each slide, in the order it is shown, as a "## Slide <n>" section, its speaker notes under it. */
function pptxText(buf: Buffer): string {
  const main = powerpointMainPart(buf, new Set(listZip(buf).map((entry) => entry.name)));
  if (main === null) throw new OoxmlError("it has no presentation part");
  // Only the parts the text comes from are inflated, all under one budget: a deck is mostly pictures and layouts.
  let left = OOXML_TOTAL_INFLATE_MAX;
  const read = (names: ReadonlySet<string>): Map<string, string> => {
    const parts = readParts(buf, (name) => names.has(name), { totalMax: left });
    for (const text of parts.values()) left -= Buffer.byteLength(text);
    return parts;
  };
  const head = read(new Set([main, relsOf(main)]));
  const byId = new Map(partLinks(head.get(relsOf(main)), main).map((link) => [link.id, link.target]));
  // A slide has two ids: its own number (id) and the relationship (r:id, whatever the prefix) that names its part.
  // A Set, because a slide is in a deck once: a list that repeats one part cannot repeat its text.
  const slides = new Set<string>();
  for (const m of (head.get(main) ?? "").matchAll(/<(?:[\w.-]+:)?sldId\b([^<>]*)>/g)) {
    const target = byId.get(/\s[\w.-]+:id\s*=\s*"([^"]*)"/.exec(m[1])?.[1] ?? "");
    if (target !== undefined) slides.add(target);
  }
  const parts = read(new Set([...slides].flatMap((slide) => [slide, relsOf(slide)])));
  // Likewise a notes page belongs to one slide, the first that names it.
  const slideOf = new Map<string, string>();
  for (const slide of slides) {
    const notes = partLinks(parts.get(relsOf(slide)), slide).find((link) => link.type.endsWith("/notesSlide"));
    if (notes !== undefined && !slideOf.has(notes.target)) slideOf.set(notes.target, slide);
  }
  const notesOf = new Map([...read(new Set(slideOf.keys()))].map(([name, xml]) => [slideOf.get(name), xml]));
  const out: string[] = [];
  let found = false;
  for (const [i, slide] of [...slides].entries()) {
    const xml = parts.get(slide);
    if (xml === undefined) continue;
    const text = slideText(xml);
    const spoken = slideText(notesOf.get(slide) ?? "");
    if (text !== "" || spoken !== "") found = true;
    out.push(`## Slide ${i + 1}`, "", text, "", ...(spoken === "" ? [] : ["Notes:", "", spoken, ""]));
  }
  // A deck of pictures has no text: its headings alone would make it look read.
  return found ? out.join("\n").replace(/\n{3,}/g, "\n\n").trim() : "";
}

/** The text of a Word, Excel or PowerPoint file. Throws an OoxmlError, in the person's terms, for one it cannot read. */
export function officeText(buf: Buffer, kind: OfficeKind): string {
  if (kind === "powerpoint") return pptxText(buf);
  if (kind === "word") {
    const main = wordMainPart(buf, new Set(listZip(buf).map((entry) => entry.name)));
    if (main === null) throw new OoxmlError("it has no document part");
    const mainRels = main.replace(/^word\/(.*)$/, "word/_rels/$1.rels");
    const head = readParts(buf, (name) => name === main || name === mainRels);
    const used = [...head.values()].reduce((total, text) => total + Buffer.byteLength(text), 0);
    const [footnotes, endnotes] = (["footnote", "endnote"] as const).map((kind) => wordNotesPart(head.get(mainRels) ?? "", kind));
    const rest = readParts(buf, (name) => name === footnotes || name === endnotes, { totalMax: OOXML_TOTAL_INFLATE_MAX - used });
    return docxText(head, main, { footnote: rest.get(footnotes ?? ""), endnote: rest.get(endnotes ?? "") });
  }
  // The workbook and its relationships first, then exactly the parts they name: a sheet may live anywhere.
  const head = readParts(buf, (name) => name === "xl/workbook.xml" || name === "xl/_rels/workbook.xml.rels");
  const used = [...head.values()].reduce((total, text) => total + Buffer.byteLength(text), 0);
  const targets = new Set(
    [...(head.get("xl/_rels/workbook.xml.rels") ?? "").matchAll(/\sTarget\s*=\s*"([^"]*)"/g)]
      .map((m) => decode(m[1])).map((target) => target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`),
  );
  const rest = readParts(buf, (name) => name === "xl/sharedStrings.xml" || targets.has(name), {
    totalMax: OOXML_TOTAL_INFLATE_MAX - used,
  });
  return xlsxText(new Map([...head, ...rest]));
}

/** The reader as its own process: the file's bytes on stdin, `--kind word|excel|powerpoint`, its text on stdout, cut one
 *  character past `--char-cap` so the caller can tell it was cut. A file it cannot open exits 2 with the reason on
 *  stderr, in the person's terms; any other failure exits 1 and says nothing. */
export function readOfficeMain(argv: string[]): number {
  const at = argv.indexOf("--kind");
  const kind = at >= 0 ? argv[at + 1] : undefined;
  if (kind !== "word" && kind !== "excel" && kind !== "powerpoint") return 1;
  const capAt = argv.indexOf("--char-cap");
  const cap = capAt >= 0 ? Number(argv[capAt + 1]) : Number.NaN;
  let text: string;
  try {
    text = officeText(readFileSync(0), kind);
  } catch (e) {
    if (!(e instanceof OoxmlError)) return 1;
    process.stderr.write(e.message);
    return 2;
  }
  process.stdout.write(Number.isInteger(cap) && cap >= 0 ? text.slice(0, cap + 1) : text);
  return 0;
}

if (import.meta.main) process.exitCode = readOfficeMain(process.argv.slice(2));
