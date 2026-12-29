// covers: function:resolveCeremony, function:resolveCeremonyPolicy,
// function:ceremonyPolicyValues, function:parseCeremonySetting,
// function:parseCeremonyStateLine, function:formatCeremony,
// function:scopeCeremonyDefault, function:loadScopeMetadataAll,
// function:checkSummaryConfirmationEvidence

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CEREMONY_ENV,
  CEREMONY_FIELDS,
  CEREMONY_KEYS,
  ceremonyPolicyValues,
  checkSummaryConfirmationEvidence,
  formatCeremony,
  loadScopeMetadataAll,
  loadStageGraph,
  parseCeremonySetting,
  parseCeremonyStateLine,
  resolveCeremony,
  resolveCeremonyPolicy,
  scopeCeremonyDefault,
  summaryConfirmationOwed,
} from "../../core/tools/aidlc-lib.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  withEnvAndFreshCaches,
} from "../harness/fixtures.ts";

const POLICY_ENV = {
  AIDLC_HARNESS_DIR: ".claude",
  AIDLC_SCOPE_MAPPING: undefined,
  AIDLC_SCOPE_GRID: join(AIDLC_SRC, "tools", "data", "scope-grid.json"),
  AIDLC_STAGE_GRAPH: join(AIDLC_SRC, "tools", "data", "stage-graph.json"),
  AIDLC_SCOPES_DIR: join(import.meta.dir, "..", "..", "core", "scopes"),
  AIDLC_DISABLE_SENSORS: "0",
  AIDLC_DISABLE_LEARNINGS: "0",
  AIDLC_DISABLE_SUMMARY_CONFIRMATION: "0",
  AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "0",
  AIDLC_DISABLE_PLAN_APPROVAL_GUARD: "0",
};
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) cleanupTestProject(tempDirs.pop()!);
});

describe("t337 ceremony resolution", () => {
  for (const key of CEREMONY_KEYS) {
    test(`${key}: kill switch beats intent, scope, and fallback`, () => {
      const proj = createTestProject();
      tempDirs.push(proj);
      const scopes = join(proj, "scopes");
      mkdirSync(scopes);
      writeFileSync(join(scopes, "aidlc-quiet.md"), [
        "---", "name: quiet", "depth: Standard",
        "sensors: off", "learnings: off", "summary_confirmation: off", "plan_approval: off", "collaborators: off", "---", "",
      ].join("\n"));
      withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes }, () => {
        const intent = `- **${CEREMONY_FIELDS[key]}**: on (set by you)\n`;
        expect(resolveCeremony(key, "quiet", "")).toMatchObject({
          value: "off",
          source: "scope quiet",
        });
        expect(resolveCeremony(key, "quiet", intent)).toMatchObject({
          value: "on",
          source: "you",
          scopeDefault: "off",
        });
        process.env[CEREMONY_ENV[key]] = "1";
        expect(resolveCeremony(key, "quiet", intent)).toMatchObject({
          value: "off",
          source: `env ${CEREMONY_ENV[key]}`,
          intent: { value: "on", source: "you" },
        });
        process.env[CEREMONY_ENV[key]] = "0";
        expect(resolveCeremony(key, "quiet", intent).value).toBe("on");
        expect(resolveCeremony(key, "feature", "")).toMatchObject({
          value: "on",
          source: "default",
        });
      });
    });
  }

  // A ceremony whose switch is missing from RECORDABLE_PROJECT_BYPASSES makes
  // the settings file unreadable here.
  for (const key of CEREMONY_KEYS) {
    test(`${key}: its kill switch can be recorded for the project`, () => {
      const proj = createTestProject();
      tempDirs.push(proj);
      writeFileSync(
        join(proj, "aidlc.settings.json"),
        JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses: [CEREMONY_ENV[key]] } }),
      );
      withEnvAndFreshCaches(POLICY_ENV, () => {
        const intent = `- **${CEREMONY_FIELDS[key]}**: on (set by you)\n`;
        expect(resolveCeremony(key, "feature", intent, {}, proj)).toMatchObject({
          value: "off",
          source: `${CEREMONY_ENV[key]} in aidlc.settings.json`,
        });
      });
    });
  }

  test("malformed intent values fall through and remain visible for diagnosis", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      expect(resolveCeremony("sensors", "classic", "- **Sensors**: maybe (set by you)\n")).toEqual({
        key: "sensors",
        value: "on",
        source: "scope classic",
        scopeDefault: "on",
        intent: null,
        rawStateValue: "maybe (set by you)",
      });
      expect(resolveCeremony("sensors", "unknown-scope", undefined)).toMatchObject({
        value: "on",
        source: "default",
        rawStateValue: null,
      });
    });
  });

  test("independent switches preserve mixed per-intent choices", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const state = "- **Sensors**: off (set by you)\n- **Learnings**: on (set by you)\n";
      expect(ceremonyPolicyValues("classic", state)).toEqual({
        sensors: "off",
        learnings: "on",
        summary_confirmation: "off", plan_approval: "on", collaborators: "off",
      });
      expect(resolveCeremonyPolicy("classic", state).learnings.source).toBe("you");
    });
  });
});

