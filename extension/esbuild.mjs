import esbuild from "esbuild";
import { fileURLToPath } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const production = !watch;

/** Extension host (Node). */
const extensionConfig = {
  entryPoints: [path.join(__dirname, "src/extension.ts")],
  bundle: true,
  outfile: path.join(__dirname, "out/extension.js"),
  external: ["vscode", "bufferutil", "utf-8-validate"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

/** Kairo webview. main.ts imports styles/index.css, so esbuild also writes media/main.css. */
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
  loader: { ".svg": "text" },
};

async function run() {
  if (watch) {
    const ctxs = await Promise.all([esbuild.context(extensionConfig), esbuild.context(webviewConfig)]);
    await Promise.all(ctxs.map((c) => c.watch()));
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
