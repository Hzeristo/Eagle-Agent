import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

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
  "worker_spawn",
] as const;

const withFileTypesOption = { withFileTypes: true } as const;

function extractModuleSpecifiers(source: string, fileName = "module.ts"): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    ) {
      specifiers.push(node.arguments[0]!.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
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

function isImmediatelyInvokedFunction(node: ts.Node): boolean {
  let parent: ts.Node | undefined = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  return Boolean(
    parent && ts.isCallExpression(parent) && parent.expression.pos <= node.pos && parent.expression.end >= node.end,
  );
}

function isPerInvocationScopeBoundary(node: ts.Node): boolean {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return true;
  }
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    return !isImmediatelyInvokedFunction(node);
  }
  return false;
}

/**
 * TypeScript AST scanner detecting module-scope or static `/.../g` / `/.../y` RegExp
 * singletons (including nested object/array literals, static class fields, destructuring
 * defaults, IIFEs, and multiline `RegExp(...)` constructor calls).
 */
function findModuleScopeStatefulRegexes(
  source: string,
  fileName = "module.ts",
): Array<{ line: number; literal: string }> {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const findings: Array<{ line: number; literal: string }> = [];

  const recordHit = (node: ts.Node): void => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    findings.push({
      line: lc.line + 1,
      literal: node.getText(sf).replace(/\s+/g, " ").trim(),
    });
  };

  const visit = (node: ts.Node, insidePerCallScope: boolean): void => {
    const nextScope =
      insidePerCallScope || isPerInvocationScopeBoundary(node);

    if (!nextScope) {
      if (ts.isRegularExpressionLiteral(node)) {
        const text = node.getText(sf);
        const lastSlash = text.lastIndexOf("/");
        const flags = lastSlash >= 0 ? text.slice(lastSlash + 1) : "";
        if (flags.includes("g") || flags.includes("y")) {
          recordHit(node);
        }
      } else if (
        (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
        ((ts.isIdentifier(node.expression) &&
          node.expression.text === "RegExp") ||
          (ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "RegExp")) &&
        node.arguments &&
        node.arguments.length >= 2
      ) {
        const flagArg = node.arguments[1]!;
        if (
          ts.isStringLiteralLike(flagArg) &&
          (flagArg.text.includes("g") || flagArg.text.includes("y"))
        ) {
          recordHit(node);
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextScope));
  };

  visit(sf, false);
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

describe("Repository Architecture Fitness Ratchets (`docs/architecture-diagrams.md` §1 & 5-Gate Enforcement)", () => {
  it("Gate 1: enforces manifest layer DAG, vendor SDK isolation, @mas-chat/loopback purity, and thin-client kernel isolation", async () => {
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
        expect(runtimeDeps).toEqual([]);
      }
      if (manifest.name === "@mas-chat/loopback") {
        expect(
          runtimeDeps.sort(),
          "@mas-chat/loopback must remain zero-SQLite and zero-SDK (depending only on @mas-chat/config and @mas-chat/protocol)",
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
        for (const specifier of extractModuleSpecifiers(file.content)) {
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
      "apps/web/src/turn-envelope.ts",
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

    for (const file of browserTargetFiles) {
      for (const spec of extractModuleSpecifiers(file.content, file.relPath)) {
        if (spec.startsWith("node:")) {
          nodeGlobalViolations.push(`${file.relPath}: forbidden '${spec}' import`);
        }
      }
      const sf = ts.createSourceFile(
        file.relPath,
        file.content,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );
      const visit = (node: ts.Node): void => {
        if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
          return;
        }
        if (ts.isIdentifier(node) && forbiddenNodeGlobals.has(node.text)) {
          const parent = node.parent;
          const isPropertyName =
            (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node) ||
            (ts.isPropertySignature(parent) && parent.name === node);
          if (!isPropertyName) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            nodeGlobalViolations.push(
              `${file.relPath}:${lc.line + 1}: forbidden Node-only global '${node.text}'`,
            );
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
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
    const violations: string[] = [];

    for (const { prodFiles } of workspaces) {
      for (const file of prodFiles) {
        for (const hit of findModuleScopeStatefulRegexes(
          file.content,
          file.relPath,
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
});
