import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface WorkspacePackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  name: string;
  peerDependencies?: Record<string, string>;
}

interface WorkspaceTsConfig {
  exclude?: string[];
}

interface ProdSourceFile {
  absPath: string;
  content: string;
  lineCount: number;
  relPath: string;
}

interface WorkspaceSnapshot {
  dir: string;
  manifest: WorkspacePackageManifest;
  prodFiles: ProdSourceFile[];
  srcAbsDir: string;
  tsconfig: WorkspaceTsConfig;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Authoritative layer rank corresponding to Diagram 1 in `docs/architecture-diagrams.md`.
 * Dependencies and static imports may only point strictly downward (`targetRank < sourceRank`).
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
const FORBIDDEN_PROTOCOL_TOOL_LITERALS = [
  "baka_tsuki",
  "read_web",
  "memory_note",
  "board_patch",
  "worker_spawn",
] as const;

const MAX_PROD_FILE_LINES = 500;

/**
 * Explicit Slice 5 deletion quarantine (`packages/application` is scheduled for `git rm` in Slice 5).
 * Self-expiring: every path listed here MUST exist on disk and exceed `MAX_PROD_FILE_LINES`.
 */
const SLICE_5_QUARANTINE_OVER_500 = new Set([
  "packages/application/src/session-service.ts",
]);

function countFileLines(raw: string): number {
  if (raw.length === 0) return 0;
  const trimmed = raw.endsWith("\r\n")
    ? raw.slice(0, -2)
    : raw.endsWith("\n")
      ? raw.slice(0, -1)
      : raw;
  return trimmed.split(/\r?\n/).length;
}

function extractStaticModuleSpecifiers(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of withoutComments.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function normalizeBarePackageName(specifier: string): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) {
    return undefined;
  }
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return parts[0];
}

function isDedicatedSdkOwner(pkgName: string, sdk: string): boolean {
  return (
    (pkgName === "@mas-chat/runtime-openai" && sdk === "openai") ||
    (pkgName === "@mas-chat/runtime-gemini" && sdk === "@google/genai")
  );
}

async function collectProdSourceFiles(dirAbs: string): Promise<ProdSourceFile[]> {
  const collected: ProdSourceFile[] = [];
  const entries = await readdir(dirAbs, { withFileTypes: true });
  for (const entry of entries) {
    const entryAbs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectProdSourceFiles(entryAbs)));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) {
      continue;
    }
    const content = await readFile(entryAbs, "utf8");
    collected.push({
      absPath: entryAbs,
      content,
      lineCount: countFileLines(content),
      relPath: path.relative(REPO_ROOT, entryAbs).split(path.sep).join("/"),
    });
  }
  return collected;
}

let cachedSnapshotsPromise: Promise<WorkspaceSnapshot[]> | undefined;

function loadWorkspaceSnapshots(): Promise<WorkspaceSnapshot[]> {
  cachedSnapshotsPromise ??= (async () => {
    const snapshots: WorkspaceSnapshot[] = [];
    for (const group of ["packages", "apps"]) {
      const groupDir = path.join(REPO_ROOT, group);
      const entries = await readdir(groupDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const pkgAbsDir = path.join(groupDir, entry.name);
        const srcAbsDir = path.join(pkgAbsDir, "src");
        const [rawPkg, rawTsConfig, prodFiles] = await Promise.all([
          readFile(path.join(pkgAbsDir, "package.json"), "utf8"),
          readFile(path.join(pkgAbsDir, "tsconfig.json"), "utf8"),
          collectProdSourceFiles(srcAbsDir),
        ]);
        snapshots.push({
          dir: `${group}/${entry.name}`,
          manifest: JSON.parse(rawPkg) as WorkspacePackageManifest,
          prodFiles,
          srcAbsDir,
          tsconfig: JSON.parse(rawTsConfig) as WorkspaceTsConfig,
        });
      }
    }
    return snapshots;
  })();
  return cachedSnapshotsPromise;
}

