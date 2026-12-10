// SPDX-License-Identifier: AGPL-3.0-or-later
// In-browser tests of the web platform (OPFS files, tab lock) and of two vaults syncing through an
// in-memory group, with real OPFS folders. web/run-test.mjs opens web/dist/test.html headless and
// reads the result this page posts to /result.
import { newIdentity } from "../host/src/crypto.ts";
import { setConfigDir } from "../host/src/paths.ts";
import { FakeChannel } from "../host/src/transport.ts";
import { Vault } from "../host/src/vault.ts";
import { w } from "../host/src/core.ts";
import { LockBusy } from "../host/src/platform.ts";
import { OpfsFiles, tabLock, vaultDir } from "./platform.ts";

setConfigDir(".obsidian");
const enc = new TextEncoder(), dec = new TextDecoder();
const log: string[] = [];
let failed = 0;

function eq(a: unknown, b: unknown, what: string): void {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  if (x !== y) throw new Error(`${what}: got ${x}, want ${y}`);
}

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); log.push(`ok   ${name}`); } catch (e) { failed++; log.push(`FAIL ${name}: ${(e as Error).stack ?? e}`); }
}

async function fresh(name: string): Promise<OpfsFiles> {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle("vaults", { create: true });
  await top.removeEntry(name, { recursive: true }).catch(() => {});
  return new OpfsFiles(vaultDir(name));
}

async function all(f: OpfsFiles, dir = ""): Promise<string[]> {
  const { files, dirs } = await f.list(dir);
  const out = files.map((n) => (dir ? `${dir}/${n}` : n));
  for (const d of dirs) if (d !== ".tgsync") out.push(...await all(f, dir ? `${dir}/${d}` : d));
  return out.sort();
}

await test("files: write, stat, read, list, overwrite, chunks, remove", async () => {
  const f = await fresh("t-files");
  await f.write("a/b/note.md", enc.encode("hello"), Date.now());
  eq((await f.stat("a/b/note.md"))?.type, "file", "stat file");
  eq((await f.stat("a/b/note.md"))?.size, 5, "size");
  eq((await f.stat("a/b"))?.type, "dir", "stat dir");
  eq(await f.stat("a/missing.md"), null, "missing");
  eq(await f.stat("a/b/note.md/x"), null, "under a file");
  eq(dec.decode(await f.read("a/b/note.md")), "hello", "read");
  await f.write("a/b/note.md", enc.encode("hello again"), Date.now());
  eq(dec.decode(await f.read("a/b/note.md")), "hello again", "overwrite");
  eq(await f.list("a/b"), { files: ["note.md"], dirs: [] }, "no temp file left");
  const parts: string[] = [];
  for await (const c of f.readChunks("a/b/note.md", 4)) parts.push(dec.decode(c));
  eq(parts, ["hell", "o ag", "ain"], "chunks");
  eq(await f.rmdirIfEmpty("a/b"), false, "not empty");
  await f.remove("a/b/note.md");
  eq(await f.rmdirIfEmpty("a/b"), true, "empty");
  eq((await f.list("a")).dirs, [], "gone");
});

await test("files: writing over a file swaps it in place; readers never find it missing", async () => {
  const f = await fresh("t-over");
  await f.write("a.md", enc.encode("old"), 0);
  let missing = 0, stop = false;
  const watch = (async () => { while (!stop) { if (!(await f.stat("a.md"))) missing++; await new Promise((r) => window.setTimeout(r, 0)); } })();
  for (let i = 0; i < 30; i++) await f.write("a.md", enc.encode(`new ${i}`), 0);
  stop = true;
  await watch;
  eq(dec.decode(await f.read("a.md")), "new 29", "text");
  eq(await all(f), ["a.md"], "files");
  eq(missing, 0, "times a.md was missing");
});

await test("files: aborted writer leaves nothing", async () => {
  const f = await fresh("t-abort");
  const wr = await f.writer("x.bin");
  await wr.write(new Uint8Array([1, 2, 3]));
  await wr.abort();
  eq(await f.list(""), { files: [], dirs: [] }, "nothing");
});

await test("tab lock: second holder is refused until release", async () => {
  const release = await tabLock("t-lock");
  let busy = false;
  try { (await tabLock("t-lock"))(); } catch (e) { busy = e instanceof LockBusy; }
  eq(busy, true, "busy");
  release();
  await new Promise((r) => window.setTimeout(r, 0));
  (await tabLock("t-lock"))();
});

await test("two vaults in OPFS: create, join, sync, merge both edits", async () => {
  const ch = new FakeChannel();
  const fa = await fresh("t-alice"), fb = await fresh("t-bob");
  const ia = await newIdentity(), ib = await newIdentity();
  await fa.write("Notes/plan.md", enc.encode("line 1\nline 2\nline 3\n"), Date.now());
  await fa.write("img/pic.png", new Uint8Array(3000).map((_, i) => i % 251), Date.now());
  const a = await Vault.create(fa, ia, ch.transport(), "alice");
  await a.pushChanges();
  await a.addMember(ib.recipient, "bob", w.signerOf(ib.signing));
  const b = await Vault.join(fb, ib, ch.transport(), a.vaultId!);
  await b.pullChanges();
  eq(await all(fb), [".tgsyncignore", "Notes/plan.md", "img/pic.png"], "bob got the files");
  eq(await fb.read("img/pic.png"), await fa.read("img/pic.png"), "binary same");

  await fa.write("Notes/plan.md", enc.encode("line 1 (alice)\nline 2\nline 3\n"), Date.now());
  await fb.write("Notes/plan.md", enc.encode("line 1\nline 2\nline 3 (bob)\n"), Date.now());
  await a.pushChanges();
  await b.pushChanges(); await b.pullChanges();
  await a.pullChanges();
  const want = "line 1 (alice)\nline 2\nline 3 (bob)\n";
  eq(dec.decode(await fa.read("Notes/plan.md")), want, "alice merged");
  eq(dec.decode(await fb.read("Notes/plan.md")), want, "bob merged");

  await fb.remove("img/pic.png");
  await b.pushChanges();
  await a.pullChanges();
  eq(await fa.stat("img/pic.png"), null, "delete reached alice");
  eq((await a.deleted()).map((d) => d.path), ["img/pic.png"], "in deleted list");
});

log.push(failed ? `${failed} FAILED` : "ALL PASSED");
document.body.textContent = log.join("\n");
await fetch("/result", { method: "POST", body: log.join("\n") }).catch(() => {});
