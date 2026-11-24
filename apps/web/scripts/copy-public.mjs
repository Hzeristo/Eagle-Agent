import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(directory, "..");
const source = path.join(root, "public");
const target = path.join(root, "dist", "public");

const katexSource = path.dirname(require.resolve("katex/dist/katex.min.css"));
const katexTarget = path.join(target, "vendor", "katex");

const libertinusPackages = [
  "@fontsource/libertinus-sans",
  "@fontsource/libertinus-serif",
];
const libertinusTarget = path.join(target, "vendor", "libertinus", "files");

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });

for (const asset of [
  "index.html",
  "fonts.css",
  "style.css",
  "theme-init.js",
  "globe.svg",
]) {
  await cp(path.join(source, asset), path.join(target, asset));
}

await mkdir(katexTarget, { recursive: true });
await cp(
  path.join(katexSource, "katex.min.css"),
  path.join(katexTarget, "katex.min.css"),
);
await cp(path.join(katexSource, "fonts"), path.join(katexTarget, "fonts"), {
  recursive: true,
});

await mkdir(libertinusTarget, { recursive: true });
for (const pkg of libertinusPackages) {
  const pkgRoot = path.dirname(require.resolve(`${pkg}/package.json`));
  const filesDir = path.join(pkgRoot, "files");
  const entries = await readdir(filesDir);
  for (const entry of entries) {
    if (entry.endsWith(".woff2")) {
      await cp(path.join(filesDir, entry), path.join(libertinusTarget, entry));
    }
  }
}
