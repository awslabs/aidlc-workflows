// claude-mem.ts — Self-contained Claude-Mem worker client for AI-DLC workflows.
//
// Ships to the harness tools/ directory via the claude-mem plugin without
// importing core/tools/aidlc-lib.ts so the plugin remains portable.
import { basename, resolve } from "node:path";

const DEFAULT_WORKER_URL = "http://127.0.0.1:37777";
const DEFAULT_TIMEOUT_MS = 3_000;
const USER_AGENT = "claude-mem-aidlc-workflows/0.1.0";

const INNER_PRIVATE_TAG_RE =
  /<private\b[^>]*>(?:(?!<private\b)[\s\S])*?<\/private>/gi;
const UNCLOSED_PRIVATE_TAG_RE = /<private\b[^>]*>[\s\S]*$/i;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  ],
  [/\bbearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]"],
  [/\bsk-[A-Za-z0-9\-_]{16,}\b/g, "[REDACTED]"],
  [
    /\b(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    "[REDACTED]",
  ],
  [/\bAIza[0-9A-Za-z\-_]{20,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bxox[bpas]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED]"],
];

export class ClaudeMemValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeMemValidationError";
  }
}

export interface ClaudeMemClientOptions {
  workerUrl?: string;
  project?: string;
  directory?: string;
  token?: string;
  allowSave?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ClaudeMemOfflineResult {
  ok: false;
  offline: true;
  status?: number;
  error: string;
}

export interface ClaudeMemHealthResult {
  ok: boolean;
  offline?: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}

export interface ClaudeMemSearchResult {
  ok: boolean;
  offline?: boolean;
  status?: number;
  project: string;
  query: string;
  observations: Record<string, unknown>[];
  sessions: Record<string, unknown>[];
  prompts: Record<string, unknown>[];
  semanticContext?: string;
  semanticIds: number[];
  totalResults: number;
  error?: string;
}

export interface ClaudeMemTimelineResult {
  ok: boolean;
  offline?: boolean;
  status?: number;
  project: string;
  text: string;
  ids: number[];
  error?: string;
}

export interface ClaudeMemBatchResult {
  ok: boolean;
  offline?: boolean;
  status?: number;
  project: string;
  observations: Record<string, unknown>[];
  error?: string;
}

export interface ClaudeMemSaveResult {
  ok: boolean;
  offline?: boolean;
  skipped?: boolean;
  reason?: string;
  status?: number;
  project: string;
  data?: unknown;
  error?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripPrivateTags(value: string): string {
  let prev = value;
  while (true) {
    const next = prev.replace(INNER_PRIVATE_TAG_RE, "");
    if (next === prev) break;
    prev = next;
  }
  return prev.replace(UNCLOSED_PRIVATE_TAG_RE, "");
}

export function redactClaudeMemText(value: string): string {
  let result = stripPrivateTags(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function redactClaudeMemMetadata(value: unknown): unknown {
  if (typeof value === "string") {
    return redactClaudeMemText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactClaudeMemMetadata(item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[redactClaudeMemText(key)] = redactClaudeMemMetadata(entry);
    }
    return out;
  }
  return value;
}

export function parseObservationIds(text: string): number[] {
  const seen = new Set<number>();
  for (const match of text.matchAll(/#(\d+)\b/g)) {
    const id = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(id) && id > 0) {
      seen.add(id);
    }
  }
  return [...seen];
}

function normalizeWorkerUrl(workerUrl?: string): string {
  const raw = (
    workerUrl ??
    process.env.CLAUDE_MEM_WORKER_URL ??
    DEFAULT_WORKER_URL
  ).trim();
  return raw.replace(/\/+$/, "") || DEFAULT_WORKER_URL;
}

function resolveProjectName(
  explicitProject: string | undefined,
  defaultProject: string | undefined,
  directory: string | undefined,
): string {
  if (explicitProject !== undefined) {
    const trimmed = explicitProject.trim();
    if (!trimmed) {
      throw new ClaudeMemValidationError(
        "Claude-Mem project must be a non-empty string",
      );
    }
    return trimmed;
  }
  const fallback =
    defaultProject?.trim() ||
    (directory ? basename(resolve(directory)) : "");
  if (!fallback) {
    throw new ClaudeMemValidationError(
      "Claude-Mem project is required; pass --project '<project>'",
    );
  }
  return fallback;
}

function filterRecordsByProject(
  items: unknown,
  project: string,
): Record<string, unknown>[] {
  if (!Array.isArray(items)) return [];
  const filtered: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    if (
      Object.hasOwn(item, "project") &&
      item.project !== undefined &&
      item.project !== null &&
      item.project !== project
    ) {
      continue;
    }
    filtered.push(item);
  }
  return filtered;
}

function buildWorkerHeaders(
  token: string | undefined,
  hasJsonBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "application/json",
  };
  if (hasJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  const trimmedToken = token?.trim();
  if (trimmedToken) {
    headers["X-Claude-Mem-Token"] = trimmedToken;
    headers.Authorization = `Bearer ${trimmedToken}`;
  }
  return headers;
}

async function requestWorkerJson(
  baseUrl: string,
  route: string,
  init: {
    method: "GET" | "POST";
    body?: unknown;
    token?: string;
    timeoutMs: number;
    fetchImpl: typeof fetch;
  },
): Promise<
  { ok: true; status: number; data: unknown } | ClaudeMemOfflineResult
> {
  const url = `${baseUrl}${route}`;
  const hasJsonBody = init.body !== undefined;
  try {
    const response = await init.fetchImpl(url, {
      method: init.method,
      headers: buildWorkerHeaders(init.token, hasJsonBody),
      ...(hasJsonBody ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs),
    });
    if (!response.ok) {
      return {
        ok: false,
        offline: true,
        status: response.status,
        error: `Claude-Mem worker returned HTTP ${response.status}`,
      };
    }
    const text = await response.text();
    if (!text.trim()) {
      return { ok: true, status: response.status, data: {} };
    }
    return {
      ok: true,
      status: response.status,
      data: JSON.parse(text) as unknown,
    };
  } catch (err) {
    return {
      ok: false,
      offline: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function createClaudeMemClient(options: ClaudeMemClientOptions = {}) {
  const baseUrl = normalizeWorkerUrl(options.workerUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const getToken = () =>
    options.token ?? process.env.CLAUDE_MEM_API_TOKEN ?? undefined;

  return {
    async health(): Promise<ClaudeMemHealthResult> {
      const res = await requestWorkerJson(baseUrl, "/api/health", {
        method: "GET",
        token: getToken(),
        timeoutMs,
        fetchImpl,
      });
      if (!res.ok) return res;
      return { ok: true, status: res.status, data: res.data };
    },

    async search(params: {
      query: string;
      project?: string;
      type?: string;
      limit?: number;
      semantic?: boolean;
    }): Promise<ClaudeMemSearchResult> {
      const project = resolveProjectName(
        params.project,
        options.project,
        options.directory,
      );
      const query = params.query ?? "";
      const trimmedQuery = query.trim();
      const limit = params.limit ?? 10;

      const qs = new URLSearchParams({
        format: "json",
        project,
        limit: String(limit),
      });
      if (trimmedQuery) qs.set("query", trimmedQuery);
      if (params.type?.trim()) qs.set("type", params.type.trim());

      const res = await requestWorkerJson(
        baseUrl,
        `/api/search?${qs.toString()}`,
        {
          method: "GET",
          token: getToken(),
          timeoutMs,
          fetchImpl,
        },
      );
      if (!res.ok) {
        return {
          ...res,
          project,
          query: trimmedQuery,
          observations: [],
          sessions: [],
          prompts: [],
          semanticIds: [],
          totalResults: 0,
        };
      }

      const payload = isPlainRecord(res.data) ? res.data : {};
      const observations = filterRecordsByProject(payload.observations, project);
      const sessions = filterRecordsByProject(payload.sessions, project);
      const prompts = filterRecordsByProject(payload.prompts, project);

      let semanticContext: string | undefined;
      let semanticIds: number[] = [];
      if (
        trimmedQuery.length >= 3 &&
        (params.semantic === true || observations.length === 0)
      ) {
        const sem = await requestWorkerJson(baseUrl, "/api/context/semantic", {
          method: "POST",
          body: {
            q: trimmedQuery,
            project,
            limit,
            format: "index",
          },
          token: getToken(),
          timeoutMs,
          fetchImpl,
        });
        if (
          sem.ok &&
          isPlainRecord(sem.data) &&
          typeof sem.data.context === "string"
        ) {
          semanticContext = sem.data.context;
          semanticIds = parseObservationIds(sem.data.context);
        }
      }

      return {
        ok: true,
        status: res.status,
        project,
        query: trimmedQuery,
        observations,
        sessions,
        prompts,
        ...(semanticContext !== undefined ? { semanticContext } : {}),
        semanticIds,
        totalResults: observations.length + sessions.length + prompts.length,
      };
    },

    async timeline(params: {
      anchor?: number;
      query?: string;
      project?: string;
      depth_before?: number;
      depth_after?: number;
    }): Promise<ClaudeMemTimelineResult> {
      const project = resolveProjectName(
        params.project,
        options.project,
        options.directory,
      );
      const hasAnchor = params.anchor !== undefined;
      const trimmedQuery = params.query?.trim();
      const hasQuery = Boolean(trimmedQuery);

      if (hasAnchor && hasQuery) {
        throw new ClaudeMemValidationError(
          "Claude-Mem timeline anchor and query are mutually exclusive",
        );
      }
      if (!hasAnchor && !hasQuery) {
        throw new ClaudeMemValidationError(
          "Claude-Mem timeline requires either --anchor or --query",
        );
      }
      if (
        hasAnchor &&
        (!Number.isInteger(params.anchor) || (params.anchor ?? 0) <= 0)
      ) {
        throw new ClaudeMemValidationError(
          "Claude-Mem timeline anchor must be a positive integer",
        );
      }

      const qs = new URLSearchParams({ project });
      if (hasAnchor) {
        qs.set("anchor", String(params.anchor));
      } else if (trimmedQuery) {
        qs.set("query", trimmedQuery);
      }
      if (params.depth_before !== undefined) {
        qs.set("depth_before", String(params.depth_before));
      }
      if (params.depth_after !== undefined) {
        qs.set("depth_after", String(params.depth_after));
      }

      const res = await requestWorkerJson(
        baseUrl,
        `/api/timeline?${qs.toString()}`,
        {
          method: "GET",
          token: getToken(),
          timeoutMs,
          fetchImpl,
        },
      );
      if (!res.ok) {
        return { ...res, project, text: "", ids: [] };
      }

      const content =
        isPlainRecord(res.data) && Array.isArray(res.data.content)
          ? res.data.content
          : [];
      const first = isPlainRecord(content[0]) ? content[0] : undefined;
      const text = typeof first?.text === "string" ? first.text : "";
      return {
        ok: true,
        status: res.status,
        project,
        text,
        ids: parseObservationIds(text),
      };
    },

    async getObservations(params: {
      ids: number[];
      project?: string;
      limit?: number;
    }): Promise<ClaudeMemBatchResult> {
      const project = resolveProjectName(
        params.project,
        options.project,
        options.directory,
      );
      if (!Array.isArray(params.ids) || params.ids.length === 0) {
        throw new ClaudeMemValidationError(
          "Claude-Mem get requires at least one positive integer id",
        );
      }
      const ids = params.ids.filter((id) => Number.isInteger(id) && id > 0);
      if (ids.length !== params.ids.length) {
        throw new ClaudeMemValidationError(
          "Claude-Mem observation ids must be positive integers",
        );
      }

      const res = await requestWorkerJson(baseUrl, "/api/observations/batch", {
        method: "POST",
        body: {
          ids,
          project,
          countAccess: false,
          limit: params.limit ?? ids.length,
        },
        token: getToken(),
        timeoutMs,
        fetchImpl,
      });
      if (!res.ok) {
        return { ...res, project, observations: [] };
      }

      const raw = Array.isArray(res.data)
        ? res.data
        : isPlainRecord(res.data) && Array.isArray(res.data.observations)
          ? res.data.observations
          : [];
      return {
        ok: true,
        status: res.status,
        project,
        observations: filterRecordsByProject(raw, project),
      };
    },

    async save(params: {
      text: string;
      title?: string;
      project?: string;
      metadata?: Record<string, unknown>;
      cwd?: string;
    }): Promise<ClaudeMemSaveResult> {
      if (options.allowSave === false) {
        throw new ClaudeMemValidationError(
          "Claude-Mem save is disabled when allowSave=false",
        );
      }
      const project = resolveProjectName(
        params.project,
        options.project,
        options.directory,
      );
      if (typeof params.text !== "string" || !params.text.trim()) {
        throw new ClaudeMemValidationError(
          "Claude-Mem save requires non-empty text",
        );
      }

      const redactedText = redactClaudeMemText(params.text).trim();
      if (!redactedText) {
        return {
          ok: true,
          skipped: true,
          reason: "Content omitted because all text was redacted",
          project,
        };
      }

      const redactedTitle =
        params.title !== undefined
          ? redactClaudeMemText(params.title).trim()
          : undefined;
      const redactedMetadata =
        params.metadata !== undefined
          ? (redactClaudeMemMetadata(params.metadata) as Record<
              string,
              unknown
            >)
          : undefined;

      const body: Record<string, unknown> = {
        text: redactedText,
        project,
      };
      if (redactedTitle) body.title = redactedTitle;
      if (redactedMetadata !== undefined) body.metadata = redactedMetadata;
      const cwd = params.cwd ?? options.directory;
      if (cwd) body.cwd = cwd;

      const res = await requestWorkerJson(baseUrl, "/api/memory/save", {
        method: "POST",
        body,
        token: getToken(),
        timeoutMs,
        fetchImpl,
      });
      if (!res.ok) {
        return { ...res, project };
      }
      return {
        ok: true,
        status: res.status,
        project,
        data: res.data,
      };
    },
  };
}

const USAGE = [
  "Usage: claude-mem <subcommand> [options]",
  "",
  "Subcommands:",
  "  health                                  Probe local worker liveness",
  "  search   --project '<p>' --query '<q>'  Search observations + semantic fallback",
  "  timeline --project '<p>' (--anchor <id> | --query '<q>')",
  "  get      --project '<p>' --ids <1,2>    Fetch full observations (countAccess: false)",
  "  save     --project '<p>' --text '<t>'   Opt-in save with <private> and secret redaction",
  "",
  "Options: --worker-url <url> --token <tok> --limit <n> --type '<t>' --semantic --json",
].join("\n");

interface ParsedCli {
  subcommand?: string;
  flags: Record<string, string | boolean>;
}

function parseCli(argv: string[]): ParsedCli {
  const flags: Record<string, string | boolean> = {};
  let subcommand: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "--json" || token === "--semantic") {
      flags[token.slice(2)] = true;
      continue;
    }
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new ClaudeMemValidationError(`Missing value for --${key}`);
      }
      flags[key] = next;
      i += 1;
      continue;
    }
    if (!subcommand) {
      subcommand = token;
    } else {
      throw new ClaudeMemValidationError(`Unexpected positional argument: ${token}`);
    }
  }
  return { subcommand, flags };
}

function stringFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function intFlag(
  flags: Record<string, string | boolean>,
  key: string,
): number | undefined {
  const raw = stringFlag(flags, key);
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== raw.trim()) {
    throw new ClaudeMemValidationError(`--${key} must be an integer`);
  }
  return parsed;
}

export async function main(argv: string[]): Promise<number> {
  try {
    const { subcommand, flags } = parseCli(argv);
    if (flags.help || !subcommand) {
      process.stdout.write(`${USAGE}\n`);
      return flags.help ? 0 : 2;
    }

    const client = createClaudeMemClient({
      workerUrl: stringFlag(flags, "worker-url"),
      token: stringFlag(flags, "token"),
      directory:
        process.env.AIDLC_PROJECT_DIR ??
        process.env.CLAUDE_PROJECT_DIR ??
        undefined,
    });

    let result: unknown;
    switch (subcommand) {
      case "health":
        result = await client.health();
        break;
      case "search":
        result = await client.search({
          query: stringFlag(flags, "query") ?? "",
          project: stringFlag(flags, "project"),
          type: stringFlag(flags, "type"),
          limit: intFlag(flags, "limit"),
          semantic: flags.semantic === true,
        });
        break;
      case "timeline":
        result = await client.timeline({
          anchor: intFlag(flags, "anchor"),
          query: stringFlag(flags, "query"),
          project: stringFlag(flags, "project"),
          depth_before: intFlag(flags, "depth-before"),
          depth_after: intFlag(flags, "depth-after"),
        });
        break;
      case "get": {
        const rawIds = stringFlag(flags, "ids") ?? "";
        const ids = rawIds
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => Number.parseInt(part, 10));
        result = await client.getObservations({
          ids,
          project: stringFlag(flags, "project"),
          limit: intFlag(flags, "limit"),
        });
        break;
      }
      case "save": {
        const rawMeta = stringFlag(flags, "metadata");
        let metadata: Record<string, unknown> | undefined;
        if (rawMeta !== undefined) {
          const parsed = JSON.parse(rawMeta) as unknown;
          if (!isPlainRecord(parsed)) {
            throw new ClaudeMemValidationError(
              "--metadata must be a JSON object",
            );
          }
          metadata = parsed;
        }
        result = await client.save({
          text: stringFlag(flags, "text") ?? "",
          title: stringFlag(flags, "title"),
          project: stringFlag(flags, "project"),
          metadata,
          cwd: stringFlag(flags, "cwd"),
        });
        break;
      }
      default:
        throw new ClaudeMemValidationError(`Unknown subcommand: ${subcommand}`);
    }

    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    return err instanceof ClaudeMemValidationError ? 2 : 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}
