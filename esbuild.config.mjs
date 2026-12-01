// Bundle src/main.ts into main.js (what Obsidian loads). `node esbuild.config.mjs --watch` rebuilds on change.
import esbuild from "esbuild";
import { builtinModules } from "node:module";
import { readFile } from "node:fs/promises";
import { gzipSync } from "fflate"; // not node:zlib: same bytes on every Node version (the store rebuilds main.js)

// The shared Telegram API key, so people only type their phone number. Taken from the environment at
// build time and never committed: builds without TGSYNC_API_ID/TGSYNC_API_HASH carry none.
const id = Number(process.env.TGSYNC_API_ID), hash = process.env.TGSYNC_API_HASH;
const api = Number.isInteger(id) && id > 0 && hash ? JSON.stringify([id, hash]) : "null";

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  // no newer JavaScript than the desktop app's Node runs (e.g. Uint8Array.fromBase64), nor than iPhones' Safari 15
  target: ["node20", "safari15"],
  // browser: phones have no Node (no Buffer either); desktop still gets Node's modules through require
  platform: "browser",
  external: ["obsidian", "electron", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  loader: { ".wasm": "binary" }, // the Rust core and mtcute's crypto are inside main.js
  outfile: "main.js",
  define: { TGSYNC_API: api },
  sourcemap: process.argv.includes("--watch") ? "inline" : false,
  minify: !process.argv.includes("--watch"),
  logLevel: "info",
  logOverride: { "empty-import-meta": "silent" }, // the core is given its bytes; it never looks up a URL
  // The Rust core goes in gzipped (3 MB -> 1.1 MB): the plugin store warns above 5 MB. core.ts unzips it.
  plugins: [{ name: "gzip-core", setup(b) {
    b.onLoad({ filter: /tgsync_wasm_bg\.wasm$/ }, async (a) => ({ contents: gzipSync(await readFile(a.path), { level: 9, mtime: 0 }), loader: "binary" }));
  } }],
});
if (process.argv.includes("--watch")) await ctx.watch();
else { await ctx.rebuild(); await ctx.dispose(); }
