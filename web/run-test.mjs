// Serve web/dist on localhost (OPFS needs a secure context), open test.html in headless Chromium,
// print what the page reports, exit 1 on failure. Build first: `node web/build.mjs --test`.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const browser = process.env.CHROME || "chromium";
let done;
const result = new Promise((r) => { done = r; });

const server = createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/result") {
    let body = "";
    for await (const c of req) body += c;
    res.end();
    done(body);
    return;
  }
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^\/+/, "") || "index.html";
  try {
    const data = await readFile(join("web/dist", path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));

const profile = mkdtempSync(join(tmpdir(), "tgsync-web-test-"));
const url = `http://localhost:${server.address().port}/test.html`;
// CI runners block Chrome's sandbox (no user namespaces); the page is our own test page on localhost
const chrome = spawn(browser, ["--headless=new", "--no-first-run", "--no-default-browser-check", ...(process.env.CI ? ["--no-sandbox"] : []), `--user-data-dir=${profile}`, url], { stdio: "ignore" });
chrome.on("error", (e) => done(`FAIL could not start ${browser} (set CHROME to a Chrome or Chromium binary): ${e.message}`));
const timeout = setTimeout(() => done("FAIL timeout: no result in 120 s"), 120_000);

const text = await result;
clearTimeout(timeout);
if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill(); await new Promise((r) => chrome.once("exit", r)); }
server.close();
// Chrome's helpers can still be writing the profile for a moment: retry, and never fail the tests over it
try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in /tmp */ }
console.log(text);
process.exit(/ALL PASSED$/.test(text) ? 0 : 1);
