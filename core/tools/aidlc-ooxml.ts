// aidlc-ooxml.ts - the text of a Word (.docx) or Excel (.xlsx) file for the
// knowledge index, read with Bun's built-ins only. Both are zip archives of
// XML. Bytes in, text out, no I/O, except `readOfficeMain`, the reader as the
// child process the knowledge index runs under its extraction timeout.
//
// Every size, offset and count the file states is the author's to choose, so
// each is checked against the buffer before it is used, and the reader fails
// closed (an error) rather than guessing. The central directory is the one
// listing used, for detection and for reading: its sizes are real even in a
// streamed zip (bit 3, as Java, Apache POI and Go write them), where a local
// header carries zeros.
import { readFileSync } from "node:fs";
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

/** A Word file's main part: the part in word/ that the package's relationships name as its officeDocument (Word
 *  on the web may save it as word/document2.xml), else word/document.xml. Null when the archive has neither. */
function wordMainPart(buf: Buffer, names: Set<string>): string | null {
  let rels = "";
  try {
    rels = readParts(buf, (name) => name === PACKAGE_RELS, { entryMax: PACKAGE_RELS_MAX }).get(PACKAGE_RELS) ?? "";
  } catch (e) {
    if (!(e instanceof OoxmlError)) throw e;
  }
  for (const m of rels.matchAll(/<(?:[\w.-]+:)?Relationship\b([^<>]*)>/g)) {
    if (!(attr(m[1], "Type") ?? "").endsWith("/officeDocument") || attr(m[1], "TargetMode") === "External") continue;
    const target = (attr(m[1], "Target") ?? "").replace(/^\.?\//, "");
    if (/^word\/[^/]+\.xml$/.test(target) && names.has(target)) return target;
  }
  return names.has("word/document.xml") ? "word/document.xml" : null;
}

/** Word, Excel, or neither, from the archive's part names and its package relationships. */
export function ooxmlKind(buf: Buffer): "word" | "excel" | null {
  let names: Set<string>;
  try {
    names = new Set(listZip(buf).map((entry) => entry.name));
  } catch {
    return null;
  }
  if (!names.has("[Content_Types].xml")) return null;
  if (wordMainPart(buf, names) !== null) return "word";
  if (names.has("xl/workbook.xml")) return "excel";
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

// A symbol Word inserts from a symbol font (Insert > Symbol) is a w:sym element naming the font and the
// character's code in that font, not text: the tick in a "yes / no" column is one. The code sits in F000-F0FF
// (or below 100), the font's own table, and is read through that table as the sign a person sees. Where the
// exact sign is outside the common fonts the plain sign of the same meaning is written (Wingdings' bold ballot
// X reads as ✗). A code these tables do not hold is written as U+FFFD, so a mark is never silently missing,
// and a symbol from any other font is the character its code names.
// Each entry is the code's two hex digits and then its sign.
const signs = (list: string): Map<number, string> =>
  new Map(list.split(" ").map((entry): [number, string] => [Number.parseInt(entry.slice(0, 2), 16), entry.slice(2)]));
const SYMBOL_FONTS: Record<string, Map<number, string>> = {
  wingdings: signs(
    "4a☺ 4c☹ 6c● 6e■ 6f☐ 70☐ 71❑ 72❒ 75◆ 76❖ 77◆ 9f• a7▪ a8☐ ab★ df← e0→ e1↑ e2↓ e7← e8→ e9↑ ea↓ ef⇦ " +
    "f0⇨ f1⇧ f2⇩ fb✗ fc✔ fd☒ fe☑",
  ),
  "wingdings 2": signs("4f✗ 50✓ 51☒ 52☑ 53☒ 54☒ 97● 98● a3☐"),
  symbol: signs(
    "44Δ 53Σ 57Ω 61α 62β 64δ 67γ 6cλ 6dμ 70π 73σ 77ω a2′ a3≤ a5∞ ab↔ ac← ad↑ ae→ af↓ b0° b1± b2″ b3≥ " +
    "b4× b7• b8÷ b9≠ ba≡ bb≈ ce∈ d6√ d7⋅ db⇔ dc⇐ de⇒ e5∑ f2∫",
  ),
};

function symbolText(font: string | undefined, char: string | undefined): string {
  if (char === undefined || !/^[0-9a-fA-F]{1,6}$/.test(char)) return "";
  const code = Number.parseInt(char, 16);
  const ownTable = code < 0x100 || (code >= 0xf000 && code <= 0xf0ff);
  const table = SYMBOL_FONTS[(font ?? "").trim().toLowerCase()];
  if (table !== undefined && ownTable) return table.get(code & 0xff) ?? "\uFFFD";
  if (code >= 0xe000 && code <= 0xf8ff) return "\uFFFD";
  return code > 0x1f && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "";
}

// Raised and lowered text is formatting, and without it a power reads as another number: 10 with a raised 6
// read as 106. A raised or lowered piece made only of characters that have a raised or lowered form is written
// in that form (10⁶, m², CO₂, 2ⁿ); any other piece, the "st" of 1st or a trade mark, is read as before.
const RAISED: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "\u2212": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", n: "ⁿ", i: "ⁱ",
};
const LOWERED: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "\u2212": "₋", "=": "₌", "(": "₍", ")": "₎",
};

