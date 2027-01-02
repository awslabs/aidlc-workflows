---
slug: workspace-detection
phase: initialization
execution: ALWAYS
condition: Scans and classifies workspace — auto-proceeds (no approval gate)
lead_agent: orchestrator
support_agents: []
mode: inline
produces: []
consumes: []
requires_stage:
  - workspace-scaffold
sensors: []
scopes:
  - enterprise
  - feature
  - mvp
  - poc
  - bugfix
  - refactor
  - infra
  - security-patch
  - classic
  - workshop
  - express
inputs: none (scans filesystem)
outputs: workspace classification (greenfield/brownfield), technology stack detection
---

# Workspace Detection

Runs deterministically inside `aidlc-utility init`. The detection rules in Step 3 below are the source of truth for the scanner's classification logic.

## Steps

### Step 1: Update State

1. Update `<record>/aidlc-state.md`: set `Current Stage` to `detecting workspace`
2. Mark workspace-detection as `[-]` in progress

### Step 2: Scan Workspace

The scanner checks top-level files plus known source directories (`src/`, `app/`, `lib/`, `pages/`, `components/`, `tests/`), excluding the harness directories (`.claude/`, `.kiro/`, `.codex/`, `.opencode/`, `.aidlc/`, `.cursor/`), `aidlc/`, `node_modules/`, `.git/`, `dist/`, `build/`, `.next/`, `target/`, `vendor/`.

It also never counts a file AI-DLC wrote whole into the folder, such as Cursor's root `install.ts`: each installed harness lists these as whole-file root integrations in `<harness directory>/tools/data/aidlc-projection.json`, and the scanner reads that list. A root `install.ts` with no installed harness claiming it is the project's own code and still counts.

