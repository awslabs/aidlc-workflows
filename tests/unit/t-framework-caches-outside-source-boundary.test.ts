// covers: function:workspaceSourceState
//
// Front-end tools keep their own caches beside the app: SvelteKit regenerates
// `.svelte-kit/` (types, manifest, output) on every dev or build run, the
// Angular CLI writes its build cache under `.angular/cache/`, Turborepo writes
// task outputs and logs into `.turbo/`, and Parcel writes `.parcel-cache/`.
// None of it is authored, but the walk read all of it as source, even when Git
// ignored it, so each `vite dev`, `ng build` or `turbo run` moved the
// fingerprint after Plan Approval. They join `.next` and `.nuxt` among the
// hard-excluded names; these tests pin each OUT at the root and nested, and
// pin the app's own source still bound.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lastWorkspaceSourceFailure, workspaceSourceState } from "../../core/tools/aidlc-lib.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
});

const CACHES: ReadonlyArray<readonly [dir: string, file: string]> = [
  [".svelte-kit", join("generated", "server", "internal.js")],
  [".angular", join("cache", "21.0.0", "app", "vite", "deps", "chunk.js")],
  [".turbo", join("cache", "a1b2c3.tar.zst")],
  [".parcel-cache", "data.mdb"],
];

function sourceProject(): string {
  const project = createTestProject();
  created.push(project);
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "app.ts"), "export const app = 1;\n");
  return project;
}

function fingerprint(project: string): string {
  const state = workspaceSourceState(project);
  expect(state, `the source boundary did not bind: ${JSON.stringify(lastWorkspaceSourceFailure())}`).not.toBeNull();
  return state!.fingerprint;
}

function writeCache(root: string, dir: string, file: string, run: number): void {
  const path = join(root, dir, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `// run ${run}\n`);
}

describe("t-framework-caches-outside-source-boundary: .svelte-kit, .angular, .turbo and .parcel-cache are outside the source boundary", () => {
  test.each(CACHES)("a dev or build run rewriting %s/ leaves the fingerprint unchanged", (dir, file) => {
    const project = sourceProject();
    const before = fingerprint(project);
    writeCache(project, dir, file, 1);
    expect(fingerprint(project)).toBe(before);
    writeCache(project, dir, file, 2);
    expect(fingerprint(project)).toBe(before);
    writeFileSync(join(project, "src", "app.ts"), "export const app = 2;\n");
    expect(fingerprint(project)).not.toBe(before);
  });

  test.each(CACHES)("%s/ in a nested app of a monorepo is outside too", (dir, file) => {
    const project = sourceProject();
    mkdirSync(join(project, "apps", "web", "src"), { recursive: true });
    writeFileSync(join(project, "apps", "web", "src", "main.ts"), "export {};\n");
    const before = fingerprint(project);
    writeCache(join(project, "apps", "web"), dir, file, 1);
    expect(fingerprint(project)).toBe(before);
  });
});
