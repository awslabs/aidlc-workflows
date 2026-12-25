import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import { CONDUCTOR_SKILL_FILES } from "./conductor-skill.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HARNESS_ROOT = join(REPO_ROOT, "harness");

type ReviewerScopeRegistration =
  | "antigravity-hooks"
  | "claude-settings"
  | "codex-hooks"
  | "copilot-hooks"
  | "cursor-hooks"
  | "kiro-agent-json"
  | "opencode-plugin"
  | "unsupported";

type HarnessCapabilities = {
  harnessDir: string;
  onboarding: {
    mode: "manifest" | "emit";
    fills: string;
    dist: string;
    harnessDist: string;
  };
  rootFiles: readonly string[];
  skillsRoot: string;
  plugin: {
    kind: "store" | "kiro" | "kiro-ide" | "cursor";
    manifestDir: string;
    marketplaceDir: string;
    wiringFile: string | null;
  };
  memoryInclude:
    | "antigravity-rules"
    | "claude-import"
    | "codex-engine"
    | "copilot-agents-md"
    | "cursor-rule"
    | "kiro-resources"
    | "kiro-steering"
    | "opencode-instructions";
  kiroAgentJson: boolean;
  ideAgentTools: boolean;
  reviewerScopeRegistration: ReviewerScopeRegistration;
};

// These are test capabilities, not packager instructions. Keeping every field
// explicit makes harness-specific test selection reviewable and prevents a new
// manifest from inheriting an accidental default.
const HARNESS_CAPABILITIES = {
  antigravity: {
    harnessDir: ".aidlc",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: ".aidlc/onboarding.md",
    },
    rootFiles: [".gitattributes", ".gitignore", "AGENTS.md"],
    skillsRoot: ".agents/skills",
    plugin: {
      kind: "store",
      manifestDir: ".antigravity-plugin",
      marketplaceDir: ".antigravity-plugin",
      wiringFile: "hooks/hooks.json",
    },
    memoryInclude: "antigravity-rules",
    kiroAgentJson: false,
    ideAgentTools: false,
    reviewerScopeRegistration: "antigravity-hooks",
  },
  claude: {
    harnessDir: ".claude",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: ".claude/CLAUDE.md",
      harnessDist: ".claude/CLAUDE.md",
    },
    rootFiles: [".gitattributes", ".gitignore", ".mcp.json"],
    skillsRoot: ".claude/skills",
    plugin: {
      kind: "store",
      manifestDir: ".claude-plugin",
      marketplaceDir: ".claude-plugin",
      wiringFile: "hooks/hooks.json",
    },
    memoryInclude: "claude-import",
    kiroAgentJson: false,
    ideAgentTools: false,
    reviewerScopeRegistration: "claude-settings",
  },
  codex: {
    harnessDir: ".codex",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: ".codex/onboarding.md",
    },
    rootFiles: [".gitattributes", ".gitignore", "AGENTS.md"],
    skillsRoot: ".agents/skills",
    plugin: {
      kind: "store",
      manifestDir: ".codex-plugin",
      marketplaceDir: ".agents/plugins",
      wiringFile: "hooks/hooks.json",
    },
    memoryInclude: "codex-engine",
    kiroAgentJson: false,
    ideAgentTools: false,
    reviewerScopeRegistration: "codex-hooks",
  },
  copilot: {
    harnessDir: ".aidlc",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: "AGENTS.md",
    },
    rootFiles: [".gitattributes", ".gitignore", ".vscode/settings.json", "AGENTS.md"],
    skillsRoot: ".github/skills",
    plugin: {
      kind: "store",
      manifestDir: ".plugin",
      marketplaceDir: ".plugin",
      wiringFile: "hooks/hooks.json",
    },
    memoryInclude: "copilot-agents-md",
    kiroAgentJson: false,
    ideAgentTools: false,
    reviewerScopeRegistration: "copilot-hooks",
  },
  cursor: {
    harnessDir: ".cursor",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: ".cursor/rules/aidlc-onboarding.mdc",
    },
    rootFiles: [".gitattributes", ".gitignore", "AGENTS.md", "install.ts"],
    skillsRoot: ".cursor/skills",
    plugin: {
      kind: "cursor",
      manifestDir: ".cursor-plugin",
      marketplaceDir: ".cursor-plugin",
      wiringFile: "hooks/hooks.json",
    },
    memoryInclude: "cursor-rule",
    kiroAgentJson: false,
    ideAgentTools: false,
    reviewerScopeRegistration: "cursor-hooks",
  },
  "kiro-ide": {
    harnessDir: ".kiro",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: ".kiro/steering/aidlc-onboarding.md",
    },
    rootFiles: [".gitignore", "AGENTS.md"],
    skillsRoot: ".kiro/skills",
    plugin: {
      kind: "kiro-ide",
      manifestDir: ".kiro-plugin",
      marketplaceDir: ".kiro-plugin",
      wiringFile: ".kiro/hooks/aidlc-test-pro-compose.json",
    },
    memoryInclude: "kiro-steering",
    kiroAgentJson: false,
    ideAgentTools: true,
    reviewerScopeRegistration: "unsupported",
  },
  kiro: {
    harnessDir: ".kiro",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: ".kiro/steering/aidlc-onboarding.md",
    },
    rootFiles: [".gitignore", "AGENTS.md"],
    skillsRoot: ".kiro/skills",
    plugin: {
      kind: "kiro",
      manifestDir: ".kiro-plugin",
      marketplaceDir: ".kiro-plugin",
      wiringFile: null,
    },
    memoryInclude: "kiro-resources",
    kiroAgentJson: true,
    ideAgentTools: true,
    reviewerScopeRegistration: "kiro-agent-json",
  },
  opencode: {
    harnessDir: ".aidlc",
    onboarding: {
      mode: "manifest",
      fills: "onboarding.fills.ts",
      dist: "AGENTS.md",
      harnessDist: ".aidlc/onboarding.md",
    },
    rootFiles: [".gitattributes", ".gitignore", "AGENTS.md", "opencode.json"],
    skillsRoot: ".aidlc/skills",
    plugin: {
      kind: "store",
      manifestDir: ".opencode-plugin",
      marketplaceDir: ".opencode-plugin",
      wiringFile: "hooks/hooks.json",
    },
    memoryInclude: "opencode-instructions",
    kiroAgentJson: false,
    ideAgentTools: false,
    reviewerScopeRegistration: "opencode-plugin",
  },
} as const satisfies Record<string, HarnessCapabilities>;

