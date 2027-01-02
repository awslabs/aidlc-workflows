// covers: file:tools/aidlc-knowledge.ts, function:syncDocuments, audit:DOCUMENT_UPDATED
//
// When AI-DLC's own Word, Excel or HTML reader reads something right that it
// used to read wrong, the documents already in the knowledge base kept the old
// text: the files had not changed, so `sync` said "Up to date." One sync now
// reads all of them again. A row here is made old by hand: the reader's number
// before this one, and the text it stored.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanupTestProject, createTestProject, DEFAULT_SPACE, FIXTURES_DIR, resetAidlcEnv } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  documentkbDir,
  documentsDir,
  EXTRACT_BATCH_DOC_CAP,
  onboard,
  PPTX_MIME,
  readIndex,
  showDocument,
  spaceAuditShardPath,
  summarizeDocument,
  syncDocuments,
  writeIndex,
} from "../../core/tools/aidlc-knowledge.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const KNOWLEDGE = pathToFileURL(join(import.meta.dir, "../../core/tools/aidlc-knowledge.ts")).href;
const DIST_DATA = join(import.meta.dir, "../../dist/claude/.claude/tools/data");
const DOCS = join(FIXTURES_DIR, "documents");
const NOW = "2026-12-01T00:00:00.000Z";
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

const page = (words: string) => `<html><body><p>${words}</p></body></html>\n`;
const fixture = (name: string) => readFileSync(join(DOCS, name));
const rowOf = (proj: string, name: string) => {
  const found = readIndex(proj, DEFAULT_SPACE).documents.find((row) => row.source.path === `documents/${name}`);
  expect(found, name).toBeDefined();
  return found!;
};
const shown = (proj: string, name: string) => showDocument(proj, DEFAULT_SPACE, rowOf(proj, name).id);
const sync = (proj: string, partMs?: number) =>
  syncDocuments(proj, DEFAULT_SPACE, NOW, partMs).changes.filter((change) => change.change !== "unchanged")
    .map((change) => `${change.change} ${change.path.replace(/^documents\//, "")}`).sort();
const updates = (proj: string) => {
  const shard = spaceAuditShardPath(proj, DEFAULT_SPACE);
  return existsSync(shard) ? readFileSync(shard, "utf-8").split("DOCUMENT_UPDATED").length - 1 : 0;
};

/** Puts the documents in the base, then makes each row what an older reader left: number "1" and the text given, or the
 *  text it has for null. */
function addedByOlderReader(proj: string, docs: Record<string, string | null>, version = "1"): void {
  // Several named files are one batch, which takes 20.
  const paths = Object.keys(docs).map((name) => join(documentsDir(proj, DEFAULT_SPACE), name));
  for (let i = 0; i < paths.length; i += EXTRACT_BATCH_DOC_CAP) {
    const batch = paths.slice(i, i + EXTRACT_BATCH_DOC_CAP);
    expect(onboard(proj, DEFAULT_SPACE, batch.length > 1 ? batch : batch[0], NOW).refused).toBeUndefined();
  }
  const index = readIndex(proj, DEFAULT_SPACE);
  for (const row of index.documents) {
    const name = row.source.path!.replace(/^documents\//, "");
    if (!(name in docs)) continue;
    const reader = row.extraction.extractor!;
    row.extraction = { ...row.extraction, extractor: { ...reader, version } } as typeof row.extraction;
    const old = docs[name];
    if (old === null) continue;
    writeFileSync(join(documentkbDir(proj, DEFAULT_SPACE), row.id, "content.md"), old);
    row.content = `documentkb/${row.id}/content.md`;
    row.content_sha256 = new Bun.CryptoHasher("sha256").update(old).digest("hex");
    row.extraction = {
      state: "extracted", extractor: { ...reader, version }, chars: old.length, truncated: false, source_revision: row.sha256,
    } as typeof row.extraction;
  }
  writeIndex(proj, DEFAULT_SPACE, index);
}

function treeOf(root: string): Record<string, string> {
  return Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [path.slice(root.length).replaceAll("\\", "/"), readFileSync(path, "utf-8")]));
}

