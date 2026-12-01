import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isArrowFunction,
  isBinaryExpression,
  isCallExpression,
  isConstructorDeclaration,
  isDefaultClause,
  isExportDeclaration,
  isFunctionDeclaration,
  isFunctionExpression,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isParameterDeclaration,
  isParenthesizedExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isRegularExpressionLiteral,
  isSetAccessorDeclaration,
  isStringLiteral,
  isSwitchStatement,
  isTypeAliasDeclaration,
  isTypeNode,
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
    lib?: string[];
    noEmit?: boolean;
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

describe("Repository Architecture Fitness Ratchets (`docs/architecture-diagrams.md` §1 & 9-Gate Enforcement)", () => {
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
        if (
          manifest.name !== "@mas-chat/daemon-core" &&
          manifest.name !== "@mas-chat/daemon"
        ) {
          expect(
            deps,
            `Only @mas-chat/daemon-core and @mas-chat/daemon may depend on '@mas-chat/storage' (${manifest.name} ${fieldName})`,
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

  it("Gate 5: enforces 100% per-package isolated tsconfig.test.json coverage and DOM lib isolation", async () => {
    const workspaces = await loadWorkspaceSnapshots();
    const rootPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "package.json"), "utf8"),
    ) as WorkspacePackageManifest;

    expect(rootPkg.scripts?.typecheck ?? "").toContain("typecheck:test");

    for (const { dir, manifest, tsconfig, tsconfigTest } of workspaces) {
      expect(tsconfigTest.extends).toBe("./tsconfig.json");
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

    const scanAntiDualStack = (
      source: string,
      fileName: string,
      options: {
        readonly checkAbortController: boolean;
        readonly checkEffectRun: boolean;
        readonly checkNewPromise: boolean;
      },
    ): string[] => {
      const sf = parseSourceFile(source, fileName);
      const hits: string[] = [];
      const effectNamespaceAliases = new Set<string>(["Effect"]);
      const directEffectRunnerAliases = new Set<string>();

      sf.forEachChild((top) => {
        if (
          isImportDeclaration(top) &&
          top.moduleSpecifier &&
          isStringLiteralLikeNode(top.moduleSpecifier)
        ) {
          const spec = top.moduleSpecifier.text;
          if (spec === "effect" || spec === "effect/Effect") {
            const collectImportIds = (n: Node): void => {
              if (isIdentifier(n) && effectRunRunners.has(n.text)) {
                directEffectRunnerAliases.add(n.text);
              }
              n.forEachChild(collectImportIds);
            };
            top.importClause?.forEachChild(collectImportIds);
            if (
              spec === "effect/Effect" &&
              top.importClause?.namedBindings &&
              !directEffectRunnerAliases.size
            ) {
              top.importClause.namedBindings.forEachChild((child) => {
                if (isIdentifier(child)) {
                  effectNamespaceAliases.add(child.text);
                }
              });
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
        node.forEachChild(visit);
      };

      sf.forEachChild(visit);
      return hits;
    };

    // Synthetic AST self-verification for Gate 6:
    expect(
      scanAntiDualStack(
        [
          'import { Effect } from "effect";',
          "const a = Effect.runPromise(Effect.void);",
          "const b = passRef(Effect.runSync);",
          "const c = new AbortController();",
          "const d = new Promise((r) => r(1));",
          "const ok = runtime.runPromise(Effect.void);",
        ].join("\n"),
        "synthetic-gate6.ts",
        {
          checkEffectRun: true,
          checkAbortController: true,
          checkNewPromise: true,
        },
      ),
    ).toHaveLength(4);

    const retiredPaths = [
      "prompts/worker-executor.md",
      "packages/protocol/src/optics.ts",
      "packages/protocol/src/boundary.ts",
      "packages/protocol/src/tool-schema-gate.ts",
      "packages/protocol/src/sidecar.ts",
      "packages/protocol/src/turn-execution.ts",
      "packages/protocol/src/turn-driver.ts",
      "packages/memory/src/memory-index-db.ts",
      "packages/storage/src/journal-turn-engine.ts",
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

    for (const { manifest, prodFiles } of workspaces) {
      const checkEffectRun =
        !sanctionedSdkRunPackages.has(manifest.name) &&
        !clientUiPackages.has(manifest.name);
      const checkAbortController = !clientUiPackages.has(manifest.name);
      const checkNewPromise = strictZeroRawPromisePackages.has(manifest.name);

      for (const file of prodFiles) {
        for (const hit of scanAntiDualStack(file.content, file.absPath, {
          checkEffectRun,
          checkAbortController,
          checkNewPromise,
        })) {
          violations.push(`${file.relPath}:${hit}`);
        }
      }
    }

    expect(
      violations,
      "Anti-dual-stack Gate 6 violation: use ManagedRuntime at Layer 5, Scope/Deferred/Queue/Semaphore for concurrency, and never spawn raw AbortController or Effect.run* in Layers 0, 1, 3, 4, or apps/daemon",
    ).toEqual([]);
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

    // Synthetic AST self-verification for Gate 7:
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
});
