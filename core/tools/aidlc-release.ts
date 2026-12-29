import { DEFAULT_SUBPROCESS_TIMEOUT_MS, LONG_SUBPROCESS_TIMEOUT_MS, EXTENDED_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  compareVersions,
  parseVersion,
  PREVIEW_CHANNEL,
  PREVIEW_VERSION,
  requireVersion,
} from "./aidlc-channel.ts";
import { resolvedReleaseSettings } from "./aidlc-machine-config.ts";
import {
  dotenvLoaded,
  isCompiledExecutable,
  LAUNCHED_WITHOUT_CONFIG_ENV,
  setByDotenvFile,
  typedHarnessName,
} from "./aidlc-runtime-paths.ts";

export type ReleaseAsset = {
  name: string;
  sha256: string;
  bytes: number;
  kind: "binary" | "runtime" | "installer";
  target?: string;
  verification?: {
    status: "VERIFIED" | "UNVERIFIED";
    mode: "full-runtime" | "inspection-only";
    hostTarget: string;
  };
};

export type ReleaseManifest = {
  schemaVersion: 1;
  version: string;
  date: string;
  sourceRef?: string;
  sourceDigest?: string;
  distributions: Array<{ name: string; productName: string }>;
  assets: ReleaseAsset[];
  // What this release's own lifecycle can do. Older releases omit the field,
  // and older readers ignore it.
  capabilities?: string[];
};

// A release that can be installed and removed as root with --allow-root.
// Root installs are refused for releases without it, so a root install can
// always be removed by the release it activates.
export const ROOT_LIFECYCLE_CAPABILITY = "root-lifecycle";

export function releaseSupportsRootLifecycle(manifest: Pick<ReleaseManifest, "capabilities">): boolean {
  return Array.isArray(manifest.capabilities) &&
    manifest.capabilities.includes(ROOT_LIFECYCLE_CAPABILITY);
}

export function releaseRuntimeAsset(version: string): string {
  return `aidlc-runtime-${requireVersion(version)}.tar.gz`;
}

export function releaseCopyRuntimeAsset(version: string): string {
  return `aidlc-copy-runtime-${requireVersion(version)}.tar.gz`;
}

function validateSelectedAsset(asset: ReleaseAsset, version: string): void {
  if (asset.name === releaseRuntimeAsset(version)) {
    if (
      asset.kind !== "runtime" ||
      asset.target !== undefined ||
      asset.verification !== undefined
    ) {
      throw new Error(`${asset.name}: invalid selected runtime metadata`);
    }
    return;
  }
  if (asset.name === "install.sh" || asset.name === "install.ps1") {
    if (
      asset.kind !== "installer" ||
      asset.target !== undefined ||
      asset.verification !== undefined
    ) {
      throw new Error(`${asset.name}: invalid selected installer metadata`);
    }
    return;
  }
  if (asset.kind === "binary" && asset.target) {
    const expected = `aidlc-${asset.target}${asset.target.startsWith("windows-") ? ".exe" : ""}`;
    const verification = asset.verification;
    const verificationValid = verification === undefined ||
      (
        verification !== null &&
        typeof verification === "object" &&
        (verification.status === "VERIFIED" || verification.status === "UNVERIFIED") &&
        (verification.mode === "full-runtime" || verification.mode === "inspection-only") &&
        typeof verification.hostTarget === "string" &&
        /^[a-z0-9][a-z0-9-]*$/.test(verification.hostTarget)
      );
    if (asset.name === expected && verificationValid) return;
  }
  throw new Error(`${asset.name}: invalid selected release asset metadata`);
}

export class ReleaseUnavailableError extends Error {
  constructor(
    message: string,
    readonly code?:
      | "preview-api-required"
      | "preview-unpublished"
      | "preview-list-too-large"
      | "certificate-untrusted"
      // The first request found no one to connect to; config names the site.
      | "unreachable"
      // The release's own version file is not there: the site has no such release.
      | "not-found",
  ) {
    super(message);
    this.name = "ReleaseUnavailableError";
  }
}

// The line after a download whose certificate check failed on an authority no trust store here holds, when the
// guard dropped a project dotenv file's certificate switch: the download checked certificates there, and --ca-bundle
// is how a network that looks inside secure connections is trusted. A refused or lost connection checked no
// certificate and gets no line.
// The drop happens in the process Bun loaded the files into: this one, or the dispatcher that started this tool
// with --no-env-file (it says so in LAUNCHED_WITHOUT_CONFIG_ENV, as it does for doctor).
export function projectTlsSwitchNote(error: unknown): string | null {
  const dropped = !isCompiledExecutable() &&
    (dotenvLoaded() || process.env[LAUNCHED_WITHOUT_CONFIG_ENV] === "1") &&
    setByDotenvFile("NODE_TLS_REJECT_UNAUTHORIZED");
  return error instanceof ReleaseUnavailableError && error.code === "certificate-untrusted" && dropped
    ? "AI-DLC could not connect to its download site. A .env file in this project sets NODE_TLS_REJECT_UNAUTHORIZED, which can turn off the check that a secure connection reaches the real site. AI-DLC does not use that setting from a project's files, so the check stayed on. If your network looks inside secure connections, as some company networks do, that check fails, and that is likely why. Ask whoever runs the network for its certificate file, then run the command again with --ca-bundle <that file>."
    : null;
}

