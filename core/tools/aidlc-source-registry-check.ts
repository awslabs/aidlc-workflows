// The doctor's check of the project's own .aidlc-source-paths.json, for a
// project with no piece of work yet. Once there is one, the doctor's source
// boundary row walks the source and says the same.

import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  lastWorkspaceSourceFailure,
  SOURCE_FINGERPRINT_REGISTRY,
  sourceFingerprintRegistry,
  type WorkspaceSourceFailure,
} from "./aidlc-lib.ts";

/** Why the project's own source registry cannot be used, or null when it can or there is none. */
export function sourceRegistryFailure(projectDir: string): WorkspaceSourceFailure | null {
  if (lstatSync(join(projectDir, SOURCE_FINGERPRINT_REGISTRY), { throwIfNoEntry: false }) === undefined) return null;
  if (sourceFingerprintRegistry(projectDir, true) !== null) return null;
  const failure = lastWorkspaceSourceFailure();
  // Anything else (a project root too large to list) is not about this file.
  return failure?.path === SOURCE_FINGERPRINT_REGISTRY || failure?.code === "excluded-path" ? failure : null;
}

/** The doctor row for it: a source registry that cannot be used stops the first plan. */
export function sourceRegistryDoctorRow(projectDir: string): { pass: false; label: string; fix: string } | null {
  const failure = sourceRegistryFailure(projectDir);
  if (failure === null) return null;
  const at = failure.code === "excluded-path" ? ` at ${failure.path}` : "";
  return {
    pass: false,
    label: `Source paths file cannot be used: ${SOURCE_FINGERPRINT_REGISTRY} (${failure.code}${at}: ${failure.detail})`,
    fix:
      `correct ${SOURCE_FINGERPRINT_REGISTRY}, which looks like {"version":1,"paths":["<path>"],"exclude":["<path>"]}; ` +
      "until then the project's files cannot be checked when a plan is approved or built",
  };
}
