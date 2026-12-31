// The words AI-DLC says when Construction, left to run by itself, finishes a
// Unit's stage whose review left points open (#4072): the one line, by how many
// points and stages it covers, and the rows status shows. Every test that reads
// them takes them from here, so a change of the words is made once.

import { join, relative } from "node:path";
import { findStageBySlug } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { seededRecordDir } from "./fixtures.ts";

export interface Place { stage: string; unit: string }
const listed = (items: readonly string[]): string =>
  items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const stageName = (slug: string): string => findStageBySlug(slug)!.name;
const reviewFile = (proj: string, at: Place, review: number): string =>
  relative(proj, join(seededRecordDir(proj), "construction", at.unit, at.stage, "reviews", `review-0${review}.md`)).replaceAll("\\", "/");
const FIXED = "If you want any of them fixed, just say so.";
const ONE_FIXED = "If you want it fixed, just say so.";
// One stage: `points` is the count by severity, `named` each point as the line shows it.
export const oneLine = (proj: string, at: Place, points: string, named: readonly string[], review: number): string =>
  `I finished ${stageName(at.stage)} for ${at.unit} and went on, with ${points} its review left open: ${listed(named)}. ` +
  `The review is in ${reviewFile(proj, at, review)}. ${named.length === 1 ? ONE_FIXED : FIXED}`;
// The review said not ready and gave no list that can be named.
export const noListLine = (proj: string, at: Place, review: number): string =>
  `I finished ${stageName(at.stage)} for ${at.unit} and went on, though its last review says it is not ready. ` +
  `It gave no list of points I can name; read it in ${reviewFile(proj, at, review)}. ${ONE_FIXED}`;
// Several stages: still one line. `more` is how many it counts without naming;
// a place with no points is one whose review gave no list. `changed` is the mark
// of a stage whose documents changed after that review.
type Marked = Place & { changed?: string };
export const DOCUMENTS_CHANGED = "documents changed since its review";
export const DOCUMENT_CHANGED = "document changed since its review";
const seenByNone = (places: readonly Marked[]): string => {
  const marks = places.filter(({ changed }) => changed !== undefined).length;
  return marks === 0 ? "" : `No review has seen ${marks === 1 ? "that change" : "those changes"}. `;
};
export const severalLine = (places: ReadonlyArray<Marked & { points: string | null }>, more = 0): string =>
  "I finished these and went on, with points their reviews left open: " +
  listed([
    ...places.map((at) => `${stageName(at.stage)} for ${at.unit} (${at.points ?? "not ready, no list of points"}${at.changed ? `; ${at.changed}` : ""})`),
    ...(more > 0 ? [`${more} more`] : []),
  ]) +
  `. ${seenByNone(places)}Ask for the status to see what each point is and where its review is. ${FIXED}`;
// Several stages, and no review of theirs gave a list.
export const severalNoListLine = (places: readonly Marked[]): string =>
  "I finished these and went on, though their last reviews say they are not ready: " +
  `${listed(places.map((at) => `${stageName(at.stage)} for ${at.unit}${at.changed ? ` (${at.changed})` : ""}`))}. ` +
  `They gave no list of points I can name. ${seenByNone(places)}Ask for the status to see where each review is. ${FIXED}`;
export const STATUS_LABEL = "Points open:";
export const statusRow = (proj: string, at: Place, points: string, named: readonly string[], review: number): string =>
  `${stageName(at.stage)} for ${at.unit}, ${points}: ${named.join(", ")}; review in ${reviewFile(proj, at, review)}`;
// The same row where the review gave no list that can be named.
export const noListRow = (proj: string, at: Place, review: number): string =>
  `${stageName(at.stage)} for ${at.unit}, its last review says it is not ready and gave no list of points; ` +
  `review in ${reviewFile(proj, at, review)}`;
// A document of the stage changed after that review, which no review has seen:
// `what` is "a.md was", "a.md and b.md were" or, with no name on record, "its
// documents were". In the line of one stage it stands before the way back, in a
// row of status at the end.
export const lineSince = (line: string, what: string): string => {
  const back = line.endsWith(FIXED) ? FIXED : ONE_FIXED;
  return `${line.slice(0, -back.length)}Since that review, ${what} changed, and no review has seen the change. ${back}`;
};
export const rowSince = (row: string, what: string): string =>
  `${row}; since that review, ${what} changed, and no review has seen the change`;
// The rows under the label, as the person reads them.
export function pointRows(out: string): string[] {
  const rows = out.split("\n");
  const at = rows.findIndex((row) => row.startsWith(STATUS_LABEL));
  if (at === -1) return [];
  const first = rows[at].slice(STATUS_LABEL.length).trim();
  const rest: string[] = [];
  for (const row of rows.slice(at + 1)) {
    if (!/^ {16}\S/.test(row)) break;
    rest.push(row.trim());
  }
  return [first, ...rest];
}
