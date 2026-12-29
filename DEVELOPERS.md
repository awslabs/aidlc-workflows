# Development and releases

Changes reach users through this sequence:

**Pull request → AI review and PR checks → merge to `main` → optional preview
validation or stable release.**

`main` is the integration branch. A merge makes a change available for the next
preview; publishing a stable release is a separate maintainer decision. This
guide covers the current `main` release line. For local setup and the
edit/build/test loop, see the [Contributing Guide](docs/reference/11-contributing.md)
and [contribution guidelines](CONTRIBUTING.md).

## 1. Open a pull request

Branch from the latest `main`, make a focused change, validate it locally, and
open a PR targeting `main`. Explain the problem, resulting behavior, and what
you tested.

Ordinary PRs leave the version in `core/tools/aidlc-version.ts`, the README
version badge, and release entries in `CHANGELOG.md` unchanged. Maintainers
update those together in a release-preparation PR.

Two kinds of feedback arrive before merge:

- **CI checks** run on PR creation, new commits, and reopening. The
  [CI workflow](.github/workflows/ci.yml) checks deterministic packaging,
  types, lint, Linux smoke tests, unit shards and integration, plus
  production-guard checks. The focused native-terminal and operating-system
  isolation checks on Linux arm64, macOS and Windows run in the merge queue.
  The full cross-platform and live matrix runs at the preview stage.