describe("Repository Architecture Fitness Ratchet (`docs/architecture-diagrams.md` §1 & Pillar 7)", () => {
  it("Gate 1: enforces manifest layer DAG and vendor SDK isolation across dependencies, devDependencies, and peerDependencies", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    expect(workspaces.length).toBeGreaterThanOrEqual(10);

    for (const { dir, manifest } of workspaces) {
      const sourceRank = PACKAGE_LAYER_RANK[manifest.name];
      expect(
        sourceRank,
        `Unregistered workspace package '${manifest.name}' (${dir}): register its layer in architecture-dag.test.ts and docs/architecture-diagrams.md`,
      ).toBeDefined();

      const runtimeDeps = Object.keys(manifest.dependencies ?? {});
      if (manifest.name === "@mas-chat/protocol") {
        expect(runtimeDeps).toEqual([]);
      }
      if (manifest.name === "@mas-chat/runtime-openai" || manifest.name === "@mas-chat/runtime-gemini") {
        expect(runtimeDeps.filter((d) => d.startsWith("@mas-chat/"))).toEqual(["@mas-chat/protocol"]);
      }

      const depFields = [
        ["dependencies", manifest.dependencies ?? {}],
        ["devDependencies", manifest.devDependencies ?? {}],
        ["peerDependencies", manifest.peerDependencies ?? {}],
      ] as const;

      for (const [fieldName, depMap] of depFields) {
        const deps = Object.keys(depMap);
        for (const sdk of PROVIDER_SDKS) {
          if (isDedicatedSdkOwner(manifest.name, sdk)) continue;
          expect(deps, `${manifest.name} (${dir} ${fieldName}) must not depend on '${sdk}'`).not.toContain(sdk);
        }
        for (const dep of deps) {
          if (!dep.startsWith("@mas-chat/")) continue;
          const targetRank = PACKAGE_LAYER_RANK[dep];
          expect(targetRank, `Unknown internal dependency '${dep}' in ${manifest.name} (${fieldName})`).toBeDefined();
          expect(
            targetRank!,
            `Layer violation in ${fieldName}: ${manifest.name} (layer ${sourceRank}) -> ${dep} (layer ${targetRank})`,
          ).toBeLessThan(sourceRank!);
        }
      }
    }
  });

  it("Gate 2: enforces static production source import DAG, vendor SDK isolation, package-boundary containment, and tsconfig test exclusion", async () => {
    const workspaces = await loadWorkspaceSnapshots();

    for (const { dir, manifest, prodFiles, srcAbsDir, tsconfig } of workspaces) {
      const sourceRank = PACKAGE_LAYER_RANK[manifest.name]!;
      expect(
        tsconfig.exclude ?? [],
        `${dir}/tsconfig.json must exclude 'src/**/*.test.ts'`,
      ).toContain("src/**/*.test.ts");

      for (const file of prodFiles) {
        for (const specifier of extractStaticModuleSpecifiers(file.content)) {
          expect(specifier.startsWith("/"), `Absolute import '${specifier}' forbidden in ${file.relPath}`).toBe(false);

          if (specifier.startsWith(".")) {
            const resolved = path.resolve(path.dirname(file.absPath), specifier);
            const insideSrc = resolved === srcAbsDir || resolved.startsWith(`${srcAbsDir}${path.sep}`);
            expect(insideSrc, `Relative import escape '${specifier}' in ${file.relPath}`).toBe(true);
            continue;
          }

          const pkgName = normalizeBarePackageName(specifier);
          if (!pkgName) continue;

          if (PROVIDER_SDKS.has(pkgName)) {
            expect(
              isDedicatedSdkOwner(manifest.name, pkgName),
              `Vendor SDK '${pkgName}' imported outside dedicated Layer 2 runtime in ${file.relPath}`,
            ).toBe(true);
          }

          if (pkgName.startsWith("@mas-chat/")) {
            const targetRank = PACKAGE_LAYER_RANK[pkgName];
            expect(targetRank, `Unknown workspace import '${pkgName}' in ${file.relPath}`).toBeDefined();
            expect(
              targetRank!,
              `Source import layer violation in ${file.relPath}: ${manifest.name} (layer ${sourceRank}) -> ${pkgName} (layer ${targetRank})`,
            ).toBeLessThan(sourceRank);
            if (manifest.name === "@mas-chat/runtime-openai" || manifest.name === "@mas-chat/runtime-gemini") {
              expect(pkgName, `Layer 2 runtime ${file.relPath} may only import '@mas-chat/protocol'`).toBe("@mas-chat/protocol");
            }
          }
        }
      }
    }
  });

  it("Gate 3: enforces zero concrete local tool string hardcoding in Layer 0 (@mas-chat/protocol)", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    const protocolPkg = workspaces.find((w) => w.manifest.name === "@mas-chat/protocol");
    expect(protocolPkg).toBeDefined();

    const literalPattern = new RegExp(`["'\`](?:${FORBIDDEN_PROTOCOL_TOOL_LITERALS.join("|")})["'\`]`);
    const violations = protocolPkg!.prodFiles.flatMap((file) => {
      const match = literalPattern.exec(file.content);
      return match ? [`${file.relPath}: ${match[0]}`] : [];
    });
    expect(violations, "Layer 0 (@mas-chat/protocol) must remain free of concrete business tool names").toEqual([]);
  });

  it(`Gate 4: enforces MAX_PROD_FILE_LINES <= ${MAX_PROD_FILE_LINES} across all production files with self-expiring Slice 5 quarantine`, async () => {
    const workspaces = await loadWorkspaceSnapshots();
    const allProdFiles = workspaces.flatMap((w) => w.prodFiles);
    const byRelPath = new Map(allProdFiles.map((f) => [f.relPath, f]));

    for (const quarantinedPath of SLICE_5_QUARANTINE_OVER_500) {
      const found = byRelPath.get(quarantinedPath);
      expect(found, `Stale quarantine entry '${quarantinedPath}' missing on disk — remove it!`).toBeDefined();
      expect(
        found!.lineCount,
        `Quarantined file '${quarantinedPath}' (${found!.lineCount} lines) <= ${MAX_PROD_FILE_LINES} — remove it!`,
      ).toBeGreaterThan(MAX_PROD_FILE_LINES);
    }

    const oversized = allProdFiles
      .filter((f) => !SLICE_5_QUARANTINE_OVER_500.has(f.relPath) && f.lineCount > MAX_PROD_FILE_LINES)
      .map((f) => `${f.relPath} (${f.lineCount} lines)`);
    expect(oversized, `Production .ts files exceeding MAX_PROD_FILE_LINES (${MAX_PROD_FILE_LINES})`).toEqual([]);
  });
});