describe("t337 ceremony grammar", () => {
  test("setting normalization and state labels follow the Guard Policy grammar", () => {
    expect(parseCeremonySetting(" **ON** ")).toBe("on");
    expect(parseCeremonySetting("off")).toBe("off");
    expect(parseCeremonyStateLine("off (from scope classic)")).toEqual({
      value: "off",
      source: "scope classic",
    });
    expect(parseCeremonyStateLine("ON (set by you)")).toEqual({
      value: "on",
      source: "you",
    });
    expect(parseCeremonyStateLine("off")).toEqual({ value: "off", source: "you" });
    expect(formatCeremony("off", "scope classic")).toBe("off (from scope classic)");
    expect(formatCeremony("on", "you")).toBe("on (set by you)");
  });

  test("unsupported values and incomplete state lines are ignored", () => {
    expect(parseCeremonySetting("maybe")).toBeNull();
    expect(parseCeremonySetting(null)).toBeNull();
    expect(parseCeremonyStateLine("off extra")).toBeNull();
    expect(parseCeremonyStateLine("on (set by you")).toBeNull();
    expect(parseCeremonyStateLine(undefined)).toBeNull();
  });
});

describe("t337 scope ceremony metadata", () => {
  test("classic enables sensors and learnings while missing scope settings stay on", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      expect(loadScopeMetadataAll().classic).toMatchObject({
        skeleton: false,
        reviewCap: "advisory",
        guardPolicy: "off",
        ceremony: { sensors: "on", learnings: "on", summary_confirmation: "off", plan_approval: "on" },
      });
      expect(scopeCeremonyDefault("sensors", "classic")).toBe("on");
      expect(scopeCeremonyDefault("learnings", "classic")).toBe("on");
      expect(scopeCeremonyDefault("summary_confirmation", "classic")).toBe("off");
      expect(scopeCeremonyDefault("sensors", null)).toBe("on");
    });
  });

  test("express switches every ceremony off by default, poc and bugfix some; collaborators ship off everywhere but enterprise", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const all = loadScopeMetadataAll();
      expect(all.express).toMatchObject({
        guardPolicy: "off",
        ceremony: { sensors: "off", learnings: "off", summary_confirmation: "off", plan_approval: "off" },
      });
      for (const key of CEREMONY_KEYS) {
        expect(scopeCeremonyDefault(key, "express"), key).toBe("off");
        expect(resolveCeremony(key, "express", "")).toMatchObject({
          value: "off",
          source: "scope express",
          scopeDefault: "off",
        });
      }
      // poc keeps the other ceremonies but, like express, builds its plans
      // without asking; collaborators ship off (only enterprise keeps them on).
      expect(all.poc.ceremony).toEqual({ sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "off", collaborators: "off" });
      // bugfix asks no learnings question and no summary confirmation; its
      // sensors and plan approval stay on; collaborators off.
      expect(all.bugfix.ceremony).toEqual({ sensors: "on", learnings: "off", summary_confirmation: "off", plan_approval: "on", collaborators: "off" });
      // enterprise is the one scope that ships collaborators on; every other
      // scope keeps the first four ceremonies on but collaborators off.
      expect(all.enterprise.ceremony).toEqual({ sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "on" });
      for (const scope of Object.keys(all)) {
        if (scope === "express" || scope === "classic" || scope === "poc" || scope === "bugfix" || scope === "enterprise") continue;
        expect(all[scope].ceremony, scope).toEqual({ sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "off" });
      }
    });
  });

  test("every shipped scope declares guard_policy and all four ceremony keys, so no ceremony falls back to the default", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const all = loadScopeMetadataAll();
      expect(Object.keys(all).length).toBeGreaterThan(0);
      for (const [scope, meta] of Object.entries(all)) {
        expect(meta.guardPolicy, scope).toMatch(/^(strict|relaxed|off)$/);
        expect(Object.keys(meta.ceremony ?? {}).sort(), scope).toEqual([...CEREMONY_KEYS].sort());
        for (const key of CEREMONY_KEYS) {
          expect(resolveCeremony(key, scope, "").source, `${scope} ${key}`).toBe(`scope ${scope}`);
        }
      }
    });
  });

  test("a scope naming guard_policy and its retired spelling with different values is refused by file", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    const scopes = join(proj, "scopes");
    mkdirSync(scopes);
    const path = join(scopes, "aidlc-torn.md");
    writeFileSync(path, "---\nname: torn\ndepth: Standard\nguard_policy: strict\nchange_control: relaxed\n---\n");
    expect(() => withEnvAndFreshCaches(
      { ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes },
      () => loadScopeMetadataAll(),
    )).toThrow(
      `Scope file ${path} names both guard_policy ("strict") and change_control ("relaxed") with different values. Keep guard_policy only.`,
    );
    writeFileSync(path, "---\nname: torn\ndepth: Standard\nguard_policy: off\nchange_control: off\n---\n");
    writeFileSync(join(scopes, "aidlc-fresh.md"), "---\nname: fresh\ndepth: Standard\nguard_policy: off\n---\n");
    writeFileSync(join(scopes, "aidlc-old.md"), "---\nname: old\ndepth: Standard\nchange_control: relaxed\n---\n");
    writeFileSync(join(scopes, "aidlc-bare.md"), "---\nname: bare\ndepth: Standard\n---\n");
    withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes }, () => {
      const all = loadScopeMetadataAll();
      expect(all.torn.guardPolicy).toBe("off");
      expect(all.fresh.guardPolicy).toBe("off");
      expect(all.old.guardPolicy).toBe("relaxed");
      expect(all.bare.guardPolicy).toBeUndefined();
    });
    for (const key of ["guard_policy", "change_control"]) {
      writeFileSync(path, `---\nname: torn\ndepth: Standard\n${key}: loose\n---\n`);
      expect(() => withEnvAndFreshCaches(
        { ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes },
        () => loadScopeMetadataAll(),
      )).toThrow(`Scope file ${path} has invalid ${key} value "loose". Expected "strict", "relaxed", or "off".`);
    }
  });

  test("declared on has a scope source, unlike an omitted key", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    const scopes = join(proj, "scopes");
    mkdirSync(scopes);
    writeFileSync(join(scopes, "aidlc-custom.md"), [
      "---", "name: custom", "depth: Standard", "sensors: on", "learnings: off", "---", "",
    ].join("\n"));
    withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes }, () => {
      expect(resolveCeremony("sensors", "custom", "")).toMatchObject({ value: "on", source: "scope custom" });
      expect(resolveCeremony("learnings", "custom", "")).toMatchObject({ value: "off", source: "scope custom" });
      expect(resolveCeremony("summary_confirmation", "custom", "")).toMatchObject({ value: "on", source: "default" });
    });
  });

  for (const key of CEREMONY_KEYS) {
    test(`invalid ${key} names the scope file and allowed values`, () => {
      const proj = createTestProject();
      tempDirs.push(proj);
      const scopes = join(proj, "scopes");
      mkdirSync(scopes);
      const path = join(scopes, "aidlc-invalid.md");
      writeFileSync(path, `---\nname: invalid\ndepth: Standard\n${key}: maybe\n---\n`);
      expect(() => withEnvAndFreshCaches(
        { ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes },
        () => loadScopeMetadataAll(),
      )).toThrow(`Scope file ${path} has invalid ${key} value "maybe". Expected "on" or "off".`);
    });
  }
});

