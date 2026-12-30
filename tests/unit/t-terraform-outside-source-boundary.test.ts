// covers: function:workspaceSourceState
//
// `terraform init` fills `.terraform/` beside each root module: the provider
// plugins it downloads (the AWS provider alone is several hundred megabytes)
// and a copy of every remote module the configuration calls. Nobody authors
// it, Terraform's own docs say to keep it out of version control, and a
// `terraform init -upgrade` rewrites it. It sat inside the source boundary, so
// each freshness walk hashed the provider binaries and an upgrade of a remote
// module read as source that moved after Plan Approval. It joins the
// hard-excluded names (t401, t-machine-local-caches-outside-source-boundary).
// These tests pin `.terraform/` OUT at the root and in a nested root module,
// and keep the configuration and its committed `.terraform.lock.hcl` IN.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lastWorkspaceSourceFailure, workspaceSourceState } from "../../core/tools/aidlc-lib.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
});

function terraformProject(): string {
  const project = createTestProject();
  created.push(project);
  mkdirSync(join(project, "infra", "envs", "prod"), { recursive: true });
  writeFileSync(join(project, "main.tf"), 'module "vpc" {\n  source = "terraform-aws-modules/vpc/aws"\n}\n');
  writeFileSync(join(project, ".terraform.lock.hcl"), 'provider "registry.terraform.io/hashicorp/aws" {\n  version = "6.20.0"\n}\n');
  writeFileSync(join(project, "infra", "envs", "prod", "main.tf"), 'module "app" {\n  source = "../../modules/app"\n}\n');
  return project;
}

function fingerprint(project: string): string {
  const state = workspaceSourceState(project);
  expect(state, `the source boundary did not bind: ${JSON.stringify(lastWorkspaceSourceFailure())}`).not.toBeNull();
  return state!.fingerprint;
}

// What `terraform init` writes into `.terraform/` under `dir`.
function terraformInit(dir: string, moduleVersion: string): void {
  const modules = join(dir, ".terraform", "modules", "vpc");
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, "main.tf"), `# terraform-aws-modules/vpc ${moduleVersion}\nresource "aws_vpc" "this" {}\n`);
  writeFileSync(join(dir, ".terraform", "modules", "modules.json"), `{"Modules":[{"Key":"vpc","Version":"${moduleVersion}"}]}\n`);
  const plugin = join(dir, ".terraform", "providers", "registry.terraform.io", "hashicorp", "aws", "6.20.0", "darwin_arm64");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "terraform-provider-aws_v6.20.0_x5"), Buffer.alloc(4096, moduleVersion));
}

describe("t-terraform-outside-source-boundary: .terraform/ is outside the source boundary", () => {
  test("terraform init and init -upgrade leave the fingerprint unchanged", () => {
    const project = terraformProject();
    const before = fingerprint(project);
    terraformInit(project, "6.5.0");
    expect(fingerprint(project)).toBe(before);
    terraformInit(project, "6.6.0");
    expect(fingerprint(project)).toBe(before);
  });

  test("a nested root module's .terraform/ is outside too", () => {
    const project = terraformProject();
    const before = fingerprint(project);
    terraformInit(join(project, "infra", "envs", "prod"), "6.5.0");
    expect(fingerprint(project)).toBe(before);
  });

  test("the configuration and the committed .terraform.lock.hcl stay bound", () => {
    const project = terraformProject();
    terraformInit(project, "6.5.0");
    const before = fingerprint(project);
    writeFileSync(join(project, ".terraform.lock.hcl"), 'provider "registry.terraform.io/hashicorp/aws" {\n  version = "6.21.0"\n}\n');
    const relocked = fingerprint(project);
    expect(relocked).not.toBe(before);
    writeFileSync(join(project, "main.tf"), 'module "vpc" {\n  source  = "terraform-aws-modules/vpc/aws"\n  version = "6.6.0"\n}\n');
    expect(fingerprint(project)).not.toBe(relocked);
  });
});
