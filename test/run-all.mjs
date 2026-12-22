// Unified verification runner: executes TypeScript typecheck, isolated production
// & test-helper esbuild bundles, and every `test/*-check.mjs` regression suite
// without short-circuiting on the first failure.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testDir = path.join(rootDir, "test");

function runStep(label, cmd, args) {
  const start = Date.now();
  console.log(`\n━━━ ${label} ━━━`);
  const res = spawnSync(cmd, args, {
    cwd: rootDir,
    stdio: "inherit",
    env: process.env,
  });
  const ms = Date.now() - start;
  const ok = res.status === 0;
  return { label, ok, ms, status: res.status ?? 1 };
}

const buildResults = [];

buildResults.push(runStep("typecheck (tsc --noEmit)", "npx", ["tsc", "--noEmit"]));
buildResults.push(runStep("build (dist/main.js)", process.execPath, ["esbuild.config.mjs", "production"]));
buildResults.push(runStep("build:test (dist/test-bundle.cjs)", process.execPath, ["esbuild.config.mjs", "test"]));

const buildFailed = buildResults.some((r) => !r.ok);
const suiteResults = [];

if (!buildFailed) {
  const suites = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith("-check.mjs"))
    .sort();

  for (const file of suites) {
    suiteResults.push(runStep(file, process.execPath, [path.join("test", file)]));
  }
}

const all = [...buildResults, ...suiteResults];
const failed = all.filter((r) => !r.ok);
const totalMs = all.reduce((acc, r) => acc + r.ms, 0);

console.log("\n━━━━━━━━━━━━━━━━━━━━ SUMMARY ━━━━━━━━━━━━━━━━━━━━");
for (const r of all) {
  const badge = r.ok ? "PASS" : "FAIL";
  console.log(`  ${badge}  ${r.label.padEnd(36)} ${(r.ms / 1000).toFixed(2)}s`);
}
console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
console.log(
  failed.length === 0
    ? `ALL GREEN (${suiteResults.length} test suites + 3 build gates in ${(totalMs / 1000).toFixed(2)}s)`
    : `${failed.length} FAILED (${failed.map((f) => f.label).join(", ")})`
);

process.exit(failed.length === 0 ? 0 : 1);
