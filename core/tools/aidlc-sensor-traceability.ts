import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  asksForHelp,
  errorMessage,
  filterProducesByKind,
  getField,
  loadStageGraph,
  parseCheckboxes,
  parseStateStageSuffixes,
  pathContainedBy,
  printUsageAndExit,
  readRecordedSourceCheckouts,
  readStateFile,
  type RecordedSourceCheckout,
  recordDir,
  recordedCheckoutAt,
  recordedCheckoutOfListingPath,
  resolveBoltDag,
  resolveProjectDir,
  usesStageLevelPerUnitArtifacts,
  visibleMarkdownLines,
} from "./aidlc-lib.ts";
import { aidlcDispatcherInvocation, sensorFireUsage } from "./aidlc-runtime-paths.ts";
import { completedUnits } from "./aidlc-unit-landing.ts";
import { insideProject, workspaceTargetPath } from "./aidlc-workspace-repos.ts";

const VALID_STATUSES = new Set(["OK", "GAP", "ORPHAN", "Deferred", "N/A"]);

interface CoverageEntry {
  id: string;
  status: string;
  target?: string;
}

interface TraceabilityData {
  stage?: string;
  unit?: string;
  upstream_ids: string[];
  coverage: CoverageEntry[];
  reverse: CoverageEntry[];
}

interface Result {
  pass: boolean;
  gaps: string[];
  orphans: string[];
  missing_from_table: string[];
  missing_from_upstream_ids: string[];
  invalid_entries: string[];
  invalid_targets: string[];
  findings_count: number;
  reason?: string;
}

interface Flags {
  outputPath?: string;
  stage?: string;
  writeUpstream?: boolean;
}

interface UnitContext {
  unitName: string;
  units: string[];
  unitIds: Map<string, string>;
  // The kind unit-of-work-dependency.md gives this Unit; absent when untagged.
  kind?: string;
}

type RequirementKind = "functional" | "non-functional";

interface RecordedRequirement {
  id: string;
  kind: RequirementKind;
  of?: string;
}

interface UpstreamResolution {
  ids: Set<string>;
  reasons: string[];
  extraGaps: string[];
  // Units Generation: the stories no Unit on their row exposes and that do not
  // say how they are reached, each with what to write.
  unreached: string[];
  unitContext?: UnitContext;
  storyAssignments?: Map<string, Set<string>>;
  recorded: Map<string, RecordedRequirement> | null;
  // The requirement kinds requirements.md gave no ID of, for want of a record:
  // the table lists them as written.
  unrecorded: RequirementKind[];
  requirementsFile: string;
}

const ID_PATTERNS = {
  FR: /\bFR\d+(?:\.\d+)?\b(?!\.\d)/g,
  NFR: /\bNFR\d+\b(?!\.\d)/g,
  NFR_DETAIL: /\bNFR\d+\.\d+\b(?!\.\d)/g,
  US: /\bUS\d+\.\d+\b(?!\.\d)/g,
  AC: /\bAC\d+\.\d+\.\d+\b(?!\.\d)/g,
  BR: /\bBR\d+\.\d+\b(?!\.\d)/g,
  UX: /\bUX\d+\.\d+\.\d+\b(?!\.\d)/g,
};

const ID_FORMS = new Map<RegExp, string>([
  [ID_PATTERNS.FR, "FR{n} or FR{n}.{m}"],
  [ID_PATTERNS.NFR, "NFR{n}"],
  [ID_PATTERNS.NFR_DETAIL, "NFR{n}.{m}"],
  [ID_PATTERNS.US, "US{n}.{m}"],
  [ID_PATTERNS.AC, "AC{n}.{m}.{seq}"],
  [ID_PATTERNS.BR, "BR{group}.{seq}"],
  [ID_PATTERNS.UX, "UX{x}.{y}.{n}"],
]);

function parseFlags(argv: string[]): Flags {
  const out: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--stage") out.stage = argv[++i];
    else if (arg === "--output-path") out.outputPath = argv[++i];
    else if (arg === "--write-upstream") out.writeUpstream = true;
  }
  return out;
}

function fail(message: string): never {
  process.stderr.write(`aidlc-sensor-traceability: ${message}\n`);
  process.exit(1);
}

function emit(result: Result): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function failedResult(reason: string): Result {
  return {
    pass: false,
    gaps: [],
    orphans: [],
    missing_from_table: [],
    missing_from_upstream_ids: [],
    invalid_entries: [],
    invalid_targets: [],
    findings_count: 1,
    reason,
  };
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return undefined;
  }
}

function validateEntry(value: unknown, field: string, index: number): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return `${field}[${index}] must be an object`;
  }
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== "string" || entry.id.trim() === "") {
    return `${field}[${index}].id must be a non-empty string`;
  }
  if (typeof entry.status !== "string" || entry.status.trim() === "") {
    return `${field}[${index}].status must be a non-empty string`;
  }
  if ("target" in entry && entry.target !== undefined && typeof entry.target !== "string") {
    return `${field}[${index}].target must be a string when present`;
  }
  return null;
}

function validateTraceability(value: unknown): { ok: true; data: TraceabilityData } | { ok: false; reason: string } {
  if (value === undefined) return { ok: false, reason: "invalid JSON in traceability file" };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "traceability.json must contain a JSON object" };
  }
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.upstream_ids) || !obj.upstream_ids.every((id) => typeof id === "string" && id.trim() !== "")) {
    return { ok: false, reason: "upstream_ids must be an array of non-empty strings" };
  }
  if (!Array.isArray(obj.coverage)) {
    return { ok: false, reason: "coverage must be an array" };
  }
  if ("reverse" in obj && !Array.isArray(obj.reverse)) {
    return { ok: false, reason: "reverse must be an array when present" };
  }
  const reverse = (obj.reverse ?? []) as unknown[];
  for (const [field, entries] of [["coverage", obj.coverage], ["reverse", reverse]] as const) {
    for (let i = 0; i < entries.length; i++) {
      const error = validateEntry(entries[i], field, i);
      if (error) return { ok: false, reason: error };
    }
  }
  if ("stage" in obj && obj.stage !== undefined && typeof obj.stage !== "string") {
    return { ok: false, reason: "stage must be a string when present" };
  }
  if ("unit" in obj && obj.unit !== undefined && typeof obj.unit !== "string") {
    return { ok: false, reason: "unit must be a string when present" };
  }
  return {
    ok: true,
    data: {
      stage: obj.stage as string | undefined,
      unit: obj.unit as string | undefined,
      upstream_ids: obj.upstream_ids as string[],
      coverage: obj.coverage as CoverageEntry[],
      reverse: reverse as CoverageEntry[],
    },
  };
}

function readText(path: string): { content: string | null; reason?: string } {
  try {
    if (!existsSync(path)) return { content: null, reason: `required upstream artifact is missing: ${path}` };
    if (!statSync(path).isFile()) return { content: null, reason: `required upstream artifact is not a file: ${path}` };
    return { content: readFileSync(path, "utf-8") };
  } catch (error) {
    return { content: null, reason: `cannot read upstream artifact ${path}: ${errorMessage(error)}` };
  }
}

function extractIds(content: string, patterns: RegExp[]): Set<string> {
  const ids = new Set<string>();
  for (const pattern of patterns) {
    const regex = new RegExp(pattern.source, "g");
    for (const match of content.matchAll(regex)) ids.add(match[0]);
  }
  return ids;
}

function misreadIds(content: string, patterns: RegExp[], label: string, listed: readonly string[] = []): string[] {
  const reasons = new Set<string>();
  const every = Object.values(ID_PATTERNS);
  for (const [token] of content.matchAll(/\b[A-Z]+\d[\w.]*\w/g)) {
    if (listed.includes(token) || extractIds(token, every).has(token)) continue;
    const starts = [...token.matchAll(/\d(?=\D)/g)].map((digit) => token.slice(0, digit.index + 1)).reverse();
    for (const start of starts) {
      const pattern = patterns.find((candidate) => extractIds(start, [candidate]).has(start));
      if (!pattern) continue;
      reasons.add(`${label} writes ${token}, which is not read as an ID: write it as ${ID_FORMS.get(pattern)}`);
      break;
    }
  }
  return [...reasons];
}

function tracedParent(id: string): string | undefined {
  return /^((?:FR|NFR)\d+)\.\d+$/.exec(id)?.[1];
}

// A requirement whose sub-requirements are traced too (FR1 beside FR1.1, or at
// Code Generation NFR1 beside the Unit's NFR1.1) is traced through them, so it
// needs no row of its own; a sub-requirement left out is still reported. A
// recorded ID's requirement is its `of`; an ID the record does not hold (an
// NFRx.y from NFR Requirements) is read by its form.
function withoutTracedParents(ids: Set<string>, recorded: Map<string, RecordedRequirement> | null = null): Set<string> {
  const parents = new Set<string>();
  for (const id of ids) {
    const parent = recorded?.has(id) ? recorded.get(id)?.of : tracedParent(id);
    if (parent) parents.add(parent);
  }
  return new Set([...ids].filter((id) => !parents.has(id)));
}

