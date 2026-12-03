import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isArrowFunction,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isCallSignatureDeclaration,
  isCaseClause,
  isClassDeclaration,
  isConstructSignatureDeclaration,
  isConstructorDeclaration,
  isConstructorTypeNode,
  isDefaultClause,
  isExportDeclaration,
  isExportKeyword,
  isExportSpecifier,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionTypeNode,
  isGetAccessorDeclaration,
  isIdentifier,
  isIfStatement,
  isImportDeclaration,
  isImportSpecifier,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isNamedExports,
  isNamedImports,
  isNamespaceExport,
  isNamespaceImport,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPrivateIdentifier,
  isPrivateKeyword,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isPublicKeyword,
  isQuestionToken,
  isReadonlyKeyword,
  isRegularExpressionLiteral,
  isReturnStatement,
  isSetAccessorDeclaration,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isSwitchStatement,
  isTemplateExpression,
  isTypeAliasDeclaration,
  isTypeLiteralNode,
  isTypeNode,
  isTypeReferenceNode,
  isVariableDeclaration,
  isVariableStatement,
  isVoidExpression,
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
const FORBIDDEN_PROTOCOL_TOOL_LITERALS = [
  "baka_tsuki",
  "read_web",
  "memory_note",
  "board_patch",
  "subagent",
  "worker_spawn",
] as const;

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
    parent && isCallExpression(parent) && parent.expression.pos <= node.pos && parent.expression.end >= node.end,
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

function assertShrinkOnlyBaseline(
  label: string,
  actual: readonly string[],
  baseline: ReadonlySet<string>,
): void {
  const actualSet = new Set(actual);
  const newViolations = [...actualSet].filter((v) => !baseline.has(v)).sort();
  const resolvedStale = [...baseline].filter((v) => !actualSet.has(v)).sort();
  expect(
    newViolations,
    `${label} — NEW violation(s) forbidden by architecture ratchet`,
  ).toEqual([]);
  expect(
    resolvedStale,
    `${label} — Baseline item(s) have been fixed! Remove them from the shrink-only baseline to lock the ratchet permanently`,
  ).toEqual([]);
}

