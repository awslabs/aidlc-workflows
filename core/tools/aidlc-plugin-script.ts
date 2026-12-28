// How AI-DLC starts a plugin's own script with its own runtime: the plugin's
// doctor check (aidlc-utility.ts appendPluginDoctorChecks) and a command the
// plugin names (aidlc.ts). One owner of that launch and its path boundary.
//
// Installing a plugin is the trust boundary for its code, so the script runs
// directly, never through a shell, with Bun: the person's Bun on a copy
// install, and on a native one the aidlc binary itself, which runs as Bun with
// BUN_BE_BUN=1. That variable is needed only to start it: the preload shipped
// beside the binary takes it out before the script runs, so an `aidlc` the
// script starts is the engine, not Bun. A runtime without the preload file
// starts the script without it, as before it shipped.
//
// Either Bun loads the `.env` files of the folder it starts in and runs the
// `preload` of its bunfig.toml, the project's in the doctor's case, so the
// script starts with Bun's launch options (bunLaunchFlags, told its child is
// Bun): on a copy install its own tree's empty config and `--no-env-file`; on a
// native one the empty config of the runtime beside the binary, never the
// project's copy of it, and `--no-env-file`.

import { existsSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  BUN_LAUNCH_CONFIG,
  bunLaunchFlags,
  compiledExecutable,
  isCompiledExecutable,
  packagedDistributionRoot,
  packagedHarnessRoot,
} from "./aidlc-runtime-paths.ts";

export const PLUGIN_SCRIPT_PRELOAD = "aidlc-plugin-script-preload.ts";

export function pathContainedBy(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

export type PluginScriptLaunch =
  | { ok: true; script: string; command: string; args: string[]; env: NodeJS.ProcessEnv }
  | {
    ok: false;
    // outside: the path leaves the tools folder; missing: no such file;
    // unresolved: its real path could not be read; real-outside: a link out.
    reason: "outside" | "missing" | "unresolved" | "real-outside";
    script: string;
    toolsDir: string;
    detail?: string;
  };

/**
 * The command that starts `file` (a path inside the project's harness tools
 * folder, such as `test-pro-doctor.ts`) for `plugin`, with AIDLC_PROJECT_DIR,
 * AIDLC_HARNESS_DIR and AIDLC_PLUGIN_NAME set; or why it cannot start.
 */
export function pluginScriptLaunch(options: {
  projectDir: string;
  harnessDir: string;
  plugin: string;
  file: string;
  env?: NodeJS.ProcessEnv;
}): PluginScriptLaunch {
  const toolsDir = resolve(options.projectDir, options.harnessDir, "tools");
  const script = resolve(toolsDir, options.file);
  if (!pathContainedBy(toolsDir, script)) return { ok: false, reason: "outside", script, toolsDir };
  if (!existsSync(script)) return { ok: false, reason: "missing", script, toolsDir };
  let realToolsDir: string;
  let realScript: string;
  try {
    realToolsDir = realpathSync(toolsDir);
    realScript = realpathSync(script);
  } catch (error) {
    return {
      ok: false,
      reason: "unresolved",
      script,
      toolsDir,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!pathContainedBy(realToolsDir, realScript)) return { ok: false, reason: "real-outside", script, toolsDir };
  const executable = compiledExecutable();
  const runtimeTools = executable ? nativeTools(options.harnessDir) : undefined;
  const preload = runtimeTools !== undefined && existsSync(join(runtimeTools, PLUGIN_SCRIPT_PRELOAD))
    ? join(runtimeTools, PLUGIN_SCRIPT_PRELOAD)
    : null;
  return {
    ok: true,
    script: realScript,
    command: executable ?? process.execPath,
    // The compiled engine's own children get no Bun options, since they are
    // the engine; this one is Bun, so it says so, and in the compiled engine
    // names the runtime's tools folder.
    args: [
      ...bunLaunchFlags(isCompiledExecutable() ? runtimeTools : undefined, true),
      ...(preload ? ["--preload", preload] : []),
      realScript,
    ],
    env: {
      ...(options.env ?? process.env),
      ...(executable ? { BUN_BE_BUN: "1" } : {}),
      AIDLC_PROJECT_DIR: options.projectDir,
      AIDLC_HARNESS_DIR: options.harnessDir,
      AIDLC_PLUGIN_NAME: options.plugin,
    },
  };
}

// The tools folder of the runtime beside the aidlc binary, the one place the
// preload and the empty config are taken from: the tree of the project's
// harness, and where the project's harness.json names a harness this install
// has no tree for, or a name that leads out of the runtime folder, the first
// tree by name that holds the config (every tree holds the same one), so the
// project's bunfig.toml is not read for want of one. packagedHarnessRoot keeps
// each inside the runtime folder. With no tree holding the config (a damaged
// install), the project's harness tree all the same, so the engine's preload is
// still named and only the config word is left out; undefined where the
// project's harness has no tree either: bunLaunchFlags then takes its own
// default, a folder of the compiled engine's bundle that holds no config file,
// never "" or the project's tools folder.
function nativeTools(harnessDir: string): string | undefined {
  const holds = (root: string): boolean => root !== "" && existsSync(join(root, "tools", BUN_LAUNCH_CONFIG));
  let named = "";
  try {
    named = packagedHarnessRoot(harnessDir);
    if (holds(named)) return join(named, "tools");
  } catch {
    // The project's harness cannot be worked out; any tree of the install will do.
  }
  try {
    // With no distribution named, the runtime folder itself.
    const runtime = packagedDistributionRoot(harnessDir, "");
    const folders = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    for (const distribution of folders(runtime)) {
      const root = folders(join(runtime, distribution))
        .filter((leaf) => leaf.startsWith("."))
        .map((leaf) => packagedHarnessRoot(leaf, distribution))
        .find(holds);
      if (root !== undefined) return join(root, "tools");
    }
  } catch {
    // No runtime folder beside the program to read.
  }
  return named !== "" ? join(named, "tools") : undefined;
}
