# Sensors

A sensor is a deterministic check that fires automatically on matching writes
or at the stage's approval gate. Where a rule is prose the agent reads
([Rules and the Learning Loop](05-rules-and-the-loop.md)), a sensor is code
that runs — the feedback half of the control loop to the rules' feedforward half. A
rule says "user stories follow Given/When/Then"; a sensor verifies, byte for
byte, that the required headings are present in the file the agent just wrote.

This chapter narrates the work a harness engineer actually does with sensors:
understand the six that ship, author a new manifest, and bind it to the stages
that should run it. The full field-by-field contract lives in
[Sensor System](../reference/07-sensor-system.md) in the Developer Reference —
this chapter points down to it at each schema decision rather than restating it.

---

## What a sensor is

A sensor manifest is a Markdown file with YAML frontmatter, dropped under
`core/sensors/`. The frontmatter is a pure **capability descriptor** — it
says what the check is and how to invoke it. It says nothing about which stages
use it. That binding lives on the stage side, which is the central idea of this
chapter and the reason a manifest and a stage stay loosely coupled.

Three properties define the runtime behavior, and all are worth internalizing
before you author anything:

- **`fire_on: write` runs during authoring.** The `PostToolUse` hook runs each
  matching sensor after a Write or Edit. This is the default when `fire_on` is
  omitted.