- **AIDA, the AI reviewer**, reviews eligible PRs automatically. The
  [AI review workflow](.github/workflows/ai-pr-review.yml) supports open,
  non-draft PRs from branches in this repository targeting `main`; fork PRs
  are currently skipped. Mark a draft ready for review to start review.
  Later pushes and PR edits do not automatically repeat the review; eligible
  maintainer review activity or a manual dispatch can request it.
  PRs changing AIDA's own controls are reviewed by marking them draft and ready
  again, as described in the [PR guidelines](CONTRIBUTING.md#submitting-your-pr).

AIDA's existing comment includes a **Product Decision (advisory)** section.
The product pass shares the review's context, model runner and job. It explains
new features, user-facing mechanisms, supported formats and public-contract
changes through the before/after behavior and the question for the maintainer.
Internal changes and fixes restoring a contract can report no product change.
Product advice does not affect technical finding severity or the next-action
labels. A maintainer decides in the PR discussion; no approval command, required
product check, merge-queue verification or ruleset activation is added.
When a maintainer may have answered a question already, in a comment or a review,
the section keeps the question and links it.
Maintainer attribution uses the ledger's repository write-permission check.
Unavailable permission lookups are retried up to three times. If GitHub still
cannot confirm access, context collection stops before model calls; unknown
authority is never recorded as verified lack of permission. Rerun the review
when GitHub is available again.
Product generation or validation failures do not prevent
the technical review from publishing; product details yield to technical findings
when the comment reaches GitHub's size limit.

Respond to the findings and fix failing checks. AIDA reports an advisory next
decision: `author/change` asks the author to address gaps; `maintainer/merge`
hands the merge decision to a maintainer. AIDA does not approve or merge PRs.
Read the decision even when the review check is green: it can still ask for
changes. The [PR guidelines](CONTRIBUTING.md#submitting-your-pr) explain its
labels and review criteria.

### Dependency updates

[Dependabot](.github/dependabot.yml) checks the root Bun dependencies
(`package.json` and `bun.lock`), the uv documentation dependencies
(`pyproject.toml` and `uv.lock`), and GitHub Actions weekly. Minor and patch
updates are grouped by ecosystem; major updates get separate PRs. Each
ecosystem has a limit of three open version-update PRs. These PRs follow the
same checks and merge queue as other changes.

Version updates become active when the configuration is merged into the
default branch, `main`. To check the setting, open **Settings → Advanced
Security → Dependabot version updates**. To inspect update jobs, open
**Insights → Dependency graph → Dependabot**. Dependabot security updates
have a separate setting under **Settings → Advanced Security**.

## 2. Merge to `main`

Once the checks and review feedback are addressed, a maintainer adds the PR to
the merge queue. The queue runs the CI workflow on the queued merge commit,
including the cross-OS checks that PR pushes skip, and squash-merges it. The
merged commit becomes eligible for preview testing and publication.

The `ci.yml` workflow has PR, merge-queue, manual-dispatch, and reusable
workflow triggers, but no push-to-`main` trigger. CI does not run again on
`main` after the queue merges. The other workflows have their own triggers:

- [Markdownlint](.github/workflows/markdownlint.yml) and
  [Security Scanners](.github/workflows/security-scanners.yml) run on pushes
  to `main`.
- [Deploy Documentation](.github/workflows/docs.yml) builds and deploys when
  documentation or its build inputs change on `main`.
- Preview Release runs contract checks and Full Suite for its selected source
  commit, without repeating the PR CI test matrix.
- [Merge queue runner notice](.github/workflows/merge-queue-notice.yml) runs
  after each merge-queue CI run. When the queue dropped a PR only because a
  GitHub-hosted runner failed, it comments on the PR so the author knows it
  was not their change and a maintainer can add it back; it never changes the
  queue.

For explicitly approved full-suite testing before merge, a maintainer can run:

```bash
gh workflow run full-suite.yml --ref '<candidate-branch>' \
  -f 'ref=<exact-workflow-head-sha>' -f full_verification=true
```

This runs the full declared matrix, including native obligations, deterministic
tiers, production guards and all hosted live/release-contract jobs. Inspect
`full-suite-verification-result/full-suite-result.json` for
`purpose: "full-verification"`, `passed: true`, and no omitted jobs.
The result is PR validation, not release evidence. The flag is manual-only,
requires source equality with the selected workflow head, and cannot be combined
with `live_verification` or family/file filters.

For live-only testing before merge, use:

```bash
gh workflow run full-suite.yml --ref '<candidate-branch>' \
  -f 'ref=<exact-workflow-head-sha>' -f live_verification=true
```

To repeat only Codex coverage, use:

```bash
gh workflow run full-suite.yml --ref '<candidate-branch>' \
  -f 'ref=<exact-workflow-head-sha>' -f live_verification=true \
  -f verification_family=codex
```

The family choices are `all` (default), `claude-sdk`, `claude-tui`, `codex`,
`copilot`, and `opencode`. Scoped verification preserves the selected family's shard
identities and skips Windows release contracts. It cannot be requested for an
ordinary release-purpose run or through a reusable-workflow call.

This manual-only mode requires the source SHA to equal the selected workflow
head. It executes the selected hosted live coverage, including release contracts
when the family is `all`, using the existing isolated credential flow.
Native/deterministic/production-guard jobs are intentionally skipped. It does
not replace the ordinary CI checks. A newer dispatch on the same branch with
the same family and test selection cancels the older run, so redispatch after
each push instead of cancelling the previous head's run by hand.
Inspect `full-suite-live-verification-result/full-suite-result.json` for
`purpose: "live-verification"`, `verificationFamily`, and the live job results.
A successful run still has `complete: false` and is not consumed by stable
publication, even when run on `main`.
Normal Full Suite runs keep both verification flags false and accept the
requested ref, including an unmerged branch. They run all required jobs and
produce the ordinary `full-suite-result` artifact. For example:

```bash
gh workflow run full-suite.yml --ref '<candidate-branch>' \
  -f 'ref=<candidate-branch-or-sha>'
```

Every job uses the resolved commit SHA. Stable publication separately requires
a tagged commit on `main` and evidence from a trusted workflow on `main`;
a candidate-branch run does not qualify for publication.

To reproduce a deterministic failure on one fresh runner, dispatch the shared
deterministic workflow directly:

```bash
gh workflow run deterministic-tests.yml --ref '<candidate-branch>' \
  -f 'ref=<exact-source-sha>' -f runner=windows-latest -f tier=unit \
  -f unit-shard=1/1 -f 'diagnostic_filter=^t-tui-runtime$'
```

The manual-only `diagnostic_filter` is a filename regex. The unit tier requires
`unit-shard=N/M`; use `1/1` to select all unit files before filtering, or `7/12`
without a filter to repeat a whole unit shard. For smoke, integration or e2e,
omit `unit-shard`; its default is empty. Each dispatch uses one runner, closes
model gates, checks out the immutable source and retains sanitized logs under
`ci-deterministic-probe-<OS>`. These diagnostics do not qualify a full suite or
a release. Existing CI and Full Suite callers cannot pass this filter.

## 3. Let the nightly preview run

[Preview Release](.github/workflows/preview-release.yml) runs daily at
**22:00 Europe/Lisbon**. A maintainer can also start it from GitHub Actions
using **Run workflow** on `main`, or:

```bash
gh workflow run preview-release.yml --ref main
```

The workflow:

1. Selects a commit from `main` and runs packaging, type, lint and shell checks.
2. Dispatches [Full Suite](.github/workflows/full-suite.yml) as a separate run for native-terminal
   validation, required live harness shards and release-contract tests.
   Deterministic tiers and production guards run in PR/merge CI and remain
   available through manual `full_verification`.
3. Builds the release assets, checks native binaries and installer lifecycles,
   checks that an install of the last stable release updates to the new build
   with every harness project's hooks, refresh and doctor still working
   (`update-from-previous`), verifies checksums, and generates build provenance.
4. Publishes a GitHub **prerelease** for preview users after the gates pass.
   Preview publication leaves stable release discovery unchanged.

A failing Full Suite does not stop steps 3 and 4. The **Release tests** job
summary and the `preview-test-report` artifact list the failed legs, failed
jobs, and failing test cases. The published preview's notes open with a warning
and end with the same report. Full Suite retains its failed status in its own
run. **Release result** requires successful preview publication (or an
intentional skip), without requiring Full Suite to pass.

A failing `update-from-previous` job does not stop the preview either: the run
turns red, and the notes open with a warning and gain a line in the report. In
a stable release it holds publication back, like the lifecycle checks. Its log
names the harness and step that failed. Rerun the job only for a passing
problem such as a download that failed. A stable release runs on its tagged
commit, so a fault in the build needs the fix on `main` and a new
release-preparation PR, version and tag; the next nightly preview runs the
check again on its own.

PR/merge CI and manual Full Suite `full_verification` share
[one deterministic test definition](.github/workflows/deterministic-tests.yml).
Each call owns its checkout. Default PR CI includes Linux integration; the merge
queue and expanded manual CI also run deterministic E2E. Ordinary nightly and
release Full Suite runs do not repeat those tiers or production-guard jobs.

Hosted live coverage uses 27 jobs: on each existing OS, two Claude SDK shards
(five on Linux), three Claude TUI shards, one Codex shard, one Copilot CLI shard
and one opencode shard. Each shard runs
at most two files concurrently, restoring the checkout and application home
between files and retrying only a failed file after confirmed cleanup. Platform
preparation is independent, so Linux and Windows do not wait for macOS.

Live model tests are required Full Suite jobs and use the existing
`ai-pr-review` environment's `AWS_AI_PR_REVIEW_ROLE_ARN`. The `full-suite-result` artifact records the tested
commit, run identity, release purpose, coverage policy, job outcomes and
excluded families.
Required Full Suite jobs must all succeed for the suite to pass; disabled live
jobs fail it.
Documented provider exclusions remain explicit, so a successful job matrix is
not a claim that every possible test ran.

When the latest published preview already uses the same source commit, or was
built from a newer commit that contains it (an older run, retried or queued), the
workflow still runs its checks and tests, then skips the publication build chain
and publishes nothing.
For changed source the [planner](scripts/plan-preview-release.ts) allocates
`vX.Y.Z-preview.YYYYMMDD.N`, where `X.Y.Z` is
the next patch after the source version, the date is UTC, and `N` is a build
counter. This stamps the artifacts without editing source release metadata.
A run tests and publishes the commit it was started on. `main` receives merges
constantly, so planning and publication require only that the commit is still
on `main`, not that it is the tip, even if `main` moves before a runner picks
the run up. A revert does not stop it: to withdraw a commit a preview is
testing, cancel that run.

To try a published preview, follow the
[preview-channel instructions](docs/guide/18-install-and-lifecycle.md#release-channels).

## 4. Release to production from an approved source

The production channel is **stable**. By maintainer decision on 2026-09-26,
reversing the 2026-09-21 decision, stable publication requires a passing
release-purpose Full Suite for the exact tagged commit. Maintainers select a release-preparation
commit on `main` whose required branch checks passed and publish it through the
[Release workflow](.github/workflows/release.yml). Stable assets are rebuilt
from that commit; the workflow does not rename or republish preview binaries.

1. **Prepare the release in a PR.** Choose the stable version and update
   `core/tools/aidlc-version.ts`, the README badge, and the matching changelog
   entry together. Summarize changes since the previous stable release and
   include any upgrade instructions. Review and merge this PR to `main`.
2. **Confirm the release commit.** Verify that the release-preparation PR passed
   its required branch checks and select its exact commit on `main`. On that
   commit, run the Kiro CLI release journey on a machine with a signed-in Kiro
   CLI and post its one-line result as a comment on the release-preparation PR
   ([Kiro CLI release pass](docs/reference/09-testing.md)).
3. **Push the matching stable tag.** Tag that commit as `vX.Y.Z`, matching the
   version in `core/tools/aidlc-version.ts`. The commit must be contained in
   `main`, but it does not need to remain the tip.
4. **Monitor Release.** The tag push validates the tag and source, then reuses a
   passing Full Suite result for the tagged commit or runs the Full Suite
   itself, while it runs contract checks, builds native assets, and checks
   installers, lifecycle flows, checksums, and provenance. Publication waits for
   **Require a passing Full Suite** and runs through the `release` environment;
   complete any approval configured there.
5. **Verify publication.** Confirm the workflow succeeds and the stable GitHub
   Release contains the binaries, runtime archives, installers, `version.json`,
   checksums, and provenance bundle.

A passing `full-suite-result` from a successful preview of the release commit,
or from a manual `full-suite.yml` dispatch on `main` with `ref=<sha>`, is
reused. Without one, the release runs the Full Suite and takes hours longer, so
let the nightly preview build the release commit first when you can. A tag
outside `main` fails validation.

See [Creating a release](docs/reference/19-supply-chain-security.md#creating-a-release)
for tagging commands, asset details, and recovery guidance. The
[`release-pr.yml` workflow](.github/workflows/release-pr.yml) is a dispatcher
for the `v1` line; it does not prepare releases for `main`.
