**User-visible change.** Windows users meet this change most. Their conductor's shell might be cmd.exe, PowerShell or Git Bash. Today a gate decision whose reason contains `%NAME%`, `!NAME!` or a line break has no way into `report`. When a direct `aidlc-state.ts approve|reject` call is refused, the printed recovery step swaps the reason for a `<their words>` slot, and the agent has to fill it and quote it correctly for its shell.

With this PR, the state tool writes a decision file itself and names it in the step, so the step can be run exactly as printed. For example: `report --stage feasibility --result rejected --user-input "Request Changes" --decision-file aidlc/.aidlc-engine/request-text/decision-feasibility-<chat>.json`. The stage protocol also gains a bullet telling the agent to write `decision.json` with its file tool on the normal gate path.

On the plain reject path this is a real improvement: one fewer slot to fill, and the person's words reach the record whole. One problem remains: two branches of the state tool still look inside the carried flags after they have been moved into the file.

**P2 candidate: once the carried flags move into the decision file, the printed approve and Unit-skip steps no longer see them (refused approval, dropped `--message`)**

Evidence: `core/tools/aidlc-state.ts:1496-1498` (when one value can't be written portably, `portableCarried` now returns only `["--decision-file", file]`), `core/tools/aidlc-state.ts:1545-1546` (`carried = portable.args`), and these unchanged lines that read it: `aidlc-state.ts:1582-1583` and `aidlc-state.ts:1553-1556`. The refusal is at `core/tools/aidlc-orchestrate.ts:28144-28145`. The tests at `tests/unit/t242-state-transition-guard.test.ts:2620-2621` only cover an approve call that carries no `--user-input`.

Problem:
- **Approve.** On Windows, a refused `aidlc-state.ts approve feasibility --user-input "Approve" --reason "costs $5"`:
  - `carriedDecisionArgs` keeps `--user-input Approve`.
  - `$5` can't be spelled the same way in all three shells, so all the carried flags, including `--user-input`, go into the file.
  - `theirWords` then checks the collapsed list, finds no `--user-input`, and adds `--user-input "<their choice>"` to the line.
  - The step tells the agent to fill `<their choice>` and run it. `reportArgsWithDecisionFile` then refuses with "Pass --user-input either on the line or in the decision file, not both." and nothing is recorded.
  - Before this head, the step carried `--user-input "Approve"` inline and showed no `<their choice>` slot.
- **Unit skip.** A refused `skip <stage> --unit U --message 7 --reason "<value with % or !>"`:
  - `carried.indexOf("--message")` is now -1, so the printed skip report quietly leaves out `--message`, the message the person asked in.
  - The decision file is written anyway and the step never names it. The same happens on every branch that ends in plain `next`, which leaves unused files in `request-text/`.

Impact: Windows users whose agent called the state tool directly with one of these values. The printed step is wrong: there is an extra slot to fill, and the run is refused and needs a second, corrected attempt. Or, for the skip, the person's message pin is dropped. The refusal does name a way forward, and the path needs Windows plus a refused direct call, so P2.

Suggested fix: compute `theirWords` and the skip's `--message` from the original `carriedDecisionArgs(rest)`, not from `portable.args`, or have `portableCarried` return the original flags beside the rendered ones. Only write the file on the branches whose step names it (the reject and decision-report branches). Add a Windows test for approve with `--user-input`, and one for a Unit skip with `--message`.

**P3 candidate: the new stage-protocol rule applies on every platform, so a reason with an apostrophe costs an extra file write everywhere**

Evidence: `core/aidlc-common/protocols/stage-protocol.md:407`, compared with `docs/guide/12-cli-commands.md:227-256`, which limits the same idea to Windows and Kiro.

Problem: the bullet sends the decision through a file whenever a choice or reason contains "a quote", `$`, `!`, `&` and so on. It says nothing about platform. On macOS or Linux with Claude Code, a reason like "don't need auth" or "costs $5" now takes a Write call plus the report, instead of the single-quoted inline report the protocol already describes. The Write call also triggers the PostToolUse Write hooks. Meanwhile the guide tells users this path is for shells that can't carry the value. The bullet's wording ("**A decision no shell can carry** →") also sits in the list of answers next to Approve, Request Changes and Accept as-is, so it reads like a fourth gate answer.

Impact: this is a small, certain cost on every harness for a common kind of reason, and the protocol text loaded at every stage contradicts the guide. It breaks nothing, so P3.

Suggested fix: limit the bullet the same way the request-file rule is limited (Windows shells and Kiro), or fold it into the Request Changes and Approve bullets as a one-line "where your shell can't carry it" clause. That keeps the existing inline path for POSIX shells.

[LENS-REVIEWED] user-experience 6693225aca3f5bc44acdba79ccc1d5c9f62a1853