// The FR and NFR IDs Requirements Analysis recorded in its own traceability.json,
// spelled as requirements.md spells them, or null when it recorded none (work
// begun before it did) or the record's shape is not exact. Every reader then
// takes a table's requirements as the table lists them, and the ones the FR and
// NFR patterns find in requirements.md, as every check read them before the
// record.
function recordedRequirements(docsDir: string): Map<string, RecordedRequirement> | null {
  const read = readText(join(docsDir, "inception", "requirements-analysis", "traceability.json"));
  const value = read.content === null ? undefined : parseJson(read.content);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const ids = (value as { ids?: unknown }).ids;
  if (!Array.isArray(ids)) return null;
  const recorded = new Map<string, RecordedRequirement>();
  for (const entry of ids) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
    const { id, kind, of } = entry as Record<string, unknown>;
    if (typeof id !== "string" || id.trim() === "" || recorded.has(id.trim())) return null;
    if (kind !== "functional" && kind !== "non-functional") return null;
    if (of !== undefined && (typeof of !== "string" || of.trim() === "")) return null;
    recorded.set(id.trim(), { id: id.trim(), kind, ...(typeof of === "string" ? { of: of.trim() } : {}) });
  }
  for (const entry of recorded.values()) {
    if (entry.of !== undefined && (entry.of === entry.id || !recorded.has(entry.of))) return null;
  }
  return recorded;
}

const KIND_PATTERN: Record<RequirementKind, RegExp> = { functional: ID_PATTERNS.FR, "non-functional": ID_PATTERNS.NFR };

// The requirements of these kinds a stage traces: the recorded ones, or without
// a record the ones the table lists, as written, and the ones the pattern finds
// in requirements.md. Its reasons are not said: a team's own form (FR-1) finds
// none and is the table's to list. A token written past an ID's form (FR2.7a)
// is said with the form to write, unless the table lists it as its own.
function addRequirements(result: UpstreamResolution, kinds: RequirementKind[], declared: readonly string[]): Set<string> {
  if (result.recorded === null) {
    const ids = new Set(declared);
    for (const kind of kinds) {
      const read = idsFromFile(result.requirementsFile, [KIND_PATTERN[kind]], "requirements.md", declared);
      result.reasons.push(...read.misread);
      const written = read.ids;
      if (written.size === 0 && !result.unrecorded.includes(kind)) result.unrecorded.push(kind);
      for (const id of written) ids.add(id);
    }
    return addSource(result, { ids });
  }
  const ids = [...result.recorded.values()].filter((entry) => kinds.includes(entry.kind)).map((entry) => entry.id);
  return addSource(result, { ids: new Set(ids) });
}

// A criterion `AC{g}.{s}.{c}` belongs to the story `US{g}.{s}`.
function criteriaOfStories(storiesContent: string, stories: Set<string>): Set<string> {
  const criteria = new Set<string>();
  for (const ac of extractIds(storiesContent, [ID_PATTERNS.AC])) {
    const [group, story] = ac.slice(2).split(".");
    if (stories.has(`US${group}.${story}`)) criteria.add(ac);
  }
  return criteria;
}

// An experience decision `UX{g}.{s}.{n}` belongs to the story `US{g}.{s}`, the
// way an acceptance criterion does; `null` stories means the run owes them all.
// An app-wide decision (`UX0.0.{n}`, such as the breakpoints or the
// accessibility level) belongs to no story, so every such Unit owes it.
function decisionsOfStories(specContent: string, stories: Set<string> | null): Set<string> {
  const decisions = new Set<string>();
  for (const ux of experienceDecisions(specContent)) {
    if (stories === null || isAppWide(ux) || stories.has(storyOfDecision(ux))) decisions.add(ux);
  }
  return decisions;
}

const APP_WIDE_STORY = "US0.0";

function isAppWide(ux: string): boolean {
  return storyOfDecision(ux) === APP_WIDE_STORY;
}

// Every UX ID a reader of interaction-spec.md sees, as AC IDs are read from
// stories.md. The shared parser says what renders: code, comments, link
// reference definitions, and script-like HTML do not; an HTML block's text does.
function experienceDecisions(specContent: string, misread: string[] = []): Set<string> {
  const shown = visibleMarkdownLines(specContent, { omitDefinitions: true, keepHtmlBlockText: true }).join("\n");
  misread.push(...misreadIds(shown, [ID_PATTERNS.UX], "interaction-spec.md"));
  return extractIds(shown, [ID_PATTERNS.UX]);
}

// Functional Design designs a decision in frontend-components.md, so a Unit
// owes it there exactly when it writes that file; otherwise it may mark it N/A.
function designsExperience(context: UnitContext): boolean {
  return designWrites(context.kind, "frontend-components");
}

function storyOfDecision(ux: string): string {
  const [group, story] = ux.slice(2).split(".");
  return `US${group}.${story}`;
}

// A decision whose story stories.md lacks belongs to no Unit, and a token
// written past a decision's form is no decision. Refined Mockups' own check
// says both before the person approves; after that only Build and Test's
// cross-Unit check says them again, once, not every Unit's table.
function experienceProblems(specContent: string, storiesContent: string | null): string[] {
  const misread: string[] = [];
  const decisions = experienceDecisions(specContent, misread);
  if (storiesContent === null) return misread;
  const stories = extractIds(storiesContent, [ID_PATTERNS.US]);
  return [...misread, ...[...decisions]
    .filter((id) => !isAppWide(id) && !stories.has(storyOfDecision(id)))
    .map((id) => `interaction-spec.md's ${id} names story ${storyOfDecision(id)}, which stories.md does not have ` +
      `(an app-wide decision is UX0.0.<n>); fix it at Refined Mockups`)];
}

// Refined Mockups' own check, fired on interaction-spec.md before its gate:
// every story-keyed decision names a story stories.md has, and every token
// that starts as a decision is written in its form.
function interactionSpecResult(specPath: string, projectDir: string): Result {
  const read = readText(specPath);
  if (read.content === null) return failedResult(read.reason ?? `cannot read ${specPath}`);
  const docsDir = recordDir(projectDir);
  const storiesFile = docsDir ? join(docsDir, "inception", "user-stories", "stories.md") : null;
  const storiesContent = storiesFile && existsSync(storiesFile) ? readText(storiesFile).content : null;
  const problems = experienceProblems(read.content, storiesContent);
  return {
    pass: problems.length === 0,
    gaps: [],
    orphans: [],
    missing_from_table: [],
    missing_from_upstream_ids: [],
    invalid_entries: [],
    invalid_targets: problems,
    findings_count: problems.length,
    ...(problems.length > 0 ? { reason: problems.join("; ") } : {}),
  };
}

function addExperienceDecisions(result: UpstreamResolution, docsDir: string, stories: Set<string> | null): void {
  const interactionSpec = join(docsDir, "inception", "refined-mockups", "interaction-spec.md");
  if (!existsSync(interactionSpec)) return;
  const read = readText(interactionSpec);
  if (read.content === null) return;
  for (const id of decisionsOfStories(read.content, stories)) result.ids.add(id);
}

function idsFromFile(path: string, patterns: RegExp[], label: string, listed: readonly string[] = []): { ids: Set<string>; reason?: string; misread: string[] } {
  const read = readText(path);
  if (read.content === null) return { ids: new Set(), reason: read.reason, misread: [] };
  const ids = extractIds(read.content, patterns);
  const misread = misreadIds(read.content, patterns, label, listed);
  if (ids.size === 0) return { ids, reason: `${label} contains no traceable IDs: ${path}`, misread };
  return { ids, misread };
}

function extractUnitName(outputPath: string): string | null {
  const normalized = normalizePath(outputPath);
  const match = normalized.match(/\/construction\/([^/]+)\/[^/]+\/traceability\.json$/);
  return match?.[1] ?? null;
}

// When the plan has no Units, the engine writes every per-Unit stage's
// artifacts directly under construction/<stage>/, with no Unit segment. A path
// that names the stage's own folder is that location, so any per-Unit stage
// with a resolver below is covered without a second stage list.
function isZeroUnitOutput(stage: string, outputPath: string): boolean {
  return stage !== "" &&
    normalizePath(outputPath).endsWith(`/construction/${stage}/traceability.json`);
}

// Per-Unit artifacts live under construction/<unit>/<stage>/; a zero-Unit run
// keeps the stage-level construction/<stage>/ location.
function constructionDir(docsDir: string, unit: string, stage: string): string {
  return unit ? join(docsDir, "construction", unit, stage) : join(docsDir, "construction", stage);
}

function unitLabel(unit: string): string {
  return unit ? `unit "${unit}"` : "the zero-Unit run";
}

function readPlanState(projectDir: string): string | null {
  try {
    return readStateFile(projectDir);
  } catch {
    return null;
  }
}

// The engine places per-Unit artifacts at stage level whenever the work has no
// Units (the approved plan skips Units Generation, or the work passed it
// without running it), and then ignores any Unit DAG left on disk (for example
// after a scope change). Follow the plan when the state records it.
function planSkipsUnits(stateContent: string | null): boolean {
  if (stateContent === null || !parseStateStageSuffixes(stateContent).has("units-generation")) return false;
  return usesStageLevelPerUnitArtifacts(getField(stateContent, "Scope"), stateContent);
}

// True when the approved plan (a SKIP suffix) or the run (a skipped [S]
// checkbox) left the stage out. No readable state, or no Stage Progress line,
// counts as having run, so that stage's missing files still fail closed.
function stageDidNotRun(stateContent: string | null, slug: string): boolean {
  if (stateContent === null) return false;
  if (parseStateStageSuffixes(stateContent).get(slug) === "SKIP") return true;
  return parseCheckboxes(stateContent).some((entry) => entry.slug === slug && entry.state === "skipped");
}

const NFR_REQUIREMENT_FILES = ["performance-requirements.md", "security-requirements.md", "scalability-requirements.md", "reliability-requirements.md", "observability-requirements.md"];

