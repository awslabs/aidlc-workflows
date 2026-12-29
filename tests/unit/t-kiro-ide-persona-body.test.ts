// covers: function:shippedInlineContextEntries, function:personaTwinRels, function:contributionSources, file:scripts/package.ts
//
// On Kiro IDE a persona's agent file opens with about 32 KB of tool permissions
// (the manifest's frontmatterAdditions): Kiro needs them to dispatch the agent,
// the lead reading the persona in its own chat does not. A measured Kiro run
// read all 700 permission lines of the product persona in four parts before the
// first question. The persona without them ships beside the agents, the inline
// roster names that copy, and a plugin's persona fragment reaches it as a twin.
// Only the agents a stage reads inline have the copy (#4488): harness.json
// names them, and doctor and plugin sync expect the copy for those alone.
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphStage } from "../../core/tools/aidlc-graph.ts";
import { inlineAgentsFor, shippedInlineContextEntries } from "../../core/tools/aidlc-inline-context.ts";
import { contributionSources, personaTwinRels } from "../../core/tools/aidlc-plugin.ts";
import { projectionPluginRoot, readPluginTargets } from "../../core/tools/aidlc-plugin-emit.ts";
import { readConductorSurface } from "../harness/conductor-skill.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO = join(import.meta.dir, "..", "..");
const DIST = join(REPO, "dist");
const KIRO_IDE = join(DIST, "kiro-ide", ".kiro");
const BODIES = join(KIRO_IDE, "aidlc-common", "personas");

function split(raw: string): { frontmatter: string; body: string } {
  const text = raw.replace(/\r\n/g, "\n");
  const match = text.match(/^---\n[\s\S]*?\n---\n/);
  return match ? { frontmatter: match[0], body: text.slice(match[0].length) } : { frontmatter: "", body: text };
}

function graph(): GraphStage[] {
  return JSON.parse(readFileSync(join(KIRO_IDE, "tools", "data", "stage-graph.json"), "utf-8")) as GraphStage[];
}

function stage(slug: string): GraphStage {
  const node = graph().find((entry) => entry.slug === slug);
  if (!node) throw new Error(`no ${slug} in the Kiro IDE graph`);
  return node;
}

describe("the Kiro IDE lead reads the persona without its tool permissions", () => {
  const personas = readdirSync(join(KIRO_IDE, "agents")).filter((file) =>
    file.endsWith("-agent.md") && /^permissions:/m.test(split(readFileSync(join(KIRO_IDE, "agents", file), "utf-8")).frontmatter)
  );

  test("exactly the personas a stage reads inline ship their body beside the agents", () => {
    // The composer and the two reviewers are only ever dispatched: no copy.
    const inline = new Set(graph().flatMap((node) => inlineAgentsFor(node)));
    expect(personas.length).toBeGreaterThan(10);
    expect(readdirSync(BODIES).sort()).toEqual(personas.filter((file) => inline.has(file.replace(/\.md$/, ""))).sort());
    for (const file of readdirSync(BODIES)) {
      const copy = join(BODIES, file);
      expect(existsSync(copy), `${file}: no persona copy`).toBe(true);
      const agent = split(readFileSync(join(KIRO_IDE, "agents", file), "utf-8"));
      const body = split(readFileSync(copy, "utf-8"));
      expect(body.body, `${file}: the copy's persona differs from the agent's`).toBe(agent.body);
      expect(body.frontmatter, `${file}: the copy still carries the permissions`).not.toMatch(/^permissions:/m);
    }
  });

  test("no other harness ships a persona copy", () => {
    for (const harness of ["claude", "codex", "copilot", "cursor", "kiro", "opencode"]) {
      for (const leaf of [".claude", ".codex", ".aidlc", ".cursor", ".kiro"]) {
        expect(existsSync(join(DIST, harness, leaf, "aidlc-common", "personas")), `${harness}/${leaf}`).toBe(false);
      }
    }
  });

  test("the Kiro IDE inline roster names the copy; other trees keep the agent file", () => {
    const node = stage("requirements-analysis");
    const lead = node.lead_agent;
    const ide = shippedInlineContextEntries(node, KIRO_IDE, ".kiro").map((entry) => entry.rel);
    expect(ide).toContain(`.kiro/aidlc-common/personas/${lead}.md`);
    expect(ide).not.toContain(`.kiro/agents/${lead}.md`);
    const cli = shippedInlineContextEntries(node, join(DIST, "kiro", ".kiro"), ".kiro").map((entry) => entry.rel);
    expect(cli).toContain(`.kiro/agents/${lead}.md`);
    const claude = shippedInlineContextEntries(node, join(DIST, "claude", ".claude"), ".claude").map((entry) => entry.rel);
    expect(claude).toContain(`.claude/agents/${lead}.md`);
  });

  test("the copy is a persona twin on Kiro IDE only", () => {
    expect(personaTwinRels("kiro-ide", ".kiro", "aidlc-quality-agent")).toEqual([
      ".kiro/aidlc-common/personas/aidlc-quality-agent.md",
    ]);
    expect(personaTwinRels("kiro", ".kiro", "aidlc-quality-agent")).toEqual([]);
  });

  // A lead told the inline persona loads from the agent file reads the 32 KB
  // file as well, and the saving goes: the Kiro IDE tree says to read the file
  // the roster names.
  test("the Kiro IDE skill never sends the lead to the agent file, and the ensemble binding sends it to the roster's persona file", () => {
    const skill = readConductorSurface(join(KIRO_IDE, "skills", "aidlc", "SKILL.md"));
    const ensemble = readFileSync(join(KIRO_IDE, "aidlc-common", "protocols", "stage-protocol-ensemble.md"), "utf-8");
    expect(skill).not.toContain("personas load inline from `.kiro/agents/");
    expect(ensemble).not.toContain("persona framing loaded from its `.md` file under `.kiro/agents/`");
    // The skill leaves the persona to the step, which carries it.
    expect(ensemble).toContain("with the lead agent's persona the step carries in `directive.lead_persona`");
  });
});

