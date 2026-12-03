import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isArrowFunction,
  isAsExpression,
  isBinaryExpression,
  isCallExpression,
  isClassDeclaration,
  isConstructorDeclaration,
  isDefaultClause,
  isExportDeclaration,
  isExportKeyword,
  isExportSpecifier,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isNamedExports,
  isNamedImports,
  isNamespaceExport,
  isNamespaceImport,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isRegularExpressionLiteral,
  isSetAccessorDeclaration,
  isStringLiteral,
  isSwitchStatement,
  isTypeAliasDeclaration,
  isTypeNode,
  isVariableStatement,
  SyntaxKind,
  type NoSubstitutionTemplateLiteral,
  type Node,
  type SourceFile,
  type StringLiteral,
} from "typescript/unstable/ast";
import { API, type Snapshot } from "typescript/unstable/sync";
import { afterAll, describe, expect, it } from "vitest";

interface WorkspacePackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  name: string;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

interface WorkspaceTsConfig {
  compilerOptions?: {
    exactOptionalPropertyTypes?: boolean;
    lib?: string[];
    noEmit?: boolean;
    noFallthroughCasesInSwitch?: boolean;
    noImplicitOverride?: boolean;
    noImplicitReturns?: boolean;
    noUncheckedIndexedAccess?: boolean;
    noUnusedLocals?: boolean;
    noUnusedParameters?: boolean;
    strict?: boolean;
  };
  exclude?: string[];
  extends?: string;
  include?: string[];
}

interface SourceFileSnapshot {
  absPath: string;
  content: string;
  isTest: boolean;
  relPath: string;
}

interface WorkspaceSnapshot {
  allSourceFiles: SourceFileSnapshot[];
  dir: string;
  manifest: WorkspacePackageManifest;
  pkgAbsDir: string;
  prodFiles: SourceFileSnapshot[];
  srcAbsDir: string;
  tsconfig: WorkspaceTsConfig;
  tsconfigTest: WorkspaceTsConfig;
}

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

/**
 * Authoritative layer rank corresponding to Diagram 1 in `docs/architecture-diagrams.md`.
 * Dependencies and static imports may only point strictly downward (`targetRank < sourceRank`).
 *
 * Governance rule for this file:
 * AST gates may ONLY reference (1) package-level topology (`PACKAGE_LAYER_RANK`),
 * (2) `tsconfig` compiler flags, or (3) fixed JS / Node / Web / Effect standard-library
 * primitives. Never encode domain function/class/property names, deleted-file tombstones,
 * or field count floors here.
 */
const PACKAGE_LAYER_RANK: Readonly<Record<string, number>> = {
  "@mas-chat/protocol": 0,
  "@mas-chat/config": 0.5,
  "@mas-chat/loopback": 1,
  "@mas-chat/web-tools": 1,
  "@mas-chat/memory": 1,
  "@mas-chat/storage": 1,
  "@mas-chat/sandbox-compute": 1,
  "@mas-chat/runtime-openai": 2,
  "@mas-chat/runtime-gemini": 2,
  "@mas-chat/backends": 3,
  "@mas-chat/daemon-core": 4,
  "@mas-chat/daemon": 5,
  "@mas-chat/cli": 5,
  "@mas-chat/web": 5,
};

const PROVIDER_SDKS = new Set(["openai", "@google/genai"]);
const FORBIDDEN_THIN_CLIENT_DEPS = new Set([
  "@mas-chat/daemon-core",
  "@mas-chat/backends",
  "@mas-chat/runtime-openai",
  "@mas-chat/runtime-gemini",
]);

const withFileTypesOption = { withFileTypes: true } as const;

const virtualFiles = new Map<string, string>();
let tsApi: API | undefined;
let workspaceAstSnapshot: Snapshot | undefined;
const parsedSourceFileCache = new Map<string, SourceFile>();
let syntheticSeq = 0;

function ensureTsApi(): API {
  if (!tsApi) {
    tsApi = new API({
      cwd: REPO_ROOT,
      fs: {
        fileExists: (f) => (virtualFiles.has(f) ? true : undefined),
        readFile: (f) =>
          virtualFiles.has(f) ? (virtualFiles.get(f) ?? "") : undefined,
      },
    });
  }
  return tsApi;
}

afterAll(() => {
  workspaceAstSnapshot?.dispose();
  workspaceAstSnapshot = undefined;
  parsedSourceFileCache.clear();
  virtualFiles.clear();
  tsApi?.close();
  tsApi = undefined;
});

function isStringLiteralLikeNode(
  node: Node,
): node is StringLiteral | NoSubstitutionTemplateLiteral {
  return isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node);
}

function parseSourceFile(source: string, absOrVirtualName: string): SourceFile {
  const cached = parsedSourceFileCache.get(absOrVirtualName);
  if (cached && cached.text === source) {
    return cached;
  }
  const api = ensureTsApi();
  const virtualPath = path.isAbsolute(absOrVirtualName)
    ? absOrVirtualName
    : path.join(REPO_ROOT, `__synthetic_${++syntheticSeq}_${absOrVirtualName}`);
  virtualFiles.set(virtualPath, source);
  const snap = api.updateSnapshot({ openFiles: [virtualPath] });
  try {
    const proj = snap.getDefaultProjectForFile(virtualPath);
    const sf = proj?.program.getSourceFile(virtualPath);
    if (!sf) {
      throw new Error(`TS 7 AST server failed to parse '${virtualPath}'`);
    }
    if (path.isAbsolute(absOrVirtualName)) {
      parsedSourceFileCache.set(absOrVirtualName, sf);
    }
    return sf;
  } finally {
    snap.dispose();
    virtualFiles.delete(virtualPath);
  }
}

function primeWorkspaceSourceFiles(files: readonly SourceFileSnapshot[]): void {
  const missing = files.filter((f) => !parsedSourceFileCache.has(f.absPath));
  if (missing.length === 0) return;
  const api = ensureTsApi();
  for (const f of missing) {
    virtualFiles.set(f.absPath, f.content);
  }
  workspaceAstSnapshot?.dispose();
  workspaceAstSnapshot = api.updateSnapshot({
    openFiles: missing.map((f) => f.absPath),
  });
  for (const f of missing) {
    const proj = workspaceAstSnapshot.getDefaultProjectForFile(f.absPath);
    const sf = proj?.program.getSourceFile(f.absPath);
    if (sf) {
      parsedSourceFileCache.set(f.absPath, sf);
    }
    virtualFiles.delete(f.absPath);
  }
}

