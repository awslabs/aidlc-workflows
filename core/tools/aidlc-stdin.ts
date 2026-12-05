import { text } from "node:stream/consumers";

/** Read the whole hook payload before decoding or interpreting it. */
export function readStdinText(): Promise<string> {
  // Bun's file-backed stdin can fail or drop input on a Windows pipe. The
  // Node-compatible stream keeps the pipe alive until EOF, even if the host
  // has yet to write the first chunk.
  return process.platform === "win32" ? text(process.stdin) : Bun.stdin.text();
}