Nested-project fallback: when NO top-level signal fires (the layout that would otherwise classify greenfield), the scanner performs a deterministic recursive walk of arbitrarily-named container directories, capped at three levels below the workspace root. At every level it skips the excluded directories above, sample/documentation directories, known source-directory names, hidden dirs, symlinks, and non-directories, then re-applies the same signal set at each visited directory (including that directory's own known-source-dir recursion). Every brownfield hit within the cap has its languages/frameworks/build system merged into the result and its slash-joined relative path recorded as the nested root; the walker does not descend below a hit. When at least one hit is found, every visited git repository (a directory holding `.git`) with no hit at or below it is recorded as a nested root too, so a parent folder of several repos names all of them even when one holds only files outside the language list (such as `index.html`); this never changes the classification. This catches layouts such as `services/api/src/main.py` while avoiding duplicate file counts. The fallback never runs when the root already has a source signal.

Infrastructure files: a second walk, to three levels below the root, looks for CloudFormation and SAM templates, Kubernetes manifests and Helm charts. It reads `templates/` folders and skips hidden folders, `cdk.out/`, the excluded directories above and the sample/documentation directories. It reads the first 16 KB of at most 500 `.yaml`, `.yml`, `.json` or `.template` files, those nearest the root first.

Scan signals:
- Directory structure (top-level and key subdirectories)
- Configuration files (package.json, pom.xml, build.gradle, Cargo.toml, pyproject.toml, etc.)
- Build system files (Makefile, Dockerfile, docker-compose, CI/CD configs)
- Package/dependency files (lock files, vendor directories)
- Source code directories and their languages
- Repo metadata (`.gitmodules` submodule declarations)
- Test infrastructure (test directories, test config files, coverage config)
- Documentation (README, docs/, wiki/)

**Exclude from analysis** (framework scaffolding, not application code):
- The harness directory (`.claude/`, `.kiro/`, `.codex/`, `.opencode/`, `.aidlc/`, or `.cursor/`) — AI-DLC framework files (skills, agents, hooks, tools, knowledge)
- `aidlc/` — AI-DLC workspace root (the space tree at `aidlc/spaces/<space>/...`)
- The root files AI-DLC wrote whole (Cursor's `install.ts`), as listed by the installed harness (see above)
- `node_modules/`, `.git/`

### Step 3: Detect Project Type

Classify based on the scanner's evidence:

Signals are evaluated at the root first; if none fires, the nested-project fallback re-evaluates the same signals in candidate container directories up to three levels below the root (see Step 2).

**Brownfield** — ANY of these indicators present:
- Source code files exist (`.js`, `.mjs`, `.cjs`, `.ts`, `.jsx`, `.tsx`, `.py`, `.java`, `.go`, `.rs`, `.rb`, `.cs`, `.cpp`, `.hpp`, `.c`, `.h`, `.kt`, `.swift`, `.php`, `.dart`, `.scala`, `.ex`, `.exs`, `.lua`, `.r` or `.R`, `.mm`, `.sql`, `.vue`, `.svelte`), scripts included (`.sh`, `.bash`, `.zsh`, `.ksh`, `.ps1`, `.psm1`), infrastructure code included (`.tf`, `.hcl`, `.bicep`; Terraform's `.terraform.lock.hcl` is not counted)
- Application framework configuration detected (next.config, vite.config, angular.json, etc.)
- Package manifest with application dependencies (package.json with non-dev deps, requirements.txt, Cargo.toml, go.mod, pom.xml, etc.)
- Application source directories exist (src/, app/, lib/, pages/, components/)
- Infrastructure written in YAML or JSON, recognised by content and never by extension alone: a CloudFormation or SAM template (`AWSTemplateFormatVersion`, an `AWS::Serverless` transform, or `Resources` with `AWS::` types), a Kubernetes manifest (top-level `apiVersion` and `kind`; YAML only, Backstage catalog files excluded), or a Helm chart (`Chart.yaml`)
- A parseable `.gitmodules` at the workspace root with at least one submodule path entry (repo metadata declares code even when the submodule dirs are not yet initialized)

**Greenfield** — ALL of these must be true:
- No source code files in any recognized language
- No CloudFormation or SAM template, Kubernetes manifest or Helm chart
- No application framework configuration
- No package manifest, OR manifest with only scaffolding/dev tooling
- No application source directories

Does NOT make a project brownfield: README, .gitignore, LICENSE, editor configs, empty directories, CI/CD boilerplate without application code, the harness directory (`.claude/`, `.kiro/`, `.codex/`, `.opencode/`, `.aidlc/`, or `.cursor/`, AI-DLC framework), `aidlc/` directory (AI-DLC workspace artifacts), the root files AI-DLC wrote whole (Cursor's `install.ts`, opencode's `opencode.json`).

### Step 4: Verify Classification

The deterministic scanner applies the rules in Step 3 directly. The person's word on what the work is wins over the scan, and `Project Type Source` records who decided (`workspace scan`, `you`, or `the plan you approved` for a type the approved composed plan chose):

- At the start, `/aidlc --project-type brownfield` (or `greenfield`) with the request sets the type; the scan still fills in languages, frameworks, and build system.
- Later, when the person says in their own words that the work is on existing code, or is a new project (for example a `create-next-app` scaffold they intend to treat as new), run `{{INVOKE}} engine orchestrate next --project-type brownfield` (or `greenfield`). The engine scans the folder again, records the type as theirs, refreshes Workspace State, and for existing code records repos added since creation and puts Reverse Engineering back on the plan; when the workflow is already past it, Reverse Engineering runs next and the workflow then returns to the stage the person was on. Never edit `Project Type` by hand.
- When the scan set the work up as a new project and the folder gains code before Construction, `next` asks the person once which it is. Either answer is recorded as theirs, so it is not asked again.

### Step 5: Identify Technology Stack

From the scan results, identify:
- **Languages**: Primary and secondary languages detected
- **Frameworks**: Web frameworks, libraries, UI toolkits
- **Build Systems**: Build tools, task runners, package managers
- **Test Infrastructure**: Test frameworks, coverage tools, test runners

### Step 6: Update State and Audit

1. Mark workspace-detection as `[x]` completed in `<record>/aidlc-state.md`
2. Update Workspace State section with detected languages, frameworks, build system
3. The engine records WORKSPACE_SCANNED in the audit trail, with the scan results and classification; never append it yourself

### Step 6a: Relay the Submodule Warning (if present)

When the creation output carries the uninitialized-submodules warning (the scanner
found a `.gitmodules` whose submodule paths are empty/uninitialized), relay it to
the user verbatim and tell them to run `git submodule update --init --recursive`
before proceeding, since reverse-engineering needs the code on disk. Do NOT offer
to run the command yourself, and do NOT block auto-proceed - this is an advisory
relay only.

### Step 7: Auto-Proceed

This stage has NO approval gate — it auto-proceeds to the next stage (state-init).

## Sensors

This stage runs the workspace scanner inside `aidlc-utility init`. It
emits classification state, not agent-authored markdown — so the
frontmatter `sensors:` list is empty.

Imports: none.

A customised discovery report should import the relevant manifests here.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
