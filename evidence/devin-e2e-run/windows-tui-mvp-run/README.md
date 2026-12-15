# windows-tui-mvp-run — environment and manifest

Attended end-to-end run of a greenfield Bun/TypeScript string-stats utility
in the Devin CLI TUI. An operator drove the visible Windows Terminal session,
answered questions, and approved gates. This was not an ACP or automated
end-to-end test run. See [SUMMARY.md](SUMMARY.md) for the verdict and limits.

## Environment

| Item | Value |
|------|-------|
| Date | 2026-12-15 UTC |
| Source checkout | `feat/devin-harness` at `bb41b4860`, clean before adding evidence |
| Install | Copy of `dist/devin/.` into a disposable Git project with an initial commit (`45dab3c`) |
| Host | Windows Server 2022 Standard x64, OS build 20348; Windows Terminal portable 1.25.3131.0; Windows PowerShell |
| Tools | Devin CLI `3000.17.16 (fd34b432f577)`, Bun `1.4.4` |
| Session model | `claude-haiku-5-5-medium` passed to `devin --model`; the TUI displayed `Claude Haiku 5.5 Medium`. Child model resolution was not measured. |
| Workflow settings | `mvp`; Guard Policy off from scope, Plan Approval and Summary Confirmation on |

## Rerun

Build with `bun scripts/package.ts devin`. Copy `dist/devin/.` into a
fresh Git project with a minimal `package.json` and `README.md` and make an
initial commit. Open PowerShell in Windows Terminal in that directory. If
`wt.exe` is not installed, extract the official Windows Terminal x64
portable ZIP and open `WindowsTerminal.exe`. Make sure Bun, Git and Devin
are on the terminal session's PATH before launching:

```powershell
devin --model claude-haiku-5-5-medium
```

Check `/hooks` (approve and restart the CLI if prompted), then run
`/aidlc --doctor`. Start the intent:

```text
/aidlc --scope mvp Build a small Bun/TypeScript string-stats utility with exactly 2 units: Unit 1 is the core stats library (word count, line count, char count) with unit tests; Unit 2 is a CLI wrapper that reads a file or stdin and prints stats with CLI tests.
```

Confirm that the Unit DAG contains exactly the library and the CLI that
depends on it before approving either code plan. Answer each approval prompt
through the TUI, using `/aidlc` to resume if the session stops between
stages. After completion, check `/aidlc --status`, `bun test` and
`bun test --coverage`.

## Artifacts

| File | What it is |
|------|------------|
| `README.md` | Environment, reproduction steps and sanitization notes |
| `SUMMARY.md` | Verdicts, run deviations and limits |
| `01-results.txt` | Selected TUI, engine audit, final state and local test results |
| `MANIFEST.sha256` | SHA-256 of every other file in this directory |

This text-only evidence follows the
[retained-artifact policy](../../../docs/reference/research/devin/14-regression-and-evidence.md#retained-artifact-policy).
The extracts omit home and project paths, host and session identifiers,
message IDs and steering token values. No raw transcript, screenshot,
session database, generated state/audit tree or project snapshot is retained
in the repository.
