// SPDX-License-Identifier: AGPL-3.0-or-later
// Live two-person test against REAL Telegram, through the plugin's own setup and sync code, with
// two accounts already logged in (tgsync settings in Obsidian, Advanced → Account).
//
// It makes a throwaway private group, then: start, invite, ask to join, let in, join, sync both
// ways, remove; then deletes the group. Tiny files; a few minutes because sends are paced.
//
//   npm run -s live                                  # accounts: default (owner) and b (friend)
//   npm run -s live -- --owner me --friend you [--keep]
//   npm run -s live -- --web                         # Telegram over WebSocket, as on phones
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { VaultHost } from "../src/node/host.ts";
import { nodePlatform } from "../src/node/platform.ts";
import { usePlatform } from "../src/platform.ts";
import { webMtcute } from "../../src/mobile.ts";
import { connect, resolveChat } from "../src/node/telegram.ts";
import { VaultSetup } from "../../src/setup.ts";
import { setConfigDir } from "../src/paths.ts";

setConfigDir(".obsidian"); // as in a default Obsidian vault

const { values: a } = parseArgs({ options: { owner: { type: "string", default: "default" }, friend: { type: "string", default: "b" }, keep: { type: "boolean" }, web: { type: "boolean" } } });
usePlatform(a.web ? { ...nodePlatform, mtcute: () => webMtcute(null) } : nodePlatform); // --web: the saved proxy is for TCP
const tmp = mkdtempSync(join(tmpdir(), "tgsync-live-"));
const A = join(tmp, "owner"), B = join(tmp, "friend");
const hostA = new VaultHost(A), hostB = new VaultHost(B);
const owner = new VaultSetup(A, hostA, () => a.owner!), friend = new VaultSetup(B, hostB, () => a.friend!);
const step = (s: string) => console.log(`== ${s}`);
const TG_HOME = join(homedir(), ".config", "tgsync"), RESTORE = "live-restore", MINE = "live-mine";
for (const p of [RESTORE, MINE]) if (existsSync(join(TG_HOME, p))) throw new Error(`${TG_HOME}/${p} exists: a test profile left behind; remove it first`);
/** A fresh profile logged in to the owner's Telegram account (another device of theirs). */
const ownerLogin = (p: string) => {
  mkdirSync(join(TG_HOME, p), { recursive: true });
  for (const f of ["telegram.json", "mtcute.session"]) copyFileSync(join(TG_HOME, a.owner!, f), join(TG_HOME, p, f));
};
let failed = false;

try {
  step("owner starts a vault");
  mkdirSync(A, { recursive: true });
  writeFileSync(join(A, "hello.md"), "hello\n");
  await owner.create();
  await hostA.use((v) => v.pushChanges());

  step("friend asks to join; owner lets them in as a viewer; friend joins by itself");
  const w = await friend.join(await owner.invite());
  assert.ok(w, "friend waits to be let in");
  const reqs = await hostA.use((v) => v.pendingRequests());
  assert.equal(reqs.length, 1, "owner sees one request");
  assert.ok(!reqs[0].fromMe, "another Telegram account: not marked as the owner's device");
  await owner.accept(reqs[0], "viewer");
  assert.equal(await friend.join(), null, "joined");
  assert.ok((await friend.members()).readOnly, "friend is a viewer");
  assert.equal(readFileSync(join(B, "hello.md"), "utf8"), "hello\n");

  step("a viewer's change stays on their device; as an editor it syncs");
  writeFileSync(join(B, "from-friend.md"), "hi\n");
  await hostB.use((v) => v.pushChanges());
  await hostA.use((v) => v.pullChanges());
  assert.ok(!existsSync(join(A, "from-friend.md")), "not uploaded by a viewer");
  await owner.setRole((await owner.members()).members.find((m) => !m.you)!.id, "editor");
  await hostB.use((v) => v.pushChanges());
  await hostA.use((v) => v.pullChanges());
  assert.equal(readFileSync(join(A, "from-friend.md"), "utf8"), "hi\n");

  step("owner hears the friend's next change at once (Telegram pushes it)");
  const heard = new Promise<void>((ok) => hostA.onNews(ok));
  writeFileSync(join(B, "push.md"), "now\n");
  const t0 = Date.now();
  await hostB.use((v) => v.pushChanges());
  await Promise.race([heard, new Promise((_, no) => setTimeout(() => no(new Error("no push from Telegram within 20 s")), 20_000))]);
  console.log(`   heard ${((Date.now() - t0) / 1000).toFixed(1)} s after the friend started uploading`);

  step("key backup: a new device (fresh profile, same Telegram login) restores it and is in at once, as the owner");
  const backup = await owner.keyBackup("live test password");
  const R = join(tmp, "restored"), hostR = new VaultHost(R);
  const restored = new VaultSetup(R, hostR, () => RESTORE);
  ownerLogin(RESTORE);
  try {
    const vaults = await restored.restoreKeys(backup, "live test password");
    assert.equal(await restored.join(vaults[0].code), null, "in at once, nobody let it in");
    assert.equal(readFileSync(join(R, "from-friend.md"), "utf8"), "hi\n");
    const t = await restored.members(), o = await owner.members();
    assert.ok(t.owner, "an owner, as before");
    assert.equal(t.members.find((m) => m.you)!.id, o.members.find((m) => m.you)!.id, "the same member");
    writeFileSync(join(R, "from-restored.md"), "back\n");
    await hostR.use((v) => v.pushChanges());
    await hostB.use((v) => v.pullChanges());
    assert.equal(readFileSync(join(B, "from-restored.md"), "utf8"), "back\n", "its changes reach the others");
  } finally { await hostR.close(); }

  step("another device on the owner's Telegram account asks to join: marked as theirs, let in as an owner");
  const M = join(tmp, "mine"), hostM = new VaultHost(M);
  const mine = new VaultSetup(M, hostM, () => MINE);
  ownerLogin(MINE);
  try {
    assert.ok(await mine.join(await owner.invite()), "waits to be let in");
    const ask = (await hostA.use((v) => v.pendingRequests())).find((r) => r.fromMe);
    assert.ok(ask, "the request is marked as the owner's own device");
    await owner.accept(ask, "owner");
    assert.equal(await mine.join(), null, "joined");
    assert.ok((await mine.members()).owner, "an owner");
  } finally { await hostM.close(); }

  step("owner removes the friend");
  const them = (await owner.members()).members.find((m) => !m.you)!;
  await owner.remove(them.id);
  await assert.rejects(hostB.use((v) => v.pullChanges()), /removed/);
  console.log("ALL PASSED");
} catch (e) {
  failed = true;
  console.log(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  await hostA.close();
  await hostB.close();
  const cfg = hostA.cfg();
  if (cfg) {
    const tg = await connect(a.owner!); // only the group's creator can delete it
    try {
      await tg.deleteSupergroup(await resolveChat(tg, String(cfg.chat), cfg.chat_peer as string | undefined));
      console.log("throwaway group deleted");
    } catch (e) {
      console.log(`could not delete the throwaway group (delete it by hand): ${e}`);
    } finally { await tg.destroy(); }
  }
  for (const p of [RESTORE, MINE]) rmSync(join(TG_HOME, p), { recursive: true, force: true });
  if (a.keep) console.log(`kept the test folders in ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
