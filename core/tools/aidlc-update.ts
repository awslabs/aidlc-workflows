import { existsSync, readFileSync, rmSync } from "node:fs";
import { relative } from "node:path";
import { AIDLC_VERSION } from "./aidlc-version.ts";
import {
  compareVersions,
  isReleaseChannel,
  PREVIEW_CHANNEL,
  type ReleaseChannel,
  requireVersion,
  STABLE_CHANNEL,
  versionChannel,
} from "./aidlc-channel.ts";
import { machineTransactionRoot } from "./aidlc-install-paths.ts";
import {
  type MachineConfig,
  readMachineChannel,
  readMachineConfig,
  resolvedReleaseSettings,
  updateCachePath,
} from "./aidlc-machine-config.ts";
import {
  fetchReleaseMetadata,
  projectTlsSwitchNote,
  releaseHostLabel,
  ReleaseUnavailableError,
  resolvePreviewVersion,
} from "./aidlc-release.ts";
import {
  executePlan,
  transactionState,
  writeOperation,
} from "./aidlc-transaction.ts";
import { aidlcInvocation } from "./aidlc-runtime-paths.ts";

const HOUR_MS = 60 * 60 * 1000;
const CACHE_TTL_MS = 24 * HOUR_MS;

export type UpdateCache = {
  schemaVersion: 1;
  checkedAt: string;
  latestVersion: string;
  releaseDate: string;
  // Caches written before release channels existed carry no channel and
  // describe the stable stream.
  channel?: ReleaseChannel;
};

export type UpdateState = {
  state:
    | "current"
    | "behind"
    | "stale"
    | "disabled"
    | "offline"
    | "unavailable"
    | "absent"
    | "invalid-config";
  currentVersion: string;
  channel: ReleaseChannel;
  latestVersion?: string;
  checkedAt?: string;
  stale?: boolean;
  message: string;
  // What to do about a failed refresh, for `update --check` to print after it; doctor's row shows the message only.
  remediation?: string;
};

function validateCache(value: unknown): UpdateCache {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("update cache must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set(["schemaVersion", "checkedAt", "latestVersion", "releaseDate", "channel"]);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(`update cache contains unknown key(s): ${unknown.join(", ")}`);
  }
  if (
    record.schemaVersion !== 1 ||
    typeof record.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(record.checkedAt)) ||
    typeof record.latestVersion !== "string" ||
    typeof record.releaseDate !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(record.releaseDate) ||
    (record.channel !== undefined && !isReleaseChannel(record.channel))
  ) {
    throw new Error("update cache has an invalid schema");
  }
  requireVersion(record.latestVersion);
  if (versionChannel(record.latestVersion) !== (record.channel ?? STABLE_CHANNEL)) {
    throw new Error("update cache version does not belong to its channel");
  }
  return record as UpdateCache;
}

export function readUpdateCache(): UpdateCache | null {
  const path = updateCachePath();
  if (!existsSync(path)) return null;
  return validateCache(JSON.parse(readFileSync(path, "utf-8")));
}

// The two ways on from a release newer than the newest one the machine
// follows: back to that channel's newest (only when the person asks, since a
// plain update never installs an older release), or, from a release of the
// other channel, follow that channel instead.
export function channelWays(follows: ReleaseChannel, running: ReleaseChannel, latest?: string): string {
  const back = `To go back to ${follows}${latest ? ` ${latest}` : ""}: aidlc update --channel ${follows}.`;
  if (running === follows) return back;
  const kept = running === PREVIEW_CHANNEL ? "previews" : `${running} releases`;
  return `${back} To keep getting ${kept}: aidlc config --channel ${running}.`;
}

// Doctor reads the cache without refreshing it off a terminal, and its report
// gets copied on, so a version from an old check carries the check's age
// rather than reading as today's latest.
function agoText(checkedAt: string, now = Date.now()): string {
  const hours = Math.floor(Math.max(0, now - Date.parse(checkedAt)) / HOUR_MS);
  const days = Math.floor(hours / 24);
  return days > 0
    ? `${days} day${days === 1 ? "" : "s"} ago`
    : hours > 0
    ? `${hours} hour${hours === 1 ? "" : "s"} ago`
    : "less than an hour ago";
}

function checkedAgo(checkedAt: string, now = Date.now()): string {
  return `checked ${agoText(checkedAt, now)}`;
}