describe("t-knowledge-read-again: one sync reads again what an older reader read", () => {
  test("a Word file, a workbook and a web page get their right text; one whose text is the same is not named", () => {
    const proj = project();
    put(proj, "spec.docx", fixture("spec.docx"));
    put(proj, "mapping.xlsx", fixture("mapping.xlsx"));
    put(proj, "terms.html", page("Keep for 10-20 days."));
    put(proj, "same.html", page("Orders ship on Monday."));
    put(proj, "notes.md", "# Notes\n");
    expect(onboard(proj, DEFAULT_SPACE, join(documentsDir(proj, DEFAULT_SPACE), "notes.md"), NOW).refused).toBeUndefined();
    addedByOlderReader(proj, { "spec.docx": "old Word text", "mapping.xlsx": "old Excel text", "terms.html": "Keep for 1020 days.", "same.html": null });
    const before = updates(proj);
    expect(sync(proj)).toEqual(["retried mapping.xlsx", "retried spec.docx", "retried terms.html"]);
    expect(updates(proj) - before).toBe(3);
    expect(shown(proj, "spec.docx").content).toContain("Paragraph token WOMBAT-3306.");
    expect(shown(proj, "mapping.xlsx").content).toContain("QUOKKA-7731");
    expect(shown(proj, "terms.html").content).toBe("Keep for 10-20 days.");
    expect(shown(proj, "same.html").content).toBe("Orders ship on Monday.");
    // The number moved for all four, so the next sync has nothing to read and writes nothing.
    const stored = readFileSync(join(documentkbDir(proj, DEFAULT_SPACE), "index.json"), "utf-8");
    expect(rowOf(proj, "same.html").extraction.extractor).toEqual({ name: "builtin-html", version: "2" });
    expect(sync(proj)).toEqual([]);
    expect(readFileSync(join(documentkbDir(proj, DEFAULT_SPACE), "index.json"), "utf-8")).toBe(stored);
  });

  test("all of them in one sync, past the limit for new files, which stays, as it does for every other document read again", () => {
    const proj = project();
    const old: Record<string, string> = {};
    for (let i = 0; i < 2 * EXTRACT_BATCH_DOC_CAP + 5; i++) {
      put(proj, `old-${i}.html`, page(`Right ${i}.`));
      old[`old-${i}.html`] = `Wrong ${i}.`;
    }
    addedByOlderReader(proj, old);
    // Before HTML pages were read, one was stored as its markup: read again too, but within the limit.
    const index = readIndex(proj, DEFAULT_SPACE);
    for (let i = 0; i < 5; i++) {
      const row = index.documents[i];
      row.extraction = { ...row.extraction, extractor: { name: "builtin-text", version: "1" } } as typeof row.extraction;
    }
    writeIndex(proj, DEFAULT_SPACE, index);
    for (let i = 0; i < EXTRACT_BATCH_DOC_CAP - 2; i++) put(proj, `new-${i}.md`, `# New ${i}\n`);
    const changes = sync(proj);
    expect(changes.filter((change) => change.startsWith("new "))).toHaveLength(EXTRACT_BATCH_DOC_CAP - 2);
    // 40 by the reader's number, and 2 of the 5 others: the room the new files left.
    expect(changes.filter((change) => change.startsWith("retried "))).toHaveLength(2 * EXTRACT_BATCH_DOC_CAP + 2);
    expect(sync(proj)).toHaveLength(3);
    for (let i = 0; i < 2 * EXTRACT_BATCH_DOC_CAP + 5; i++) expect(shown(proj, `old-${i}.html`).content).toBe(`Right ${i}.`);
    put(proj, "one-more.html", page("x"));
    for (let i = 0; i < EXTRACT_BATCH_DOC_CAP; i++) put(proj, `more-${i}.md`, `# More ${i}\n`);
    expect(() => sync(proj)).toThrow(/over the 20-document batch cap/);
  });

  test("a summary written from the old text is withheld when the text comes out different, and stays when it does not", () => {
    const proj = project();
    put(proj, "terms.html", page("Keep for 10-20 days."));
    put(proj, "same.html", page("Orders ship on Monday."));
    put(proj, "lost.html", page("Returns are free."));
    addedByOlderReader(proj, { "terms.html": "Keep for 1020 days.", "same.html": null, "lost.html": null });
    for (const name of ["terms.html", "same.html", "lost.html"]) {
      const { id, sha256 } = rowOf(proj, name);
      summarizeDocument(proj, DEFAULT_SPACE, id, `Summary of ${name}`, sha256, ["terms"]);
    }
    // Its stored text is gone, so it is written again, the same.
    unlinkSync(join(documentkbDir(proj, DEFAULT_SPACE), rowOf(proj, "lost.html").id, "content.md"));
    expect(sync(proj)).toEqual(["retried lost.html", "retried terms.html"]);
    expect(shown(proj, "lost.html").content).toBe("Returns are free.");
    expect(shown(proj, "lost.html").summary_text).toBe("Summary of lost.html");
    expect(shown(proj, "terms.html").summary_state).toBe("invalidated");
    expect(shown(proj, "terms.html").summary_text).toBeUndefined();
    expect(rowOf(proj, "terms.html").tags).toEqual(["terms"]);
    expect(shown(proj, "same.html").summary_state).toBe("generated");
    expect(shown(proj, "same.html").summary_text).toBe("Summary of same.html");
  });

  // The reader at 4 left a Word file's notes out: its rows are owed a read as much as the first reader's.
  test("a Word file and a workbook that the reader just before this one read are read again, once", () => {
    const proj = project();
    put(proj, "spec.docx", fixture("spec.docx"));
    put(proj, "mapping.xlsx", fixture("mapping.xlsx"));
    addedByOlderReader(proj, { "spec.docx": "old Word text", "mapping.xlsx": "old Excel text" }, "4");
    expect(sync(proj)).toEqual(["retried mapping.xlsx", "retried spec.docx"]);
    expect(shown(proj, "spec.docx").content).toContain("WOMBAT-3306");
    expect(shown(proj, "mapping.xlsx").content).toContain("QUOKKA-7731");
    expect(sync(proj)).toEqual([]);
  });

  test("a row a newer reader wrote is left alone, so two teammates on different versions do not undo each other", () => {
    const proj = project();
    put(proj, "terms.html", page("Keep for 10-20 days."));
    addedByOlderReader(proj, { "terms.html": "What a newer reader read." }, "99");
    const before = treeOf(documentkbDir(proj, DEFAULT_SPACE));
    expect(sync(proj)).toEqual([]);
    expect(treeOf(documentkbDir(proj, DEFAULT_SPACE))["/index.json"]).toBe(before["/index.json"]);
    expect(shown(proj, "terms.html").content).toBe("What a newer reader read.");
  });

  test("two teammates who both sync the shared base write the same bytes", () => {
    const [mine, theirs] = [project(), project()];
    put(mine, "terms.html", page("Keep for 10-20 days."));
    put(mine, "spec.docx", fixture("spec.docx"));
    addedByOlderReader(mine, { "terms.html": "Keep for 1020 days.", "spec.docx": null });
    cpSync(dirname(documentsDir(mine, DEFAULT_SPACE)), dirname(documentsDir(theirs, DEFAULT_SPACE)), { recursive: true });
    expect(sync(mine)).toEqual(["retried terms.html"]);
    expect(sync(theirs, 0)).toEqual(["retried terms.html"]);
    expect(treeOf(documentkbDir(theirs, DEFAULT_SPACE))).toEqual(treeOf(documentkbDir(mine, DEFAULT_SPACE)));
  });

  test("a document that cannot be read this time keeps its text, and the next sync tries again", () => {
    const proj = project();
    // An OLE file under a Word name: no reader of ours opens it.
    put(proj, "locked.docx", Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]));
    addedByOlderReader(proj, { "locked.docx": "The text it has." });
    for (let run = 0; run < 2; run++) {
      expect(sync(proj)).toEqual([]);
      expect(shown(proj, "locked.docx").content).toBe("The text it has.");
      expect(rowOf(proj, "locked.docx").extraction.extractor?.version).toBe("1");
    }
  });

  test("one that failed before is tried once more: read now, or left as it was without a word", () => {
    const proj = project();
    put(proj, "spec.docx", fixture("spec.docx"));
    put(proj, "locked.xlsx", Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]));
    addedByOlderReader(proj, { "spec.docx": null, "locked.xlsx": null });
    const index = readIndex(proj, DEFAULT_SPACE);
    const spec = index.documents.find((row) => row.source.path === "documents/spec.docx")!;
    spec.extraction = {
      state: "extraction_failed", extractor: { name: "builtin-ooxml", version: "1" }, reason: "AI-DLC could not read it as a Word file",
      detectedType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", source_revision: spec.sha256,
    } as typeof spec.extraction;
    delete spec.content;
    delete spec.content_sha256;
    writeIndex(proj, DEFAULT_SPACE, index);
    const locked = rowOf(proj, "locked.xlsx").extraction;
    expect(sync(proj)).toEqual(["retried spec.docx"]);
    expect(shown(proj, "spec.docx").content).toContain("WOMBAT-3306");
    expect(rowOf(proj, "locked.xlsx").extraction).toEqual({ ...locked, extractor: { name: "builtin-ooxml", version: "5" } } as typeof locked);
    expect(sync(proj)).toEqual([]);
  });

  test("a type the team reads with its own program is left as it is", () => {
    const proj = project();
    put(proj, "terms.html", page("Keep for 10-20 days."));
    put(proj, "spec.docx", fixture("spec.docx"));
    addedByOlderReader(proj, { "terms.html": "What the team has.", "spec.docx": "old Word text" });
    const root = join(proj, "harness-root");
    cpSync(DIST_DATA, join(root, "tools", "data"), { recursive: true });
    const harness = join(root, "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(harness, "utf-8")) as Record<string, unknown>;
    data.documentExtractors = { "text/html": { argv: ["a-program-that-is-not-here", "$IN"] } };
    writeFileSync(harness, JSON.stringify(data));
    const script = join(proj, "team-sync.ts");
    writeFileSync(script, `import { syncDocuments } from ${JSON.stringify(KNOWLEDGE)};
const { changes } = syncDocuments(${JSON.stringify(proj)}, "default", ${JSON.stringify(NOW)});
process.stdout.write(JSON.stringify(changes.filter((c) => c.change !== "unchanged").map((c) => c.path)));
`);
    const r = spawnSync(process.execPath, [script], {
      encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: { ...process.env, AIDLC_RUNTIME_HARNESS_ROOT: root, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(["documents/spec.docx"]);
    expect(shown(proj, "terms.html").content).toBe("What the team has.");
    expect(rowOf(proj, "terms.html").extraction.extractor).toEqual({ name: "builtin-html", version: "1" });
  });

  // Before AI-DLC read decks one was recorded as application/octet-stream, so that is the type a team set its program up
  // for. The program here says which of the two it was asked as, and how many bytes the file has.
  const OCTET = "application/octet-stream";
  const DECK_LOCKED = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]);
  function teamSync(proj: string, types: readonly string[]): void {
    const root = join(proj, "harness-root");
    cpSync(DIST_DATA, join(root, "tools", "data"), { recursive: true });
    const harness = join(root, "tools", "data", "harness.json");
    const data = JSON.parse(readFileSync(harness, "utf-8")) as Record<string, unknown>;
    data.documentExtractors = Object.fromEntries(types.map((type) => {
      const program = join(proj, `team-${type === OCTET ? "octet" : "deck"}.ts`);
      writeFileSync(program, `import { statSync } from "node:fs";
console.log("TEAM ${type === OCTET ? "octet" : "deck"} " + statSync(process.argv[2]).size);
`);
      return [type, { argv: [process.execPath, program, "$IN"] }];
    }));
    writeFileSync(harness, JSON.stringify(data));
    const script = join(proj, "team-sync.ts");
    writeFileSync(script, `import { syncDocuments } from ${JSON.stringify(KNOWLEDGE)};
syncDocuments(${JSON.stringify(proj)}, "default", ${JSON.stringify(NOW)});
`);
    const r = spawnSync(process.execPath, [script], {
      encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: { ...process.env, AIDLC_RUNTIME_HARNESS_ROOT: root, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(r.status, r.stderr).toBe(0);
  }
  // The same deck saved again: one byte of zip comment more.
  const savedAgain = (deck: Buffer): Buffer => {
    const out = Buffer.concat([deck, Buffer.from("x")]);
    out.writeUInt16LE(1, deck.length - 2);
    return out;
  };

  test("a team that set its program up for application/octet-stream goes on reading a new deck and a changed one with it", () => {
    const proj = project();
    const deck = fixture("deck.pptx");
    put(proj, "changed.pptx", deck);
    teamSync(proj, [OCTET]);
    put(proj, "changed.pptx", savedAgain(deck));
    put(proj, "new.pptx", deck);
    teamSync(proj, [OCTET]);
    expect(["new.pptx", "changed.pptx"].map((name) => shown(proj, name).content?.split("\n")[0]))
      .toEqual([`TEAM octet ${deck.length}`, `TEAM octet ${deck.length + 1}`]);
  });

  test("a deck with a password that such a program reads keeps its text when it is saved again", () => {
    const proj = project();
    put(proj, "locked.pptx", DECK_LOCKED);
    teamSync(proj, [OCTET]);
    expect(shown(proj, "locked.pptx").content?.trim()).toBe(`TEAM octet ${DECK_LOCKED.length}`);
    put(proj, "locked.pptx", Buffer.concat([DECK_LOCKED, Buffer.alloc(8)]));
    teamSync(proj, [OCTET]);
    expect(shown(proj, "locked.pptx").content?.trim()).toBe(`TEAM octet ${DECK_LOCKED.length + 8}`);
  });

  test("a program set up for the deck's own type reads it, also beside one for application/octet-stream", () => {
    const deck = fixture("deck.pptx");
    for (const types of [[PPTX_MIME], [PPTX_MIME, OCTET]]) {
      const proj = project();
      put(proj, "deck.pptx", deck);
      teamSync(proj, types);
      expect(shown(proj, "deck.pptx").content?.trim(), types.join(" and ")).toBe(`TEAM deck ${deck.length}`);
    }
  });

  test("a team with a program for another type only has its decks read by AI-DLC, and one with a password refused with the reason", () => {
    const proj = project();
    put(proj, "deck.pptx", fixture("deck.pptx"));
    put(proj, "locked.pptx", DECK_LOCKED);
    teamSync(proj, ["text/html"]);
    expect(shown(proj, "deck.pptx").content).toContain("PLATYPUS-4418");
    expect(rowOf(proj, "locked.pptx").extraction.reason).toContain("password-protected");
  });

  // A part ends after as many new texts as one later sync writes again, or when its time is up (here at once). The run
  // kills itself at the first look at the clock after a part is stored whole, before the next one is.
  for (const [ends, partMs, kept] of [["when it is full", "Infinity", EXTRACT_BATCH_DOC_CAP], ["when its time is up", "0", 1]] as const) {
    test(`a sync broken off in the middle keeps the new file and what it read again, and the next one goes on: a part ends ${ends}`, () => {
      const proj = project();
      const count = EXTRACT_BATCH_DOC_CAP + 5;
      const old: Record<string, string> = {};
      for (let i = 0; i < count; i++) {
        put(proj, `old-${i}.html`, page(`Right ${i}.`));
        old[`old-${i}.html`] = `Wrong ${i}.`;
      }
      addedByOlderReader(proj, old);
      put(proj, "today.md", "# Added today\n");
      const script = join(proj, "sync.ts");
      writeFileSync(script, `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { documentkbDir, readIndex, syncDocuments } from ${JSON.stringify(KNOWLEDGE)};
const proj = ${JSON.stringify(proj)};
const clock = performance.now.bind(performance);
let looking = false;
performance.now = () => {
  if (looking) return clock();
  looking = true;
  const part = readIndex(proj, "default").documents.filter((row) => row.extraction.extractor?.version === "2");
  if (part.length > 0 && part.every((row) =>
    readFileSync(join(documentkbDir(proj, "default"), row.id, "content.md"), "utf-8").startsWith("Right"))) process.kill(process.pid, "SIGKILL");
  looking = false;
  return clock();
};
syncDocuments(proj, "default", ${JSON.stringify(NOW)}, ${partMs});
`);
      const r = spawnSync(process.execPath, [script], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
      expect(r.status, "the run was over before it could be broken off").not.toBe(0);
      const right = () => readIndex(proj, DEFAULT_SPACE).documents.filter((row) =>
        showDocument(proj, DEFAULT_SPACE, row.id).content?.startsWith("Right")).length;
      expect(right()).toBe(kept);
      expect(shown(proj, "today.md").content).toContain("Added today");
      expect(sync(proj)).toHaveLength(count - kept);
      expect(right()).toBe(count);
      expect(sync(proj)).toEqual([]);
    });
  }

  test("a sync broken off between storing the index and the texts of a part: the next one stores all of them", () => {
    const proj = project();
    const old: Record<string, string> = {};
    for (let i = 0; i < EXTRACT_BATCH_DOC_CAP; i++) {
      put(proj, `old-${i}.html`, page(`Right ${i}.`));
      old[`old-${i}.html`] = `Wrong ${i}.`;
    }
    addedByOlderReader(proj, old);
    const texts = readIndex(proj, DEFAULT_SPACE).documents.map((row) => join(documentkbDir(proj, DEFAULT_SPACE), row.id, "content.md"));
    const before = texts.map((path) => readFileSync(path));
    expect(sync(proj)).toHaveLength(EXTRACT_BATCH_DOC_CAP);
    for (const [i, path] of texts.entries()) writeFileSync(path, before[i]);
    expect(shown(proj, "old-0.html").content).toBeUndefined();
    expect(sync(proj)).toHaveLength(EXTRACT_BATCH_DOC_CAP);
    for (let i = 0; i < EXTRACT_BATCH_DOC_CAP; i++) expect(shown(proj, `old-${i}.html`).content).toBe(`Right ${i}.`);
  });
});