- **`fire_on: gate` runs once per deliverable.** Immediately before
  `gate-start` opens its state transaction, the state tool fires each gate-bound
  sensor once for every existing declared deliverable path (`upstream-coverage` and `claim-sources`, which read
  the whole stage's output, once per output folder). At Reverse Engineering,
  whose files repeat in every repository's code knowledge base folder,
  `required-sections` and `upstream-coverage` fire once for the stage over every
  repository's files, and a failing file is named with its repository
  (`service-007/dependencies.md`). A gate the engine
  approves itself under Construction autonomy fires only blocking sensors, since
  advisory evidence has no reader there. The dispatch stays outside the
  transaction because the sensor dispatcher takes the audit lock.
- **Advisory gate checks run once before the gate, too.** When the stage's
  documents are written and handed on, the first hand-off of the attempt (the
  review request, or the report that opens the gate when no review took them
  first) fires the advisory gate checks on those documents. When one reports
  findings, the hand-off records nothing and comes back to the agent as its
  step, naming the findings and the same command; the agent fixes what is its
  own and runs it again, and it goes on. So the review sees the tidied
  documents, and the gate, which fires every check again, names only what is
  left. Blocking checks run only at the gate. A review the person asks for, an
  isolated `--single` run, Units built in a swarm worker's checkout and a gate
  the engine approves itself skip this step (`completionChecksStep` in
  `aidlc-state.ts`).
- **Severity controls gate enforcement.** `advisory` outcomes are recorded and
  the gate still opens. A `blocking` binding requires a verified pass: findings,
  unavailable tools, script/dispatcher errors, malformed verdicts, and timeouts
  stop gate entry. An override is a separate logged human decision, not a bare
  flag, and is forbidden in autonomous mode; a successful override records ids,
  optional detail paths, and reasons on `STAGE_AWAITING_APPROVAL`. In work
  built Unit by Unit with checkpoints, a stage's blocking checks run on each
  Unit's own outputs at that Unit's checkpoint, before the person is asked to
  approve it, and the Fix or Override is for that Unit; the stage gate after
  the last Unit checks again only a file changed since its Unit's checkpoint,
  a check added since or whose severity, match or timing changed, and a Unit
  approved without one. There the agent asks Fix or Override in plain words,
  as at a checkpoint; the person's reply counts when it came after the check
  refused, and once they override, the gate is settled and not asked again.
  What an advisory check still finds on the Unit's files
  is said once beside its checkpoint question, with no new stop. Guard Policy
  never softens a blocking check, at any value. Blocking
  enforcement applies only to `fire_on: gate` in this release. A write-fired
  sensor may declare `blocking`, but its result remains advisory.

Each fire leaves a row in the intent's `audit/` shards. The event names — exact casing
matters when you grep the log — are **`SENSOR_FIRED`** when a sensor starts,
**`SENSOR_PASSED`** when it clears, **`SENSOR_FAILED`** when it finds a gap, and
**`SENSOR_COULD_NOT_RUN`** when its script crashed or could not start.
A failed row links to a detail file under
`<record>/.aidlc-engine/sensors/<stage-slug>/` (in the intent's record dir) that names the specific gap: the
missing headings, the unreferenced upstream artifact, the lint error. The
user-facing tour of how this looks during a run is in
[Rules and the Learning Loop](../guide/09-rules-and-the-learning-loop.md) in the
User Guide.

---

## The six sensors that ship

Six manifests ship under `.claude/sensors/`, each prefixed `aidlc-`:

| Manifest | Dispatch | Checks |
|----------|----------|--------|
| `aidlc-claim-sources.md` | Gate | Every Intent Capture claim carries a resolvable source tag; registered description, scope, and memory values match authoritative inputs; retained assumptions exactly match explicit human confirmation |
| `aidlc-required-sections.md` | Gate | The output carries the `##` headings of its template, when a team template applies (hand-authored, or shipped by a plugin — the team's own file wins); with no template nothing is required. A failure says in one sentence what is missing |
| `aidlc-upstream-coverage.md` | Gate | The stage's deliverables (evaluated as a set) reference each upstream artifact the stage declares it requires (`required: true`) or marks `cited: true`, by slug, wikilink, or the producing stage's directory path |
| `aidlc-traceability.md` | Gate: `**/{traceability.json,interaction-spec.md}` | Validates stable upstream IDs, statuses, deterministic targets, and derived business-rule orphans; on Refined Mockups' `interaction-spec.md`, that each `UX` ID names a story `stories.md` has, or is app-wide |
| `aidlc-linter.md` | Write: `.ts` / `.js` | Wraps your configured linter (ESLint by default) |
| `aidlc-type-check.md` | Write: `.ts` / `.tsx` | Wraps your configured type-checker (`tsc` by default) |

All six are gated by a `matches:` glob (more on that below): the provenance
check and two document-shape checks scope to the artifact tree (the shipped manifests carry
`**/{aidlc-docs,intents}/**` — the per-intent record tree, with the legacy
`aidlc-docs/` arm kept for a pre-migration project), traceability scopes to
`**/{traceability.json,interaction-spec.md}`, and the two code-quality checks to their language globs
(`**/*.{ts,js}`, `**/*.{ts,tsx}`). The two document-shape checks add a third
`codekb` arm so they also reach the space-level CodeKB that reverse-engineering
writes.
Read `aidlc-required-sections.md` end to end before authoring your own — it is
the smallest of the six and shows the whole shape, frontmatter plus prose body.

---

## How binding works: pull authoring

A manifest carries **no stage-targeting field**. There is no `applies_to:` —
the framework deliberately removed it. A stage decides what fires on its
outputs by naming the sensor in its own frontmatter:

```yaml
# core/aidlc-common/stages/construction/ci-pipeline.md (frontmatter, other keys left out)
---
...
sensors:
  - required-sections
  - upstream-coverage
  - linter
  - type-check
...
---
```

This is **pull authoring**, and it is the same direction as every other binding
in the harness model: the consumer (the stage) names the capability (the
sensor), never the reverse. The `sensors:` list holds bare ids — `linter`, not
`aidlc-linter` — because the id matches the manifest's frontmatter `id:` field,
which equals the filename stem with the `aidlc-` prefix stripped.

The payoff is locality of reference. Open a stage file and you see exactly which
checks fire when that stage runs — you do not have to scan every manifest
hunting for one that claims to target this stage. The same `sensors:`
compartment is described from the stage's side in
[Anatomy of a Stage](01-anatomy-of-a-stage.md); here we are looking at it from
the sensor's side.

When the graph compiles, the resolver walks `.claude/sensors/`, indexes every
manifest by id, and for each stage looks up each declared import, throwing
loudly at compile time if an id has no manifest, rather than failing silently
when the stage runs. Which sensors a stage imports is baked onto its graph
node, and so is each manifest's `matches`, which the write hook uses to decide
whether a sensor fires. The dispatcher reads the manifest again each time a
sensor fires, so a changed `command` or `timeout_seconds` applies from the next
fire, while a changed `matches` and a new import wait for the next compile.
Recompile after any sensor edit for predictable behaviour. On a native install the six shipped sensors' workers are
picked by id, so editing a shipped manifest's `command` runs nothing different;
a different check needs its own id. The
full resolver mechanics are in
[How stages import sensors](../reference/07-sensor-system.md#how-stages-import-sensors).

---

## Authoring a new sensor

Adding a sensor is two writes: the manifest, then the binding.

**1. Drop a manifest at `core/sensors/aidlc-<id>.md`.** The filename stem
(minus the `aidlc-` prefix) must equal the frontmatter `id:`. The frontmatter is
short — five required fields and a handful of optional ones:

| Field | Required | What it is |
|-------|----------|------------|
| `id` | yes | kebab-case; equals the filename stem minus `aidlc-` |
| `kind` | yes | `deterministic` is the only accepted value today |
| `command` | yes | the canonical invocation prefix the dispatcher runs |
| `default_severity` | yes | `advisory` or `blocking`; blocking is enforced only for gate dispatch |
| `description` | yes | one-line human description |
| `category` | no | free-form label (the shipped manifests use `document-shape`, `code-quality`) |
| `fire_on` | no | `write` or `gate`; defaults to `write` |
| `matches` | no | write-path filter; for gate dispatch, an omitted glob accepts every declared deliverable |

The `command:` is a **prefix**, not the full argv. The dispatcher appends the
runtime context at fire time: always `--stage <slug>`, then the file flag the
manifest's `input_schema` declares. A sensor that declares a `file_path` key
gets `--file-path <path>` (the code sensors, such as `linter` and
`type-check`); one that declares other keys gets `--output-path <path>` (the
document sensors). A code sensor you add must declare `file_path` under
`input_schema:`, or its script receives `--output-path`. So the manifest stays
a pure capability descriptor and never encodes per-fire flags.
The exact invocation the dispatcher assembles is documented in the
[`command:` invocation contract](../reference/07-sensor-system.md#command-invocation-contract).
For the complete schema — `input_schema`, `output_schema`, `timeout_seconds`,
and the forward-compat policy for unknown keys — see
[Sensor Manifest Schema](../reference/07-sensor-system.md#sensor-manifest-schema).

**2. Bind it by adding the id to a stage's `sensors:` list.** A manifest sitting
in the directory does nothing until a stage imports it. Open the stage you want
the check to fire on, add the bare id to its frontmatter `sensors:` list, and
the binding takes effect at the next compile. To run a sensor on several stages,
add the id to each one — strict-additive, no override layer to reason about. To
stop a sensor firing on a stage, remove the id from that stage. The manifest
never changes; only the import lists do.

The `aidlc-` filename prefix is mandatory for every sensor, custom ones
included — the compile resolver (`loadSensors` in `aidlc-graph.ts`) discovers
manifests with `SENSOR_FILE_REGEX = /^aidlc-([a-z][a-z0-9-]*)\.md$/` and silently
skips any file without the prefix, so it is never discovered and never binds to a
stage. Name your sensor `core/sensors/aidlc-<id>.md` and set `id: <id>`; the
filename-to-id rule applies to the stem after the prefix.

### A complete example

A gate sensor that fails while a document still says TBD. The manifest,
`aidlc-no-tbd.md` in the sensors folder:

```markdown
---
id: no-tbd
kind: deterministic
command: bun .claude/tools/aidlc-sensor-no-tbd.ts
default_severity: advisory
description: The document has no TBD left in it
category: document-shape
fire_on: gate
matches: "**/intents/**"
input_schema:
  output_path: string
  stage_slug: string
output_schema:
  pass: boolean
  findings: string[]
  findings_count: number
timeout_seconds: 60
---

# no-tbd

Fails when a stage output still says TBD, listing each line that does.
```

and its worker, `aidlc-sensor-no-tbd.ts` in the tools folder. A worker exports
`main(argv)` (the native engine imports the file and calls it; the last line
runs it under Bun), reads the path after `--output-path`, and prints one JSON
line with `pass`, its findings, and `findings_count`, the number the audit row
records (without it the row says 0); it exits 0 whatever it finds:

```ts
// no-tbd sensor: print {"pass", "findings", "findings_count"} for the file after --output-path.
import { readFileSync } from "node:fs";

export function main(argv: string[]): void {
  const file = argv[argv.indexOf("--output-path") + 1];
  const lines = readFileSync(file, "utf-8").split("\n");
  const findings = lines.flatMap((line, i) => (/\bTBD\b/.test(line) ? [`line ${i + 1}: ${line.trim()}`] : []));
  console.log(JSON.stringify({ pass: findings.length === 0, findings, findings_count: findings.length }));
}

if (import.meta.main) main(process.argv.slice(2));
```

Add `no-tbd` to a stage's `sensors:` list and recompile. In an installed Claude
Code tree (the two files in `.claude/sensors/` and `.claude/tools/`, bound to
the glossary stage from [Adding a Stage](02-adding-a-stage.md)), the engine
describes it:

```text
$ aidlc engine sensor describe no-tbd
id: no-tbd
kind: deterministic
command: bun .claude/tools/aidlc-sensor-no-tbd.ts
default_severity: advisory
description: The document has no TBD left in it
category: document-shape
matches: **/intents/**
timeout_seconds: 60
path: .claude/sensors/aidlc-no-tbd.md
```

and fires it by hand against a file with a TBD line (`fire` prints one line):

```text
$ aidlc engine sensor fire no-tbd --stage glossary-capture --output-path aidlc/spaces/default/intents/261013-lab/inception/glossary-capture/glossary.md
{"fire_id":"cd665332","sensor_id":"no-tbd","stage":"glossary-capture","output_path":"aidlc/spaces/default/intents/261013-lab/inception/glossary-capture/glossary.md","result":"failed","detail_path":"aidlc/spaces/default/intents/.aidlc-engine/sensors/glossary-capture/no-tbd-cd665332.md"}
```

The detail file lists the finding the worker printed (its JSON block shown
here without the fence):

```text
## Findings

{
  "pass": false,
  "findings": [
    "line 6: - Reorder level: TBD"
  ],
  "findings_count": 1
}
```

and the audit shard gets the failed row:

```text
## Sensor Failed
...
**Event**: SENSOR_FAILED
**Fire id**: cd665332
**Sensor ID**: no-tbd
**Stage slug**: glossary-capture
**Output path**: aidlc/spaces/default/intents/261013-lab/inception/glossary-capture/glossary.md
**Detail path**: aidlc/spaces/default/intents/.aidlc-engine/sensors/glossary-capture/no-tbd-cd665332.md
**Findings count**: 1
```

After the line is fixed, the next fire reports `"result":"passed"` and the
earlier detail file is removed. A worker that exits non-zero is recorded as
`"result":"could-not-run"` with a note such as `"note":"script-error: exit-1"`,
and the gate says the check could not run.

---

## Judgment calls: `fire_on`, `matches`, and `default_severity`

Most of the manifest is mechanical. Two fields carry the real authoring
judgment.

**`fire_on` — when is the useful checking boundary?** Use `write` for fast,
incremental feedback where repeated checks are useful. Use `gate` for
whole-deliverable or cross-file checks that should run once against the final
stage output. Omission means `write`.

**`matches` — what shape of file should this analyze?** For `fire_on: write`,
this glob is the fire filter and is effectively required: the hook fires only
when the written path matches, and an entry with no `matches` never fires.
For `fire_on: gate`, the state tool applies the same capability check to each
existing declared deliverable and dispatches only matching files; omitting
`matches` accepts every one. The
code-quality sensors set it to code globs (`aidlc-linter.md` uses
`**/*.{ts,js}`; `aidlc-type-check.md` uses `**/*.{ts,tsx}`) so they fire only on
code writes and stay quiet on prose; the document-shape sensors scope to the
artifact tree so they check a stage's deliverables there at its gate.
Decide the file shape your check is meaningful for, and write the narrowest glob
that covers it. An empty `matches: ""` is rejected at parse time. A write-fired
sensor must name the shape; a gate-fired sensor may omit the field to accept
every declared deliverable. Full behavior is in
[`matches` filter](../reference/07-sensor-system.md#matches-filter).

**`default_severity` — signal or enforcement.** `advisory` records outcomes and
continues. `blocking` stops a gate-fired sensor unless the dispatcher returns a
verified pass; findings, unavailable evaluation, malformed output, and timeout
all refuse. The operator may fix the issue or explicitly select
`Override blocking sensors` from the logged two-choice prompt, then retry with
the flag and exact `--user-input`. Autonomous mode cannot override. Blocking on
write-fired sensors is accepted by the schema but remains advisory in this
release. The policy is in
[`default_severity`](../reference/07-sensor-system.md#default_severity).

---

## When the learning loop installs a sensor for you

You do not always author sensors by hand. The §13 learning gate can install one
when you confirm a sensor proposal during a workflow — you decide a deterministic
check should fire on a stage's output, tick it at the gate, and the framework
does the same two-write install you would do manually: it scaffolds a
**project-tier** manifest at your project's `.claude/sensors/aidlc-<id>.md`
(never the shipped framework distribution) and appends the new id to the
originating stage's `sensors:` import list, atomically. That gate-confirmed path
emits a **`SENSOR_PROPOSED`** audit row, so no binding is ever installed
silently. The loop and its `SENSOR_PROPOSED` row are covered in
[Rules and the Learning Loop](05-rules-and-the-loop.md); the user-facing
walk-through is in
[Rules and the Learning Loop](../guide/09-rules-and-the-learning-loop.md) in the
User Guide.

The hand-authored path in this chapter and the loop-installed path produce the
same artifacts — a manifest plus an import-list entry. The difference is who
initiates: you, editing files directly, or the gate, capturing a correction you
made mid-workflow.

---

## Next

[Team Knowledge](07-team-knowledge.md) — give agents the domain context they
load before they work, the last data surface a harness engineer shapes.
