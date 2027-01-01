// Validation, main(argv) contract, composed doctor, and loopback HTTP worker
// tests for the claude-mem plugin.
//
// Run: bun test plugins/claude-mem/tests/plugin.test.ts

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../../../tests/harness/test-budget.ts";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePluginContent } from "../../../tests/harness/plugin-kit.ts";
import {
  ClaudeMemValidationError,
  createClaudeMemClient,
  main,
  parseObservationIds,
  redactClaudeMemMetadata,
  redactClaudeMemText,
  stripPrivateTags,
} from "../tools/claude-mem.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(HERE, "..");
const REPO_ROOT = join(PLUGIN_ROOT, "..", "..");
const CLAUDE_DIST = join(REPO_ROOT, "dist", "claude", ".claude");
const MEMORY_DIST = join(REPO_ROOT, "dist", "claude", "aidlc");
const PLUGIN_DIST = join(REPO_ROOT, "dist", "plugins", "claude-mem", "claude");
const TOOL_PATH = join(PLUGIN_ROOT, "tools", "claude-mem.ts");

interface RecordedRequest {
  method: string;
  pathname: string;
  searchParams: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

describe("claude-mem plugin own content validation", () => {
  test("passes the reusable plugin content validator", () => {
    expect(validatePluginContent(PLUGIN_ROOT)).toEqual([]);
  });

  test("claude-mem tool exports main(argv) and does not run on import under engine argv", () => {
    const probe = [
      `const mod = await import(${JSON.stringify(TOOL_PATH)});`,
      `if (typeof mod.main !== "function") { console.error("no-main"); process.exit(3); }`,
      `console.log("imported");`,
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      ["-e", probe, "engine", "--stage", "code-generation"],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      },
    );
    expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
    expect(result.stdout).toContain("imported");
    expect(result.stdout).not.toContain("Usage:");
  });

  test("claude-mem tool parses the argv it is handed, not process.argv", () => {
    const probe = [
      `const mod = await import(${JSON.stringify(TOOL_PATH)});`,
      `const code = await mod.main(["--help"]);`,
      `process.exit(code);`,
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      ["-e", probe, "engine", "--unknown-engine-flag"],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      },
    );
    expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
    expect(result.stdout).toContain("Usage: claude-mem");
  });
});

describe("claude-mem plugin — composed doctor check", () => {
  let tmp = "";
  let project = "";

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "aidlc-claude-mem-doctor-"));
    project = join(tmp, "project");
    mkdirSync(project, { recursive: true });
    cpSync(CLAUDE_DIST, join(project, ".claude"), { recursive: true });
    cpSync(MEMORY_DIST, join(project, "aidlc"), { recursive: true });
    const compose = spawnSync(
      process.execPath,
      [join(PLUGIN_DIST, "hooks", "compose.ts")],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: project,
        encoding: "utf-8",
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: PLUGIN_DIST,
          CLAUDE_PROJECT_DIR: project,
          AIDLC_HARNESS_DIR: ".claude",
        },
      },
    );
    if (compose.status !== 0) {
      throw new Error(
        `claude-mem compose failed: ${compose.stderr ?? compose.stdout}`,
      );
    }
  });

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("doctor surfaces the plugin's checks after compose", () => {
    const doctor = spawnSync(
      process.execPath,
      [
        join(project, ".claude", "tools", "aidlc-utility.ts"),
        "doctor",
        "--verbose",
        "--project-dir",
        project,
      ],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: project,
        encoding: "utf-8",
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: project,
          AIDLC_HARNESS_DIR: ".claude",
          AIDLC_PLUGIN_DOCTOR_TIMEOUT_MS: String(
            remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          ),
        },
      },
    );
    expect(doctor.status, `${doctor.stdout ?? ""}${doctor.stderr ?? ""}`).toBe(0);
    expect(doctor.stdout).toContain("Plugin check (claude-mem):");
  });
});