function latestKnown(channel: ReleaseChannel, latestVersion: string, checkedAt: string, now = Date.now()): string {
  const channelWord = channel === STABLE_CHANNEL ? "" : `${channel} `;
  return `latest known ${channelWord}${latestVersion}, ${checkedAgo(checkedAt, now)}`;
}

// The machine is "behind" only when the channel's newest release is newer than
// the running binary: a plain `update` never installs an older one. A binary of
// the other channel that is newer says so, with both ways on. An old check
// still proves "behind" (releases only get newer), but not which one is newest.
function cacheState(cache: UpdateCache, now = Date.now()): UpdateState {
  const channel = cache.channel ?? STABLE_CHANNEL;
  const binaryChannel = versionChannel(AIDLC_VERSION);
  const stale = now - Date.parse(cache.checkedAt) >= CACHE_TTL_MS;
  const switching = binaryChannel !== channel;
  const behind = compareVersions(AIDLC_VERSION, cache.latestVersion) < 0;
  // Stable messages keep their pre-channel wording; preview names its channel.
  const channelWord = channel === STABLE_CHANNEL ? "" : `${channel} `;
  const age = stale ? `, ${checkedAgo(cache.checkedAt, now)}` : "";
  return {
    state: behind ? "behind" : stale ? "stale" : "current",
    currentVersion: AIDLC_VERSION,
    channel,
    latestVersion: cache.latestVersion,
    checkedAt: cache.checkedAt,
    stale,
    message: switching && behind
      ? `binary ${AIDLC_VERSION} (${binaryChannel}), ${channel} channel newest${stale ? " known" : ""} ${cache.latestVersion}${age}; update switches channels`
      : switching
      ? `You're on ${AIDLC_VERSION}, newer than the latest${stale ? " known" : ""} ${channel} ${cache.latestVersion}${age}. ` +
        channelWays(channel, binaryChannel, stale ? undefined : cache.latestVersion)
      : stale
      ? `binary ${AIDLC_VERSION}, ${latestKnown(channel, cache.latestVersion, cache.checkedAt, now)}`
      : behind
      ? `binary ${AIDLC_VERSION}, latest ${channelWord}${cache.latestVersion}`
      : `binary ${AIDLC_VERSION} is ${channelWord ? `the latest ${channelWord}release` : "latest"}`,
  };
}

