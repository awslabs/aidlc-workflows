#!/usr/bin/env bun
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { envValue, resolveExecutableOnPath } from "./aidlc-executable-path.ts";
import {
  errorMessage,
  harnessDir,
  isoTimestamp,
  parseArgs,
  resolveProjectDir,
} from "./aidlc-lib.ts";
import { separateParentProject, separateParentProjectLine } from "./aidlc-separate-project.ts";
import {
  adaptLegacyResult,
  buildBundle,
  mergeFindings,
  runDoctorAnalysis,
  type DoctorAnalysis,
} from "./aidlc-doctor-bundle.ts";
import {
  collectDoctorReport,
  type DoctorCheck,
  type DoctorReport,
} from "./aidlc-utility.ts";
import {
  cachedUpdateState,
  refreshUpdateState,
  type UpdateState,
} from "./aidlc-update.ts";
import { collectPluginStatus } from "./aidlc-plugin.ts";
import { isKiroPreset, kiroAgentModelDoctorFindings, kiroSessionDoctorFindings } from "./aidlc-kiro-session.ts";
import {
  describeWindowsUninstallFailure,
  planPathKey,
  scanWindowsUninstallJournals,
  windowsUninstallContinuationState,
  type WindowsUninstallJournal,
} from "./aidlc-windows-uninstall.ts";
import { transactionState } from "./aidlc-transaction.ts";
import {
  aidlcInvocation,
  discoverProjectHarnesses,
  typedHarnessName,
} from "./aidlc-runtime-paths.ts";
import { installRoot, windowsGitBashLauncherState } from "./aidlc-install-paths.ts";
import { deepFolder } from "./aidlc-folder-depth.ts";
import { versionChannel } from "./aidlc-channel.ts";
import {
  configureColor,
  dim,
  failVerdict,
  fixLabel,
  heading,
  okVerdict,
  success,
  warnVerdict,
} from "./aidlc-color.ts";
import {
  HARNESS_PRODUCT_NAMES,
  isModelHarness,
  kiroIdeAgentFileModels,
  modelPolicyDoctorIssues,
  modelPolicyIsEmpty,
  presetsChangeNothing,
  sessionModelsDetail,
  type ModelHarness,
} from "./aidlc-model-policy.ts";
import {
  flagsDoctorCheck,
  frameworkFilesDoctorCheck,
  kiroCliWorkflowsDoctorCheck,
  kiroIdeWorkflowsDoctorCheck,
  kiroIdeTerminalDoctorCheck,
  otherFolderLine,
  providerDoctorCheck,
  settingsDoctorChecks,
  vscodeRequestCapDoctorCheck,
  vscodeWorkspaceRequestCapDoctorCheck,
  workspaceSiblingDoctorCheck,
} from "./aidlc-config-diagnostics.ts";
import {
  modelPolicyForHarness,
  resolveAidlcSettings,
} from "./aidlc-settings.ts";
import { switchesOffLines } from "./aidlc-recorded-switches.ts";

function windowsRecoveryCheck(): DoctorCheck | null {
  if (process.platform !== "win32") return null;
  const recovery = scanWindowsUninstallJournals();
  const failed = recovery.pending.filter(({ journal }) =>
    windowsUninstallContinuationState(journal) === "failed"
  );
  const waiting = recovery.pending.length - failed.length + recovery.finished.length;
  if (waiting + failed.length + recovery.invalid.length === 0) {
    return { pass: true, label: "Windows uninstall recovery: no pending continuations" };
  }
  // The failure message can quote file paths; keep it escaped and on one line.
  const details = [
    ...failed.map(({ journal }) => journal.failure
      ? describeWindowsUninstallFailure(journal.failure)
      : "stopped without a result after repeated attempts"),
    ...recovery.invalid.map((path) => `invalid: ${JSON.stringify(path)}`),
  ];
  return {
    pass: false,
    label: `Windows uninstall recovery: ${waiting} pending, ${failed.length} failed, and ${recovery.invalid.length} invalid continuation(s)${
      details.length > 0 ? `; ${details.join("; ")}` : ""
    }`,
    // By full path: a failed PATH or final step can leave aidlc off PATH.
    fix: failed.length > 0
      ? windowsUninstallRetryFix(failed[0].journal)
      : recovery.invalid.length > 0
        ? "the last uninstall stopped and its record is gone or unreadable: run `aidlc uninstall` or the installer; either one clears the listed files"
        : "finish active AI-DLC commands, then run `aidlc version` to resume cleanup",
  };
}

