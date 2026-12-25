import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcBrowser = path.join(root, "src", "tools", "builtin", "browser");
const destBrowser = path.join(root, "dist", "tools", "builtin", "browser");
mkdirSync(destBrowser, { recursive: true });
copyFileSync(
  path.join(srcBrowser, "oasis-bridge-child.mjs"),
  path.join(destBrowser, "oasis-bridge-child.mjs"),
);

const runtimeSrc = path.join(srcBrowser, "oasis-runtime");
const runtimeDest = path.join(destBrowser, "oasis-runtime");
mkdirSync(runtimeDest, { recursive: true });
for (const name of readdirSync(runtimeSrc)) {
  const from = path.join(runtimeSrc, name);
  if (!statSync(from).isFile()) continue;
  copyFileSync(from, path.join(runtimeDest, name));
}
