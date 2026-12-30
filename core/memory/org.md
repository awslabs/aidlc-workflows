# Org-Level Rules

> Your organization's defaults, as this project holds them. AI-DLC starts this
> file with its suggestions, and `aidlc update` keeps your changes. Where
> `team.md` or `project.md` says otherwise, theirs is followed, except a strict
> Guard Policy set here.

## Way of Working

AI-DLC's suggested defaults for the branches and merges it makes; change them
here if your organization works another way. They are not a description of how
this project works: your team's practices go in `team.md` and this project's in
`project.md`, which replace anything written here.

For the Construction worktrees AI-DLC creates, the default is
**trunk-based development**. The worktree base branch is `main` and the
merge target is `main`. Each Bolt branch is **squash-merged** into `main` as
one commit named by the Bolt slug, with the Bolt's own commits left on the
source branch until the worktree is discarded. Squash keeps a linear `main`
history that maps 1:1 to delivery-planning's Bolt sequence, and the audit log
holds the full event sequence either way.

Where a project runs several environments (staging, production), the default
keeps one trunk and gates releases with tags or environment-specific deployment
configs rather than long-lived release branches.

Work whose Units others take merges into the branch on the first line
below. The second line only sets which way AI-DLC offers first when you share
a plan: by pull request, which is the default when no file
says, or by direct push to that branch. A commit you ask for still goes where
you already are. `team.md` or `project.md` says otherwise on lines of its own:

- **Integration branch**: main
- **Changes reach main**: by pull request

## Walking Skeleton

Scope-dependent: AI-DLC builds a walking skeleton (a thin slice that works end to end) first only for the kinds of work that call for one.

<!-- To have one for all work, or for none, say so here. -->

## Testing Posture

Unless your team sets its own way in `team.md`, tests are written after the code:
- **Methodology**: test-after
- **Ordering**: implement each applicable testable layer, then write and run
  that layer's tests.

<!-- AI-DLC still asks a minimum for some kinds of work, such as 80% line
coverage for a feature, whatever is written here. -->

Affirm a stricter posture in `team.md` if the team commits to one.

## Guard Policy

<!-- Mode: strict, relaxed, or off. Strict here holds for every intent in this space, whatever one person asks in chat; relaxed or off here applies to every intent whose policy came from its scope, unless a narrower layer or the person sets another; changing this line changes it. -->

## Deployment

We **deploy on merge** to staging environments. Production deploys gate
on a separate manual approval — typically tech lead + product owner
sign-off in CodePipeline or a CD platform's environment protection.

Teams that have invested in test coverage and observability sometimes
graduate to continuous deployment to production (every commit
auto-deploys); that's a team decision, not a framework default.

## Code Style

We defer to project-level configurations:
- Formatter: Prettier (JS/TS), Black (Python), `gofmt` (Go), or
  language-default. Configured in repo root (`.prettierrc`,
  `pyproject.toml`, etc.).
- Linter: ESLint, Ruff, golangci-lint, etc. Run in CI before merge;
  failure blocks the PR.
- Naming conventions: language idiomatic (camelCase for JS/TS,
  snake_case for Python, etc.). No project-wide rename rules unless
  team affirms one.

When the framework makes a code-style suggestion, agents read the
project's linter config first; the agent's suggestion only fires if the
linter doesn't already cover it.

## Forbidden

<!-- Things agents must never do -->
<!-- Example: Do not ask questions about topics already decided in previous stages -->

## Mandated

<!-- Things agents must always do -->

## Corrections

<!-- Self-learning loop appends here. -->
<!-- Use team.md to record team-wide additions and project.md for
     project-specific specialisation. The loader resolves org → team →
     project at session start and retains every applicable rule. -->