function scripted(text: string, forms: Record<string, string>): string | null {
  let out = "";
  for (const ch of text) {
    const form = forms[ch];
    if (form === undefined) return null;
    out += form;
  }
  return out;
}

// An equation (m:oMath) keeps a fraction, a power, a root and a bracket as elements around their parts, and
// only the parts are characters: "amount over 100" read as amount100 and "b squared" as b2. Each is written the
// way it is typed on one line: a fraction as (amount/100), a power or index in its raised or lowered form or
// as ^(...) and _(...), a root as √(...), and a bracket with the signs the equation names (round by default).
type MathPart = { name: string; text: string; said: number; open?: string; close?: string; between?: string; sign?: string };
const MATH_PARTS = new Set(["f", "num", "den", "sup", "sub", "deg", "rad", "d", "nary", "e"]);

function mathText(part: MathPart, within: string | undefined, around: MathPart | undefined): string {
  const inside = part.text;
  // Text that is one bracket already takes no second one.
  const bracketed = /^\([^()]*\)$/.test(inside);
  const whole = bracketed || /^[\p{L}\p{N}.,]*$/u.test(inside) ? inside : `(${inside})`;
  switch (part.name) {
    case "f": return `(${inside})`;
    case "num": return whole;
    // Under the line, 2a is one thing: a number or a word stands bare, anything else in a bracket.
    case "den": return `${around?.between ?? "/"}${bracketed || /^(?:\p{L}+|[\p{N}.,]+)$/u.test(inside) ? inside : `(${inside})`}`;
    case "sup": return scripted(inside, RAISED) ?? `^(${inside})`;
    case "sub": return scripted(inside, LOWERED) ?? `_(${inside})`;
    case "deg": return inside === "" ? "" : `[${inside}]`;
    case "rad": return `√${inside}`;
    case "d": return bracketed && part.open === undefined && part.close === undefined
        ? inside
        : `${part.open ?? "("}${inside}${part.close ?? ")"}`;
    case "nary": return `${part.sign ?? "∫"}${inside}`;
  }
  if (within === "rad") return `(${inside})`;
  if (within === "sSup" || within === "sSub" || within === "sSubSup") return whole;
  if (within === "d" && around?.name === "d") return `${around.said++ > 0 ? around.between ?? "|" : ""}${inside}`;
  if (within === "nary" || within === "func") return ` ${inside}`;
  return inside;
}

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
  // A run's own properties say whether its text is raised or lowered. A paragraph mark's properties sit in no
  // run, and rPrChange holds the formatting from before a tracked change. A style's raised text is not read.
  let inRun = false;
  let script: Record<string, string> | null = null;
  let formerFormat = 0;
  // A check box of a form field (w:ffData) has no text: w:checked is its state, else w:default, else it is clear.
  let box: { checked?: boolean; preset?: boolean } | null = null;
  const on = (attrs: string) => !["0", "false", "off"].includes(attr(attrs, "val") ?? "1");
  let inMath = 0;
  const mathPath: string[] = [];
  const math: MathPart[] = [];
  const add = (piece: string) => {
    if (movedAway !== 0) return;
    if (math.length > 0) math[math.length - 1].text += piece;
    else para += piece;
  };
  const mathTag = (name: string, attrs: string, opens: boolean, closes: boolean) => {
    const part = math[math.length - 1];
    if (opens && closes) {
      // A bracket's signs and a sum's sign are properties of the part they belong to.
      const of = mathPath[mathPath.length - 1];
      const val = attr(attrs, "val") ?? "";
      if (of === "dPr" && part?.name === "d") {
        if (name === "begChr") part.open = val;
        else if (name === "endChr") part.close = val;
        else if (name === "sepChr") part.between = val;
      } else if (of === "naryPr" && part?.name === "nary" && name === "chr") part.sign = val;
      // Two parts stacked without a bar, as in a binomial, are no division: a space stands between them.
      else if (of === "fPr" && part?.name === "f" && name === "type" && val === "noBar") part.between = " ";
    } else if (opens) {
      mathPath.push(name);
      if (MATH_PARTS.has(name)) math.push({ name, text: "", said: 0 });
    } else {
      if (mathPath[mathPath.length - 1] === name) mathPath.pop();
      if (!MATH_PARTS.has(name) || part?.name !== name) return;
      math.pop();
      add(mathText(part, mathPath[mathPath.length - 1], math[math.length - 1]));
    }
  };
  for (const m of dropFallbacks(xml).matchAll(/<(\/?)(?:[\w.-]+:)?([\w.-]+)(?![\w.-])([^<>]*?)(\/?)>|([^<]+)/g)) {
    const [, closing, name, attrs, selfClosing, text] = m;
    if (text !== undefined) {
      if (inText) add(script === null ? decode(text) : scripted(decode(text), script) ?? decode(text));
      continue;
    }
    if (name === "oMath") {
      if (selfClosing !== "/") inMath = closing === "/" ? Math.max(0, inMath - 1) : inMath + 1;
      if (inMath === 0) {
        // An equation that ends with a part still open keeps that part's text.
        while (math.length > 0) add((math.pop() as MathPart).text);
        mathPath.length = 0;
      }
    } else if (inMath > 0) mathTag(name, attrs, closing !== "/", closing === "/" || selfClosing === "/");
    if (name === "r") {
      inRun = closing !== "/" && selfClosing !== "/";
      script = null;
    } else if (name === "rPrChange") {
      if (selfClosing !== "/") formerFormat = closing === "/" ? Math.max(0, formerFormat - 1) : formerFormat + 1;
    } else if (name === "vertAlign" && inRun && formerFormat === 0 && closing !== "/") {
      const val = attr(attrs, "val");
      script = val === "superscript" ? RAISED : val === "subscript" ? LOWERED : null;
    } else if (name === "sym" && closing !== "/" && deleted === 0) add(symbolText(attr(attrs, "font"), attr(attrs, "char")));
    // A deleted w:t is written as w:delText, which is never read; a symbol and a form's check box have no such form, so
    // only the w:del around them says they are gone.
    else if (name === "checkBox") {
      if (closing !== "/" && selfClosing !== "/") box = {};
      else {
        if (deleted === 0) add(box?.checked ?? box?.preset ?? false ? "☒" : "☐");
        box = null;
      }
    } else if (name === "checked" && box !== null && closing !== "/") box.checked = on(attrs);
    else if (name === "default" && box !== null && closing !== "/") box.preset = on(attrs);
    else if (name === "t") inText = closing !== "/" && selfClosing !== "/";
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

/** The text of a Word or Excel file. Throws an OoxmlError, in the person's terms, for one it cannot read. */
export function officeText(buf: Buffer, kind: "word" | "excel"): string {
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

/** The reader as its own process: the file's bytes on stdin, `--kind word|excel`, its text on stdout, cut one
 *  character past `--char-cap` so the caller can tell it was cut. A file it cannot open exits 2 with the reason on
 *  stderr, in the person's terms; any other failure exits 1 and says nothing. */
export function readOfficeMain(argv: string[]): number {
  const at = argv.indexOf("--kind");
  const kind = at >= 0 ? argv[at + 1] : undefined;
  if (kind !== "word" && kind !== "excel") return 1;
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
