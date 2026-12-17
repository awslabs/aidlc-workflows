// aidlc-sensor-launchdarkly-plan-check.ts — ADVISORY record check (launchdarkly plugin).
//
// Reads the one json block under `## Record` in the release strategy, the
// AgentControl design and the flag test matrix, and reports what LaunchDarkly
// would refuse or what the tests left uncovered. Self-contained: a plugin tool
// ships in its own delta and must not import the framework's aidlc-lib.
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const STRATEGY_FILE = "launchdarkly-release-strategy.md";
export const DESIGN_FILE = "launchdarkly-agentcontrol-design.md";
export const MATRIX_FILE = "launchdarkly-flag-test-matrix.md";

// LaunchDarkly keys for projects, environments, flags, plans, metrics and
// AgentControl configs start with a letter or digit and use only letters,
// digits, ".", "_" and "-".
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const INTENTS = new Set(["release", "hold", "excluded"]);
const TRIGGERS = new Set(["flag_eval", "webhook", "manual", "promotion"]);
const RECORDERS = new Set(["aidlc", "github-app"]);
const RELEASE_MODES = new Set(["plan", "custom"]);
const METRIC_STATUSES = new Set(["exists", "planned"]);
const MEASURE_TYPES = new Set(["count", "occurrence", "value"]);
const SUCCESS_CRITERIA = new Set(["HigherThanBaseline", "LowerThanBaseline"]);
const CONFIG_MODES = new Set(["completion", "agent"]);
const ROLLOUT_METHODS = new Set(["none", "targeting", "percentage", "guarded", "experiment"]);
const RESULTS = new Set(["pass", "fail", "not-run"]);

export interface PlanCheckResult {
  pass: boolean;
  findings: string[];
  findings_count: number;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isKey = (v: unknown): v is string => typeof v === "string" && KEY_RE.test(v);
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function result(findings: string[]): PlanCheckResult {
  return { pass: findings.length === 0, findings, findings_count: findings.length };
}

// The text of the first `json` fence under a level-2 "Record" heading, plus the
// number of `json` fences in the whole file. Fences are tracked so a heading or
// fence marker inside another fence is never taken for a real one.
export function extractRecord(markdown: string): { json: string | null; jsonFences: number; hasRecordHeading: boolean } {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fence: { char: string; size: number; json: boolean } | null = null;
  let inRecord = false;
  let hasRecordHeading = false;
  let jsonFences = 0;
  let capture: string[] | null = null;
  let json: string | null = null;
  for (const line of lines) {
    if (fence) {
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence.char && close[1].length >= fence.size) {
        if (capture && json === null) json = capture.join("\n");
        capture = null;
        fence = null;
      } else if (capture) {
        capture.push(line);
      }
      continue;
    }
    const open = line.match(/^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/);
    if (open) {
      const isJson = open[2].toLowerCase() === "json";
      fence = { char: open[1][0], size: open[1].length, json: isJson };
      if (isJson) {
        jsonFences++;
        if (inRecord && json === null) capture = [];
      }
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      if (heading[1].length <= 2) {
        const words = heading[2].replace(/^[^A-Za-z]+/, "").trim().toLowerCase();
        inRecord = heading[1].length === 2 && words === "record";
        if (inRecord) hasRecordHeading = true;
      }
    }
  }
  return { json, jsonFences, hasRecordHeading };
}

function readRecord(path: string, findings: string[]): Json | null {
  const { json, jsonFences, hasRecordHeading } = extractRecord(readFileSync(path, "utf-8"));
  const name = basename(path);
  if (!hasRecordHeading) {
    findings.push(`${name}: no "## Record" section`);
    return null;
  }
  if (json === null) {
    findings.push(`${name}: the "## Record" section has no json block`);
    return null;
  }
  if (jsonFences > 1) findings.push(`${name}: ${jsonFences} json blocks; keep the record as the only one`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    findings.push(`${name}: the record is not valid JSON (${errorMessage(err)})`);
    return null;
  }
  if (!isObject(parsed)) {
    findings.push(`${name}: the record is not a JSON object`);
    return null;
  }
  if (parsed.schema_version !== 1) findings.push(`${name}: schema_version must be 1`);
  return parsed;
}

