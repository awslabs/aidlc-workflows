# Knowledge

AI-DLC uses a two-tier knowledge system that lets agents draw on both methodology expertise (shipped with the framework) and your team's specific standards (managed by you).

---

## Two-Tier Knowledge Architecture

```mermaid
flowchart TD
    subgraph TIER1["Tier 1: Methodology Knowledge"]
        direction TB
        MK_SHARED[".claude/knowledge/aidlc-shared/\n(shared principles)"]
        MK_AGENT[".claude/knowledge/<agent>/\n(agent-specific methodology)"]
    end

    subgraph TIER2["Tier 2: Team Knowledge"]
        direction TB
        TK_SHARED["aidlc/spaces/<active-space>/knowledge/aidlc-shared/\n(team-wide standards, optional)"]
        TK_AGENT["aidlc/spaces/<active-space>/knowledge/<agent>/\n(team agent-specific, optional)"]
    end

    subgraph RULES["Rules"]
        GR["aidlc/spaces/<active-space>/memory/\n(org → team → project →\nphase → stage chain)"]
    end

    subgraph CONTEXT["Agent Context"]
        AC["Agent loaded with\nfull knowledge stack"]
    end

    GR -->|"Step 1\n(resolved rule chain)"| AC
    MK_SHARED -->|"Step 2"| AC
    MK_AGENT -->|"Step 3"| AC
    TK_SHARED -->|"Step 4"| AC
    TK_AGENT -->|"Step 5"| AC

    style TIER1 fill:#e3f2fd,stroke:#1565c0,color:#000
    style TIER2 fill:#e8f5e9,stroke:#388e3c,color:#000
    style RULES fill:#fce4ec,stroke:#c62828,color:#000
    style CONTEXT fill:#f3e5f5,stroke:#7b1fa2,color:#000
```

<!-- Text fallback: The resolved rule chain loads first, then Tier 1 methodology knowledge (shared, then agent-specific), then Tier 2 team knowledge (shared, then agent-specific). All feed into the agent context for stage execution. -->

### Tier 1: Methodology Knowledge

**Location:** `.claude/knowledge/`

Ships with the framework. Contains shared principles and per-agent methodology references that define how AI-DLC stages execute. Updated when you upgrade the framework.

```
.claude/knowledge/
+-- aidlc-shared/                       # Methodology loaded by every agent, plus format references
|   +-- ai-dlc-principles.md        # Core methodology principles
|   +-- audit-format.md             # 145-event audit taxonomy
|   +-- brownfield.md               # Brownfield safeguards and reverse-engineering guidance
|   +-- knowledge-readme-template.md # Optional README template a team can copy into Tier 2
|   +-- memory-template.md          # The per-stage diary template
|   +-- rules-reading.md            # How an agent reads the space's rule files
|   +-- state-template.md           # State file contract
|   +-- verification.md             # Phase boundary verification rules
|   `-- worktree-info-schema.md     # Worktree output contract (Construction)
+-- aidlc-architect-agent/                 # Loaded when aidlc-architect-agent is active
+-- aidlc-developer-agent/                 # Loaded when aidlc-developer-agent is active
+-- aidlc-product-agent/                   # Loaded when aidlc-product-agent is active
`-- ...                              # One directory per agent
```

The format references in `aidlc-shared/` (the audit taxonomy and the state, memory, worktree and README templates) are left out of what an agent loads, inline or dispatched on its own (a reviewer, or a stage that runs as a subagent): the step that needs one names it, and the agent reads it then.

> **Do NOT edit Tier 1 files to inject your team's knowledge.** `.claude/knowledge/` and `.claude/agents/*.md` are framework files — they are overwritten on every upgrade, and your changes will disappear. If you want to add company standards, architectural preferences, or domain context, add them to **Tier 2** (below). If you want to constrain agent behavior, add a **rule** (see [Rules and the Learning Loop](09-rules-and-the-learning-loop.md)).

### Tier 2: Team Knowledge

**Location:** the active space, `aidlc/spaces/<space>/knowledge/` (`aidlc/spaces/default/knowledge/` on the default space)

