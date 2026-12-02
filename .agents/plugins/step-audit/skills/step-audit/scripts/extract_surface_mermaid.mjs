#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  isClassDeclaration,
  isConstructorDeclaration,
  isExportKeyword,
  isFunctionDeclaration,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isInterfaceDeclaration,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isNoSubstitutionTemplateLiteral,
  isPrivateIdentifier,
  isPrivateKeyword,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isQuestionToken,
  isStringLiteral,
} from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";

const repoRoot = process.cwd();
const rawPaths = process.argv.slice(2);
if (rawPaths.length === 0) {
  console.error("Usage: node extract_surface_mermaid.mjs <ts-file>...");
  process.exit(1);
}

const absPaths = rawPaths.map((p) => path.resolve(repoRoot, p));
const api = new API({ cwd: repoRoot });

try {
  const virtuals = new Map();
  for (const abs of absPaths) {
    virtuals.set(abs, await readFile(abs, "utf8"));
  }
  const snap = api.updateSnapshot({ openFiles: absPaths });
  try {
    const lines = ["classDiagram"];
    const fileLabel = (abs) =>
      path.relative(repoRoot, abs).split(path.sep).join("/").replace(/[^a-zA-Z0-9_]/g, "_");

    const knownBoxes = new Map(); // absPath -> primaryBoxId

    for (const abs of absPaths) {
      const proj = snap.getDefaultProjectForFile(abs);
      const sf = proj?.program.getSourceFile(abs);
      if (!sf) continue;
      const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
      const modBox = `Mod_${fileLabel(abs)}`;
      const freeExports = [];

      sf.forEachChild((top) => {
        const isExported = Boolean(top.modifiers?.some(isExportKeyword));
        if (isClassDeclaration(top) && top.name && isExported) {
          const clsName = top.name.text;
          if (!knownBoxes.has(abs)) knownBoxes.set(abs, clsName);
          lines.push(`  class ${clsName} {`);
          for (const m of top.members) {
            if (isConstructorDeclaration(m)) {
              const vis = m.modifiers?.some(isPrivateKeyword) ? "-" : "+";
              lines.push(`    ${vis}constructor()`);
            } else if (isPropertyDeclaration(m) || isGetAccessorDeclaration(m)) {
              if (isPrivateIdentifier(m.name)) {
                lines.push(`    -${m.name.text}`);
              } else if (isIdentifier(m.name)) {
                const vis = m.modifiers?.some(isPrivateKeyword) ? "-" : "+";
                lines.push(`    ${vis}${m.name.text}`);
              }
            } else if (isMethodDeclaration(m)) {
              if (isPrivateIdentifier(m.name)) {
                lines.push(`    -${m.name.text}()`);
              } else if (isIdentifier(m.name)) {
                const vis = m.modifiers?.some(isPrivateKeyword) ? "-" : "+";
                lines.push(`    ${vis}${m.name.text}()`);
              }
            }
          }
          lines.push("  }");
        } else if (isInterfaceDeclaration(top) && isExported) {
          const ifaceName = top.name.text;
          if (!knownBoxes.has(abs)) knownBoxes.set(abs, ifaceName);
          lines.push(`  class ${ifaceName} {`);
          lines.push("    <<interface>>");
          for (const m of top.members) {
            if (isPropertySignatureDeclaration(m) && isIdentifier(m.name)) {
              const opt = m.postfixToken && isQuestionToken(m.postfixToken) ? "?" : "";
              lines.push(`    +${m.name.text}${opt}`);
            } else if (isMethodSignatureDeclaration(m) && isIdentifier(m.name)) {
              lines.push(`    +${m.name.text}()`);
            }
          }
          lines.push("  }");
        } else if (isFunctionDeclaration(top) && top.name && isExported) {
          freeExports.push(`+${top.name.text}()`);
        }
      });

      if (freeExports.length > 0) {
        if (!knownBoxes.has(abs)) knownBoxes.set(abs, modBox);
        lines.push(`  class ${modBox}["${rel}"] {`);
        lines.push("    <<module>>");
        for (const fn of freeExports) {
          lines.push(`    ${fn}`);
        }
        lines.push("  }");
      }
    }

    for (const abs of absPaths) {
      const fromBox = knownBoxes.get(abs);
      if (!fromBox) continue;
      const proj = snap.getDefaultProjectForFile(abs);
      const sf = proj?.program.getSourceFile(abs);
      if (!sf) continue;
      sf.forEachChild((top) => {
        if (
          isImportDeclaration(top) &&
          top.moduleSpecifier &&
          (isStringLiteral(top.moduleSpecifier) ||
            isNoSubstitutionTemplateLiteral(top.moduleSpecifier))
        ) {
          const spec = top.moduleSpecifier.text;
          if (!spec.startsWith(".")) return;
          const targetTs = path.resolve(
            path.dirname(abs),
            spec.replace(/\.js$/, ".ts"),
          );
          const toBox = knownBoxes.get(targetTs);
          if (toBox && toBox !== fromBox) {
            lines.push(`  ${fromBox} --> ${toBox}`);
          }
        }
      });
    }

    console.log(lines.join("\n"));
  } finally {
    snap.dispose();
  }
} finally {
  api.close();
}
