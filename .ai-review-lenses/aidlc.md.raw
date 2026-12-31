**P2 candidate: on Windows, the recovery step's file hides carried flags from the code that reads `carried` after it, so the printed `approve` step is refused when run and a Unit skip loses its `--message`**

Evidence: `core/tools/aidlc-state.ts:1496-1498` and `:1545-1546` (changed lines). The readers are at `core/tools/aidlc-state.ts:1553-1556` and `:1582-1583`. The refusal they lead to is at `core/tools/aidlc-orchestrate.ts:28144-28145`. Test gap: `tests/unit/t242-state-transition-guard.test.ts:2619-2621`.

Problem:
- **How it happens.** When any carried value has no portable spelling on Windows, `portableCarried` now returns `carried = ["--decision-file", <file>]`. The file holds every carried flag. The rest of `ownedTransitionStep` still decides things by looking inside `carried`, and those flags are no longer there.
- **Approve.** A direct `aidlc-state.ts approve feasibility --user-input "Approve" --reason "Looks great!"` is refused, which is the path #2652 adds. Line 1582 computes `theirWords = approves && !carried.includes("--user-input")`. That is now `true`, so the printed step adds `--user-input "<their choice>"` on the line. The fill text also asks the agent to supply the person's choice, even though the file already holds the choice they made. The agent fills the slot and runs the step exactly as printed. `reportArgsWithDecisionFile` then refuses it with "Pass --user-input either on the line or in the decision file, not both." So the step the tool printed is wrong, and it takes a second, corrected run.
- **Unit skip.** `skip <stage> --unit u --message 7 --reason "<value with ! or %>"` behaves the same way. Line 1553 runs `carried.indexOf("--message")`, gets -1, and the skip report is printed without the person's `--message`. The decision file it just wrote is never named in the step.
- **Other non-report paths.** A whole-stage skip, a slug that isn't a stage, or the `--change` reopen also write a file into `request-text/` that nothing names or spends. This happens because `portableCarried` runs before the code knows whether the step will use the carried values at all.

Impact: P2. The person meets this only on Windows, and only after the agent made a direct state-tool call that got refused. That is the recovery path, not the normal gate. The refusal that follows names the conflict, so there is a way on. Still, the printed command is wrong once, and the agent is asked to fill a choice the tools already recorded. The Windows test's approve case only carries `--reason "costs $5"`, so it never exercises a carried `--user-input` or a Unit skip.

Suggested fix: decide the step's line arguments from the carried pairs before swapping them for the file:
- compute `theirWords` from the original `carried`, not the file-substituted one;
- for the Unit skip, take `--message` from the original pairs; it is portable, a message id;
- call `decisionFileFor` only on the branches that actually print a report carrying those values (after `isStage` / branch selection).

Add a Windows case for `approve --user-input "Approve" --reason "x!"` that runs the printed step and checks it is accepted, plus one for a Unit skip with `--message`.

[LENS-REVIEWED] aidlc 6693225aca3f5bc44acdba79ccc1d5c9f62a1853