describe("doctor and plugin sync expect the Kiro IDE copy only for an agent that has one (#4488)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "aidlc-kiro-ide-twins-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const TOOLS = join(DIST, "claude", ".claude", "tools");
  // The composer and the two reviewers are only ever dispatched, so they have
  // no copy; the quality persona leads a stage inline and has one.
  const REVIEWERS = readdirSync(join(KIRO_IDE, "agents"))
    .map((file) => file.replace(/\.md$/, ""))
    .filter((slug) => slug.endsWith("-agent") && !existsSync(join(BODIES, `${slug}.md`)));
  const WITH_COPY = "aidlc-quality-agent";

  function env(): NodeJS.ProcessEnv {
    const clean: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(clean)) {
      if (key === "CLAUDECODE" || key.startsWith("CLAUDE_") || key.startsWith("AIDLC_")) delete clean[key];
    }
    return clean;
  }

  // A Kiro IDE project with a plugin that adds one end-of-body fragment to each
  // agent named, composed by plugin sync.
  function composed(
    label: string,
    agents: string[],
  ): { dir: string; pluginRoot: string; run: (args: string[]) => ReturnType<typeof spawnSync> } {
    const base = join(scratch, label);
    const root = join(base, "src", "alpha");
    const created = spawnSync(process.execPath, [join(TOOLS, "aidlc-plugin-create.ts"), "alpha", root], {
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: env(),
    });
    expect(created.status, String(created.stderr)).toBe(0);
    mkdirSync(join(root, "contributions", "agents"), { recursive: true });
    for (const agent of agents) {
      writeFileSync(
        join(root, "contributions", "agents", `${agent}.md`),
        [
          "---",
          `target: ${agent}`,
          "plugin: alpha",
          "fragments:",
          "  - anchor: end-of-body",
          "    order: 100",
          "---",
          "",
          "## fragment: end-of-body",
          "",
          `ALPHA-FOR-${agent}: check the alpha things.`,
          "",
        ].join("\n"),
      );
    }
    const out = join(base, "build");
    const built = spawnSync(process.execPath, [join(TOOLS, "aidlc-plugin-build.ts"), root, "kiro-ide", out], {
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: env(),
    });
    expect(built.status, `${built.stdout}${built.stderr}`).toBe(0);
    const pluginRoot = projectionPluginRoot(out, readPluginTargets(join(TOOLS, "data", "plugin-targets.json"))["kiro-ide"]);
    const dir = join(base, "project");
    mkdirSync(dir, { recursive: true });
    cpSync(KIRO_IDE, join(dir, ".kiro"), { recursive: true });
    const run = (args: string[]) =>
      spawnSync(process.execPath, [join(dir, ".kiro", "tools", "aidlc.ts"), ...args], {
        cwd: dir,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
        env: env(),
      });
    const synced = run(["engine", "plugin", "sync", "--plugin-root", pluginRoot]);
    expect(synced.status, `${synced.stdout}${synced.stderr}`).toBe(0);
    return { dir, pluginRoot, run };
  }

  function surface(run: (args: string[]) => ReturnType<typeof spawnSync>): { pass: boolean; label: string; fix?: string } {
    const doctor = run(["doctor", "--json"]);
    const checks = (JSON.parse(String(doctor.stdout)) as {
      data: { checks: Array<{ label: string; pass: boolean; fix?: string }> };
    }).data.checks;
    const row = checks.find((check) => check.label.startsWith("Composed plugin surface"));
    expect(row, String(doctor.stdout)).toBeDefined();
    return row!;
  }

  test("harness.json names exactly the agents whose copy ships, and no other tree names any", () => {
    const data = JSON.parse(readFileSync(join(KIRO_IDE, "tools", "data", "harness.json"), "utf-8")) as {
      personaTwins?: string[];
    };
    expect(data.personaTwins).toEqual(readdirSync(BODIES).map((file) => file.replace(/\.md$/, "")).sort());
    expect(REVIEWERS).toEqual(expect.arrayContaining(["aidlc-product-lead-agent", "aidlc-architecture-reviewer-agent"]));
    for (const reviewer of REVIEWERS) expect(data.personaTwins).not.toContain(reviewer);
    for (const [harness, leaf] of [
      ["claude", ".claude"], ["codex", ".codex"], ["copilot", ".aidlc"], ["cursor", ".cursor"], ["kiro", ".kiro"], ["opencode", ".aidlc"],
    ] as const) {
      const other = JSON.parse(readFileSync(join(DIST, harness, leaf, "tools", "data", "harness.json"), "utf-8")) as object;
      expect(Object.hasOwn(other, "personaTwins"), harness).toBe(false);
    }
  });

  test("a fragment for a review-only agent passes doctor, and its agent file is still checked", () => {
    const { dir, pluginRoot, run } = composed("reviewers", [...REVIEWERS, WITH_COPY]);
    for (const agent of [...REVIEWERS, WITH_COPY]) {
      expect(readFileSync(join(dir, ".kiro", "agents", `${agent}.md`), "utf-8")).toContain(`ALPHA-FOR-${agent}`);
    }
    expect(readFileSync(join(dir, ".kiro", "aidlc-common", "personas", `${WITH_COPY}.md`), "utf-8"))
      .toContain(`ALPHA-FOR-${WITH_COPY}`);
    for (const reviewer of REVIEWERS) {
      expect(existsSync(join(dir, ".kiro", "aidlc-common", "personas", `${reviewer}.md`)), reviewer).toBe(false);
    }
    expect(surface(run)).toMatchObject({
      pass: true,
      label: "Composed plugin surface: all enabled plugin stages and recorded contributions are present",
    });
    // A second sync finds nothing to compose again.
    const again = run(["engine", "plugin", "sync", "--json", "--plugin-root", pluginRoot]);
    expect(again.status, `${again.stdout}${again.stderr}`).toBe(0);
    expect((JSON.parse(String(again.stdout)) as { data: { operations: number } }).data.operations).toBe(0);

    // The overlay on the agent file itself is still what doctor checks.
    const reviewer = REVIEWERS[0];
    const agentFile = join(dir, ".kiro", "agents", `${reviewer}.md`);
    const composedText = readFileSync(agentFile, "utf-8");
    writeFileSync(agentFile, composedText.replace(/\n*<!-- plugin:alpha:[\s\S]*?<!-- \/plugin:alpha:[^\n]* -->\n?/, "\n"));
    expect(readFileSync(agentFile, "utf-8")).not.toContain(`ALPHA-FOR-${reviewer}`);
    const gone = surface(run);
    expect(gone.pass).toBe(false);
    expect(gone.fix).toContain(`alpha: agent ${reviewer} (`);
    expect(gone.fix).not.toContain("aidlc-common/personas");
  });

  test("an agent that has a copy still fails doctor when its copy is gone", () => {
    const { dir, run } = composed("copy-gone", [REVIEWERS[0], WITH_COPY]);
    rmSync(join(dir, ".kiro", "aidlc-common", "personas", `${WITH_COPY}.md`));
    const row = surface(run);
    expect(row.pass).toBe(false);
    expect(row.fix).toContain(`alpha: agent ${WITH_COPY} file `);
    expect(row.fix).toContain(`${join("aidlc-common", "personas", `${WITH_COPY}.md`)} is missing`);
    expect(row.fix).not.toContain(`agent ${REVIEWERS[0]}`);
  });

  test("on the other harnesses a twin that is gone is still named, as before", () => {
    const dir = join(scratch, "codex");
    cpSync(join(DIST, "codex", ".codex"), join(dir, ".codex"), { recursive: true });
    rmSync(join(dir, ".codex", "agents", "aidlc-product-lead-agent.toml"));
    const sources = contributionSources(
      join(dir, ".codex", "aidlc-common", "stages"),
      join(dir, ".codex", "agents"),
      dir,
      "codex",
      ".codex",
    );
    expect(sources.get("aidlc-product-lead-agent")?.twins).toEqual([
      expect.objectContaining({ rel: ".codex/agents/aidlc-product-lead-agent.toml", content: null }),
    ]);
    // A Kiro IDE tree from before the record, or one whose record names no
    // agent, keeps the old reading.
    for (const [label, edit] of [
      ["unrecorded", (data: Record<string, unknown>) => {
        delete data.personaTwins;
      }],
      ["empty", (data: Record<string, unknown>) => {
        data.personaTwins = [];
      }],
    ] as const) {
      const old = join(scratch, `kiro-ide-${label}`);
      cpSync(KIRO_IDE, join(old, ".kiro"), { recursive: true });
      const harnessJson = join(old, ".kiro", "tools", "data", "harness.json");
      const data = JSON.parse(readFileSync(harnessJson, "utf-8")) as Record<string, unknown>;
      edit(data);
      writeFileSync(harnessJson, `${JSON.stringify(data, null, 2)}\n`);
      const sources = contributionSources(
        join(old, ".kiro", "aidlc-common", "stages"),
        join(old, ".kiro", "agents"),
        old,
        "kiro-ide",
        ".kiro",
      );
      expect(sources.get("aidlc-product-lead-agent")?.twins, label).toEqual([
        expect.objectContaining({ rel: ".kiro/aidlc-common/personas/aidlc-product-lead-agent.md", content: null }),
      ]);
    }
  });
});