export type ShippedHarnessName = keyof typeof HARNESS_CAPABILITIES;

export type ShippedHarness = {
  name: ShippedHarnessName;
  manifest: HarnessManifest;
  capabilities: HarnessCapabilities;
  authoredRoot: string;
  distRoot: string;
  engineRoot: string;
  skillsRoot: string;
  onboardingFills: string;
  onboardingDist: string;
  harnessOnboardingDist: string;
};

function discoverManifestNames(): string[] {
  return readdirSync(HARNESS_ROOT)
    .filter((name) => existsSync(join(HARNESS_ROOT, name, "manifest.ts")))
    .sort();
}

function fail(name: string, message: string): never {
  throw new Error(`harness matrix [${name}]: ${message}`);
}

export function manifestGrantsIdeAgentTools(
  manifest: Pick<HarnessManifest, "frontmatterAdditions">,
): boolean {
  return (
    manifest.frontmatterAdditions?.some(
      ({ file, lines }) =>
        /^agents\/[^/]+\.md$/.test(file) &&
        lines.some((line) => line.split(":", 1)[0]?.trim() === "tools"),
    ) ?? false
  );
}

function validateManifest(
  name: ShippedHarnessName,
  manifest: HarnessManifest,
  capabilities: HarnessCapabilities,
): void {
  if (manifest.name !== name) fail(name, `manifest.name is "${manifest.name}"`);
  if (manifest.harnessDir !== capabilities.harnessDir) {
    fail(
      name,
      `metadata harnessDir "${capabilities.harnessDir}" != manifest "${manifest.harnessDir}"`,
    );
  }

  const usesEmittedSkills = manifest.skipRunnerGen === true;
  if (usesEmittedSkills !== (capabilities.skillsRoot !== `${manifest.harnessDir}/skills`)) {
    fail(name, "skillsRoot does not agree with manifest.skipRunnerGen");
  }

  const onboarding = manifest.onboarding ?? null;
  if (capabilities.onboarding.mode === "manifest") {
    if (!onboarding) fail(name, "metadata expects manifest onboarding");
    const dist = onboarding.projectRoot
      ? onboarding.dst
      : `${manifest.harnessDir}/${onboarding.dst}`;
    if (dist !== capabilities.onboarding.dist) {
      fail(name, `onboarding dist "${capabilities.onboarding.dist}" != manifest "${dist}"`);
    }
    const harnessDist = onboarding.harnessDst
      ? `${manifest.harnessDir}/${onboarding.harnessDst}`
      : dist;
    if (harnessDist !== capabilities.onboarding.harnessDist) {
      fail(name, `harness onboarding "${capabilities.onboarding.harnessDist}" != manifest "${harnessDist}"`);
    }
  } else if (onboarding || !manifest.emit) {
    fail(name, "emitted onboarding requires onboarding:null and an emit function");
  }

  for (const file of manifest.harnessFiles.filter((file) => file.projectRoot)) {
    if (!capabilities.rootFiles.includes(file.dst)) {
      fail(name, `project-root manifest file "${file.dst}" is absent from rootFiles metadata`);
    }
  }
  if (onboarding?.projectRoot && !capabilities.rootFiles.includes(onboarding.dst)) {
    fail(name, `project-root onboarding "${onboarding.dst}" is absent from rootFiles metadata`);
  }

  const hasKiroAgentJson = manifest.harnessFiles.some(
    (file) => file.dst === "agents/aidlc.json",
  );
  if (hasKiroAgentJson !== capabilities.kiroAgentJson) {
    fail(name, "kiroAgentJson does not agree with manifest harnessFiles");
  }
  if (
    (capabilities.memoryInclude === "kiro-resources") !== hasKiroAgentJson ||
    (capabilities.memoryInclude === "kiro-steering") !==
      manifest.harnessFiles.some(
        (file) => file.dst === "steering/aidlc-active-memory.md",
      ) ||
    (capabilities.memoryInclude === "claude-import") !==
      manifest.harnessFiles.some((file) => file.dst === "rules/aidlc.md") ||
    (capabilities.memoryInclude === "antigravity-rules") !==
      (manifest.name === "antigravity" &&
        manifest.orchestratorSkillPath === ".agents/skills/aidlc/SKILL.md") ||
    (capabilities.memoryInclude === "codex-engine") !==
      (manifest.name === "codex" &&
        manifest.orchestratorSkillPath === ".agents/skills/aidlc/SKILL.md") ||
    (capabilities.memoryInclude === "opencode-instructions") !==
      manifest.harnessFiles.some((file) => file.dst === "opencode.json") ||
    (capabilities.memoryInclude === "copilot-agents-md") !==
      (manifest.name === "copilot" &&
        manifest.onboarding?.projectRoot === true &&
        manifest.onboarding.dst === "AGENTS.md" &&
        manifest.harnessDir === ".aidlc" &&
        manifest.skipRunnerGen === true) ||
    (capabilities.memoryInclude === "cursor-rule") !==
      manifest.harnessFiles.some((file) => file.dst === "rules/aidlc.mdc")
  ) {
    fail(name, "memoryInclude does not agree with manifest-owned include surfaces");
  }
  const skillFiles = (CONDUCTOR_SKILL_FILES as Record<string, readonly string[] | undefined>)[name];
  if (skillFiles?.[0] !== "SKILL.md") fail(name, "CONDUCTOR_SKILL_FILES has no entry starting with SKILL.md");
  for (const file of skillFiles.slice(1)) {
    if (!manifest.harnessFiles.some((entry) => entry.dst === `skills/aidlc/${file}`)) {
      fail(name, `CONDUCTOR_SKILL_FILES names ${file}, which the manifest does not ship`);
    }
  }
  if (manifestGrantsIdeAgentTools(manifest) !== capabilities.ideAgentTools) {
    fail(name, "ideAgentTools does not agree with manifest agent tools grants");
  }
  if (
    manifest.plugin &&
    (manifest.plugin.kind !== capabilities.plugin.kind ||
      manifest.plugin.manifestDir !== capabilities.plugin.manifestDir ||
      (manifest.plugin.marketplaceDir ?? manifest.plugin.manifestDir) !== capabilities.plugin.marketplaceDir)
  ) {
    fail(name, "plugin metadata does not agree with the manifest plugin block");
  }
}

