# Multi-Team Construction and Workshop Mode

Several teams or people can build the Units of one approved piece of work:
each Unit is open for a person or a team to take. The lead's project is where
its Inception ran. How the teams build:

- **Team work on a remote, whatever repository its code is in** (repos of its
  own beside the workspace, anywhere on disk or under `src/`, as `repos.json` or
  the work's repo set records them, or the workspace's own repository): each
  team builds its Unit as a piece of work of its own, in its own workspace and
  under its own rules, from a copy of what the lead approved, on a branch named
  after the Unit, and merges it into each repo the way that repo always merges.
  The lead's project sees a Unit done when every repo it changed has merged, and
  runs Build and Test once every Unit is in
  ([Teams across repos](#teams-across-repos)).
- **Team work started before AI-DLC recorded `Home Location`, and work whose
  code is the workspace's own repository on one machine with no remote**: teams
  claim, publish, pin, gate and land. The integration lead works from unscoped
  main, each team from a checkout stamped to one claimed Unit, and main lands
  each Unit ([Teams on the workspace's own repo](#teams-on-the-workspaces-own-repo)).

Which one a piece of work takes is settled when **Several teams or people** is chosen:
team work on a remote records where the lead's project is (`Home Location`);
work on the workspace's own repo with no remote, work whose remote already holds
claims of it from teams chosen before, and team work started before AI-DLC
recorded `Home Location` keep the claim flow. A project in a folder below its
repository's top is built by one session: the choice says so in one line, with
the way that works (a workspace of its own beside that repository). A teammate who takes a Unit of solo work
builds it as work of their own in either layout
([A second person on solo work](#a-second-person-on-solo-work-and-the-leads-sign-off)).
Workshop mode is one use of this; it works the same for any scope whose plan
splits the work into Units.

What both need:

- a Unit plan with two or more Units, built one Unit at a time
  (`Construction Iteration: unit-major`), which choosing teams sets;
- the workspace in git, so every clone sees the same Units and claims.

In a workspace that is not a git repository, work with a recorded repo set is
built by one session: when Construction starts, AI-DLC says in one line that
the workspace needs to be in git for teams, and `set-unit-ownership team`
refuses with the same line before changing state.

For the Workshop scope's stage grid and Minimal test floor, see
[Scopes and Depth](05-scopes-and-depth.md#workshop).

---

## Prepare Construction

The integration lead completes Inception, including:

1. the authoritative Unit DAG;
2. `Construction Iteration: unit-major`;
3. `Unit Ownership: team`;
4. the team gate rhythm, `per-stage` or `unit-end`;
5. the affirmed branching strategy.

When Inception ends with two or more Units, the first step into Construction
asks who builds them, once, in every scope and in a composed workflow: **Just
me** records `Unit Ownership: solo` and this session builds the Units;
**Several teams or people** records `Unit Ownership: team`, switching a
stage-by-stage plan to one Unit at a time on the way (the choice says so, and
says that whoever builds a Unit approves it after every stage unless the lead
asks for one approval at the end of each Unit). A plan with one Unit, no Unit plan, or
Construction already under way is never asked. A reply that picks neither
leaves this session building, and the first step says how to leave the Units open
for a person or a team to take; when that is asked for later, the Units not started yet are left open and one already
started stays with this session. Team approvals come after every stage (`per-stage`)
unless the lead asks for one approval at the end of each Unit
(`set-unit-gate-rhythm unit-end`) before the first team approval question;
the first team step offers it. That change is made only when the lead asks for it; the agent cannot
make it on its own, and a run with nobody there never does, because it means fewer approvals. On the claim flow, while nobody has
taken a Unit, that step also says once that this session builds the Units
here, starting with the first DAG Unit (the walking skeleton, when the scope
runs one). With a shared remote, the step that would start a Unit here asks
first whether to share the plan (see below); without one, the
line says to share the work through git, and whoever takes a Unit then runs
`/aidlc` in their own clone.

When the workspace is at the top of a Git repository with a remote, choosing
**Several teams or people** also records where the lead's project is: `Home Location` in
the state, the address the workspace's own remote points to (read, never
changed; a user or token in the address is left out); work that records code
repos of its own records `local` when it has no remote. Every Unit is then open: nothing names a team, and
anyone takes a Unit that is ready from the space they work in. Your checkout
stays the lead's project, never scoped to one Unit. The lead's project builds the
walking skeleton, when the scope runs one, and a Unit only when you say so
("build reporting here", `aidlc unit assign --here reporting`), which is a take
like any other: its claim is written at the lead's project, so no teammate takes
it meanwhile, and a Unit a teammate took first stays theirs. Otherwise it shows
the board while a Unit waits for someone to take it or a team builds one, and
builds nothing meanwhile ([Teams across repos](#teams-across-repos)). Work on the workspace's own repo
with no remote records no Home Location and keeps the claim, publish, pin, gate and land flow
([Teams on the workspace's own repo](#teams-on-the-workspaces-own-repo)).

On the workspace's own repository, code a Unit built at the lead's project
wrote (the walking skeleton) goes with the plan: the share question names it
("I'd commit the plan and checkout-ui's code, the 4 changed files here (new:
src/cart.tsx), and push main to origin, ..."), and the share commits it with
`aidlc/`, so the plan and the skeleton reach main together, by pull request on
a protected main, before any team starts.

When the scope records `skeleton: on`, the first DAG Unit is the walking
skeleton. It runs on unscoped main before claims open and needs no merge-back
gate. Claims open once you have approved it. Where the work has code repos of
its own, that is when you share the plan, or at your approval when that comes
later. Where it has none and its code is in the workspace's own repository, it
is once that code is in the branch the work merges into; the share sends it
there with the plan.
With `skeleton: off`, or `Skeleton Stance: off` recorded in the work's state,
dependency-ready Units open immediately. When the team's practices answer
whether to build a thin end-to-end slice first, that answer is read at the
first step after **Several teams or people** is chosen, before the plan is shared. While your answer is recorded but the shared plan
still holds every Unit behind the first, the board says so once, with the
share that fixes it.

On the claim flow, Units are taken from the plan on the shared
remote. Once claims are open (at once with the skeleton off, once the walking
skeleton is approved with it on) and the repository has a remote, the step that
would start a Unit on main asks once whether to share the plan,
before each Unit this session would build:

- **Share by direct push** runs `aidlc unit share`: it commits what git
  shows changed here (the question names how many files and, by name as
  changed, new or deleted, up to ten outside `aidlc/`, past ten those nearest
  the project's top, with how many more; `git status` shows the rest before you
  share; ignored files and AI-DLC's own part of `.gitignore`, `.gitattributes`,
  `AGENTS.md` and `opencode.json` stay out)
  and pushes the integration branch with a plain push, never forced. This
  checkout then shows the board instead of building Units. A push the remote
  refuses because it has commits this clone lacks keeps the commit, says why,
  and the question comes back: pull main, then share. When main takes no direct
  push (a host's rule), the share says so in the host's words and offers once
  to put the plan on its own branch (below).
- **Share by pull request** runs `aidlc unit share --branch`: it commits the
  same way, puts that commit on a branch of its own, `aidlc-plan-<work>`, and
  pushes that branch, never main, passing on the host's own link to open the
  pull request. Your checkout goes onto that branch and main stays as it was.
- **Build them here for now** builds that Unit in this session; the question
  comes back before the next Unit.

The way your team works comes first, marked Recommended: **Share by pull
request**, unless your Way of Working says `- **Changes reach main**: by direct
push`; then **Share by direct push**. Practices Discovery writes that line
into `team.md` when you say how your changes reach the branch (`by merge
request` counts as a pull request); it is about the branch on the Integration
branch line, whatever that is called. With no such line anywhere a pull request
is the default, also in a project set up before the line existed; on a git host
with no pull requests, add `- **Changes reach main**: by direct push` to
`team.md`. A line naming a way of your own marks neither choice. When the pull
request comes first, the question itself says it would push the plan on its own
branch for a pull request.

Typed, the same step is `/aidlc unit share`, which names what it committed
once it has pushed, or your own commit and `git push origin main`.

With `Home Location` recorded, the step after **Several teams or people** is
chosen asks once whether to share the plan, naming the code repository it goes to
and each Unit's repositories: **Share the plan** runs `aidlc unit share
--plan`, which puts the plan in that repository as a ref of its own, one push
with your own git; nothing is added to a branch or to your files, and nothing
is committed here. **Not now** leaves it until you say you want it shared;
until then nobody can take a Unit, and the board shows each Unit not built
here as waiting because the plan is not shared yet. To
put it in another repository everyone who takes a Unit can read, say so: the share takes
`--repo <name or address>`, and once the plan is shared it moves the plan
there, leaving a note in the old repository that says where it went (its
earlier versions stay readable in both). AI-DLC sends no notice of the share, so tell
whoever will take a Unit; anyone whose workspace has no clone of that repository needs
the address the share gives. When the repository does not answer or refuses
the push, the share says so in git's words and writes nothing, and the
question is not put again; ask again when it can be reached. A Unit you add to
the plan after sharing it is not in the shared plan until you share again, so
the question comes back once, naming it. Until
you answer it, the board asks whether whoever builds a Unit approves it after every
stage, as it does by default, or once at the end of each Unit. Whoever takes a
Unit needs AI-DLC 2.12 or newer on their computer. On an older one, asking which
Units they can take is answered once with the question whether to update AI-DLC
now and carry on; AI-DLC itself asks them to update only once your records under
`aidlc/` are on main (commit and push them, as `aidlc doctor` says).

Claims open by dependency batch. "Delivery planning is complete" does not mean
every Unit is claimable; a Unit remains blocked until every `depends_on` row is
merged.

---

## Teams on the workspace's own repo

For team work that started before AI-DLC recorded `Home Location`, and for
work whose code is the workspace's own repository on one machine with no
remote, the integration lead works from
unscoped main and each delivery team works from a checkout stamped to one
claimed Unit. A claimed checkout runs that Unit's exact Construction chain,
stages 3.1 through 3.5, in graph order, and main pins, gates and lands each
candidate. Main never reruns those stages after merge because the team's keyed
receipts arrive with its audit shard. The teams share one git namespace, or
sibling worktrees share one local ref database.

### Roles and topologies

| Role | Responsibility |
|------|----------------|
| **Integration lead** | Drives Inception and any required walking skeleton on main, monitors claims, pins completed candidates, presents merge gates, and lands approved Units |
| **Unit team** | Claims one dependency-ready Unit, runs its scoped 3.1-3.5 chain, commits the artifacts/receipts/source, and publishes the candidate |
| **Review group** | Answers the Unit's selected team gates and the main-side pinned merge gate |

Two topologies use the same commands and evidence:

Command examples use the harness-neutral public grammar. Run them through the
installed harness's `/aidlc` command surface or its packaged `aidlc`
dispatcher; no example assumes a `.claude/`, `.kiro/`, or `.codex/` tool path.

#### Clone per team

Each team clones the shared remote. Claim coordination and candidate publication
use `refs/heads/claim/<intent-id8>/<unit>`.

```bash
git clone <shared-remote> payments-team
cd payments-team
git fetch --all
aidlc unit claim payments --team "Payments team"
```

#### Sibling worktrees

One repository creates sibling worktrees. Claims use the shared local branch
namespace through atomic `git update-ref` only when no remote is configured. If
`origin` exists, sibling worktrees use the same remote-backed claims as separate
clones. This topology is useful for one machine and deterministic tests; remove
the remote only when the whole exercise is intentionally local/offline.

Bolt directories and branches use `bolt-<id8>_<slug>`, where `<id8>` is the
selected intent's registry UUID suffix, also used by Unit claims at
`refs/heads/claim/<id8>/<unit>`. Parallel intents can therefore use the same Unit
slug in one checkout or across worktrees of one clone without colliding
([#1252](https://github.com/awslabs/aidlc-workflows/issues/1252)). See
[Bolt identity](../../core/knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity)
for naming and legacy compatibility. Use the path returned by `create`; this
example assumes intent identity `7c31e9a0`.

```bash
# From unscoped main:
# Optional local-only mode: git remote remove origin
aidlc engine worktree create --slug payments --base main
cd .aidlc/worktrees/bolt-7c31e9a0_payments
aidlc unit claim payments --team "Payments team"
```

Run the same scoped build and `publish` commands below from that worktree. After
main lands and pushes the candidate, return to main and discard the completed
local worktree with `aidlc engine worktree discard --slug payments`. On a Bun-based
copy install, run `bun .claude/tools/aidlc-worktree.ts create` and `discard` with
the same flags instead, substituting your harness directory for `.claude`.
Discard sets aside tracked files, non-ignored untracked files, and reviewed
source refs before removing the checkout and branch. To inspect that work later,
run `aidlc engine worktree restore --slug payments`; it creates an isolated
checkout under `.aidlc/restored/` without touching a new live `bolt-7c31e9a0_payments`.
Add `--parked <stamp>` for one saved attempt or bare `--raw` to bypass checkout
conversions. Ignored untracked files are not saved, and `eol/text=auto`
normalization during saving cannot be reversed by restore.

To remove the recovery refs, use `aidlc engine worktree purge --slug payments`,
optionally with `--parked <stamp>` for one attempt or `--older-than <days>` for
attempts strictly older than a nonnegative finite number of days. Age uses the
stamp's UTC timestamp, ignoring its `-N` collision suffix; the two selectors are
mutually exclusive. Purge refuses while a matching restored checkout exists,
including one moved elsewhere. Doctor lists saved attempts informationally with
typed `restore_operation` and `purge_operation` values for the exact slug, stamp,
and repository, followed by `--intent <record-dir-name> --space <space>` to keep
the operation bound to its owning intent even after the active intent changes.
Conductors invoke their `worktree` engine route with each listed
arg exactly as argv, never joined into a shell command. Optional
`restore_command` and `purge_command` are safe human display text; rendering
failures omit the corresponding command and supply `restore_command_error` or
`purge_command_error` while keeping the operation. If only reviewed source refs
remained to save, the attempt is `evidence-only` with `parked_commit: "-"`: no
files can be restored, abort omits `restore_operation`, `restore_hint`,
`restore_hint_error`, and `parked_excludes`, and doctor offers only the purge
operation and its command-or-error fields. See [getting the files back](15-troubleshooting.md#a-bolt-attempt-was-set-aside-getting-the-files-back)
for the recovery walkthrough and [CLI Commands](12-cli-commands.md#aidlc-engine-worktree-purge-remove-recovery-refs)
for the flags.

Creation refuses an intent without a registry UUID; adopt or re-create that
intent before Construction. Cleanup also refuses when the Bolt branch is
checked out at another worktree path and names that owner instead of deleting
its branch or retained/parked refs. Pre-upgrade legacy `bolt-<slug>` Bolts can
merge, discard, and purge to completion only with matching intent provenance;
new Bolts never use that shape. `doctor` reports both shapes.

Normal scoped `next`, lifecycle, review, and gate work is offline-first. Network
access is confined to explicit claim, share, publish, status, pin, and merge-ref
verification operations, and to the board on a checkout that holds no Unit
claim: each `/aidlc` there in team mode fetches the teams' claim refs, and only
those, from the shared remote (it waits up to five seconds for an answer, up to
thirty on a computer where that remote has lately been slow or silent, and never
asks you to sign in; when no answer comes in that time, the board says once that
it shows what this clone last saw).

### Claim, build, and publish

#### 1. Claim

In a team's own clone of the shared remote, `/aidlc` offers the Units open to
take, once for each set of open Units: "2 Units are open to take:
payments and refunds; billing is with Billing team. Take one? I'd label your
team "Alice"; say another name to use it instead." Each
choice says what waits on that Unit ("invoicing waits on it"). Picking one
claims it for your team under that label, your git user name, or under the name
you give with your pick; **Not now** shows the board. A clone
that ran the work itself (the lead's own checkout) is not asked. The
participant marker still marks a clone for the picker by hand
(`aidlc unit participate`), and a claim can be typed directly:

```bash
aidlc unit claim payments --team "Payments team"
```

Exactly one concurrent claimant wins. The command stamps the checkout with
space, intent, Unit, generation, nonce, and gate rhythm. A checkout whose own
audit shard is already on main (the lead's own checkout, or a copy of it) keeps
the Unit's evidence in a new shard of the claim's own, so it publishes and pins
like a fresh clone.

To hand the same attempt to a teammate on another machine, push the claim ref.
The teammate fetches and checks out the exact local `claim/<intent-id8>/<unit>`
branch, then runs:

```bash
aidlc unit adopt payments
```

Adoption verifies the checked-out payload against the live ref and keeps the
claim's bound audit shard, so the teammate can resume and publish without
creating a successor attempt.

#### 2. Build

Run `/aidlc` in the claimed checkout. The engine routes only the stamped Unit:

1. Functional Design (3.1)
2. NFR Requirements (3.2)
3. NFR Design (3.3)
4. Infrastructure Design (3.4)
5. Code Generation (3.5)

Code Generation normally waits for your approval of the Unit's code plan, and can build it without asking when [plan approval](13-customization.md#plan-approval) is off.

You can ask for changes to the step your Unit is on, even if you paused it. Other Units keep their work.

Gate rhythm controls the team review points:

- `per-stage`: one gate after each settled `(stage, Unit)`;
- `unit-end`: one team completion gate after 3.5;
- both rhythms still add one pinned merge gate on main.

When the Unit is complete and approved, `/aidlc` asks once whether to commit it
and publish it for review on main. **Commit and publish** runs
`aidlc unit publish payments --commit`, which commits the Unit's own work (every
tracked change, the record under `aidlc/` and the new files its source manifest
lists; the question names how many files and, by name as changed, new or
deleted, up to ten, as the share question does) and then publishes. Other new files, such as AI-DLC's own install
or an unignored `node_modules`, stay on disk uncommitted, and the publish says
once how many it left out; say which you want in and it publishes again with
them (`--include <path>`). **Not now** leaves it, and the step then says it is
not published yet, so asking for it later publishes it. Publication requires a clean tracked checkout;
AI-DLC's own part of `.gitignore`, `.gitattributes`, `AGENTS.md` and
`opencode.json`, which it writes when a session starts in a fresh clone, does not count. By hand:

```bash
git add -A
git commit -m "Complete payments Unit"
aidlc unit publish payments
```

`publish` creates a candidate commit whose tree is the team's committed work and
whose parents bind both the claim history and the implementation history. It
CAS-updates the claim ref. Publication is not integration. The candidate carries
the claim's audit shard with the rows pin accepts and the review records its
receipts name (AI-DLC keeps those out of commits), and every other audit shard
and the stages' shared diaries as main has them; what is left out stays in the
checkout's own history, and publish says how many rows. A change to any other
record outside the Unit's `construction/<unit>/` folder (an Inception artifact
such as `contract-summary.md`) is published too, but pin will refuse it, so
publish names the file: take it out of the branch, make the change on main,
and publish again. Pin and land refuse it too, and say to do that in the
checkout where the Unit is claimed.

### Pin, gate, and land

All merge commands run from unscoped main, or from any checkout of the project
that holds no Unit claim.

#### 1. Pin the candidate

On such a checkout `/aidlc` reads the teams' claims from the shared remote
(above), so when a team has published its Unit the next `/aidlc` asks, once for
each published commit: "payments is ready from Payments team: review and merge
it?" **Review and merge payments** runs `aidlc unit pin payments`, which fetches
what it needs itself; the merge gate below follows in the same turn. **Not
now** leaves a line on the board. Typed:

```bash
aidlc unit pin payments
```

Pinning records one exact candidate OID and attempt generation. Evidence is read
with git object plumbing, not by merging or creating a worktree:

- required Unit artifacts;
- `UNIT_COMPLETED` receipts for active stages;
- team gate approvals at the claim rhythm;
- each required review's `READY` verdict, or the team's approval of the stage
  after a review that stayed `NOT-READY`, with its open points left open,
  accepted or set aside as not applying (an approval that asked for a point to
  be fixed, or said a fixed one is not, waits for the next review). The
  evidence's `reviewers_ready` holds only stages approved with nothing open;
  `reviewers_approved_over_concerns` names every stage approved with a finding
  open, under either verdict, with each finding's id, severity and what the
  approval recorded for it;
- for a Unit that ran Code Generation, the plan fingerprint and either its
  approval or the record that it was built with plan approval off, a
  `unit-test-instructions.md` that is not blank, and a Testing Contract in the
  plan that still matches the project's current one;
- the candidate state row;
- the transportable team audit shard;
- a merge with main that leaves no file in conflict, tried with
  `git merge-tree` (no checkout or index moves); a conflict is refused before
  the merge question, with the files and the Unit owner's next step (push main
  first when a landing here is not on origin yet: merging origin/main would
  bring the owner nothing).

**Trust model.** The claim-bound team shard may carry that team's own
attempt-keyed `UNIT_COMPLETED`, team-gate, reviewer, and plan approval
(`PLAN_APPROVAL_RECORDED`, `PLAN_APPROVAL_SKIPPED`) receipts. Those rows are
team assertions: pin re-verifies required artifacts and fingerprints, and the
human reviews the remaining trust at the pinned merge gate. A team shard may
never carry `HUMAN_TURN`, `MERGE_DISPATCH_*`, `UNIT_MERGED`, a unit-merge gate,
another Unit's receipt, or another/new audit shard. A claimed checkout writes
only the rows pin accepts to the claim's shard; everything else it records
(sessions, turns, answers) stays in its local record under the intent record's
`.aidlc-engine/audit/`, out of every commit, so the claimant's pull after the
landing keeps every row. Pin and land also refuse
workflow-record changes outside the claimed Unit subtree. Product-source paths
outside the Unit's record tree remain visible in the gate evidence for human
overlap judgment, and so does a rule the team kept while working the Unit (the
space's `memory/project.md` or `memory/team.md`), which lands on main with the
Unit. Like any shared file, a rules file main changed since the claim (another
Unit's kept rule landed first) stops the land: rebase onto main, publish again,
and pin again.

If the claim is released/re-claimed, or the ref moves after pinning, the gate
and landing commands refuse. Run `pin` again and review the new OID explicitly.
If the registry cannot be reached, gate and land fail closed because they
cannot prove the pin was not tombstoned.

#### 2. Present the merge gate

Pin's output carries the merge gate (`merge_gate`): the question, its strategy
and target, and the command that records each answer. The agent asks it in the
pin's own turn, once. A pinned Unit lands with a regular merge (strategy
`merge`) into the integration branch pin fetched, so the reviewed OID is a
direct parent; that is not put to the person as a choice, and the team's merge
default (squash in the shipped `org.md`) holds for every other merge. The
person's reply after the pin is the answer the gate records.

The integration lead presents the evidence summary and pinned OID to the human,
then records their answer: their reply goes in the file pin's gate commands name,
written with the agent's file tool so no shell reads it, and the gate reads it
from there:

```bash
aidlc unit gate payments \
  --decision approve \
  --request-file aidlc/.aidlc-engine/request-text/gate-payments.txt
```

An approval's output names the land command, run in the same turn with no
further question. A rejection keeps the candidate unmerged. A candidate carrying
`Merge-Held: true` is refused until the team resolves the HOLD-MERGE sequence,
publishes again, and main re-pins.

#### 3. Land

```bash
aidlc unit land payments --target main
```

Landing is ordered and resumable:

1. **Git content first.** Re-fetch the integration branch and verify that the
   approved Unit's entry in the Unit DAG, its kind, the active stage columns,
   and the evidence are still current, then merge the pinned OID. Contract
   drift refuses before mutation and requires rebase, republish, re-pin, and a
   new merge gate. Main's
   `aidlc-state.md`, runtime graph, cursors, and engine markers are retained; the team's new
   audit shard and per-Unit artifacts/source land. Pin already refused a
   conflict with main as it stood; real source conflicts with a Unit landed
   since abort back to a clean checkout and list the files. A clean automatic merge of a
   shared file is also refused when its result differs from the pinned candidate;
   rebase and republish. No Unit row has been folded. A Unit lands only after
   every Unit it depends on has landed.
2. **State fold.** Under the per-intent lock, derive the candidate's transported
   receipts, write the merged Unit row while preserving main's singletons and
   other rows, then emit `UNIT_MERGED`.
3. **Audit/finalize.** Commit the main state and merge lifecycle rows, then mark
   the local transaction complete.

Once the checkout that claimed the Unit pulls the landed main, it is no longer
held to that Unit: its record shows the Unit merged and its history holds the
merged claim, so `/aidlc`, pin and a next claim work there as on main.

The steps can be driven separately for recovery:

```bash
aidlc unit land payments --step git
aidlc unit land payments --step state
aidlc unit land payments --step audit
```

Each step is idempotent. `merge-status` shows the local transaction:

```bash
aidlc unit merge-status payments
```

Other teams and future claim checks observe the new integration state once the
landed target branch is pushed. When the remote does not have the landed commit
yet, the land's output names the next step, and that step asks once: "Push main
to origin now so everyone else sees payments landed?" **Push main** runs
`aidlc unit share` (a plain push); **Not now** leaves a line on the board. By
hand:

```bash
git push origin main
```

Dependents become claimable from the merged row. After the last row merges,
the per-Unit block settles and main routes Build and Test (3.7), then CI
Pipeline (3.8), exactly as solo Construction does. Main can also move on to
Build and Test before then, typed (`/aidlc --stage build-and-test`) or asked
in plain words. The Units are still the teams' to build, whether or not someone
has taken one yet, so moving on keeps them: the move says once which Units are
still to come and who has each ("Still open on main, and landing as they
finish: gamma (team-g); beta, not taken yet."), and each Unit still comes to
you for review and joins main when its team finishes it. Once every Unit is
in, status counts the Unit stages as done. If you build the Units yourself and
leave some unbuilt, the work can finish while status still lists them; going
back to the first Unit stage (for example `/aidlc --stage functional-design`)
picks them up here, and the Units you already finished go through that stage
again. Once someone has
taken a Unit, a redo of a Unit stage for every Unit on main ("redo the functional
design") reopens it only for the Units main itself is building and says which it
left and why ("Redoing Functional Design for unit beta. alpha is finished and
gamma is built by team-g, so they are not redone here."); with none, nothing
changes and the line says so. A team's finished Unit keeps its approvals.

### Dispatcher, status, and health checks

On unscoped main, `/aidlc` is a turn-terminal dispatcher while team fan-out is
active. It renders one deterministic board verbatim:

- Unit Progress, including owner, per-stage/gate cells, and merged state;
- the local claim scan with owner, attempt generation, and **observed ref
  activity** (git refs carry no push timestamps);
- pinned candidates awaiting a merge gate or landing recovery;
- claimable Units and dependency-blocked Units.

Run `/aidlc --status` from main or any scoped checkout for the same board as a
read-only snapshot. It performs no fetch and writes no state, cache, or audit
row. Explicit space/intent selectors keep the status header, Unit DAG, claims,
and merge journals on one identity. The board names the next claim, gate, or
`aidlc unit land` recovery command, each Unit a team published that waits for
review there, and a landing the remote does not have yet. A participant with no currently claimable
Unit receives this terminal board instead of falling into main's solo walk.
Released claim history alone does not keep fan-out active: when no live claim
and no incomplete merge transaction remains, main resumes the normal
Construction walk.

When a fresh clone has several intents and no active-intent cursor, the picker
annotates a mixed team workspace with statuses such as `built by teams, 2 Units
open to take` and `paused at Code Generation`. Finished intents are left out
of the picker in every workspace, because they have nothing left to carry on;
`/aidlc intent list` still shows them. Every other piece of work is listed with
where it stands (`at Requirements Analysis`). A bare `/aidlc` or `/aidlc --resume` there always asks; it
never answers that there is no work.

`/aidlc --doctor` adds local-only claim reconciliation:

- a released/superseded attempt whose checkout stamp still lingers is a
  fix-required stale-stamp finding;
- a live claim with a known observation timestamp but no observed ref movement
  for 24 hours is an anomaly; release remains an explicit human decision;
- a pre-upgrade cache with no observation timestamp receives a baseline
  advisory rather than a false inactivity finding;
- claim refs whose intent id no longer exists locally are orphan findings.

Doctor never fetches or releases a claim.

### Release, salvage, and resume

If a team cannot finish, the integration lead releases the claim from unscoped
main:

```bash
aidlc unit release payments
```

Release publishes a generation-bumping tombstone. Old receipts remain history
but cannot authorize a successor or merge. Preserve useful source/artifacts by
cherry-picking or copying them into the successor's newly claimed checkout.

One narrow race has an explicit recovery. If the reviewed merge commit already
landed locally (`land --step git`) and that exact attempt was then released,
inspect the landed commit and record a human acknowledgment before folding:

```bash
aidlc unit land payments --accept-released-attempt \
  --user-input "I inspected the landed commit and accept completing this tombstoned attempt"
```

This is accepted only for the immediate tombstone whose predecessor is the
pinned OID, before state folding, and never for a successor claim. The journal
and main audit record the tombstone and acknowledgment.

After a prior release/re-claim, an intentional second release binds to the
current nonce:

```bash
aidlc unit status
aidlc unit release payments --expect-nonce <nonce>
```

A claimed checkout resumes from its local stamp and disk evidence without
network access. A fresh teammate checkout must use `aidlc unit adopt <unit>`
once on the exact claim branch. Pull/fetch before claiming, adopting,
publishing, or pinning; ordinary scoped `/aidlc` resume does not need the
registry.

---

## Teams across repos

For team work on a remote, whatever repository its code is in (code repos of
its own, or the workspace's own repository), choosing **Several teams or people** records
`Home Location`, and whoever takes a Unit builds it as a piece of work of its own.
Each of them needs to reach the lead's project's repository with their own login.

Each repo's Units start from, and are merged back into, one branch: the one your
team named for that repo (its line in team.md), else the repo's default branch.
The share question names them ("Work on the Units starts from the main branch in
checkout and the develop branch in billing, and is merged back into the same
branch; tell me if one of them should be a different branch."); name another and
AI-DLC writes it in your team.md. Everyone who takes a Unit starts from that
branch, whatever their own clone's default is, and a Unit counts as merged once
it is in that branch. When code you have in a repo has not reached that branch
yet (commits not pushed or merged, or changes not committed), the share question
says so, and your board says it while a Unit there is left to take.

Before Build and Test at the lead's project, when this checkout does not have
every merged Unit yet (on the workspace's own repository, your main is behind
its remote by their merges), AI-DLC asks once: "Every Unit is merged, and your
main does not have refunds and reporting yet. Bring it up to date with
origin/main first, so Build and Test runs on the merged code?" **Bring main up
to date** runs `aidlc unit catch-up`, which moves each repo's branch forward to
its remote's, a fast-forward only, after trying the move in a copy of the
index, so nothing of yours changes; when git cannot move it (a file of yours in
the way), the line says so in git's words and nothing changes. **Run Build and
Test on what is here** starts the stage as it is, and says once what it
lacks.

When the lead moves the work on past the Unit stages while the teams are still
building, each Unit merged after that is recorded at the lead's next step ("refunds
is merged in the repo. Written on the plan."), as it is during the Unit stages,
and Build and Test runs on what is here, saying once what it lacks; the question
above comes once every Unit is done. With the lead's sign-off on, while a stage
is left the step that records a merge asks for it once ("refunds came back from
bea: the repo merged. Sign it off?"), or, while a stage waits for its approval,
the step after that approval; after **Not now** the work goes on, and the move
and the work's end say "refunds waits for your sign-off." until the lead signs it
off. A merge after the work's last stage is not asked about: the work's end says
it waits, and the lead signs it off in their own words. In a clone that
does not lead the work, nothing is recorded.

### The three layouts

- **One workspace for everyone.** Each team member clones the lead's
  workspace. The Units are offered there, and each team's build lives in its
  own space (`aidlc/spaces/<team>/`) of the same repository.
- **A workspace per team.** A team makes its own workspace repository, from the
  lead's (the lead's record comes along, read only, and is never offered to
  carry on) or with nothing of the lead's in it, where a team member says once
  where the lead's project is
  ([Take a Unit by the lead's address](#take-a-unit-by-the-leads-address)). Its
  Units are reached at the lead's project's address.
- **A personal copy.** One person clones their own copy; it works as one of
  the two above, by where its `origin` points.

The
code repos can live anywhere on disk: `repos.json` gives each one's path, and
one person's `repos.local.json` their own
([Declaring the repo set](03-spaces-and-intents.md#declaring-the-repo-set-optional-manifest)).

**Trying teams on one machine.** Use one clone for each teammate, and give each
clone its own git name and email: in that clone, run
`git config user.name "<name>"` and `git config user.email "<email>"` (without
`--global`, which sets them for every clone on the machine). That is how AI-DLC
knows who took a Unit: by the git name, or the git email, of the clone it was
taken in. Two clones with the same name and email are one person to AI-DLC, so a
Unit taken in one shows in the other as yours, not a teammate's. Worktrees of
one clone share its name and email, so give each teammate a clone of their own.

### Take a Unit as your team's own work

When the lead's project records `Home Location`, each team builds its Unit as a piece of
work of its own, in its own workspace and under its own rules. In a clone of
the lead's workspace, `/aidlc` with no work of their own selected there offers
the Units they can take, from what the workspace already has (the lead's plan
and the claims git last brought in). In a workspace of their own, `/aidlc`
waits for what to build; they ask which Units they can take, and the same
offer comes (first the plan's address, where the workspace has no clone of the
repository the plan is shared in). Where the lead has
practices they agreed (their `team.md`) or project rules of their own (their
`project.md`) beyond the template's notes, the same question says so once: each
**Start <unit>** follows the lead's practices too (or project rules, or
both, named by their headings in its detail), the recommended way, which loads
each of those files where it is, read only, just before the team's own file of
the same name, so the team's are on top. One more choice takes a Unit under the
team's own rules only: **Start <unit> under your team's own rules only** when
one Unit is offered, else **Start one under your team's own rules only**, which
asks which Unit. A Unit built in the lead's own space (the space the lead's work
is in, when you have chosen no space of your own) follows that space's rules as
its own: the question then says nothing of the lead's rules and has no such
choice. In a clone where the team's own build is finished or pushed, its
`/aidlc` puts the Units it can start, once in a chat, never "everything is done"
or a new piece of work. Over a pushed build, or one whose push was put off, a new
chat's first words are read first: words that name a Unit (redo it, take
another, ask about one) act on it at once, and words that ask what is left get
the Units it can start. At the lead's
project, the learnings question's first choice
reads **Yes, for this project, and offered to whoever takes a Unit**.
Taking a Unit needs AI-DLC 2.12 or newer on your computer; with an older one,
AI-DLC asks once whether to update it now and carry on.

- **A clone of the lead's own workspace**: the lead's work is here too, and its
  Units are offered to take. **Carry on <work> here, as the lead** is offered
  only in the checkout that made the plan (or a copy of that folder, or a
  worktree of it), once in a chat when nothing is ready to take; a teammate's
  clone never offers it, whatever its git name, and hears where things stand. A clone whose copy of
  the lead's record is from before the lead chose teams (that answer not yet in
  the branch it pulled) looks once, quietly, where the lead's share puts the
  plan when the lead names no other repository for it, and offers its Units
  when it is there; otherwise it asks whether to carry the work on, as for
  work one person builds. A clone with no AI-DLC work recorded in it at all
  (made before the lead's record reached its branch) looks the same way, once
  and quietly, at its own repository, and offers the Units of an open plan there. Even with the lead's
  work picked there, the lead's own questions (a sign-off, a builder's proposed
  change) are not put in such a clone, and the lead's own words given there
  (a sign-off, a Unit freed, the sign-off setting and the rest) are written only
  after the person says, once, that they lead the work from there; building a
  Unit there is a take. The lead in a fresh clone
  on another machine says so in their own words, and AI-DLC records it there
  (`unit lead-here`); from then on that checkout gets the lead's questions, until they say they do not lead it
  there (`unit lead-here --off`).
- **A team's own workspace made from the lead's** (its `origin` is the team's
  repository): the lead's work that git copied in stays the lead's, read only,
  and is never offered to carry on. Its Units are, and taking one reaches the
  home by the address `Home Location` records, with your own login and hooks.
  No remote is added.
- **A personal copy** works as one of the two, by where its `origin` points.

A take builds the Unit in the space you are working in: your team's space
(made once with `/aidlc space-create <team>`, then `/aidlc space <team>`), or the
default space (in a fresh clone whose work is all in one other space, that
space); a space you ask for by name at the take is made then. Every Unit nobody has
taken is offered, once each. A Unit that waits on another is listed as waiting
until that Unit is done at the lead's project, and a Unit already being built is
listed with who took it and where (a build in a default space by who took it
alone), or as being built at the lead's project. AI-DLC reads the lead's project's claims as the
lead's project has them now, once per chat, at each look while nothing is ready, and
again at your next message when a look could not read them, so nobody has to fetch.

Picking one runs `aidlc unit take <unit> --plan <work id> --from <address>`, the
address of the code repository the plan is shared in. Its claim there is the take: the first take wins, and anyone after it is told who
has it ("refunds is already taken: bea builds it in the pay space."). Then it
starts the Unit's build: a new piece of work in the space you are in, named after the Unit, running the Unit's planned Construction stages
from a copy of what the lead approved. The copy is what the lead's Ideation
and Inception stages wrote (the mockups and the Unit plan among them), at the
paths the lead's project holds them, listed with their fingerprints in
`approved-inputs.md`; the lead's Reverse Engineering and Practices Discovery
notes stay theirs. A file the lead changed after its stage was approved goes as
the lead changed it, and the take says so ("from what the lead approved, with
the requirements as the lead changed them since"): its stage gets no approval
time in `approved-inputs.md`, and at that share the lead hears that anyone
already building keeps the version they have until the lead tells AI-DLC to send
it to them. The take also says who last changed the plan and
when, by the name git gives that change (`ana last changed the plan on 9 Dec.`,
where ana is the lead), and names any check the plan has off that you normally
have on, such as plan approval, and that you can turn it back on
(`/aidlc --plan-approval on`, or say so in the chat). A check that a strict
Guard Policy in your team's rules keeps on is not named: it stays on. A check you
turned off yourself for your next work is not named either. A build keeps the record its take wrote. The build records the lead's repos, cloned here or not
yet. The lead's Inception shows as done there and does not run again, and its
approvals stay the lead's. Your team approves its Unit the way the lead's
work does: after every stage, or once at its end.

- Taking a Unit you took before, from any clone of your workspace and on any
  computer (by your git `user.name`, or the email of the commit that made your
  take), carries its build on (**Carry on <unit>**), with whether it was last
  worked on this computer or another. Someone else's build is listed as being
  built, by whom and where, and never offered; when you ask for it in your own
  words it is carried on, and the take says once whose build it is. A pushed
  build is listed as waiting for its merge, and as merged once every one of its
  repos has it (the lead's project records the merge at its next look). One the
  lead turns down or sends back from the lead's Build and Test is offered again,
  with those words, to the one who took it.
- A
  clone's own remote stands in for the lead's project only while it lists the
  same claims, or while the lead's project does not answer; a claim written
  through it that the lead's project then does not show (a copy of the lead's
  repository that is not the lead's project) is said as being on that remote. A clone that fetches
  from the lead's project and pushes to your team's own repo takes there while
  the lead's project does not answer, on the lead's plan as the clone last
  fetched it, and one line says the lead's project did not answer and where the
  take is. When neither the lead's project nor that remote (or that push
  address) answers, one line says so and nothing is taken or sent. Once the
  lead's project records your Unit merged, the look that first brings that news
  says once "Your <unit> is merged."; status lists it as merged among your own
  builds. Once the plan is closed, a bare `/aidlc` in your Unit's build tells you
  when there is nothing left to take, with "Your <unit> is merged." once in each
  chat.
- A lead's project you can read but not push to, with nowhere else to push: the
  take goes on and the build starts, and one line, said once, gives git's reason
  and says your take is not written there, so someone else could still take the
  Unit, until a push goes through; AI-DLC records it there then, with nothing more said. A take someone else's claim beat there is
  said once, and your build stays for you to agree who carries it on. An early
  start waits for that: it says git's reason and the way on, ask the lead for
  push access to it, then take the Unit again.
- The lead's project out of reach at its recorded address, before any Unit is
  taken, while your clone's own remote holds the lead's plan (the same repo by
  another spelling, ssh beside the lead's https): the first take is recorded at
  your clone's remote, and says so once.
- A repo the lead's work records that your workspace has no checkout of is
  said once, with where to clone it or how to give its path in
  `aidlc/repos.local.json`. When `repos.json` has its address, the build's first step
  asks instead, once: "billing is not at /home/you/src/billing yet, where repos.json puts
  it. Do you want me to clone it there?" On your yes it is cloned there with your own git, and its
  files are nobody's change at the Unit's gates. While your own
  `repos.local.json` cannot be read, the take says what is wrong with it and
  offers no clone, since your copy may be where that file puts it.

Each build keeps its entry in its own record folder (`aidlc-intent.json`), not in
the space's `intents.json`, so two people who take two Units in one space share
no file and their pulls never conflict.

### Take a Unit by the lead's address

A team can keep a workspace repository of its own that holds nothing of the
lead's. A team member says where the lead's project is, once, in their own
words ("the lead's plan is in the shop workspace at
git@example.com:shop/shop-ws.git, take our Unit"), and AI-DLC offers the Units
their team can take there, as a clone of the lead's workspace offers them.
AI-DLC reads the lead's branch with your own login into a git ref of its own:
no folder of the lead's and no remote are added.

- Taking one writes its claim at the lead's project and starts its build in your
  active space (the default space, unless you switched).
- Nobody says the address again: each later step reads the lead's project from
  the build, and once your Unit is pushed or done, `/aidlc` or "what's ours to
  build?" offers your team's next Unit there. A teammate's clone of your
  workspace carries the build on the same way.
- A repo the Unit needs that your workspace does not list yet is offered from
  the lead's repo list, with its address: "billing is not here yet; the lead's
  list has it at <address>. Do you want me to clone it here?" On your yes it is
  cloned and added to your workspace's own list.
- Following the lead's rules too reads the lead's practices and project
  rules where they are, in the lead's project, before your team's own; nothing
  is copied into your space's `memory/`, and a change the lead pushes applies
  once AI-DLC next looks at the lead's project (in a new chat, or at your
  build's next stage). On Kiro CLI (V2), whose specialists get rules only from
  what they preload and their brief, AI-DLC writes them as read into a
  git-ignored file of your build's record for the specialists' briefs to name,
  and says so once when it cannot. When they
  cannot be read (the lead's project cannot be reached on a first look), the
  step goes on under your team's own rules and says so once.
- In a clone of the lead's own workspace, saying the address changes nothing:
  the Units are read from what is here.

### Push your Unit, and merge it your way

When your Unit's last stage is approved, AI-DLC offers the push: "Refunds is
built and you approved it. It changed checkout-api and billing. Commit its
changes on branch refunds in each and push them, with the commit message below?",
followed by the message. The agent drafts it first in the style the repos' own
commits follow (their recent commits, a commitlint config or a contributing
guide), or leaves `<unit>: <work>` when that fits; say the message you want and
your words replace it whole, a ticket key and a `Signed-off-by:` line too.
**Push** runs `aidlc unit push` with that message. In each repo it puts you on a branch named after the Unit,
as your own hands would: started from the shared integration branch, fetched,
when your working tree allows, else from where you are (and the line names any
of your unpushed commits that come along). Then it commits exactly the files the
Unit's Code Generation recorded writing (its `source-manifest.json`) with your
own git, so your hooks, signing and identity run as usual; in a file you had
changed yourself, only the Unit's change is committed. If you committed one of
the Unit's files yourself and haven't pushed that commit yet, the push puts your
version of the file on the Unit's branch, and your own commit stays where it is.
Your other uncommitted work comes along uncommitted and is never committed. Every repo is committed
before the first push, so a hook that stops one pushes nothing. Each repo's push
goes to the remote git would push it to; with several remotes and none set, the
offer names each. The line says where you are and the way back ("You're on
that branch now in checkout-api and billing, and you can switch back to main any time."). What
your host prints about your branch after the push, with a link in it, such as
GitHub's link to create a pull request or GitLab's to create or view a merge
request, comes with the line, as the host printed it. Where the branch started
from where you are and main had changed one of the Unit's own files, the next
step offers once to bring main in: a merge with your own git, then the push
again (`unit push --merge-main`); a clash is left for you to resolve. Where
the branch on the remote still holds the build pushed before (a redo from the
newer main after a turn-down), the push asks whether to replace it, keeping its
pull request (`unit push --replace`, only over what this computer last pushed
there, never over a commit someone else added), or to push a new branch. Where
your take could not be written because that repository takes no push from you,
and your clone of it has your fork as its one other remote (not set to push
to the plan's repository), the step after the
take offers once to push a branch for the Unit to your fork early, with one
empty commit on it, for a pull request you open yourself (`unit push
--to-fork`); a replace of that branch later is known on this computer only. A
later push from the branch you went back to takes the Unit's files Code
Generation changed there onto its branch as they are; when changes of your own
are in the way, it stops with git's words, nothing moves, and the push is
offered again once they are committed or put aside. A push the host refuses is
said once, in its own words, and nothing retries. When your commit-msg hook or a
host rule on commit messages refuses it, the line also offers once to take the
message to use, and the next push question says the last push did not go
through. The retry commits with your message, or puts it on the commit AI-DLC
made there and could not push (an amend with your own git); a commit of yours
and one a remote already holds are never changed, and the line says where your
message is not on a commit.
**Not now** pushes nothing; the end of the build says once that the Unit is not
pushed yet. A repo the Unit changed that the lead's plan did not list is added
to the build's repos and goes with the push, said once. When the code went but
the lead's project did not take the result, the next step offers to send it again; Not now
there says the Unit's record has no result until you send it, and nothing offers it again.
When a rule of the lead's host refused it, the push says so once, in the host's words,
with what to ask its owner for; until the lead's project takes a push from here again,
each chat hears once at the build's end that the result is not there yet, and you can
ask for the send any time.

Where the Unit's code is in the workspace's own repository (the repo that holds
`aidlc/`), its branch starts from the branch the work merges into as your take
read the plan from (the lead's, on a fork too), fetched, so a clone whose main
is behind, or still on the branch of a Unit merged before, starts fresh; with
commits of your own there that the branch does not have yet, it starts where
you are, and the line names them. Once the code is pushed, AI-DLC's record of
the build goes with it on the same branch as a second commit made with your own
git (when your take is written in the lead's project and the lead's project
does not take the result at the first push, the record waits and goes with the
send that is taken): the build's own folder under `aidlc/spaces/<space>/intents/`, and, in a
space other than the lead's, that space's own files while it is new to git;
never the lead's space, the lead's record or another build's. Its message is "refunds: AI-DLC's record", or your own
message with its first line as it is and "AI-DLC's record of refunds." as the
first paragraph of its body, so a ticket key, a rule on the subject's length or
a sign-off your code commit meets, the record meets too. The line then says "AI-DLC's
notes on the work went with it, in a commit of their own." AI-DLC never pushes the record again to an open pull
request; a later push of the Unit (a redo) carries it as it is then. When your
hook or your host refuses the record, the code stays pushed, the branch stays
where the code's push left it, the line says so once in their words, and the
record is yours to check in. The lead's merge check reads only the Unit's code.
Pull and merge requests from branches made after AI-DLC's `.gitattributes` is
on your default branch show the documents in AI-DLC's notes on the work folded
and leave open, with the code, the work's audit trail, its entry in the list of
work and where it stands (on GitHub, and on GitLab 16.11 or newer), so a
reviewer reads what was approved and decided; a line of yours below AI-DLC's
part in that file wins.

Get it merged in each repo your usual way (a pull request, where your host has
them): a merge commit, a squash or a rebase. The push also sends the result
back on the Unit's claim: in each repo the branch, every head pushed and each
changed file's blob, and the Unit outputs the lead's project's later stages read (Code
Generation's summary and test instructions). A review fix pushed later through
AI-DLC goes back the same way. One you push by hand does not go back with the
push: AI-DLC reads it from the Unit's branch the next time it looks there, or
from the merge where the merge still shows it.

At the lead's project, while teams build, AI-DLC fetches the work's claims from the
lead's project's remote once per chat, after your messages while a team is building
or a Unit waits for someone to take it,
and at each step that shows or acts on them, and
checks every pushed Unit's repos against their integration branch, with the
lead's own login and never a password prompt, then shows the board (when a
remote cannot be reached, one line says the board may be behind, and your next message
looks again):

```text
Units of checkout-revamp:
- refunds, payments space: built by bea, checkout-api merged, billing not merged yet (1 of 2 merged)
- checkout-ui, web space: building since 14 Nov, taken by sam
- reporting: waiting for refunds
```

Each take's row names the space its build is in (a take in a default space has
no space named), and a pushed or done one says who built it. A take not pushed
yet says the day it was taken, from its record's own commit, so a take that has
gone quiet is plain to see.

A Unit the lead's project builds itself reads where its Unit Progress has it:
done once it is through its gate, the stage it is at, waiting for your
approval while its gate is open, or not started yet. The shared plan shows it
done from the moment you share the plan, or from your approval when that comes
later (where it wrote code in the workspace's own repository, once that code is
in the branch the work merges into), and the Units waiting on it open for the
teams then. If the plan's
repository cannot be reached or refuses the change, or after a run of one stage
on its own, its row says so as a team's merge does ("not recorded yet: ...")
and the Units waiting on it read "waiting for refunds". A look at the board on its
own (`/aidlc team-board`) records nothing: a Unit whose repos it sees merged reads
"not recorded yet", and the next step at the lead's project records it and opens
the Units waiting on it; with no Unit of its own to build, that step starts
nothing. While the lead's project builds nothing, `/aidlc --status` says so: its
Status reads "Waiting on the Units below", and it names no agent or next stage.
Its Current Stage reads "none here: the plan is not shared yet, so nobody can
take the Units left (below)" until the plan is shared, and "none here: the Units
left are taken or open to take (below)" from then on.

A Unit is done when every repo it changed has merged, however it merged (when a
repo merged it in a way the board cannot see, tell the lead's chat and
AI-DLC runs `aidlc unit merged <unit> --repo <repo>` with your words): the
lead's project records `UNIT_MERGED`, writes the Unit's outputs into its record where
Build and Test reads them, and marks the claim done, so the Units waiting on it
open for the lead's project and for every team. A merge the lead's project sees is the one thing it
writes for the teams, and the board says it once, naming who took it: "I've told
bea refunds is merged." Another clone or machine of the lead's project reads a Unit done on its claim
as done too. A repo the lead's project has no checkout of reads
"not read here: billing is not cloned in this workspace" there, and the board
offers to clone it; once it is cloned, the merge counts. A team that can read a repository and push only to its fork
sends its Unit as a pull request from the fork; the lead says which pull request is
the Unit's build ("pull request 7 in reports is the partner's build of reporting"),
AI-DLC runs `aidlc unit merged <unit> --repo <repo> --pull-request <n>`, and the
Unit counts as merged once git shows that pull request merged. To send a repo back, the lead says so at the lead's project and
AI-DLC runs `aidlc unit turned-down <unit> --repo <repo>` with their words; the
team hears them once at its next step, and its build, finished until then, is
open again: AI-DLC asks once whether to take the Unit back to Code Generation so
the team can change it and push it again, which it recommends, and runs the way
back when they say yes. Once the redo's Code Generation is approved, the end of
the build offers the push again. What already merged stays merged. A team whose
chat is on another of its builds hears it there too, once, with how to go back
to that build. When the lead's Build and Test finds a Unit someone else built
wanting, the lead picks: send it back to whoever built it in the failure's own
words (`aidlc unit send-back <unit>`), and the board shows it back with them and
records its next merge again; or fix it here, and AI-DLC takes it back (`aidlc
unit assign --here <unit>`) and reopens Code Generation for it at the lead's
project, with its plan, review and approval, keeping the stages before it as
they merged.

### Check in your team's record

What AI-DLC records about the work (the plan, each team's build, the approvals
and the audit trail) lives in `aidlc/`, and the people on the workspace get it
the way they get any change: each person commits and pushes it. Commit
`aidlc/` (the repo list, `aidlc/repos.json`, is in it) and, when the team keeps
one, `aidlc.settings.json` at the workspace root. Commit the harness folders
`aidlc config` wrote too (`.claude/`, `.codex/`, `.kiro/` and the other
harnesses' folders), as in any other project, so teammates on the same harness
get the same setup; a teammate on a harness the repository does not have yet
runs `aidlc config` in their own clone for theirs.

When to commit it is your team's own way of sharing its workspace, so no step
says it. Asked where things stand (`/aidlc --status`), a Unit's build says where
its record is: after your own commit and push, `Checked in:     yes, aidlc/ is
in main on origin`. That is read from your local git only: the rows each look
adds to this clone's own audit file are left out of it (a decision of yours
there still counts); a branch never pushed says nothing, and an `aidlc/` git
ignores here, with none of it committed, shows `Checked in:     no, git ignores
aidlc/ here`. It is the branch the work merges into, as this clone last fetched
it: a record pushed on a branch of its own, for a pull request, shows
`Checked in:     pushed on <branch>, not in main yet` until the merge reaches
this clone by your own fetch or pull.
A push's own lines go with the
step that follows it, so they are said before the next question. Asked where things stand (`/aidlc --status`), a clone also says what its
last `git pull` that brought changes brought from other people, by who made each
change (their git name), and where each Unit's build stands in the words the
Units offer uses (building, pushed, waiting for its merge, merged, turned down
or sent back), for example "From others, at your last pull that brought
changes: Abe Payments: u1-redeem (merged); bea: checkout-ui (building)". A build
whose repos this workspace has no copy of, or cannot reach just now, says only
"(pushed)"; other work is named alone; your own changes from another computer
are not said. From a Unit's build, a `Yours:` line names your own other finished
builds of the same plan in the same words, for example "Yours: u5-checkout-field
(merged)".

### Teams on GitHub Flow

GitHub Flow (a short-lived branch per change, a pull request, review and
required checks, a protected main) works with teams as built. AI-DLC pushes each
Unit's branch and leaves the pull request, its review and its merge to you and
your host; it never opens a pull request, and reads one only with git, as below.
GitLab's merge requests and protected branches read the same.

**Code repos.** Open the pull request from the branch AI-DLC pushed, and merge
it any way the repo allows: a merge commit, a squash or a rebase, by anyone,
with the branch deleted after. A review fix can go through AI-DLC (ask for the
push again) or by hand: a commit you push with your own git, the host's
**Commit suggestion**, or **Update branch**. The team's next look and the lead's
next look read the branch as it is then, so its merge is seen. When a fix, the
merge and the branch's deletion all happen between two looks, each look, the
lead's and a team's, reads the pull request's last head where the host keeps
it, with its own git: GitHub's `refs/pull/<n>/head`, and GitLab's
`refs/merge-requests/<n>/head` for 14 days after the merge, for the number the
squash or merge commit names ("(#12)", "!12"). Where that head does not prove
the merge (a rebase merge, a branch rewritten by force, another host, an older
GitLab merge), the board names the commit that may be the merge, once, and the
lead's word records it:

```text
app has a8c3f21 "refunds" changing every file of refunds; if that is refunds merged, say so.
```

When the host refuses the branch's name, say the name you want: AI-DLC pushes
there (`aidlc unit push --branch <name>`), keeps it for later pushes, and uses
git's own push remote for that branch. A team that pushes to a fork starts the
Unit's branch from the repo's own main, not the fork's.

**What AI-DLC keeps in a code repo.** AI-DLC keeps each Unit's record (who took it, what was
pushed, a change the team proposes) in the repository the shared plan names for
that Unit, the one its code goes to, under
`refs/aidlc/claims/<intent-id8>/<unit>`, a ref of its own beside the branches.
Only the Unit's builder writes it, from their own workspace's repository by that
repository's address, with git's compare-and-swap push: nothing of AI-DLC's goes
into a code clone, and the first take wins. Each record commit holds only
`unit.json`, the Unit's outputs under `result/` and a proposed text under
`proposals/`, with no history but the record's own. GitHub does not treat it as a branch:
it is not in the branch list, no pull request can be opened from it, workflows
that run `on: push` do not run for it, and rulesets on branches and tags do not
reach it, so there is nothing to change on GitHub. A plain clone or fetch
does not bring it: to see the records, run `git ls-remote <that repository> "refs/aidlc/claims/*"`,
or ask AI-DLC for its status or the team board. Work begun on the workspace's
own repo before teams took Units this way keeps its `claim/<intent-id8>/<unit>`
branches until it is done (Teams on the workspace's own repo, above): until
then, keep rulesets, stale-branch cleaners and `on: push` workflows off
`claim/**` for it.

Where a repository takes no push of AI-DLC's refs (a rule of its host), a take,
a push or a proposed change typed there puts the Unit's record on a branch
instead, `aidlc/claims/<intent-id8>/<unit>`, said once with the host's words:
it is not for merging, and a job that runs on every branch there can leave it
alone by the pattern `aidlc/**`. The plan can be on a branch too, on the lead's
own words (`unit share --plan --visible`, `aidlc/plans/<work id>-<label>`), or as
the lead's yes when the host refuses its ref. Every look reads both forms; a
branch in the way of one of these names is said in git's words. The lead takes
the plan off its branch by asking for it, and is asked once after the plan is
closed.

**The plan and the records.** When the host takes no direct push to main, the
lead's share says so once, with the host's words: "origin takes no direct push
to main (<host words>), so the plan is not shared yet." When the plan is
already shared with the teams and no Unit's code is built here, the line says so
instead: "The plan is shared in `<repo>`, and this workspace's origin takes no
direct push to main (`<host words>`), so AI-DLC's notes on the work are not in
main yet.", and the next step offers once to put those notes on their own
branch; while that branch waits for its pull request you see the board as
usual. Where the plan reaches the teams without going through main (the share
question says "I'd put it in `<repo>`"), no Unit's code is built here and the
plan is not shared yet, the next step asks whether to share the plan instead,
and the offer to put AI-DLC's notes on the work on their own branch comes once
it is shared. Otherwise the next step offers once to put the plan on its own
branch and push that, as **Share by pull request** does; until the plan is in
main, each look and status say where it waits in place of the board. Once the
plan or the notes are in main, AI-DLC offers once to switch you back to main
(`aidlc unit share --back`): it brings your main level with
origin's and keeps your own changes, or says git's reason and you stay where you are.
A lead working on another branch is asked once whether to commit the plan
there, so they can push it on a branch and get it merged their usual way;
nothing is pushed. A share typed on the plan's own
branch pushes that branch, so its pull request has the newer plan. For a team's
record pushed on a branch whose pull request is open, status shows
`Checked in:     pushed on <branch>, not in main yet`.
Back on main before that pull request merges, or in a fresh clone on another
computer, from the branch it fetched, the take question offers **Carry on
<unit>** ("Your build of it, on branch <branch>; I switch you there."), and on
yes AI-DLC switches you there and carries it on: "You're on <branch> now, where
your build of <unit> is." with "Switch back to <branch you were on> any time."
Taken again in a clone where no branch you can switch to holds its build yet,
AI-DLC fetches origin first. Where origin's main has it merged, it brings your
main up to date and carries it on ("Your main is up to date with origin/main
now, with your build of <unit> in it."). Where origin does not have it yet,
your own Unit says "You took <unit> on another computer, and its build is not
on origin yet: push it from that computer, then ask me to carry it on here."
A team that keeps AI-DLC's records off main says so in Practices
Discovery (for example "We keep AI-DLC's records on a branch called records"):
AI-DLC records the `Integration branch` line under Way of Working, the share
and the check-ins go to that branch, the takes read it, and every clone works
on it. Where the work's code is in repos of its own, the Practices Discovery
gate says which branch Approve names for AI-DLC's records and plan whenever
your checkout is on another, so you can ask for the change there.

### Start early, and change a shared input

A Unit opens once the Units it waits on are done. While someone is building a
Unit it waits on and has not pushed it, the take says it can start early once
that Unit is pushed, and so does the offer when it has nothing else to start.
A Unit the lead's project builds is never pushed by a team, so nothing waiting
on it is offered an early start: the offer says to ask again once it is in
main (the branch the lead's plan names for it), or once it is merged where the
plan names none.
When a Unit it waits on has
pushed its branches, the offer also has **Start reporting early**: the build
starts on that pushed branch in each repo it changed (checked out where you
have no uncommitted work there, AI-DLC's own files aside; otherwise the branch
is made and the line says to switch when you are ready), and the line says it
may still change before it merges. A file of yours that git does not track,
where that branch has one, is never replaced: you stay where you are, the line
names the file, and once you have moved or renamed it and said so, AI-DLC
switches you, carrying your build's files with you (where commits of yours
there already change your build's files, you stay with them). Once that Unit is merged, AI-DLC asks once whether to move your build
onto the branch it merged into (only your build's own commits move, with your
own git; for a build you already pushed, its next push asks you whether to replace
the branch it went on or to push a new one). The line says where you are afterwards and the way back to
your branch; a conflict stops with git's words and the way back, and a move your
own changes kept git from making is offered again once they are out of the way. You
hear once when that Unit is turned down, and nothing else changes.

A team that needs a change to something its Unit was approved with (a contract
summary, the requirements) edits its copy or writes the new text. When its copy
changed, its build asks once whether to send the change to the lead's project for its
owner to approve; AI-DLC runs `aidlc unit propose --input <file>` and the team
carries on while the lead decides. At the lead's project the owner of the shared plan is
asked once, with the path of the team's version to read: **Approve it**,
**Not now** or **Turn it down**, answered in their own words; after **Not now**
the question is not put again, and the board offers the same choice once in each
later chat; until it is answered the Unit's row on the
lead's board, in status too, ends "the change bea proposed to the requirements
waits for your answer".
An approved change is written into the lead's record, and the stages there
that used it stay current, so nothing at the lead's project is asked again. Every team
whose Unit's stages read it gets the new version on its claim (a Unit's build
fetches its claim from the lead's project once per chat, when it takes or pushes, and again
at your next message when a look could not read it) and
hears it once, on every Guard Policy, with who made the change; a team that pushed already hears it as a
fact, and the others hear the offer to redo a stage that used it:
"ana changed the requirements after Functional Design used them. I'm keeping
Functional Design as it is and carrying on. Do you want me to redo it with the
new requirements?"
A team that edited its own copy and never sent that edit to the lead keeps its copy as
it left it: the new version is put beside it (`<file>.from-lead.md`), and the team is
asked once whether to compare the two before the build goes on. When it keeps its own
text without the change, the lead hears once, when its result comes to the lead's
project, that the team's copy has its own edit, made on the version before the change.
The same goes for a turned-down text the team put back in its copy.
A team whose Unit was
already done and merged hears once that the input changed and the Unit is done,
with an offer to start follow-up work; the done Unit is never reopened. A
change turned down reaches the team that proposed it once, with the owner's
words. If the team's copy still holds exactly the turned-down text, AI-DLC puts
the approved version back, on the computer the change was sent from; a copy
edited since stays as they left it, and so does the text they last took from
the lead and keep over a newer one, on the computer that took it. A stage made
with the turned-down text meanwhile is named, with the way to have it redone:
"Functional Design was made with your change to the requirements, and I've left
it as it is. Ask me if you want it redone with the approved ones."

The lead can also change a shared input themselves, with no team proposing it:
at their project they say the change, or edit their copy and ask AI-DLC to send
it, and it reaches each team building with it as an approved change does, once.
When the agent has written the text since the lead's last message, in their
copy or in a file of its own, the change is not sent yet: AI-DLC says how long
the new text is against the one on the plan and where it is, and it goes when
the lead says yes. A lead who says they do not need to see it reads that line
once too, and their yes sends it. Each send says the two lengths. A text in a
file written before their message goes at once, as a draft they were shown
does, and so does a copy the agent rewrote through a shell. To take a change
back, ask the agent to send the text that was there before, from the plan's
history or a team's copy.

When the lead's work is finished (its last stage approved) or archived, its
plan says closed: a look passes it by, and a teammate who asks what they can
take hears "Nothing to take: the plan of <work> in <repository> is closed."
A teammate whose Unit is merged hears the same at the end of their build when
nothing is left to take; asking which Units they can take shows what any other
plan in the workspace offers. While the plan is closed, every Unit the lead built with
code in this repository is merged, and the lead is on the branch the work merges
into, which holds those Units' files as last fetched from its remote, the end of
their work names those Units and the branch each time they type `/aidlc`.
A team with a Unit under way hears once who closed it and when, and its build
stays: carry it on, or hand it back. An unarchive, or a step back at the lead's
project, opens the plan again.

---

## A second person on solo work, and the lead's sign-off

Solo work built one Unit at a time on one machine can still take a teammate,
whichever layout its code is in: a Unit they take is built as work of their
own, as [across repos](#teams-across-repos).
When they open it in their own clone (a bare `/aidlc` or their own words,
once in a chat, also after their words picked the work), AI-DLC says it is
being built from another machine, on which Unit and stage while one is under
way, and offers three things: **Carry on**
the whole work here (for when the other person has stopped; today's pickup),
**Take** an open Unit as their own (never the one the other machine is on), or
**Follow along** (where it stands, read only). The same person opening their
own work on a second machine (the same git `user.email`, else `user.name`, as
the one who committed the other machine's audit) is not asked: the work carries
on there as before. Taking one writes its
claim at the workspace's `origin` and starts its build in the same space, in a
folder of its own; the teammate's clone never writes the work's own state. At
its next step, the lead's session switches to teams by itself: the workspace's
`origin` becomes the lead's project, the approvals stay as they were (once per Unit at
its checkpoint, or after every stage), and the teammate's build approves the
same way; the Units it already built and approved stay done there, one whose
approval was still open is put to the lead there once, for the whole Unit, and
it says in one line who took which Unit. Nothing is asked again. The lead's project looks for a teammate's
take once its Units are being built: once when a chat starts, and once at each
boundary between Units, however many steps that takes, so the lead never fetches
for it and never starts a Unit a teammate took; once every Unit is built there,
it no longer looks. Each look waits up to five seconds for an answer, up to
thirty on a computer where the remote has lately been slow or silent, and
nothing is said when the remote cannot be reached. The board names each
teammate by their own git name.

The lead's sign-off is off by default. With `aidlc unit lead-sign-off on` at
the lead's project, a taken Unit's result waits for the lead's own word: the lead's project asks once
as the result arrives ("refunds came back from bea: ... Sign it off?"),
and the Unit counts as done only once it is signed off and every repo it
changed has merged; the board says "waiting for your sign-off" meanwhile. The
answer counts: after a **Not now** the question is not put again, and the board
offers **Sign it off** once in each later chat. When the team built the Unit
with a setting your plan has otherwise (their own, for the work they took, or
one they changed while building it), the question says so ("bea built it with
sensors off, even though your plan has them on."); with the sign-off off, you
hear it once in each chat until the Unit is merged. When solo work switches to
teams because a teammate took a Unit, the one line the lead hears says they can
ask for this; asked in their own words ("I want to sign off Bob's part myself"),
AI-DLC switches it on, and the record keeps their words whole
(`LEAD_SIGN_OFF_SET`).

When the shared plan has a change that was not made here, in the copy of the project you lead from (one from your
other computer, say, or from someone who leads the work with you), your project asks you once whether to keep it,
because your next plan updates would go on top of it: **Keep it**, **Take it out** or **Not now**. **Take it out**
undoes the change the next time your project updates the plan; that is done as a new commit, so the change can
still be seen in the plan's history. After **Not now** the question is not put again by itself. The board and
status say: "The plan in <repo> has a change that was not made here. Keep that change or take it out? Your own
plan updates wait until you decide." The board offers the same choice once in each later chat, and the end of the
work says that line once too. Until you decide, your own updates to the plan (switching the lead's sign-off on,
say) wait: ask for one and you are asked first, with **Keep it** and **Take it out** only. If another change
arrives before the one you said to take out has been undone, you are asked about the newer one on its own:
keeping it keeps the earlier one too, and taking it out undoes both.

---

## Two-day workshop walkthrough

### On the workspace's own repo

#### Day 1

1. The facilitator runs Inception with the group.
2. If enabled, the facilitator builds and gates the walking skeleton on main,
   then shares the plan when asked.
3. Alice takes `billing`; Bob takes `notifications`, each from the question in
   their own clone.
4. Each team runs its scoped 3.1-3.5 chain and team gates.
5. Each team publishes its Unit when asked.

#### Day 2

1. The facilitator's board offers Alice's Unit for review; the facilitator
   reviews its evidence, records the merge gate, and lands it.
2. Main is pushed when asked; any Unit depending on `billing` becomes claimable.
3. The facilitator repeats pin/gate/land for Bob's pinned candidate.
4. When the final row is merged, `/aidlc` on main routes Build and Test, then
   CI Pipeline.
5. The group reviews `UNIT_MERGED`, gate, and reviewer rows in the combined
   audit shards.

The teams never race to push main. Candidate refs can move only through
claim-bound CAS publication; main serializes the reviewed pinned OIDs.

### Across repos

#### Day 1

1. The facilitator runs Inception with the group in the lead's workspace,
   chooses teams, and shares the plan.
2. If enabled, the facilitator builds the walking skeleton at the lead's project first.
3. Each team member clones the workspace (or the team's own), runs
   `aidlc config` there when the repository does not have their harness yet,
   makes their team's space and switches to it (`/aidlc space-create <team>`,
   then `/aidlc space <team>`), then `/aidlc`, and takes a Unit that is ready.
   Each team approves its own stages, and checks in `aidlc/` when AI-DLC says
   so.

#### Day 2

1. Each team finishes its Unit, says push, and opens a pull request in each
   repo; reviewers merge them the way each repo merges.
2. At the lead's project, `/aidlc` shows the board: how far each Unit merged, which are
   building, which wait. A Unit that waits on another opens when that one is
   done, or starts early on its pushed branches.
3. When every Unit is done, `/aidlc` at the lead's project runs Build and Test, then CI
   Pipeline.
4. The group reads `UNIT_TAKEN_IN`, `UNIT_PUSHED` and `UNIT_MERGED` in the
   audit trail: who took, built and merged what.

---

## Related reading

- [Facilitator Guide](facilitator-guide.md) - readiness check, scopes for side tasks, recovery playbook, and how strongly each harness enforces the workflow
- [CLI Commands](12-cli-commands.md) - assign, take, push, propose, amend and sign-off across repos; claim, publish, pin, gate, and land on the workspace's own repo
- [State and Audit](10-state-and-audit.md) - per-clone shards and merged receipt floors
- [Construction](../reference/04-stages/construction.md) - Unit-major routing and gate rhythm
- [Runtime Graph](../reference/13-runtime-graph.md) - the separate solo/swarm Bolt merge path
- [Branching Strategies](../../core/knowledge/aidlc-pipeline-deploy-agent/branching-strategies.md) - merge-dispatch strategy selection
