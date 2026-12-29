import { text } from "node:stream/consumers";

/** Read the whole hook payload before decoding or interpreting it. */
export function readStdinText(): Promise<string> {
  // On Windows, Bun.stdin.text() does not hold the process open by itself, so
  // a process with nothing else running can end before a late first write. The
  // Node-compatible stream holds it open until the end of the input.
  return process.platform === "win32" ? text(process.stdin) : Bun.stdin.text();
}