const discoveredNames = discoverManifestNames();
const metadataNames = Object.keys(HARNESS_CAPABILITIES).sort();
if (discoveredNames.join("\n") !== metadataNames.join("\n")) {
  throw new Error(
    "harness matrix metadata must exactly cover discovered manifests\n" +
      `discovered: ${discoveredNames.join(", ")}\n` +
      `metadata: ${metadataNames.join(", ")}\n` +
      "fix: add a HARNESS_CAPABILITIES entry for the new harness in " +
      "tests/harness/harness-matrix.ts (validateManifest cross-checks it " +
      "against the manifest, so every field must reflect the real distribution)",
  );
}

export const HARNESS_MATRIX: readonly ShippedHarness[] = discoveredNames.map((rawName) => {
  const name = rawName as ShippedHarnessName;
  const authoredRoot = join(HARNESS_ROOT, name);
  const manifest = (
    require(join(authoredRoot, "manifest.ts")) as { default: HarnessManifest }
  ).default;
  const capabilities: HarnessCapabilities = HARNESS_CAPABILITIES[name];
  validateManifest(name, manifest, capabilities);

  const distRoot = join(REPO_ROOT, "dist", name);
  const engineRoot = join(distRoot, manifest.harnessDir);
  const onboardingFills = join(authoredRoot, capabilities.onboarding.fills);
  const onboardingDist = join(distRoot, capabilities.onboarding.dist);
  const harnessOnboardingDist = join(distRoot, capabilities.onboarding.harnessDist);
  const skillsRoot = join(distRoot, capabilities.skillsRoot);
  for (const [label, path] of [
    ["dist root", distRoot],
    ["engine root", engineRoot],
    ["onboarding fills", onboardingFills],
    ["onboarding dist", onboardingDist],
    ["harness onboarding dist", harnessOnboardingDist],
    ["skills root", skillsRoot],
  ]) {
    if (!existsSync(path)) fail(name, `${label} is missing: ${path}`);
  }

  return {
    name,
    manifest,
    capabilities,
    authoredRoot,
    distRoot,
    engineRoot,
    skillsRoot,
    onboardingFills,
    onboardingDist,
    harnessOnboardingDist,
  };
});

export function harnessByName(name: ShippedHarnessName): ShippedHarness {
  const harness = HARNESS_MATRIX.find((candidate) => candidate.name === name);
  if (!harness) fail(name, "not discovered");
  return harness;
}