// Quietly read another artifact's record for the cross-check; null when it is
// missing or unreadable (its own gate reports that).
function readSiblingRecord(path: string): Json | null {
  if (!existsSync(path)) return null;
  try {
    const { json } = extractRecord(readFileSync(path, "utf-8"));
    if (json === null) return null;
    const parsed: unknown = JSON.parse(json);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function checkProjectKey(record: Json, name: string, findings: string[]): void {
  if (!isKey(record.project_key)) findings.push(`${name}: project_key must be a LaunchDarkly project key`);
}

function checkEnvironments(flag: string, release: Json, findings: string[]): void {
  const environments = release.environments;
  if (!Array.isArray(environments) || environments.length === 0) {
    findings.push(`${flag}: release.environments must list each environment with its intent`);
    return;
  }
  const seen = new Set<string>();
  let previousIntent: string | null = null;
  let first = true;
  for (const [i, env] of environments.entries()) {
    const where = `${flag}: environment ${i + 1}`;
    if (!isObject(env)) {
      findings.push(`${where} is not an object`);
      continue;
    }
    const key = env.key;
    const label = isKey(key) ? `${flag}: ${key}` : where;
    if (!isKey(key)) findings.push(`${where}: key must be an environment key`);
    else if (seen.has(key)) findings.push(`${label} is listed twice`);
    else seen.add(key);
    const intent = env.intent;
    if (typeof intent !== "string" || !INTENTS.has(intent)) {
      findings.push(`${label}: intent must be release, hold or excluded`);
      continue;
    }
    if (intent === "excluded") continue;
    const trigger = env.trigger;
    if (typeof trigger !== "string" || !TRIGGERS.has(trigger)) {
      findings.push(`${label}: trigger must be flag_eval, webhook, manual or promotion`);
    } else {
      if (intent === "hold" && trigger !== "manual") {
        findings.push(`${label} is held but its ${trigger} trigger would start it; a held environment waits for a person (manual)`);
      }
      if (intent === "release" && trigger === "manual") {
        findings.push(`${label} is marked release but its manual trigger waits for a person; mark it hold, or give it a trigger that starts it`);
      }
      if (trigger === "promotion" && first) {
        findings.push(`${label}: the first environment of a release cannot use the promotion trigger`);
      }
      if (trigger === "promotion" && intent === "release" && previousIntent === "hold") {
        findings.push(`${label} is marked release but promotes from a held environment, so it waits as long as that one does`);
      }
      if (env.not_before !== undefined && env.not_before !== null) {
        if (!isText(env.not_before)) findings.push(`${label}: not_before must be a date or null`);
        else if (trigger !== "manual") {
          findings.push(`${label}: LaunchDarkly does not enforce a start date, so a dated environment needs the manual trigger`);
        }
      }
    }
    if (env.release_plan !== undefined && env.release_plan !== null && !isKey(env.release_plan)) {
      findings.push(`${label}: release_plan must be an environment release plan key or null`);
    }
    if (env.immediate === true && isKey(env.release_plan)) {
      findings.push(`${label}: an immediate environment names no release plan`);
    }
    previousIntent = intent;
    first = false;
  }
}

export function checkStrategy(record: Json): string[] {
  const findings: string[] = [];
  const name = STRATEGY_FILE;
  checkProjectKey(record, name, findings);
  const flags = record.flags;
  if (!Array.isArray(flags)) {
    findings.push(`${name}: flags must be a list (empty when no change needs a flag)`);
    return findings;
  }
  const seen = new Set<string>();
  for (const [i, flag] of flags.entries()) {
    if (!isObject(flag)) {
      findings.push(`${name}: flag ${i + 1} is not an object`);
      continue;
    }
    const key = flag.key;
    const label = isKey(key) ? `flag ${key}` : `${name}: flag ${i + 1}`;
    if (!isKey(key)) findings.push(`${label}: key must use only letters, digits, ".", "_" and "-", starting with a letter or digit`);
    else if (seen.has(key)) findings.push(`${label} is listed twice`);
    else seen.add(key);
    if (!isText(flag.name)) findings.push(`${label}: name is missing`);
    const kind = flag.kind;
    if (kind !== "boolean" && kind !== "multivariate") findings.push(`${label}: kind must be boolean or multivariate`);
    if (typeof flag.temporary !== "boolean") findings.push(`${label}: temporary must be true or false`);
    if (flag.fallback === undefined || flag.fallback === null) {
      findings.push(`${label}: fallback is missing; it is the value the code uses when LaunchDarkly cannot be reached`);
    } else if (kind === "boolean" && typeof flag.fallback !== "boolean") {
      findings.push(`${label}: a boolean flag's fallback must be true or false`);
    } else if (kind === "boolean" && flag.temporary === true && flag.fallback === true) {
      findings.push(`${label}: a temporary boolean flag should fall back to false, the behavior before the change`);
    }
    if (!Array.isArray(flag.units) || flag.units.some((u) => !isText(u))) {
      findings.push(`${label}: units must list the units that evaluate the flag`);
    }
    if (flag.temporary === true && !isText(flag.cleanup)) {
      findings.push(`${label}: a temporary flag needs a cleanup condition`);
    }
    const release = flag.release;
    if (!isObject(release)) {
      findings.push(`${label}: release is missing`);
    } else {
      if (typeof release.recorded_by !== "string" || !RECORDERS.has(release.recorded_by)) {
        findings.push(`${label}: release.recorded_by must be aidlc or github-app`);
      }
      const mode = release.mode;
      if (typeof mode !== "string" || !RELEASE_MODES.has(mode)) {
        findings.push(`${label}: release.mode must be plan or custom`);
      } else if (mode === "plan" && !isKey(release.flag_release_plan)) {
        findings.push(`${label}: a plan release names its flag release plan key`);
      } else if (mode === "custom" && release.flag_release_plan !== undefined && release.flag_release_plan !== null) {
        findings.push(`${label}: a custom release names no flag release plan`);
      }
      checkEnvironments(label, release, findings);
    }
    if (flag.metrics !== undefined) {
      if (!Array.isArray(flag.metrics)) {
        findings.push(`${label}: metrics must be a list`);
      } else {
        for (const [m, metric] of flag.metrics.entries()) {
          if (!isObject(metric) || !isKey(metric.key)) {
            findings.push(`${label}: metric ${m + 1} needs a metric key`);
          } else if (typeof metric.status !== "string" || !METRIC_STATUSES.has(metric.status)) {
            findings.push(`${label}: metric ${metric.key} status must be exists or planned`);
          } else if (metric.status === "planned") {
            // What create-metric needs to create it.
            if (!isText(metric.event_key)) findings.push(`${label}: planned metric ${metric.key} needs the event_key the code sends`);
            if (typeof metric.measure_type !== "string" || !MEASURE_TYPES.has(metric.measure_type)) {
              findings.push(`${label}: planned metric ${metric.key} measure_type must be count, occurrence or value`);
            }
            if (typeof metric.success_criteria !== "string" || !SUCCESS_CRITERIA.has(metric.success_criteria)) {
              findings.push(`${label}: planned metric ${metric.key} success_criteria must be HigherThanBaseline or LowerThanBaseline`);
            }
          }
        }
      }
    }
  }
  if (record.unflagged !== undefined) {
    if (!Array.isArray(record.unflagged)) {
      findings.push(`${name}: unflagged must be a list`);
    } else {
      for (const [i, entry] of record.unflagged.entries()) {
        if (!isObject(entry) || !isText(entry.change) || !isText(entry.reason)) {
          findings.push(`${name}: unflagged change ${i + 1} needs the change and the reason it ships without a flag`);
        }
      }
    }
  }
  return findings;
}

export function checkDesign(record: Json): string[] {
  const findings: string[] = [];
  const name = DESIGN_FILE;
  checkProjectKey(record, name, findings);
  const configs = record.configs;
  if (!Array.isArray(configs)) {
    findings.push(`${name}: configs must be a list`);
    return findings;
  }
  const seen = new Set<string>();
  for (const [i, config] of configs.entries()) {
    if (!isObject(config)) {
      findings.push(`${name}: config ${i + 1} is not an object`);
      continue;
    }
    const key = config.key;
    const label = isKey(key) ? `config ${key}` : `${name}: config ${i + 1}`;
    if (!isKey(key)) findings.push(`${label}: key must use only letters, digits, ".", "_" and "-", starting with a letter or digit`);
    else if (seen.has(key)) findings.push(`${label} is listed twice`);
    else seen.add(key);
    if (!isText(config.name)) findings.push(`${label}: name is missing`);
    if (typeof config.mode !== "string" || !CONFIG_MODES.has(config.mode)) {
      findings.push(`${label}: mode must be completion or agent`);
    }
    if (!Array.isArray(config.units) || config.units.some((u) => !isText(u))) {
      findings.push(`${label}: units must list the units that call the model`);
    }
    const variationKeys = new Set<string>();
    if (!Array.isArray(config.variations) || config.variations.length === 0) {
      findings.push(`${label}: at least one variation is needed`);
    } else {
      for (const [v, variation] of config.variations.entries()) {
        if (!isObject(variation) || !isKey(variation.key)) {
          findings.push(`${label}: variation ${v + 1} needs a key`);
          continue;
        }
        if (variationKeys.has(variation.key)) findings.push(`${label}: variation ${variation.key} is listed twice`);
        variationKeys.add(variation.key);
        // The AI SDKs refuse a served variation without a model name and a provider name.
        if (!isText(variation.model)) findings.push(`${label}: variation ${variation.key} names no model`);
        if (!isText(variation.provider)) findings.push(`${label}: variation ${variation.key} names no provider`);
      }
    }
    if (config.judges !== undefined) {
      if (!Array.isArray(config.judges)) {
        findings.push(`${label}: judges must be a list`);
      } else {
        for (const [j, judge] of config.judges.entries()) {
          const rate = isObject(judge) ? judge.sampling_rate : undefined;
          if (!isObject(judge) || !isText(judge.metric) || !judge.metric.startsWith("$ld:ai:judge:")) {
            findings.push(`${label}: judge ${j + 1} needs its metric key, which starts with "$ld:ai:judge:"`);
          } else if (typeof rate !== "number" || rate <= 0 || rate > 1) {
            findings.push(`${label}: judge ${judge.metric} needs a sampling_rate above 0 and at most 1`);
          }
        }
      }
    }
    const fallback = config.fallback;
    if (!isText(fallback)) {
      findings.push(`${label}: fallback is missing; it is what the code uses when LaunchDarkly cannot be reached`);
    } else if (fallback !== "disabled" && !variationKeys.has(fallback)) {
      findings.push(`${label}: fallback must name one of its variations, or be "disabled"`);
    }
    const rollout = config.rollout;
    if (!isObject(rollout)) {
      findings.push(`${label}: rollout is missing`);
    } else {
      if (!isKey(rollout.serve) || !variationKeys.has(rollout.serve)) {
        findings.push(`${label}: rollout.serve must name the variation served today`);
      }
      const method = rollout.method;
      if (typeof method !== "string" || !ROLLOUT_METHODS.has(method)) {
        findings.push(`${label}: rollout.method must be none, targeting, percentage, guarded or experiment`);
      } else if (method !== "none") {
        if (!isKey(rollout.candidate) || !variationKeys.has(rollout.candidate)) {
          findings.push(`${label}: a ${method} rollout names its candidate variation`);
        } else if (rollout.candidate === rollout.serve) {
          findings.push(`${label}: the candidate variation is the one already served`);
        }
      }
    }
  }
  return findings;
}

function keysOf(record: Json | null, list: string): string[] {
  const entries = record?.[list];
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((e) => (isObject(e) && isKey(e.key) ? [e.key] : []));
}

function checkResults(label: string, entry: Json, paths: string[], findings: string[]): void {
  for (const path of paths) {
    const value = entry[path];
    if (typeof value !== "string" || !RESULTS.has(value)) {
      findings.push(`${label}: ${path} must be pass, fail or not-run`);
    } else if (value !== "pass") {
      findings.push(`${label}: the ${path} path is ${value === "fail" ? "failing" : "not tested"}`);
    }
  }
  if (!Array.isArray(entry.tests) || entry.tests.length === 0 || entry.tests.some((t) => !isText(t))) {
    findings.push(`${label}: name the tests that cover it`);
  }
}

// `outputPath` is <record>/construction/build-and-test/launchdarkly-flag-test-matrix.md,
// so the work's record folder is three levels up.
export function checkMatrix(record: Json, outputPath: string): string[] {
  const findings: string[] = [];
  const recordDir = dirname(dirname(dirname(resolve(outputPath))));
  const strategy = readSiblingRecord(join(recordDir, "inception", "launchdarkly-release-strategy", STRATEGY_FILE));
  const design = readSiblingRecord(join(recordDir, "inception", "launchdarkly-agentcontrol-design", DESIGN_FILE));
  for (const [list, paths, planned, source] of [
    ["flags", ["on", "off", "fallback"], strategy, "release strategy"],
    ["configs", ["served", "fallback"], design, "AgentControl design"],
  ] as const) {
    const entries = record[list];
    if (!Array.isArray(entries)) {
      findings.push(`${MATRIX_FILE}: ${list} must be a list (empty when none is planned)`);
      continue;
    }
    const tested = new Set<string>();
    for (const [i, entry] of entries.entries()) {
      if (!isObject(entry) || !isKey(entry.key)) {
        findings.push(`${MATRIX_FILE}: ${list} entry ${i + 1} needs a key`);
        continue;
      }
      const label = `${list === "flags" ? "flag" : "config"} ${entry.key}`;
      if (tested.has(entry.key)) findings.push(`${label} is listed twice`);
      tested.add(entry.key);
      checkResults(label, entry, [...paths], findings);
    }
    if (planned) {
      const plannedKeys = new Set(keysOf(planned, list));
      for (const key of plannedKeys) {
        if (!tested.has(key)) findings.push(`${list === "flags" ? "flag" : "config"} ${key} is in the ${source} but not in the test matrix`);
      }
      for (const key of tested) {
        if (!plannedKeys.has(key)) findings.push(`${list === "flags" ? "flag" : "config"} ${key} is in the test matrix but not in the ${source}`);
      }
    }
  }
  return findings;
}

export function checkFile(outputPath: string): PlanCheckResult {
  const name = basename(outputPath);
  if (![STRATEGY_FILE, DESIGN_FILE, MATRIX_FILE].includes(name) || !existsSync(outputPath)) return result([]);
  const findings: string[] = [];
  const record = readRecord(outputPath, findings);
  if (record) {
    if (name === STRATEGY_FILE) findings.push(...checkStrategy(record));
    else if (name === DESIGN_FILE) findings.push(...checkDesign(record));
    else findings.push(...checkMatrix(record, outputPath));
  }
  return result(findings);
}

export function main(argv: string[]): void {
  let outputPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--output-path") outputPath = argv[++i];
  }
  if (!outputPath) {
    process.stderr.write("aidlc-sensor-launchdarkly-plan-check: --output-path is required\n");
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(checkFile(outputPath))}\n`);
}

if (import.meta.main) main(process.argv.slice(2));