// The cross-Unit coverage check runs at this stage and reads these files of
// each Unit's folder; a team's result brings them home (unitOutputsHomeReads).
export const CROSS_UNIT_COVERAGE_STAGE = "build-and-test";
const UNIT_CODE_TABLE = "code-generation/traceability.json";
const UNIT_NFR_TABLE = "nfr-requirements/traceability.json";
export function crossUnitCoverageReads(): string[] {
  return [UNIT_CODE_TABLE, UNIT_NFR_TABLE, ...NFR_REQUIREMENT_FILES.map((name) => `nfr-requirements/${name}`)];
}
const NFR_DESIGN_FILES = ["performance-design.md", "security-design.md", "scalability-design.md", "reliability-design.md", "observability-design.md", "logical-components.md"];

// NFRx.y IDs from one NFR stage's artifacts, or null when none of them exists.
function detailedNfrIds(dir: string, names: string[], misread: string[] = []): Set<string> | null {
  let sawFile = false;
  const ids = new Set<string>();
  for (const name of names) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    sawFile = true;
    const read = readText(path);
    if (read.content !== null) {
      for (const id of extractIds(read.content, [ID_PATTERNS.NFR_DETAIL])) ids.add(id);
      misread.push(...misreadIds(read.content, [ID_PATTERNS.NFR_DETAIL], name));
    }
  }
  return sawFile ? ids : null;
}

// Inline code is formatting, not part of a name: a cell such as
// `` `U1` / `u1-ledger`; `U2` / `u2-api` `` names U1 and U2 (#2488).
function markdownCells(line: string): string[] {
  if (!line.trimStart().startsWith("|") || /^\s*\|?[\s:|-]+\|?\s*$/.test(line)) return [];
  return line.split("|").slice(1, -1).map((cell) => cell.replaceAll("`", "").trim());
}

// The stage guidance names a Unit's directory `u{n}-{description}` while the
// edge block may name the Unit without that prefix (the engine names
// construction/<unit>/ after the edge block), so a cell names a Unit when it is
// the name, the backticked name, or the name behind a `u{n}-` prefix.
function namesUnit(cell: string, unit: string): boolean {
  const bare = cell.trim().replace(/^`(.*)`$/, "$1");
  return bare === unit || bare.replace(/^u\d+-/i, "") === unit;
}

// The Unit a target names on its own: its directory as `namesUnit` reads one, or its `U{n}` ID.
function unitNamedBy(target: string, units: string[], unitIds: Map<string, string>): string | undefined {
  const raw = target.trim();
  return units.find((unit) => namesUnit(raw, unit))
    ?? new Map([...unitIds.entries()].map(([unit, id]) => [id, unit])).get(raw.toUpperCase());
}

function unitIdMap(unitFile: string, units: string[]): Map<string, string> {
  const map = new Map<string, string>();
  const read = readText(unitFile);
  if (read.content === null) return map;
  for (const line of read.content.split(/\r?\n/)) {
    const cells = markdownCells(line);
    if (cells.length === 0) continue;
    const id = cells.flatMap((cell) => cell.match(/\bU\d+\b/gi) ?? [])[0]?.toUpperCase();
    if (!id) continue;
    const unit = units.find((candidate) => cells.some((cell) => namesUnit(cell, candidate)));
    if (unit) map.set(unit, id);
  }
  return map;
}

function tokenPresent(cell: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,;/])${escaped}(?:$|[\\s,;/])`, "i").test(cell);
}

interface StoryMapLine {
  line: string;
  cells: string[];
  // The text read for story and requirement IDs: the whole line, so a row
  // with no closing `|` still gives its IDs, or the row's other cells when its
  // table has a `Reached through` column.
  idText: string;
  reach?: string;
}

// The story map line by line, for both of its readers. A row with a cell
// reading `Reached through` names that column for the rows below it, until a
// line that does not start with `|`. A row's cell in that column is split off
// as `reach`, a story's answer, so its words are never read for a story or a
// Unit name.
function storyMapLines(content: string): StoryMapLine[] {
  let column = -1;
  return content.split(/\r?\n/).map((line) => {
    const all = markdownCells(line);
    if (!line.trimStart().startsWith("|")) column = -1;
    const heading = all.findIndex((cell) => cell.replace(/[*_]/g, "").replace(/\s*:$/, "").toLowerCase() === "reached through");
    if (heading >= 0) column = heading;
    if (column < 0) return { line, cells: all, idText: line };
    const cells = all.filter((_, index) => index !== column);
    return { line, cells, idText: cells.join(" | "), reach: all[column] };
  });
}

// `idPatterns` follow the stage's source fallback: US rows when stories.md
// exists; otherwise FR rows plus any NFR rows the map also carries.
function storyAssignments(storyMapPath: string, units: string[], ids: Map<string, string>, idPatterns: RegExp[]): { assignments: Map<string, Set<string>>; reason?: string; misread: string[] } {
  const read = readText(storyMapPath);
  if (read.content === null) return { assignments: new Map(), reason: read.reason, misread: [] };
  const rows = storyMapLines(read.content).filter(({ cells }) => cells.length > 0);
  const misread = misreadIds(rows.map(({ idText }) => idText).join("\n"), idPatterns, "unit-of-work-story-map.md");
  const assignments = new Map<string, Set<string>>();
  for (const { cells, idText } of rows) {
    const stories = extractIds(idText, idPatterns);
    if (stories.size === 0) continue;
    for (const unit of units) {
      const aliases = [unit, ids.get(unit)].filter((value): value is string => value !== undefined);
      if (!cells.some((cell) => aliases.some((alias) => tokenPresent(cell, alias)) || namesUnit(cell, unit))) continue;
      for (const story of stories) {
        const mapped = assignments.get(story) ?? new Set<string>();
        mapped.add(unit);
        assignments.set(story, mapped);
      }
    }
  }
  return assignments.size === 0
    ? { assignments, reason: `unit-of-work-story-map.md contains no story-to-unit mappings: ${storyMapPath}`, misread }
    : { assignments, misread };
}

// A Unit of one of these kinds has no surface of its own: Functional Design asks
// it for no screen (`frontend-components` is a `ui` Unit's), and nothing runs it
// on its own. A `ui` or `service` Unit, or an untagged one (it owes every design
// document), is where a person or a caller reaches a story.
const KINDS_WITHOUT_SURFACE = new Set(["library", "spec", "packaging"]);

interface StoryReach {
  // A story's own answer, from its row's cell in the `Reached through` column:
  // `interface`, `existing: <where>`, or a bare `existing` (no place, refused).
  rows: Map<string, string>;
  // One answer for every story that has none of its own.
  everyStory?: string;
}

function reachAnswer(text: string): string | undefined {
  const value = text.trim();
  if (/^interface$/i.test(value)) return "interface";
  // `existing` alone or `existing: <where>`; a cell that only starts with the
  // word is not an answer.
  const existing = /^existing(?:\s*:\s*(.*))?$/i.exec(value);
  return existing ? `existing: ${(existing[1] ?? "").trim()}`.trim() : undefined;
}

// How the story map says a story is reached when no Unit on its row exposes
// it: its row's cell in the `Reached through` column, or a
// `Reached through: <answer>` line outside the tables that answers for every
// story.
function storyReach(storyMapPath: string): StoryReach {
  const reach: StoryReach = { rows: new Map() };
  const read = readText(storyMapPath);
  if (read.content === null) return reach;
  for (const { line, cells, idText, reach: cell } of storyMapLines(read.content)) {
    if (cells.length === 0) {
      const everyStory = /^\s*(?:[-*]\s+)?\*{0,2}Reached through\*{0,2}\s*:\s*\*{0,2}\s*(.+?)\s*$/i.exec(line.replaceAll("`", ""));
      const answer = everyStory ? reachAnswer(everyStory[1]) : undefined;
      if (answer !== undefined) reach.everyStory = answer;
      continue;
    }
    const answer = cell === undefined ? undefined : reachAnswer(cell);
    if (answer === undefined) continue;
    for (const story of extractIds(idText, [ID_PATTERNS.US])) reach.rows.set(story, answer);
  }
  return reach;
}

// With stories, a story is planned only when someone can reach it: a Unit on
// its row exposes it, or the map says it is reached through what the product
// already has (`existing: <where>`) or through an interface another program
// calls (`interface`). A story left on rows of `library`, `spec` or `packaging`
// Units with no such answer has no one asked for its screen or entry point.
function unreachedStories(assignments: Map<string, Set<string>>, unitKinds: Map<string, string> | null, reach: StoryReach): string[] {
  const findings: string[] = [];
  for (const [story, units] of assignments) {
    const kinds = [...units].map((unit) => ({ unit, kind: unitKinds?.get(unit) }));
    if (kinds.some(({ kind }) => kind === undefined || !KINDS_WITHOUT_SURFACE.has(kind))) continue;
    const answer = reach.rows.get(story) ?? reach.everyStory;
    if (answer === "interface" || (answer !== undefined && answer !== "existing:")) continue;
    const owners = kinds.map(({ unit, kind }) => `${unit} (${kind})`).join(", ");
    findings.push(
      answer === undefined
        ? `${story}: no Unit on its row exposes it: ${owners}. Add the ui or service Unit that does, or write how it is reached on its row, in a column headed Reached through: "existing: <where>" when the product already has the place, "interface" when its caller is a developer or another system`
        : `${story}: "existing" needs the place the product already has, as "existing: <where>"`,
    );
  }
  return findings;
}

