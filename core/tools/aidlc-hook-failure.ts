// aidlc-hook-failure.ts - a core hook that failed under a host adapter, kept
// where doctor reads it.
import { recordHookDrop, resolveWorkflowSelection } from "./aidlc-lib.ts";

// A core hook an adapter ran. Exit 0 is success and exit 2 is a hook's deny or
// block. Any other exit or a signal is a failure the host never shows: record
// the hook, the exit, and the error line (Bun's `error:` line, else the last
// line) for doctor. The line is the hook's own text, so a severity tag in it is
// neutralized: only the hook that writes a drop decides whether doctor fails on
// it. The drop goes to the record that session works in, not the shared
// cursor's, so doctor shows the failure beside the workflow it hit.
export function recordFailedCoreHook(
  projectDir: string,
  adapterName: string,
  hook: string,
  result: { code: number | null; signal?: string | null; stderr: string },
  sessionId?: string,
): void {
  const { code, signal, stderr } = result;
  if (code === 0 || code === 2) return;
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const line = (lines.find((entry) => /^(?:\w*Error|error):/.test(entry)) ??
    lines.filter((entry) => !/^Bun v\d/.test(entry)).at(-1) ?? "no error output")
    .replace(/\[(degraded|advisory)\]/gi, "($1)");
  const how = code === null ? `was stopped by ${signal ?? "a signal"}` : `exited ${code}`;
  let intent: string | undefined;
  let space: string | undefined;
  try {
    const selection = resolveWorkflowSelection(projectDir, sessionId ? { sessionId } : {});
    intent = selection.intent ?? undefined;
    space = intent ? selection.space : undefined;
  } catch {
    // No resolvable record: the default one takes the line.
  }
  recordHookDrop(projectDir, hook, `${hook} ${how} under the ${adapterName} adapter: ${line.slice(0, 240)}`, intent, space);
}
