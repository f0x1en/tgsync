// Build tgsync web into web/dist/: a static site (no server of its own). `--test` also builds the
// in-browser test page (web/test.ts), which web/run-test.mjs opens in headless Chromium.
// `--watch` (npm run web-dev): rebuild on every save, serve web/dist, and reload the open tab.
import esbuild from "esbuild";
import { watch } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";

const out = "web/dist";
const test = process.argv.includes("--test"), dev = process.argv.includes("--watch");
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/fonts`, { recursive: true });

const opts = {
  // dev: esbuild also handles style.css, so a CSS change reloads the tab too (its fonts stay as they are)
  entryPoints: { app: "web/app.ts", ...(test ? { test: "web/test.ts" } : {}), ...(dev ? { style: "web/style.css" } : {}) },
  ...(dev ? { external: ["fonts/*"] } : {}),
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
  // dev only: esbuild's server says when a build changed the files; the tab then reloads
  ...(dev ? { banner: { js: `new EventSource("/esbuild").addEventListener("change", () => location.reload());` } } : {}),
};

const STATIC = ["index.html", ...(dev ? [] : ["style.css"]), "sw.js", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable.png", "apple-touch-icon.png", ...(test ? ["test.html"] : [])];
const copyStatic = () => Promise.all(STATIC.map((f) => cp(`web/${f}`, `${out}/${f}`)));
await copyStatic();
// Estedad sets Persian and English alike (one variable file per script); Plex Mono the small facts (times, sync state)
const fs = "node_modules/@fontsource";
for (const sub of ["arabic", "latin"]) await cp(`${fs}-variable/estedad/files/estedad-${sub}-wght-normal.woff2`, `${out}/fonts/estedad-${sub}.woff2`);
for (const w of [400, 500]) await cp(`${fs}/ibm-plex-mono/files/ibm-plex-mono-latin-${w}-normal.woff2`, `${out}/fonts/plex-mono-${w}.woff2`);
await cp(`${fs}-variable/estedad/LICENSE`, `${out}/fonts/Estedad-OFL.txt`);
await cp(`${fs}/ibm-plex-mono/LICENSE`, `${out}/fonts/Plex-OFL.txt`);

if (dev) {
  const ctx = await esbuild.context(opts);
  await ctx.watch();
  const { port } = await ctx.serve({ servedir: out });
  // the plain files (index.html, icons) are copied, not bundled: copy them again on a change (reload by hand)
  watch("web", (_, f) => { if (STATIC.includes(f)) void copyStatic(); });
  console.log(`watching web/: open http://localhost:${port}/?demo (reloads itself on every save; Ctrl+C stops)`);
} else {
  await esbuild.build(opts);
  console.log(`built ${out}/`);
}