function extractModuleSpecifiers(source: string, fileName = "module.ts"): string[] {
  const sf = parseSourceFile(source, fileName);
  const specifiers: string[] = [];

  const visit = (node: Node): void => {
    if (
      (isImportDeclaration(node) || isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      isStringLiteralLikeNode(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      isCallExpression(node) &&
      node.expression.kind === SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      isStringLiteralLikeNode(node.arguments[0]!)
    ) {
      specifiers.push(node.arguments[0]!.text);
    }
    node.forEachChild(visit);
  };
  sf.forEachChild(visit);
  return specifiers;
}

function normalizeBarePackageName(specifier: string): string | undefined {
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("node:")
  ) {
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

function isImmediatelyInvokedFunction(node: Node): boolean {
  let parent: Node | undefined = node.parent;
  while (parent && isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  return Boolean(
    parent &&
      isCallExpression(parent) &&
      parent.expression.pos <= node.pos &&
      parent.expression.end >= node.end,
  );
}

function isPerInvocationScopeBoundary(node: Node): boolean {
  if (
    isFunctionDeclaration(node) ||
    isMethodDeclaration(node) ||
    isConstructorDeclaration(node) ||
    isGetAccessorDeclaration(node) ||
    isSetAccessorDeclaration(node)
  ) {
    return true;
  }
  if (isFunctionExpression(node) || isArrowFunction(node)) {
    return !isImmediatelyInvokedFunction(node);
  }
  return false;
}

/**
 * TypeScript 7 AST scanner detecting module-scope or static `/.../g` / `/.../y` RegExp
 * singletons (including nested object/array literals, static class fields, destructuring
 * defaults, IIFEs, and multiline `RegExp(...)` constructor calls).
 */
function findModuleScopeStatefulRegexes(
  source: string,
  fileName = "module.ts",
): Array<{ line: number; literal: string }> {
  const sf = parseSourceFile(source, fileName);
  const findings: Array<{ line: number; literal: string }> = [];

  const recordHit = (node: Node): void => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    findings.push({
      line: lc.line + 1,
      literal: node.getText(sf).replace(/\s+/g, " ").trim(),
    });
  };

  const visit = (node: Node, insidePerCallScope: boolean): void => {
    const nextScope =
      insidePerCallScope || isPerInvocationScopeBoundary(node);

    if (!nextScope) {
      if (isRegularExpressionLiteral(node)) {
        const text = node.getText(sf);
        const lastSlash = text.lastIndexOf("/");
        const flags = lastSlash >= 0 ? text.slice(lastSlash + 1) : "";
        if (flags.includes("g") || flags.includes("y")) {
          recordHit(node);
        }
      } else if (
        (isNewExpression(node) || isCallExpression(node)) &&
        ((isIdentifier(node.expression) &&
          node.expression.text === "RegExp") ||
          (isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "RegExp")) &&
        node.arguments &&
        node.arguments.length >= 2
      ) {
        const flagArg = node.arguments[1]!;
        if (
          isStringLiteralLikeNode(flagArg) &&
          (flagArg.text.includes("g") || flagArg.text.includes("y"))
        ) {
          recordHit(node);
        }
      }
    }

    node.forEachChild((child) => visit(child, nextScope));
  };

  sf.forEachChild((child) => visit(child, false));
  return findings;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function collectTsFiles(dirAbs: string): Promise<SourceFileSnapshot[]> {
  if (!(await pathExists(dirAbs))) return [];
  const collected: SourceFileSnapshot[] = [];
  const entries = await readdir(dirAbs, withFileTypesOption);
  for (const entry of entries) {
    const entryAbs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      collected.push(...(await collectTsFiles(entryAbs)));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".ts")) {
      continue;
    }
    const content = await readFile(entryAbs, "utf8");
    collected.push({
      absPath: entryAbs,
      content,
      isTest: entry.name.endsWith(".test.ts"),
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
      const entries = await readdir(groupDir, withFileTypesOption);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const pkgAbsDir = path.join(groupDir, entry.name);
        const srcAbsDir = path.join(pkgAbsDir, "src");
        const testAbsDir = path.join(pkgAbsDir, "test");
        const [rawPkg, rawTsConfig, rawTsConfigTest, srcFiles, testFiles] =
          await Promise.all([
            readFile(path.join(pkgAbsDir, "package.json"), "utf8"),
            readFile(path.join(pkgAbsDir, "tsconfig.json"), "utf8"),
            readFile(path.join(pkgAbsDir, "tsconfig.test.json"), "utf8"),
            collectTsFiles(srcAbsDir),
            collectTsFiles(testAbsDir),
          ]);
        const allSourceFiles = [
          ...srcFiles,
          ...testFiles.map((f) => ({ ...f, isTest: true })),
        ];
        snapshots.push({
          allSourceFiles,
          dir: `${group}/${entry.name}`,
          manifest: JSON.parse(rawPkg) as WorkspacePackageManifest,
          pkgAbsDir,
          prodFiles: srcFiles.filter((f) => !f.isTest),
          srcAbsDir,
          tsconfig: JSON.parse(rawTsConfig) as WorkspaceTsConfig,
          tsconfigTest: JSON.parse(rawTsConfigTest) as WorkspaceTsConfig,
        });
      }
    }
    return snapshots;
  })();
  return cachedSnapshotsPromise;
}

/**
 * forbids any NEW item outside `allowedLegacy`, while freely permitting deletions
 * without forcing lockstep edits during destructive refactors.
 */
function assertNoNewViolations(
  label: string,
  actual: readonly string[],
  allowedLegacy: ReadonlySet<string>,
): void {
  const newViolations = [...new Set(actual)]
    .filter((v) => !allowedLegacy.has(v))
    .sort();
  expect(
    newViolations,
    `${label} — NEW violation(s) forbidden by structural architecture gate`,
  ).toEqual([]);
}

describe("Repository Structural & Runtime-Primitive Architecture Gates (`docs/architecture-diagrams.md` §1, Gates 1–8)", () => {
  it("Gate 1: enforces manifest layer DAG, vendor SDK isolation, sole @mas-chat/storage custody, @mas-chat/loopback & @mas-chat/backends purity, and thin-client kernel isolation", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    expect(workspaces.length).toBeGreaterThanOrEqual(13);

    for (const { dir, manifest } of workspaces) {
      const sourceRank = PACKAGE_LAYER_RANK[manifest.name];
      expect(
        sourceRank,
        `Unregistered workspace package '${manifest.name}' (${dir}): register its layer in architecture-dag.test.ts and docs/architecture-diagrams.md`,
      ).toBeDefined();

      const runtimeDeps = Object.keys(manifest.dependencies ?? {});
      if (manifest.name === "@mas-chat/protocol") {
        expect(
          runtimeDeps,
          "@mas-chat/protocol may depend solely on the zero-subdependency 'effect' standard library",
        ).toEqual(["effect"]);
      }
      if (manifest.name === "@mas-chat/loopback") {
        expect(
          runtimeDeps.filter((d) => d !== "effect").sort(),
          "@mas-chat/loopback must remain zero-SQLite and zero-SDK (depending only on @mas-chat/config, @mas-chat/protocol, and effect)",
        ).toEqual(["@mas-chat/config", "@mas-chat/protocol"]);
      }
      if (
        manifest.name === "@mas-chat/runtime-openai" ||
        manifest.name === "@mas-chat/runtime-gemini"
      ) {
        expect(runtimeDeps.filter((d) => d.startsWith("@mas-chat/"))).toEqual([
          "@mas-chat/protocol",
        ]);
      }
      if (manifest.name === "@mas-chat/backends") {
        expect(
          runtimeDeps.filter((d) => d.startsWith("@mas-chat/")).sort(),
          "@mas-chat/backends must remain a pure transport registry (zero storage/memory/web-tools dependencies)",
        ).toEqual([
          "@mas-chat/config",
          "@mas-chat/protocol",
          "@mas-chat/runtime-gemini",
          "@mas-chat/runtime-openai",
        ]);
      }
      if (manifest.name === "@mas-chat/daemon") {
        expect(
          runtimeDeps,
          "@mas-chat/daemon must not depend directly on '@mas-chat/memory' (access via DaemonKernel)",
        ).not.toContain("@mas-chat/memory");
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
          expect(
            deps,
            `${manifest.name} (${dir} ${fieldName}) must not depend on '${sdk}'`,
          ).not.toContain(sdk);
        }
        if (
          manifest.name !== "@mas-chat/daemon-core" &&
          manifest.name !== "@mas-chat/storage"
        ) {
          expect(
            deps,
            `Only @mas-chat/daemon-core may depend on '@mas-chat/storage' (${manifest.name} ${fieldName})`,
          ).not.toContain("@mas-chat/storage");
        }
        if (manifest.name === "@mas-chat/daemon") {
          expect(deps).not.toContain("@mas-chat/runtime-openai");
          expect(deps).not.toContain("@mas-chat/runtime-gemini");
        }
        if (
          manifest.name === "@mas-chat/cli" ||
          manifest.name === "@mas-chat/web"
        ) {
          for (const forbidden of FORBIDDEN_THIN_CLIENT_DEPS) {
            expect(
              deps,
              `Thin client ${manifest.name} (${fieldName}) must not depend on '${forbidden}'`,
            ).not.toContain(forbidden);
          }
        }
        for (const dep of deps) {
          if (!dep.startsWith("@mas-chat/")) continue;
          const targetRank = PACKAGE_LAYER_RANK[dep];
          expect(
            targetRank,
            `Unknown internal dependency '${dep}' in ${manifest.name} (${fieldName})`,
          ).toBeDefined();
          expect(
            targetRank!,
            `Layer violation in ${fieldName}: ${manifest.name} (layer ${sourceRank}) -> ${dep} (layer ${targetRank})`,
          ).toBeLessThan(sourceRank!);
        }
      }
    }
  });

  it("Gate 2: enforces import containment, single node:sqlite custody (@mas-chat/storage), narrow cross-package barrels, and untyped web public/*.js ban", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.allSourceFiles));

    const sqliteViolations: string[] = [];

    for (const {
      allSourceFiles,
      dir,
      manifest,
      pkgAbsDir,
      prodFiles,
      srcAbsDir,
      tsconfig,
    } of workspaces) {
      const sourceRank = PACKAGE_LAYER_RANK[manifest.name]!;
      expect(
        tsconfig.exclude ?? [],
        `${dir}/tsconfig.json must exclude 'src/**/*.test.ts'`,
      ).toContain("src/**/*.test.ts");

      const declaredDeps = new Set([
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]);

      for (const file of allSourceFiles) {
        for (const specifier of extractModuleSpecifiers(file.content, file.absPath)) {
          expect(
            specifier.startsWith("/"),
            `Absolute import '${specifier}' forbidden in ${file.relPath}`,
          ).toBe(false);

          if (specifier === "node:sqlite" && !file.isTest && manifest.name !== "@mas-chat/storage") {
            sqliteViolations.push(`${file.relPath}: forbidden 'node:sqlite' outside @mas-chat/storage`);
          }

          if (specifier.startsWith(".")) {
            expect(
              specifier.includes("/dist/") || specifier.startsWith("../dist/"),
              `Reverse '../dist/' import '${specifier}' forbidden in ${file.relPath}`,
            ).toBe(false);
            const resolved = path.resolve(path.dirname(file.absPath), specifier);
            const boundaryDir = file.isTest ? pkgAbsDir : srcAbsDir;
            const insideBoundary =
              resolved === boundaryDir ||
              resolved.startsWith(`${boundaryDir}${path.sep}`);
            expect(
              insideBoundary,
              `Cross-package relative import escape '${specifier}' in ${file.relPath}`,
            ).toBe(true);
            continue;
          }

          expect(
            specifier.endsWith(".ts"),
            `Unexported node_modules TypeScript source import '${specifier}' forbidden in ${file.relPath}`,
          ).toBe(false);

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
            expect(
              targetRank,
              `Unknown workspace import '${pkgName}' in ${file.relPath}`,
            ).toBeDefined();
            if (pkgName !== manifest.name) {
              expect(
                targetRank!,
                `Source import layer violation in ${file.relPath}: ${manifest.name} (layer ${sourceRank}) -> ${pkgName} (layer ${targetRank})`,
              ).toBeLessThan(sourceRank);
              expect(
                declaredDeps.has(pkgName),
                `Undeclared workspace import '${pkgName}' in ${file.relPath} (must be declared in ${dir}/package.json)`,
              ).toBe(true);
            }
            if (
              !file.isTest &&
              (manifest.name === "@mas-chat/runtime-openai" ||
                manifest.name === "@mas-chat/runtime-gemini")
            ) {
              expect(
                pkgName,
                `Layer 2 runtime ${file.relPath} may only import '@mas-chat/protocol'`,
              ).toBe("@mas-chat/protocol");
            }
          }
        }
      }

      // Ensure prodFiles are parsed once for cross-package barrel graph analysis below
      void prodFiles;
    }

    expect(
      sqliteViolations,
      "Gate 2 violation: only @mas-chat/storage may import node:sqlite",
    ).toEqual([]);

    // Cross-package barrel graph: forbid `import * as`, forbid new `export * from`, forbid new cross-package re-exports, and forbid new unconsumed Layer 1–4 barrel value exports
    const crossPkgReexports: string[] = [];
    const wildcardNamespaceImports: string[] = [];
    const wildcardBarrelExports: string[] = [];
    const importedByDownstream = new Map<string, Set<string>>();
    const recordConsumed = (targetPkg: string, sym: string): void => {
      let set = importedByDownstream.get(targetPkg);
      if (!set) {
        set = new Set<string>();
        importedByDownstream.set(targetPkg, set);
      }
      set.add(sym);
    };

    for (const w of workspaces) {
      for (const file of w.prodFiles) {
        const sf = parseSourceFile(file.content, file.absPath);
        const importedFromOtherPkgLocals = new Map<string, string>();
        sf.forEachChild((top) => {
          if (
            isImportDeclaration(top) &&
            top.moduleSpecifier &&
            isStringLiteralLikeNode(top.moduleSpecifier)
          ) {
            const spec = top.moduleSpecifier.text;
            if (!spec.startsWith("@mas-chat/")) return;
            const targetPkg = spec.split("/").slice(0, 2).join("/");
            if (targetPkg === w.manifest.name) return;
            const clause = top.importClause;
            if (!clause) return;
            if (clause.name) {
              recordConsumed(targetPkg, "default");
              importedFromOtherPkgLocals.set(clause.name.text, targetPkg);
            }
            if (clause.namedBindings) {
              if (isNamespaceImport(clause.namedBindings)) {
                wildcardNamespaceImports.push(`${file.relPath}->${targetPkg}`);
              } else if (isNamedImports(clause.namedBindings)) {
                for (const el of clause.namedBindings.elements) {
                  if (isImportSpecifier(el)) {
                    recordConsumed(
                      targetPkg,
                      el.propertyName ? el.propertyName.text : el.name.text,
                    );
                    importedFromOtherPkgLocals.set(el.name.text, targetPkg);
                  }
                }
              }
            }
          } else if (isExportDeclaration(top)) {
            if (
              top.moduleSpecifier &&
              isStringLiteralLikeNode(top.moduleSpecifier)
            ) {
              const spec = top.moduleSpecifier.text;
              if (spec.startsWith("@mas-chat/")) {
                if (file.relPath === `${w.dir}/src/index.ts`) {
                  crossPkgReexports.push(`${file.relPath}->${spec}`);
                }
              } else if (
                (!top.exportClause || isNamespaceExport(top.exportClause)) &&
                file.relPath === `${w.dir}/src/index.ts` &&
                w.manifest.name !== "@mas-chat/protocol" &&
                w.manifest.name !== "@mas-chat/config"
              ) {
                wildcardBarrelExports.push(`${file.relPath}:export * from '${spec}'`);
              }
            } else if (
              file.relPath === `${w.dir}/src/index.ts` &&
              top.exportClause &&
              isNamedExports(top.exportClause)
            ) {
              for (const el of top.exportClause.elements) {
                if (!isExportSpecifier(el)) continue;
                const localId = el.propertyName ? el.propertyName.text : el.name.text;
                const foreignPkg = importedFromOtherPkgLocals.get(localId);
                if (foreignPkg) {
                  crossPkgReexports.push(`${file.relPath}->${foreignPkg}`);
                }
              }
            }
          }
        });
      }
    }

    expect(
      wildcardNamespaceImports,
      "Gate 2 violation: wildcard 'import * as' over internal @mas-chat/* packages is forbidden (import explicit symbols)",
    ).toEqual([]);

    assertNoNewViolations(
      "Gate 2 (forbid new 'export * from' in Layer 1–4 src/index.ts barrels)",
      wildcardBarrelExports,
      new Set([
        "packages/loopback/src/index.ts:export * from './discovery.js'",
        "packages/loopback/src/index.ts:export * from './perimeter.js'",
        "packages/loopback/src/index.ts:export * from './proxy.js'",
      ]),
    );

    assertNoNewViolations(
      "Gate 2 (forbid new cross-package pass-through re-exports)",
      crossPkgReexports,
      new Set([
        "packages/backends/src/index.ts->@mas-chat/config",
        "packages/config/src/index.ts->@mas-chat/protocol",
      ]),
    );

    const layer1to4Packages = new Set([
      "@mas-chat/loopback",
      "@mas-chat/web-tools",
      "@mas-chat/memory",
      "@mas-chat/storage",
      "@mas-chat/sandbox-compute",
      "@mas-chat/runtime-openai",
      "@mas-chat/runtime-gemini",
      "@mas-chat/backends",
      "@mas-chat/daemon-core",
    ]);
    const deadBarrelExportHits: string[] = [];
    for (const w of workspaces) {
      if (!layer1to4Packages.has(w.manifest.name)) continue;
      const idx = w.prodFiles.find((f) => f.relPath === `${w.dir}/src/index.ts`);
      if (!idx) continue;
      const sf = parseSourceFile(idx.content, idx.absPath);
      const used = importedByDownstream.get(w.manifest.name) ?? new Set<string>();
      sf.forEachChild((top) => {
        if (isExportDeclaration(top)) {
          if (top.isTypeOnly) return;
          if (top.exportClause && isNamedExports(top.exportClause)) {
            for (const el of top.exportClause.elements) {
              if (!isExportSpecifier(el) || el.isTypeOnly) continue;
              if (!used.has(el.name.text)) {
                deadBarrelExportHits.push(`${w.manifest.name}:${el.name.text}`);
              }
            }
          }
        } else if (
          (isFunctionDeclaration(top) || isClassDeclaration(top)) &&
          top.modifiers?.some(isExportKeyword) &&
          top.name &&
          !used.has(top.name.text)
        ) {
          deadBarrelExportHits.push(`${w.manifest.name}:${top.name.text}`);
        } else if (
          isVariableStatement(top) &&
          top.modifiers?.some(isExportKeyword)
        ) {
          for (const decl of top.declarationList.declarations) {
            if (isIdentifier(decl.name) && !used.has(decl.name.text)) {
              deadBarrelExportHits.push(`${w.manifest.name}:${decl.name.text}`);
            }
          }
        }
      });
    }

    assertNoNewViolations(
      "Gate 2 (forbid new unconsumed Glass-Box barrel value exports in Layer 1–4)",
      deadBarrelExportHits,
      new Set<string>([
        "@mas-chat/backends:resolveAmbientProvider",
        ...[
          "INBOX_CATEGORIES",
          "MAX_BOARD_BYTES",
          "MAX_BOARD_LINES",
          "MAX_INBOX_NOTE_CHARS",
          "MAX_MEMORY_INDEX_BYTES",
          "MAX_MEMORY_INDEX_LINES",
          "MAX_MEMORY_INDEX_LINE_CHARS",
          "MAX_RETAINED_BOARD_REVISIONS",
          "MAX_TOPIC_SUMMARY_CHARS",
          "MEMORY_ERROR_CODES",
          "MEMORY_SEARCH_SCOPES",
          "MEMORY_TOOL_SPECS",
          "MemoryParseCache",
          "MemorySandboxError",
          "TOPIC_KINDS",
          "boardToolDefinition",
          "boardToolOperations",
          "buildBoardDeltaFromDocs",
          "countLines",
          "createMemorySnapshotBackup",
          "extractMarkdownHeadings",
          "extractRelatedEntityRefs",
          "formatInboxNoteMarkdown",
          "memoryToolDefinition",
          "memoryToolOperations",
          "mergeParsedBoardThreeWay",
          "normalizeNewlines",
          "parseBoardMarkdown",
          "parseInboxNoteDocument",
          "parseTopicDocument",
          "parseTopicDocumentLenient",
          "resolveMemoryFileTarget",
          "restoreMemorySnapshotBackup",
          "sanitizeNoteSlug",
          "serializeBoardDocument",
          "slugifyBoardHeading",
          "validateBoardCapacity",
          "validateNeutralMemoryIndex",
          "writeTextAtomically",
          "writeTextExclusiveNew",
        ].map((s) => `@mas-chat/memory:${s}`),
        ...[
          "DEFAULT_GEMINI_IDLE_TIMEOUT_MS",
          "DEFAULT_MAX_LOCAL_TOOL_ROUNDS",
          "ForegroundInteractionNotResumableError",
          "GeminiAssembler",
          "GeminiIdleTimeoutError",
          "GeminiProtocolError",
          "GeminiProviderAdapter",
          "GeminiProviderError",
          "GeminiRunError",
          "GoogleInteractionsTransport",
          "buildGeminiContents",
          "buildGeminiRequest",
          "countGeminiVisibleChars",
          "createGoogleInteractionsTransport",
          "geminiFailure",
          "geminiTaskFailure",
          "requestFromSnapshot",
          "restoreGeminiBaseInput",
          "snapshotGeminiRequest",
          "stepText",
        ].map((s) => `@mas-chat/runtime-gemini:${s}`),
        ...[
          "DEFAULT_MAX_LOCAL_TOOL_ROUNDS",
          "ForegroundResponseNotAttachableError",
          "ForegroundResponseNotCancellableError",
          "ForegroundResponseNotResumableError",
          "OpenAIProviderAdapter",
          "OpenAIResponsesTransport",
          "OpenAIWarmWebSocketPool",
          "ResponseIdentityError",
          "ResponseSequenceError",
          "ResponseStreamError",
          "StreamEndedWithoutTerminalError",
          "WebSocketHandshakeError",
          "acceptCancellation",
          "buildOpenAIInput",
          "buildStatelessResponseRequest",
          "categoryForOpenAIErrorCode",
          "countVisibleMessageChars",
          "createResponseProjection",
          "derivePromptCacheKey",
          "extractFunctionCalls",
          "inspectOpenAIModels",
          "openAIErrorRecord",
          "parseToolArguments",
          "partialItemsFromProjection",
          "reduceResponseEvent",
          "renderOpenAIHistoryAtWatermark",
          "requestFromSnapshot",
          "resolveResponsesWebSocketUrl",
          "restoreOpenAIState",
          "serializeOpenAIState",
          "snapshotRunConfiguration",
        ].map((s) => `@mas-chat/runtime-openai:${s}`),
        ...[
          "FRAME_ROLLOVER_REASONS",
          "FRICTION_EVENT_KINDS",
          "InvalidSessionIdError",
          "JournalCorruptionError",
          "SAFE_ID",
          "SCHEMA_VERSION_V5",
          "SESSION_STATE_ERROR_CODES",
          "acquirePidSafeFileLockEffect",
          "assertSafeId",
          "ensureV5DataDirectoryFormat",
          "isProcessAlive",
          "isValidRunConfig",
          "parseInflight",
          "parseJournal",
          "writeJsonAtomically",
        ].map((s) => `@mas-chat/storage:${s}`),
        ...[
          "WEB_TOOL_SPECS",
          "WEB_TOOL_TIMEOUT_MS",
          "bakaTsukiToolDefinition",
          "createPinnedLookup",
          "downloadPage",
          "isPrivateAddress",
          "publicAddress",
          "readWebToolDefinition",
          "resolveWebToolDefinitions",
          "resolveWebToolOperations",
        ].map((s) => `@mas-chat/web-tools:${s}`),
      ]),
    );

    // Web client TS purity: only the 9-line FOUC guard `theme-init.js` may live as raw JS in `apps/web/public/`.
    const webPublicEntries = await readdir(
      path.join(REPO_ROOT, "apps/web/public"),
    );
    const rawPublicJs = webPublicEntries.filter((f) => f.endsWith(".js"));
    expect(rawPublicJs).toEqual(["theme-init.js"]);
  });

  it("Gate 3: enforces zero Node-only globals in browser/Layer-0 modules and default-pure Effect imports in @mas-chat/protocol", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    const protocolPkg = workspaces.find(
      (w) => w.manifest.name === "@mas-chat/protocol",
    );
    const webPkg = workspaces.find((w) => w.manifest.name === "@mas-chat/web");
    expect(protocolPkg).toBeDefined();
    expect(webPkg).toBeDefined();

    // Discover every apps/web module reachable from browser entrypoints (`apps/web/src/client/**`)
    const webByAbs = new Map(webPkg!.prodFiles.map((f) => [f.absPath, f]));
    const browserReachableWebAbs = new Set<string>();
    const queue = webPkg!.prodFiles
      .filter((f) => f.relPath.startsWith("apps/web/src/client/"))
      .map((f) => f.absPath);
    while (queue.length > 0) {
      const curAbs = queue.pop()!;
      if (browserReachableWebAbs.has(curAbs)) continue;
      const curFile = webByAbs.get(curAbs);
      if (!curFile) continue;
      browserReachableWebAbs.add(curAbs);
      for (const spec of extractModuleSpecifiers(curFile.content, curFile.absPath)) {
        if (!spec.startsWith(".")) continue;
        const targetAbs = path.resolve(
          path.dirname(curFile.absPath),
          spec.replace(/\.js$/, ".ts"),
        );
        if (!browserReachableWebAbs.has(targetAbs) && webByAbs.has(targetAbs)) {
          queue.push(targetAbs);
        }
      }
    }
    const browserTargetFiles = [
      ...protocolPkg!.prodFiles,
      ...webPkg!.prodFiles.filter((f) => browserReachableWebAbs.has(f.absPath)),
    ];

    const forbiddenNodeGlobals = new Set([
      "Buffer",
      "process",
      "setImmediate",
      "__dirname",
      "__filename",
    ]);
    const nodeGlobalViolations: string[] = [];

    primeWorkspaceSourceFiles(browserTargetFiles);
    for (const file of browserTargetFiles) {
      for (const spec of extractModuleSpecifiers(file.content, file.absPath)) {
        if (spec.startsWith("node:")) {
          nodeGlobalViolations.push(`${file.relPath}: forbidden '${spec}' import`);
        }
      }
      const sf = parseSourceFile(file.content, file.absPath);
      const visit = (node: Node): void => {
        if (isTypeNode(node) || isTypeAliasDeclaration(node) || isInterfaceDeclaration(node)) {
          return;
        }
        if (isIdentifier(node) && forbiddenNodeGlobals.has(node.text)) {
          const parent = node.parent;
          const isPropertyName =
            (isPropertyAccessExpression(parent) && parent.name === node) ||
            (isPropertyAssignment(parent) && parent.name === node);
          if (!isPropertyName) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            nodeGlobalViolations.push(
              `${file.relPath}:${lc.line + 1}: forbidden Node-only global '${node.text}'`,
            );
          }
        }
        node.forEachChild(visit);
      };
      sf.forEachChild(visit);
    }

    expect(
      nodeGlobalViolations,
      "Browser-executed modules (@mas-chat/protocol & apps/web client bundle) must never reference Node-only globals (use standard Web APIs like TextEncoder/TextDecoder)",
    ).toEqual([]);

    // Layer 0 (@mas-chat/protocol) pure-by-default Separation of Concerns:
    // Runtime value imports of stateful Effect concurrency primitives are barred in new protocol modules
    // (freely allowing legacy channel/schedule modules to be deleted without breaking this gate).
    const forbiddenStatefulEffectSymbols = new Set([
      "Fiber",
      "FiberSet",
      "FiberHandle",
      "Queue",
      "Deferred",
      "Scope",
      "PubSub",
      "SubscriptionRef",
      "SynchronizedRef",
      "Semaphore",
      "PartitionedSemaphore",
      "FiberMap",
      "ManagedRuntime",
      "RcRef",
      "RcMap",
      "Pool",
    ]);

    const scanPureProtocolRuntimeImports = (source: string, fileName: string): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      sf.forEachChild((top) => {
        if (
          isImportDeclaration(top) &&
          top.importClause?.phaseModifier !== SyntaxKind.TypeKeyword &&
          top.moduleSpecifier &&
          isStringLiteralLikeNode(top.moduleSpecifier) &&
          (top.moduleSpecifier.text === "effect" ||
            top.moduleSpecifier.text.startsWith("effect/"))
        ) {
          const spec = top.moduleSpecifier.text;
          const tail = spec.startsWith("effect/") ? spec.slice("effect/".length) : "";
          if (forbiddenStatefulEffectSymbols.has(tail)) {
            hits.push(`impure_effect_import:${tail}`);
          }
          if (
            top.importClause?.namedBindings &&
            isNamedImports(top.importClause.namedBindings)
          ) {
            for (const el of top.importClause.namedBindings.elements) {
              if (isImportSpecifier(el) && !el.isTypeOnly) {
                const orig = el.propertyName ? el.propertyName.text : el.name.text;
                if (forbiddenStatefulEffectSymbols.has(orig)) {
                  hits.push(`impure_effect_import:${orig}`);
                }
              }
            }
          }
        }
      });
      return hits;
    };

    expect(
      scanPureProtocolRuntimeImports(
        'import { Data, Deferred, type Scope } from "effect";\nimport type { PubSub } from "effect";\nimport * as Queue from "effect/Queue";',
        "synthetic-gate3-protocol.ts",
      ),
    ).toEqual([
      "impure_effect_import:Deferred",
      "impure_effect_import:Queue",
    ]);

    const socViolations: string[] = [];
    for (const file of protocolPkg!.prodFiles) {
      for (const hit of scanPureProtocolRuntimeImports(file.content, file.absPath)) {
        socViolations.push(`${file.relPath}:${hit}`);
      }
    }
    assertNoNewViolations(
      "Gate 3 (pure-by-default @mas-chat/protocol modules must not add runtime Fiber/Queue/Deferred/Scope/PubSub imports)",
      socViolations,
      new Set([
        "packages/protocol/src/agent-events.ts:impure_effect_import:Scope",
        "packages/protocol/src/schedules.ts:impure_effect_import:Deferred",
        "packages/protocol/src/schedules.ts:impure_effect_import:Scope",
        "packages/protocol/src/turn-channel.ts:impure_effect_import:Deferred",
        "packages/protocol/src/turn-channel.ts:impure_effect_import:Scope",
      ]),
    );

    // Pure Layer 0 modules must never invoke ambient wall-clock or PRNG globals (`Date.now()`, zero-arg `new Date()`, `Math.random()`, `randomUUID()`).
    const scanAmbientImpureCalls = (source: string, fileName: string): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const lineOf = (n: Node): number =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

      const isGlobalNamed = (expr: Node, target: string): boolean =>
        (isIdentifier(expr) && expr.text === target) ||
        (isPropertyAccessExpression(expr) &&
          isIdentifier(expr.expression) &&
          expr.expression.text === "globalThis" &&
          expr.name.text === target);

      const visit = (node: Node): void => {
        if (isTypeNode(node) || isTypeAliasDeclaration(node) || isInterfaceDeclaration(node)) {
          return;
        }
        if (isNewExpression(node) && isGlobalNamed(node.expression, "Date")) {
          if (!node.arguments || node.arguments.length === 0) {
            hits.push(`L${lineOf(node)}: forbidden ambient 'new Date()'`);
          }
        } else if (isCallExpression(node)) {
          const callee = node.expression;
          if (
            isPropertyAccessExpression(callee) &&
            isGlobalNamed(callee.expression, "Date") &&
            callee.name.text === "now"
          ) {
            hits.push(`L${lineOf(node)}: forbidden ambient 'Date.now()'`);
          } else if (
            isPropertyAccessExpression(callee) &&
            isGlobalNamed(callee.expression, "Math") &&
            callee.name.text === "random"
          ) {
            hits.push(`L${lineOf(node)}: forbidden ambient 'Math.random()'`);
          } else if (
            (isIdentifier(callee) && callee.text === "randomUUID") ||
            (isPropertyAccessExpression(callee) && callee.name.text === "randomUUID")
          ) {
            hits.push(`L${lineOf(node)}: forbidden ambient 'randomUUID()'`);
          }
        }
        node.forEachChild(visit);
      };
      sf.forEachChild(visit);
      return hits;
    };

    expect(
      scanAmbientImpureCalls(
        [
          "const a = Date.now();",
          "const b = new Date();",
          "const c = Math.random();",
          "const d = crypto.randomUUID();",
          "const ok = new Date(1700000000000).toISOString();",
        ].join("\n"),
        "synthetic-gate3-impure.ts",
      ),
    ).toHaveLength(4);

    const protocolImpureHits: string[] = [];
    for (const file of protocolPkg!.prodFiles) {
      for (const hit of scanAmbientImpureCalls(file.content, file.absPath)) {
        protocolImpureHits.push(`${file.relPath}:${hit}`);
      }
    }
    expect(
      protocolImpureHits,
      "Gate 3 violation: pure @mas-chat/protocol modules must not invoke ambient Date.now(), zero-arg new Date(), Math.random(), or randomUUID()",
    ).toEqual([]);
  });

  it("Gate 4: enforces zero module-scope stateful /g or /y RegExp singletons across all production TS files", async () => {
    expect(
      findModuleScopeStatefulRegexes(
        [
          "const TOP = /alpha/g;",
          "const MAP = { nested: /beta/y };",
          "class S { static FIELD = /gamma/gi; run() { return /safe/g; } }",
          "const IIFE = (() => /delta/g)();",
          'const CTOR = new RegExp(\n  "eps",\n  "gm",\n);',
          "function ok() { const local = /zeta/g; return local; }",
        ].join("\n"),
      ).map((h) => h.line),
    ).toEqual([1, 2, 3, 4, 5]);

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));
    const violations: string[] = [];

    for (const { prodFiles } of workspaces) {
      for (const file of prodFiles) {
        for (const hit of findModuleScopeStatefulRegexes(
          file.content,
          file.absPath,
        )) {
          violations.push(`${file.relPath}:${hit.line}: ${hit.literal}`);
        }
      }
    }

    expect(
      violations,
      "Module-scope stateful /g or /y RegExp instances are forbidden (construct inside function scope)",
    ).toEqual([]);
  });

  it("Gate 5: enforces root compiler strictness flags, 100% per-package isolated tsconfig.test.json coverage, and DOM lib isolation", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    const rootPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as WorkspacePackageManifest;
    const baseTsConfig = JSON.parse(
      await readFile(path.join(REPO_ROOT, "tsconfig.base.json"), "utf8"),
    ) as WorkspaceTsConfig;

    expect(baseTsConfig.compilerOptions?.strict).toBe(true);
    expect(baseTsConfig.compilerOptions?.noUnusedLocals).toBe(true);
    expect(baseTsConfig.compilerOptions?.noUnusedParameters).toBe(true);
    expect(baseTsConfig.compilerOptions?.noImplicitOverride).toBe(true);
    expect(baseTsConfig.compilerOptions?.noImplicitReturns).toBe(true);
    expect(baseTsConfig.compilerOptions?.noFallthroughCasesInSwitch).toBe(true);
    expect(baseTsConfig.compilerOptions?.noUncheckedIndexedAccess).toBe(true);
    expect(baseTsConfig.compilerOptions?.exactOptionalPropertyTypes).toBe(true);

    expect(rootPkg.scripts?.typecheck ?? "").toContain("typecheck:test");

    const requiredStrictFlags = [
      "strict",
      "noUnusedLocals",
      "noUnusedParameters",
      "noImplicitOverride",
      "noImplicitReturns",
      "noFallthroughCasesInSwitch",
      "noUncheckedIndexedAccess",
      "exactOptionalPropertyTypes",
    ] as const;

    for (const { dir, manifest, tsconfig, tsconfigTest } of workspaces) {
      expect(
        tsconfig.extends,
        `${dir}/tsconfig.json must inherit strict compiler flags from '../../tsconfig.base.json'`,
      ).toBe("../../tsconfig.base.json");
      expect(tsconfigTest.extends).toBe("./tsconfig.json");
      for (const flag of requiredStrictFlags) {
        expect(
          tsconfig.compilerOptions?.[flag],
          `${dir}/tsconfig.json must never disable '${flag}'`,
        ).not.toBe(false);
        expect(
          tsconfigTest.compilerOptions?.[flag],
          `${dir}/tsconfig.test.json must never disable '${flag}'`,
        ).not.toBe(false);
      }
      expect(tsconfigTest.compilerOptions?.noEmit).toBe(true);
      expect(tsconfigTest.include ?? []).toContain("src/**/*.ts");
      expect(
        (tsconfigTest.exclude ?? []).some((p) => p.includes(".test.ts")),
        `${dir}/tsconfig.test.json must NOT exclude '*.test.ts'`,
      ).toBe(false);
      expect(
        manifest.scripts?.["typecheck:test"],
        `${dir}/package.json must define 'typecheck:test'`,
      ).toBe("tsc -p tsconfig.test.json --noEmit");

      if (manifest.name !== "@mas-chat/web") {
        const libs = [
          ...(tsconfig.compilerOptions?.lib ?? []),
          ...(tsconfigTest.compilerOptions?.lib ?? []),
        ].map((l) => l.toUpperCase());
        expect(
          libs.includes("DOM"),
          `Non-web package ${manifest.name} (${dir}) must remain isolated from browser DOM lib`,
        ).toBe(false);
      }
    }

    // Type-soundness ratchet: zero `as any` globally in production, and zero NEW files introducing `as unknown as` double assertions (use Effect.Schema / Schema.optionalKey instead).
    const unwrapExprParens = (node: Node): Node => {
      let cur = node;
      while (isParenthesizedExpression(cur)) {
        cur = cur.expression;
      }
      return cur;
    };

    const scanUnsafeTypeAssertions = (
      source: string,
      fileName: string,
    ): { asAnyLines: number[]; hasDoubleUnknownAssertion: boolean } => {
      const sf = parseSourceFile(source, fileName);
      const asAnyLines: number[] = [];
      let hasDoubleUnknownAssertion = false;

      const visit = (node: Node): void => {
        if (isTypeAliasDeclaration(node) || isInterfaceDeclaration(node)) {
          return;
        }
        if (isAsExpression(node)) {
          if (node.type.kind === SyntaxKind.AnyKeyword) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            asAnyLines.push(lc.line + 1);
          }
          const inner = unwrapExprParens(node.expression);
          if (
            isAsExpression(inner) &&
            inner.type.kind === SyntaxKind.UnknownKeyword
          ) {
            hasDoubleUnknownAssertion = true;
          }
        }
        node.forEachChild(visit);
      };
      sf.forEachChild(visit);
      return { asAnyLines, hasDoubleUnknownAssertion };
    };

    expect(
      scanUnsafeTypeAssertions(
        [
          "const bad1 = x as any;",
          "const bad2 = (y as unknown) as string;",
          "const ok = z as const;",
        ].join("\n"),
        "synthetic-gate5-casts.ts",
      ),
    ).toEqual({ asAnyLines: [1], hasDoubleUnknownAssertion: true });

    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));
    const asAnyViolations: string[] = [];
    const doubleAssertionFiles: string[] = [];
    for (const { prodFiles } of workspaces) {
      for (const file of prodFiles) {
        const res = scanUnsafeTypeAssertions(file.content, file.absPath);
        for (const line of res.asAnyLines) {
          asAnyViolations.push(`${file.relPath}:L${line}: forbidden 'as any'`);
        }
        if (res.hasDoubleUnknownAssertion) {
          doubleAssertionFiles.push(`${file.relPath}:double_assertion`);
        }
      }
    }
    expect(
      asAnyViolations,
      "Gate 5 violation: 'as any' type erasure is forbidden in production modules",
    ).toEqual([]);

    assertNoNewViolations(
      "Gate 5 (forbid new 'as unknown as' double assertions in production modules; decode via Effect.Schema / Schema.optionalKey instead)",
      doubleAssertionFiles,
      new Set([
        "apps/cli/src/commands/query-cmd.ts:double_assertion",
        "apps/cli/src/commands/thread-cmd.ts:double_assertion",
        "apps/web/src/client/app.ts:double_assertion",
        "apps/web/src/client/citations.ts:double_assertion",
        "apps/web/src/client/icons.ts:double_assertion",
        "apps/web/src/client/left-rail.ts:double_assertion",
        "apps/web/src/client/markdown.ts:double_assertion",
        "apps/web/src/client/process.ts:double_assertion",
        "apps/web/src/client/right-workbench.ts:double_assertion",
        "apps/web/src/workbench-client.ts:double_assertion",
        "apps/web/src/workbench-store.ts:double_assertion",
        "packages/daemon-core/src/agent-cell.ts:double_assertion",
        "packages/daemon-core/src/effect-kernel.ts:double_assertion",
        "packages/memory/src/board-store.ts:double_assertion",
        "packages/memory/src/board-tool-pack.ts:double_assertion",
        "packages/memory/src/memory-tool-pack.ts:double_assertion",
        "packages/protocol/src/agent-events.ts:double_assertion",
        "packages/protocol/src/entities.ts:double_assertion",
        "packages/protocol/src/schema.ts:double_assertion",
        "packages/protocol/src/usage.ts:double_assertion",
        "packages/runtime-gemini/src/request.ts:double_assertion",
        "packages/runtime-gemini/src/transport.ts:double_assertion",
        "packages/runtime-openai/src/backend.ts:double_assertion",
        "packages/runtime-openai/src/reducer.ts:double_assertion",
        "packages/runtime-openai/src/request.ts:double_assertion",
        "packages/runtime-openai/src/transport.ts:double_assertion",
        "packages/runtime-openai/src/ws-transport.ts:double_assertion",
        "packages/storage/src/parse-journal.ts:double_assertion",
        "packages/web-tools/src/snapshot-store.ts:double_assertion",
      ]),
    );
  });

  it("Gate 6: enforces anti-dual-stack Effect invariants (zero Effect.run* escapes outside Layer 2 SDK bridges, zero raw AbortController in server/kernel layers, and zero raw new Promise in protocol/storage/daemon-core)", async () => {
    const effectRunRunners = new Set([
      "runPromise",
      "runSync",
      "runFork",
      "runCallback",
      "runPromiseExit",
      "runSyncExit",
    ]);

    const scanAntiDualStack = (
      source: string,
      fileName: string,
      options: {
        readonly checkAbortController: boolean;
        readonly checkEffectRun: boolean;
        readonly checkNewPromise: boolean;
      },
    ): { hasManagedRuntimeMake: boolean; hits: string[] } => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const effectNamespaceAliases = new Set<string>(["Effect"]);
      const directEffectRunnerAliases = new Set<string>();
      const managedRuntimeAliases = new Set<string>(["ManagedRuntime"]);
      const directManagedRuntimeMakeAliases = new Set<string>();
      let hasManagedRuntimeMake = false;

      sf.forEachChild((top) => {
        if (
          isImportDeclaration(top) &&
          top.moduleSpecifier &&
          isStringLiteralLikeNode(top.moduleSpecifier)
        ) {
          const spec = top.moduleSpecifier.text;
          if (spec === "effect" || spec === "effect/Effect" || spec === "effect/ManagedRuntime") {
            const bindings = top.importClause?.namedBindings;
            if (spec === "effect/Effect" && bindings && isNamespaceImport(bindings)) {
              effectNamespaceAliases.add(bindings.name.text);
            } else if (spec === "effect/ManagedRuntime" && bindings && isNamespaceImport(bindings)) {
              managedRuntimeAliases.add(bindings.name.text);
            } else if (bindings && isNamedImports(bindings)) {
              for (const el of bindings.elements) {
                if (!isImportSpecifier(el)) continue;
                const orig = el.propertyName ? el.propertyName.text : el.name.text;
                const local = el.name.text;
                if (spec === "effect" && orig === "Effect") {
                  effectNamespaceAliases.add(local);
                }
                if (spec === "effect" && orig === "ManagedRuntime") {
                  managedRuntimeAliases.add(local);
                }
                if (spec !== "effect/ManagedRuntime" && effectRunRunners.has(orig)) {
                  directEffectRunnerAliases.add(local);
                }
                if (spec === "effect/ManagedRuntime" && orig === "make") {
                  directManagedRuntimeMakeAliases.add(local);
                }
              }
            }
          }
        }
      });

      const lineOf = (n: Node): number =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

      const visit = (node: Node): void => {
        if (isTypeNode(node) || isTypeAliasDeclaration(node) || isInterfaceDeclaration(node)) {
          return;
        }
        if (options.checkEffectRun) {
          if (
            isPropertyAccessExpression(node) &&
            isIdentifier(node.expression) &&
            effectNamespaceAliases.has(node.expression.text) &&
            effectRunRunners.has(node.name.text)
          ) {
            hits.push(
              `L${lineOf(node)}: forbidden '${node.expression.text}.${node.name.text}' escape`,
            );
          } else if (
            isCallExpression(node) &&
            isIdentifier(node.expression) &&
            directEffectRunnerAliases.has(node.expression.text)
          ) {
            hits.push(
              `L${lineOf(node)}: forbidden direct '${node.expression.text}(...)' escape`,
            );
          }
        }
        if (
          isCallExpression(node) &&
          ((isPropertyAccessExpression(node.expression) &&
            isIdentifier(node.expression.expression) &&
            managedRuntimeAliases.has(node.expression.expression.text) &&
            node.expression.name.text === "make") ||
            (isIdentifier(node.expression) &&
              directManagedRuntimeMakeAliases.has(node.expression.text)))
        ) {
          hasManagedRuntimeMake = true;
        }
        if (options.checkAbortController && isNewExpression(node)) {
          const expr = node.expression;
          const isAbortCtor =
            (isIdentifier(expr) && expr.text === "AbortController") ||
            (isPropertyAccessExpression(expr) &&
              expr.name.text === "AbortController");
          if (isAbortCtor) {
            hits.push(`L${lineOf(node)}: forbidden 'new AbortController()'`);
          }
        }
        if (options.checkNewPromise && isNewExpression(node)) {
          const expr = node.expression;
          const isPromiseCtor =
            (isIdentifier(expr) && expr.text === "Promise") ||
            (isPropertyAccessExpression(expr) && expr.name.text === "Promise");
          if (isPromiseCtor) {
            hits.push(
              `L${lineOf(node)}: forbidden raw 'new Promise(...)' waiter (use Deferred/Queue/Semaphore)`,
            );
          }
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return { hasManagedRuntimeMake, hits };
    };

    const syntheticGate6 = scanAntiDualStack(
      [
        'import { Effect, Effect as E, ManagedRuntime } from "effect";',
        'import { runPromise as rp } from "effect/Effect";',
        "const a = Effect.runPromise(Effect.void);",
        "const a2 = rp(Effect.void);",
        "const b = passRef(E.runSync);",
        "const c = new AbortController();",
        "const d = new Promise((r) => r(1));",
        "const rt = ManagedRuntime.make({} as never);",
        "const ok = runtime.runPromise(Effect.void);",
      ].join("\n"),
      "synthetic-gate6.ts",
      {
        checkEffectRun: true,
        checkAbortController: true,
        checkNewPromise: true,
      },
    );
    expect(syntheticGate6.hits).toHaveLength(5);
    expect(syntheticGate6.hasManagedRuntimeMake).toBe(true);

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));
    const violations: string[] = [];
    const managedRuntimeEscapes: string[] = [];

    const sanctionedSdkRunPackages = new Set([
      "@mas-chat/runtime-openai",
      "@mas-chat/runtime-gemini",
    ]);
    const clientUiPackages = new Set(["@mas-chat/cli", "@mas-chat/web"]);
    const sanctionedManagedRuntimePackages = new Set([
      "@mas-chat/daemon",
      "@mas-chat/cli",
      "@mas-chat/web",
    ]);
    const strictZeroRawPromisePackages = new Set([
      "@mas-chat/protocol",
      "@mas-chat/storage",
      "@mas-chat/daemon-core",
    ]);

    for (const { manifest, prodFiles } of workspaces) {
      const checkEffectRun =
        !sanctionedSdkRunPackages.has(manifest.name) &&
        !clientUiPackages.has(manifest.name);
      const checkAbortController = !clientUiPackages.has(manifest.name);
      const checkNewPromise = strictZeroRawPromisePackages.has(manifest.name);
      const forbidManagedRuntimeMake = !sanctionedManagedRuntimePackages.has(
        manifest.name,
      );

      for (const file of prodFiles) {
        const scanned = scanAntiDualStack(file.content, file.absPath, {
          checkEffectRun,
          checkAbortController,
          checkNewPromise,
        });
        for (const hit of scanned.hits) {
          violations.push(`${file.relPath}:${hit}`);
        }
        if (forbidManagedRuntimeMake && scanned.hasManagedRuntimeMake) {
          managedRuntimeEscapes.push(`${file.relPath}:managed_runtime_make`);
        }
      }
    }

    expect(
      violations,
      "Anti-dual-stack Gate 6 violation: use ManagedRuntime at Layer 5, Scope/Deferred/Queue/Semaphore for concurrency, and never spawn raw AbortController or Effect.run* in Layers 0, 1, 3, 4, or apps/daemon",
    ).toEqual([]);

    assertNoNewViolations(
      "Gate 6 (forbid new ManagedRuntime.make(...) escapes outside Layer 5 apps/{daemon,cli,web})",
      managedRuntimeEscapes,
      new Set([
        "packages/daemon-core/src/effect-kernel.ts:managed_runtime_make",
        "packages/loopback/src/discovery.ts:managed_runtime_make",
        "packages/loopback/src/proxy.ts:managed_runtime_make",
        "packages/storage/src/file-lock.ts:managed_runtime_make",
        "packages/storage/src/run-journal-store.ts:managed_runtime_make",
      ]),
    );
  });

  it("Gate 7: enforces exhaustive pattern matching (Match.tagsExhaustive / $match) over Data.TaggedEnum _tag discriminants without ad-hoc if/else or switch(_tag) chains", async () => {
    const equalityKinds = new Set([
      SyntaxKind.EqualsEqualsEqualsToken,
      SyntaxKind.ExclamationEqualsEqualsToken,
      SyntaxKind.EqualsEqualsToken,
      SyntaxKind.ExclamationEqualsToken,
    ]);

    const unwrapParens = (node: Node): Node => {
      let cur = node;
      while (isParenthesizedExpression(cur)) {
        cur = cur.expression;
      }
      return cur;
    };

    const isTagPropertyAccess = (node: Node): boolean => {
      const unwrapped = unwrapParens(node);
      return (
        isPropertyAccessExpression(unwrapped) && unwrapped.name.text === "_tag"
      );
    };

    const scanNonExhaustiveTagDispatch = (
      source: string,
      fileName: string,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const lineOf = (n: Node): number =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

      const visit = (node: Node): void => {
        if (
          isTypeNode(node) ||
          isTypeAliasDeclaration(node) ||
          isInterfaceDeclaration(node)
        ) {
          return;
        }
        if (
          isBinaryExpression(node) &&
          equalityKinds.has(node.operatorToken.kind) &&
          (isTagPropertyAccess(node.left) || isTagPropertyAccess(node.right))
        ) {
          hits.push(
            `L${lineOf(node)}: forbidden ad-hoc '_tag' comparison '${node.getText(sf).replace(/\s+/g, " ").trim()}' (use Match.tagsExhaustive or TaggedEnum.$match / $is)`,
          );
        } else if (
          isSwitchStatement(node) &&
          isTagPropertyAccess(node.expression)
        ) {
          const hasDefault = node.caseBlock.clauses.some(isDefaultClause);
          hits.push(
            `L${lineOf(node)}: forbidden 'switch (${node.expression.getText(sf)})'${hasDefault ? " with default branch" : ""} (use Match.tagsExhaustive)`,
          );
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    expect(
      scanNonExhaustiveTagDispatch(
        [
          'if (cmd._tag === "Submit") {}',
          'const x = ("Idle" !== (state._tag)) ? 1 : 0;',
          'switch (ev._tag) { case "A": break; default: break; }',
          "const ok1 = Match.value(cmd).pipe(Match.tagsExhaustive({ Submit: () => 1 }));",
          "const ok2 = `reason=${reason._tag}`;",
        ].join("\n"),
        "synthetic-gate7.ts",
      ),
    ).toHaveLength(3);

    const workspaces = await loadWorkspaceSnapshots();
    const targetFiles = workspaces
      .filter((w) => w.manifest.name !== "@mas-chat/web")
      .flatMap((w) => w.prodFiles);

    primeWorkspaceSourceFiles(targetFiles);
    const violations: string[] = [];
    for (const file of targetFiles) {
      for (const hit of scanNonExhaustiveTagDispatch(
        file.content,
        file.absPath,
      )) {
        violations.push(`${file.relPath}:${hit}`);
      }
    }

    expect(
      violations,
      "Gate 7 violation: dispatch Data.TaggedEnum ADTs via Match.tagsExhaustive / $match instead of cascading _tag comparisons or switch(_tag)",
    ).toEqual([]);
  });

  it("Gate 8: enforces virtualized Effect Clock + Schedule sovereignty (zero raw setTimeout / setInterval across Layer 0–4, apps/daemon, and apps/cli outside SleepWakeMonitor)", async () => {
    const rawTimerNames = new Set(["setTimeout", "setInterval"]);
    const globalReceivers = new Set(["globalThis", "global", "window", "self"]);

    const scanRawWallClockTimers = (
      source: string,
      fileName: string,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const lineOf = (n: Node): number =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

      const visit = (node: Node): void => {
        if (
          isTypeNode(node) ||
          isTypeAliasDeclaration(node) ||
          isInterfaceDeclaration(node)
        ) {
          return;
        }
        if (isPropertyAccessExpression(node) && rawTimerNames.has(node.name.text)) {
          if (
            isIdentifier(node.expression) &&
            globalReceivers.has(node.expression.text)
          ) {
            hits.push(
              `L${lineOf(node)}: forbidden raw '${node.expression.text}.${node.name.text}' (use Effect.sleep / Schedule + Clock)`,
            );
          }
          node.expression.forEachChild(visit);
          return;
        }
        if (isIdentifier(node) && rawTimerNames.has(node.text)) {
          const parent = node.parent;
          const isPropName =
            (isPropertyAccessExpression(parent) && parent.name === node) ||
            (isPropertyAssignment(parent) && parent.name === node);
          if (!isPropName) {
            hits.push(
              `L${lineOf(node)}: forbidden raw '${node.text}' (use Effect.sleep / Schedule + Clock)`,
            );
          }
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    expect(
      scanRawWallClockTimers(
        [
          "setTimeout(() => {}, 50);",
          "globalThis.setInterval(() => {}, 100);",
          "const leak = setTimeout;",
          'const safe = Effect.sleep("50 millis");',
        ].join("\n"),
        "synthetic-gate8.ts",
      ),
    ).toHaveLength(3);

    const sanctionedWallClockProbeFiles = new Set([
      "apps/daemon/src/sleep-monitor.ts",
    ]);

    const workspaces = await loadWorkspaceSnapshots();
    const targetFiles = workspaces
      .filter((w) => w.manifest.name !== "@mas-chat/web")
      .flatMap((w) => w.prodFiles)
      .filter((f) => !sanctionedWallClockProbeFiles.has(f.relPath));

    primeWorkspaceSourceFiles(targetFiles);
    const violations: string[] = [];
    for (const file of targetFiles) {
      for (const hit of scanRawWallClockTimers(file.content, file.absPath)) {
        violations.push(`${file.relPath}:${hit}`);
      }
    }

    expect(
      violations,
      "Gate 8 violation: raw setTimeout/setInterval forbidden in server, kernel, runtime, and CLI modules (exempting only SleepWakeMonitor)",
    ).toEqual([]);
  });
});
