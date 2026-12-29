# Governance

AI-DLC moves fast because a small group of maintainers can author, review, and
ship with little friction. This document writes down the lightweight
accountability that keeps that speed trustworthy — especially for the people and
engagements that depend on published releases. It mostly describes how things
already work, and names the few expectations that make those workings legible to
anyone who was not in the room.

## Roles and authority

Maintainers ([`MAINTAINERS.md`](MAINTAINERS.md)) hold merge and release
authority. The tooling — PR checks, the merge queue, and AIDA's advisory review
— informs their judgment; it does not replace it. AIDA never blocks a merge
([`CONTRIBUTING.md`](CONTRIBUTING.md)); the decision is always a maintainer's.

## Merging

- Maintainers may **self-merge** their own pull requests. Speed is a feature; a
  trusted author need not wait for a second reviewer when none is needed.
- Pull requests run the required checks; AIDA's advisory review runs for non-draft
  pull requests from same-repository branches targeting `main`.
- When a pull request is merged while an **open P0 or P1 finding** stands, the
  maintainer **records the decision with `/aida accept` or `/aida reject`** first,
  so the findings ledger shows a considered decision rather than an open gap.
  Decisions written only in prose are not applied to the findings ledger.

## Bypassing the merge gate

A small number of maintainers can bypass the required merge-queue gate. Bypass is
for genuinely time-sensitive or exceptional cases, **not the default path** —
routine changes go through the gate so the required checks complete on the merge
commit. A bypass used while a finding is open still follows the recording
expectation above.

## Releases

- **Previews** build automatically and carry their own validation report.
- A **stable release** is cut by a maintainer; its supply-chain integrity
  (provenance, attestation, checksums, and cross-platform install and
  upgrade-from-previous smoke) is verified automatically and blocks publication
  on failure. See [`docs/reference/19-supply-chain-security.md`](docs/reference/19-supply-chain-security.md).
- For a release that downstream users or field engagements depend on, a **second
  maintainer's sign-off on the promotion is recommended**, so no single person is
  the sole gate on what ships.
  <!-- Maintainers: make this required if your users rely on release stability. -->

## Security

Vulnerabilities are reported and handled privately per [`SECURITY.md`](SECURITY.md),
never through public issues.

## Changing this document

Governance changes are proposed by pull request and decided by the maintainers.
