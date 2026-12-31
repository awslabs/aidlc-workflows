**P2 candidate: The Windows recovery step for a direct `approve` that carried `--user-input` prints a report the engine refuses**

Evidence: `core/tools/aidlc-state.ts:1496-1498` (new: when any carried value has no portable spelling, every carried argument goes into the decision file, `--user-input` included, and the line gets only `["--decision-file", file]`), together with `core/tools/aidlc-state.ts:1582-1583,1595-1597` (`theirWords = approves && !carried.includes("--user-input")` now looks at that rewritten `carried`). Also `core/tools/aidlc-orchestrate.ts:28144-28145` (new: a flag both on the line and in the file is refused).

Problem:
- On Windows, an honest agent makes a direct call such as `aidlc-state.ts approve feasibility --user-input "Approve" --reason "costs $5"`, and the call is refused.
- `carriedDecisionArgs` keeps `--user-input Approve --reason "costs $5"`. The `$` makes the value unportable, so `decisionFileFor` writes both pairs to the file, and `carried` becomes `["--decision-file", file]`.
- `carried.includes("--user-input")` is now false. So the step also puts `--user-input "<their choice>"` on the line and tells the agent to fill in the option the person picked, which the call already carried.
- The agent runs the step as printed. `reportArgsWithDecisionFile` sees `--user-input` on both sides and refuses: "Pass --user-input either on the line or in the decision file, not both." Nothing is recorded.
- Before this head, the base kept `--user-input "Approve"` on the line, and the step did not slot it.

Impact:
- Who meets it: a Windows run where the agent's refused direct `approve` carried both the person's pick and a reason holding `$`, `!` or `%`. The printed recovery command fails the first time.
- Why P2: this recovery path is off the normal gate path, and the refusal names the conflicting flag, so the agent can fix the file or the line and re-run. One extra round, no lost decision.

Suggested fix: decide `theirWords` from the original carried arguments (`carriedDecisionArgs(rest).includes("--user-input")`), not from the portable rewrite. Or leave out of the decision file any flag the step already prints on the line. The same check applies to whatever `requestChangesReportCommand` adds for `reject`.

---

**P2 candidate: A refused one-Unit `skip` with an unportable carried value loses `--message` from its step, and leaves an engine-written decision file nothing names**

Evidence: `core/tools/aidlc-state.ts:1545-1546` (new: `portableCarried` runs and writes the decision file before the branch is chosen) and `core/tools/aidlc-state.ts:1552-1557` (the Unit-skip branch still reads `carried.indexOf("--message")`).

Problem:
- On Windows, a direct `aidlc-state.ts skip <stage> --unit api --reason "skip it!" --message 7` is refused.
- `portableCarried` sees the unportable reason, writes `decision-<stage>-api-<chat>.json`, and returns `["--decision-file", file]`.
- The skip branch looks for `--message` in that list, finds nothing, and prints `report ... --result skipped --reason <fixed>` with no `--message 7`. The message the person asked in no longer reaches the skip report.
- The decision file is never named in the step, so it is never spent and stays in `request-text/`.
- In the base, `--message 7` stayed on the line, because a message id is portable.

Impact:
- Who meets it: a Windows recovery after a refused direct Unit skip whose carried reason holds `!`, `%` or `$`.
- Why P2: it is off the normal path. The report's own message checks name a way on. It is a regression in the step this head changes.

Suggested fix: build the decision file only in the branches whose report actually carries the decision arguments (approve, revise, gate-start, reject). Keep the raw `carriedDecisionArgs(rest)` for the skip branch's `--message`.

---

**P2 candidate: The protocol's single fixed `decision.json` name can carry another chat's decision into a corrected re-run**

Evidence: `core/aidlc-common/protocols/stage-protocol.md:407` (every gate writes `aidlc/.aidlc-engine/request-text/decision.json`), `core/tools/aidlc-orchestrate.ts:28116-28120` (a refused report leaves the file "for the corrected re-run"). Compare `core/tools/aidlc-state.ts:1539-1545`, where the engine's own writer scopes the name by stage, Unit and chat.

Problem:
- The engine keeps the file after a refused report so that the same command can be re-run.
- With a second chat on the same work (an in-scope shape), this can go wrong in plain sequence, with no race needed:
  1. Chat A's report is refused, and its `decision.json` stays.
  2. Chat B writes its own `decision.json` for its gate.
  3. Chat A re-runs the same command, as the refusal invites.
- A's gate then records B's reason or finding dispositions as A's person's decision. The `--stage` on A's line is still A's, so nothing flags the mix.

Impact:
- Who meets it: two chats working at gates on the same project, where one chat's report is refused in between.
- Why P2: the outcome is a wrong record, but it needs that interleaving, so it is off the normal path. The engine already avoids it for the files it writes itself.

Suggested fix: have the protocol name the file per gate the same way `decisionFileFor` does (for example `decision-<stage>[-<unit>].json`), so the agent's file and the engine's file follow one naming rule.

[LENS-REVIEWED] direction 6693225aca3f5bc44acdba79ccc1d5c9f62a1853
