import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  decideFence,
  type ReadUnitSourceManifestResult,
  repoDir,
  restrictSourceListing,
  reviewArtifactEntries,
  splitSourcePathKey,
  workspaceSourceState,
} from "./aidlc-lib.ts";

export const CLAUDE_READ_DEFAULT_LIMIT = 2000;

export interface ReadSpan {
  path: string;
  from: number;
  to: number;
}

export interface ReviewWatch {
  reviewer: string;
  stage: string;
  unit: string;
  dispatched: number;
}

export interface UnreadFile {
  path: string;
  lines: number;
  read: ReadonlyArray<readonly [number, number]>;
}

interface LedgerLine extends ReviewWatch {
  spans: ReadSpan[];
}

export function reviewReadsPath(dispatchPath: string): string {
  return join(dirname(dispatchPath), "reviewer-reads.jsonl");
}

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

export function readSpanOf(
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
): ReadSpan | null {
  const file = toolInput?.file_path;
  if (typeof file !== "string" || file.length === 0) return null;
  const from = positive(toolInput?.offset) ?? 1;
  const limit = positive(toolInput?.limit) ?? CLAUDE_READ_DEFAULT_LIMIT;
  return { path: canonical(resolve(cwd, file)), from, to: from + limit - 1 };
}

function sameReview(line: ReviewWatch, watch: ReviewWatch): boolean {
  return (
    line.reviewer === watch.reviewer &&
    line.stage === watch.stage &&
    line.unit === watch.unit &&
    line.dispatched === watch.dispatched
  );
}

function watchedLines(ledger: string, watch: ReviewWatch): LedgerLine[] | null {
  let text: string;
  try {
    text = readFileSync(ledger, "utf-8");
  } catch {
    return null;
  }
  return text.split("\n").flatMap((row) => {
    try {
      const line = JSON.parse(row) as LedgerLine;
      return Array.isArray(line.spans) && sameReview(line, watch) ? [line] : [];
    } catch {
      return [];
    }
  });
}

export function recordReviewReads(
  ledger: string,
  watch: ReviewWatch,
  spans: ReadSpan[],
): void {
  if (spans.length === 0 && (watchedLines(ledger, watch)?.length ?? 0) > 0)
    return;
  appendFileSync(ledger, `${JSON.stringify({ ...watch, spans })}\n`);
}

function lineCount(path: string): number {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    return text === ""
      ? 0
      : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  } catch {
    return 0;
  }
}

function merged(spans: ReadonlyArray<ReadSpan>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const { from, to } of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

export function unreadReviewFiles(
  ledger: string,
  watch: ReviewWatch,
  files: readonly string[],
): UnreadFile[] | null {
  const lines = watchedLines(ledger, watch) ?? [];
  if (lines.length === 0) return null;
  const spans = lines.flatMap((line) => line.spans);
  return files.flatMap((file) => {
    const path = canonical(file);
    const read = merged(spans.filter((span) => span.path === path));
    const lines = lineCount(path);
    const whole = read.length > 0 && read[0][0] <= 1 && read[0][1] >= lines;
    return whole ? [] : [{ path: file, lines, read }];
  });
}

function watchOf(dispatchPath: string, review: { reviewer: string; stage: string; unit?: string }): ReviewWatch | null {
  try {
    const record = JSON.parse(readFileSync(dispatchPath, "utf-8")) as Partial<ReviewWatch>;
    if (record.reviewer !== review.reviewer || record.stage !== review.stage || typeof record.unit !== "string") return null;
    if (review.unit !== undefined && record.unit !== review.unit) return null;
    return { reviewer: record.reviewer, stage: record.stage, unit: record.unit, dispatched: statSync(dispatchPath).mtimeMs };
  } catch {
    return null;
  }
}

function sourceFiles(
  projectDir: string,
  manifest: ReadUnitSourceManifestResult | null,
  intent?: string,
  space?: string,
): string[] {
  if (manifest?.ok !== true) return [];
  const listing = workspaceSourceState(projectDir, intent, space)?.listing;
  if (listing === undefined) return [];
  return [...restrictSourceListing(listing, manifest)].flatMap(([key, entry]) => {
    const at = splitSourcePathKey(key);
    if (at === null || !/^100(?:644|755) /.test(entry)) return [];
    return [join(at.repo === "" ? projectDir : repoDir(projectDir, at.repo), at.path)];
  });
}

export function unreadReviewInputs(
  projectDir: string,
  dispatchPaths: readonly string[],
  review: { reviewer: string; stage: string; unit?: string },
  stage: Parameters<typeof reviewArtifactEntries>[1],
  manifest: ReadUnitSourceManifestResult | null,
  options: Parameters<typeof reviewArtifactEntries>[3],
  intent?: string,
  space?: string,
): UnreadFile[] {
  if (decideFence(projectDir, "reviewer-scope").decision === "stand-aside") return [];
  for (const dispatchPath of dispatchPaths) {
    const watch = watchOf(dispatchPath, review);
    if (watch === null) continue;
    const artifacts = (reviewArtifactEntries(projectDir, stage, review.unit, options) ?? [])
      .flatMap((entry) => (entry.path !== null && existsSync(entry.path) ? [entry.path] : []));
    const files = [...new Set([...artifacts, ...sourceFiles(projectDir, manifest, intent, space)])];
    return unreadReviewFiles(reviewReadsPath(dispatchPath), watch, files) ?? [];
  }
  return [];
}