User-managed. Contains your company-specific standards, policies, and conventions. It belongs to one space; [what carries over](03-spaces-and-intents.md#what-carries-over-and-what-doesnt) between spaces and projects is listed in Spaces and Intents. It is a sibling of the space's `memory/`, `codekb/`, and `intents/`, so team knowledge accumulates across every intent in the space, not inside any one intent's record. It is **free-form and empty at bootstrap**: the engine just creates the empty `aidlc/spaces/<space>/knowledge/` directory on your first `/aidlc`. There is no fixed file set and no mandated structure. The convention below (an `aidlc-shared/` directory plus one per agent) is what the agent personas look for, so create the subdirectories you want as you go:

```
aidlc/spaces/<space>/knowledge/   # empty at bootstrap; create the subdirs you need
├── aidlc-shared/                 # if present, loaded by every agent
│   ├── company-coding-standards.md
│   └── company-architecture-principles.md
├── aidlc-architect-agent/           # if present, loaded when aidlc-architect-agent is active
│   └── company-architecture-patterns.md
├── aidlc-developer-agent/           # if present, loaded when aidlc-developer-agent is active
│   └── company-coding-conventions.md
├── aidlc-devsecops-agent/           # if present, loaded when aidlc-devsecops-agent is active
│   └── company-security-policy.md
├── aidlc-quality-agent/             # if present, loaded when aidlc-quality-agent is active
│   └── company-testing-standards.md
└── ...                        # add a directory per agent only if you have content for it
```

## Document Knowledge (DocumentKB)

Team knowledge files are curated reference material. DocumentKB is the companion
catalog for documents the team already owns: vision documents, PRDs,
requirements briefs, policies, contracts, PDFs, Word, Excel and PowerPoint files, HTML
pages, Markdown, CSV, and plain text. AI-DLC reads Word, Excel and PowerPoint files
and HTML pages itself (a workbook's every sheet, as a table; a deck's every slide,
with its speaker notes; a page's text, without its markup),
and a PDF with `pdftotext` where it is installed, or with
its own reader where it is not (see Reading PDFs below). See
[Starting from an existing document](02-your-first-workflow.md#starting-from-an-existing-document)
for ways to use one as workflow input.

The ownership split is deliberate:

| Directory | Owner | Purpose |
|---|---|---|
| `aidlc/spaces/<space>/knowledge/documents/` | Your team | Original documents, organised and deleted by you |
| `aidlc/spaces/<space>/knowledge/documentkb/` | AI-DLC | Derived index, metadata, and extracted text |

Use `/aidlc knowledge onboard [path ...]` to add one or more documents, or sweep the folder.
For example, `/aidlc knowledge onboard docs/inventory-vision.md` in a Claude
Code chat ends with this line from AI-DLC, which the agent passes on:

```text
Copied inventory-vision.md into AI-DLC's documents as
aidlc/spaces/default/knowledge/documents/inventory-vision.md and added it. The
knowledge base reads that copy from now on, not your own inventory-vision.md.
```

You can name a file or folder anywhere in your project, or several in one
command: one that is not already
under `documents/` is copied in for you, keeping its name and a folder's layout,
and the result says where the copy is. From then on the knowledge base reads
that copy. When you change your original, name it again: AI-DLC writes your new
version over its copy, and the document keeps its ID and the work it belongs to.

```text
Updated aidlc/spaces/default/knowledge/documents/inventory-vision.md to your
new inventory-vision.md. It stays the same document in the knowledge base.
```

That holds while the copy still holds what was copied. If it has changed (someone
edited it under `documents/`, or a Windows clone of the project checked text files
out with other line endings), your new version goes in beside it as
`inventory-vision-2.md`, the earlier copy stays as it is, and the line says so. A
folder you name again also goes in beside the first copy, as `<folder>-2`, and so
does the first change to a copy made before AI-DLC kept a record of where its
copies come from. To change the copy itself, edit it under `documents/` and run
`sync`.
Inside a folder you name, files git ignores are left where they are and the
line says how many (name one of them directly and it is added, since you asked
for it by name). A folder that git ignores as a whole is copied whole when you
name it, and the line says the copy is not ignored, so it is committed unless
you keep it out of git there too. A folder holding more documents than the batch cap, or a
document over the per-document cap, is refused before anything is copied, so
nothing is left behind to duplicate. When you name several, each one that
cannot be added (it does not exist, it is outside the project, or it is a
folder with nothing in it) is named at the start of the line with why, and the
others are added; name only those again once they are fixed. Together they
count toward the batch cap, and over it nothing is copied. A path outside the project is refused, and
the folder is created if it is missing, so a sweep of an empty space adds
nothing and says nothing is there.
Use `sync` after files are added, edited, moved, or deleted; `list` shows every
catalog row and state, and `show <id>` returns one citable record plus current
extracted text when available. The `/aidlc-knowledge` skill guides the same
workflow.

Inception's stages read these documents. The reading list of each Inception
stage worked in your chat carries the documents in the knowledge base that have
text (this piece of work's first, then the ones for the whole space), with each
one's summary or the opening of its text. Before asking a question, the agent checks it against them: the
questions your documents already answer come together in one first question,
each with its answer and the document it came from, for you to confirm or
change; what no document says, or what two documents disagree on, is still
asked. A document you name when you start the work is filed for that work;
`knowledge dissociate <id> --intent` makes it the whole space's again.

A file in `documents/` that is not in the knowledge base yet, or is in it with
no text it can read (a type it has no reader for, such as an old `.xls` or
`.ppt`, or a scanned page), is named by AI-DLC in one line when work starts
or goes on, with what to do for each kind: add it with `sync`, or save a text
copy (`.md`, `.txt` or `.csv`) beside it with the same name, then `sync`. Text
is read as UTF-8 only: a `.txt` or `.csv` in another encoding (Excel's plain
"CSV", an "ANSI" or "Unicode" Notepad file) is named as not UTF-8, and is read
once you save it again as UTF-8 (from Excel, "CSV UTF-8") and `sync`. Each
file is named once in a piece of work, and the work goes on: carrying on
without it is your call. `aidlc doctor` lists the same files each time you run
it, as a warning.

A document you edit or delete in `documents/` after adding it is named in the same
way, and its old text is left off the reading list until you run `sync`. Saving it
again with the same content says nothing.

A document can also carry a short **summary and tags**, so an agent can cite its
gist without re-reading the whole file. The agent writes the summary itself and
persists it with `summarize <id>`, bound to the revision it describes. After the
original is edited, run `sync`; the summary then reports `invalidated` and is
withheld rather than served stale — the same revision-binding rule the extracted
text follows. Tags survive that invalidation; passing `--tags` replaces the set,
omitting it leaves the existing tags alone. Because tags may be LLM-authored
from customer content, `list` and `show` frame them as untrusted labels, never
instructions.

**Reading PDFs.** A PDF is read by `pdftotext` (Poppler) where it is installed.
Where it is not, as on Windows and macOS out of the box, AI-DLC reads the PDF
itself with nothing to install (`show --json` names that reader
`builtin-pdf`); install pdftotext later and the next `sync` reads those PDFs again
with it. AI-DLC's own reader has known limits where pdftotext does better:
words in Thai, Hindi and other scripts whose letters combine can come out with
spaces inside them, and a PDF encrypted with AES-256 is not opened
(`extraction_failed`, with the reason). Neither reader gets text from a scanned PDF (there is no
OCR) or from one that needs a password to open.

Recovery is intentionally limited. If only `documentkb/index.json` is lost,
`sync` rebuilds it from the surviving per-document `metadata.json` records,
including tombstones. Deleting the whole `documentkb/` tree also deletes those
records, so document IDs, tombstones, and intent associations do not survive;
surviving originals are indexed as new documents.

See [CLI Commands](12-cli-commands.md) for every verb and flag, and
[Skills and Runner Commands](17-skills.md) for the skill surface.

---

## Adding Company Standards

Place your company-specific files in the appropriate `aidlc/spaces/<space>/knowledge/` directory. They are loaded automatically when the agent is activated, with no configuration changes needed.

### Team-wide standards (loaded by all agents)

Add to `aidlc/spaces/<space>/knowledge/aidlc-shared/`:

```
aidlc/spaces/<space>/knowledge/aidlc-shared/company-coding-standards.md
aidlc/spaces/<space>/knowledge/aidlc-shared/company-architecture-principles.md
aidlc/spaces/<space>/knowledge/aidlc-shared/naming-conventions.md
```

### Agent-specific standards (loaded only when that agent is active)

Add to `aidlc/spaces/<space>/knowledge/<agent-name>/`:

| Directory | Example Files |
|-----------|--------------|
| `knowledge/aidlc-architect-agent/` | Architecture patterns, ADR templates, design principles |
| `knowledge/aidlc-developer-agent/` | Coding conventions, framework guides, API patterns |
| `knowledge/aidlc-devsecops-agent/` | Security policies, threat model templates, scanning rules |
| `knowledge/aidlc-quality-agent/` | Testing standards, coverage thresholds, performance criteria |
| `knowledge/aidlc-aws-platform-agent/` | AWS account structure, CDK conventions, tagging policies |
| `knowledge/aidlc-compliance-agent/` | Regulatory requirements, data classification, audit standards |
| `knowledge/aidlc-operations-agent/` | SLO definitions, incident procedures, monitoring standards |
| `knowledge/aidlc-product-agent/` | Product strategy, persona definitions, prioritization frameworks |
| `knowledge/aidlc-design-agent/` | Design system, accessibility standards, UX guidelines |
| `knowledge/aidlc-delivery-agent/` | Sprint templates, capacity models, estimation guidelines |
| `knowledge/aidlc-pipeline-deploy-agent/` | CI/CD patterns, deployment checklists, rollback procedures |

### Design system and brand

Refined Mockups (2.5) designs the experience from what you give it, and the
approved decisions then travel through Construction. Put each kind of material
where it is read:

| Material | Where | Who reads it |
|---|---|---|
| Rules you want followed everywhere, such as "UI only from @company/ui; primary colour is navy" | a rule in `memory/team.md` | every agent, Code Generation's worker included |
| A design-system guide and its tokens, as Markdown | `knowledge/aidlc-shared/` (every agent) or `knowledge/aidlc-design-agent/` (the design agent) | agents told to read them |
| Brand PDFs, design-tool exports, screenshots | `/aidlc knowledge onboard <path>` | every Inception stage, through its documents card; Refined Mockups cites each one it uses |
| The UI the code already has (brownfield) | nothing to do: Reverse Engineering records it | Refined Mockups, as what the code uses, not what you approved |

Refined Mockups shows what your documents already answer as one question for
you to confirm, asks you only what the sources leave open, such as which layout
fits what you meant, and, when there are screens to show, writes
`mockups-preview.html` so you can click through each screen in its states
before you approve.

### Where the directories come from

The team creates them. On your first `/aidlc` the engine creates the empty space-level `aidlc/spaces/<space>/knowledge/` directory, and nothing inside it. There is no scaffold command, no seeded per-agent subdirectories, and no guidance READMEs. The `aidlc-shared/` and per-agent subdirectories are a convention the agent personas look for; create the ones you have content for. Match the agent slug exactly (`aidlc-architect-agent/`, not `architect/`): a typo'd directory name is silently ignored.

---

## Worked Example: Adding Your First Knowledge File

Say your team uses Amazon API Gateway with a specific pattern — authorizer Lambdas in front of every route, a request-validation JSON schema, and a standard response envelope. You want the aidlc-architect-agent to default to that pattern whenever it designs a new API.

**Step 1 - Create the knowledge directory you need.** On your first `/aidlc` the engine creates an empty `aidlc/spaces/default/knowledge/` directory (in a project on the default space). There is no per-agent scaffold and no seeded READMEs, so create the agent subdirectory yourself - here, `aidlc/spaces/default/knowledge/aidlc-architect-agent/`. Match the agent slug exactly.

**Step 2 — Create a focused knowledge file in the right agent directory:**

```
aidlc/spaces/default/knowledge/aidlc-architect-agent/api-gateway-standards.md
```

Filename rules:
- Lowercase, hyphen-separated, descriptive
- One topic per file — `api-gateway-standards.md`, not `architecture.md`
- Any `.md` file in the directory is loaded — no naming convention is required, but descriptive names help during weekly reviews

**Step 3 — Write the content as concise reference material.** Agents load the file literally, so keep it tight:

```markdown
# API Gateway Standards

All new HTTP APIs use Amazon API Gateway REST APIs (not HTTP APIs) with:

## Authorization
- Lambda authorizer in front of every route
- Token source: `Authorization` header, Bearer scheme
- Authorizer result cached for 300 seconds

## Request validation
- Every request body validated against a JSON schema attached to the method
- Reject at the gateway layer — do not validate in handlers

## Response envelope
All successful responses follow:
  { "data": <payload>, "requestId": "<uuid>", "timestamp": "<iso-8601>" }

Error responses follow:
  { "error": { "code": "<short-code>", "message": "<human-readable>" }, "requestId": "<uuid>" }
```

**Step 4 — Run a workflow.** On the next `/aidlc` invocation, the aidlc-architect-agent loads this file automatically at stage start (step 5 in the loading order below). No configuration, no CLI flags, no registration — the file's presence is the registration.

**Common mistakes to avoid:**

| Wrong | Right |
|-------|-------|
| Editing `.claude/agents/aidlc-architect-agent.md` | Add a file under `aidlc/spaces/<space>/knowledge/aidlc-architect-agent/` |
| Editing `.claude/knowledge/aidlc-architect-agent/architecture-guide.md` | Add a file under `aidlc/spaces/<space>/knowledge/aidlc-architect-agent/` |
| Putting everything in `knowledge/aidlc-shared/` | Use agent-specific directories unless the standard truly applies to all 15 agents |
| One large `company-standards.md` covering API, auth, data, and logging | Split into `api-gateway-standards.md`, `auth-standards.md`, etc. |

---

## Verifying Knowledge Is Loaded

Before a team rolls knowledge out, confirm the agent is actually seeing the file.

**Option 1 — Ask the agent at an approval gate.** At any gate during a workflow, reply with:

```
What team knowledge are you using for this stage?
```

The agent lists the Tier 2 files it loaded. In a Claude Code run at the Intent Capture gate, with one file under `aidlc/spaces/default/knowledge/aidlc-product-agent/`, the answer began (shortened):

```text
For this stage I used one team knowledge file:
aidlc/spaces/default/knowledge/aidlc-product-agent/inventory-terms.md. It has two rules:
- A stock item is a SKU. Say "SKU", never "product".
- A SKU is retired, never deleted. Retired SKUs keep their history.
I followed the first one throughout the documents.
```

The approval question stays open while you ask. If your file is missing, check the filename extension is `.md` and the directory matches the agent name exactly (e.g. `aidlc-architect-agent/`, not `architect/`).

**Option 2 — Check the audit trail for the agent.** Every stage start emits a `STAGE_STARTED` audit event recording the stage and its lead agent. After running a stage, inspect:

```
<record>/audit/        # per-clone shards; glob and merge by timestamp
```

Find the most recent `STAGE_STARTED` entry for your stage and confirm the **Agent** field is the one whose knowledge directory holds your file: that tells you the right persona activated and its `aidlc/spaces/<space>/knowledge/<agent>-agent/` directory was in scope. That field check applies only to the lead's folder, and the audit trail does not list individual knowledge-file reads, so use Option 1 at an approval gate to ask about a specific file.

**Option 3 — Run a fast workflow to smoke-test.** For a lightweight end-to-end check, use a small scope that exercises the target agent:

```
/aidlc-mvp Prototype a new inventory API
```

The aidlc-architect-agent leads Feasibility, the second stage of the mvp plan, and Domain Design later in it; any Tier 2 file it loaded will influence its output visibly (in our example, its design should reference API Gateway with a Lambda authorizer). In the default `poc` plan, the architect leads no stage, and its knowledge folder comes into scope when Intent Capture runs with collaborators on. Intent Capture starts as soon as the work is created, so turn them on with the description (`/aidlc --scope poc --collaborators on "..."`).

---

## Managing Knowledge Over Time

Knowledge files are not fire-and-forget. As standards evolve, the vault of team knowledge needs pruning and refactoring just like code.

### Updating an existing file

Edit the file in place. Knowledge reloads at every stage start, so the next `/aidlc` invocation picks up the change. No restart, no cache, no registration.

### Removing outdated knowledge

Delete the file. There is no registry to update and no configuration to clean up. If the agent was relying on a now-removed standard, subsequent runs will simply stop applying it.

### Splitting a file that has grown too large

If a single file now covers multiple topics (a common drift), split it:

```
api-standards.md          →   api-gateway-standards.md
                              api-versioning-standards.md
                              api-error-handling-standards.md
```

Smaller focused files are easier to update, easier to review, and less likely to contain contradictions.

### Promoting agent-specific to shared

If a standard originally written for one agent turns out to apply across the team, move it up:

```
aidlc/spaces/<space>/knowledge/aidlc-architect-agent/naming-conventions.md
  ->  aidlc/spaces/<space>/knowledge/aidlc-shared/naming-conventions.md
```

The `aidlc-shared/` directory is loaded by every agent (step 4 in the loading order).

### Review cadence

Schedule a quarterly prune — every active project accumulates stale knowledge. Outdated or contradictory files actively confuse agents because they are loaded literally with equal weight. A short weekly or sprint review during retro is often enough: open each file, confirm it still reflects reality, delete or update what does not.

---

## Knowledge vs Rules: Which to Use

Both knowledge files and rules customize agent behavior, but they are not interchangeable. Use this table to decide:

| Use knowledge when... | Use a rule when... |
|-----------------------|--------------------|
| You are providing **reference material** the agent should consult | You are stating a **behavioral rule** the agent must follow |
| "These are the patterns we use" | "Never do X" / "Always do Y" |
| Content is informative and contextual | Content is prescriptive and non-negotiable |
| Applies to a specific domain or agent | Applies across stages and agents |
| Can be long-form prose, diagrams, or tables | Should be short, imperative, one line each |
| Example: API Gateway standards, coding conventions, domain glossary | Example: "Never log PII", "All data access must go through the repository layer", "Reject any design that uses DynamoDB with scan operations" |

A useful rule of thumb: **if a human reviewer would reject a stage's output when the rule is violated, it belongs in the space memory layer (`aidlc/spaces/<active-space>/memory/`).** If they would use the rule as background context when reviewing, it is knowledge.

Rules and knowledge sit on different planes, and that is why their loading behaves differently. Knowledge files are reference material that agents weigh during a stage. Rules resolve through a strict-additive chain — org, then team, then project, then phase, then stage — that the framework compiles ahead of the workflow; every applicable rule reaches the agent, and nothing is silently dropped. For kept learnings, the gate protocol asks the orchestrator to check potential conflicts against org policy before the deterministic writer runs; the writer does not independently enforce that LLM check, and runtime does not reconcile conflicts mid-stage.

For the full rule model — file locations, the five-layer chain, the learning loop, and admission-time conflict checks — see [Rules and the Learning Loop](09-rules-and-the-learning-loop.md).

---

## Knowledge Loading Order

When an agent is dispatched for a stage (a reviewer, or a stage that runs as a subagent), its knowledge loads in this 6-step order. On inline stages and for a mob stage's lead, your team's knowledge (steps 4-5) comes before the shipped methodology (steps 2-3), as the key points below say:

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant G as Rules
    participant SM as Shared Methodology
    participant AM as Agent Methodology
    participant TK as Team Knowledge
    participant TAK as Team Agent Knowledge
    participant PA as Prior Artifacts

    O->>G: Step 1: Load aidlc/spaces/<active-space>/memory/
    Note over G: resolved org → team → project → phase → stage chain
    G-->>O: Rules loaded (resolved chain)

    O->>SM: Step 2: Load .claude/knowledge/aidlc-shared/
    Note over SM: Shared methodology principles
    SM-->>O: Shared knowledge loaded

    O->>AM: Step 3: Load .claude/knowledge/[agent-name]/
    Note over AM: Agent-specific methodology
    AM-->>O: Agent methodology loaded

    O->>TK: Step 4: Load aidlc/spaces/[space]/knowledge/aidlc-shared/
    Note over TK: Team shared knowledge (if exists)
    TK-->>O: Team knowledge loaded

    O->>TAK: Step 5: Load aidlc/spaces/[space]/knowledge/[agent-name]/
    Note over TAK: Team agent-specific knowledge (if exists)
    TAK-->>O: Team agent knowledge loaded

    O->>PA: Step 6: Load prior stage artifacts
    Note over PA: As required by current stage inputs
    PA-->>O: Prior artifacts loaded

    Note over O: Stage execution begins with full context
```

<!-- Text fallback: Six steps: 1. Rules (the resolved org → team → project → phase → stage chain), 2. Shared methodology knowledge, 3. Agent-specific methodology knowledge, 4. Team shared knowledge (if exists), 5. Team agent-specific knowledge (if exists), 6. Prior stage artifacts. -->

| Step | Source | What Loads | Priority |
|------|--------|-----------|----------|
| 1 | `aidlc/spaces/<active-space>/memory/` | The resolved org → team → project → phase → stage rule chain | Behavioral rules — every applicable rule loads (strict-additive) |
| 2 | `.claude/knowledge/aidlc-shared/` | Shared methodology principles | Framework-level defaults |
| 3 | `.claude/knowledge/<agent>/` | Agent-specific methodology | Agent expertise |
| 4 | `aidlc/spaces/<space>/knowledge/aidlc-shared/` | Team-wide standards | Your company defaults |
| 5 | `aidlc/spaces/<space>/knowledge/<agent>/` | Team agent-specific standards | Your company + agent expertise |
| 6 | Prior stage artifacts | Outputs from earlier stages | Runtime context |

**Key points:**
- Steps 1-5 load from files on disk
- Step 6 is context added by the orchestrator at runtime based on the current stage's declared inputs
- Steps 4-5 only load if the directories exist and contain files
- On inline stages and for a mob stage's lead, the agent reads your team's knowledge (steps 4-5) right after its persona and before the shipped methodology (steps 2-3)
- [Rules](09-rules-and-the-learning-loop.md) are behavioral constraints, not reference material — the resolved chain loads first and every applicable rule reaches the agent

---

## Best Practices

### Keep knowledge files focused

Each file should cover one topic. Prefer many small files over one large file — this makes it easier to update and remove outdated standards.

### Use the shared directory for cross-cutting concerns

Standards that apply to all agents (naming conventions, coding style, commit message format) go in `knowledge/aidlc-shared/`. Standards specific to a domain (architecture patterns, security policies) go in the agent directory.

### Review knowledge before workflows

Knowledge files are loaded at every stage start. Outdated or contradictory knowledge will confuse agents. Periodically review and prune your knowledge directories.

### Don't duplicate Tier 1 content

If you want to **constrain** how the agent applies a methodology principle, add a rule instead of duplicating the Tier 1 file. See [Rules and the Learning Loop](09-rules-and-the-learning-loop.md).

### Don't edit agent files to inject team context

`.claude/agents/*.md` defines the projected persona and tool access, and the
packager adds its mandatory delegated knowledge preflight. Editing that
generated file to add team knowledge is a common mistake — the changes are
overwritten on framework upgrade. Always use `aidlc/spaces/<space>/knowledge/<agent>/`
instead.

### Name the directories to match the agent slug

The space-level `aidlc/spaces/<space>/knowledge/` directory is empty at bootstrap: you create the `aidlc-shared/` and per-agent subdirectories yourself as you accumulate standards. The directory name must match the agent slug exactly (e.g. `aidlc-architect-agent/`, not `architect/`); a typo'd name is silently ignored because the loader walks the agent's own directory by name and finds nothing.

---

## Next Steps

- [Rules and the Learning Loop](09-rules-and-the-learning-loop.md) — the strict-additive rule chain and how the framework learns new rules across workflows
- [Getting Started](01-getting-started.md) — the workspace shell and where knowledge directories appear
- [Customization](13-customization.md) — full customization guide
- [Glossary](glossary.md) — terminology reference