describe("claude-mem client redaction and loopback HTTP worker", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.stop(true);
    }
  });

  test("strips nested/reconstructed <private> tags and redacts case-insensitive Bearer/API keys", () => {
    expect(
      stripPrivateTags(
        "a <private>outer <private>inner</private> tail</private> b",
      ),
    ).toBe("a  b");
    expect(
      stripPrivateTags("x <pri<private>drop</private>vate>hidden</private> y"),
    ).toBe("x  y");

    const text = redactClaudeMemText(
      "bearer tok_1 BEARER TOK_2 sk-proj-1234567890abcdef ghp_1234567890abcdefghij1234567890 AIzaSyD1234567890abcdefghijklmno AKIAIOSFODNN7EXAMPLE xoxb-1234567890-abcdef12345",
    );
    expect(text).not.toContain("tok_1");
    expect(text).not.toContain("TOK_2");
    expect(text).not.toContain("sk-proj-1234567890abcdef");
    expect(text).not.toContain("ghp_1234567890abcdefghij1234567890");
    expect(text).not.toContain("AIzaSyD1234567890abcdefghijklmno");
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).not.toContain("xoxb-1234567890-abcdef12345");
    expect(text).toContain("Bearer [REDACTED]");

    const meta = redactClaudeMemMetadata({
      auth: "BeArEr meta_secret",
      nested: [{ secret: "<private>x</private>safe", key: "gho_1234567890abcdefghij1234567890" }],
    }) as Record<string, unknown>;
    expect(meta.auth).toBe("Bearer [REDACTED]");
    expect(meta.nested).toEqual([{ secret: "safe", key: "[REDACTED]" }]);
    expect(parseObservationIds("- #10\n- #25\n- #10")).toEqual([10, 25]);
  });

  test("enforces SPEC HTTP routes, headers, project isolation, and redaction on 127.0.0.1:0", async () => {
    const requests: RecordedRequest[] = [];
    let batchShape: "object" | "array" = "object";

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const rawBody = req.method === "POST" ? await req.text() : "";
        const body = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
        const headers: Record<string, string> = {};
        req.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        requests.push({
          method: req.method,
          pathname: url.pathname,
          searchParams: Object.fromEntries(url.searchParams.entries()),
          headers,
          body,
        });

        if (url.pathname === "/api/health") {
          return Response.json({ status: "ok" });
        }
        if (url.pathname === "/api/search") {
          const q = url.searchParams.get("query") ?? "";
          if (q === "empty-index") {
            return Response.json({
              observations: [],
              sessions: [],
              prompts: [],
              totalResults: 0,
              query: q,
            });
          }
          return Response.json({
            observations: [
              { id: 101, project: "aidlc-proj", title: "Valid" },
              { id: 202, project: "other-proj", title: "Cross-project leak" },
            ],
            sessions: [{ id: 1, project: "other-proj" }],
            prompts: [{ id: 2, project: "aidlc-proj" }],
            totalResults: 2,
            query: q,
          });
        }
        if (url.pathname === "/api/context/semantic") {
          return Response.json({
            context: "## Relevant Past Work\n- #301 Sem hit",
            count: 1,
          });
        }
        if (url.pathname === "/api/timeline") {
          return Response.json({
            content: [{ type: "text", text: "Timeline #101 -> #102" }],
          });
        }
        if (url.pathname === "/api/observations/batch") {
          const items = [
            { id: 101, project: "aidlc-proj", text: "Owned" },
            { id: 202, project: "other-proj", text: "Foreign" },
          ];
          return Response.json(
            batchShape === "array" ? items : { observations: items },
          );
        }
        if (url.pathname === "/api/memory/save") {
          return Response.json({ saved: true, id: 888 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    servers.push(server);

    const workerUrl = `http://127.0.0.1:${server.port}`;
    const client = createClaudeMemClient({
      workerUrl,
      project: "aidlc-proj",
      token: "aidlc-token",
    });

    expect((await client.health()).ok).toBe(true);

    const shortSearch = await client.search({ query: "ab" });
    expect(shortSearch.observations).toEqual([
      { id: 101, project: "aidlc-proj", title: "Valid" },
    ]);
    expect(shortSearch.sessions).toEqual([]);
    expect(shortSearch.prompts).toEqual([{ id: 2, project: "aidlc-proj" }]);
    expect(
      requests.some((r) => r.pathname === "/api/context/semantic"),
    ).toBe(false);

    const semSearch = await client.search({ query: "empty-index" });
    expect(semSearch.semanticIds).toEqual([301]);

    const timeline = await client.timeline({
      anchor: 101,
      depth_before: 2,
      depth_after: 2,
    });
    expect(timeline.ids).toEqual([101, 102]);

    const batchObj = await client.getObservations({ ids: [101, 202] });
    expect(batchObj.observations).toEqual([
      { id: 101, project: "aidlc-proj", text: "Owned" },
    ]);
    batchShape = "array";
    const batchArr = await client.getObservations({ ids: [101, 202] });
    expect(batchArr.observations).toEqual([
      { id: 101, project: "aidlc-proj", text: "Owned" },
    ]);

    const saveRes = await client.save({
      title: "Decision bearer tok_title",
      text: "Keep <pri<private>x</private>vate>hidden</private> and BEARER tok_body",
      metadata: { token: "bearer tok_meta", ok: true },
    });
    expect(saveRes.ok).toBe(true);

    for (const req of requests) {
      expect(req.headers["user-agent"]).toBe(
        "claude-mem-aidlc-workflows/0.1.0",
      );
      expect(req.headers["x-claude-mem-token"]).toBe("aidlc-token");
      expect(req.headers.authorization).toBe("Bearer aidlc-token");
      expect(req.headers.origin).toBeUndefined();
      expect(req.headers.referer).toBeUndefined();
      for (const h of Object.keys(req.headers)) {
        expect(h.startsWith("sec-fetch-")).toBe(false);
      }
    }

    const batchRequests = requests.filter(
      (r) => r.pathname === "/api/observations/batch",
    );
    expect(batchRequests.length).toBe(2);
    for (const req of batchRequests) {
      expect((req.body as { countAccess: boolean }).countAccess).toBe(false);
    }

    const saveRequests = requests.filter(
      (r) => r.pathname === "/api/memory/save",
    );
    expect(saveRequests.length).toBe(1);
    expect(saveRequests[0].body).toEqual({
      text: "Keep  and Bearer [REDACTED]",
      title: "Decision Bearer [REDACTED]",
      project: "aidlc-proj",
      metadata: { token: "Bearer [REDACTED]", ok: true },
    });
  });

  test("fails closed on empty project, anchor/query conflict, and degrades gracefully offline", async () => {
    const client = createClaudeMemClient({
      workerUrl: "http://127.0.0.1:1",
      project: "   ",
      timeoutMs: 250,
    });

    await expect(client.search({ query: "q" })).rejects.toThrow(
      ClaudeMemValidationError,
    );
    await expect(
      client.timeline({ anchor: 1, query: "both", project: "aidlc-proj" }),
    ).rejects.toThrow(ClaudeMemValidationError);
    await expect(
      client.timeline({ project: "aidlc-proj" }),
    ).rejects.toThrow(ClaudeMemValidationError);

    const offlineClient = createClaudeMemClient({
      workerUrl: "http://127.0.0.1:1",
      project: "aidlc-proj",
      timeoutMs: 250,
    });
    const health = await offlineClient.health();
    expect(health.ok).toBe(false);
    expect(health.offline).toBe(true);

    const search = await offlineClient.search({ query: "anything" });
    expect(search.ok).toBe(false);
    expect(search.offline).toBe(true);
    expect(search.observations).toEqual([]);

    // CLI main() returns non-zero validation code when project is empty
    const exitCode = await main(["search", "--project", "   ", "--query", "x"]);
    expect(exitCode).toBe(2);
  });
});
