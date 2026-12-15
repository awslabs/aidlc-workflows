# windows-tui-mvp-run — verdicts

The attended Windows Terminal run reached `WORKFLOW_COMPLETED` under
`mvp`. The Unit DAG contained exactly two Units before every Plan Approval,
including the revised CLI plan. Both Units were verified and approved.
The completion audit recorded 20 completed stages; the final
`/aidlc --status` reported `Completed` and 17/17 (100%) with two named
skips. These are the two observed counts, not interchangeable measures.

The final `bun test` and `bun test --coverage` each exited 0 with
42 passing tests across two files. Line coverage was 90.91% overall,
81.82% for the CLI and 100% for the core library. See
[`01-results.txt`](01-results.txt) for the selected output.

## Windows findings

- `wt.exe` was unavailable on this host. The official portable Windows
  Terminal launch worked with Windows PowerShell, and Devin displayed
  `Claude Haiku 5.5 Medium` in the visible TUI.
- `/hooks` showed 16 loaded hooks. Initially Devin treated
  `/aidlc --doctor` as a request to explain the diagnostic; explicitly asking
  it to execute the packaged diagnostic in the TUI returned zero problems
  and zero warnings.
- The local Devin database existed at `%APPDATA%\devin\cli\sessions.db`.
  It was checked for existence only, not exported or used to infer child models.
- Windows Git had `core.autocrlf=true` and warned that LF would be replaced
  by CRLF in the scratch checkout. The initial commit succeeded. These
  warnings are distinct from harness or hook failures.
- In the outer Git Bash shell, Windows `find.exe` resolved before GNU
  `find`, and Windows `sort.exe` before GNU `sort`. This affected operator
  inspection commands, not the PowerShell TUI.
- Bun's coverage table used Windows path separators (`src\cli.ts` and
  `src\stats.ts`). The project tests exercised the CLI entry point with
  both a file and stdin on Windows.

## Run deviations

- Refined Mockups was skipped by the operator because the CLI has no screens.
  Infrastructure Design was skipped for both local-only Units.
- The operator chose to review each Construction checkpoint. The conductor
  recorded the setting but left the question open; after `/aidlc` resumed the
  idle session, it recorded the earlier answer and routed to Unit 1.
- The conductor initially wrote Unit 1 NFR Design artifacts before summary
  confirmation. The engine did not open the review, and the conductor went
  back to ask for confirmation.
- The conductor initially registered the checkpoint verification command
  from the Unit directory. Registration succeeded after it wrote the command
  file at the intent record root, then asked the operator to approve `bun test`.
- The first Unit 2 verification passed, but its tests only ran the CLI in a
  child process, so Bun did not report coverage for the CLI. The operator
  requested changes rather than waiving the 80% line-coverage floor. A
  code-only reopen did not change the next route: the engine returned to
  Unit 2 NFR Requirements after the checkpoint rejection. The run followed
  that route, repeated NFR Design summary confirmation and Plan Approval,
  and recorded fresh NFR Requirements and NFR Design reviews before verification.
  The revised CLI retained the subprocess tests and added in-process tests
  to measure coverage without changing the threshold.
- With Guard Policy off, the conductor edited Domain Design, Units
  Generation and Contract Design documents after review. The TUI reported
  the changes and still offered approval. This is not a strict review-freeze
  validation.
- Build and Test passed its smoke checks without writing outside the scratch
  project. The operator denied the first smoke command because it included an
  unnecessary root-relative write, then resumed with `/aidlc`. The gate was
  approved with the unresolved Unit 1 traceability target-format findings
  disclosed. Standalone TypeScript type checking was not run in the
  dependency-free scratch project.
- CI Pipeline ran locally in the scratch project, which had no remote or
  hosted CI. Its script ran the build smoke check and coverage suite; the
  operator checked the coverage floor from the printed table. The phase
  boundary initially failed on Unit 1 traceability. After the conductor
  replaced annotated target strings with single paths, the cross-Unit
  sensor passed with no uncovered IDs. The engine did not require a new
  Unit 1 approval for that edit with Guard Policy off. The refreshed pass
  was visible in the TUI and recorded in the phase-boundary verdict, but
  the round's earlier failure remained in the generated check table and
  findings section. Final status still flagged the post-stage edit.

This run does not establish unattended completion, strict guard enforcement,
effective child models, or hosted CI execution.
