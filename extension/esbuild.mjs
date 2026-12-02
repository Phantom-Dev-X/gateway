import esbuild from "esbuild";
import { copyFileSync, mkdirSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production") || watch === false;

/** @type {import('esbuild').BuildOptions} */
const extensionConfig = {
  entryPoints: [path.join(__dirname, "src/extension.ts")],
  bundle: true,
  outfile: path.join(__dirname, "out/extension.js"),
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

/** @type {import('esbuild').BuildOptions} */
const webviewConfig = {
  entryPoints: [path.join(__dirname, "src/webview/main.ts")],
  bundle: true,
  outfile: path.join(__dirname, "media/main.js"),
  format: "iife",
  platform: "browser",
  target: "es2020",
  sourcemap: false,
  minify: production,
  logLevel: "info",
  // Copy style.css is static — no processing needed.
};

function copyAssets() {
  const mediaDir = path.join(__dirname, "media");
  mkdirSync(mediaDir, { recursive: true });
  copyFileSync(path.join(__dirname, "src/webview/style.css"), path.join(mediaDir, "style.css"));
}

async function run() {
  copyAssets();
  if (watch) {
    const extCtx = await esbuild.context(extensionConfig);
    const webCtx = await esbuild.context(webviewConfig);
    await Promise.all([extCtx.watch(), webCtx.watch()]);
    console.log("[esbuild] watching…");
  } else {
    await esbuild.build(extensionConfig);
    await esbuild.build(webviewConfig);
    console.log("[esbuild] build complete");
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