// The retry goes through bin\aidlc.exe while the uninstall plan lists it and
// aidlc.cmd beside it, both unchanged: the plan took each only as the copy
// AI-DLC wrote for this install, and the copy starts the active release only
// beside that aidlc.cmd (startNativeLauncher). aidlc.cmd starts aidlc-shim.ps1,
// which a Group Policy execution policy (AllSigned, Restricted) refuses.
// Otherwise the recorded command is printed.
export function windowsUninstallRetryFix(
  journal: Pick<WindowsUninstallJournal, "commandPath" | "purge" | "files">,
): string {
  const unchanged = (path: string): boolean => {
    const planned = journal.files?.find((file) => planPathKey(file.path) === planPathKey(path));
    try {
      return planned !== undefined && transactionState(path) === planned.expected;
    } catch {
      return false;
    }
  };
  const exe = join(dirname(journal.commandPath), "aidlc.exe");
  const command = unchanged(exe) && unchanged(journal.commandPath) ? exe : journal.commandPath;
  return `resolve the reported problem, then run \`& '${command.replaceAll("'", "''")}' uninstall${journal.purge ? " --purge" : ""}\` to retry (or reinstall if that command no longer runs); a cleanup that stopped before removing files is planned again from what is on disk`;
}

// An earlier release's launcher helper forwards @args, so Windows PowerShell
// 5.1 splits a value with spaces on its way to aidlc.exe. Any command but
// doctor and uninstall replaces it; this row says it is still there, and why
// it cannot be replaced when that is so.
async function windowsLauncherHelperCheck(): Promise<DoctorCheck | null> {
  if (process.platform !== "win32") return null;
  let helper: string;
  try {
    helper = readFileSync(join(installRoot(), "aidlc-shim.ps1"), "utf-8");
  } catch {
    return null;
  }
  if (!helper.includes("& $executable @args")) return null;
  const { previousWindowsShimHelperState } = await import("./aidlc-lifecycle.ts");
  const state = previousWindowsShimHelperState();
  if (!state) return null;
  const label =
    "Windows launcher: aidlc-shim.ps1 passes arguments the old way, so a value with spaces reaches aidlc as separate words";
  return state.kind === "install"
    ? { pass: false, label: `Windows launcher: not checked, because ${state.reason}`, fix: state.fix }
    : state.kind === "blocked"
    ? { pass: false, label: `${label}; AI-DLC cannot replace it because ${state.reason}`, fix: state.fix }
    : { pass: false, severity: "warn", label: `${label}; ${state.reason}`, fix: state.fix };
}

// Git Bash, where Claude Code runs its hooks on Windows, finds a bare `aidlc`
// through aidlc.exe in bin or the extensionless launcher beside aidlc.cmd,
// never aidlc.cmd itself. Without either every
// hook that calls `aidlc` fails there, while PowerShell and CMD still find the
// command, so the rest of doctor would read healthy.
function windowsGitBashLauncherCheck(): DoctorCheck | null {
  const state = windowsGitBashLauncherState();
  if (state === null) return null;
  if (state.ok) return { pass: true, label: "Windows launcher (Git Bash): a bare `aidlc` runs in Git Bash" };
  return {
    pass: false,
    label: state.foreign
      ? `Windows launcher (Git Bash): ${state.launcher} is not AI-DLC's launcher, so a bare \`aidlc\` in Git Bash does not run AI-DLC`
      : "Windows launcher (Git Bash): a bare `aidlc` does not run in Git Bash, so hooks that call it fail there",
    fix: state.fix,
  };
}

// How long this machine takes to start git, which AI-DLC starts many times
// while it works. Judged by the fastest of a few starts, so one busy moment
// cannot make it warn, and on the whole number the row prints, so it never says
// 100 ms beside a pass. Advisory: what makes a start slow is the machine's, and
// doctor changes nothing about it.
const GIT_START_TRIES = 3;
const GIT_START_SLOW_MS = 100;
const GIT_START_LIMIT_MS = 5_000;

export type GitStartTry = { ms: number; ok: boolean; timedOut: boolean; out: string };

export type GitStartOptions = {
  platform?: NodeJS.Platform;
  pathValue?: string;
  which?: (command: string, pathValue: string) => string | null;
  start?: (file: string, args: readonly string[]) => GitStartTry;
  isFile?: (path: string) => boolean;
  sameProgram?: (a: string, b: string) => boolean;
};