describe("t337 summary confirmation policy", () => {
  test("disabling the confirmation check preserves the stage's summary question", () => {
    withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" }, () => {
      const design = loadStageGraph().find((entry) => entry.slug === "functional-design")!;
      const code = loadStageGraph().find((entry) => entry.slug === "code-generation")!;
      const options = { scope: "feature", stateContent: "- **Scope**: feature\n" };
      expect(summaryConfirmationOwed(design, options)).toBe(false);
      expect(summaryConfirmationOwed(design, { ...options, ignoreGuardSwitch: true })).toBe(true);
      expect(summaryConfirmationOwed(code, { ...options, ignoreGuardSwitch: true })).toBe(false);
      process.env.AIDLC_DISABLE_SUMMARY_CONFIRMATION = "1";
      expect(summaryConfirmationOwed(design, { ...options, ignoreGuardSwitch: true })).toBe(false);
    });
  });

  test("classic can finish without a summary receipt, but intent on restores the checkpoint", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const stage = loadStageGraph().find((entry) => entry.slug === "requirements-analysis")!;
      const state = "- **Scope**: classic\n";
      expect(checkSummaryConfirmationEvidence(proj, stage, { stateContent: state })).toEqual({
        ok: true,
        required: false,
      });
      const enabled = checkSummaryConfirmationEvidence(proj, stage, {
        stateContent: `${state}- **Summary Confirmation**: on (set by you)\n`,
      });
      expect(enabled).toMatchObject({ ok: false, summaryCoverage: "missing" });
    });
  });
});
