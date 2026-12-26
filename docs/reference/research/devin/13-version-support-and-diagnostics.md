# Version baseline, binary discovery, and diagnostic evidence

**Finding:** DEVIN-13. **Status:** Implemented checks; not a full compatibility certification. **Source baseline:** `79cf8498`; hook-dispatch, session-linked evidence, and native-trust rows at `dafdaa99` plus the change set that landed with them. **Fact-checked:** 2026-09-22 (doctor rows, install layouts, and test hermeticity re-verified during the PR #996 Item 7 work); 2026-10-09 (compiled-dispatch doctor rows); 2026-10-10 (macOS bundled path externally observed); upstream-merge 2026-10-13.

## Why this was needed

The port needed one support-floor definition and useful fresh-install diagnostics. A missing PATH entry, a broken binary, a successful historical hook run, and current hook approval must not be conflated.

## Current implementation

DEVIN_MIN_VERSION is [3000, 11, 1]; DEVIN_MIN_VERSION_STRING derives from it. Config diagnostics, AI-DLC doctor, and the opt-in live status test consume that shared baseline. The floor is the first build that grants `write` to custom profiles through `allowed-tools` (see [DEVIN-07](07-subagent-lifecycle-and-ensemble.md)).

The ACP initialize response can carry `agentInfo.version` to the Desktop client, but it is not part of the documented hook payload or environment and doctor cannot read it from the session it is checking. A fresh ACP probe would identify a new connection, not the active chat. Doctor leaves the Desktop row as discovery only and points to the [manual bundle check](../../../guide/harnesses/devin.md#check-the-devin-local-version).

checkDevinVersion searches PATH only (the standalone CLI) and invokes the discovered binary's --version with a bounded timeout. Missing, nonzero exit, timeout, malformed output, below-floor, exact-floor, and newer versions are distinct outcomes. A missing standalone CLI is an advisory warning — Devin Desktop-only use is supported — while a discovered binary that is broken, unparseable, or below the floor is a hard failure even when Desktop is also installed. The separate `Devin host availability` row owns the hard failure when neither host exists.

The same fact is reported twice on a Devin project: the shared machine-section `Harness CLI: devin …` row (warn when missing or below floor; the shared floor in `HARNESS_CLI.devin.minimumVersion`) and the Devin-specific `devin CLI …` row. The Devin-specific row adds a bounded timeout and distinct error classes; like the shared row, a missing standalone CLI now warns rather than fails, because host availability is the row that turns neither-host-found into a red doctor.

Desktop discovery checks the actual editor application — `%LOCALAPPDATA%\Programs\Devin\Devin.exe` then `%ProgramFiles%\Devin\Devin.exe` on Windows, `/Applications/Devin.app` then `~/Applications/Devin.app` on macOS, `/usr/bin/devin-desktop` then `/usr/share/devin-desktop/devin-desktop` on Linux (the official `devin-desktop` package's launcher/application paths) — never an internal bundled CLI binary, which proves nothing about whether the editor is installed. It does not verify that Desktop launched or hosted the current session; a PATH success also does not identify Desktop's own runtime. The row was exercised live on 2026-09-23 in `evidence/devin-e2e-run/desktop-local-run/` — an attended Devin Desktop (Devin Local) session on native Windows where all three host rows passed and a full express workflow completed; Desktop execution itself is evidenced there by the audit/state records, not by this row.

Observed install layouts (2026-09-22): the Windows candidates were corrected against a real install — the Desktop-bundled CLI lives at `%LOCALAPPDATA%\Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe` (`devin 3000.10.31` observed) and the standalone Windows CLI at `%LOCALAPPDATA%\devin\cli\bin\devin.exe` (`devin 3000.4.25` observed); the previously probed `%LOCALAPPDATA%\Devin\devin.exe` and `%ProgramFiles%\Devin\devin.exe` do not exist there. The macOS `.app` candidate is now externally observed: the PR #996 reviewer's macOS install (Devin.app 3.7.25, bundle id `com.exafunction.windsurf`) holds a 148 MB arm64 `devin` reporting `3000.4.25` at `/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin`, not on `PATH` — while their standalone CLI reported `3000.6.12` (external observation, not verified on a machine we control). Bundled-versus-standalone skew therefore ran both ways: on the verified Windows install the bundled `3000.10.31` was ahead of the standalone `3000.4.25`; on the reviewer's macOS the bundled `3000.4.25` lagged the standalone `3000.6.12`. That is exactly why the version floor is checked against `PATH` only and doctor never reads the bundled binary. The Linux paths `~/.local/share/Devin/` and `/opt/Devin/` were guessed candidates at that date (unverified); current candidates come from the official `devin-desktop` package layout. Docs only say the CLI is "bundled with Devin Desktop" and can be added to PATH via an admin-enabled Command Palette action; no path is documented (`enterprise/team-settings.mdx`, `enterprise/windsurf-auth.mdx`).

After a successful core SessionStart hook and an actual SessionStart payload, the adapter writes .devin/.aidlc-session-start.local.json with `lastRun`. Since 2026-10-09 it also writes `sessionId` when the payload carries a `session_id`. The marker is gitignored and never pre-seeded in the distribution. Failed marker writes warn but do not suppress context output.

Doctor requires a canonical timestamp in that marker. If the file is absent (`ENOENT`) and neither a `HUMAN_TURN` nor a hook heartbeat is on record, the evidence row warns rather than fails. An absent marker after either signal, or an unreadable or malformed marker, fails the row. The separate hook-liveness check still fails when the workflow has progressed locally without hook heartbeats.

Doctor does not create evidence, impose a time-based expiry, query current hook approval, or resist manual fabrication. A valid marker passes only the historical execution-evidence check, with one exception: the session-linked staleness warning. When the marker has a `sessionId` and the newest `Session`-tagged `HUMAN_TURN` audit row belongs to a different session and is strictly later than `lastRun`, the row becomes a non-failing warning (`… recorded a human turn at … with no SessionStart evidence; hooks may not be dispatching`). Timestamps are compared as parsed instants: audit rows are second-precision and the marker is millisecond-precision, so a plain string comparison would order them wrong. The link uses `HUMAN_TURN` because record-human-turn runs on the dispatcher's internal route and kept recording while every other core hook failed (DEVIN-06). Heartbeat age was rejected as the signal, because a normal long session always has heartbeats newer than its SessionStart. Markers without `sessionId` (written before this change) and projects with no session-tagged turn keep the plain historical pass.

Observed 2026-09-23: `/hooks` is a CLI-only command — Desktop's Devin Local session returns "Unknown command"; the Desktop-native equivalent is the **Open customizations** surface (new-tab menu or session context menu), which lists loaded rules, skills, hooks, MCP servers, and plugins. Both surfaces list loaded hooks; neither is an approval screen. The Devin manifest does not set `hookActivation.notRunYet` because the SessionStart evidence row already covers this case. Its shared `recovery` advice reads: "Fully quit and reopen Devin (/clear is not enough) and accept AI-DLC's hooks if Devin asks. To see whether they are loaded, use Open customizations in Devin Desktop or /hooks in Devin CLI. Then run doctor again."

The `Devin hook dispatch` row, emitted just before the evidence row, is the functional check the evidence row cannot be. It imports the adapter the install would run (`resolveHookPath("aidlc-devin-adapter.ts", "devin", projectDir)`). For each of its `CORE_HOOK_FILES`, it builds the compiled-mode argv with `coreCommand(file, "aidlc")` and resolves it through the dispatcher's own `resolveAction(argv, true)`. The row requires `type: "hook"` with the expected name and the hook file beside the adapter. For `record-human-turn` it instead requires the internal route naming an existing file. No hook executes, so the probe writes no heartbeats or audit rows that would fake liveness evidence. Outcomes: pass (`all 16 core-hook commands … resolve`); fail naming the first broken command, e.g. `` `aidlc hook validate-state` → error: unknown command 'hook' ``; or fail when the adapter cannot be loaded. The no-marker fix text now says to fix a failing dispatch row first, because the old text sent a dispatch failure to hook approval.

Two other shared doctor rows changed with the `b8d9bdc3` merge (2026-10-09). A non-advisory hook drop whose latest line is under 24 h old now reports as a warning row — "Hook failures, the latest within the last day: …" — visible without `--verbose`; older drops stay advisory, the testing-contract-repair historical warning row is unchanged, and doctor skips legacy wait/carve-out lines left in old `continue-workflow.drops` files (they now live in `continue-workflow.trace`, DEVIN-11). And the multi-harness coexistence row is now upstream's `harnessTreeVersionsCheck`: trees on one release with an active workflow give the advisory pass, trees on different releases warn with the config commands that bring them level; `.devin` trees are discovered through `discoverProjectHarnesses`.

For existing installations, update adapter and doctor together, preserve local policy, merge the ignore entry, and restart to collect actual SessionStart evidence. Do not fabricate the marker or infer approval from workspace trust.

### Why doctor missed the compiled-dispatch defect

Recorded from `evidence/devin-e2e-run/compiled-hook-dispatch-run/` (2026-10-08, native binary built from `dafdaa99`, `devin 3000.11.3` on PATH, no live Devin session). Before the rows above existed:

- **No row ran or resolved a hook.** The only functional signals were the SessionStart marker and the hooks-health heartbeats, and both are written only when a core hook succeeds.
- **D1, fresh install:** the evidence row failed (`no valid SessionStart marker`), but its fix pointed at hook approval, so the dispatch failure would have been misdiagnosed.
- **D3, stale marker:** after one good SessionStart, old-argv SessionStart, validate-state, and guard runs left `lastRun` and `validate-state.last` unchanged, and the evidence row stayed `ok`. A project last used from source and then switched to the binary looks healthy on that row.
- **The overall doctor exit was 1 in D1–D3,** but for unrelated reasons. The fixtures were release-tree copies, not `aidlc config` installs, so `Installed runtime` and `Command pointer` failed. `Native command trust` also failed with `native hooks missing, native permission/trust missing` on a correctly configured `.devin/`, a separate doctor gap (DEVIN-04). "Doctor green" in the original report therefore means the SessionStart evidence row, not the exit code.

## Evidence and limits

t334 exercises injected discovery/execution and numeric comparison. t294 checks the shared diagnostics floor. t331 drives the spawned doctor through a `devin` PATH shim (t150 codex pattern), so the version row, the shared `Harness CLI` row, and the exit code are pinned in pass, below-floor, and unparseable states on any machine — including one with no Devin installed; the missing-CLI and Desktop-editor branches stay in t334 because the macOS Desktop editor candidate is an absolute path no env var can redirect. t331/t332 exercise absent/valid/invalid markers and adapter behavior in fixtures. None is an authenticated live-host, organization-model, Desktop, or complete workflow certification.

The opt-in status test covers only no-workflow status and absence of workflow scaffolding. A skipped test is not a passing live compatibility check; see DEVIN-14.

Harness-roster pins: Devin occupies option 5 of the setup wizard's harness list, so upstream-authored tests that pin menu positions expect Kiro CLI at 6 and Kiro IDE at 7 (t299 first-run wizard, t304 round-18 acceptance), and t-skill-title-in-plain-words expects 8 shipped `SKILL.md` files. These pins encode the roster, not behavior — every upstream merge must re-shift them.

## Regression and upgrade checks

| Case | Expected contract | Evidence or gap |
| --- | --- | --- |
| Version boundaries | All consumers share the same numeric floor and reject known old or broken binaries | t334-devin-version; t294-config-diagnostics; t331 test 9d (spawned doctor, shimmed floor/below-floor/unparseable) |
| Host-CLI independence of the deterministic tier | Unit tests pass identically with Devin absent, below floor, or at floor | t331 tests 9/9d via `PATH` shim; verified 2026-09-22 by running the Devin unit family with `devin` removed from PATH |
| Discovery | Standalone CLI is PATH-only; the Desktop editor is a separate row over OS-appropriate application paths (`devin-desktop` package paths on Linux); neither claims launch/session execution; the Windows LOCALAPPDATA editor path matches an observed install and reported `found` in the attended Desktop run, ProgramFiles/macOS/Linux unverified | t334 matrix and candidate lists; `evidence/devin-e2e-run/desktop-local-run/` (2026-09-23, native Windows, `devin 3000.11.1`) |
| Missing or invalid execution marker | Doctor warns when the marker is absent without a human turn or heartbeat, and fails when either is present or the marker is unreadable or invalid. Doctor and packaging do not create the marker | t331 doctor/ignore tests |
| Valid SessionStart | Successful target writes/refreshes canonical timestamp; failed core or wrong event does not | t332 SessionStart cases |
| Current approval or revocation | Do not infer from historical lastRun; inspect actual host behavior | Live verification gap; no supported approval-state API established |
| Adapter↔dispatcher contract | The dispatch row passes on the shipped tree and fails, naming the command, when the adapter the doctor resolves emits a bare `hook`; it never runs a hook | t331 `9e`. Live-binary coverage of the same contract comes from the t238 build gates (DEVIN-06) |
| Session-linked staleness | A newer `HUMAN_TURN` under another session warns; same session, a same-second truncated timestamp, or a marker without `sessionId` keeps the pass row | t331 `9f` (four sub-cases); t332 `2`/`2a` assert `sessionId` in the marker. Live gap: no attended Devin session has produced the warning |

## Open questions — platform verification pending a later execution

| Question | What is known | Evidence needed to close it |
| --- | --- | --- |
| Does the `devin.cmd` PATH shim drive the spawned doctor on native Windows? | The mechanism mirrors t150's `codex.cmd` shim, and `Bun.which` honoring a supplied `PATH` is verified on Bun 1.3.14 — but t331 tests 9/9d have only run on Linux/WSL2 | One `bun test tests/unit/t331-devin-packaging.test.ts` run on a native Windows host |
| Is `/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin` the real macOS Desktop-bundled CLI path? | Yes per an external observation — the PR #996 reviewer found exactly that file on their macOS install: Devin.app 3.7.25, bundle id `com.exafunction.windsurf`, a 148 MB arm64 `devin` reporting `3000.4.25`, not on `PATH`. It is still not verified on a machine we control | A macOS machine with Devin Desktop installed to re-check directly |
| Do the Linux candidates `/usr/bin/devin-desktop` and `/usr/share/devin-desktop/devin-desktop` exist on a real install? | They follow the official `devin-desktop` package layout; docs mention Devin Desktop on Windows/Linux via Command Palette (`Ctrl+Shift+P`); no Linux install observed | A Linux Devin Desktop install to inspect, or vendor confirmation |
| Can a spawned doctor ever assert "binary missing" hermetically? | No — the macOS candidate is an absolute path no env var can redirect, so that state stays t334-only; any future `AIDLC_DEVIN_*` discovery override would have to be designed as a documented seam, not a test backdoor | Only if a redirectable discovery seam is deliberately introduced |

## Superseded approaches and history

Build-dependent behavior changes recorded so far: 3000.11.92 flips `read_config_from` precedence to false-wins-at-any-layer (user ≤3000.11.3) and delivers `.devin/rules` regardless of the windsurf switch — both DEVIN-04; doctor's user-layer row is version-aware (`devinUserLayerOverridesProject`, floor `DEVIN_PROJECT_FALSE_WINS_VERSION = [3000,11,92]`). 3000.11.228 (the build on this host on 2026-10-27) ran the human-driven ACP intent with no new build-dependent difference in what that run exercised (ACP wire contract, `ask_user_question` elicitation, permission options, `UserPromptSubmit`/`PostToolUse` `additionalContext`, subagent `model: inherit`); it was not re-probed for the import or rules-delivery changes above. Neither changes the selected support floor — the shipped floor stays `3000.10.21` by owner decision, and `windsurf:true` is shipped precisely so ≤3000.11.3 still delivers `.devin/rules`.

`801507ad` introduced the version/discovery helper. `5e3fcfce` unified and raised the floor. `a51bf1eb` replaced the unconditional fresh-install hook reminder with historical execution evidence. `6e208f7b` repaired the diagnostics test's literal-type inference.

The 2026-10-09 change set added the `Devin hook dispatch` row, the `sessionId` marker field and session-linked warning, and the Devin native-trust branch (DEVIN-04). Its resume plan proposed a heartbeat-age staleness rule; the session-id link replaced it for the reason given above.

Retired: multiple independent floors; the selected baseline proves a specific vendor bug was fixed; a discovered Desktop binary proves Desktop hooks work; doctor green means current hook approval; a passing SessionStart evidence row means hooks are currently dispatching; historical pre-existing typecheck failures remain current after their fix. Ordinary feature/docs work now follows upstream's release-preparation-only metadata policy, not the old per-fix version-bump recipes.

## Sources

- `core/tools/aidlc-devin-version.ts`
- `core/tools/aidlc-config-diagnostics.ts` — HARNESS_CLI, probeHarnessCli
- `core/tools/aidlc-utility.ts` — Devin diagnostics, `devinHookDispatchProbe`
- `harness/devin/hooks/aidlc-devin-adapter.ts` — session-start, `coreCommand`, `CORE_HOOK_FILES`
- `harness/devin/dot-gitignore`
- `tests/unit/t334-devin-version.test.ts`
- `tests/unit/t294-config-diagnostics.test.ts`
- `tests/unit/t331-devin-packaging.test.ts`
- `tests/unit/t332-devin-adapter.test.ts`
- `tests/e2e/t-exec-devin-status.serial.test.ts`
- `AGENTS.md` — Release Metadata Policy
- <https://docs.devin.ai/cli/extensibility/hooks/overview>

[Back to findings index](index.md)