// With stories, a story whose row names only finished Units (the engine's own
// reading of the Unit Progress table, `completedUnits`) is not worked on again,
// so each of its criteria must already be built or settled as Build and Test's
// coverage reads it (`finalCoverage`): a criterion nobody built and nobody
// settled would never be built. A story with a Unit that is not finished on its
// row is asked of that Unit. `finalCoverage` calls `resolveUpstream` itself, so
// this runs from `verifyTargets` only.
function unbuiltStories(projectDir: string, docsDir: string, assignments: Map<string, Set<string>>): string[] {
  const state = readPlanState(projectDir);
  const finished = state === null ? new Set<string>() : completedUnits(state);
  const rows = [...assignments].filter(([, units]) => units.size > 0 && [...units].every((unit) => finished.has(unit)));
  const stories = rows.length === 0 ? null : readText(join(docsDir, "inception", "user-stories", "stories.md")).content;
  if (stories === null) return [];
  const settled = new Set(finalCoverage(projectDir).coverage.filter((row) => row.covered).map((row) => row.id));
  const byId = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  return rows.flatMap(([story, units]) => {
    const unbuilt = [...criteriaOfStories(stories, new Set([story]))].filter((id) => !settled.has(id)).sort(byId);
    return unbuilt.length === 0 ? [] : [
      `${story}: every Unit on its row is finished (${[...units].sort().join(", ")}), and none of them built ${unbuilt.join(", ")}; ` +
      "add a Unit that is not finished to the row",
    ];
  });
}

// The Units of the plan, with what the story map says of each item: a row of it
// per story (`USg.s`), or per requirement when there are no stories.
interface HandoffPlan {
  units: string[];
  unitIds: Map<string, string>;
  assignments: Map<string, Set<string>>;
  hasStories: boolean;
}

// The story-map row an `N/A` ID is carried on, with the key the row is under:
// the story `USg.s` of an `ACg.s.c` when stories.md exists, the `FR` itself when
// it does not. BR and NFR IDs are on no such row.
function handoffRow(id: string, plan: Pick<HandoffPlan, "assignments" | "hasStories">): { key: string; units: Set<string> } | undefined {
  const key = plan.hasStories
    ? (/^AC(\d+)\.(\d+)\.\d+$/.exec(id) ? id.replace(/^AC(\d+)\.(\d+)\.\d+$/, "US$1.$2") : undefined)
    : (/^FR\d+(?:\.\d+)?$/.test(id) ? id : undefined);
  const units = key === undefined ? undefined : plan.assignments.get(key);
  return key !== undefined && units !== undefined ? { key, units } : undefined;
}

// The Unit an `N/A` row hands its ID to, for an ID the story map carries: the
// other Unit its target names on its own, as a Units Generation row names one.
// A reason's words are never read, since Unit names are often ordinary words.
// Empty when the row is not a hand-off.
function handedTo(entry: CoverageEntry, self: string, plan: HandoffPlan): string[] {
  if (entry.status !== "N/A" || !handoffRow(entry.id, plan)) return [];
  const unit = unitNamedBy(entry.target ?? "", plan.units, plan.unitIds);
  return unit !== undefined && unit !== self ? [unit] : [];
}

function resolveUnitContext(
  projectDir: string,
  outputPath: string,
  docsDir: string,
  stage: string,
  stateContent: string | null,
): { context?: UnitContext; reason?: string } {
  const unitName = extractUnitName(outputPath);
  if (!unitName && !isZeroUnitOutput(stage, outputPath)) {
    return { reason: `cannot derive the construction unit from output path: ${outputPath}` };
  }
  if (!unitName && planSkipsUnits(stateContent)) {
    return { context: { unitName: "", units: [], unitIds: new Map() } };
  }
  const dag = resolveBoltDag(projectDir);
  if (dag.state === "malformed") {
    return { reason: `unit-of-work-dependency.md is ${dag.reason}: ${dag.detail}` };
  }
  if (!unitName) {
    if (dag.state === "ok") {
      return { reason: `cannot derive the construction unit from output path while unit-of-work-dependency.md declares Units: ${outputPath}` };
    }
    return { context: { unitName: "", units: [], unitIds: new Map() } };
  }
  const units = dag.state === "ok" ? dag.units : [unitName];
  if (dag.state === "ok" && !units.includes(unitName)) {
    return { reason: `unit "${unitName}" is not declared in unit-of-work-dependency.md` };
  }
  const kind = dag.state === "ok" ? dag.unitKinds?.get(unitName) : undefined;
  return {
    context: {
      unitName,
      units,
      unitIds: unitIdMap(join(docsDir, "inception", "units-generation", "unit-of-work.md"), units),
      ...(kind ? { kind } : {}),
    },
  };
}

// Whether Functional Design's produces_kinds gives a Unit of this kind the
// artifact; without a readable stage graph, it does.
function designWrites(kind: string | undefined, artifact: string): boolean {
  try {
    const stage = loadStageGraph().find((candidate) => candidate.slug === "functional-design");
    return filterProducesByKind(stage?.produces_kinds, [artifact], kind ?? null).length > 0;
  } catch {
    return true;
  }
}

function addSource(result: UpstreamResolution, source: { ids: Set<string>; reason?: string; misread?: string[] }): Set<string> {
  if (source.reason) result.reasons.push(source.reason);
  result.reasons.push(...(source.misread ?? []));
  for (const id of source.ids) result.ids.add(id);
  return source.ids;
}

// Without stories the story map carries FR rows (and optional NFR rows) keyed to
// a Unit, the join Units Generation verifies; a Unit's own stage traces exactly
// its rows, so another Unit's requirements are never asked of it (#2282). The
// requirements-wide set stays for a run with no Unit or no story map.
function addUnitRows(result: UpstreamResolution, storyMap: string, context: UnitContext, patterns: RegExp[]): void {
  const mapped = storyAssignments(storyMap, context.units, context.unitIds, patterns);
  if (mapped.reason) result.reasons.push(mapped.reason);
  result.reasons.push(...mapped.misread);
  result.storyAssignments = mapped.assignments;
  for (const [id, units] of mapped.assignments) {
    if (units.has(context.unitName)) result.ids.add(id);
  }
}

// NFR Design traces NFR Requirements' NFRx.y IDs; Infrastructure Design traces
// NFR Design's, or NFR Requirements' when NFR Design did not run. Without NFR
// Requirements no NFRx.y IDs exist, so both trace the NFRn IDs in
// Requirements Analysis' record, as nfr-requirements itself does. A source
// stage that ran but left no artifacts still fails closed.
function resolveNfrUpstream(
  result: UpstreamResolution,
  stage: "nfr-design" | "infrastructure-design",
  docsDir: string,
  unit: string,
  declared: readonly string[],
  stateContent: string | null,
): void {
  const requirementsDir = constructionDir(docsDir, unit, "nfr-requirements");
  const requirementIds = detailedNfrIds(requirementsDir, NFR_REQUIREMENT_FILES, result.reasons);
  const requirementsRan = requirementIds !== null || !stageDidNotRun(stateContent, "nfr-requirements");
  let source = { label: "NFR requirement", dir: requirementsDir, ids: requirementIds, ran: requirementsRan };
  if (stage === "infrastructure-design") {
    const designDir = constructionDir(docsDir, unit, "nfr-design");
    const designIds = detailedNfrIds(designDir, NFR_DESIGN_FILES, result.reasons);
    if (designIds !== null || !stageDidNotRun(stateContent, "nfr-design")) {
      source = { label: "NFR design", dir: designDir, ids: designIds, ran: true };
    }
  }
  if (source.ids === null) {
    if (source.ran) {
      result.reasons.push(`required upstream ${source.label} artifacts are missing under ${source.dir}`);
    } else {
      addRequirements(result, ["non-functional"], declared);
    }
    return;
  }
  if (!requirementsRan) {
    addRequirements(result, ["non-functional"], declared);
    return;
  }
  for (const id of source.ids) result.ids.add(id);
  if (source.ids.size === 0) {
    result.reasons.push(`${source.label} artifacts for ${unitLabel(unit)} contain no NFRx.y IDs`);
  }
}