// The codes Bun gives a failed certificate check that a certificate file mends: the site's certificate chains to an
// authority no trust store here holds, as behind a network that looks inside secure connections. Bun gives these
// the names Node gives them; its names for a refused or lost connection differ between Bun 1.3.8 and 1.4.4, so
// nothing keys on those.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
]);

export class ReleaseDownloadSizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseDownloadSizeError";
  }
}

const MAX_ASSET_BYTES = 1024 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const RELEASE_LIST_PAGE_SIZE = 20;
const MAX_RELEASE_LIST_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_RELEASE_LIST_PAGES = 25;
const PROGRESS_WIDTH = 72;
const PROVENANCE_BUNDLE = "aidlc-release.intoto.jsonl";
const DEFAULT_RELEASE_REPOSITORY = "awslabs/aidlc-workflows";
const GITHUB_API_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "aidlc-native-lifecycle",
  "X-GitHub-Api-Version": "2022-11-28",
};

function releaseTrust(version: string): { repository: string; workflow: string } {
  const repository =
    process.env.AIDLC_RELEASE_REPOSITORY ?? DEFAULT_RELEASE_REPOSITORY;
  const workflowName = parseVersion(version).channel === PREVIEW_CHANNEL
    ? "preview-release.yml"
    : "release.yml";
  const workflow =
    process.env.AIDLC_RELEASE_WORKFLOW ??
    `${repository}/.github/workflows/${workflowName}`;
  return { repository, workflow };
}

function defaultReleaseBaseUrl(): string {
  const repository =
    process.env.AIDLC_RELEASE_REPOSITORY ?? DEFAULT_RELEASE_REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("AIDLC_RELEASE_REPOSITORY must be owner/name");
  }
  return `https://github.com/${repository}/releases`;
}

// The releases-list API endpoint behind a release base URL. github.com hosts
// derive it (`https://github.com/<owner>/<repo>/releases` becomes
// `https://api.github.com/repos/<owner>/<repo>/releases`); every other host,
// including the loopback test fixture, must name it explicitly through
// AIDLC_RELEASE_API_URL or `--release-api-url`.
export function releaseApiUrl(baseUrl: string, explicit?: string): string {
  const configured = explicit || process.env.AIDLC_RELEASE_API_URL;
  if (configured) {
    assertReleaseUrl(configured);
    return configured.replace(/\/+$/, "");
  }
  const parsed = new URL(baseUrl);
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/?$/.exec(parsed.pathname);
  if (parsed.protocol !== "https:" || parsed.hostname !== "github.com" || !match) {
    throw new ReleaseUnavailableError(
      `${PREVIEW_CHANNEL} releases cannot be listed for ${redact(baseUrl)}; pass --release-api-url or set AIDLC_RELEASE_API_URL`,
      "preview-api-required",
    );
  }
  return `https://api.github.com/repos/${match[1]}/${match[2]}/releases`;
}

// Only the release asset itself keeps a line: the metadata files read to
// verify it (version.json, checksums, the attestation, a .sha256 sidecar) would
// each add one more. In a terminal they show a transient "Downloading ..." that
// is cleared when the file is in; when output is captured they print nothing.
// Returns the bytes to write to stderr, or null for no output.
export function progressLine(
  url: string,
  complete: boolean,
  metadata: boolean,
  tty: boolean,
): string | null {
  const name = basename(new URL(url).pathname) || "release asset";
  const message = complete ? `Downloaded ${name}` : `Downloading ${name}...`;
  if (!tty) return complete && !metadata ? `${message}\n` : null;
  if (complete && metadata) return `\r${"".padEnd(PROGRESS_WIDTH)}\r`;
  return `\r${message.slice(0, PROGRESS_WIDTH).padEnd(PROGRESS_WIDTH)}${complete ? "\n" : ""}`;
}

function progress(url: string, complete: boolean, metadata: boolean): void {
  if (process.env.AIDLC_ROUTE_OUTPUT_MODE !== "human") return;
  const line = progressLine(url, complete, metadata, Boolean(process.stderr.isTTY));
  if (line !== null) process.stderr.write(line);
}

function assertMetadataSize(path: string, name: string): void {
  if (statSync(path).size > MAX_METADATA_BYTES) {
    throw new Error(`${name} exceeds the 1 MiB metadata limit`);
  }
}

function safeAssetName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || basename(name) !== name) {
    throw new Error(`unsafe release asset name: ${name}`);
  }
  return name;
}