describe("Repository Architecture Fitness Ratchets (`docs/architecture-diagrams.md` §1 & 13-Gate Enforcement)", () => {
  it("Gate 1: enforces manifest layer DAG, vendor SDK isolation, Layer 2/3 zero-storage purity, @mas-chat/loopback purity, and thin-client kernel isolation", async () => {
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
        if (manifest.name !== "@mas-chat/daemon-core") {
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

  it("Gate 2: enforces static & dynamic import containment across production + test TS files and forbids untyped web public/*.js", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.allSourceFiles));

    for (const {
      allSourceFiles,
      dir,
      manifest,
      pkgAbsDir,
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
    }

    // Web client TS purity: only the 9-line FOUC guard `theme-init.js` may live as raw JS in `apps/web/public/`.
    const webPublicEntries = await readdir(
      path.join(REPO_ROOT, "apps/web/public"),
    );
    const rawPublicJs = webPublicEntries.filter((f) => f.endsWith(".js"));
    expect(rawPublicJs).toEqual(["theme-init.js"]);
  });

  it("Gate 3: enforces zero concrete local tool string hardcoding and zero Node-only globals in Layer 0 (@mas-chat/protocol) & browser client modules", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    const protocolPkg = workspaces.find(
      (w) => w.manifest.name === "@mas-chat/protocol",
    );
    const webPkg = workspaces.find((w) => w.manifest.name === "@mas-chat/web");
    expect(protocolPkg).toBeDefined();
    expect(webPkg).toBeDefined();

    const literalPattern = new RegExp(
      `["'\`](?:${FORBIDDEN_PROTOCOL_TOOL_LITERALS.join("|")})["'\`]`,
    );
    const violations = protocolPkg!.prodFiles.flatMap((file) => {
      const match = literalPattern.exec(file.content);
      return match ? [`${file.relPath}: ${match[0]}`] : [];
    });
    expect(
      violations,
      "Layer 0 (@mas-chat/protocol) must remain free of concrete business tool names",
    ).toEqual([]);

    const browserSharedWebFiles = new Set([
      "apps/web/src/workbench-client.ts",
      "apps/web/src/workbench-store.ts",
      "apps/web/src/process-format.ts",
    ]);
    const browserTargetFiles = [
      ...protocolPkg!.prodFiles,
      ...webPkg!.prodFiles.filter(
        (f) =>
          f.relPath.startsWith("apps/web/src/client/") ||
          browserSharedWebFiles.has(f.relPath),
      ),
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
  });

  it("Gate 4: enforces zero module-scope stateful /g or /y RegExp singletons across all production TS files", async () => {
    // Self-verify AST detector catches top-level, nested-object, static-field, IIFE, and multiline RegExp singletons:
    expect(
      findModuleScopeStatefulRegexes(
        [
          "const TOP = /alpha/g;",
          "const MAP = { nested: /beta/y };",
          "class S { static FIELD = /gamma/gi; run() { return /safe/g; } }",
          'const IIFE = (() => /delta/g)();',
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
  });

  it("Gate 6: enforces anti-dual-stack Effect invariants (zero Effect.run* escapes outside Layer 2 SDK bridges, zero raw AbortController in server/kernel layers, zero raw new Promise in protocol/daemon-core, and retired legacy files deleted)", async () => {
    const effectRunRunners = new Set([
      "runPromise",
      "runSync",
      "runFork",
      "runCallback",
      "runPromiseExit",
      "runSyncExit",
    ]);

    const blanketErrorErasers = new Set([
      "catch",
      "catchAll",
      "match",
      "matchEffect",
      "orElseSucceed",
    ]);

    const scanAntiDualStack = (
      source: string,
      fileName: string,
      options: {
        readonly checkAbortController: boolean;
        readonly checkBlanketErrorErasure?: boolean;
        readonly checkEffectRun: boolean;
        readonly checkNewPromise: boolean;
      },
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const effectNamespaceAliases = new Set<string>(["Effect"]);
      const directEffectRunnerAliases = new Set<string>();
      const directBlanketEraserAliases = new Set<string>();

      sf.forEachChild((top) => {
        if (
          isImportDeclaration(top) &&
          top.moduleSpecifier &&
          isStringLiteralLikeNode(top.moduleSpecifier)
        ) {
          const spec = top.moduleSpecifier.text;
          if (spec === "effect" || spec === "effect/Effect") {
            const bindings = top.importClause?.namedBindings;
            if (spec === "effect/Effect" && bindings && isNamespaceImport(bindings)) {
              effectNamespaceAliases.add(bindings.name.text);
            } else if (bindings && isNamedImports(bindings)) {
              for (const el of bindings.elements) {
                if (!isImportSpecifier(el)) continue;
                const orig = el.propertyName ? el.propertyName.text : el.name.text;
                const local = el.name.text;
                if (spec === "effect" && orig === "Effect") {
                  effectNamespaceAliases.add(local);
                }
                if (effectRunRunners.has(orig)) {
                  directEffectRunnerAliases.add(local);
                }
                if (spec === "effect/Effect" && blanketErrorErasers.has(orig)) {
                  directBlanketEraserAliases.add(local);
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
          // Catch both `Effect.runPromise(...)` calls AND passed references like `foo(Effect.runPromise)`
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
        if (options.checkBlanketErrorErasure) {
          if (
            isPropertyAccessExpression(node) &&
            isIdentifier(node.expression) &&
            effectNamespaceAliases.has(node.expression.text) &&
            blanketErrorErasers.has(node.name.text)
          ) {
            hits.push(
              `L${lineOf(node)}: forbidden blanket '${node.expression.text}.${node.name.text}' error-channel erasure (use Effect.catchTag / catchIf / exit to preserve typed E, Interrupt, and Die)`,
            );
          } else if (
            isCallExpression(node) &&
            isIdentifier(node.expression) &&
            directBlanketEraserAliases.has(node.expression.text)
          ) {
            hits.push(
              `L${lineOf(node)}: forbidden direct '${node.expression.text}(...)' error-channel erasure`,
            );
          }
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    // Synthetic AST self-verification for Gate 6 (including Effect as E and aliased catchAll/runPromise):
    expect(
      scanAntiDualStack(
        [
          'import { Effect, Effect as E } from "effect";',
          'import { catchAll as swallowAll, runPromise as rp } from "effect/Effect";',
          "const a = Effect.runPromise(Effect.void);",
          "const a2 = rp(Effect.void);",
          "const b = passRef(E.runSync);",
          "const c = new AbortController();",
          "const d = new Promise((r) => r(1));",
          "const e = Effect.void.pipe(E.match({ onFailure: () => 0, onSuccess: () => 1 }));",
          "const f = Effect.void.pipe(Effect.catch(() => Effect.void));",
          "const g = swallowAll(Effect.void, () => Effect.void);",
          "const ok1 = runtime.runPromise(Effect.void);",
          "const ok2 = Effect.void.pipe(Effect.catchIf(() => true, () => Effect.void));",
        ].join("\n"),
        "synthetic-gate6.ts",
        {
          checkEffectRun: true,
          checkAbortController: true,
          checkNewPromise: true,
          checkBlanketErrorErasure: true,
        },
      ),
    ).toHaveLength(8);

    const retiredPaths = [
      "prompts/worker-executor.md",
      "packages/protocol/src/optics.ts",
      "packages/protocol/src/boundary.ts",
      "packages/protocol/src/tool-schema-gate.ts",
      "packages/protocol/src/sidecar.ts",
      "packages/protocol/src/turn-execution.ts",
      "packages/protocol/src/turn-driver.ts",
      "packages/protocol/src/turn-channel.ts",
      "packages/protocol/src/turn-state-machine.ts",
      "packages/memory/src/memory-index-db.ts",
      "packages/storage/src/journal-turn-engine.ts",
      "packages/storage/src/run-journal-store.ts",
      "packages/storage/src/migrate-v3-to-v4.ts",
      "packages/storage/src/metadata.ts",
      "packages/storage/src/repos/bots-epochs-repo.ts",
      "packages/storage/src/repos/jobs-repo.ts",
      "packages/storage/src/repos/signals-subscriptions-repo.ts",
      "packages/runtime-openai/src/projection.ts",
      "packages/runtime-openai/src/title.ts",
      "packages/runtime-openai/src/local-tool-runner.ts",
      "packages/runtime-openai/src/stream-consumer.ts",
      "packages/runtime-openai/src/turn-cancel.ts",
      "packages/runtime-gemini/src/title.ts",
      "packages/runtime-gemini/src/local-tool-runner.ts",
      "packages/runtime-gemini/src/stream-consumer.ts",
      "packages/runtime-gemini/src/turn-cancel.ts",
      "packages/daemon-core/src/keyed-mutex.ts",
      "packages/daemon-core/src/bot-supervisor.ts",
      "packages/daemon-core/src/worker-pool.ts",
      "packages/daemon-core/src/trigger-bus.ts",
      "packages/daemon-core/src/worker-tool.ts",
      "packages/daemon-core/src/dream-runner.ts",
      "packages/daemon-core/src/watchdog.ts",
      "apps/daemon/src/sse-sink.ts",
      "apps/daemon/src/routes/bot-routes.ts",
      "apps/daemon/src/routes/job-routes.ts",
      "apps/daemon/src/turn-projection.ts",
      "apps/daemon/src/api-smoke.ts",
      "apps/daemon/src/gemini-smoke.ts",
      "apps/cli/src/commands/bot-cmd.ts",
      "apps/cli/src/commands/job-cmd.ts",
      "apps/web/src/turn-envelope.ts",
      "apps/web/src/turn-envelope.test.ts",
    ];
    for (const rel of retiredPaths) {
      expect(
        await pathExists(path.join(REPO_ROOT, rel)),
        `Retired legacy file '${rel}' must remain physically deleted`,
      ).toBe(false);
    }

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));
    const violations: string[] = [];

    const sanctionedSdkRunPackages = new Set([
      "@mas-chat/runtime-openai",
      "@mas-chat/runtime-gemini",
    ]);
    const clientUiPackages = new Set(["@mas-chat/cli", "@mas-chat/web"]);
    const strictZeroRawPromisePackages = new Set([
      "@mas-chat/protocol",
      "@mas-chat/storage",
      "@mas-chat/daemon-core",
    ]);

    const strictFourChannelPackages = new Set([
      "@mas-chat/protocol",
      "@mas-chat/daemon-core",
    ]);
    const blanketErasureHits: string[] = [];

    for (const { manifest, prodFiles } of workspaces) {
      const checkEffectRun =
        !sanctionedSdkRunPackages.has(manifest.name) &&
        !clientUiPackages.has(manifest.name);
      const checkAbortController = !clientUiPackages.has(manifest.name);
      const checkNewPromise = strictZeroRawPromisePackages.has(manifest.name);
      const checkBlanketErrorErasure = strictFourChannelPackages.has(manifest.name);

      for (const file of prodFiles) {
        for (const hit of scanAntiDualStack(file.content, file.absPath, {
          checkEffectRun,
          checkAbortController,
          checkNewPromise,
        })) {
          violations.push(`${file.relPath}:${hit}`);
        }
        if (checkBlanketErrorErasure) {
          for (const hit of scanAntiDualStack(file.content, file.absPath, {
            checkEffectRun: false,
            checkAbortController: false,
            checkNewPromise: false,
            checkBlanketErrorErasure: true,
          })) {
            blanketErasureHits.push(`${file.relPath}:${hit.replace(/^L\d+:\s*/, "")}`);
          }
        }
      }
    }

    expect(
      violations,
      "Anti-dual-stack Gate 6 violation: use ManagedRuntime at Layer 5, Scope/Deferred/Queue/Semaphore for concurrency, and never spawn raw AbortController or Effect.run* in Layers 0, 1, 3, 4, or apps/daemon",
    ).toEqual([]);

    assertShrinkOnlyBaseline(
      "Gate 6b (zero blanket Effect.match/catch/catchAll/orElseSucceed error-channel erasure in protocol & daemon-core)",
      blanketErasureHits,
      new Set([
        "packages/daemon-core/src/agent-cell.ts:forbidden blanket 'Effect.catch' error-channel erasure (use Effect.catchTag / catchIf / exit to preserve typed E, Interrupt, and Die)",
        "packages/daemon-core/src/agent-cell.ts:forbidden blanket 'Effect.orElseSucceed' error-channel erasure (use Effect.catchTag / catchIf / exit to preserve typed E, Interrupt, and Die)",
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
      forbidDollarIs = false,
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
        } else if (
          forbidDollarIs &&
          isPropertyAccessExpression(node) &&
          node.name.text === "$is"
        ) {
          hits.push(
            `L${lineOf(node)}: forbidden partial '$is(...)' guard '${node.getText(sf)}' inside pure state-algebra module (use Match.tagsExhaustive)`,
          );
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    // Synthetic AST self-verification for Gate 7:
    expect(
      scanNonExhaustiveTagDispatch(
        [
          'if (cmd._tag === "Submit") {}',
          'const x = ("Idle" !== (state._tag)) ? 1 : 0;',
          'switch (ev._tag) { case "A": break; default: break; }',
          'if (!TrajectoryState.$is("Running")(t)) {}',
          "const ok1 = Match.value(cmd).pipe(Match.tagsExhaustive({ Submit: () => 1 }));",
          "const ok2 = `reason=${reason._tag}`;",
        ].join("\n"),
        "synthetic-gate7.ts",
        true,
      ),
    ).toHaveLength(4);

    const strictZeroDollarIsAlgebraFiles = new Set([
      "packages/protocol/src/thread-algebra.ts",
      "packages/protocol/src/thread-projections.ts",
    ]);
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
        strictZeroDollarIsAlgebraFiles.has(file.relPath),
      )) {
        violations.push(`${file.relPath}:${hit}`);
      }
    }

    const subtreeHasCallableSyntax = (n: Node): boolean => {
      if (
        isFunctionTypeNode(n) ||
        isMethodSignatureDeclaration(n) ||
        isCallSignatureDeclaration(n) ||
        isConstructSignatureDeclaration(n) ||
        isConstructorTypeNode(n)
      ) {
        return true;
      }
      let found = false;
      n.forEachChild((child) => {
        if (!found && subtreeHasCallableSyntax(child)) found = true;
      });
      return found;
    };

    const callableTypeNames = new Set<string>(["Function"]);
    for (const file of targetFiles) {
      if (!file.relPath.startsWith("packages/protocol/src/")) continue;
      const sf = parseSourceFile(file.content, file.absPath);
      const collectDecls = (node: Node): void => {
        if (
          (isTypeAliasDeclaration(node) || isInterfaceDeclaration(node)) &&
          subtreeHasCallableSyntax(node)
        ) {
          callableTypeNames.add(node.name.text);
        }
        node.forEachChild(collectDecls);
      };
      sf.forEachChild(collectDecls);
    }

    const scanPureDataAlgebraAst = (
      source: string,
      fileName: string,
      forbiddenRefs: ReadonlySet<string> = callableTypeNames,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const lineOf = (n: Node): number =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

      const visit = (node: Node): void => {
        if (isMethodSignatureDeclaration(node)) {
          const mName = isIdentifier(node.name) ? node.name.text : "<method>";
          hits.push(
            `L${lineOf(node)}: forbidden method signature '${mName}()' inside pure-data state algebra`,
          );
          return;
        }
        if (
          isFunctionTypeNode(node) ||
          isCallSignatureDeclaration(node) ||
          isConstructSignatureDeclaration(node) ||
          isConstructorTypeNode(node)
        ) {
          hits.push(
            `L${lineOf(node)}: forbidden function/closure/callable type inside pure-data state algebra`,
          );
          return;
        }
        if (isTypeReferenceNode(node)) {
          const refName = isIdentifier(node.typeName)
            ? node.typeName.text
            : node.typeName.right.text;
          if (forbiddenRefs.has(refName)) {
            hits.push(
              `L${lineOf(node)}: forbidden reference to callable type '${refName}' inside pure-data state algebra`,
            );
          }
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    expect(
      scanPureDataAlgebraAst(
        [
          "export type BadPlan = { readonly apply: (x: number) => number };",
          "type HiddenFnAlias = () => void;",
          "export interface BadMethodIface { run(): void; }",
          "export type BadCallSig = { (x: number): void };",
          "export type BadCtor = new () => object;",
          "export type BadImportedRef = { readonly cb: ImportedHook };",
          "export function badReduce(state: object, fmt: (x: number) => string) { return fmt(1); }",
          "export const badArrow = (cb: () => void) => cb();",
          "export const BadTagged = Data.taggedEnum<{ V: { readonly fn: () => void } }>();",
          "export function pureReduce(state: object, item: { readonly id: string }) { return item; }",
        ].join("\n"),
        "synthetic-gate7-pure-data.ts",
        new Set(["Function", "ImportedHook"]),
      ),
    ).toHaveLength(9);

    const pureAlgebraPaths = [
      "packages/protocol/src/thread-algebra.ts",
      "packages/protocol/src/agent-events.ts",
      "packages/protocol/src/thread-projections.ts",
    ] as const;
    for (const relPath of pureAlgebraPaths) {
      const target = targetFiles.find((f) => f.relPath === relPath);
      expect(target, `${relPath} must exist in @mas-chat/protocol`).toBeDefined();
      expect(
        scanPureDataAlgebraAst(target!.content, target!.absPath),
        `${relPath} must remain 100% pure-data (zero embedded closures in ADTs, type arguments, interfaces, or reducer parameters)`,
      ).toEqual([]);
    }
    const algebraFile = targetFiles.find(
      (f) => f.relPath === "packages/protocol/src/thread-algebra.ts",
    )!;
    expect(algebraFile.content).toMatch(/export function decideThreadCommand\b/);
    expect(algebraFile.content).toMatch(/export function applyThreadCommand\b/);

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

    // Synthetic AST self-verification for Gate 8:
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

  it("Gate 9: enforces zero *Store observer callbacks (onXxx), single SQLite ownership (@mas-chat/storage only), and sole 4-variant WorkspaceEvent algebra", async () => {
    const scanStoreObserverCallbacks = (
      source: string,
      fileName: string,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const lineOf = (n: Node): number =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

      const checkNameNode = (nameNode: Node, ownerNode: Node): void => {
        let rawName: string | undefined;
        if (isIdentifier(nameNode)) {
          rawName = nameNode.text;
        } else if (isPrivateIdentifier(nameNode)) {
          rawName = nameNode.text.replace(/^#/, "");
        }
        if (rawName && /^on[A-Z]/.test(rawName)) {
          hits.push(
            `L${lineOf(ownerNode)}: forbidden Store/DB observer callback '${rawName}' (derive projections via JournalCommitSink / DaemonKernel managed Layer instead)`,
          );
        }
      };

      const visit = (node: Node): void => {
        if (
          isPropertySignatureDeclaration(node) ||
          isMethodSignatureDeclaration(node) ||
          isPropertyDeclaration(node) ||
          isParameterDeclaration(node)
        ) {
          checkNameNode(node.name, node);
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    // Synthetic AST self-verification for Gate 9:
    expect(
      scanStoreObserverCallbacks(
        [
          "interface StoreOpts { readonly onMutation?: () => void; readonly onRecallHit?: () => void; }",
          "class BadStore { readonly #onOpen?: () => void; constructor(onCommit?: () => void) {} }",
          "class GoodStore { readonly rootDir: string; constructor(rootDir: string) { this.rootDir = rootDir; } }",
        ].join("\n"),
        "synthetic-gate9.ts",
      ),
    ).toHaveLength(4);

    const workspaces = await loadWorkspaceSnapshots();
    const storePackages = new Set([
      "@mas-chat/storage",
      "@mas-chat/memory",
      "@mas-chat/web-tools",
    ]);
    const localParserCallbackExemptions = new Set([
      "packages/web-tools/src/html.ts",
    ]);

    const storeTargetFiles = workspaces
      .filter((w) => storePackages.has(w.manifest.name))
      .flatMap((w) => w.prodFiles)
      .filter((f) => !localParserCallbackExemptions.has(f.relPath));

    primeWorkspaceSourceFiles(storeTargetFiles);
    const callbackViolations: string[] = [];
    for (const file of storeTargetFiles) {
      for (const hit of scanStoreObserverCallbacks(file.content, file.absPath)) {
        callbackViolations.push(`${file.relPath}:${hit}`);
      }
    }
    expect(
      callbackViolations,
      "Gate 9 violation: *Store / *Db classes & option types in storage/memory/web-tools must never declare onXxx observer callbacks",
    ).toEqual([]);

    // Single-SQLite ownership: only @mas-chat/storage may import `node:sqlite`.
    const sqliteViolations: string[] = [];
    for (const { manifest, prodFiles } of workspaces) {
      if (manifest.name === "@mas-chat/storage") continue;
      for (const file of prodFiles) {
        const specs = extractModuleSpecifiers(file.content, file.absPath);
        if (specs.includes("node:sqlite")) {
          sqliteViolations.push(`${file.relPath}: forbidden 'node:sqlite' outside @mas-chat/storage`);
        }
      }
    }
    expect(
      sqliteViolations,
      "Gate 9 violation: only @mas-chat/storage may own node:sqlite (state.sqlite)",
    ).toEqual([]);

    // Sole 4-variant WorkspaceEvent algebra & no legacy event_log/TriggerBus/DaemonEvent in Layers 1 & 4.
    const protocolEventsFile = workspaces
      .find((w) => w.manifest.name === "@mas-chat/protocol")
      ?.prodFiles.find((f) => f.relPath === "packages/protocol/src/agent-events.ts");
    expect(protocolEventsFile).toBeDefined();
    for (const variant of [
      "ThreadStateChanged",
      "TurnStreamDelta",
      "TurnCommitted",
      "WorkspaceResourceChanged",
    ]) {
      expect(protocolEventsFile!.content).toContain(`${variant}:`);
    }

    const legacyEventViolations: string[] = [];
    for (const pkgName of [
      "@mas-chat/storage",
      "@mas-chat/daemon-core",
      "@mas-chat/daemon",
      "@mas-chat/cli",
      "@mas-chat/web",
    ]) {
      const pkg = workspaces.find((w) => w.manifest.name === pkgName);
      for (const file of pkg?.prodFiles ?? []) {
        if (/\b(?:TriggerBus|DaemonEvent|event_log)\b/.test(file.content)) {
          legacyEventViolations.push(
            `${file.relPath}: contains retired event symbol (TriggerBus / DaemonEvent / event_log)`,
          );
        }
      }
    }
    expect(
      legacyEventViolations,
      "Gate 9 violation: storage & daemon-core must use the sole 4-variant WorkspaceEvent algebra without TriggerBus / DaemonEvent / event_log",
    ).toEqual([]);
  });

  it("Gate 10: enforces Deep Module & Parnas Information Hiding invariants (sole storage custodian, narrow barrel exports, #private *Store handles, private lifecycle constructors, zero Update*Patch wide bags, zero Layer-5 mechanism leaks, and zero 1:1 pass-through wrappers)", async () => {
    const isOptionalPropSig = (m: Node): boolean =>
      isPropertySignatureDeclaration(m) &&
      Boolean(m.postfixToken && isQuestionToken(m.postfixToken));

    const layer5ForbiddenSymbols = new Set([
      "inspectSessionContext",
      "readPrompt",
      "readSubagentPrompt",
      "isErrnoCode",
    ]);

    const unwrapPassThroughExpr = (expr: Node): Node => {
      let cur = expr;
      while (isParenthesizedExpression(cur) || isAwaitExpression(cur)) {
        cur = cur.expression;
      }
      return cur;
    };

    const scanDeepModuleFile = (
      source: string,
      fileName: string,
      options: {
        readonly checkLayer5Leaks: boolean;
        readonly checkLifecycleCtors: boolean;
        readonly checkPassThroughs: boolean;
        readonly checkPrivateStores: boolean;
        readonly checkWidePatchBags: boolean;
      },
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];

      const checkForwardingBody = (
        clsName: string,
        memberName: string,
        params: readonly Node[],
        returnedExpr: Node | undefined,
      ): void => {
        if (!returnedExpr) return;
        const unwrapped = unwrapPassThroughExpr(returnedExpr);
        if (
          isCallExpression(unwrapped) &&
          isPropertyAccessExpression(unwrapped.expression) &&
          isPropertyAccessExpression(unwrapped.expression.expression) &&
          unwrapped.expression.expression.expression.kind === SyntaxKind.ThisKeyword
        ) {
          const paramNames = params.map((p) =>
            isParameterDeclaration(p) && isIdentifier(p.name) ? p.name.text : null,
          );
          const argNames = unwrapped.arguments.map((a) =>
            isIdentifier(a) ? a.text : null,
          );
          if (
            paramNames.every((p): p is string => p !== null) &&
            paramNames.length === argNames.length &&
            paramNames.every((p, idx) => p === argNames[idx])
          ) {
            hits.push(
              `${clsName}.${memberName}->${unwrapped.expression.getText(sf)}`,
            );
          }
        }
      };

      const visit = (node: Node): void => {
        if (isClassDeclaration(node)) {
          const clsName = node.name?.text ?? "<anonymous>";
          if (
            options.checkLifecycleCtors &&
            /^(?:DaemonKernel|AuxModelPool)$/.test(clsName)
          ) {
            const ctor = node.members.find(isConstructorDeclaration);
            if (!ctor || !ctor.modifiers?.some(isPrivateKeyword)) {
              hits.push(`${clsName}:public_constructor`);
            }
          }
          for (const member of node.members) {
            if (
              options.checkPrivateStores &&
              (isPropertyDeclaration(member) || isGetAccessorDeclaration(member))
            ) {
              if (isIdentifier(member.name) && /Store$/.test(member.name.text)) {
                // Soft TS `private readonly stateStore` is ALSO rejected — require ECMAScript `#private`!
                hits.push(`${clsName}.${member.name.text}`);
              }
            }
            if (options.checkPrivateStores && isConstructorDeclaration(member)) {
              for (const p of member.parameters) {
                const isParamProp = p.modifiers?.some(
                  (m) =>
                    isPrivateKeyword(m) ||
                    isPublicKeyword(m) ||
                    isReadonlyKeyword(m),
                );
                if (
                  isParamProp &&
                  isIdentifier(p.name) &&
                  /Store$/.test(p.name.text)
                ) {
                  hits.push(`${clsName}.${p.name.text}`);
                }
              }
            }
            if (
              options.checkPassThroughs &&
              /^(?:DaemonKernel|AuxModelPool)$/.test(clsName)
            ) {
              if (
                isMethodDeclaration(member) &&
                isIdentifier(member.name) &&
                member.body &&
                member.body.statements.length === 1
              ) {
                const stmt = member.body.statements[0];
                if (stmt && isReturnStatement(stmt)) {
                  checkForwardingBody(
                    clsName,
                    member.name.text,
                    member.parameters,
                    stmt.expression,
                  );
                }
              } else if (
                isPropertyDeclaration(member) &&
                isIdentifier(member.name) &&
                member.initializer &&
                isArrowFunction(member.initializer) &&
                !isTypeNode(member.initializer.body)
              ) {
                if (isCallExpression( unwrapPassThroughExpr(member.initializer.body))) {
                  checkForwardingBody(
                    clsName,
                    member.name.text,
                    member.initializer.parameters,
                    member.initializer.body,
                  );
                }
              }
            }
          }
        }
        if (options.checkWidePatchBags) {
          if (
            isInterfaceDeclaration(node) &&
            /^(?:Update|Patch)\w*(?:Patch|Input|Fields)?$/.test(node.name.text) &&
            node.members.length > 0 &&
            node.members.every(isOptionalPropSig)
          ) {
            hits.push(node.name.text);
          } else if (
            isTypeAliasDeclaration(node) &&
            /^(?:Update|Patch)\w*(?:Patch|Input|Fields)?$/.test(node.name.text)
          ) {
            if (
              isTypeLiteralNode(node.type) &&
              node.type.members.length > 0 &&
              node.type.members.every(isOptionalPropSig)
            ) {
              hits.push(node.name.text);
            } else if (
              isTypeReferenceNode(node.type) &&
              isIdentifier(node.type.typeName) &&
              node.type.typeName.text === "Partial"
            ) {
              hits.push(node.name.text);
            }
          }
        }
        if (options.checkLayer5Leaks) {
          if (isImportSpecifier(node)) {
            const orig = node.propertyName
              ? node.propertyName.text
              : node.name.text;
            if (layer5ForbiddenSymbols.has(orig)) {
              hits.push(`import:${orig}`);
            }
          } else if (isCallExpression(node)) {
            const callee = isIdentifier(node.expression)
              ? node.expression.text
              : isPropertyAccessExpression(node.expression)
                ? node.expression.name.text
                : "";
            if (layer5ForbiddenSymbols.has(callee)) {
              hits.push(`call:${callee}`);
            }
          }
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    // Synthetic AST self-verification for Gate 10 (including soft `private`, `async` pass-through, `TypeAlias`/`Partial`, and aliased imports):
    expect(
      scanDeepModuleFile(
        [
          'import { readPrompt as rp } from "@mas-chat/config";',
          "export interface UpdateFooPatch { a?: string; b?: number; }",
          "export type PatchBarInput = Partial<{ x: number }>;",
          "export class DaemonKernel {",
          "  private readonly stateStore: unknown;",
          "  readonly #hiddenStore: { searchTurns(q: string): Promise<string[]> };",
          "  constructor(s: { searchTurns(q: string): Promise<string[]> }) { this.#hiddenStore = s; }",
          "  async searchTurns(q: string) { return await this.#hiddenStore.searchTurns(q); }",
          "}",
          "export class AuxModelPool { constructor() {} }",
          "function route() { rp(); inspectSessionContext([], {} as never); }",
        ].join("\n"),
        "synthetic-gate10.ts",
        {
          checkLayer5Leaks: true,
          checkLifecycleCtors: true,
          checkPassThroughs: true,
          checkPrivateStores: true,
          checkWidePatchBags: true,
        },
      ),
    ).toEqual([
      "import:readPrompt",
      "UpdateFooPatch",
      "PatchBarInput",
      "DaemonKernel:public_constructor",
      "DaemonKernel.stateStore",
      "DaemonKernel.searchTurns->this.#hiddenStore.searchTurns",
      "AuxModelPool:public_constructor",
      "call:inspectSessionContext",
    ]);

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));

    // 10a: Sole @mas-chat/storage package custody (@mas-chat/daemon-core only)
    const storageDepHits: string[] = [];
    for (const w of workspaces) {
      if (
        w.manifest.name === "@mas-chat/daemon-core" ||
        w.manifest.name === "@mas-chat/storage"
      ) {
        continue;
      }
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
      ] as const) {
        if (Object.keys(w.manifest[field] ?? {}).includes("@mas-chat/storage")) {
          storageDepHits.push(`${w.dir}/package.json:${field}:@mas-chat/storage`);
        }
      }
    }
    expect(
      storageDepHits,
      "Gate 10a violation: @mas-chat/daemon-core is the sole target custodian of @mas-chat/storage",
    ).toEqual([]);

    // 10b: Zero cross-package pass-through re-exports, zero wildcard `import *` / `export *` bypasses, & narrow Layer 1–4 barrel exports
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
      "Gate 10b violation: wildcard 'import * as' over internal @mas-chat/* packages is forbidden (import explicit symbols)",
    ).toEqual([]);
    assertShrinkOnlyBaseline(
      "Gate 10b (forbid 'export * from' in Layer 1–4 src/index.ts barrels)",
      wildcardBarrelExports,
      new Set([
        "packages/loopback/src/index.ts:export * from './discovery.js'",
        "packages/loopback/src/index.ts:export * from './perimeter.js'",
        "packages/loopback/src/index.ts:export * from './proxy.js'",
      ]),
    );

    assertShrinkOnlyBaseline(
      "Gate 10b (zero cross-package pass-through re-exports)",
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

    const shrinkOnlyBarrelBaseline = new Set<string>([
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
    ]);
    assertShrinkOnlyBaseline(
      "Gate 10b (zero unconsumed Glass-Box barrel value exports in Layer 1–4)",
      deadBarrelExportHits,
      shrinkOnlyBarrelBaseline,
    );

    // 10c, 10d, 10e across workspace production files
    const deepModuleViolations: string[] = [];
    for (const w of workspaces) {
      const isApp = w.dir.startsWith("apps/");
      const checkWidePatchBags =
        w.manifest.name === "@mas-chat/storage" ||
        w.manifest.name === "@mas-chat/daemon-core";
      for (const file of w.prodFiles) {
        for (const hit of scanDeepModuleFile(file.content, file.absPath, {
          checkLayer5Leaks: isApp,
          checkLifecycleCtors: w.manifest.name === "@mas-chat/daemon-core",
          checkPassThroughs: w.manifest.name === "@mas-chat/daemon-core",
          checkPrivateStores: true,
          checkWidePatchBags,
        })) {
          deepModuleViolations.push(`${file.relPath}:${hit}`);
        }
      }
    }

    assertShrinkOnlyBaseline(
      "Gate 10c–e (#private *Store custody, private lifecycle ctors, zero Update*Patch wide bags, zero Layer-5 leaks, zero 1:1 pass-throughs)",
      deepModuleViolations,
      new Set([
        "apps/cli/src/format.ts:call:readPrompt",
        "apps/cli/src/format.ts:call:readSubagentPrompt",
        "apps/web/src/server.ts:call:readPrompt",
        "apps/web/src/server.ts:call:readSubagentPrompt",
      ]),
    );
  });

  it("Gate 11: enforces zero syntactic theater, zero phantom plumbing (no trailing/port _params, mandatory port-bag destructuring), 100% TypeChecker-verified config field liveness, and zero hollow tool return schemas", async () => {
    const scanPhantomPlumbing = (
      source: string,
      fileName: string,
      checkDomainPortUnderscore: boolean,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const localFns = new Map<string, Node>();

      sf.forEachChild((top) => {
        if (isFunctionDeclaration(top) && top.name) {
          localFns.set(top.name.text, top);
        } else if (isVariableStatement(top)) {
          for (const decl of top.declarationList.declarations) {
            if (isIdentifier(decl.name) && decl.initializer) {
              localFns.set(decl.name.text, decl.initializer);
            }
          }
        }
      });

      const checkParams = (
        params: readonly Node[],
        ownerLabel: string,
        forbidAnyUnderscore: boolean,
      ): void => {
        params.forEach((p, idx) => {
          if (!isParameterDeclaration(p)) return;
          const isTrailing = idx === params.length - 1;
          if (isIdentifier(p.name) && p.name.text.startsWith("_")) {
            if (isTrailing || forbidAnyUnderscore) {
              hits.push(`underscore_param:${ownerLabel}.${p.name.text}`);
            }
          } else if (isObjectBindingPattern(p.name)) {
            for (const el of p.name.elements) {
              if (
                isBindingElement(el) &&
                el.name &&
                isIdentifier(el.name) &&
                el.name.text.startsWith("_")
              ) {
                hits.push(`underscore_param:${ownerLabel}.${el.name.text}`);
              }
            }
          }
        });
      };

      const bodyAccessesPropertyOnParam = (bodyNode: Node, paramId: string): boolean => {
        let accessed = false;
        const walk = (n: Node): void => {
          if (accessed) return;
          if (
            isPropertyAccessExpression(n) &&
            isIdentifier(n.expression) &&
            n.expression.text === paramId
          ) {
            accessed = true;
            return;
          }
          n.forEachChild(walk);
        };
        bodyNode.forEachChild(walk);
        return accessed;
      };

      const checkPortObjectLiteral = (obj: Node): void => {
        if (!isObjectLiteralExpression(obj)) return;
        for (const prop of obj.properties) {
          let propName: string | undefined;
          let fnNode: Node | undefined;
          if (isPropertyAssignment(prop) && isIdentifier(prop.name)) {
            propName = prop.name.text;
            fnNode = isIdentifier(prop.initializer)
              ? localFns.get(prop.initializer.text)
              : prop.initializer;
          } else if (
            isShorthandPropertyAssignment(prop) &&
            isIdentifier(prop.name)
          ) {
            propName = prop.name.text;
            fnNode = localFns.get(propName);
          } else if (isMethodDeclaration(prop) && isIdentifier(prop.name)) {
            propName = prop.name.text;
            fnNode = prop;
          }
          if (!propName || !fnNode) continue;
          let params: readonly Node[] | undefined;
          let body: Node | undefined;
          if (
            isArrowFunction(fnNode) ||
            isFunctionExpression(fnNode) ||
            isMethodDeclaration(fnNode) ||
            isFunctionDeclaration(fnNode)
          ) {
            params = fnNode.parameters;
            body = fnNode.body;
          }
          if (!params || !body) continue;
          if (checkDomainPortUnderscore && isFunctionDeclaration(fnNode)) {
            checkParams(params, propName, true);
          }
          const first = params[0];
          if (
            first &&
            isParameterDeclaration(first) &&
            isIdentifier(first.name) &&
            bodyAccessesPropertyOnParam(body, first.name.text)
          ) {
            hits.push(`undestructured_port_bag:${propName}(${first.name.text})`);
          }
        }
      };

      const visit = (node: Node): void => {
        if (
          isTypeNode(node) ||
          isInterfaceDeclaration(node) ||
          isTypeAliasDeclaration(node)
        ) {
          return;
        }

        if (isMethodDeclaration(node) && isIdentifier(node.name)) {
          checkParams(node.parameters, node.name.text, checkDomainPortUnderscore);
        } else if (isFunctionDeclaration(node) && node.name) {
          checkParams(node.parameters, node.name.text, checkDomainPortUnderscore);
        } else if (isConstructorDeclaration(node)) {
          checkParams(node.parameters, "constructor", checkDomainPortUnderscore);
        } else if (isArrowFunction(node) || isFunctionExpression(node)) {
          const parent = node.parent;
          const isNodeFsWatchCallback =
            parent &&
            isCallExpression(parent) &&
            isIdentifier(parent.expression) &&
            parent.expression.text === "fsWatch";
          const propOwner =
            parent && isPropertyAssignment(parent) && isIdentifier(parent.name)
              ? parent.name.text
              : "<lambda>";
          const forbidAny =
            checkDomainPortUnderscore && !isNodeFsWatchCallback;
          checkParams(node.parameters, propOwner, forbidAny);
        }

        if (
          isCallExpression(node) &&
          isIdentifier(node.expression) &&
          /^create\w+ToolPack$/.test(node.expression.text) &&
          node.arguments.length >= 1
        ) {
          const firstArg = node.arguments[0]!;
          const resolvedObj = isIdentifier(firstArg)
            ? localFns.get(firstArg.text)
            : firstArg;
          if (resolvedObj) {
            checkPortObjectLiteral(resolvedObj);
          }
        }

        if (
          isCallExpression(node) &&
          isIdentifier(node.expression) &&
          (node.expression.text === "defineTool" ||
            node.expression.text === "defineToolOperation") &&
          node.arguments.length >= 1
        ) {
          const arg0 = node.arguments[0]!;
          const obj = isIdentifier(arg0) ? localFns.get(arg0.text) : arg0;
          if (obj && isObjectLiteralExpression(obj)) {
            let hasStrictFalse = false;
            let hasHollowReturn = false;
            let toolId = node.expression.text;
            for (const prop of obj.properties) {
              if (!isPropertyAssignment(prop) || !isIdentifier(prop.name)) continue;
              if (
                (prop.name.text === "id" || prop.name.text === "name") &&
                isStringLiteralLikeNode(prop.initializer)
              ) {
                toolId = `${node.expression.text}:${prop.initializer.text}`;
              } else if (
                prop.name.text === "strictReturns" &&
                prop.initializer.kind === SyntaxKind.FalseKeyword
              ) {
                hasStrictFalse = true;
              } else if (prop.name.text === "returns") {
                const retText = prop.initializer
                  .getText(sf)
                  .replace(/\s+/g, " ")
                  .trim();
                if (
                  /^Schema\.Struct\(\s*\{\s*ok:\s*Schema\.Boolean\s*,?\s*\}\s*\)$/.test(
                    retText,
                  ) ||
                  retText === "Schema.Unknown" ||
                  retText === "Schema.Any"
                ) {
                  hasHollowReturn = true;
                }
              }
            }
            if (hasStrictFalse && hasHollowReturn) {
              hits.push(`hollow_return:${toolId}`);
            }
          }
        }

        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return [...new Set(hits)];
    };

    // Synthetic AST self-verification for Gate 11 (covering destructuring _x, variable-passed port, custom bag name `payload`, and multiline/trailing-comma hollow schema):
    expect(
      scanPhantomPlumbing(
        [
          "function badTrailing(a: number, _unused: string) { return a; }",
          "function destructureSwallow({ x: _x, y }: { x: number; y: number }) { return y; }",
          "function sendToSubagent(payload: { threadId: string }, extra: number) { return payload.threadId + extra; }",
          "const portVar = {",
          "  evaluateGateImmediate: (_watcherId: string, gate: unknown) => gate,",
          "  sendToSubagent,",
          "};",
          "createThreadToolPack(portVar);",
          "defineTool({",
          '  name: "fake",',
          "  strictReturns: false,",
          "  returns: Schema.Struct({",
          "    ok: Schema.Boolean,",
          "  }),",
          "});",
        ].join("\n"),
        "synthetic-gate11.ts",
        true,
      ),
    ).toEqual([
      "underscore_param:badTrailing._unused",
      "underscore_param:destructureSwallow._x",
      "underscore_param:evaluateGateImmediate._watcherId",
      "undestructured_port_bag:sendToSubagent(payload)",
      "hollow_return:defineTool:fake",
    ]);

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));

    const strictPortPackages = new Set([
      "@mas-chat/daemon-core",
      "@mas-chat/storage",
      "@mas-chat/memory",
      "@mas-chat/backends",
    ]);
    const plumbingHits: string[] = [];
    for (const w of workspaces) {
      const checkPortUnderscore = strictPortPackages.has(w.manifest.name);
      for (const file of w.prodFiles) {
        for (const hit of scanPhantomPlumbing(
          file.content,
          file.absPath,
          checkPortUnderscore,
        )) {
          plumbingHits.push(`${file.relPath}:${hit}`);
        }
      }
    }

    assertShrinkOnlyBaseline(
      "Gate 11a,b,d (zero _param swallowing, mandatory port-bag destructuring, zero hollow tool returns)",
      plumbingHits,
      new Set([
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineTool:ask_parent",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineTool:await_threads",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineTool:subagent",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineToolOperation:subagent_abort",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineToolOperation:subagent_send",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineToolOperation:subagent_spawn",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineToolOperation:subagent_status",
        "packages/daemon-core/src/thread-tools.ts:hollow_return:defineToolOperation:subagent_steer",
        "packages/memory/src/board-tool-pack.ts:hollow_return:defineTool:board",
        "packages/memory/src/memory-tool-pack.ts:hollow_return:defineTool:memory",
        "packages/web-tools/src/commands.ts:hollow_return:defineTool:baka_tsuki",
      ]),
    );

    // 11c: 100% AppConfig & DaemonRuntimeConfig field liveness verified via TypeScript 7 semantic TypeChecker (receiver type must be AppConfig / DaemonRuntimeConfig)
    const configFile = workspaces
      .find((w) => w.manifest.name === "@mas-chat/config")
      ?.prodFiles.find((f) => f.relPath === "packages/config/src/index.ts");
    expect(configFile).toBeDefined();
    const configSf = parseSourceFile(configFile!.content, configFile!.absPath);
    const declaredConfigFields: string[] = [];
    configSf.forEachChild((top) => {
      if (
        isInterfaceDeclaration(top) &&
        (top.name.text === "AppConfig" || top.name.text === "DaemonRuntimeConfig")
      ) {
        for (const member of top.members) {
          if (isPropertySignatureDeclaration(member) && isIdentifier(member.name)) {
            declaredConfigFields.push(`${top.name.text}.${member.name.text}`);
          }
        }
      }
    });
    expect(declaredConfigFields.length).toBeGreaterThanOrEqual(15);

    const nonConfigProdFiles = workspaces
      .filter((w) => w.manifest.name !== "@mas-chat/config")
      .flatMap((w) => w.prodFiles);

    const api = ensureTsApi();
    const syntheticReceiverPath = path.join(
      REPO_ROOT,
      "packages/daemon-core/src/__synthetic_gate11c_receiver_check.ts",
    );
    virtualFiles.set(
      syntheticReceiverPath,
      'const unrelated = { frameIdleRolloverMs: 123, port: 80 }; export const x = unrelated.frameIdleRolloverMs + unrelated.port;',
    );
    const semanticSnap = api.updateSnapshot({
      openFiles: [syntheticReceiverPath, ...nonConfigProdFiles.map((f) => f.absPath)],
    });
    const collectVerifiedConfigReads = (absPath: string): Set<string> => {
      const reads = new Set<string>();
      const proj = semanticSnap.getDefaultProjectForFile(absPath);
      const sf = proj?.program.getSourceFile(absPath);
      if (!proj || !sf) return reads;
      const visit = (node: Node): void => {
        if (
          isPropertyAccessExpression(node) &&
          !(node.parent && isVoidExpression(node.parent))
        ) {
          const t = proj.checker.getTypeAtLocation(node.expression);
          const nonNull = t ? proj.checker.getNonNullableType(t) : undefined;
          const typeName = nonNull ? proj.checker.typeToString(nonNull) : "";
          if (typeName === "AppConfig" || typeName === "DaemonRuntimeConfig") {
            reads.add(`${typeName}.${node.name.text}`);
          }
        } else if (
          isVariableDeclaration(node) &&
          isObjectBindingPattern(node.name) &&
          node.initializer
        ) {
          const t = proj.checker.getTypeAtLocation(node.initializer);
          const nonNull = t ? proj.checker.getNonNullableType(t) : undefined;
          const typeName = nonNull ? proj.checker.typeToString(nonNull) : "";
          if (typeName === "AppConfig" || typeName === "DaemonRuntimeConfig") {
            for (const el of node.name.elements) {
              if (isBindingElement(el)) {
                const prop =
                  el.propertyName && isIdentifier(el.propertyName)
                    ? el.propertyName.text
                    : el.name && isIdentifier(el.name)
                      ? el.name.text
                      : "";
                if (prop) reads.add(`${typeName}.${prop}`);
              }
            }
          }
        }
        node.forEachChild(visit);
      };
      sf.forEachChild(visit);
      return reads;
    };

    try {
      // Synthetic negative self-test for Gate 11c: unrelated object with `.frameIdleRolloverMs` / `.port` yields ZERO AppConfig/DaemonRuntimeConfig hits!
      expect([...collectVerifiedConfigReads(syntheticReceiverPath)]).toEqual([]);

      const liveConfigFields = new Set<string>();
      for (const file of nonConfigProdFiles) {
        for (const hit of collectVerifiedConfigReads(file.absPath)) {
          liveConfigFields.add(hit);
        }
      }

      const deadConfigFields = declaredConfigFields.filter(
        (qualified) => !liveConfigFields.has(qualified),
      );
      assertShrinkOnlyBaseline(
        "Gate 11c (100% TypeChecker-verified AppConfig & DaemonRuntimeConfig runtime field liveness)",
        deadConfigFields,
        new Set([
          "DaemonRuntimeConfig.autoDream",
          "DaemonRuntimeConfig.frameIdleRolloverMs",
          "DaemonRuntimeConfig.subagentUncachedTokenLimit",
        ]),
      );
    } finally {
      semanticSnap.dispose();
      virtualFiles.delete(syntheticReceiverPath);
    }
  });

  it("Gate 12: enforces Closed-World Cutover, Anti-Default-Masking (T | null over ?: T on cursor/authority contracts), and Capability-by-Construction (zero role-tag theater or external privileged schema imports)", async () => {
    const roleTheaterNames = new Set([
      "actorRole",
      "callerRole",
      "senderRole",
      "isAdmin",
      "bypassAuth",
      "skipOwnershipCheck",
      "allowCrossThread",
      "isTrustedCaller",
    ]);
    const criticalNonMaskableProps = new Set([
      "contextStartTurnId",
      "headTurnId",
      "parentThreadId",
      "frozenInstructions",
      "mountPolicy",
      "allowedRefs",
      "rubricRefs",
    ]);

    const scanMembersForOptionalMasking = (
      ownerLabel: string,
      members: readonly Node[],
      hits: string[],
    ): void => {
      for (const member of members) {
        if (
          isPropertySignatureDeclaration(member) &&
          isIdentifier(member.name) &&
          member.postfixToken &&
          isQuestionToken(member.postfixToken) &&
          criticalNonMaskableProps.has(member.name.text)
        ) {
          hits.push(`optional_masking:${ownerLabel}.${member.name.text}?`);
        }
      }
    };

    const scanAntiMaskingAndRoleTheater = (
      source: string,
      fileName: string,
      checkOptionalMasking: boolean,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];

      const visit = (node: Node): void => {
        if (
          (isParameterDeclaration(node) ||
            isPropertySignatureDeclaration(node) ||
            isPropertyDeclaration(node) ||
            isPropertyAssignment(node) ||
            isShorthandPropertyAssignment(node) ||
            isVariableDeclaration(node)) &&
          isIdentifier(node.name) &&
          roleTheaterNames.has(node.name.text)
        ) {
          hits.push(`role_theater:${node.name.text}`);
        }
        if (checkOptionalMasking) {
          if (
            isInterfaceDeclaration(node) &&
            !node.name.text.endsWith("Filter")
          ) {
            scanMembersForOptionalMasking(node.name.text, node.members, hits);
          } else if (
            isTypeAliasDeclaration(node) &&
            !node.name.text.endsWith("Filter") &&
            isTypeLiteralNode(node.type)
          ) {
            scanMembersForOptionalMasking(node.name.text, node.type.members, hits);
          } else if (
            isParameterDeclaration(node) &&
            node.type &&
            isTypeLiteralNode(node.type)
          ) {
            const pLabel = isIdentifier(node.name) ? node.name.text : "<param>";
            scanMembersForOptionalMasking(pLabel, node.type.members, hits);
          } else if (
            (isFunctionDeclaration(node) ||
              isMethodDeclaration(node) ||
              isMethodSignatureDeclaration(node)) &&
            node.name &&
            isIdentifier(node.name)
          ) {
            const fnName = node.name.text;
            for (const param of node.parameters) {
              if (!isIdentifier(param.name)) continue;
              if (!criticalNonMaskableProps.has(param.name.text)) continue;
              const isOptionalOrDefaulted =
                Boolean(param.questionToken) || Boolean(param.initializer);
              if (isOptionalOrDefaulted) {
                hits.push(`optional_masking:${fnName}(${param.name.text}?)`);
              }
            }
          }
        }
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    // Synthetic AST self-verification for Gate 12 (covering Interface, TypeAlias, inline parameter TypeLiteral, direct optional/default function params, and PropertyAssignment role theater):
    expect(
      scanAntiMaskingAndRoleTheater(
        [
          "interface InspectOpts { contextStartTurnId?: string | null; }",
          "type CreateAlias = { parentThreadId?: string | null };",
          "function run(opts: { headTurnId?: string | null }) { return opts; }",
          "export function replay(turns: unknown[], headTurnId?: string | null, contextStartTurnId: string | null = null) { return [turns, headTurnId, contextStartTurnId]; }",
          "interface ThreadsFilter { parentThreadId?: string | null; }",
          "const cfg = { bypassAuth: true };",
        ].join("\n"),
        "synthetic-gate12.ts",
        true,
      ),
    ).toEqual([
      "optional_masking:InspectOpts.contextStartTurnId?",
      "optional_masking:CreateAlias.parentThreadId?",
      "optional_masking:opts.headTurnId?",
      "optional_masking:replay(headTurnId?)",
      "optional_masking:replay(contextStartTurnId?)",
      "role_theater:bypassAuth",
    ]);

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));

    const extPrivilegedImports: string[] = [];
    const roleTheaterViolations: string[] = [];
    const optionalMaskingViolations: string[] = [];

    for (const w of workspaces) {
      const isPackage = w.dir.startsWith("packages/");
      for (const file of w.prodFiles) {
        if (!isPackage && /\bThreadCommandSchema\b/.test(file.content)) {
          extPrivilegedImports.push(`${file.relPath}:import:ThreadCommandSchema`);
        }
        for (const hit of scanAntiMaskingAndRoleTheater(
          file.content,
          file.absPath,
          isPackage,
        )) {
          if (hit.startsWith("role_theater:")) {
            roleTheaterViolations.push(`${file.relPath}:${hit}`);
          } else {
            optionalMaskingViolations.push(`${file.relPath}:${hit}`);
          }
        }
      }
    }

    expect(
      roleTheaterViolations,
      "Gate 12b violation: never pass pseudo-role / auth-bypass flags (mint narrow Object-Capability Facets instead)",
    ).toEqual([]);

    expect(
      extPrivilegedImports,
      "Gate 12a violation: external apps/* must never import internal privileged ThreadCommandSchema (use UserThreadCommandSchema)",
    ).toEqual([]);

    assertShrinkOnlyBaseline(
      "Gate 12c (forbid ?: default-value masking on internal cursor/authority/policy contracts; require explicit T | null)",
      optionalMaskingViolations,
      new Set([
        "packages/memory/src/memory-store.ts:optional_masking:options.allowedRefs?",
        "packages/runtime-gemini/src/request.ts:optional_masking:buildGeminiContents(contextStartTurnId?)",
        "packages/runtime-gemini/src/request.ts:optional_masking:restoreGeminiBaseInput(contextStartTurnId?)",
        "packages/runtime-openai/src/request.ts:optional_masking:BuildOpenAIInputOptions.contextStartTurnId?",
        "packages/runtime-openai/src/request.ts:optional_masking:renderOpenAIHistoryAtWatermark(contextStartTurnId?)",
      ]),
    );
  });

  it("Gate 13: enforces strict CQS (zero mutations in HTTP GET routes & read queries), CQRS, and default-pure Separation of Concerns in @mas-chat/protocol", async () => {
    const fsWriteFns = new Set([
      "mkdir",
      "mkdirSync",
      "writeFile",
      "writeFileSync",
      "appendFile",
      "appendFileSync",
      "rm",
      "rmSync",
      "unlink",
      "unlinkSync",
      "rename",
      "renameSync",
      "writeJsonAtomically",
      "writeTextAtomically",
      "writeTextExclusiveNew",
    ]);
    const sqlMutationPattern =
      /\b(?:INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|REPLACE\s+INTO)\b/i;
    const mutatingVerbPattern =
      /^(?:create|update|delete|dispatch|write|patch|append|rename|archive|reset|reconcile|record|set|save|exec|insert|upsert|cancel|commit|enqueue|spawn)[A-Z]/;
    const queryVerbPattern =
      /^(?:get|list|search|inspect|has|count|find|project|assemble)[A-Z]/;

    const scanCqsFile = (
      source: string,
      fileName: string,
      isRouteFile: boolean,
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];

      const scanGetSubtree = (gn: Node): void => {
        if (isCallExpression(gn)) {
          if (isIdentifier(gn.expression) && fsWriteFns.has(gn.expression.text)) {
            hits.push(`get_route_fs_write:${gn.expression.text}`);
          } else if (isPropertyAccessExpression(gn.expression)) {
            const receiver = gn.expression.expression.getText(sf);
            const method = gn.expression.name.text;
            if (
              receiver !== "writer" &&
              receiver !== "res" &&
              (mutatingVerbPattern.test(method) || fsWriteFns.has(method))
            ) {
              hits.push(`get_route_mutation:${receiver}.${method}`);
            }
          }
        }
        gn.forEachChild(scanGetSubtree);
      };

      const scanQuerySubtree = (queryName: string, bn: Node): void => {
        if (isCallExpression(bn)) {
          const callee = isIdentifier(bn.expression)
            ? bn.expression.text
            : isPropertyAccessExpression(bn.expression)
              ? bn.expression.name.text
              : "";
          if (fsWriteFns.has(callee)) {
            hits.push(`query_fs_write:${queryName}->${callee}`);
          }
        }
        if (isStringLiteralLikeNode(bn) && sqlMutationPattern.test(bn.text)) {
          hits.push(`query_sql_write:${queryName}`);
        } else if (isTemplateExpression(bn)) {
          const combinedSql = [
            bn.head.text,
            ...bn.templateSpans.map((s) => `__EXPR__${s.literal.text}`),
          ].join("");
          if (sqlMutationPattern.test(combinedSql)) {
            hits.push(`query_sql_write:${queryName}`);
          }
        }
        bn.forEachChild((child) => scanQuerySubtree(queryName, child));
      };

      const visit = (node: Node): void => {
        if (isRouteFile) {
          if (
            isIfStatement(node) &&
            /method\s*===\s*["']GET["']/.test(node.expression.getText(sf))
          ) {
            node.thenStatement.forEachChild(scanGetSubtree);
          } else if (
            isCaseClause(node) &&
            isStringLiteralLikeNode(node.expression) &&
            node.expression.text === "GET"
          ) {
            for (const st of node.statements) {
              scanGetSubtree(st);
            }
          }
        } else {
          if (
            (isMethodDeclaration(node) ||
              isFunctionDeclaration(node) ||
              isGetAccessorDeclaration(node)) &&
            node.name &&
            isIdentifier(node.name) &&
            node.body &&
            queryVerbPattern.test(node.name.text)
          ) {
            const qName = node.name.text;
            node.body.forEachChild((c) => scanQuerySubtree(qName, c));
          } else if (
            isVariableDeclaration(node) &&
            isIdentifier(node.name) &&
            node.initializer &&
            (isArrowFunction(node.initializer) ||
              isFunctionExpression(node.initializer)) &&
            queryVerbPattern.test(node.name.text)
          ) {
            const qName = node.name.text;
            scanQuerySubtree(qName, node.initializer.body);
          }
        }

        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    const forbiddenStatefulEffectSymbols = new Set([
      "Fiber",
      "Queue",
      "Deferred",
      "Scope",
      "PubSub",
      "SubscriptionRef",
      "Semaphore",
      "FiberMap",
    ]);

    const scanPureProtocolImports = (source: string, fileName: string): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      sf.forEachChild((top) => {
        if (
          isImportDeclaration(top) &&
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
              if (isImportSpecifier(el)) {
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

    // Synthetic AST self-verification for Gate 13 (covering single-quoted 'GET', switch(method), arrow-function queries, interpolated SQL templates, and protocol SoC):
    expect(
      scanCqsFile(
        [
          "if (method === 'GET') { kernel.spawnChild(); mkdirSync('/tmp/a'); writer.writeFrame({}); }",
          'switch (method) { case "GET": store.setFlag(true); break; }',
        ].join("\n"),
        "synthetic-gate13-route.ts",
        true,
      ),
    ).toEqual([
      "get_route_mutation:kernel.spawnChild",
      "get_route_fs_write:mkdirSync",
      "get_route_mutation:store.setFlag",
    ]);
    expect(
      scanCqsFile(
        [
          "const getThread = (id: string) => { writeJsonAtomically('/tmp/x', {}); return db.exec(`UPDATE ${tbl} SET title = 'x'`); };",
          'function updateThread(id: string) { return db.exec("UPDATE threads SET title = \'x\'"); }',
        ].join("\n"),
        "synthetic-gate13-store.ts",
        false,
      ),
    ).toEqual([
      "query_fs_write:getThread->writeJsonAtomically",
      "query_sql_write:getThread",
    ]);
    expect(
      scanPureProtocolImports(
        'import { Data, Deferred, Scope } from "effect";\nimport * as Queue from "effect/Queue";',
        "synthetic-gate13-protocol.ts",
      ),
    ).toEqual([
      "impure_effect_import:Deferred",
      "impure_effect_import:Scope",
      "impure_effect_import:Queue",
    ]);

    const workspaces = await loadWorkspaceSnapshots();
    primeWorkspaceSourceFiles(workspaces.flatMap((w) => w.prodFiles));

    const cqsViolations: string[] = [];
    for (const w of workspaces) {
      const checkStoreQueries =
        w.manifest.name === "@mas-chat/storage" ||
        w.manifest.name === "@mas-chat/memory" ||
        w.manifest.name === "@mas-chat/daemon-core";
      for (const file of w.prodFiles) {
        const isRouteFile = file.relPath.startsWith("apps/daemon/src/routes/");
        if (!isRouteFile && !checkStoreQueries) continue;
        for (const hit of scanCqsFile(file.content, file.absPath, isRouteFile)) {
          cqsViolations.push(`${file.relPath}:${hit}`);
        }
      }
    }
    expect(
      cqsViolations,
      "Gate 13a–b violation: CQS forbids mutations in HTTP GET handlers and forbids FS/SQLite writes inside get*/list*/search*/inspect*/has*/count*/project*/assemble* queries",
    ).toEqual([]);

    // 13c: Default-pure Separation of Concerns across ALL @mas-chat/protocol modules (exempting only explicit concurrency/step drivers)
    const sanctionedStatefulProtocolDrivers = new Set([
      "packages/protocol/src/schedules.ts",
      "packages/protocol/src/step-operators.ts",
    ]);
    const socViolations: string[] = [];
    const protocolPkg = workspaces.find(
      (w) => w.manifest.name === "@mas-chat/protocol",
    );
    for (const file of protocolPkg?.prodFiles ?? []) {
      if (sanctionedStatefulProtocolDrivers.has(file.relPath)) continue;
      for (const hit of scanPureProtocolImports(file.content, file.absPath)) {
        socViolations.push(`${file.relPath}:${hit}`);
      }
    }
    expect(
      socViolations,
      "Gate 13c violation: all @mas-chat/protocol modules outside sanctioned channel/schedule drivers are pure-by-default and must never import Fiber/Queue/Deferred/Scope/PubSub concurrency primitives",
    ).toEqual([]);
  });
});
