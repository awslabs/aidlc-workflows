# Governance

AI-DLC moves fast because a small group of maintainers can author, review, and
ship with little friction. This document writes down the lightweight
accountability that keeps that speed trustworthy — especially for the people and
engagements that depend on published releases. It mostly describes how things
already work, and names the few expectations that make those workings legible to
anyone who was not in the room.

## Roles and authority

Any account with repository write access can merge a queued pull request and
promote a release; the maintainers ([`MAINTAINERS.md`](MAINTAINERS.md)) are the
people who answer for how that authority is used. The tooling — required
checks, review-thread resolution, the merge queue, and AIDA's advisory review —
informs their judgment; it does not replace it. AIDA never blocks a merge
([`CONTRIBUTING.md`](CONTRIBUTING.md)); the decision is always a maintainer's.

## Merging

- Maintainers may **self-merge** their own pull requests. Speed is a feature; a
  trusted author need not wait for a second reviewer when none is needed.
- Pull requests run the required checks; AIDA's advisory review runs for non-draft
  pull requests from same-repository branches targeting `main`.
- When a pull request is merged while an **open P0 or P1 finding** stands, the
  maintainer **records the decision with `/aida accept` or `/aida reject`** first,
  so the findings ledger shows a considered decision rather than an open gap.
  A finding a later push fixed is cleared by re-running the review, not by
  rejecting it. Decisions written only in prose are not applied to the ledger.

## Bypassing the rules on `main`

A small number of maintainers can bypass every rule on `main`, the merge queue
included, and push to it directly. Bypass is for genuinely time-sensitive or
exceptional cases, **not the default path** — routine changes go through the
queue so the required checks complete on the merge commit. A bypassed change
gets a Full Suite run afterwards, and a bypass used while a finding is open
still follows the recording expectation above.

## Releases

- **Previews** build automatically and carry their own validation report.
- A **stable release** is cut by a maintainer, who reads the preview's test
  report before selecting it: promotion does not rerun the test suite. Its
  supply-chain integrity (provenance, attestation, checksums, and cross-platform
  install and upgrade-from-previous smoke) is verified automatically and stops
  publication on failure. See [`docs/reference/19-supply-chain-security.md`](docs/reference/19-supply-chain-security.md).
- A **second maintainer's sign-off on the promotion is recommended**, so no
  single person is the sole gate on what ships. The `release` environment has no
  required reviewers today; adding them is how to make this binding.

## Security

Vulnerabilities are reported privately to AWS Security
([`CONTRIBUTING.md`, Security Issue Notifications](CONTRIBUTING.md#security-issue-notifications)),
never through public issues.

## Changing this document

Governance changes are proposed by pull request and decided by the maintainers.