// A start that did not finish counts as unanswered only once the clock reached
// the limit: a Windows ETIMEDOUT can arrive early, and that start is a failed one.
function startGit(file: string, args: readonly string[]): GitStartTry {
  const started = performance.now();
  const run = spawnSync(file, [...args], {
    encoding: "utf-8",
    timeout: GIT_START_LIMIT_MS,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ms = performance.now() - started;
  const ok = !run.error && run.status === 0;
  return { ms, ok, timedOut: !ok && ms >= GIT_START_LIMIT_MS, out: run.stdout ?? "" };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The folder git names for its own programs can hold a copy of the one PATH
// finds (as when Git Bash puts git's own folders first): the same bytes are the
// same program. When either cannot be read, it is taken as the same, so doctor
// names no second git it cannot tell apart.
function sameProgram(a: string, b: string): boolean {
  try {
    if (statSync(a).size !== statSync(b).size) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return true;
  }
}

// Windows: the git.exe in the folder git itself names for its own programs
// (`git --exec-path`), when that is a different program from the one PATH found.
// Git for Windows puts cmd\git.exe on PATH, a different and smaller program;
// the folder is never taken from a layout, which changes between versions.
export function gitOwnProgram(found: string, options: GitStartOptions = {}): string | null {
  const printed = (options.start ?? startGit)(found, ["--exec-path"]);
  const folder = printed.ok ? printed.out.trim() : "";
  if (folder.length === 0) return null;
  const own = win32.join(folder.replaceAll("/", "\\"), "git.exe");
  if (own.toLowerCase() === found.toLowerCase()) return null;
  if (!(options.isFile ?? isFile)(own)) return null;
  return (options.sameProgram ?? sameProgram)(found, own) ? null : own;
}

function startTime(ms: number): string {
  return ms === 0 ? "under 1 ms" : `${ms} ms`;
}

const GIT_START_SLOW_FIX =
  "AI-DLC starts git many times while it works, and on this machine each start takes this long, so its steps take longer here. " +
  "Doctor only asked git for its version, which reads nothing of your project, so the slowness comes from this machine, not from your project. " +
  "If the machine was busy just now, run doctor again when it is quiet. " +
  "If it still warns, show this line to whoever looks after this machine (your IT support, if you have one).";

// No row when git is not found (the stale-branches row says git is missing) or
// a start fails: there is no time to say.
export function gitStartCheck(options: GitStartOptions = {}): DoctorCheck | null {
  const platform = options.platform ?? process.platform;
  const which = options.which ?? ((command: string, pathValue: string) =>
    resolveExecutableOnPath(command, pathValue, platform));
  const found = which("git", options.pathValue ?? envValue(process.env, "PATH") ?? "");
  if (found === null) return null;
  const start = options.start ?? startGit;
  const fastestOf = (file: string): number | "no answer" | null => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let tried = 0; tried < GIT_START_TRIES; tried++) {
      const run = start(file, ["--version"]);
      if (run.timedOut) return "no answer";
      if (!run.ok) return null;
      fastest = Math.min(fastest, run.ms);
    }
    return Math.round(fastest);
  };
  const fast = fastestOf(found);
  if (fast === null) return null;
  if (fast === "no answer") {
    return {
      pass: false,
      severity: "warn",
      label: `Git start time: git had not answered after ${GIT_START_LIMIT_MS / 1000} seconds on this machine (${found}), so doctor stopped waiting`,
      fix:
        "Doctor only asked git for its version, which reads nothing of your project, so the wait comes from this machine, not from your project. " +
        "AI-DLC starts git many times while it works, so if git is often this slow to answer, its steps wait on it each time. " +
        "Run doctor again when the machine is quiet; if it happens again, show this line to whoever looks after this machine.",
    };
  }
  if (fast < GIT_START_SLOW_MS) {
    return { pass: true, label: `Git start time: git starts in ${startTime(fast)} here (${found}, the fastest of ${GIT_START_TRIES} tries)` };
  }
  let label = `Git start time: git takes ${fast} ms to start on this machine (${found}, the fastest of ${GIT_START_TRIES} tries), and doctor warns from ${GIT_START_SLOW_MS} ms, a tenth of a second`;
  let fix = GIT_START_SLOW_FIX;
  if (platform === "win32") {
    const own = gitOwnProgram(found, options);
    const ownFast = own === null ? null : fastestOf(own);
    // Named only when clearly faster: a tenth is above what a quiet machine
    // varies by from one start to the next.
    if (own !== null && typeof ownFast === "number" && ownFast <= fast * 0.9) {
      label += `; a second git.exe, ${own}, starts in ${startTime(ownFast)}${ownFast > GIT_START_SLOW_MS ? ` (also over ${GIT_START_SLOW_MS} ms)` : ""}`;
      fix += ` Doctor also found a second git.exe, in the folder git says it keeps its own programs in, and it started ${fast - ownFast} ms sooner. ` +
        "Doctor only timed it; it has not checked that the second one does everything the first does for you, so pass this on to whoever looks after this machine.";
    }
  }
  return { pass: false, severity: "warn", label, fix };
}

// A Windows project folder too deep for AI-DLC's records: advisory, as config
// says it; moving the folder is the person's call. Every harness installed in
// the project counts, since one that refuses a long path on its own keeps it.
function projectFolderDepthCheck(projectDir: string): DoctorCheck | null {
  const deep = deepFolder(projectDir, process.platform, undefined, {
    harnesses: discoverProjectHarnesses(projectDir).map((harness) => harness.distribution),
  });
  return deep && { pass: false, severity: "warn", label: `Project folder: ${deep.facts}`, fix: deep.fix };
}

export async function doctorUpdateState(
  flags: Record<string, string>,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
): Promise<UpdateState> {
  const explicit = flags["check-updates"] === "true";
  // An export is a report someone asked for, often run by a script or an agent
  // with no terminal, and it is passed on: it refreshes an old check too.
  const mayRefresh = (interactive || "export" in flags) &&
    flags.json !== "true" &&
    flags.quiet !== "true";
  let update = cachedUpdateState();
  if (
    explicit ||
    (mayRefresh &&
      (update.stale === true ||
        ["stale", "absent", "unavailable"].includes(update.state)))
  ) {
    // An automatic refresh is opportunistic UI work. Its short fallback keeps
    // doctor responsive; a requested --check-updates is required network work.
    const refreshed = await refreshUpdateState(explicit ? DEFAULT_SUBPROCESS_TIMEOUT_MS : 750, {
      offline: flags.offline === "true" ? true : undefined,
      baseUrl: flags["release-base-url"],
      caBundle: flags["ca-bundle"],
    });
    const keepNeverChecked = !explicit && update.state === "absent" && refreshed.state === "unavailable";
    if (!keepNeverChecked) update = refreshed;
  }
  return update;
}

export function updateCheck(state: UpdateState): DoctorCheck {
  const invoke = aidlcInvocation();
  // A binary of the other channel: an update goes to the channel the machine
  // follows, which may be older, so the fix names both ways.
  const running = versionChannel(state.currentVersion);
  const otherChannel = state.state === "behind" && running !== state.channel;
  // A machine that has never checked is not behind: doctor refreshes the cache
  // only in a terminal or for --export, so the first doctor from a chat tool
  // would otherwise warn on every fresh install. The row passes and names the
  // check.
  const neverChecked = state.state === "absent";
  return {
    pass: state.state === "current" || neverChecked,
    severity: state.state === "current" || state.state === "invalid-config" || neverChecked
      ? undefined
      : "warn",
    // A passing row prints no fix line, so the hint rides in the label.
    label: neverChecked ? `Update: not checked yet (run \`${invoke} update --check\` to check)` : `Update: ${state.message}`,
    fix: otherChannel
      ? `run \`${invoke} update\` to go to the newest ${state.channel} release, or ` +
        `\`${invoke} config --channel ${running}\` to keep ${running} releases`
      : state.state === "behind"
      ? `run \`${invoke} update\``
      : state.state === "invalid-config"
      ? `run \`${invoke} config list --global\` and correct the invalid update setting`
      : state.state === "current"
      ? undefined
      : `run \`${invoke} update --check\``,
  };
}

function pluginCheck(projectDir: string, verbose: boolean): DoctorCheck {
  const { inventory, statuses } = collectPluginStatus(projectDir);
  const attention = statuses.filter((status) => status.action === "attention");
  const drift = statuses.filter((status) => status.action === "sync");
  const detail = verbose && statuses.length > 0
    ? ` - ${statuses.map((status) => `${status.key ?? "host"}:${status.state}`).join(", ")}`
    : "";
  // A paused plugin is the person's own choice: information, never a fix.
  const paused = statuses
    .filter((status) => status.state === "paused")
    .map((status) => `; ${status.key} ${status.message}`)
    .join("");
  if (attention.length > 0) {
    return {
      pass: false,
      severity: "warn",
      label: `Plugins: ${attention.length} need attention${paused}${detail}`,
      fix: attention.map((status) => status.message).join("; "),
    };
  }
  if (drift.length > 0) {
    return {
      pass: false,
      severity: "warn",
      label: `Plugins: ${drift.length} require sync${paused}${detail}`,
      fix: `run \`${aidlcInvocation()} engine plugin sync\``,
    };
  }
  if (inventory.capability !== "full-inventory") {
    // No host plugin list to compare against: report what this project has.
    // A warning here could never be cleared by anything the person does.
    const composed = statuses.filter((status) => status.state !== "paused").map((status) =>
      [status.key, status.composedVersion].filter(Boolean).join(" ")
    );
    return {
      pass: true,
      label: composed.length === 0
        ? "Plugins: none in this project"
        : `Plugins: ${composed.join(", ")} in this project (no host plugin list to compare versions with)${paused}${detail}`,
    };
  }
  return {
    pass: true,
    label: statuses.length === 0
      ? "Plugins: no AIDLC plugins installed"
      : `Plugins: composed state is current${paused}${detail}`,
  };
}

function productName(distribution: string): string {
  return isModelHarness(distribution) ? HARNESS_PRODUCT_NAMES[distribution] : distribution;
}

export function modelsPolicyCheck(projectDir: string, verbose: boolean): DoctorCheck {
  const harnesses = discoverProjectHarnesses(projectDir);
  if (harnesses.length === 0) {
    return {
      pass: true,
      label: "Models: no installed project harness",
    };
  }
  const resolved = resolveAidlcSettings(projectDir);
  const issues: string[] = [];
  for (const harness of harnesses) {
    if (!isModelHarness(harness.distribution)) {
      issues.push(`unsupported harness policy surface: ${typedHarnessName(harness.distribution)}`);
      continue;
    }
    try {
      issues.push(
        ...modelPolicyDoctorIssues(
          harness.root,
          harness.distribution,
          modelPolicyForHarness(resolved.models, harness.distribution),
        )
          .map((issue) => `${typedHarnessName(harness.distribution)}: ${issue}`),
      );
    } catch (error) {
      issues.push(
        `${typedHarnessName(harness.distribution)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  const detail = verbose && issues.length > 0 ? ` - ${issues.join("; ")}` : "";
  if (issues.length > 0) {
    return {
      pass: false,
      severity: "warn",
      label: `Models: ${issues.length} policy issue(s)${detail}`,
      fix: issues.join("; "),
    };
  }
  // Where the session sets every agent, say where the lever is instead. A
  // recorded policy is named as not applying only when no other installed
  // harness can apply it.
  const installed = harnesses
    .map((harness) => harness.distribution)
    .filter((distribution): distribution is ModelHarness => isModelHarness(distribution));
  const sessionSet = installed.filter((distribution) => presetsChangeNothing(distribution));
  if (sessionSet.length > 0) {
    const others = installed.filter((distribution) => !sessionSet.includes(distribution));
    const policyFor = (distribution: ModelHarness) =>
      modelPolicyForHarness(resolved.models, distribution);
    const named = (list: ModelHarness[]) => list.map(productName).join(", ");
    const configured = others.filter((distribution) => !modelPolicyIsEmpty(policyFor(distribution)));
    const unconfigured = others.filter((distribution) => !configured.includes(distribution));
    const parts = [
      ...(configured.length > 0 ? [`recorded policy is expressible on ${named(configured)}`] : []),
      ...(unconfigured.length > 0 ? [`no recorded policy for ${named(unconfigured)}`] : []),
      ...sessionSet.map((distribution) =>
        sessionModelsDetail(distribution, others.length === 0 ? policyFor(distribution) : null)
      ),
    ];
    return { pass: true, label: `Models: ${parts.join("; ")}` };
  }
  return {
    pass: true,
    label: "Models: recorded policy is expressible",
  };
}

// Kiro CLI runs each session on one model from the person's personal Kiro
// settings; these lines check that session against the recorded preset.
export async function kiroSessionDoctorChecks(projectDir: string): Promise<DoctorCheck[]> {
  const kiro = discoverProjectHarnesses(projectDir).find((harness) => harness.distribution === "kiro");
  if (!kiro) return [];
  const policy = modelPolicyForHarness(resolveAidlcSettings(projectDir).models, "kiro");
  const invoke = aidlcInvocation();
  let findings: Awaited<ReturnType<typeof kiroSessionDoctorFindings>>;
  try {
    findings = await kiroSessionDoctorFindings({
      projectDir,
      harnessDir: kiro.harnessDir,
      preset: isKiroPreset(policy?.preset) ? policy.preset : null,
      modelsCommand: `${invoke} config models`,
      configCommand: `${invoke} config`,
    });
  } catch (error) {
    return [{
      pass: true,
      label: `Session model: not checked (${error instanceof Error ? error.message : String(error)})`,
    }];
  }
  return findings.map((finding) =>
    finding.pass
      ? { pass: true, label: finding.label }
      : { pass: false, severity: "warn", label: finding.label, ...(finding.fix ? { fix: finding.fix } : {}) }
  );
}

// On Kiro's row an agent's own model runs only when the account offers it.
export function kiroAgentModelDoctorChecks(projectDir: string): DoctorCheck[] {
  const harnesses = discoverProjectHarnesses(projectDir);
  const kiro = harnesses.find((harness) => harness.distribution === "kiro-ide");
  if (!kiro) return [];
  let models: ReturnType<typeof kiroIdeAgentFileModels>;
  try {
    models = kiroIdeAgentFileModels(kiro.root);
  } catch {
    return [];
  }
  const harness = harnesses.length > 1 ? ` --harness ${typedHarnessName("kiro-ide")}` : "";
  return kiroAgentModelDoctorFindings(models, `${aidlcInvocation()} config models${harness}`).map((finding) =>
    finding.pass
      ? { pass: true, label: finding.label }
      : { pass: false, severity: "warn", label: finding.label, ...(finding.fix ? { fix: finding.fix } : {}) }
  );
}

// The workflow findings, as warn rows after every check, so the human report,
// --json and --quiet render and count one list. The export reads the findings
// from the analysis itself (writeExport), so it is handed the report as
// collected.
function withWorkflowFindings(report: DoctorReport, analysis: DoctorAnalysis): DoctorReport {
  const rows: DoctorCheck[] = analysis.findings
    .filter((finding) => finding.severity !== "info")
    .map((finding) => ({
      pass: false,
      severity: "warn",
      label: `[${finding.id}] ${finding.summary}`,
      fix: finding.remedy,
    }));
  return { ...report, checks: [...report.checks, ...rows], warnings: report.warnings + rows.length };
}

// The lines above the checks: the folder doctor reports when it is not the one
// it ran from, and an AI-DLC project above a folder not set up that does not
// list its repo, so that project's state is never read as this folder's (#4410).
function doctorNotes(projectDir: string): string[] {
  const parent = separateParentProject(projectDir);
  return [
    otherFolderLine(projectDir, "doctor"),
    parent && separateParentProjectLine(parent, aidlcInvocation()),
  ].filter((line): line is string => Boolean(line));
}

export function humanReport(
  report: DoctorReport,
  projectDir: string,
  verbose: boolean,
): string {
  const harness = discoverProjectHarnesses(projectDir)[0];
  const frameworkPattern =
    /^(?:Agent filename|Scope filename|Cycle detection|Orphan stage|Uncompiled stage|Enabled stage compile coverage|Scope validation|Schema validation|Graph references|Keyword overlap|Rule drift|Paired sensor coverage|Stage graph|Scope grid|Sensor |Required sections|Upstream coverage|Traceability|Linter|Type check)/i;
  const machinePattern =
    /^(?:Update:|Windows uninstall|Windows launcher|Git start time|Runtime hook PATH|Harness CLI|Installed runtime|Command pointer|Rollback target|Plugin marketplace|Project pin registry|Transaction staging|Transaction recovery|Settings global)/i;
  const machine = report.checks.filter((check) => machinePattern.test(check.label));
  const framework = report.checks.filter((check) => frameworkPattern.test(check.label));
  const project = report.checks.filter((check) =>
    !machine.includes(check) && !framework.includes(check)
  );
  const status = (check: DoctorCheck): "ok" | "warn" | "fail" =>
    check.severity === "warn" ? "warn" : check.pass ? "ok" : "fail";
  const out = process.stdout;
  const colorVerdict = (verdict: "ok" | "warn" | "fail"): string => {
    const padded = verdict.padEnd(5);
    return verdict === "warn"
      ? warnVerdict(padded, out)
      : verdict === "fail"
      ? failVerdict(padded, out)
      : okVerdict(padded, out);
  };
  // Never quote the doctor command itself: VS Code's terminal tool deletes a
  // command's output up to the line that repeats it, so the agent got nothing (#1411).
  const fallbackFix =
    "add --verbose to see the details, correct the named condition, then run doctor again";
  const renderCheck = (check: DoctorCheck): string => {
    const verdict = status(check);
    // Labels can carry project-derived text (file names); never relay control
    // characters to the terminal.
    const label = check.label.replace(/\p{Cc}/gu, "?");
    let row = `  ${colorVerdict(verdict)} ${label}\n`;
    if (verdict !== "ok") {
      const fix = (check.fix ?? fallbackFix).replace(/\p{Cc}/gu, "?");
      row += `        ${fixLabel("fix:", out)} ${fix}\n`;
    }
    return row;
  };
  const renderSection = (checks: readonly DoctorCheck[]): string => {
    if (verbose) return checks.map(renderCheck).join("");
    const passing = checks.filter((check) => status(check) === "ok");
    const attention = checks.filter((check) => status(check) !== "ok");
    let rows = attention.map(renderCheck).join("");
    if (passing.length > 0) {
      const allClean = attention.length === 0;
      rows += `  ${okVerdict("ok   ", out)} ${allClean && passing.length > 1 ? "all " : ""}${passing.length} ${passing.length === 1 ? "check" : "checks"} passed\n`;
    }
    return rows;
  };
  let output = `${heading("AI-DLC doctor", out)}\n\n`;
  for (const note of doctorNotes(projectDir)) output += `${note}\n\n`;
  output += `${heading("Machine", out)}\n`;
  output += renderSection(machine);
  output += `\n${heading(`Project${
    harness
      ? ` (${harness.harnessDir}, ${productName(harness.distribution)})`
      : ""
  }`, out)}\n`;
  output += renderSection(project);
  if (report.parked_attempts.length > 0) {
    output += `\n${heading("Parked attempts", out)}\n`;
    for (const attempt of report.parked_attempts) {
      output += `  ${okVerdict("ok   ", out)} ${attempt.slug} / ${attempt.stamp} (repo ${attempt.repo ?? "."}, age ${attempt.age_days ?? "unknown"} days, mode ${attempt.mode})\n`;
      output += `        restored checkout: ${attempt.restored_exists ? "present" : "absent"} - ${attempt.restored_path}\n`;
      if (attempt.restore_command !== undefined) {
        output += `        restore: ${attempt.restore_command}\n`;
      } else if (attempt.restore_command_error !== undefined) {
        output += `        restore display unavailable: ${attempt.restore_command_error}; use restore_operation from --json\n`;
      }
      if (attempt.purge_command !== undefined) {
        output += `        purge: ${attempt.purge_command}\n`;
      } else if (attempt.purge_command_error !== undefined) {
        output += `        purge display unavailable: ${attempt.purge_command_error}; use purge_operation from --json\n`;
      }
    }
  }
  output += `\n${heading("Framework integrity", out)}\n`;
  output += renderSection(framework);
  const problems = `${report.failed} problem${report.failed === 1 ? "" : "s"}`;
  const warnings = `${report.warnings} warning${report.warnings === 1 ? "" : "s"}`;
  output += `\n${
    report.failed > 0 ? failVerdict(problems, out) : problems
  }, ${report.warnings > 0 ? warnVerdict(warnings, out) : warnings}.\n`;
  if (report.warnings > 0) {
    output += "Warnings are advisory - if everything works, ignore them.\n";
  }
  if (report.failed === 0 && report.warnings === 0) {
    output += `${success("Your install is ready.", out)}\n`;
  }
  if (!verbose) {
    output += `${dim("Add --verbose to see every check.", out)}\n`;
  }
  return output;
}

// A filesystem-safe UTC timestamp token (isoTimestamp has colons that some
// filesystems reject in names): 2026-07-14T15:26:31Z \u2192 20260714T152631Z.
function fsSafeTimestamp(): string {
  return isoTimestamp().replace(/[-:]/g, "").replace(/\.\d+/, "");
}

function canonicalFuturePath(path: string): string {
  let cursor = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
  const base = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return suffix.reduce((current, entry) => join(current, entry), base);
}

function withinRoot(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function resolveExportParent(
  projectDir: string,
  flags: Record<string, string>,
): string {
  if (flags.output === "true") {
    throw new Error("--output requires a directory path (e.g. --output ./aidlc-report)");
  }
  const projectRoot = canonicalFuturePath(projectDir);
  const output = canonicalFuturePath(
    flags.output
      ? flags.output
      : join(projectDir, "aidlc", "diagnostics"),
  );
  if (!withinRoot(output, projectRoot)) {
    throw new Error("--output must stay inside the selected project directory");
  }
  return output;
}

function emitDoctorUsage(flags: Record<string, string>, message: string): void {
  if (flags.json === "true") {
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      ok: false,
      code: 2,
      status: "usage",
      message,
    })}\n`);
  } else {
    process.stdout.write(`${message}\n`);
  }
  process.exitCode = 2;
}

// --export: after the live report, write a redacted diagnostic report from
// the SAME analysis this run already computed (issue #575). No second read,
// no cached diagnosis. The export write never changes doctor's exit code.
// `--export` is a bare boolean flag; accept it whether the arg parser recorded
// it as "true" (bare) or a stray token followed it, so a trailing word can
// never silently disable the export.
function writeExport(
  outParent: string,
  report: DoctorReport,
  analysis: DoctorAnalysis,
): void {
  try {
    const tsToken = fsSafeTimestamp();
    mkdirSync(outParent, { recursive: true });
    // Merge the legacy environment/config checks (bun present, hooks wired,
    // settings intact) into the exported analysis so report.md/report.json
    // carry the SAME findings the live report shows - the bundle exists so
    // the maintainer does NOT need the user's project, so a failing env check
    // must reach it. The live render and the exit code are untouched; this
    // only enriches what buildBundle serializes.
    const analysisForExport = {
      ...analysis,
      findings: mergeFindings(report.checks.map(adaptLegacyResult), analysis.findings),
    };
    const exported = buildBundle(outParent, analysisForExport, tsToken);
    let out = "\nDiagnostic report created:\n";
    out += `  ${exported.archivePath ?? exported.bundleDir}\n\n`;
    out += "Findings:\n";
    const topFindings = exported.findings.filter((f) => f.severity !== "info").slice(0, 20);
    if (topFindings.length === 0) {
      out += "  (no errors or warnings)\n";
    } else {
      for (const f of topFindings) out += `  ${f.severity.toUpperCase()} ${f.id}\n`;
    }
    out += "\nNo source files or artifact bodies were included.\n";
    if (exported.manualShareNote) out += `\n${exported.manualShareNote}\n`;
    process.stdout.write(out);
  } catch (e) {
    // Export failure must not mask the live doctor result; report and go on.
    process.stdout.write(`\nDiagnostic report could not be created: ${errorMessage(e)}\n`);
  }
}

export async function main(argv: string[]): Promise<void> {
  configureColor(argv);
  const { flags } = parseArgs(argv);
  const projectDir = resolveProjectDir(flags["project-dir"]);
  const exporting = "export" in flags;
  if (flags.output !== undefined && !exporting) {
    emitDoctorUsage(flags, "--output requires --export");
    return;
  }
  if (
    exporting &&
    (flags.json === "true" || flags.quiet === "true")
  ) {
    emitDoctorUsage(flags, "--export cannot be combined with --json or --quiet");
    return;
  }
  let exportParent: string | undefined;
  if (exporting) {
    try {
      exportParent = resolveExportParent(projectDir, flags);
    } catch (error) {
      emitDoctorUsage(flags, errorMessage(error));
      return;
    }
  }
  const update = await doctorUpdateState(flags);
  const checks: DoctorCheck[] = [];
  const recovery = windowsRecoveryCheck();
  if (recovery) checks.push(recovery);
  const launcher = await windowsLauncherHelperCheck();
  if (launcher) checks.push(launcher);
  const gitBashLauncher = windowsGitBashLauncherCheck();
  if (gitBashLauncher) checks.push(gitBashLauncher);
  const gitStart = gitStartCheck();
  if (gitStart) checks.push(gitStart);
  checks.push(updateCheck(update));
  checks.push(pluginCheck(projectDir, flags.verbose === "true"));
  checks.push(...settingsDoctorChecks(projectDir));
  checks.push(modelsPolicyCheck(projectDir, flags.verbose === "true"));
  checks.push(...await kiroSessionDoctorChecks(projectDir));
  checks.push(...kiroAgentModelDoctorChecks(projectDir));
  const kiroWorkflows = kiroIdeWorkflowsDoctorCheck(projectDir, harnessDir());
  if (kiroWorkflows) checks.push(kiroWorkflows);
  const kiroCliWorkflows = kiroCliWorkflowsDoctorCheck(projectDir, harnessDir());
  if (kiroCliWorkflows) checks.push(kiroCliWorkflows);
  const kiroTerminal = kiroIdeTerminalDoctorCheck(projectDir, harnessDir());
  if (kiroTerminal) checks.push(kiroTerminal);
  checks.push(flagsDoctorCheck(projectDir, harnessDir(), switchesOffLines(projectDir, process.env, "command")));
  checks.push(providerDoctorCheck(projectDir, harnessDir()));
  checks.push(workspaceSiblingDoctorCheck(projectDir, harnessDir()));
  const folderDepth = projectFolderDepthCheck(projectDir);
  if (folderDepth) checks.push(folderDepth);
  checks.push(frameworkFilesDoctorCheck(projectDir, harnessDir()));
  const requestCap = vscodeRequestCapDoctorCheck(projectDir, harnessDir());
  if (requestCap) checks.push(requestCap);
  const workspaceRequestCap = vscodeWorkspaceRequestCapDoctorCheck(projectDir, harnessDir());
  if (workspaceRequestCap) checks.push(workspaceRequestCap);
  const report = await collectDoctorReport(projectDir, checks);
  // One fresh analysis, shared by the live report AND the --export writer
  // (issue #575): the structured condition->remedy findings and the
  // reconstructed timeline are computed ONCE here, so the live output and the
  // export can never diverge. The analysis performs no writes.
  const analysis = runDoctorAnalysis(projectDir);
  const code = update.state === "invalid-config"
    ? 2
    : report.failed > 0
    ? 1
    : 0;

  const shown = withWorkflowFindings(report, analysis);
  if (flags.json === "true") {
    const notes = doctorNotes(projectDir);
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      ok: code === 0,
      code,
      status: shown.failed > 0
        ? "failed"
        : shown.warnings > 0
        ? "warning"
        : "ok",
      message: `${shown.passed} passed, ${shown.warnings} warnings, ${shown.failed} failed`,
      data: notes.length > 0 ? { ...shown, notes } : shown,
    })}\n`);
  } else if (flags.quiet === "true") {
    process.stdout.write(
      `${shown.passed} passed, ${shown.warnings} warnings, ${shown.failed} failed\n`,
    );
  } else {
    process.stdout.write(
      humanReport(shown, projectDir, flags.verbose === "true"),
    );
  }
  if (exportParent) writeExport(exportParent, report, analysis);
  process.exitCode = code;
}

if (import.meta.main) {
  void main(process.argv.slice(2));
}