function readChecksums(path: string): Map<string, string> {
  assertMetadataSize(path, "checksums.txt");
  const rows = new Map<string, string>();
  for (const line of readFileSync(path, "utf-8").trim().split(/\r?\n/).filter(Boolean)) {
    const match = /^([a-f0-9]{64}) {2}([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(line);
    if (!match) throw new Error(`malformed checksums.txt row: ${line}`);
    if (rows.has(match[2])) throw new Error(`duplicate checksums.txt row: ${match[2]}`);
    rows.set(match[2], match[1]);
  }
  return rows;
}

export function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function verifiedChecksums(directory: string): Map<string, string> {
  const checksumsPath = join(directory, "checksums.txt");
  if (!existsSync(checksumsPath)) throw new Error("release is missing checksums.txt");
  const rows = readChecksums(checksumsPath);
  const expected = rows.get("version.json");
  if (!expected) throw new Error("checksums.txt has no version.json checksum");
  const manifestPath = join(directory, "version.json");
  if (!existsSync(manifestPath)) throw new Error("release is missing version.json");
  const actual = digest(manifestPath);
  if (actual !== expected) {
    throw new Error(`version.json: checksum mismatch (expected ${expected}, got ${actual})`);
  }
  return rows;
}

// Whether an attestation was checked. Without `gh`, or with a `gh` too old to
// verify attestations, only the checksums bind the release.
export type AttestationOutcome = "verified" | "absent" | "unsupported";

export function verifyReleaseProvenance(
  directory: string,
  manifest: ReleaseManifest,
  subject = join(directory, "checksums.txt"),
): AttestationOutcome {
  const bundle = join(directory, PROVENANCE_BUNDLE);
  if (!existsSync(bundle)) {
    throw new Error(`release is missing ${PROVENANCE_BUNDLE}`);
  }
  assertMetadataSize(bundle, PROVENANCE_BUNDLE);
  const trust = releaseTrust(manifest.version);
  const configuredGh = process.env.AIDLC_GH_BIN?.trim();
  const gh = configuredGh || "gh";
  let capabilityAvailable = false;
  try {
    const capability = Bun.spawnSync([gh, "attestation", "verify", "--help"], {
      env: { ...process.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const help = [
      Buffer.from(capability.stdout ?? new Uint8Array()).toString("utf-8"),
      Buffer.from(capability.stderr ?? new Uint8Array()).toString("utf-8"),
    ].join("\n");
    capabilityAvailable = capability.exitCode === 0 &&
      ["--signer-workflow", "--source-ref", "--source-digest"].every((flag) =>
        help.includes(flag)
      );
  } catch {
    return "absent";
  }
  if (!capabilityAvailable) return "unsupported";
  const result = Bun.spawnSync([
    gh,
    "attestation",
    "verify",
    subject,
    "--bundle",
    bundle,
    "--repo",
    trust.repository,
    "--signer-workflow",
    trust.workflow,
    // Release attestations are issued on github.com. Without --hostname, gh
    // uses its default host, which may be a GitHub Enterprise host that cannot
    // verify them.
    "--hostname",
    "github.com",
    "--source-ref",
    manifest.sourceRef ?? `refs/tags/v${manifest.version}`,
    ...(manifest.sourceDigest
      ? ["--source-digest", manifest.sourceDigest]
      : []),
  ], {
    env: { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = Buffer.from(result.stderr ?? new Uint8Array()).toString("utf-8").trim();
    // Name what the release was checked against: a release published from
    // another repository fails here with only gh's issuer line otherwise.
    // The hint leads with the safe step, because a release that was changed
    // fails here too and must not be told only the setting that moves the
    // check. Someone who set AIDLC_RELEASE_REPOSITORY needs no reminder of it.
    const hint = process.env.AIDLC_RELEASE_REPOSITORY === undefined
      ? `. Get the release from ${trust.repository}. If you meant to use a ` +
        "release from another repository, set " +
        "AIDLC_RELEASE_REPOSITORY=<owner>/<name> where aidlc runs."
      : "";
    throw new Error(
      `release provenance verification failed against ${trust.repository} ` +
        `(signer workflow ${trust.workflow})${
          stderr ? `: ${stderr.split(/\r?\n/)[0]}` : ""
        }${hint}`,
    );
  }
  return "verified";
}

export function readReleaseManifest(directory: string): ReleaseManifest {
  assertMetadataSize(join(directory, "version.json"), "version.json");
  let manifest: ReleaseManifest;
  try {
    manifest = JSON.parse(readFileSync(join(directory, "version.json"), "utf-8")) as ReleaseManifest;
  } catch (error) {
    throw new Error(`invalid version.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.schemaVersion !== 1) throw new Error(`unsupported release schema ${manifest.schemaVersion}`);
  const releaseVersion = parseVersion(manifest.version);
  const hasSourceRef = manifest.sourceRef !== undefined;
  const hasSourceDigest = manifest.sourceDigest !== undefined;
  if (hasSourceRef !== hasSourceDigest) {
    throw new Error("version.json must provide sourceRef and sourceDigest together");
  }
  if (
    hasSourceRef &&
    (
      manifest.sourceRef !== (
        releaseVersion.channel === PREVIEW_CHANNEL
          ? "refs/heads/main"
          : `refs/tags/v${manifest.version}`
      ) ||
      !/^[a-f0-9]{40}$/.test(manifest.sourceDigest ?? "")
    )
  ) {
    throw new Error("version.json contains an invalid release source identity");
  }
  if (
    manifest.capabilities !== undefined &&
    (
      !Array.isArray(manifest.capabilities) ||
      manifest.capabilities.some((capability) =>
        typeof capability !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(capability)
      )
    )
  ) {
    throw new Error("version.json contains invalid capabilities");
  }
  if (!Array.isArray(manifest.distributions) || manifest.distributions.length === 0) {
    throw new Error("version.json contains no distributions");
  }
  const distributions = new Set<string>();
  for (const distribution of manifest.distributions) {
    if (
      !distribution ||
      !/^[a-z0-9][a-z0-9-]*$/.test(distribution.name) ||
      typeof distribution.productName !== "string" ||
      distribution.productName.trim().length === 0 ||
      distributions.has(distribution.name)
    ) {
      throw new Error("version.json contains an invalid or duplicate distribution");
    }
    distributions.add(distribution.name);
  }
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) {
    throw new Error("version.json contains no assets");
  }
  const names = new Set<string>();
  for (const asset of manifest.assets) {
    safeAssetName(asset.name);
    if (names.has(asset.name)) throw new Error(`duplicate release asset: ${asset.name}`);
    names.add(asset.name);
    if (!/^[a-f0-9]{64}$/.test(asset.sha256)) {
      throw new Error(`${asset.name}: invalid SHA-256`);
    }
    if (!Number.isSafeInteger(asset.bytes) || asset.bytes < 0 || asset.bytes > MAX_ASSET_BYTES) {
      throw new Error(`${asset.name}: invalid byte length`);
    }
    if (
      typeof asset.kind !== "string" ||
      !/^[a-z][a-z0-9-]*$/.test(asset.kind) ||
      (asset.target !== undefined &&
        (typeof asset.target !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(asset.target)))
    ) {
      throw new Error(`${asset.name}: invalid asset metadata`);
    }
  }
  return manifest;
}

export function verifyReleaseDirectory(
  directory: string,
  required: readonly string[] = [],
  allowSubset = false,
): ReleaseManifest {
  const root = isAbsolute(directory) ? directory : resolve(process.cwd(), directory);
  const checksumRows = verifiedChecksums(root);
  const manifest = readReleaseManifest(root);
  const manifestNames = new Set(manifest.assets.map((asset) => asset.name));
  for (const name of checksumRows.keys()) {
    if (name !== "version.json" && !manifestNames.has(name)) {
      throw new Error(`checksums.txt contains unknown asset ${name}`);
    }
  }
  for (const asset of manifest.assets) {
    const path = join(root, asset.name);
    if (!existsSync(path)) {
      if (allowSubset && !required.includes(asset.name)) continue;
      throw new Error(`release is missing ${asset.name}`);
    }
    const actual = digest(path);
    if (actual !== asset.sha256 || checksumRows.get(asset.name) !== actual) {
      throw new Error(`${asset.name}: checksum mismatch (expected ${asset.sha256}, got ${actual})`);
    }
    if (readFileSync(path).byteLength !== asset.bytes) {
      throw new Error(`${asset.name}: size mismatch`);
    }
  }
  for (const name of required) {
    const asset = manifest.assets.find((candidate) => candidate.name === name);
    if (!asset) {
      throw new Error(`release manifest does not provide ${name}`);
    }
    validateSelectedAsset(asset, manifest.version);
  }
  return manifest;
}

function releaseUrl(base: string, version: string | undefined, name: string): string {
  const clean = base.replace(/\/+$/, "");
  const segment = version ? `download/v${version}` : "latest/download";
  return `${clean}/${segment}/${name}`;
}

function redact(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    if (parsed.search) parsed.search = "?<redacted>";
    if (parsed.hash) parsed.hash = "#<redacted>";
    return parsed.toString();
  } catch {
    return "<invalid-url>";
  }
}

function remainingTimeout(deadline: number, label: string): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new ReleaseUnavailableError(`${label} timed out before the release metadata completed`);
  }
  return remaining;
}

function assertReleaseUrl(url: string, allowQuery = false): URL {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) {
    throw new Error(`release URL must not include credentials: ${redact(url)}`);
  }
  if ((!allowQuery && parsed.search) || parsed.hash) {
    throw new Error(
      `release URL must not include ${allowQuery ? "a fragment" : "a query or fragment"}: ${redact(url)}`,
    );
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"))
  ) {
    throw new Error(`release URL must use HTTPS: ${redact(url)}`);
  }
  return parsed;
}

function proxyFor(url: URL): string | undefined {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxy) return undefined;
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry === "*") return undefined;
    const withoutScheme = entry.replace(/^[a-z]+:\/\//i, "").split("/")[0];
    const lastColon = withoutScheme.lastIndexOf(":");
    const hasPort = lastColon > 0 && /^\d+$/.test(withoutScheme.slice(lastColon + 1));
    const host = (hasPort ? withoutScheme.slice(0, lastColon) : withoutScheme)
      .replace(/^\./, "")
      .toLowerCase();
    const entryPort = hasPort ? withoutScheme.slice(lastColon + 1) : undefined;
    const hostname = url.hostname.toLowerCase();
    if (
      host &&
      (!entryPort || entryPort === port) &&
      (hostname === host || hostname.endsWith(`.${host}`))
    ) {
      return undefined;
    }
  }
  const parsedProxy = new URL(proxy);
  if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
    throw new Error(`HTTPS_PROXY must use HTTP or HTTPS: ${redact(proxy)}`);
  }
  return proxy;
}

type TransportOptions = {
  timeoutMs: number;
  caBundle?: string;
  maxBytes?: number;
  contentTypes?: readonly string[];
  reportedTimeoutMs?: number;
  // Release asset URLs never carry a query; API list requests do.
  allowQuery?: boolean;
  headers?: Record<string, string>;
  notFound?: string;
  notFoundCode?: "not-found";
};

const NO_RELEASE_PUBLISHED =
  "No published native release is available yet. Pass --from <release-directory>, or run bun scripts/package.ts in an aidlc-workflows source checkout to materialize the development copy channel.";

async function fetchBytes(
  url: string,
  options: TransportOptions,
): Promise<{ bytes: Buffer; headers: Headers }> {
  const {
    timeoutMs,
    caBundle,
    maxBytes = MAX_ASSET_BYTES,
    contentTypes = [],
    reportedTimeoutMs = timeoutMs,
    allowQuery = false,
    headers,
    notFound = NO_RELEASE_PUBLISHED,
    notFoundCode,
  } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    let response: Response | undefined;
    for (let redirects = 0; redirects <= 5; redirects++) {
      const parsed = assertReleaseUrl(current, allowQuery || redirects > 0);
      const proxy = proxyFor(parsed);
      // A certificate file that cannot be read fails before any connection.
      let connecting = false;
      try {
        const ca = caBundle ? readFileSync(caBundle) : undefined;
        connecting = true;
        response = await fetch(current, {
          redirect: "manual",
          signal: controller.signal,
          ...(headers ? { headers } : {}),
          ...(proxy ? { proxy } : {}),
          // From the environment as it stands: Bun 1.3.8 keeps the switch it read at start after the guard drops a project file's.
          tls: { rejectUnauthorized: process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0", ...(ca ? { ca } : {}) },
        });
      } catch (error) {
        if (
          controller.signal.aborted ||
          error instanceof DOMException && error.name === "AbortError" ||
          error instanceof Error && error.name === "TimeoutError"
        ) {
          throw new ReleaseUnavailableError(
            `${redact(current)} timed out after ${reportedTimeoutMs}ms`,
          );
        }
        const code = (error as { code?: unknown } | null)?.code;
        // After a redirect the failure is at another host than the one config
        // names, so only the first request's is the site's.
        throw new ReleaseUnavailableError(
          `${redact(current)} transport failure`,
          typeof code === "string" && UNTRUSTED_CERTIFICATE_CODES.has(code)
            ? "certificate-untrusted"
            : redirects === 0 && connecting
            ? "unreachable"
            : undefined,
        );
      }
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      if (!location) {
        throw new ReleaseUnavailableError(`${redact(current)} returned a redirect without Location`);
      }
      if (redirects === 5) {
        throw new ReleaseUnavailableError(`${redact(url)} exceeded the 5 redirect limit`);
      }
      await response.body?.cancel();
      current = new URL(location, current).toString();
      try {
        assertReleaseUrl(current, true);
      } catch (error) {
        throw new ReleaseUnavailableError(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (!response) throw new ReleaseUnavailableError(`${redact(url)} returned no response`);
    if (response.status === 404) throw new ReleaseUnavailableError(notFound, notFoundCode);
    if (!response.ok) {
      throw new ReleaseUnavailableError(`${redact(url)} returned HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]
      .trim().toLowerCase() ?? "";
    if (contentTypes.length > 0 && !contentTypes.includes(contentType)) {
      throw new Error(
        `${redact(url)} returned unexpected content type ${contentType || "<missing>"}`,
      );
    }
    const length = Number(response.headers.get("content-length") || 0);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new ReleaseDownloadSizeError(`${redact(url)} exceeds the ${maxBytes} byte download limit`);
    }
    if (!response.body) {
      throw new ReleaseUnavailableError(`${redact(url)} returned an empty response body`);
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const reader = response.body.getReader();
    while (true) {
      const chunk = await reader.read().catch(() => {
        throw new ReleaseUnavailableError(`${redact(current)} transport failure`);
      });
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new ReleaseDownloadSizeError(`${redact(url)} exceeds the ${maxBytes} byte download limit`);
      }
      chunks.push(chunk.value);
    }
    return {
      bytes: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), bytes),
      headers: response.headers,
    };
  } catch (error) {
    if (error instanceof ReleaseUnavailableError) throw error;
    if (
      error instanceof DOMException && error.name === "AbortError" ||
      error instanceof Error && error.name === "TimeoutError"
    ) {
      throw new ReleaseUnavailableError(
        `${redact(url)} timed out after ${reportedTimeoutMs}ms`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function download(
  url: string,
  path: string,
  timeoutMs: number,
  caBundle?: string,
  maxBytes = MAX_ASSET_BYTES,
  contentTypes: readonly string[] = [],
  reportedTimeoutMs = timeoutMs,
  notFoundCode?: "not-found",
): Promise<void> {
  // Every metadata file is fetched under the metadata size cap.
  const metadata = maxBytes <= MAX_METADATA_BYTES;
  progress(url, false, metadata);
  try {
    const { bytes } = await fetchBytes(url, {
      timeoutMs,
      caBundle,
      maxBytes,
      contentTypes,
      reportedTimeoutMs,
      notFoundCode,
    });
    writeFileSync(path, bytes);
    progress(url, true, metadata);
  } catch (error) {
    if (process.env.AIDLC_ROUTE_OUTPUT_MODE === "human" && process.stderr.isTTY) {
      process.stderr.write(`\r${"".padEnd(PROGRESS_WIDTH)}\r`);
    }
    throw error;
  }
}

// Newest published preview in the repository behind the release base URL:
// the GitHub releases list, filtered to non-draft prereleases whose tag is
// `v` plus a preview id. Stable discovery never comes through here (it is the
// `latest/download` redirect), and a preview lookup never falls back to stable:
// every API or transport failure, rate limiting included, is "unavailable".
// GitHub lists releases newest first, so the first page that holds a preview
// holds the newest one; reading on would spend more of the 60 unauthenticated
// requests an hour and of doctor's 750 ms refresh.
export async function resolvePreviewVersion(options: {
  baseUrl?: string;
  apiUrl?: string;
  caBundle?: string;
  timeoutMs?: number;
} = {}): Promise<string> {
  const settings = resolvedReleaseSettings(options);
  if (settings.offline) {
    throw new ReleaseUnavailableError(`${PREVIEW_CHANNEL} discovery is unavailable while offline`);
  }
  const baseUrl = settings.baseUrl || defaultReleaseBaseUrl();
  const listUrl = releaseApiUrl(baseUrl, options.apiUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let newest: string | undefined;
  let next: string | null = `${listUrl}?per_page=${RELEASE_LIST_PAGE_SIZE}`;
  for (let page = 0; next && page < MAX_RELEASE_LIST_PAGES; page++) {
    let bytes: Buffer;
    let headers: Headers;
    try {
      ({ bytes, headers } = await fetchBytes(next, {
        timeoutMs: remainingTimeout(deadline, `${PREVIEW_CHANNEL} release list`),
        caBundle: settings.caBundle,
        maxBytes: MAX_RELEASE_LIST_PAGE_BYTES,
        contentTypes: ["application/json"],
        reportedTimeoutMs: timeoutMs,
        allowQuery: true,
        headers: GITHUB_API_HEADERS,
        notFound: `${redact(listUrl)} returned HTTP 404; the release repository has no releases API`,
      }));
    } catch (error) {
      if (error instanceof ReleaseDownloadSizeError) {
        throw new ReleaseUnavailableError(
          `could not list ${PREVIEW_CHANNEL} releases: the release list is too large ` +
            `to download. To update now, run \`aidlc update --version <id>\` with a ` +
            `${PREVIEW_CHANNEL} id from https://github.com/awslabs/aidlc-workflows/releases`,
          "preview-list-too-large",
        );
      }
      throw error;
    }
    let listed: unknown;
    try {
      listed = JSON.parse(bytes.toString("utf-8"));
    } catch {
      throw new ReleaseUnavailableError(`${redact(listUrl)} returned malformed release JSON`);
    }
    if (!Array.isArray(listed)) {
      throw new ReleaseUnavailableError(`${redact(listUrl)} returned a non-array release list`);
    }
    for (const entry of listed) {
      if (
        !entry ||
        typeof entry !== "object" ||
        !("draft" in entry) ||
        entry.draft !== false ||
        !("prerelease" in entry) ||
        entry.prerelease !== true ||
        !("tag_name" in entry) ||
        typeof entry.tag_name !== "string"
      ) {
        continue;
      }
      const tag = entry.tag_name;
      if (!tag.startsWith("v") || !PREVIEW_VERSION.test(tag.slice(1))) continue;
      const version = tag.slice(1);
      if (!newest || compareVersions(version, newest) > 0) newest = version;
    }
    if (newest) break;
    const link = headers.get("link") ?? "";
    next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
  }
  if (!newest) {
    throw new ReleaseUnavailableError(
      `no ${PREVIEW_CHANNEL} release is published at ${redact(listUrl)}`,
      "preview-unpublished",
    );
  }
  return newest;
}

export async function fetchReleaseMetadata(options: {
  version?: string;
  offline?: boolean;
  baseUrl?: string;
  caBundle?: string;
  metadataTimeoutMs?: number;
  verifyProvenance?: boolean;
} = {}): Promise<{
  directory: string;
  manifest: ReleaseManifest;
  cleanup: string;
}> {
  if (process.env.AIDLC_ROUTE_NETWORK_POLICY === "forbidden") {
    throw new Error(`route ${process.env.AIDLC_ROUTE_ID ?? "unknown"} forbids network access`);
  }
  const settings = resolvedReleaseSettings(options);
  if (settings.offline) {
    throw new ReleaseUnavailableError("release metadata is unavailable while offline");
  }
  // Version checks only need version.json checked against checksums.txt.
  // gh attestation verify costs seconds and belongs to install paths;
  // acquireRelease keeps provenance verification enabled by default.
  const verifyProvenance = options.verifyProvenance ?? true;
  const version = options.version ? requireVersion(options.version) : undefined;
  const baseUrl = settings.baseUrl || defaultReleaseBaseUrl();
  const metadataTimeoutMs = options.metadataTimeoutMs ?? LONG_SUBPROCESS_TIMEOUT_MS;
  const metadataDeadline = Date.now() + metadataTimeoutMs;
  const temporary = mkdtempSync(join(tmpdir(), "aidlc-release-metadata-"));
  try {
    await download(
      releaseUrl(baseUrl, version, "version.json"),
      join(temporary, "version.json"),
      remainingTimeout(metadataDeadline, "release metadata"),
      settings.caBundle,
      MAX_METADATA_BYTES,
      ["application/json", "text/json", "application/octet-stream", "binary/octet-stream", "text/plain"],
      metadataTimeoutMs,
      "not-found",
    );
    await download(
      releaseUrl(baseUrl, version, "checksums.txt"),
      join(temporary, "checksums.txt"),
      remainingTimeout(metadataDeadline, "release metadata"),
      settings.caBundle,
      MAX_METADATA_BYTES,
      ["text/plain", "application/octet-stream", "binary/octet-stream"],
      metadataTimeoutMs,
    );
    if (verifyProvenance) {
      await download(
        releaseUrl(baseUrl, version, PROVENANCE_BUNDLE),
        join(temporary, PROVENANCE_BUNDLE),
        remainingTimeout(metadataDeadline, "release provenance"),
        settings.caBundle,
        MAX_METADATA_BYTES,
        ["application/json", "application/octet-stream", "binary/octet-stream", "text/plain"],
        metadataTimeoutMs,
      );
    }
    const manifest = readReleaseManifest(temporary);
    if (verifyProvenance) {
      verifyReleaseProvenance(temporary, {
        ...manifest,
        sourceDigest: undefined,
      });
    }
    verifiedChecksums(temporary);
    if (verifyProvenance && manifest.sourceDigest) verifyReleaseProvenance(temporary, manifest);
    if (version && manifest.version !== version) {
      throw new Error(`release endpoint returned ${manifest.version}, not requested ${version}`);
    }
    return { directory: temporary, manifest, cleanup: temporary };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

// A file already on this machine whose bytes are a release asset's (size and
// sha256) is written into the release folder in place of downloading it; the
// folder is then verified as a downloaded one is. One read, hashed and written
// as read, so the bytes checked are the bytes kept. Anything else downloads.
function assetFromMachine(local: () => string | null, asset: ReleaseAsset, destination: string): boolean {
  try {
    const source = local();
    if (source === null || statSync(source).size !== asset.bytes) return false;
    const bytes = readFileSync(source);
    if (bytes.byteLength !== asset.bytes) return false;
    if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) return false;
    writeFileSync(destination, bytes);
    return true;
  } catch {
    return false;
  }
}

export async function acquireRelease(options: {
  version?: string;
  from?: string;
  names?: readonly string[] | ((manifest: ReleaseManifest) => readonly string[]);
  /** A file on this machine that may already hold an asset's bytes, or null. */
  onMachine?: (manifest: ReleaseManifest, name: string) => string | null;
  offline?: boolean;
  baseUrl?: string;
  caBundle?: string;
  metadataTimeoutMs?: number;
}): Promise<{ directory: string; manifest: ReleaseManifest; cleanup?: string }> {
  if (options.from) {
    const directory = isAbsolute(options.from) ? options.from : resolve(process.cwd(), options.from);
    const manifest = readReleaseManifest(directory);
    const names = typeof options.names === "function" ? options.names(manifest) : options.names;
    verifyReleaseProvenance(directory, {
      ...manifest,
      sourceDigest: undefined,
    });
    verifiedChecksums(directory);
    if (manifest.sourceDigest) verifyReleaseProvenance(directory, manifest);
    verifyReleaseDirectory(directory, names, Boolean(names?.length));
    if (options.version && manifest.version !== options.version) {
      throw new Error(`local release is ${manifest.version}, not requested ${options.version}`);
    }
    return { directory, manifest };
  }
  if (process.env.AIDLC_ROUTE_NETWORK_POLICY === "forbidden") {
    throw new Error(`route ${process.env.AIDLC_ROUTE_ID ?? "unknown"} forbids network access`);
  }
  const settings = resolvedReleaseSettings(options);
  if (settings.offline) {
    throw new ReleaseUnavailableError("--offline requires --from <release-directory>");
  }
  const version = options.version ? requireVersion(options.version) : undefined;
  const metadata = await fetchReleaseMetadata({
    version,
    offline: settings.offline,
    baseUrl: settings.baseUrl,
    caBundle: settings.caBundle,
    metadataTimeoutMs: options.metadataTimeoutMs,
  });
  const temporary = metadata.directory;
  try {
    const releasedChecksums = verifiedChecksums(temporary);
    const manifest = metadata.manifest;
    const names = typeof options.names === "function" ? options.names(manifest) : options.names;
    const selected = names?.length
      ? manifest.assets.filter((asset) => names.includes(asset.name))
      : manifest.assets;
    const missing = (names ?? []).filter((name) => !selected.some((asset) => asset.name === name));
    if (missing.length > 0) {
      throw new ReleaseUnavailableError(`release does not provide: ${missing.join(", ")}`);
    }
    if (names?.length) {
      for (const asset of selected) validateSelectedAsset(asset, manifest.version);
    }
    for (const asset of selected) {
      if (releasedChecksums.get(asset.name) !== asset.sha256) {
        throw new Error(`${asset.name}: released checksum does not match version.json`);
      }
      const local = () => options.onMachine?.(manifest, asset.name) ?? null;
      if (assetFromMachine(local, asset, join(temporary, asset.name))) continue;
      await download(
        releaseUrl(
          settings.baseUrl ||
            defaultReleaseBaseUrl(),
          version || manifest.version,
          asset.name,
        ),
        join(temporary, asset.name),
        Math.max(EXTENDED_SUBPROCESS_TIMEOUT_MS, Math.ceil(asset.bytes / (128 * 1024)) * 1000),
        settings.caBundle,
      );
    }
    const subset: ReleaseManifest = { ...manifest, assets: selected };
    writeFileSync(join(temporary, "version.json"), `${JSON.stringify(subset, null, 2)}\n`);
    writeFileSync(
      join(temporary, "checksums.txt"),
      `${
        [
          `${digest(join(temporary, "version.json"))}  version.json`,
          ...selected.map((asset) => `${releasedChecksums.get(asset.name)}  ${asset.name}`),
        ].join("\n")
      }\n`,
    );
    verifyReleaseDirectory(temporary, names);
    return { directory: temporary, manifest: subset, cleanup: temporary };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

export class ReleaseVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseVerificationError";
  }
}

// The copy channel's asset for one release: the Bun-invoking projection of
// every harness. It stays outside version.json and checksums.txt, so its own
// `.sha256` sidecar authenticates the bytes and the release attestation covers
// the archive itself; the verified metadata still names the release's harnesses
// before the archive is fetched.
export async function acquireCopyRuntime(options: {
  version: string;
  distribution: string;
  baseUrl?: string;
  caBundle?: string;
}): Promise<{ archive: string; manifest: ReleaseManifest; attestation: AttestationOutcome; cleanup: string }> {
  const version = requireVersion(options.version);
  let metadata: Awaited<ReturnType<typeof fetchReleaseMetadata>>;
  try {
    metadata = await fetchReleaseMetadata({
      version,
      baseUrl: options.baseUrl,
      caBundle: options.caBundle,
    });
  } catch (error) {
    // Transport and offline failures stay retryable; anything else means the
    // release's own metadata did not verify.
    if (error instanceof ReleaseUnavailableError) throw error;
    throw new ReleaseVerificationError(
      `the ${version} release metadata failed verification; nothing was changed (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
  const directory = metadata.directory;
  try {
    const manifest = metadata.manifest;
    if (!manifest.distributions.some((item) => item.name === options.distribution)) {
      // Terminal, not a transport failure: no retry of this release fixes it.
      throw new Error(
        `${version} does not include the ${typedHarnessName(options.distribution)} harness; it has ${
          manifest.distributions.map((item) => typedHarnessName(item.name)).sort().join(", ")
        }`,
      );
    }
    const settings = resolvedReleaseSettings(options);
    const baseUrl = settings.baseUrl || defaultReleaseBaseUrl();
    const name = releaseCopyRuntimeAsset(version);
    const archive = join(directory, name);
    await download(
      releaseUrl(baseUrl, version, name),
      archive,
      EXTENDED_SUBPROCESS_TIMEOUT_MS,
      settings.caBundle,
    );
    await download(
      releaseUrl(baseUrl, version, `${name}.sha256`),
      join(directory, `${name}.sha256`),
      LONG_SUBPROCESS_TIMEOUT_MS,
      settings.caBundle,
      MAX_METADATA_BYTES,
      ["text/plain", "application/octet-stream", "binary/octet-stream"],
    );
    const sidecar = readFileSync(join(directory, `${name}.sha256`), "utf-8").trim();
    const match = /^([a-f0-9]{64})\s+\*?(\S+)$/.exec(sidecar);
    if (!match || match[2] !== name || match[1] !== digest(archive)) {
      throw new ReleaseVerificationError(`${name} failed its checksum; nothing was changed`);
    }
    let attestation: AttestationOutcome;
    try {
      attestation = verifyReleaseProvenance(directory, manifest, archive);
    } catch (error) {
      throw new ReleaseVerificationError(
        `${name} failed its release attestation; nothing was changed (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
    }
    return { archive, manifest, attestation, cleanup: directory };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

// A release base URL as it may be shown to a person. A mirror setting can
// carry a token in its credentials, query, fragment, or path, so only GitHub
// release pages and a bare origin are printed whole; any other mirror shows
// its origin alone. Plain HTTP is never offered for a download, except on
// loopback.
function displayableReleaseBase(baseUrl?: string): { url: string; whole: boolean } | null {
  const settings = resolvedReleaseSettings({ baseUrl });
  const raw = settings.baseUrl || defaultReleaseBaseUrl();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const loopback = ["127.0.0.1", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const whole = path === "" ||
    (url.hostname === "github.com" && /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases$/.test(path));
  return { url: whole ? `${url.origin}${path}` : url.origin, whole };
}

// Where the copy runtime for a release is published, for a person to fetch by
// hand when this machine cannot.
export function copyRuntimeUrl(version: string, baseUrl?: string): string {
  const base = displayableReleaseBase(baseUrl);
  const asset = releaseCopyRuntimeAsset(version);
  if (!base) return `${asset} from the configured release mirror`;
  return base.whole
    ? releaseUrl(base.url, requireVersion(version), asset)
    : `${asset} from ${base.url}`;
}

// The release host a download prompt names: the URL without its scheme and
// release path, so the user sees whose releases they are fetching.
export function releaseHostLabel(baseUrl?: string): string {
  const base = displayableReleaseBase(baseUrl);
  if (!base) return "the configured release mirror";
  const url = new URL(base.url);
  return `${url.host}${url.pathname.replace(/\/+$/, "").replace(/\/releases$/, "")}`;
}

export function copyReleaseSubset(
  source: string,
  destination: string,
  names: readonly string[],
): ReleaseManifest {
  const manifest = verifyReleaseDirectory(source, names);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const assets = manifest.assets.filter((asset) => names.includes(asset.name));
  for (const asset of assets) copyFileSync(join(source, asset.name), join(destination, asset.name));
  const subset: ReleaseManifest = { ...manifest, assets };
  writeFileSync(join(destination, "version.json"), `${JSON.stringify(subset, null, 2)}\n`);
  writeFileSync(
    join(destination, "checksums.txt"),
    `${
      [
        `${digest(join(destination, "version.json"))}  version.json`,
        ...assets.map((asset) => `${asset.sha256}  ${asset.name}`),
      ].join("\n")
    }\n`,
  );
  return subset;
}