// `declared` is the table's own upstream_ids: with requirements.md's own, the
// requirements it traces when Requirements Analysis recorded none.
function resolveUpstream(stage: string, projectDir: string, outputPath: string, declared: readonly string[]): UpstreamResolution {
  const result: UpstreamResolution = { ids: new Set(), reasons: [], extraGaps: [], unreached: [], recorded: null, unrecorded: [], requirementsFile: "" };
  const docsDir = recordDir(projectDir);
  if (!docsDir) {
    result.reasons.push("cannot resolve the active intent record directory");
    return result;
  }
  result.recorded = recordedRequirements(docsDir);
  result.requirementsFile = join(docsDir, "inception", "requirements-analysis", "requirements.md");
  const stories = join(docsDir, "inception", "user-stories", "stories.md");
  const storyMap = join(docsDir, "inception", "units-generation", "unit-of-work-story-map.md");

  if (stage === "user-stories") {
    addRequirements(result, ["functional", "non-functional"], declared);
    return result;
  }
  if (stage === "domain-design") {
    if (existsSync(stories)) addSource(result, idsFromFile(stories, [ID_PATTERNS.US], "stories.md"));
    else addRequirements(result, ["functional"], declared);
    return result;
  }
  if (stage === "units-generation") {
    const hasStories = existsSync(stories);
    const sourceIds = hasStories
      ? addSource(result, idsFromFile(stories, [ID_PATTERNS.US], "stories.md"))
      : addRequirements(result, ["functional"], declared);
    const dag = resolveBoltDag(projectDir);
    if (dag.state === "malformed") {
      result.reasons.push(`unit-of-work-dependency.md is ${dag.reason}: ${dag.detail}`);
      return result;
    }
    if (dag.state === "none") {
      result.reasons.push("unit-of-work-dependency.md is missing; cannot verify traceability targets");
      return result;
    }
    const context: UnitContext = {
      unitName: "",
      units: dag.units,
      unitIds: unitIdMap(join(docsDir, "inception", "units-generation", "unit-of-work.md"), dag.units),
    };
    result.unitContext = context;
    // Without stories the required set is FR-only ("otherwise enumerate every
    // FR"), but a scope that also traces NFRs must not have its correctly
    // mapped NFR rows reported as unmapped targets, so the join accepts both.
    const joinPatterns = hasStories ? [ID_PATTERNS.US] : [ID_PATTERNS.FR, ID_PATTERNS.NFR];
    const mapped = storyAssignments(storyMap, context.units, context.unitIds, joinPatterns);
    if (mapped.reason) result.reasons.push(mapped.reason);
    result.reasons.push(...mapped.misread);
    result.storyAssignments = mapped.assignments;
    // A requirement no Unit implements is a gap only against a list of them.
    if (hasStories || result.recorded !== null) {
      for (const id of withoutTracedParents(sourceIds, result.recorded)) {
        if (!mapped.assignments.has(id)) result.extraGaps.push(id);
      }
    }
    if (hasStories) result.unreached = unreachedStories(mapped.assignments, dag.unitKinds, storyReach(storyMap));
    return result;
  }

  const stateContent = readPlanState(projectDir);
  const resolvedUnit = resolveUnitContext(projectDir, outputPath, docsDir, stage, stateContent);
  if (!resolvedUnit.context) {
    result.reasons.push(resolvedUnit.reason ?? "cannot resolve construction unit");
    return result;
  }
  result.unitContext = resolvedUnit.context;
  const unit = resolvedUnit.context.unitName;

  if (stage === "functional-design") {
    if (existsSync(stories) && existsSync(storyMap)) {
      const mapped = storyAssignments(storyMap, resolvedUnit.context.units, resolvedUnit.context.unitIds, [ID_PATTERNS.US]);
      if (mapped.reason) result.reasons.push(mapped.reason);
      result.reasons.push(...mapped.misread);
      result.storyAssignments = mapped.assignments;
      const unitStories = new Set(
        [...mapped.assignments.entries()]
          .filter(([, units]) => units.has(unit))
          .map(([story]) => story),
      );
      if (unitStories.size === 0) {
        result.reasons.push(`no stories in unit-of-work-story-map.md map to unit "${unit}"`);
        return result;
      }
      const storyRead = readText(stories);
      if (storyRead.content === null) {
        result.reasons.push(storyRead.reason ?? `cannot read ${stories}`);
        return result;
      }
      for (const ac of criteriaOfStories(storyRead.content, unitStories)) result.ids.add(ac);
      result.reasons.push(...misreadIds(storyRead.content, [ID_PATTERNS.AC], "stories.md"));
      if (result.ids.size === 0) result.reasons.push(`stories mapped to unit "${unit}" contain no acceptance-criterion IDs`);
      if (designsExperience(resolvedUnit.context)) addExperienceDecisions(result, docsDir, unitStories);
    } else if (unit && existsSync(storyMap)) {
      addUnitRows(result, storyMap, resolvedUnit.context, [ID_PATTERNS.FR]);
    } else {
      addRequirements(result, ["functional"], declared);
      if (existsSync(stories) && designsExperience(resolvedUnit.context)) addExperienceDecisions(result, docsDir, null);
    }
    return result;
  }
  if (stage === "nfr-requirements") {
    // Without stories the story map may give a Unit its NFR rows, the join Code
    // Generation reads. A Unit no NFR row names owes every NFR in requirements.md,
    // and marks one that does not apply N/A with its reason.
    if (unit && !existsSync(stories) && existsSync(storyMap)) {
      const mapped = storyAssignments(storyMap, resolvedUnit.context.units, resolvedUnit.context.unitIds, [ID_PATTERNS.NFR]);
      result.reasons.push(...mapped.misread);
      for (const [id, units] of mapped.assignments) {
        if (units.has(unit)) result.ids.add(id);
      }
      if (result.ids.size > 0) return result;
    }
    addRequirements(result, ["non-functional"], declared);
    return result;
  }
  if (stage === "nfr-design" || stage === "infrastructure-design") {
    resolveNfrUpstream(result, stage, docsDir, unit, declared, stateContent);
    return result;
  }
  if (stage === "code-generation") {
    // The experience decisions this run owes follow its stories: a Unit's own
    // stories through the story map, every story otherwise. Without stories a
    // Unit has no story to own a decision through, so it owes none. A Unit
    // that does not build one of them, such as a schema Unit sharing a story,
    // marks it N/A with its reason.
    let decisionStories: Set<string> | null | undefined;
    if (existsSync(stories)) {
      if (unit && existsSync(storyMap)) {
        const mapped = storyAssignments(storyMap, resolvedUnit.context.units, resolvedUnit.context.unitIds, [ID_PATTERNS.US]);
        if (mapped.reason) result.reasons.push(mapped.reason);
        result.reasons.push(...mapped.misread);
        result.storyAssignments = mapped.assignments;
        const unitStories = new Set(
          [...mapped.assignments.entries()]
            .filter(([, units]) => units.has(unit))
            .map(([story]) => story),
        );
        const storyRead = readText(stories);
        if (storyRead.content !== null) {
          for (const ac of criteriaOfStories(storyRead.content, unitStories)) result.ids.add(ac);
          result.reasons.push(...misreadIds(storyRead.content, [ID_PATTERNS.AC], "stories.md"));
        }
        decisionStories = unitStories;
      } else {
        addSource(result, idsFromFile(stories, [ID_PATTERNS.AC], "stories.md"));
        decisionStories = null;
      }
    } else if (unit && existsSync(storyMap)) {
      addUnitRows(result, storyMap, resolvedUnit.context, [ID_PATTERNS.FR, ID_PATTERNS.NFR]);
    } else {
      addRequirements(result, ["functional", "non-functional"], declared);
      decisionStories = null;
    }
    if (decisionStories !== undefined) addExperienceDecisions(result, docsDir, decisionStories);
    for (const id of detailedNfrIds(constructionDir(docsDir, unit, "nfr-requirements"), NFR_REQUIREMENT_FILES, result.reasons) ?? []) {
      result.ids.add(id);
    }
    const brPath = join(constructionDir(docsDir, unit, "functional-design"), "rules.md");
    if (existsSync(brPath)) {
      const read = readText(brPath);
      if (read.content !== null) {
        for (const id of extractIds(read.content, [ID_PATTERNS.BR])) result.ids.add(id);
        result.reasons.push(...misreadIds(read.content, [ID_PATTERNS.BR], "rules.md"));
      }
    }
    if (result.ids.size === 0) {
      result.reasons.push(unit ? `upstream ID set is empty for unit "${unit}"` : "upstream ID set is empty for the zero-Unit code-generation run");
    }
    return result;
  }

  result.reasons.push(`stage "${stage}" has no traceability upstream resolver`);
  return result;
}

