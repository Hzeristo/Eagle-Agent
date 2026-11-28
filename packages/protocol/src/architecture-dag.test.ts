import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface WorkspacePackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  name: string;
}

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

/**
 * Authoritative layer rank corresponding to Diagram 1 in `docs/architecture-diagrams.md`.
 * Every workspace package under `packages/*` and `apps/*` MUST be registered here, and
 * runtime `dependencies` may only point strictly downward (`targetRank < sourceRank`).
 */
const PACKAGE_LAYER_RANK: Readonly<Record<string, number>> = {
  "@mas-chat/protocol": 0,
  "@mas-chat/config": 0.5,
  "@mas-chat/web-tools": 1,
  "@mas-chat/memory": 1,
  "@mas-chat/storage": 1,
  "@mas-chat/sandbox-compute": 1,
  "@mas-chat/runtime-openai": 2,
  "@mas-chat/runtime-gemini": 2,
  "@mas-chat/backends": 3,
  "@mas-chat/application": 4,
  "@mas-chat/daemon-core": 4,
  "@mas-chat/daemon": 5,
  "@mas-chat/cli": 5,
  "@mas-chat/web": 5,
};

const PROVIDER_SDKS = new Set(["openai", "@google/genai"]);

async function loadWorkspaceManifests(): Promise<
  Array<{ dir: string; manifest: WorkspacePackageManifest }>
> {
  const results: Array<{ dir: string; manifest: WorkspacePackageManifest }> = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = path.join(REPO_ROOT, group);
    const entries = await readdir(groupDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(groupDir, entry.name, "package.json");
      const raw = await readFile(pkgPath, "utf8");
      results.push({
        dir: `${group}/${entry.name}`,
        manifest: JSON.parse(raw) as WorkspacePackageManifest,
      });
    }
  }
  return results;
}

describe("Repository Package Layer DAG (`docs/architecture-diagrams.md` §1)", () => {
  it("enforces strict one-way layer dependencies, Layer 0 zero-dependency purity, and vendor SDK isolation", async () => {
    const workspaces = await loadWorkspaceManifests();
    expect(workspaces.length).toBeGreaterThanOrEqual(10);

    for (const { dir, manifest } of workspaces) {
      const sourceRank = PACKAGE_LAYER_RANK[manifest.name];
      expect(
        sourceRank,
        `Unregistered workspace package '${manifest.name}' (${dir}): register its layer in architecture-dag.test.ts and docs/architecture-diagrams.md`,
      ).toBeDefined();

      const runtimeDeps = Object.keys(manifest.dependencies ?? {});

      // Rule 1: @mas-chat/protocol must have zero runtime dependencies.
      if (manifest.name === "@mas-chat/protocol") {
        expect(runtimeDeps).toEqual([]);
      }

      // Rule 2: Vendor SDKs (`openai`, `@google/genai`) are isolated exclusively to their own Layer 2 runtime package.
      for (const sdk of PROVIDER_SDKS) {
        if (manifest.name === "@mas-chat/runtime-openai" && sdk === "openai") {
          continue;
        }
        if (
          manifest.name === "@mas-chat/runtime-gemini" &&
          sdk === "@google/genai"
        ) {
          continue;
        }
        expect(
          runtimeDeps,
          `${manifest.name} (${dir}) must not depend directly on provider SDK '${sdk}'`,
        ).not.toContain(sdk);
      }

      // Rule 3: Layer 2 runtimes must only depend on @mas-chat/protocol (never on web-tools, memory, storage, or config).
      if (
        manifest.name === "@mas-chat/runtime-openai" ||
        manifest.name === "@mas-chat/runtime-gemini"
      ) {
        const internalDeps = runtimeDeps.filter((d) =>
          d.startsWith("@mas-chat/"),
        );
        expect(internalDeps).toEqual(["@mas-chat/protocol"]);
      }

      // Rule 4: All @mas-chat/* runtime dependencies must point strictly to a lower layer rank.
      for (const dep of runtimeDeps) {
        if (!dep.startsWith("@mas-chat/")) continue;
        const targetRank = PACKAGE_LAYER_RANK[dep];
        expect(
          targetRank,
          `Unknown internal dependency '${dep}' in ${manifest.name}`,
        ).toBeDefined();
        expect(
          targetRank!,
          `Layer violation: ${manifest.name} (layer ${sourceRank}) cannot depend on ${dep} (layer ${targetRank})`,
        ).toBeLessThan(sourceRank!);
      }
    }
  });
});
