// SPDX-License-Identifier: AGPL-3.0-or-later
// The per-profile store of our last record number in each vault (it must survive a re-join).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { seqStore } from "../src/node/home.ts";
import { hasLogin, loadCreds, logOut, saveCreds, telegramMe } from "../src/node/telegram.ts";
import { usePlatform, type Store } from "../src/platform.ts";

const data = new Map<string, string>();
const store: Store = { get: (k) => data.get(k) ?? null, set: (k, t) => { data.set(k, t); }, add: () => false };
usePlatform({ store } as any);

test("record numbers: one entry per vault, never go down, older seqs.json still counts", () => {
  const s = seqStore("p");
  assert.equal(s.get("aa11"), 0);
  s.set("aa11", 5);
  s.set("aa11", 3); // never lower
  s.set("bb22", 9);
  assert.deepEqual([s.get("aa11"), s.get("bb22")], [5, 9]);
  assert.equal(data.get("p/seqs/aa11"), "5", "same layout as the files of older versions");
  store.set("p/seqs.json", JSON.stringify({ cc33: 7, aa11: 2 }));
  assert.deepEqual([seqStore("p").get("cc33"), seqStore("p").get("aa11")], [7, 5]);
  store.set("p/seqs/bb22", "garbage");
  assert.throws(() => s.get("bb22"), /damaged/);
  assert.throws(() => s.get("../x"), /unexpected vault id/);
});

test("log out: the login is gone, the API key stays; offline it still ends here", async () => {
  saveCreds("lo", { api_id: 1, api_hash: "h", proxy: null });
  store.set("lo/mtcute.session", "session");
  store.set("lo/telegram-me.json", JSON.stringify({ id: 42, name: "Sam", username: null }));
  assert.ok(hasLogin("lo"));
  assert.deepEqual(telegramMe("lo"), { id: 42, name: "Sam", username: null });
  assert.equal(await logOut("lo"), false, "Telegram not reachable here: not told");
  assert.ok(!hasLogin("lo"));
  assert.equal(telegramMe("lo"), null, "the account is forgotten too");
  assert.equal(loadCreds("lo")?.api_id, 1);
});

test("reading a small file in chunks does not allocate a whole chunk (hashing 20 000 notes stays fast)", async () => {
  const { NodeFiles } = await import("../src/node/files.ts");
  const dir = mkdtempSync(join(tmpdir(), "tgsync-files-"));
  try {
    writeFileSync(join(dir, "n.md"), "a small note");
    const parts: Uint8Array[] = [];
    for await (const p of new NodeFiles(dir).readChunks("n.md", 32 * 1024 * 1024)) parts.push(p);
    assert.equal(Buffer.concat(parts).toString(), "a small note");
    assert.ok(parts.every((p) => p.buffer.byteLength <= 64 * 1024), `buffer of ${parts[0].buffer.byteLength} bytes`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
