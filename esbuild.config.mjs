import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";
import fs from "fs";
import path from "path";
import os from "os";
import { execSync } from "child_process";

// Short git hash baked into the bundle so the UI can show which build is live
// (catches stale syncs at a glance).
let buildId = "dev";
try {
  buildId = execSync("git rev-parse --short HEAD", { cwd: process.cwd() }).toString().trim();
} catch {
  // not a git checkout — keep "dev"
}

// Watch-mode output goes straight into the vault's plugin folder so Hot Reload picks it up.
// Production builds (`npm run build`) and unit test bundles (`npm run build:test`) stay
// isolated to `dist/` so test runs never mutate the Syncthing-synced vault folder.
const VAULT_PLUGIN_DIR = path.join(
  os.homedir(),
  "HalfaCloud/Jumperpedia/.obsidian/plugins/pi-obsidian"
);

const mode = process.argv[2]; // "production" | "test" | undefined (watch)
const prod = mode === "production";
const testMode = mode === "test";

if (testMode) {
  fs.mkdirSync("dist", { recursive: true });
  await esbuild.build({
    entryPoints: ["test/test-exports.ts"],
    bundle: true,
    external: ["obsidian", "electron", ...builtins],
    format: "cjs",
    loader: { ".md": "text" },
    target: "es2022",
    logLevel: "info",
    treeShaking: true,
    define: { __BUILD_ID__: JSON.stringify(buildId) },
    outfile: path.join("dist", "test-bundle.cjs"),
  });
  process.exit(0);
}

function copyVaultStatic() {
  fs.mkdirSync(VAULT_PLUGIN_DIR, { recursive: true });
  fs.copyFileSync("manifest.json", path.join(VAULT_PLUGIN_DIR, "manifest.json"));
  fs.copyFileSync("styles.css", path.join(VAULT_PLUGIN_DIR, "styles.css"));
  // Marker file for pjeby's Hot Reload plugin.
  fs.writeFileSync(path.join(VAULT_PLUGIN_DIR, ".hotreload"), "");
}

function stageDistStatic() {
  fs.mkdirSync("dist", { recursive: true });
  fs.copyFileSync("manifest.json", path.join("dist", "manifest.json"));
  fs.copyFileSync("styles.css", path.join("dist", "styles.css"));
}

if (prod) {
  stageDistStatic();
} else {
  copyVaultStatic();
}

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", ...builtins],
  format: "cjs",
  loader: { ".md": "text" },
  target: "es2022",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  define: { __BUILD_ID__: JSON.stringify(buildId) },
  outfile: prod ? path.join("dist", "main.js") : path.join(VAULT_PLUGIN_DIR, "main.js"),
});

if (prod) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
  console.log(`watching → ${VAULT_PLUGIN_DIR}`);
}
