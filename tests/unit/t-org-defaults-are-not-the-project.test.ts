// covers: file:core/memory/org.md
//
// Two live runs asked AI-DLC to commit a finished one-file fix. It ran `git
// checkout -b fix/greeter-name` and said "this project merges work in from
// short-lived branches" and "squash-merge it the way this project does". The
// project had said nothing of the kind: both lines came from the framework's
// own `org.md`, whose `## Way of Working` was written in the first person ("We
// use trunk-based development. All work merges to `main` via short-lived
// feature branches"), so the agent read a shipped default as the project's
// practice and made a branch nobody had asked for.
//
// The section now says whose defaults they are, and AI-DLC's own rules for
// every agent (the stage protocol's section every step hands first) say where
// a commit the person asks for goes. Two things are pinned here:
//   (a) the framing: the section names AI-DLC's defaults and the two files
//       that replace them, and never speaks as the project ("we"/"our");
//   (b) the line `aidlc-unit.ts` reads. affirmedIntegrationBranch reads only
//       the `Integration branch:` line under `## Way of Working`, narrowest
//       layer first, and org.md is the layer that answers when a team wrote
//       nothing (the fallback t325 relies on). A rewrite that drops that line
//       would silently change which branch team claims use.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractMarkdownSection } from "../../core/tools/aidlc-markdown.ts";
import { agentRulesText, REPO_ROOT } from "../harness/fixtures.ts";

function wayOfWorking(): string {
  const body = readFileSync(join(REPO_ROOT, "core", "memory", "org.md"), "utf-8");
  const from = body.indexOf("## Way of Working");
  expect(from, "core/memory/org.md has no `## Way of Working` heading").toBeGreaterThan(-1);
  const rest = body.slice(from + "## Way of Working".length);
  const to = rest.indexOf("\n## ");
  return to === -1 ? rest : rest.slice(0, to);
}

describe("org.md's defaults never speak as the person's project", () => {
  test("the section says whose defaults they are, and that a commit goes where the person is", () => {
    const section = wayOfWorking();
    const words = section.replace(/\s+/g, " ");
    expect(words).toContain("AI-DLC's suggested defaults");
    expect(words).toContain("They are not a description of how this project works");
    expect(section).toContain("team.md");
    expect(section).toContain("project.md");
    // The live break: a commit the person asked for went onto a new branch.
    // Every step hands the rule first, so it reaches a project whatever its
    // org.md says.
    const commits = extractMarkdownSection(agentRulesText(), "### Commits").replace(/\s+/g, " ");
    expect(commits).toContain("A commit the person asks for goes where they already are, on the branch they are on.");
    expect(commits).toContain("Make a branch for it only when they ask for one");
    // org.md is the organization's own file, so a branch practice written there
    // counts too, as the lowest layer: team.md and project.md go before it.
    expect(commits).toContain("or when org.md, team.md or project.md says the project works that way.");
    expect(commits).toContain("Where they differ, team.md and project.md go before org.md.");
    expect(words).toContain("A commit you ask for still goes where you already are.");
  });

  test("it never claims the project's own practice", () => {
    for (const claim of ["We use", "we use", "our project", "All work merges", "we avoid", "gives us"]) {
      expect(wayOfWorking(), `org.md speaks as the project: "${claim}"`).not.toContain(claim);
    }
  });

  test("the integration branch is the one line aidlc-unit.ts reads", () => {
    const section = wayOfWorking();
    expect(section).toMatch(/^- \*\*Integration branch\*\*: main$/m);
    expect(section).toMatch(/merge target is `main`/);
    // The two facts the hardcoded-defaults table in
    // core/knowledge/aidlc-shared/rules-reading.md still names as this layer's.
    expect(section).toContain("trunk-based development");
    expect(section).toContain("squash-merge");
  });

  // The share question puts this way first when a team wrote none of its own.
  // Words about pull requests here once read as the project's practice would
  // send a solo commit onto a branch: the section says what the line is for.
  test("AI-DLC's own way for changes to reach main is the one line beside it, by pull request, and only sets the share's first offer", () => {
    const section = wayOfWorking();
    expect(section).toMatch(/^- \*\*Integration branch\*\*: main\n- \*\*Changes reach main\*\*: by pull request$/m);
    const words = section.replace(/\s+/g, " ");
    expect(words).toContain("The second line only sets which way AI-DLC offers first when you share a plan:");
    expect(words).toContain("by pull request, which is the default when no file says");
    expect(words).toContain("A commit you ask for still goes where you already are.");
  });
});
