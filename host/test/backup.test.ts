// SPDX-License-Identifier: AGPL-3.0-or-later
// Key backup: round trip through a password, wrong password, never replacing keys a vault uses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeBackup, readBackup, restoreBackup } from "../src/node/backup.ts";
import { initIdentity, loadIdentity, seqStore } from "../src/node/home.ts";
import { loadCreds, saveCreds } from "../src/node/telegram.ts";
import { encodeInvite } from "../src/protocol.ts";
import { usePlatform, type Store } from "../src/platform.ts";

const data = new Map<string, string>();
const store: Store = {
  get: (k) => data.get(k) ?? null,
  set: (k, t) => { data.set(k, t); },
  add: (k, t) => (data.has(k) ? false : (data.set(k, t), true)),
};
usePlatform({ store } as any);

const vid = "ab".repeat(16);
const code = encodeInvite({ link: "https://t.me/+abc", vaultId: vid, fingerprint: "1234 5678", api: null });

test("backup: keys, record numbers and API key come back on a new device; wrong password refused", async () => {
  const me = await initIdentity("old");
  seqStore("old").set(vid, 41);
  saveCreds("old", { api_id: 7, api_hash: "h", proxy: "socks5://x" });
  const text = await makeBackup("old", "correct horse", [{ name: "Notes", code }]);
  assert.match(text, /^-----BEGIN AGE ENCRYPTED FILE-----/);
  assert.ok(!text.includes(me.secret.slice(15)), "the key is not readable without the password");
  await assert.rejects(readBackup(text, "wrong horse"), /Wrong password/);
  await assert.rejects(readBackup("hello", "correct horse"), /not a tgsync key backup/);
  await assert.rejects(makeBackup("old", "short", []), /at least 8/);

  const b = await readBackup(text, "correct horse");
  assert.deepEqual(b.vaults, [{ name: "Notes", code, seq: 41 }]);
  await restoreBackup("new", b, false);
  const got = await loadIdentity("new");
  assert.deepEqual([got.id, got.signing], [me.id, me.signing]);
  assert.equal(seqStore("new").get(vid), 41);
  assert.deepEqual(loadCreds("new"), { api_id: 7, api_hash: "h", proxy: null }, "API key, not the proxy");
});

test("backup: other keys a vault here uses are never replaced; unused ones are kept aside", async () => {
  await initIdentity("a");
  const b = await readBackup(await makeBackup("a", "password1", []), "password1");
  const other = await initIdentity("b");
  await assert.rejects(restoreBackup("b", b, true), /already uses other keys/);
  assert.equal((await loadIdentity("b")).id, other.id);
  await restoreBackup("b", b, false);
  assert.equal((await loadIdentity("b")).id, (await loadIdentity("a")).id);
  const aside = [...data.keys()].filter((k) => k.startsWith("b/identity.age-key.replaced-"));
  assert.equal(aside.length, 1);
  assert.ok(data.get(aside[0])!.includes(other.secret));
  await restoreBackup("a", b, true); // the same keys: fine even in use
});
