// Build tgsync web into web/dist/: a static site (no server of its own). `--test` also builds the
// in-browser test page (web/test.ts), which web/run-test.mjs opens in headless Chromium.
import esbuild from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";

const out = "web/dist";
const test = process.argv.includes("--test");
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/fonts`, { recursive: true });

await esbuild.build({
  entryPoints: { app: "web/app.ts", ...(test ? { test: "web/test.ts" } : {}) },
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022", "safari16"],
  loader: { ".wasm": "binary" }, // the Rust core and mtcute's crypto are inside the bundle
  outdir: out,
  // never a Telegram API key in a public site: the vault's owner types their own, invites carry it
  define: { TGSYNC_API: "null" },
  minify: !test,
  sourcemap: test ? "inline" : false,
  logLevel: "warning",
  logOverride: { "empty-import-meta": "silent" },
});

for (const f of ["index.html", "style.css", "sw.js", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable.png", "apple-touch-icon.png", "fonts/Vazirmatn.woff2", "fonts/OFL.txt", ...(test ? ["test.html"] : [])]) {
  await cp(`web/${f}`, `${out}/${f}`);
}
// IBM Plex Sans Arabic sets Persian and English alike; Plex Mono the small facts (times, sync state)
const fs = "node_modules/@fontsource";
for (const w of [400, 500, 600, 700]) for (const sub of ["arabic", "latin"]) await cp(`${fs}/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-${sub}-${w}-normal.woff2`, `${out}/fonts/plex-${sub}-${w}.woff2`);
for (const w of [400, 500]) await cp(`${fs}/ibm-plex-mono/files/ibm-plex-mono-latin-${w}-normal.woff2`, `${out}/fonts/plex-mono-${w}.woff2`);
await cp(`${fs}/ibm-plex-sans-arabic/LICENSE`, `${out}/fonts/Plex-OFL.txt`);
console.log(`built ${out}/`);
