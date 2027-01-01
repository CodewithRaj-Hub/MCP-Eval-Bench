#!/usr/bin/env node
// Check the npm tarball before publish: no .env, no database, no local data, no demo files.
import { execSync } from "node:child_process";

const raw = execSync("npm pack --dry-run --json", { encoding: "utf8" });
const info = JSON.parse(raw)[0];
const files = info.files.map((f) => f.path.replaceAll("\\", "/"));

const isEnv = (p) => /(^|\/)\.env(\..+)?$/.test(p) && !/(^|\/)\.env\.example$/.test(p);
const forbidden = files.filter(
  (p) =>
    isEnv(p) ||
    /(^|\/)(providers\.json|eval-bench\.db|mcp-targets\.json|eval-suites\.json|eval-runs\.json)$/.test(p) ||
    /(^|\/)(node_modules|\.venv|\.git|\.deepeval|__pycache__)\//.test(p) ||
    /^demo\//.test(p) ||
    /\.(pyc|tgz|log)$/.test(p),
);

console.log(`Package: ${info.name}@${info.version}`);
console.log(`Files: ${files.length}, packed size: ${info.size} bytes, unpacked: ${info.unpackedSize} bytes`);
console.log(files.join("\n"));

if (forbidden.length) {
  console.error(`\nFAIL: local or private files would be published:\n${forbidden.join("\n")}`);
  process.exit(1);
}
const need = ["bin/mcp-eval-bench.js", "backend/app.py", "backend/__main__.py", "backend/config.py", "prototype/index.html", "requirements.txt", ".env.example", "LICENSE"];
const missing = need.filter((p) => !files.includes(p));
if (missing.length) {
  console.error(`\nFAIL: required files are missing:\n${missing.join("\n")}`);
  process.exit(1);
}
if (!files.some((p) => isEnv(p))) console.log("\nPASS: no .env or local data in the tarball.");