function verifyTargets(
  stage: string,
  data: TraceabilityData,
  projectDir: string,
  outputPath: string,
  upstream: UpstreamResolution,
): { invalidTargets: string[]; derivedOrphans: string[]; reasons: string[] } {
  const invalidTargets: string[] = [];
  const derivedOrphans: string[] = [];
  const reasons: string[] = [];
  const docsDir = recordDir(projectDir);
  const okEntries = data.coverage.filter((entry) => entry.status === "OK");

  if (stage === "user-stories" && docsDir) {
    const storiesPath = join(docsDir, "inception", "user-stories", "stories.md");
    const stories = idsFromFile(storiesPath, [ID_PATTERNS.US], "stories.md");
    if (stories.reason) reasons.push(stories.reason);
    reasons.push(...stories.misread);
    for (const entry of okEntries) {
      const targets = extractIds(entry.target ?? "", [ID_PATTERNS.US]);
      if (targets.size === 0) invalidTargets.push(`${entry.id}: target must name at least one USx.y ID`);
      for (const target of targets) {
        if (!stories.ids.has(target)) invalidTargets.push(`${entry.id}: target ${target} is absent from stories.md`);
      }
    }
  }

  if (stage === "units-generation" && upstream.unitContext && upstream.storyAssignments) {
    for (const entry of okEntries) {
      const rawTarget = entry.target?.trim() ?? "";
      const unit = unitNamedBy(rawTarget, upstream.unitContext.units, upstream.unitContext.unitIds);
      if (!unit) {
        invalidTargets.push(
          `${entry.id}: target "${rawTarget}" must name exactly one Unit from ${entry.id}'s row in unit-of-work-story-map.md, ` +
            `by its ID or directory; every Unit on that row is still asked for ${entry.id}`,
        );
      } else if (!upstream.storyAssignments.get(entry.id)?.has(unit)) {
        invalidTargets.push(`${entry.id}: target "${rawTarget}" is not mapped in unit-of-work-story-map.md`);
      }
    }
    if (docsDir) invalidTargets.push(...unbuiltStories(projectDir, docsDir, upstream.storyAssignments));
  }

  if (stage === "functional-design" && docsDir) {
    const unit = upstream.unitContext?.unitName ?? extractUnitName(outputPath);
    if (unit !== null) {
      const designDir = constructionDir(docsDir, unit, "functional-design");
      const brPath = join(designDir, "rules.md");
      const writesRules = designWrites(upstream.unitContext?.kind, "rules");
      // A ui Unit writes no rules.md; one it has anyway is still checked.
      const rules = writesRules || existsSync(brPath)
        ? idsFromFile(brPath, [ID_PATTERNS.BR], "rules.md")
        : { ids: new Set<string>(), misread: [] };
      if (rules.reason) reasons.push(rules.reason);
      reasons.push(...rules.misread);
      // Such a Unit has no BRx.y to name, so each row names the design file that covers it.
      const designFiles = writesRules
        ? []
        : ["functional-spec", "frontend-components"]
          .filter((artifact) => designWrites(upstream.unitContext?.kind, artifact))
          .map((artifact) => `${artifact}.md`);
      const targeted = new Set<string>();
      const components = join(designDir, "frontend-components.md");
      for (const entry of okEntries) {
        // An experience decision is designed in a component, not a rule: its
        // target is this Unit's frontend-components.md, which must cite it.
        if (extractIds(entry.id, [ID_PATTERNS.UX]).size > 0) {
          const problem = experienceTargetProblem(components, [projectDir, docsDir], entry.id, entry.target);
          if (problem) invalidTargets.push(`${entry.id}: ${problem}`);
          continue;
        }
        // A rules.md kept from earlier work still takes rows that name its rules.
        if (!writesRules && (rules.ids.size === 0 || extractIds(entry.target ?? "", [ID_PATTERNS.BR]).size === 0)) {
          const file = designFiles.find((name) => name === normalizePath(entry.target?.trim() ?? ""));
          if (!file) {
            invalidTargets.push(`${entry.id}: target must be one of this Unit's Functional Design files, named on its own: ${designFiles.join(", ")}`);
          } else if (!existsSync(join(designDir, file))) {
            invalidTargets.push(`${entry.id}: target ${file} does not exist in this Unit's functional-design`);
          }
          continue;
        }
        const targets = extractIds(entry.target ?? "", [ID_PATTERNS.BR]);
        if (targets.size === 0) invalidTargets.push(`${entry.id}: target must name at least one BRx.y ID`);
        for (const target of targets) {
          targeted.add(target);
          if (!rules.ids.has(target)) invalidTargets.push(`${entry.id}: target ${target} is absent from rules.md`);
        }
      }
      const explained = new Set(data.reverse.map((entry) => entry.id));
      for (const rule of rules.ids) {
        if (!targeted.has(rule) && !explained.has(rule)) derivedOrphans.push(rule);
      }
    }
  }

  if (stage === "code-generation") {
    const checkouts = readRecordedSourceCheckouts(projectDir);
    for (const entry of okEntries) {
      const problem = codeTargetProblem(projectDir, entry.target, checkouts);
      if (problem) invalidTargets.push(`${entry.id}: ${problem}`);
    }
  }

  // A Unit's `N/A` that hands an ID to another Unit only works when that Unit is
  // on the ID's row: otherwise nobody is asked for it.
  if ((stage === "functional-design" || stage === "code-generation") && docsDir && upstream.unitContext && upstream.storyAssignments) {
    const { units, unitIds, unitName } = upstream.unitContext;
    const plan: HandoffPlan = {
      units,
      unitIds,
      assignments: upstream.storyAssignments,
      hasStories: existsSync(join(docsDir, "inception", "user-stories", "stories.md")),
    };
    for (const entry of data.coverage) {
      const named = handedTo(entry, unitName, plan);
      const row = handoffRow(entry.id, plan);
      if (named.length === 0 || !row || named.some((unit) => row.units.has(unit))) continue;
      const item = plan.hasStories ? `${row.key}'s row` : `${entry.id}'s row`;
      invalidTargets.push(
        `${entry.id}: handed to ${named.join(", ")}, none of which is on ${item} in unit-of-work-story-map.md, so no Unit is asked for ${entry.id}. ` +
          `Add ${named.length === 1 ? "that Unit" : "one of those Units"} to the row at Units Generation, or cover ${entry.id} in this Unit`,
      );
    }
  }

  return { invalidTargets, derivedOrphans, reasons };
}

// Why a Functional Design `OK` row for an experience decision does not point at
// a frontend-components.md that cites it.
// The target names the file beside the table, or resolves to it from the
// project or the record.
function experienceTargetProblem(components: string, roots: string[], id: string, rawTarget: string | undefined): string | null {
  const target = normalizePath(rawTarget?.trim() ?? "");
  const own = resolve(components);
  if (target !== "frontend-components.md" && !roots.some((root) => resolve(root, target) === own)) {
    return "target must be this Unit's frontend-components.md";
  }
  const read = readText(components);
  if (read.content === null) return read.reason ?? `cannot read ${components}`;
  return extractIds(read.content, Object.values(ID_PATTERNS)).has(id) ? null : `frontend-components.md does not cite ${id}`;
}

// Why a Code Generation `OK` target is not one existing workspace-relative file
// (in a repo repos.json maps elsewhere, `<repo>/<path>` or its path from the workspace).
// A file in a checkout the work records counts too (recordedCheckoutFile).
function codeTargetProblem(
  projectDir: string,
  rawTarget: string | undefined,
  checkouts: readonly RecordedSourceCheckout[],
): string | null {
  const target = normalizePath(rawTarget?.trim() ?? "");
  if (target === "" || isAbsolute(target) || /^[A-Za-z]:\//.test(target)) {
    return "target must be a workspace-relative file path";
  }
  const recorded = recordedCheckoutFile(resolve(projectDir), target, checkouts);
  const absolute = recorded ?? workspaceTargetPath(projectDir, target);
  if (recorded === null && !insideProject(projectDir, absolute)) return "target escapes the project directory";
  try {
    if (!existsSync(absolute) || !statSync(absolute).isFile()) return `target file does not exist: ${target}`;
  } catch {
    return `target file is unreadable: ${target}`;
  }
  return null;
}

// The file a Code Generation target names in a checkout the work records for
// its review (`intent add-checkout`), or null. In the order a Unit's claims read
// it (sourceClaimCheckout): the listing name `<label>@checkout/<path>` while the
// file stays in that checkout, else the path from the project when it leaves the
// project into one. A clone with no such record reads every target from the project.
function recordedCheckoutFile(
  projectRoot: string,
  target: string,
  checkouts: readonly RecordedSourceCheckout[],
): string | null {
  const named = recordedCheckoutOfListingPath(target, checkouts);
  if (named !== null) {
    const file = resolve(named.checkout.real, named.rest);
    if (pathContainedBy(named.checkout.real, file)) return file;
  }
  const file = resolve(projectRoot, target);
  if (checkouts.length === 0 || pathContainedBy(projectRoot, file)) return null;
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (recordedCheckoutAt(dir, checkouts) !== null) return file;
  }
  return null;
}

interface FinalRow {
  id: string;
  covered: boolean;
  built_in?: string[];
  through?: string[];
  not_built?: string[];
  not_applicable?: string[];
  // `N/A` rows that hand the ID to another Unit nothing built it in.
  handed_off?: string[];
}

interface FinalCoverage {
  pass: boolean;
  uncovered: string[];
  reason?: string;
  coverage: FinalRow[];
}

function readTable(path: string, label: string): { data?: TraceabilityData; reason?: string } {
  const read = readText(path);
  if (read.content === null) return { reason: read.reason };
  const validated = validateTraceability(parseJson(read.content));
  return validated.ok ? { data: validated.data } : { reason: `${label}: ${validated.reason}` };
}

// The IDs Units Generation keeps out of every Unit on purpose, each with its
// reason: no Unit's story-map row names it (`unassigned`, the stage's
// `extraGaps`) and its own row is `Deferred` with the reason as its target.
// Units Generation's check and Build and Test's coverage both read it here.
function keptOutOfEveryUnit(unassigned: readonly string[], coverage: readonly CoverageEntry[]): Map<string, string> {
  const ids = new Set(unassigned);
  const kept = new Map<string, string>();
  for (const entry of coverage) {
    const reason = entry.status === "Deferred" ? entry.target?.trim() : "";
    if (reason && ids.has(entry.id)) kept.set(entry.id, reason);
  }
  return kept;
}