export function cachedUpdateState(requested?: ReleaseChannel): UpdateState {
  let config: MachineConfig;
  let channel: ReleaseChannel;
  try {
    config = readMachineConfig();
    channel = requested ?? readMachineChannel();
  } catch (error) {
    return {
      state: "invalid-config",
      currentVersion: AIDLC_VERSION,
      channel: requested ?? STABLE_CHANNEL,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (config["update-check"] === false) {
    return {
      state: "disabled",
      currentVersion: AIDLC_VERSION,
      channel,
      message: "update checks disabled by global config",
    };
  }
  const settings = resolvedReleaseSettings();
  let cache: UpdateCache | null;
  try {
    cache = readUpdateCache();
  } catch {
    return {
      state: "unavailable",
      currentVersion: AIDLC_VERSION,
      channel,
      message: "update cache is invalid",
    };
  }
  // A cache written for the other channel describes a stream this machine no
  // longer follows; it is not evidence about the selected channel.
  if (cache && (cache.channel ?? STABLE_CHANNEL) === channel) return cacheState(cache);
  return {
    state: settings.offline ? "offline" : "absent",
    currentVersion: AIDLC_VERSION,
    channel,
    message: settings.offline ? "update check unavailable while offline" : "update cache is absent",
  };
}

export function cachedUpdateNotice(): string | null {
  const state = cachedUpdateState();
  return state.state === "behind" && state.latestVersion
    ? `Update available: aidlc ${state.latestVersion} (current ${AIDLC_VERSION}, ${state.channel} channel). Update with: ${aidlcInvocation()} update`
    : null;
}

export async function refreshUpdateState(
  timeoutMs: number,
  overrides: {
    offline?: boolean;
    baseUrl?: string;
    caBundle?: string;
    channel?: ReleaseChannel;
    apiUrl?: string;
  } = {},
): Promise<UpdateState> {
  const deadline = performance.now() + timeoutMs;
  const remainingBudget = (): number => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new ReleaseUnavailableError("update refresh timed out");
    return remaining;
  };
  let config: MachineConfig;
  let channel: ReleaseChannel;
  try {
    config = readMachineConfig();
    channel = overrides.channel ?? readMachineChannel();
  } catch (error) {
    return {
      state: "invalid-config",
      currentVersion: AIDLC_VERSION,
      channel: overrides.channel ?? STABLE_CHANNEL,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (config["update-check"] === false) return cachedUpdateState(channel);
  const settings = resolvedReleaseSettings(overrides);
  if (settings.offline) {
    return {
      state: "offline",
      currentVersion: AIDLC_VERSION,
      channel,
      message: "update check unavailable while offline",
    };
  }
  let release: Awaited<ReturnType<typeof fetchReleaseMetadata>> | null = null;
  try {
    const version = channel === PREVIEW_CHANNEL
      ? await resolvePreviewVersion({
          baseUrl: settings.baseUrl,
          apiUrl: overrides.apiUrl,
          caBundle: settings.caBundle,
          timeoutMs: remainingBudget(),
        })
      : undefined;
    release = await fetchReleaseMetadata({
      version,
      offline: settings.offline,
      baseUrl: settings.baseUrl,
      caBundle: settings.caBundle,
      metadataTimeoutMs: remainingBudget(),
      verifyProvenance: false,
    });
    const cache: UpdateCache = validateCache({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      latestVersion: release.manifest.version,
      releaseDate: release.manifest.date,
      channel,
    });
    // Only the installed binary is a trusted regression floor, and only within
    // its channel. The advisory cache has no provenance: a forged future id
    // must not prevent recovery when the mirror serves the real latest again.
    if (
      versionChannel(AIDLC_VERSION) === channel &&
      compareVersions(cache.latestVersion, AIDLC_VERSION) < 0
    ) {
      throw new Error("release metadata is older than the installed version");
    }
    const path = updateCachePath();
    const root = machineTransactionRoot();
    executePlan({
      schemaVersion: 1,
      root,
      operations: [writeOperation(
        relative(root, path),
        `${JSON.stringify(cache, null, 2)}\n`,
        transactionState(path),
        0o600,
      )],
    });
    return cacheState(cache);
  } catch (error) {
    const note = projectTlsSwitchNote(error);
    const remediation = note ? { remediation: note } : {};
    // The release site did not send its version list. Anything else (an
    // answer that cannot be read, a release older than this one, a preview
    // list that came and says why it gives no version) keeps the words below.
    const previewCode = error instanceof ReleaseUnavailableError &&
      (error.code === "preview-api-required" || error.code === "preview-unpublished" || error.code === "preview-list-too-large");
    const noVersionList = error instanceof ReleaseUnavailableError && !previewCode
      ? `AI-DLC couldn't check for a newer version: it couldn't get the version list from ${releaseHostLabel(settings.baseUrl)}.`
      : null;
    const previous = cachedUpdateState(channel);
    if (
      (previous.state === "behind" || previous.state === "current" || previous.state === "stale") &&
      previous.latestVersion && previous.checkedAt
    ) {
      return {
        ...previous,
        state: "unavailable",
        message: noVersionList
          ? `${noVersionList} You have ${AIDLC_VERSION}. The last check, ${agoText(previous.checkedAt)}, found ` +
            `${previous.channel === STABLE_CHANNEL ? "" : `${previous.channel} `}${previous.latestVersion} as the newest.`
          : `could not check for a newer release; binary ${AIDLC_VERSION}, ${
            latestKnown(previous.channel, previous.latestVersion, previous.checkedAt)
          }`,
        ...remediation,
      };
    }
    // Parser and transport errors can contain mirror-controlled text. Preserve
    // actionable discovery guidance using internal codes, never error.message.
    let message = noVersionList ?? "update refresh unavailable; release metadata could not be checked";
    if (error instanceof ReleaseUnavailableError) {
      if (error.code === "preview-api-required") {
        message = "update refresh unavailable; pass --release-api-url or set AIDLC_RELEASE_API_URL for this mirror";
      } else if (error.code === "preview-unpublished") {
        message = `update refresh unavailable; no ${PREVIEW_CHANNEL} release is published`;
      } else if (error.code === "preview-list-too-large") {
        message =
          `update refresh unavailable; the ${PREVIEW_CHANNEL} release list is too large to ` +
          `download. To update now, run \`aidlc update --version <id>\` with a ` +
          `${PREVIEW_CHANNEL} id from https://github.com/awslabs/aidlc-workflows/releases`;
      }
    }
    return {
      state: "unavailable",
      currentVersion: AIDLC_VERSION,
      channel,
      message,
      ...remediation,
    };
  } finally {
    if (release?.cleanup) rmSync(release.cleanup, { recursive: true, force: true });
  }
}