// Build and Test's cross-Unit coverage: every requirement Requirements Analysis
// recorded (without a record, every one the FR and NFR patterns find in
// requirements.md and every one User Stories traced, or when it did not run
// every one a Code Generation table lists) and, when User Stories ran,
// every criterion in stories.md, plus every experience decision in
// interaction-spec.md that Construction owes, each built by an `OK`
// row whose file exists in some Code Generation table. A requirement with
// sub-requirements (NFR1 over a Unit's NFR1.1) is built when each Unit has built
// its own, and a row for the parent alone does not cover them; else it is built
// by its own row; else, with stories, through every criterion of the stories
// User Stories traced it to, because Code Generation then traces criteria.
// One nothing builds is settled when the latest stage that traced it (User
// Stories, then Units Generation's `Deferred` row for a story it kept out of
// every Unit, then NFR Requirements, then Code Generation) marked it `N/A` with
// its reason in every table there that lists it; any other row there, or an
// `N/A` with no reason, leaves it unbuilt. A Unit's own Code Generation `N/A`
// settles a sub-requirement it owes.
// `uncovered` comes before the per-ID rows so a host that cuts long output keeps it.
function finalCoverage(projectDir: string): FinalCoverage {
  const docsDir = recordDir(projectDir);
  if (!docsDir) {
    return { pass: false, uncovered: [], reason: "cannot resolve the active intent record directory", coverage: [] };
  }
  const reasons: string[] = [];
  const recorded = recordedRequirements(docsDir);
  const criteria: string[] = [];
  const experience: string[] = [];
  const tracedByStories: string[] = [];
  const tracedByCode: string[] = [];

  // Per ID, the latest stage's `N/A` reasons, or null when a row there is not one.
  const notApplicable = new Map<string, { rank: number; reasons: string[] | null }>();
  const traced = (rank: number, where: string, entry: CoverageEntry) => {
    const prior = notApplicable.get(entry.id);
    if (prior && prior.rank > rank) return;
    const kept = prior?.rank === rank ? prior.reasons : [];
    const reason = entry.status === "N/A" ? entry.target?.trim() : "";
    notApplicable.set(entry.id, { rank, reasons: kept && reason ? [...kept, `${where}: ${reason}`] : null });
  };
  const whyNotApplicable = (id: string) => notApplicable.get(id)?.reasons ?? undefined;
  const ownNotApplicable = new Map<string, string>();

  const storyTargets = new Map<string, Set<string>>();
  let storyContent: string | null = null;
  const storiesPath = join(docsDir, "inception", "user-stories", "stories.md");
  if (existsSync(storiesPath)) {
    const read = readText(storiesPath);
    if (read.reason) reasons.push(read.reason);
    storyContent = read.content;
    if (storyContent !== null) criteria.push(...extractIds(storyContent, [ID_PATTERNS.AC]));
    const table = readTable(join(docsDir, "inception", "user-stories", "traceability.json"), "User Stories traceability.json");
    if (table.reason) reasons.push(table.reason);
    tracedByStories.push(...(table.data?.upstream_ids ?? []));
    for (const entry of table.data?.coverage ?? []) {
      traced(0, "user-stories", entry);
      if (entry.status !== "OK") continue;
      const stories = storyTargets.get(entry.id) ?? new Set<string>();
      for (const story of extractIds(entry.target ?? "", [ID_PATTERNS.US])) stories.add(story);
      storyTargets.set(entry.id, stories);
    }
  }

  // A story with no criteria cannot show it is built, so it stands for itself.
  const criteriaOrStory = (story: string): string[] => {
    const criteria = storyContent === null ? [] : [...criteriaOfStories(storyContent, new Set([story]))];
    return criteria.length > 0 ? criteria : [story];
  };

  // A story Units Generation kept out of every Unit settles its criteria (the
  // requirement itself in work without stories) ahead of NFR Requirements and
  // Code Generation, so a Unit whose table lists one still decides it. A table
  // that cannot be read settles nothing.
  const unitsTable = join(docsDir, "inception", "units-generation", "traceability.json");
  const planned = existsSync(unitsTable) ? readTable(unitsTable, "Units Generation traceability.json").data : undefined;
  if (planned) {
    const unassigned = resolveUpstream("units-generation", projectDir, unitsTable, planned.upstream_ids).extraGaps;
    for (const [id, reason] of keptOutOfEveryUnit(unassigned, planned.coverage)) {
      for (const part of criteriaOrStory(id)) traced(0.5, "units-generation", { id: part, status: "N/A", target: reason });
    }
  }

  // The stage-level table (no Units) and every Unit's, named by their folder.
  const construction = join(docsDir, "construction");
  const folders = existsSync(construction)
    ? readdirSync(construction, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    : [];
  const owners = [
    { owner: "code-generation", dir: construction },
    ...folders.filter((folder) => folder !== "code-generation").map((owner) => ({ owner, dir: join(construction, owner) })),
  ];

  const projectRoot = resolve(projectDir);
  const checkouts = readRecordedSourceCheckouts(projectDir);
  const add = (map: Map<string, string[]>, key: string, value: string) => map.set(key, [...(map.get(key) ?? []), value]);
  // The plan's Units and the story map's rows, for the `N/A` rows that hand an
  // ID to another Unit; with no Unit DAG there are none.
  let plan: HandoffPlan | null = null;
  const dag = resolveBoltDag(projectDir);
  if (dag.state === "ok") {
    const unitIds = unitIdMap(join(docsDir, "inception", "units-generation", "unit-of-work.md"), dag.units);
    const hasStories = existsSync(storiesPath);
    const assignments = storyAssignments(
      join(docsDir, "inception", "units-generation", "unit-of-work-story-map.md"),
      dag.units,
      unitIds,
      hasStories ? [ID_PATTERNS.US] : [ID_PATTERNS.FR],
    ).assignments;
    plan = { units: dag.units, unitIds, assignments, hasStories };
  }
  // Per ID, the `N/A` rows that hand it to another Unit.
  const handedOff = new Map<string, string[]>();
  const builtIn = new Map<string, string[]>();
  const badTargets = new Map<string, string[]>();
  // Each owner's own built IDs and the sub-requirements it owes: the NFRx.y its
  // NFR Requirements wrote (what Code Generation's own check asks of it) and any
  // its table lists. The same NFRx.y in two Units is two requirements.
  const builtBy = new Map<string, Set<string>>();
  const owed = new Map<string, Set<string>>();
  let tables = 0;
  for (const { owner, dir } of owners) {
    const children = new Set(detailedNfrIds(join(dir, "nfr-requirements"), NFR_REQUIREMENT_FILES) ?? []);
    const built = new Set<string>();
    owed.set(owner, children);
    builtBy.set(owner, built);
    const where = (stage: string) => (owner === "code-generation" ? stage : `${owner}/${stage}`);
    // Read only for its `N/A` rows: an unreadable one settles nothing.
    const nfrTable = join(dir, ...UNIT_NFR_TABLE.split("/"));
    if (existsSync(nfrTable)) {
      for (const entry of readTable(nfrTable, `${owner} NFR Requirements traceability.json`).data?.coverage ?? []) {
        traced(1, where("nfr-requirements"), entry);
      }
    }
    const path = join(dir, ...UNIT_CODE_TABLE.split("/"));
    if (!existsSync(path)) continue;
    tables++;
    const read = readTable(path, `${owner} Code Generation traceability.json`);
    if (!read.data) {
      if (read.reason) reasons.push(read.reason);
      continue;
    }
    tracedByCode.push(...read.data.upstream_ids);
    for (const id of [...read.data.upstream_ids, ...read.data.coverage.map((entry) => entry.id)]) {
      if (tracedParent(id)) children.add(id);
    }
    for (const entry of read.data.coverage) {
      traced(2, where("code-generation"), entry);
      if (entry.status === "N/A" && entry.target?.trim()) ownNotApplicable.set(`${owner}: ${entry.id}`, entry.target.trim());
      if (plan && owner !== "code-generation" && entry.target?.trim() && handedTo(entry, owner, plan).length > 0) {
        add(handedOff, entry.id, `${where("code-generation")}: ${entry.target.trim()}`);
      }
      if (entry.status !== "OK") continue;
      const problem = codeTargetProblem(projectRoot, entry.target, checkouts);
      if (problem) {
        add(badTargets, entry.id, `${owner}: ${entry.id}: ${problem}`);
        add(badTargets, `${owner}: ${entry.id}`, `${owner}: ${entry.id}: ${problem}`);
      } else {
        built.add(entry.id);
        add(builtIn, entry.id, `${owner}: ${normalizePath(entry.target?.trim() ?? "")}`);
      }
    }
  }
  if (tables === 0) reasons.push(`no Code Generation traceability.json under ${construction}`);
  const interactionSpec = join(docsDir, "inception", "refined-mockups", "interaction-spec.md");
  // With stories, every story-keyed decision should reach one of their Units.
  // A zero-Unit run owes every decision too. A Unit plan keyed directly by
  // requirement rows has no story ownership, so it owes none.
  if (existsSync(interactionSpec) && (storyContent !== null || existsSync(join(construction, "code-generation", "traceability.json")))) {
    const read = readText(interactionSpec);
    if (read.reason) reasons.push(read.reason);
    if (read.content !== null) {
      experience.push(...experienceDecisions(read.content));
      reasons.push(...experienceProblems(read.content, storyContent));
    }
  }
  // Without a record requirements.md's reasons are not said, as in addRequirements.
  const requirementIds = recorded !== null ? [...recorded.keys()] : [
    ...idsFromFile(join(docsDir, "inception", "requirements-analysis", "requirements.md"), [ID_PATTERNS.FR, ID_PATTERNS.NFR], "requirements.md").ids,
    ...(storyContent !== null ? tracedByStories : tracedByCode),
  ];
  const reported = [...new Set([...withoutTracedParents(new Set(requirementIds), recorded), ...criteria, ...experience])];

  const coverage: FinalRow[] = [];
  for (const id of reported) {
    const parts: string[] = [];
    const partsNotBuilt: string[] = [];
    const partsNotApplicable: string[] = [];
    for (const [owner, children] of owed) {
      for (const child of children) {
        if (tracedParent(child) !== id) continue;
        const part = `${owner}: ${child}`;
        parts.push(part);
        if (builtBy.get(owner)?.has(child)) continue;
        const reason = ownNotApplicable.get(part);
        if (reason) partsNotApplicable.push(`${part}: ${reason}`);
        else partsNotBuilt.push(part);
      }
    }
    if (parts.length > 0) {
      const settled = partsNotApplicable.length > 0 ? { not_applicable: partsNotApplicable } : {};
      coverage.push(partsNotBuilt.length === 0
        ? { id, covered: true, through: parts, ...settled }
        : { id, covered: false, through: parts, not_built: partsNotBuilt, ...settled });
      continue;
    }
    const built = builtIn.get(id);
    if (built) {
      coverage.push({ id, covered: true, built_in: built });
      continue;
    }
    const through = [...(storyTargets.get(id) ?? [])].flatMap(criteriaOrStory);
    if (through.length > 0) {
      // An `N/A` that hands a criterion to another Unit settles it only if some Unit built it.
      const notBuilt = through.filter((part) => !builtIn.has(part) && (!whyNotApplicable(part) || handedOff.has(part)));
      const handed = notBuilt.flatMap((part) => handedOff.get(part) ?? []);
      coverage.push(notBuilt.length === 0
        ? { id, covered: true, through }
        : { id, covered: false, through, not_built: notBuilt, ...(handed.length > 0 ? { handed_off: handed } : {}) });
      continue;
    }
    const why = whyNotApplicable(id);
    const handed = handedOff.get(id);
    coverage.push(why && !handed ? { id, covered: true, not_applicable: why } : { id, covered: false, ...(why && handed ? { not_applicable: why, handed_off: handed } : {}) });
  }

  const uncovered = coverage.filter((row) => !row.covered);
  for (const row of uncovered) {
    for (const part of [row.id, ...(row.not_built ?? [])]) reasons.push(...(badTargets.get(part) ?? []));
  }
  const reason = uniqueSorted(reasons).join("; ");
  return {
    pass: uncovered.length === 0 && reasons.length === 0,
    uncovered: uncovered.map((row) => row.id),
    ...(reason ? { reason } : {}),
    coverage,
  };
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

// Why `path` is not this stage's own table inside the active record, or null.
function tableWhere(docsDir: string, stage: string, path: string): string | null {
  if (basename(path) !== "traceability.json" || basename(dirname(path)) !== stage) {
    return `nothing written: the table this writes is the ${stage} stage's own traceability.json`;
  }
  const inside = (root: string, candidate: string): boolean => {
    const rel = relative(root, candidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  try {
    let existing = dirname(path);
    while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
    const root = realpathSync(docsDir);
    if (!inside(root, realpathSync(existing)) || (existsSync(path) && !inside(root, realpathSync(path)))) {
      return "nothing written: the table goes inside the active intent's record";
    }
    if (existsSync(path) && !statSync(path).isFile()) return "nothing written: the table's path is not a file";
  } catch (error) {
    return `nothing written: ${errorMessage(error)}`;
  }
  return null;
}

function unrecordedNote(kinds: RequirementKind[]): string[] {
  if (kinds.length === 0) return [];
  const which = kinds.length === 2 ? "FR and NFR ID" : kinds[0] === "functional" ? "FR ID" : "NFR ID";
  return [
    `Requirements Analysis recorded no requirement IDs, so none are listed here: add every ${which} ` +
      "requirements.md defines to upstream_ids, as written, each with a coverage row",
  ];
}

// The table a later stage starts with, written by the tool from the resolver
// the check uses: every ID the check asks this stage for goes in
// `upstream_ids`, each with a `GAP` row until the agent sets its status and
// target, so none is left out. What the table already holds stays as it is,
// and nothing is written when nothing is missing, so running it again never
// changes what a review covered.
function writeUpstream(stage: string, rawOutputPath: string): void {
  const reply = (fields: { written: boolean; upstream_ids?: unknown[]; added?: string[]; reason?: string }): void => {
    process.stdout.write(`${JSON.stringify({ path: rawOutputPath, upstream_ids: [], added: [], ...fields })}\n`);
  };
  const projectDir = resolveProjectDir();
  const docsDir = recordDir(projectDir);
  const path = resolve(normalizePath(rawOutputPath));
  const refusal = docsDir ? tableWhere(docsDir, stage, path) : "nothing written: cannot resolve the active intent record directory";
  if (refusal) {
    reply({ written: false, reason: refusal });
    return;
  }
  let table: Record<string, unknown> = {};
  if (existsSync(path)) {
    const value = parseJson(readFileSync(path, "utf-8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      reply({ written: false, reason: "nothing written: traceability.json is not a JSON object" });
      return;
    }
    table = value as Record<string, unknown>;
  }
  const declared = table.upstream_ids ?? [];
  const coverage = table.coverage ?? [];
  if (!Array.isArray(declared) || !declared.every((id) => typeof id === "string") || !Array.isArray(coverage)) {
    reply({ written: false, reason: "nothing written: upstream_ids must be an array of strings and coverage an array" });
    return;
  }
  const upstream = resolveUpstream(stage, projectDir, path, declared);
  const required = [...withoutTracedParents(upstream.ids, upstream.recorded)];
  const rows = new Set(coverage.map((entry) => (entry as { id?: unknown } | null)?.id));
  const newIds = required.filter((id) => !declared.includes(id));
  const newRows = required.filter((id) => !rows.has(id));
  const upstreamIds = [...declared, ...newIds];
  const written = newIds.length > 0 || newRows.length > 0;
  if (written) {
    const unit = extractUnitName(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({
      stage,
      ...(unit ? { unit } : {}),
      ...table,
      upstream_ids: upstreamIds,
      coverage: [...coverage, ...newRows.map((id) => ({ id, status: "GAP" }))],
    }, null, 2)}\n`);
  }
  const reasons = [...upstream.reasons, ...unrecordedNote(upstream.unrecorded)];
  reply({
    written,
    upstream_ids: upstreamIds,
    added: [...new Set([...newIds, ...newRows])],
    ...(reasons.length > 0 ? { reason: uniqueSorted(reasons).join("; ") } : {}),
  });
}

export function main(argv: string[]): void {
  if (asksForHelp(argv)) {
    printUsageAndExit(
      `Usage: ${sensorFireUsage("traceability")}\n` +
        `       ${aidlcDispatcherInvocation("sensor-traceability --stage build-and-test")}`,
    );
  }
  const flags = parseFlags(argv);
  if (flags.writeUpstream) {
    if (!flags.stage) fail("--stage is required with --write-upstream");
    if (!flags.outputPath) fail("--output-path is required");
    writeUpstream(flags.stage, flags.outputPath);
    return;
  }
  if (flags.stage === CROSS_UNIT_COVERAGE_STAGE && !flags.outputPath) {
    process.stdout.write(`${JSON.stringify(finalCoverage(resolveProjectDir()))}\n`);
    return;
  }
  if (!flags.outputPath) fail("--output-path is required");
  const outputPath = normalizePath(flags.outputPath);
  if (!existsSync(outputPath)) fail(`--output-path not found: ${flags.outputPath}`);
  if (basename(outputPath) === "interaction-spec.md") {
    emit(interactionSpecResult(outputPath, resolveProjectDir()));
    return;
  }

  let body: string;
  try {
    body = readFileSync(outputPath, "utf-8");
  } catch (error) {
    fail(`failed to read --output-path ${flags.outputPath}: ${errorMessage(error)}`);
  }

  const validated = validateTraceability(parseJson(body));
  if (!validated.ok) {
    emit(failedResult(validated.reason));
    return;
  }
  const data = validated.data;
  if (data.coverage.length === 0) {
    emit(failedResult("no coverage entries found in traceability.json"));
    return;
  }

  const stage = flags.stage ?? data.stage ?? "";
  const projectDir = resolveProjectDir();
  const gaps: string[] = [];
  const orphans: string[] = [];
  const invalidEntries: string[] = [];
  const reasons: string[] = [];
  const declared = new Set(data.upstream_ids);
  const upstream = resolveUpstream(stage, projectDir, outputPath, data.upstream_ids);
  const required = withoutTracedParents(upstream.ids, upstream.recorded);

  for (const [field, entries] of [["coverage", data.coverage], ["reverse", data.reverse]] as const) {
    for (const entry of entries) {
      // `reverse` holds what this stage produced that traces to nothing upstream.
      if (field === "reverse" && required.has(entry.id) && !declared.has(entry.id)) {
        invalidEntries.push(`reverse:${entry.id}: ${entry.id} is an upstream ID; list it in upstream_ids with a coverage row (N/A takes its reason as the target)`);
        continue;
      }
      if (!VALID_STATUSES.has(entry.status)) {
        invalidEntries.push(`${field}:${entry.id}: unknown status "${entry.status}"`);
        continue;
      }
      if (entry.status === "GAP") gaps.push(entry.id);
      if (entry.status === "ORPHAN") orphans.push(entry.id);
      if (["OK", "Deferred", "N/A"].includes(entry.status) && !entry.target?.trim()) {
        invalidEntries.push(`${field}:${entry.id}: status ${entry.status} requires a non-empty target`);
      }
    }
  }

  const covered = new Set(data.coverage.map((entry) => entry.id));
  const missingFromTable = [...withoutTracedParents(declared, upstream.recorded)].filter((id) => !covered.has(id));
  for (const entry of data.coverage) {
    if (!declared.has(entry.id)) invalidEntries.push(`coverage:${entry.id}: id is absent from upstream_ids`);
  }

  reasons.push(...upstream.reasons);
  // Units Generation: a story the team keeps out of every Unit is settled by its own
  // `Deferred` row, whose target says where it is handled. `N/A` is not enough: it is
  // also how a story is handed to another Unit, and that Unit must then be on the row.
  const keptOut = stage === "units-generation" ? keptOutOfEveryUnit(upstream.extraGaps, data.coverage) : new Map<string, string>();
  gaps.push(...upstream.extraGaps.filter((id) => !keptOut.has(id)));
  const missingFromUpstreamIds = [...required].filter((id) => !declared.has(id));
  if (upstream.ids.size === 0 && upstream.reasons.length === 0) {
    reasons.push(`upstream ID set is empty for stage "${stage}"`);
  }

  const targetChecks = verifyTargets(stage, data, projectDir, outputPath, upstream);
  reasons.push(...targetChecks.reasons);
  orphans.push(...targetChecks.derivedOrphans);

  const result: Result = {
    pass: false,
    gaps: uniqueSorted(gaps),
    orphans: uniqueSorted(orphans),
    missing_from_table: uniqueSorted(missingFromTable),
    missing_from_upstream_ids: uniqueSorted(missingFromUpstreamIds),
    invalid_entries: uniqueSorted(invalidEntries),
    invalid_targets: uniqueSorted([...targetChecks.invalidTargets, ...upstream.unreached]),
    findings_count: 0,
  };
  result.findings_count =
    result.gaps.length +
    result.orphans.length +
    result.missing_from_table.length +
    result.missing_from_upstream_ids.length +
    result.invalid_entries.length +
    result.invalid_targets.length +
    reasons.length;
  result.pass = result.findings_count === 0;
  if (reasons.length > 0) result.reason = uniqueSorted(reasons).join("; ");
  emit(result);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    emit(failedResult(`traceability sensor failed safely: ${errorMessage(error)}`));
  }
}
