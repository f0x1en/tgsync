// SPDX-License-Identifier: AGPL-3.0-or-later
// The engine, two people on an in-memory group with real folders (ported from tests/test_sync.py).
import { createHash, createPrivateKey, sign } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { newIdentity } from "../src/crypto.ts";
import { makeIgnore, defaultIgnore, setConfigDir } from "../src/paths.ts";
setConfigDir(".obsidian");
import { NodeFiles } from "../src/node/files.ts";
import { FakeChannel, OfflineError } from "../src/transport.ts";
import { DEVICE_IGNORE_FILE, ENGINE_FILE, NOTES_DIR, Vault } from "../src/vault.ts";
import { deviceIgnore } from "../../src/choices.ts";
import { w } from "../src/core.ts";
import { KIND } from "../src/protocol.ts";
import { union } from "../src/union.ts";

const V = JSON.parse(readFileSync(new URL("../../spec/vectors.json", import.meta.url), "utf8"));

class Peer {
  vault!: Vault;
  constructor(public root: string) {}
  async write(rel: string, data: string | Uint8Array) {
    await mkdir(dirname(join(this.root, rel)), { recursive: true });
    await writeFile(join(this.root, rel), data);
  }
  read = (rel: string) => readFile(join(this.root, rel), "utf8");
  exists = (rel: string) => stat(join(this.root, rel)).then(() => true, () => false);
  async files(dir = ""): Promise<string[]> {
    const out: string[] = [];
    for (const e of await readdir(join(this.root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (e.name !== ".tgsync") out.push(...await this.files(rel)); }
      else if (e.name !== ".tgsyncignore") out.push(rel);
    }
    return out.sort();
  }
}

async function pair(): Promise<{ a: Peer; b: Peer; ch: FakeChannel; cleanup: () => Promise<void> }> {
  const tmp = await mkdtemp(join(tmpdir(), "tgsync-ts-"));
  const ch = new FakeChannel();
  const a = new Peer(join(tmp, "alice")), b = new Peer(join(tmp, "bob"));
  const ia = await newIdentity(), ib = await newIdentity();
  await mkdir(a.root); await mkdir(b.root);
  a.vault = await Vault.create(new NodeFiles(a.root), ia, ch.transport("alice"), "alice");
  await a.vault.addMember(ib.recipient, "bob", w.signerOf(ib.signing));
  b.vault = await Vault.join(new NodeFiles(b.root), ib, ch.transport("bob"), a.vault.vaultId!);
  return { a, b, ch, cleanup: () => rm(tmp, { recursive: true, force: true }) };
}

/** What the old `tgsync sync` did: push, then pull. */
async function sync(p: Peer) {
  const r = await p.vault.pushChanges();
  const r2 = await p.vault.pullChanges();
  return { ...r2, pushed_paths: r.pushed_paths, conflicts: [...r.conflicts, ...r2.conflicts] };
}

test("ignore rules match Python's", () => {
  assert.equal(defaultIgnore(".obsidian"), V.ignore.default);
  const ig = makeIgnore(V.ignore.extra);
  for (const c of V.ignore.cases) assert.equal(ig(c.path), c.ignored, c.path);
});

test("joining a vault whose .tgsyncignore was edited: no false conflict", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "tgsync-ts-"));
  const ch = new FakeChannel();
  const a = new Peer(join(tmp, "alice")), b = new Peer(join(tmp, "bob"));
  const ib = await newIdentity();
  await mkdir(a.root); await mkdir(b.root);
  a.vault = await Vault.create(new NodeFiles(a.root), await newIdentity(), ch.transport(), "alice");
  await a.write(".tgsyncignore", "private/\n");
  await a.vault.pushChanges();
  await a.vault.addMember(ib.recipient, "bob", w.signerOf(ib.signing));
  b.vault = await Vault.join(new NodeFiles(b.root), ib, ch.transport(), a.vault.vaultId!);
  const r = await b.vault.pullChanges();
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual(r.skipped, []);
  assert.equal(await readFile(join(b.root, ".tgsyncignore"), "utf8"), "private/\n");
  await rm(tmp, { recursive: true, force: true });
});

test("roundtrip, small files batched into one message, big file in chunks", async () => {
  const { a, b, ch, cleanup } = await pair();
  for (let i = 0; i < 50; i++) await a.write(`n/${i}.md`, `note ${i}`);
  const big = new Uint8Array(700_000).map((_, i) => i % 251);
  await a.write("big.bin", big);
  const before = ch.sent;
  await a.vault.pushChanges(300_000);
  assert.equal(ch.sent - before, 1 + 3); // one record for 51 entries + 3 chunks
  await b.vault.pullChanges();
  assert.deepEqual(await b.files(), await a.files());
  assert.deepEqual(new Uint8Array(await readFile(join(b.root, "big.bin"))), big);
  await cleanup();
});

test("pull uploads nothing, push touches no local files", async () => {
  const { a, b, ch, cleanup } = await pair();
  await b.write("draft.md", "mine");
  const before = ch.sent;
  await b.vault.pullChanges();
  assert.equal(ch.sent, before);
  await a.write("x.md", "from alice");
  await a.vault.pushChanges();
  await b.vault.pushChanges();
  assert.equal(await b.exists("x.md"), false);
  await a.vault.pullChanges();
  assert.equal(await a.read("draft.md"), "mine");
  await cleanup();
});

test("edits and deletes propagate", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "1");
  await sync(a); await sync(b);
  await a.write("n.md", "2");
  await sync(a); await sync(b);
  assert.equal(await b.read("n.md"), "2");
  await unlink(join(b.root, "n.md"));
  await sync(b); await sync(a);
  assert.equal(await a.exists("n.md"), false);
  await cleanup();
});

test("both edit the same note: the edits merge, no conflict copy", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "first line\nsecond line\n");
  await sync(a); await sync(b);
  await a.write("n.md", "first line, by alice\nsecond line\n");
  await b.write("n.md", "first line\nsecond line\nthird line, by bob\n");
  await sync(a);
  const rb = await sync(b);
  await sync(a);
  assert.equal(rb.conflicts.length, 0);
  assert.deepEqual(await a.files(), ["n.md"]);
  assert.equal(await a.read("n.md"), "first line, by alice\nsecond line\nthird line, by bob\n");
  assert.equal(await b.read("n.md"), await a.read("n.md"));
  await cleanup();
});

test("both edit the same binary file: conflict copy, nothing lost", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.bin", "base");
  await sync(a); await sync(b);
  await a.write("n.bin", "alice edit");
  await b.write("n.bin", "bob edit");
  await sync(a);
  const rb = await sync(b);
  await sync(a);
  assert.equal(rb.conflicts.length, 1);
  assert.deepEqual(await a.files(), await b.files());
  const all = await Promise.all((await a.files()).map((f) => a.read(f)));
  assert.ok(all.includes("alice edit") && all.includes("bob edit"));
  await cleanup();
});

test("an edit beats a delete", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("k.md", "v1");
  await sync(a); await sync(b);
  await unlink(join(a.root, "k.md"));
  await b.write("k.md", "bob kept working");
  await sync(a); await sync(b); await sync(a);
  assert.equal(await a.read("k.md"), "bob kept working");
  await cleanup();
});

test("rename uploads no content again", async () => {
  const { a, b, ch, cleanup } = await pair();
  await a.write("big.bin", new Uint8Array(300_000).fill(7));
  await sync(a); await sync(b);
  await mkdir(join(a.root, "moved"));
  await rename(join(a.root, "big.bin"), join(a.root, "moved/big.bin"));
  const before = ch.sent;
  await a.vault.pushChanges();
  assert.equal(ch.sent - before, 1);
  await sync(b);
  assert.deepEqual(await b.files(), ["moved/big.bin"]);
  await cleanup();
});

test("empty folders sync and delete", async () => {
  const { a, b, cleanup } = await pair();
  await mkdir(join(a.root, "ideas/later"), { recursive: true });
  await sync(a); await sync(b);
  assert.ok((await stat(join(b.root, "ideas/later"))).isDirectory());
  await rmdir(join(b.root, "ideas/later"));
  await sync(b); await sync(a);
  assert.equal(await a.exists("ideas/later"), false);
  await cleanup();
});

test("status warns when someone else changed your file; log says who", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("plan.md", "v1");
  await sync(a); await sync(b);
  await b.write("plan.md", "bob's idea");
  await a.write("plan.md", "alice's idea");
  await a.vault.pushChanges();
  await b.vault.fetchChanges();
  assert.deepEqual(await b.vault.incoming(), [{ op: "put", path: "plan.md", who: "alice", also_local: true }]);
  assert.equal(await b.read("plan.md"), "bob's idea");
  const log = await b.vault.log("plan.md");
  assert.deepEqual(log.map((r) => r.who), ["alice", "alice"]);
  await cleanup();
});

test("removed member cannot read new files; late joiner gets full history", async () => {
  const { a, b, ch, cleanup } = await pair();
  await a.write("old.md", "before");
  await sync(a); await sync(b);
  await b.write("bob.md", "mine");
  await sync(b); await sync(a);
  await a.vault.removeMember("bob");
  assert.equal((await a.vault.log("bob.md"))[0].who, "bob", "a removed member's changes keep their name");
  await a.write("secret.md", "after");
  await sync(a);
  await assert.rejects(b.vault.pullChanges(), /removed/);
  assert.equal(await b.exists("secret.md"), false);
  const c = new Peer(join(dirname(a.root), "carol"));
  await mkdir(c.root);
  const ic = await newIdentity();
  await a.vault.addMember(ic.recipient, "carol", w.signerOf(ic.signing));
  c.vault = await Vault.join(new NodeFiles(c.root), ic, ch.transport(), a.vault.vaultId!);
  await c.vault.pullChanges();
  assert.deepEqual(await c.files(), ["bob.md", "old.md", "secret.md"]);
  assert.equal((await c.vault.log("bob.md"))[0].who, "bob", "also for someone who joined after");
  await cleanup();
});

test("one long text sent in pieces is one history entry; a longer pause or someone else's edit begins a new one", async () => {
  const { a, b, cleanup } = await pair();
  const put = async (d: typeof a, text: string) => { await d.write("long.md", text); await sync(d); };
  await put(a, "an example of a lo\n");
  await put(a, "an example of a long text, i'm ty\n");
  await put(a, "an example of a long text, i'm typing\n");
  await sync(b);
  await put(b, "an example of a long text, i'm typing\nbob\n");
  await sync(a);
  await put(a, "an example of a long text, i'm typing\nbob\nalice\n");
  const each = await a.vault.log("long.md"), some = await a.vault.log("long.md", 50, [], "", 300);
  assert.equal(each.length, 5);
  assert.deepEqual(some.map((r) => [r.first, r.rev]), [[each[0].rev, each[0].rev], [each[1].rev, each[1].rev], [each[4].rev, each[2].rev]]);
  const alice = each[0].by;
  assert.equal((await a.vault.log("long.md", 50, [], alice, 300)).length, 2, "bob's edit still parts them when only alice's are listed");
  const log = (a.vault as any).state.d.log.filter((r: any) => r[5] === "long.md").sort((x: any, y: any) => x[0] - y[0]);
  log[0][2] -= 1000; // the first piece, long before the second
  assert.equal((await a.vault.log("long.md", 50, [], "", 300)).length, 4);
  await cleanup();
});

test("history filters (person, folder) apply before the limit, so older rows still show", async () => {
  const { a, b, cleanup } = await pair();
  await b.write("d/old.md", "bob");
  await sync(b);
  await unlink(join(b.root, "d/old.md"));
  await sync(b); await sync(a);
  await a.write("new.md", "alice");
  await a.write("d/gone.md", "x");
  await sync(a);
  await unlink(join(a.root, "d/gone.md"));
  await sync(a);
  const bob = a.vault.members.find((m) => m.name === "bob")!.id!;
  assert.deepEqual((await a.vault.log("", 1, [], bob)).map((r) => r.path), ["d/old.md"], "bob's, though alice's are newer");
  assert.deepEqual((await a.vault.deleted(1, "d")).map((r) => r.path), ["d/gone.md"], "the newest delete in d");
  assert.deepEqual((await a.vault.deleted(1, "d", bob)).map((r) => r.path), ["d/old.md"], "bob's, though alice's is newer");
  assert.deepEqual(await a.vault.deleted(1, "nope"), []);
  await cleanup();
});

test("state survives reopening the vault", async () => {
  const { a, ch, cleanup } = await pair();
  await a.write("n.md", "x");
  await sync(a);
  const again = await Vault.open(new NodeFiles(a.root), a.vault.me, ch.transport());
  assert.equal(again.members.length, 2);
  assert.deepEqual((await again.status()).pending, []);
  await cleanup();
});

test("huge files stream: never read or written whole, verified byte for byte", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "tgsync-big-"));
  const ch = new FakeChannel();
  const A = join(tmp, "a"), B = join(tmp, "b");
  await mkdir(A); await mkdir(B);
  const whole: string[] = [];
  const spy = (root: string) => {
    const f = new NodeFiles(root);
    const read = f.read.bind(f), write = f.write.bind(f);
    f.read = async (p) => { const d = await read(p); if (d.length > 1_000_000) whole.push(`read ${p}`); return d; };
    f.write = async (p, d, m) => { if (d.length > 1_000_000) whole.push(`write ${p}`); return write(p, d, m); };
    return f;
  };
  const ia = await newIdentity(), ib = await newIdentity();
  const a = await Vault.create(spy(A), ia, ch.transport(), "a");
  await a.addMember(ib.recipient, "b", w.signerOf(ib.signing));
  const b = await Vault.join(spy(B), ib, ch.transport(), a.vaultId!);
  const big = new Uint8Array(5 * 1024 * 1024 + 123).map((_, i) => (i * 7919) % 256);
  await writeFile(join(A, "video.bin"), big);
  const rep = await a.pushChanges(1024 * 1024);
  assert.deepEqual(rep.pushed_paths.sort(), [".tgsyncignore", "video.bin"]);
  assert.equal([...ch.messages.values()].filter(([k]) => k === "c").length, 6);
  await b.pullChanges();
  assert.deepEqual(new Uint8Array(await readFile(join(B, "video.bin"))), big);
  assert.deepEqual((await b.status()).pending, []);
  assert.deepEqual(whole, []);
  await rm(tmp, { recursive: true, force: true });
});

test("only admins change members; ownership passes on", async () => {
  const { a, b, ch, cleanup } = await pair();
  const ic = await newIdentity();
  await assert.rejects(b.vault.addMember(ic.recipient, "carol", w.signerOf(ic.signing)), /only an admin/);
  await a.vault.setRole("bob", "owner");
  await b.vault.pull();
  assert.ok(b.vault.isAdmin && b.vault.isOwner);
  await b.vault.addMember(ic.recipient, "carol", w.signerOf(ic.signing));
  await a.vault.setRole("alice", "editor");
  await a.vault.pull();
  assert.ok(!a.vault.isAdmin);
  assert.deepEqual(a.vault.members.map((m) => [m.name, m.admin, m.owner]), [["alice", false, false], ["bob", true, true], ["carol", false, false]]);
  const before = ch.sent;
  await assert.rejects(a.vault.removeMember("carol"), /only an admin/);
  assert.equal(ch.sent, before, "nothing was posted");
  await cleanup();
});

test("a push cut off by the network is simply retried; nothing is lost or doubled", async () => {
  const { a, b, ch, cleanup } = await pair();
  await a.write("x.md", "one\n");
  await a.write("y.bin", "two");
  const send = a.vault.transport.send;
  let fail = true;
  a.vault.transport.send = async (kind, data) => {
    if (kind === "r" && fail) { fail = false; throw new Error("network down"); }
    return send(kind, data);
  };
  await assert.rejects(a.vault.pushChanges(), /network down/);
  const again = await a.vault.pushChanges();
  assert.deepEqual(again.pushed_paths.sort(), [".tgsyncignore", "x.md", "y.bin"]);
  assert.deepEqual((await a.vault.pushChanges()).pushed_paths, []);
  await sync(b);
  assert.equal(await b.read("x.md"), "one\n");
  assert.equal(await b.read("y.bin"), "two");
  assert.deepEqual((await b.vault.status()).problems, []);
  await cleanup();
});

test("restore brings back an old version of a binary file from the group", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("pic.bin", "v1");
  await sync(a);
  await a.write("pic.bin", "v2");
  await sync(a);
  await sync(b);
  const vers = await b.vault.versions("pic.bin");
  assert.equal(vers.length, 2);
  await b.vault.restoreVersion("pic.bin", vers[1].rev);   // the older one
  assert.equal(await b.read("pic.bin"), "v1");
  await sync(b); await sync(a);
  assert.equal(await a.read("pic.bin"), "v1");
  await cleanup();
});

test("a synced file that cannot be read right now is never pushed as a delete", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("busy.md", "v1\n");
  await sync(a); await sync(b);
  await a.write("busy.md", "v2, being saved\n");
  const files: any = (a.vault as any).files;
  const read = files.read.bind(files);
  files.read = async (p: string) => { if (p === "busy.md") throw new Error("EBUSY: locked by another app"); return read(p); };
  const rep = await a.vault.pushChanges();
  assert.ok(rep.skipped.some((s) => s.startsWith("busy.md:")), JSON.stringify(rep.skipped));
  assert.ok(!rep.pushed_paths.includes("busy.md"));
  await sync(b);
  assert.equal(await b.read("busy.md"), "v1\n", "bob still has it");
  files.read = read;
  await sync(a); await sync(b);
  assert.equal(await b.read("busy.md"), "v2, being saved\n");
  await cleanup();
});

test("a note with a byte-order mark syncs", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("bom.md", "﻿hello\n");
  await sync(a); await sync(b);
  assert.equal(await b.read("bom.md"), "﻿hello\n");
  assert.deepEqual((await b.vault.status()).problems, []);
  await cleanup();
});

test("a file stored under a decomposed (NFD) name is read and kept, not deleted", async () => {
  const { a, b, cleanup } = await pair();
  const nfd = "café.md", nfc = "café.md";
  await a.write(nfd, "from a mac\n");
  await sync(a); await sync(b);
  assert.equal(await b.read(nfc), "from a mac\n");
  assert.deepEqual((await a.vault.pendingChanges()).map((c) => [c.op, c.path]), []);
  await a.write(nfd, "edited\n");
  await sync(a); await sync(b);
  assert.equal(await b.read(nfc), "edited\n");
  assert.ok(await a.exists(nfd));
  await cleanup();
});

test("a re-joined folder continues the profile's record numbers (never reuses one)", async () => {
  const { a, ch, cleanup } = await pair();
  const seqs = new Map<string, number>();
  const me: any = (a.vault as any).me;
  me.seqs = { get: (v: string) => seqs.get(v) ?? 0, set: (v: string, n: number) => seqs.set(v, n) };
  await a.write("one.md", "1\n");
  await a.vault.pushChanges();
  const used = seqs.get(a.vault.vaultId!)!;
  assert.ok(used >= 1);
  // A fresh folder for the same person and vault (as after a re-join) starts from the stored seq.
  const dir = await mkdtemp(join(tmpdir(), "tgsync-rejoin-"));
  const v = await Vault.join(new NodeFiles(dir), me, ch.transport(), a.vault.vaultId!);
  assert.equal(v.engine.sentSeq(), used);
  await rm(dir, { recursive: true, force: true });
  await cleanup();
});

test("a join request posted again with someone else's signing key is refused", async () => {
  const { a, ch, cleanup } = await pair();
  const carol = await newIdentity(), mallory = await newIdentity();
  await Vault.postJoinRequest(ch.transport(), carol, a.vault.vaultId!, "carol");
  // mallory replays carol's key with her own signing key
  await Vault.postJoinRequest(ch.transport(), { ...carol, signing: mallory.signing }, a.vault.vaultId!, "carol");
  const reqs = await a.vault.pendingRequests();
  assert.equal(reqs.length, 1);
  assert.ok(reqs[0].conflict);
  await assert.rejects(a.vault.acceptRequest(reqs[0]), /different signing keys/);
  await cleanup();
});

test("join requests: a second look reads only newer messages, and still checks new ones against the old", async () => {
  const { a, ch, cleanup } = await pair();
  const carol = await newIdentity(), mallory = await newIdentity();
  await Vault.postJoinRequest(ch.transport(), carol, a.vault.vaultId!, "carol");
  assert.deepEqual((await a.vault.pendingRequests()).map((r) => [r.name, r.conflict]), [["carol", false]]);
  const tr: any = a.vault.transport, from: number[] = [], it = tr.iterAfter.bind(tr);
  tr.iterAfter = (id: number) => { from.push(id); return it(id); };
  await Vault.postJoinRequest(ch.transport(), { ...carol, signing: mallory.signing }, a.vault.vaultId!, "carol");
  assert.deepEqual((await a.vault.pendingRequests()).map((r) => [r.name, r.conflict]), [["carol", true]]);
  assert.ok(from.length && from.every((id) => id > 0), "never from the group's start again");
  // Obsidian started again: what was read before is still known
  const again = await Vault.open(new NodeFiles(a.root), a.vault.me, tr), fetched: number[] = [], get = tr.fetch.bind(tr);
  tr.fetch = (id: number) => { fetched.push(id); return get(id); };
  from.length = 0;
  assert.deepEqual((await again.pendingRequests()).map((r) => [r.name, r.conflict]), [["carol", true]]);
  assert.ok(from.length && from.every((id) => id > 0) && !fetched.length, `after a restart too: ${from}, ${fetched}`);
  await cleanup();
});

test("a join request from my own Telegram account is marked; people are let in with a role", async () => {
  const { a, ch, cleanup } = await pair();
  const phone = await newIdentity(), carol = await newIdentity();
  await Vault.postJoinRequest(ch.transport("alice"), phone, a.vault.vaultId!, "alice phone");
  await Vault.postJoinRequest(ch.transport("carol"), carol, a.vault.vaultId!, "carol");
  const reqs = await a.vault.pendingRequests();
  assert.deepEqual(reqs.map((r) => [r.name, r.fromMe]), [["alice phone", true], ["carol", false]]);
  await a.vault.acceptRequest(reqs[0], "owner");
  await a.vault.acceptRequest(reqs[1], "viewer");
  assert.deepEqual(a.vault.members.map((m) => [m.name, m.role]), [["alice", "owner"], ["bob", "editor"], ["alice phone", "owner"], ["carol", "viewer"]]);
  await cleanup();
});

test("a descriptor from a newer tgsync stops the sync with 'Update tgsync'", async () => {
  const { a, b, ch, cleanup } = await pair();
  const post = (d: string) => ch.transport().send(KIND.descriptor, new TextEncoder().encode(d));
  await post("{}");
  await post('{"v":4}');
  await b.vault.pullChanges(); // not from an admin: skipped

  const { me, vaultId } = a.vault;
  const d = { signer: w.signerOf(me.signing!), v: 4, vault_id: vaultId };
  const key = createPrivateKey({ key: Buffer.from("302e020100300506032b657004220420" + me.signing, "hex"), format: "der", type: "pkcs8" });
  const sig = sign(null, Buffer.from("tgsync/desc/v2" + JSON.stringify(d)), key).toString("base64");
  await post(JSON.stringify({ sig, ...d }));
  await assert.rejects(b.vault.pullChanges(), /newer tgsync, so syncing stopped\. Update tgsync/);
  await cleanup();
});

test("losing the connection during a pull stops it with one error; the next pull finishes", async () => {
  const { a, b, ch, cleanup } = await pair();
  const big = new Uint8Array(300 * 1024).map((_, i) => (i * 7) % 251); // above INLINE_MAX: sent as chunks
  await a.write("big.bin", big);
  await a.write("big2.bin", big.slice(1));
  await a.write("n1.md", "one");
  await a.write("n2.md", "two");
  await a.vault.pushChanges();
  const t = (b.vault as any).transport;
  const fetch = t.fetch;
  let calls = 0;
  t.fetch = async (id: number) => {
    if (ch.messages.get(id)![0] === KIND.chunk) { calls++; throw new OfflineError("no connection to Telegram"); }
    return fetch(id);
  };
  await assert.rejects(b.vault.pullChanges(), OfflineError);
  assert.equal(calls, 1, "stopped at the first failure instead of trying every file");
  t.fetch = fetch;
  await b.vault.pullChanges();
  assert.deepEqual(await b.files(), ["big.bin", "big2.bin", "n1.md", "n2.md"]);
  assert.deepEqual(new Uint8Array(await readFile(join(b.root, "big.bin"))), big);
  assert.equal(await b.read("n2.md"), "two");
  await cleanup();
});

test("losing the connection during a push: pushing again finishes, nothing lost or doubled", async () => {
  const { a, b, ch, cleanup } = await pair();
  const big = new Uint8Array(300 * 1024).map((_, i) => (i * 13) % 251);
  await a.write("big.bin", big);
  await a.write("n1.md", "one");
  const t = (a.vault as any).transport;
  const send = t.send;
  let sent = 0;
  t.send = async (kind: string, data: Uint8Array) => {
    if (sent++ >= 1) throw new OfflineError("no connection to Telegram"); // the first message goes out
    return send(kind, data);
  };
  await assert.rejects(a.vault.pushChanges(), OfflineError);
  t.send = send;
  await a.vault.pushChanges();
  const again = await a.vault.pushChanges();
  assert.deepEqual(again.pushed_paths, [], "everything is up already");
  await b.vault.pullChanges();
  assert.deepEqual(await b.files(), ["big.bin", "n1.md"]);
  assert.deepEqual(new Uint8Array(await readFile(join(b.root, "big.bin"))), big);
  assert.equal(await b.read("n1.md"), "one");
  const records = [...ch.messages.values()].filter(([k]) => k === KIND.record).length;
  assert.ok(records <= 3, `records posted: ${records}`);
  await cleanup();
});

// Ported from the Python suite (tests/test_sync.py on main): host behaviors no other test covers.

test("the group sees only ciphertext: no file names or contents", async () => {
  const { a, ch, cleanup } = await pair();
  await a.write("secret-plans.md", "TOP SECRET LAUNCH CODES");
  await a.vault.pushChanges();
  const blob = Buffer.concat([...ch.messages.values()].filter(([k]) => k !== KIND.descriptor).map(([, d]) => d));
  assert.ok(!blob.includes("TOP SECRET") && !blob.includes("secret-plans"));
  await cleanup();
});

test("editor scratch files are not synced", async () => {
  const { a, b, cleanup } = await pair();
  for (const junk of [".note.md.swp", "note.md~", "4913", ".#lock", "#auto#", ".netrwhist"]) await a.write(junk, "junk");
  await a.write("note.md", "real");
  await sync(a); await sync(b);
  assert.deepEqual(await b.files(), ["note.md"]);
  await cleanup();
});

test("an edit with the same size and modification time is still detected", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "v1");
  await sync(a);
  const st = await stat(join(a.root, "n.md"));
  await a.write("n.md", "v2");
  await utimes(join(a.root, "n.md"), st.atime, st.mtime); // identical size and mtime
  await sync(a);
  await sync(b);
  assert.equal(await b.read("n.md"), "v2");
  await cleanup();
});

test("joining with the same files already on disk uploads only real differences", async () => {
  const { a, ch, cleanup } = await pair();
  await a.write("same.md", "shared text");
  await a.write("other.md", "alice's version");
  await sync(a);
  const c = new Peer(join(dirname(a.root), "carol"));
  await mkdir(c.root);
  await c.write("same.md", "shared text"); // e.g. re-joined in her old folder: files there, state fresh
  await c.write("other.md", "carol's own edit");
  const ic = await newIdentity();
  await a.vault.addMember(ic.recipient, "carol", w.signerOf(ic.signing));
  c.vault = await Vault.join(new NodeFiles(c.root), ic, ch.transport(), a.vault.vaultId!);
  await c.vault.pullChanges(); // as `tgsync join` does
  const rep = await c.vault.pushChanges();
  assert.ok(!rep.pushed_paths.includes("same.md"), "identical to the vault: not uploaded again");
  assert.ok(rep.pushed_paths.includes("other.md"), "a real difference is shared, not lost");
  assert.equal(await c.read("same.md"), "shared text");
  await cleanup();
});

test("a big upload cut off midway continues from where it stopped; changed parts are sent again", async () => {
  const { a, b, ch, cleanup } = await pair();
  const big = new Uint8Array(1_000_000).map((_, i) => (i * 31) % 251); // 1 MB in 100 KB chunks: 10 parts
  await a.write("big.bin", big);
  const t = (a.vault as any).transport;
  const send = t.send;
  let n = 0;
  t.send = async (kind: string, data: Uint8Array) => {
    if (kind === KIND.chunk && ++n > 6) throw new OfflineError("no connection to Telegram"); // 6 parts get out
    return send(kind, data);
  };
  await assert.rejects(a.vault.pushChanges(100_000), OfflineError);
  t.send = send;
  const before = [...ch.messages.values()].filter(([k]) => k === KIND.chunk).length;
  await a.vault.pushChanges(100_000);
  const after = [...ch.messages.values()].filter(([k]) => k === KIND.chunk).length;
  assert.equal(after - before, 4, "only the 4 missing parts were sent");
  await b.vault.pullChanges();
  assert.ok(Buffer.from(big).equals(await readFile(join(b.root, "big.bin"))));

  // cut off again, then the file is edited (new mtime): the old parts are not reused
  const big2 = big.map((x) => x ^ 1);
  await a.write("big.bin", big2);
  n = 0;
  t.send = async (kind: string, data: Uint8Array) => {
    if (kind === KIND.chunk && ++n > 6) throw new OfflineError("no connection to Telegram");
    return send(kind, data);
  };
  await assert.rejects(a.vault.pushChanges(100_000), OfflineError);
  t.send = send;
  const big3 = big2.slice();
  big3[250_000] ^= 0xff;
  await a.write("big.bin", big3);
  await utimes(join(a.root, "big.bin"), new Date(Date.now() + 5000), new Date(Date.now() + 5000)); // surely a new mtime
  const mid = [...ch.messages.values()].filter(([k]) => k === KIND.chunk).length;
  await a.vault.pushChanges(100_000);
  const end = [...ch.messages.values()].filter(([k]) => k === KIND.chunk).length;
  assert.equal(end - mid, 10, "a changed file is uploaded whole");
  await b.vault.pullChanges();
  assert.ok(Buffer.from(big3).equals(await readFile(join(b.root, "big.bin"))));
  assert.equal((a.vault as any).state.d.uploads, undefined, "nothing left to resume");
  await cleanup();
});

test("pushing with nothing changed reads no file; nor do files the last pull wrote", async () => {
  const { a, b, cleanup } = await pair();
  const past = new Date(Date.now() - 3600_000); // not "just modified": no re-hash for safety
  for (let i = 0; i < 20; i++) {
    await a.write(`n${i}.md`, `note ${i}`);
    await utimes(join(a.root, `n${i}.md`), past, past);
  }
  await a.write("x.bin", new Uint8Array(300 * 1024));
  await utimes(join(a.root, "x.bin"), past, past);
  await utimes(join(a.root, ".tgsyncignore"), past, past); // made by the vault just now
  await a.vault.pushChanges();
  const count = (p: Peer) => {
    const f = (p.vault as any).files;
    const n = { reads: 0 };
    const [read, readChunks] = [f.read.bind(f), f.readChunks.bind(f)];
    f.read = (path: string) => { if (!path.startsWith(".tgsync")) n.reads++; return read(path); };
    f.readChunks = (path: string, size: number) => { n.reads++; return readChunks(path, size); };
    return n;
  };
  const na = count(a);
  await a.vault.pushChanges();
  assert.equal(na.reads, 0, "an idle push read files");
  await b.vault.pullChanges();
  const nb = count(b);
  await b.vault.pushChanges();
  assert.equal(nb.reads, 0, "files the pull wrote were read again");
  await cleanup();
});

test("history: a folder, then the whole vault, back to a point; compare an old version; the other side gets it", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("a.md", "one\n");
  await a.write("sub/b.txt", "bee\n");
  await sync(a);
  const point = (await a.vault.log())[0].rev; // newest entry: right after this upload
  await a.write("a.md", "two\n");
  await a.write("sub/c.txt", "sea\n");
  await unlink(join(a.root, "sub", "b.txt"));
  await sync(a);
  await sync(b);

  const old = (await a.vault.versions("a.md")).at(-1)!;
  assert.equal(await a.vault.versionText("a.md", old.rev), "one\n");

  assert.deepEqual(await a.vault.restoreTo("sub", point, true), { restored: ["sub/b.txt"], removed: ["sub/c.txt"], failed: [] });
  assert.equal(await a.read("sub/c.txt"), "sea\n", "a dry run changes nothing");
  await a.write("sub/c.txt", "sea, edited\n");
  await assert.rejects(a.vault.restoreTo("sub", point), /not uploaded yet/);
  await sync(a);

  await a.vault.restoreTo("sub", point);
  assert.deepEqual([await a.read("sub/b.txt"), await a.exists("sub/c.txt"), await a.read("a.md")], ["bee\n", false, "two\n"], "only the folder");
  await sync(a);
  await a.vault.restoreTo("", point);
  assert.equal(await a.read("a.md"), "one\n", "the whole vault");
  await sync(a);
  await sync(b);
  assert.deepEqual(await b.files(), ["a.md", "sub/b.txt"]);
  assert.equal(await b.read("a.md"), "one\n");
  assert.ok((await a.vault.versions("sub/c.txt")).length >= 2, "removed files stay in the history");
  await cleanup();
});

test("ignored files: the tgsync plugin is never synced; a file synced before and ignored now is neither deleted nor overwritten", async () => {
  const { a, b, ch, cleanup } = await pair();
  await a.write(".obsidian/plugins/tgsync/main.js", "desktop build");
  await b.write(".obsidian/plugins/tgsync/main.js", "phone build");
  await a.write("keep/x.txt", "one\n");
  await sync(a);
  await sync(b);
  assert.deepEqual([await a.read(".obsidian/plugins/tgsync/main.js"), await b.read(".obsidian/plugins/tgsync/main.js")], ["desktop build", "phone build"]);
  assert.equal(await b.read("keep/x.txt"), "one\n");

  await a.write(".tgsyncignore", "keep/\n"); // alice now ignores keep/ (bob's rules still the old ones)
  const again = await Vault.open(new NodeFiles(a.root), a.vault.me, ch.transport());
  a.vault.engine.free(); a.vault = again;
  await sync(a);
  await b.write("keep/x.txt", "two\n");
  await sync(b);
  await sync(a);
  assert.equal(await b.read("keep/x.txt"), "two\n", "not deleted for bob");
  assert.equal(await a.read("keep/x.txt"), "one\n", "alice's ignored copy is left alone");
  assert.deepEqual((await a.vault.pendingChanges()).filter((c) => c.path.startsWith("keep/")), []);
  await cleanup();
});

test("what this device syncs: folders not picked are not downloaded (nor deleted for others); picked later, they come down", async () => {
  const ig = makeIgnore(deviceIgnore(["Notes", ".obsidian", "A/B"], ["Notes/Old"], [], ["app"]));
  assert.deepEqual(["n.md", "Notes/x.md", "Notes/Old/y.md", ".obsidian/app.json", ".obsidian/hotkeys.json", "A/x.md", "A/B/x.md", "Other/z.md", ".tgsyncignore"].map(ig),
    [true, false, true, false, true, true, false, true, false]);
  assert.equal(makeIgnore(deviceIgnore([], []))("Notes/x.md"), true, "nothing picked: nothing syncs");

  const { a, b, ch, cleanup } = await pair();
  const reopen = async (p: Peer) => { const v = await Vault.open(new NodeFiles(p.root), p.vault.me, ch.transport()); p.vault.engine.free(); p.vault = v; };
  await b.write(DEVICE_IGNORE_FILE, deviceIgnore(["Notes"], []));
  await reopen(b);
  await a.write("Pics/pic.png", "img");
  await a.write("Notes/n.md", "note\n");
  await sync(a);
  await sync(b);
  assert.deepEqual([await b.exists("Pics/pic.png"), await b.read("Notes/n.md")], [false, "note\n"]);
  await sync(a);
  assert.equal(await a.read("Pics/pic.png"), "img", "not deleted for alice");

  await b.write(DEVICE_IGNORE_FILE, deviceIgnore(["Notes", "Pics"], []));
  await reopen(b);
  await sync(b);
  assert.equal(await b.read("Pics/pic.png"), "img");
  await cleanup();
});

test("an Obsidian setting turned on later: the vault's copy replaces this device's, no conflict copy", async () => {
  const { a, b, ch, cleanup } = await pair();
  const reopen = async (p: Peer) => { const v = await Vault.open(new NodeFiles(p.root), p.vault.me, ch.transport()); p.vault.engine.free(); p.vault = v; };
  await b.write(DEVICE_IGNORE_FILE, deviceIgnore(["."], []));
  await reopen(b);
  await a.write(".obsidian/hotkeys.json", "vault's");
  await sync(a);
  await b.write(".obsidian/hotkeys.json", "bob's own");
  await sync(b);
  assert.equal(await b.read(".obsidian/hotkeys.json"), "bob's own", "off: this device keeps its own");
  await b.write(DEVICE_IGNORE_FILE, deviceIgnore(["."], [], [], ["hotkeys"]));
  await reopen(b);
  await b.vault.takeVaultConfig();
  const r = await sync(b);
  await sync(a);
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual([await b.read(".obsidian/hotkeys.json"), await a.read(".obsidian/hotkeys.json")], ["vault's", "vault's"]);
  assert.deepEqual((await b.files()).filter((f) => f.includes("conflict")), []);
  await cleanup();
});

test("progress: each file uploaded or downloaded is counted against the total", async () => {
  const { a, b, cleanup } = await pair();
  for (let i = 0; i < 25; i++) await a.write(`n${i}.md`, `note ${i}\n`);
  const seen: string[] = [];
  const paths = new Set<string>();
  a.vault.progress = (verb, done, total, path) => { seen.push(`${verb} ${done}/${total}`); paths.add(path); };
  b.vault.progress = a.vault.progress;
  await sync(a);
  await sync(b);
  for (const verb of ["Uploading", "Downloading"]) { // each run counts 0..total-1, and covers the 25 notes
    const runs = seen.filter((x) => x.startsWith(verb)).map((x) => x.split(" ")[1].split("/").map(Number));
    const big = runs.filter(([, t]) => t >= 25);
    assert.deepEqual(big.map(([d]) => d), [...Array(big[0][1]).keys()], `${verb}: ${seen.join(", ")}`);
  }
  for (let i = 0; i < 25; i++) assert.ok(paths.has(`n${i}.md`), `each file named: n${i}.md`);
  await cleanup();
});

test("pause: the gate holds an upload between files until it opens again", async () => {
  const { a, cleanup } = await pair();
  for (let i = 0; i < 3; i++) await a.write(`p${i}.md`, `note ${i}\n`);
  let open!: () => void, held = 0;
  const closed = new Promise<void>((r) => { open = r; });
  a.vault.gate = () => { held++; return closed; };
  const run = sync(a);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(held, 1, "held at the first file");
  open();
  await run;
  assert.ok(held >= 3, "every file passes the gate");
  await cleanup();
});

test("deleted files: listed with their last version, which brings them back; gone from the list once back", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("gone.md", "v1\n");
  await sync(a);
  await a.write("gone.md", "v2\n");
  await sync(a);
  await unlink(join(a.root, "gone.md"));
  await sync(a);
  await sync(b);
  const [d] = await b.vault.deleted();
  assert.equal(d.path, "gone.md");
  await b.vault.restoreVersion(d.path, d.rev);
  assert.equal(await b.read("gone.md"), "v2\n");
  await sync(b);
  assert.deepEqual(await b.vault.deleted(), []);
  await cleanup();
});

// ---------------------------------------------------------------- nothing lost: real-life races
async function trio() {
  const { a, b, ch, cleanup } = await pair();
  const c = new Peer(join(dirname(a.root), "carol"));
  const ic = await newIdentity();
  await mkdir(c.root);
  await a.vault.addMember(ic.recipient, "carol", w.signerOf(ic.signing));
  c.vault = await Vault.join(new NodeFiles(c.root), ic, ch.transport(), a.vault.vaultId!);
  return { a, b, c, ch, cleanup };
}
const allText = async (p: Peer) => (await Promise.all((await p.files()).filter((f) => f.endsWith(".md")).map((f) => p.read(f)))).join("\n");

/** Rename as in Obsidian: the host is told. */
async function mv(p: Peer, from: string, to: string) {
  await mkdir(dirname(join(p.root, to)), { recursive: true });
  await rename(join(p.root, from), join(p.root, to));
  p.vault.renamed.set(to, p.vault.renamed.get(from) ?? from);
  p.vault.renamed.delete(from);
}
const all = async (p: Peer) => Object.fromEntries(await Promise.all((await p.files()).map(async (f) => [f, await p.read(f)])));

test("a renamed note is renamed on the other device too, with an edit made there meanwhile; told or not", async () => {
  for (const told of [true, false]) {
    const { a, b, cleanup } = await pair();
    await a.write("old.md", "first line\n"); await a.write("e1.md", ""); await a.write("e2.md", "");
    await sync(a); await sync(b);
    if (told) await mv(a, "old.md", "sub/new.md"); else { await mkdir(join(a.root, "sub")); await rename(join(a.root, "old.md"), join(a.root, "sub/new.md")); }
    await sync(a);
    const ino = (await stat(join(b.root, "old.md"))).ino;
    const r = await sync(b);
    assert.deepEqual([r.renamed, r.deleted, r.written, r.conflicts], [[["old.md", "sub/new.md"]], [], [], []]);
    assert.equal((await stat(join(b.root, "sub/new.md"))).ino, ino, "the same file");
    assert.equal(a.vault.renamed.size, 0);

    if (told) await mv(a, "sub/new.md", "last.md"); else await rename(join(a.root, "sub/new.md"), join(a.root, "last.md"));
    await rmdir(join(a.root, "sub"));
    await b.write("sub/new.md", "first line\nbob's edit\n");
    await sync(a); assert.deepEqual((await sync(b)).renamed, [["sub/new.md", "last.md"]]); await sync(a);
    const want = { "e1.md": "", "e2.md": "", "last.md": "first line\nbob's edit\n" };
    assert.deepEqual([await all(a), await all(b)], [want, want]);
    assert.ok(!await b.exists("sub"), "the empty folder goes too");
    await cleanup();
  }
});

test("renamed and edited, a folder renamed, two names swapped, renamed back, two empty notes: all as on the first device", async () => {
  const { a, b, cleanup } = await pair();
  for (const [f, t] of Object.entries({ "edit.md": "one\ntwo\n", "P/1.md": "same\n", "P/2.md": "same\n", "x.md": "ex\n", "y.md": "why\n", "back.md": "back\n", "e1.md": "", "e2.md": "" })) await a.write(f, t);
  await sync(a); await sync(b);
  await mv(a, "edit.md", "edited.md"); await a.write("edited.md", "zero\none\ntwo\n");
  await mv(a, "P/1.md", "Q/1.md"); await mv(a, "P/2.md", "Q/2.md");
  await mv(a, "x.md", "t.md"); await mv(a, "y.md", "x.md"); await mv(a, "t.md", "y.md");
  await mv(a, "back.md", "t.md"); await mv(a, "t.md", "back.md");
  await mv(a, "e1.md", "f2.md"); await mv(a, "e2.md", "f1.md");
  await sync(a);
  const r = await sync(b);
  assert.deepEqual(r.renamed.sort(), [["P/1.md", "Q/1.md"], ["P/2.md", "Q/2.md"], ["e1.md", "f2.md"], ["e2.md", "f1.md"], ["edit.md", "edited.md"]]);
  assert.deepEqual(r.conflicts, []);
  await sync(a);
  const want = { "Q/1.md": "same\n", "Q/2.md": "same\n", "back.md": "back\n", "edited.md": "zero\none\ntwo\n", "f1.md": "", "f2.md": "", "x.md": "why\n", "y.md": "ex\n" };
  assert.deepEqual([await all(a), await all(b)], [want, want]);
  assert.equal((await b.vault.pushChanges()).pushed, 0);
  await cleanup();
});

test("both rename a note to the same name and one edits it, or a download is killed after the rename: removed lines stay removed", async () => {
  for (const killed of [false, true]) {
    const { a, b, ch, cleanup } = await pair();
    await a.write("old.md", "one\ntwo\nthree\n"); await sync(a); await sync(b);
    await mv(a, "old.md", "new.md"); await a.write("new.md", "one\nTWO changed\n"); await sync(a);
    if (killed) {
      const f = b.vault.files as any, write = f.write.bind(f);
      let dead = false;
      f.write = async (p: string, ...r: any[]) => { if (dead ||= p === "new.md") throw new Error("killed"); return write(p, ...r); };
      await b.vault.pullChanges().catch(() => {});
      assert.deepEqual(await all(b), { "new.md": "one\ntwo\nthree\n" });
      b.vault = await Vault.open(new NodeFiles(b.root), b.vault.me, ch.transport("bob"));
    } else await mv(b, "old.md", "new.md");
    for (const p of [b, a, b]) assert.deepEqual((await sync(p)).conflicts, []);
    const want = { "new.md": "one\nTWO changed\n" };
    assert.deepEqual([await all(a), await all(b)], [want, want]);
    await cleanup();
  }
});

test("only the case of a name changes, with an edit: the same file on the other device, renamed", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("Note.md", "one\n"); await a.write("Pic.png", "p"); await sync(a); await sync(b);
  const ino = (await stat(join(b.root, "Note.md"))).ino;
  await mv(a, "Note.md", "note.md"); await a.write("note.md", "one\ntwo\n"); await rename(join(a.root, "Pic.png"), join(a.root, "pic.png")); await sync(a);
  const moved: number[] = [], move = b.vault.files.move.bind(b.vault.files);
  b.vault.files.move = async (from, to) => { await move(from, to); moved.push((await stat(join(b.root, to))).ino); };
  const r = await sync(b);
  assert.deepEqual([r.renamed.sort(), r.deleted, r.conflicts, r.problems], [[["Note.md", "note.md"], ["Pic.png", "pic.png"]], [], [], []]);
  assert.ok(moved.includes(ino));
  assert.deepEqual(await all(b), { "note.md": "one\ntwo\n", "pic.png": "p" });
  await mv(a, "note.md", "NOTE.md"); await sync(a);
  b.vault.files.move = async () => { throw new Error("no such rename here"); }; // a disk that cannot: delete and write, as before
  assert.deepEqual((await sync(b)).problems, []);
  assert.deepEqual(await all(b), { "NOTE.md": "one\ntwo\n", "pic.png": "p" });
  assert.equal((await b.vault.pushChanges()).pushed, 0);
  await cleanup();
});

test("a killed download, then typing before the next sync: an edit of the version on disk, no doubled lines", async () => {
  for (const landed of [true, false]) { // killed after the new version was written, or before
    const { a, b, ch, cleanup } = await pair();
    await a.write("n.md", "one\n"); await sync(a); await sync(b);
    await a.write("n.md", "one\nadded\n"); await sync(a);
    const f = b.vault.files as any, write = f.write.bind(f);
    let dead = false, wrote = false;
    f.write = async (p: string, ...r: any[]) => {
      if (dead ||= landed ? wrote : p === "n.md") throw new Error("killed");
      wrote ||= p === "n.md";
      return write(p, ...r);
    };
    await b.vault.pullChanges().catch(() => {});
    assert.equal(await b.read("n.md"), landed ? "one\nadded\n" : "one\n");
    await b.write("n.md", (await b.read("n.md")) + "mine\n");
    b.vault = await Vault.open(new NodeFiles(b.root), b.vault.me, ch.transport("bob"));
    for (const p of [b, a, b]) assert.deepEqual((await sync(p)).conflicts, []);
    assert.deepEqual((await a.read("n.md")).split("\n").sort(), ["", "added", "mine", "one"]);
    assert.equal(await b.read("n.md"), await a.read("n.md"));
    await cleanup();
  }
});

test("version history follows a renamed note: earlier versions listed, compared and restored under the new name", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("x.md", "ex 1\n"); await a.write("y.md", "why\n"); await sync(a); await sync(b);
  await a.write("x.md", "ex 2\n"); await sync(a);
  await mv(a, "x.md", "t.md"); await sync(a);
  await mv(a, "y.md", "x.md"); await sync(a); await sync(b); // another note takes the old name
  await mv(b, "t.md", "sub/new.md"); await b.write("sub/new.md", "ex 3\n"); await sync(b); await sync(a);
  for (const p of [a, b]) {
    const texts = [];
    for (const { rev } of await p.vault.versions("sub/new.md")) texts.push(await p.vault.versionText("sub/new.md", rev));
    assert.deepEqual(texts, ["ex 3\n", "ex 2\n", "ex 2\n", "ex 1\n"]); // the second: the rename itself
    const log = await p.vault.log("sub/new.md");
    assert.deepEqual(log.filter((r) => r.op === "put").map((r) => [r.path, r.now]), [["sub/new.md", undefined], ["t.md", "sub/new.md"], ["x.md", "sub/new.md"], ["x.md", "sub/new.md"]]);
    const moved = (await p.vault.log("x.md")).find((r) => r.op === "put")!; // why, renamed from y.md
    assert.equal(await p.vault.versionText("x.md", p.vault.before("x.md", moved.rev)!), "why\n", "not the other note that was x.md");
  }
  const old = (await a.vault.versions("sub/new.md")).at(-1)!.rev;
  await assert.rejects(a.vault.restoreVersion("sub/new.md", (await a.vault.versions("x.md"))[0].rev), /not a version/, "another note's version");
  assert.deepEqual(await a.vault.restoreTo("sub/new.md", old, true), { restored: ["sub/new.md"], removed: [], failed: [] }, "back to before the rename: not removed");
  await a.vault.restoreVersion("sub/new.md", old);
  await sync(a); await sync(b);
  assert.deepEqual(await all(b), { "sub/new.md": "ex 1\n", "x.md": "why\n" });
  await cleanup();
});

test("a rename comes down: typed in meanwhile, cut off before the new text, or the new name taken: one note, nothing lost", async () => {
  for (const what of ["typed before", "typed after", "cut", "taken"]) {
    const { a, b, cleanup } = await pair();
    await a.write("old.md", "one\n"); await sync(a); await sync(b);
    await mv(a, "old.md", "new.md"); await a.write("new.md", "zero\none\n"); await sync(a);
    let n = 0;
    if (what === "typed before") b.vault.beforeWrite = async (p) => { if (p === "old.md") await b.write(p, "one\nbob\n"); };
    if (what === "typed after") b.vault.beforeWrite = async (p) => { if (p === "new.md" && n++) await b.write(p, "one\nbob\n"); };
    if (what === "cut") b.vault.gate = async () => { if (n++) throw new Error("cut"); };
    if (what === "taken") b.vault.beforeWrite = async (p) => { if (p === "new.md" && !n++) await b.write(p, "bob's own\n"); };
    await b.vault.pullChanges().catch((e) => assert.equal(e.message, "cut"));
    assert.ok(n || what === "typed before");
    b.vault.beforeWrite = b.vault.gate = async () => {};
    const conflicts = [];
    for (const p of [b, a, b, a]) conflicts.push(...(await sync(p)).conflicts);
    assert.deepEqual(await all(a), await all(b), what);
    if (what === "taken") assert.deepEqual([await all(a), conflicts], [{ "new.md": "zero\none\nbob's own\n" }, []], what);
    else assert.deepEqual([await all(a), conflicts], [{ "new.md": what === "cut" ? "zero\none\n" : "zero\none\nbob\n" }, []], what);
    await cleanup();
  }
});

test("a note renamed out of the folders a device syncs goes there; renamed into them, it comes down", async () => {
  const { a, b, cleanup } = await pair();
  await b.write(DEVICE_IGNORE_FILE, deviceIgnore(["In"], [], [], [], ".obsidian"));
  b.vault = await Vault.open(new NodeFiles(b.root), b.vault.me, b.vault.transport);
  await a.write("In/1.md", "one\n"); await a.write("Out/2.md", "two\n"); await sync(a); await sync(b);
  assert.deepEqual(await all(b), { "In/1.md": "one\n" });
  await mv(a, "In/1.md", "Out/1.md"); await mv(a, "Out/2.md", "In/2.md"); await sync(a); await sync(b); await sync(a);
  assert.deepEqual([await all(b), await a.files()], [{ "In/2.md": "two\n" }, ["In/2.md", "Out/1.md"]]);
  await cleanup();
});

test("one device renames a note while another edits it: the new name, with the edit", async () => {
  for (const told of [true, false]) {
    const { a, b, cleanup } = await pair();
    await a.write("old.md", "first line\n");
    await sync(a); await sync(b);
    await b.write("old.md", "first line\nbob's edit\n"); await sync(b);
    if (told) await mv(a, "old.md", "new.md"); else await rename(join(a.root, "old.md"), join(a.root, "new.md"));
    await sync(a); await sync(b);
    const want = { "new.md": "first line\nbob's edit\n" };
    assert.deepEqual([await all(a), await all(b)], [want, want]);
    await cleanup();
  }
});

/** Run `fn` right before `p`'s next record goes out: after it read the group. */
function justBefore(p: Peer, fn: () => Promise<unknown>) {
  const t = p.vault.transport, send = t.send;
  t.send = async (kind, data) => { if (kind === KIND.record) { t.send = send; await fn(); } return send(kind, data); };
}
/** `p` is killed when it reads the group after its next record. */
function killAfterSend(p: Peer) {
  const t = p.vault.transport, send = t.send;
  t.send = async (kind, data) => { const id = await send(kind, data); if (kind === KIND.record) t.iterAfter = () => { throw new Error("killed"); }; return id; };
}
const reopen = async (p: Peer, ch: FakeChannel, who: string) => { p.vault = await Vault.open(new NodeFiles(p.root), p.vault.me, ch.transport(who)); };

test("an edit lands while a rename is being sent: the rename goes out again; not if the note was renamed or deleted too", async () => {
  for (const what of ["edit", "typed", "renamed on", "killed", "twice", "both rename", "edit, then delete", "new file at the old name"]) {
    const { a, b, ch, cleanup } = await pair();
    await a.write("old.md", "one\ntwo\n"); await sync(a); await sync(b);
    await mv(a, "old.md", "new.md"); await a.write("new.md", "zero\none\ntwo\n");
    justBefore(a, async () => {
      if (what === "both rename") await mv(b, "old.md", "his.md"); else await b.write("old.md", "one\ntwo\nbob\n");
      await b.vault.pushChanges();
      if (what === "edit, then delete") { await unlink(join(b.root, "old.md")); await b.vault.pushChanges(); }
      if (what === "typed") await a.write("new.md", "zero\none\ntwo and more\n");
      if (what === "renamed on") await mv(a, "new.md", "last.md");
      if (what === "new file at the old name") await a.write("old.md", "another\n");
      if (what === "twice") justBefore(a, async () => { await b.write("old.md", "one\ntwo\nbob\nagain\n"); await b.vault.pushChanges(); });
    });
    if (what === "killed") {
      killAfterSend(a);
      await assert.rejects(a.vault.pushChanges(), /killed/);
      await reopen(a, ch, "alice");
    }
    const conflicts = [];
    for (const p of [a, b, a, b]) conflicts.push(...(await sync(p)).conflicts);
    const files = await all(a);
    assert.deepEqual(files, await all(b), what);
    if (what === "new file at the old name") assert.ok(Object.values(files).join("").includes("another") && Object.values(files).join("").includes("bob"), JSON.stringify(files));
    else assert.deepEqual([files, conflicts], [{
      "edit": { "new.md": "zero\none\ntwo\nbob\n" }, "killed": { "new.md": "zero\none\ntwo\nbob\n" },
      "typed": { "new.md": "zero\none\ntwo and more\nbob\n" }, "renamed on": { "last.md": "zero\none\ntwo\nbob\n" },
      "twice": { "new.md": "zero\none\ntwo\nbob\nagain\n" }, "both rename": { "his.md": "zero\none\ntwo\n" },
      "edit, then delete": { "new.md": "zero\none\ntwo\nbob\n" },
    }[what], []], what);
    for (const p of [a, b]) assert.deepEqual([p.vault.state.d.sent, (await p.vault.pushChanges()).pushed], [undefined, 0], what);
    await cleanup();
  }
});

test("the same new note uploaded from two devices at once: one note, no copy left", async () => {
  for (const what of ["both", "typed", "killed", "properties", "same text", "copy edited", "not a note"]) {
    const { a, b, ch, cleanup } = await pair();
    const name = what === "not a note" ? "day.txt" : "day.md", head = (m: string) => (what === "properties" ? `---\nmood: ${m}\n---\n` : "");
    await a.write(name, head("good") + "# Day\nfrom A\n");
    await b.write(name, what === "same text" ? "# Day\nfrom A\n" : head("bad") + "# Day\nfrom B\n");
    justBefore(b, async () => {
      await a.vault.pushChanges();
      if (what === "typed") await b.write(name, "# Day\nfrom B\ntyped\n");
    });
    if (what === "copy edited") { // before b reads the group again
      const t = b.vault.transport, iter = t.iterAfter;
      let n = 0;
      t.iterAfter = (id) => (n++ === 1 ? (async function* () {
        await a.vault.pullChanges();
        const copy = (await a.files()).find((f) => f !== name)!;
        await a.write(copy, (await a.read(copy)) + "edited\n"); await a.vault.pushChanges();
        yield* iter(id);
      })() : iter(id));
    }
    if (what === "killed") {
      killAfterSend(b);
      await assert.rejects(b.vault.pushChanges(), /killed/);
      await reopen(b, ch, "bob");
    }
    const r = await b.vault.pushChanges();
    await b.vault.pullChanges();
    for (const p of [a, b, a]) await sync(p);
    const files = await all(a), text = files[name];
    assert.deepEqual(files, await all(b), what);
    if (what === "copy edited" || what === "not a note") {
      assert.equal(Object.keys(files).length, 2, what);
      assert.equal(r.conflicts.length, 1, what);
      assert.ok(Object.values(files).join("").includes(what === "copy edited" ? "from B\nedited" : "from B"), what);
    } else {
      assert.deepEqual([Object.keys(files), r.conflicts, r.merged.length, r.pushed_paths], [[name], [], 1, [name]], what);
      assert.equal(text, head("good") + (what === "same text" ? "# Day\nfrom A\n" : `# Day\nfrom A\nfrom B\n${what === "typed" ? "typed\n" : ""}`), what);
    }
    for (const p of [a, b]) assert.deepEqual([p.vault.state.d.sent, (await p.vault.pushChanges()).pushed], [undefined, 0], what);
    await cleanup();
  }
});

test("old copies of notes uploaded from two devices at once, or many at once: both files stay", async () => {
  for (const [n, year] of [[1, 2020], [21, 0]]) {
    const { a, b, cleanup } = await pair();
    for (let i = 0; i < n; i++) for (const [p, t] of [[a, "kept\nremoved long ago\n"], [b, "kept\nnewer\n"]] as const) {
      await p.write(`f/${i}.md`, t);
      if (year) await utimes(join(p.root, `f/${i}.md`), new Date(`${year}-01-01`), new Date(`${year}-01-01`));
    }
    justBefore(b, () => a.vault.pushChanges());
    assert.equal((await sync(b)).conflicts.length, n); await sync(a); await sync(b);
    assert.deepEqual([await all(a), (await a.files()).length], [await all(b), 2 * n]);
    for (const t of Object.values(await all(a) as Record<string, string>)) assert.ok(!(t.includes("removed") && t.includes("newer")), t);
    await cleanup();
  }
});

test("only the case of a name changes while someone's edit lands, on a disk where both names are one file: renamed", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("Note.md", "one\n"); await sync(a); await sync(b);
  await mv(a, "Note.md", "note.md");
  const f = a.vault.files, st = f.stat.bind(f);
  f.stat = (p) => st(p === "Note.md" ? "note.md" : p);
  justBefore(a, async () => { await b.write("Note.md", "one\nbob\n"); await b.vault.pushChanges(); });
  await a.vault.pushChanges(); await sync(b);
  assert.deepEqual(await all(b), { "note.md": "one\nbob\n" });
  await cleanup();
});

test("a download killed before it wrote a note, then the same edit made here: the other person's new line stays", async () => {
  const { a, b, ch, cleanup } = await pair();
  await a.write("t.md", "- [ ] milk\n- [ ] eggs\n- [ ] bread\n"); await a.write("p.md", "The quick fox."); await sync(a); await sync(b);
  await a.write("t.md", "- [x] milk\n- [x] eggs\n- [x] bread\n- [ ] call the doctor\n"); await a.write("p.md", "The quick fox. Alice's sentence."); await sync(a);
  const f = b.vault.files as any, write = f.write.bind(f);
  let dead = false;
  f.write = async (p: string, ...r: any[]) => { if (dead ||= p === "t.md") throw new Error("killed"); return write(p, ...r); };
  await b.vault.pullChanges().catch(() => {});
  assert.equal(await b.read("p.md"), "The quick fox. Alice's sentence.", "this one was written");
  await b.write("t.md", "- [x] milk\n- [x] eggs\n- [x] bread\n"); await b.write("p.md", "The quick fox. Alice's sentence. Bob's.");
  await reopen(b, ch, "bob");
  for (const p of [b, a, b]) await sync(p);
  assert.ok((await b.read("t.md")).includes("call the doctor"));
  assert.equal(await b.read("p.md"), "The quick fox. Alice's sentence. Bob's.", "one paragraph, not doubled");
  assert.deepEqual(await all(a), await all(b));
  await cleanup();
});

/** `p`'s disk takes names that differ only in case for one file (macOS, Windows, Android). */
function foldCase(p: Peer) {
  const f = p.vault.files as any;
  const real = async (q: string) => {
    let at = "";
    for (const part of q.split("/")) {
      const names = await readdir(join(p.root, at)).catch(() => [] as string[]);
      const name = names.find((n) => n === part) ?? names.find((n) => n.toLowerCase() === part.toLowerCase()) ?? part;
      at = at ? `${at}/${name}` : name;
    }
    return at;
  };
  for (const m of ["stat", "read", "write", "remove"]) { const g = f[m].bind(f); f[m] = async (q: string, ...r: any[]) => g(await real(q), ...r); }
}

test("only the case of a name changes, on disks where both names are one file: renamed once, then quiet", async () => {
  for (const edit of [false, true]) {
    const { a, b, ch, cleanup } = await pair();
    foldCase(a); foldCase(b);
    await a.write("Note.md", "one\n"); await sync(a); await sync(b);
    await mv(a, "Note.md", "note.md"); if (edit) await b.write("Note.md", "one\nbob\n");
    for (const p of [a, b, a, b]) await sync(p);
    const before = ch.sent, want = { "note.md": edit ? "one\nbob\n" : "one\n" };
    for (const p of [a, b, a, b]) await sync(p);
    assert.deepEqual([await all(a), await all(b), ch.sent - before], [want, want, 0]);
    await cleanup();
  }
});

test("a download killed before it wrote a note: a tick or a removed line of the other person is not undone", async () => {
  for (const [old, theirs, mine, has, not] of [
    ["- [ ] milk\n- [ ] eggs\n- [ ] doctor\n", "- [x] milk\n- [x] eggs\n- [x] doctor\n", "- [x] milk\n- [x] eggs\n- [ ] doctor\n", "- [x] doctor", "- [ ] doctor"],
    ["a\nb\nshort\n", "a\nb\nthis line is new and long\n", "a\nb\nshort\nthis line is new and long\n", "this line is new", "short"],
  ]) {
    const { a, b, ch, cleanup } = await pair();
    await a.write("t.md", old); await sync(a); await sync(b);
    await a.write("t.md", theirs); await sync(a);
    const f = b.vault.files as any, write = f.write.bind(f);
    let dead = false;
    f.write = async (p: string, ...r: any[]) => { if (dead ||= p === "t.md") throw new Error("killed"); return write(p, ...r); };
    await b.vault.pullChanges().catch(() => {});
    await b.write("t.md", mine); await reopen(b, ch, "bob");
    for (const p of [b, a, b]) await sync(p);
    const t = await a.read("t.md");
    assert.ok(t.includes(has) && !t.includes(not), t);
    assert.equal(await b.read("t.md"), t);
    await cleanup();
  }
});

test("a new note and a renamed one in one sync; a new note from the template of the one renamed: nothing lost, no copy", async () => {
  const { a, b, ch, cleanup } = await pair();
  const head = "# Meeting\n## Who\n## What\n";
  await a.write("old.md", "one\n"); await a.write("Untitled.md", head + "Alice's notes\n"); await sync(a); await sync(b);
  await a.write("day.md", "alice\n"); await sync(a); await mv(a, "old.md", "new.md"); await mv(a, "Untitled.md", "Meeting.md"); await sync(a);
  await b.write("day.md", "bob\n"); await rename(join(b.root, "old.md"), join(b.root, "new.md")); await b.write("new.md", "one\nbob\n");
  await unlink(join(b.root, "Untitled.md")); await b.write("Meeting.md", head + "Bob's\n");
  await reopen(b, ch, "bob");
  for (const p of [b, a, b]) assert.deepEqual((await sync(p)).conflicts, []);
  const want = { "Meeting.md": head + "Alice's notes\nBob's\n", "day.md": "alice\nbob\n", "new.md": "one\nbob\n" };
  assert.deepEqual([await all(a), await all(b)], [want, want]);
  await cleanup();
});

test("a rename not known here any more, and typed in: still the same note; another note deleted before is no match", async () => {
  for (const what of ["killed", "both, closed", "empty"]) {
    const { a, b, ch, cleanup } = await pair();
    const old = what === "empty" ? "" : "one\ntwo\n";
    await a.write("old.md", old); await sync(a); await sync(b);
    if (what === "empty") {
      await unlink(join(a.root, "old.md")); await sync(a); await unlink(join(b.root, "old.md"));
      await a.write("new.md", ""); await sync(a); await a.write("new.md", "# Day\nfrom A\n"); await sync(a);
      await b.write("new.md", "# Day\nfrom B\n");
    } else {
      await mv(a, "old.md", "new.md");
      if (what !== "killed") await a.write("new.md", "one\nTWO\n");
      await sync(a);
      if (what === "killed") {
        const f = b.vault.files as any, move = f.move.bind(f), write = f.write.bind(f);
        let dead = false;
        f.move = async (x: string, y: string) => { await move(x, y); dead = true; };
        f.write = async (...r: any[]) => { if (dead) throw new Error("killed"); return write(...r); };
        await b.vault.pullChanges().catch(() => {});
      } else await rename(join(b.root, "old.md"), join(b.root, "new.md"));
      await b.write("new.md", "one\ntwo\nbob\n");
    }
    await reopen(b, ch, "bob");
    for (const p of [b, a, b]) assert.deepEqual((await sync(p)).conflicts, [], what);
    const want = { "new.md": { "killed": "one\ntwo\nbob\n", "both, closed": "one\nTWO\nbob\n", "empty": "# Day\nfrom A\nfrom B\n" }[what] };
    assert.deepEqual([await all(a), await all(b)], [want, want], what);
    await cleanup();
  }
});

test("the same new note uploaded from three devices at once: one note", async () => {
  const { a, b, ch, cleanup } = await pair();
  const c = new Peer(join(dirname(a.root), "carol")), ic = await newIdentity();
  await mkdir(c.root);
  await a.vault.addMember(ic.recipient, "carol", w.signerOf(ic.signing));
  c.vault = await Vault.join(new NodeFiles(c.root), ic, ch.transport("carol"), a.vault.vaultId!);
  for (const [p, who] of [[a, "A"], [b, "B"], [c, "C"]] as const) await p.write("day.md", `# Day\nfrom ${who}\n`);
  justBefore(c, async () => { justBefore(b, () => a.vault.pushChanges()); await b.vault.pushChanges(); });
  for (const p of [c, b, a, c, b, a]) await sync(p);
  const files = await all(a);
  assert.deepEqual([files, files], [await all(b), await all(c)]);
  assert.deepEqual(Object.keys(files), ["day.md"]);
  assert.deepEqual(files["day.md"].trim().split("\n").sort(), ["# Day", "from A", "from B", "from C"]);
  await cleanup();
});

test("nothing lost: one device deletes a folder while another adds a note in it", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("Proj/one.md", "one\n");
  await sync(a); await sync(b);
  await rm(join(a.root, "Proj"), { recursive: true });
  await b.write("Proj/two.md", "two\n");
  await sync(a); await sync(b); await sync(a);
  for (const p of [a, b]) assert.equal(await p.read("Proj/two.md"), "two\n");
  assert.deepEqual(await a.files(), await b.files());
  await cleanup();
});

test("nothing lost: the same new note made on two devices", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("Daily/2026-11-30.md", "alice's morning\n");
  await b.write("Daily/2026-11-30.md", "bob's evening\n");
  await sync(a); await sync(b); await sync(a);
  for (const p of [a, b]) {
    const t = await allText(p);
    assert.ok(t.includes("alice's morning") && t.includes("bob's evening"), t);
  }
  assert.deepEqual(await a.files(), await b.files());
  await cleanup();
});

test("the same new note from one template on two offline devices: one note, shared lines once, every line kept", async () => {
  const { a, b, cleanup } = await pair();
  const day = (mood: string, line: string) => `---\ntags: daily\nmood: ${mood}\n${line ? "bob: yes\n" : ""}---\n# Today\n\n## Log\n${line || "alice's morning\n"}`;
  await a.write("Daily/1.md", day("good", "")); await b.write("Daily/1.md", day("bad", "bob's evening\n"));
  await sync(a);
  await b.vault.pendingRequests(); // the plugin looks for requests first: that reads the log too
  const r = await b.vault.pushChanges();
  assert.deepEqual([r.conflicts, r.merged], [[], ['Daily/1.md: made on two devices, now one note; property "mood": the vault\'s stays, dropped "mood: bad"']]);
  await b.vault.pullChanges(); await sync(a);
  const want = "---\ntags: daily\nmood: good\nbob: yes\n---\n# Today\n\n## Log\nalice's morning\nbob's evening\n";
  for (const p of [a, b]) assert.deepEqual([await p.files(), await p.read("Daily/1.md")], [["Daily/1.md"], want]);
  await a.write("Daily/1.md", want + "later\n"); await sync(a); // and goes on as one note
  await b.write("Daily/1.md", want.replace("# Today", "# Monday")); await sync(b); await sync(a);
  for (const p of [a, b]) assert.deepEqual([await p.files(), await p.read("Daily/1.md")], [["Daily/1.md"], want.replace("# Today", "# Monday") + "later\n"]);
  await cleanup();
});

test("the same new note, typed in while it becomes one: what was typed is in it", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "alice\n"); await b.write("n.md", "bob\n");
  await sync(a);
  b.vault.beforeWrite = async (p) => { b.vault.beforeWrite = async () => {}; await b.write(p, "bob\ntyped\n"); };
  assert.deepEqual((await sync(b)).conflicts, []); await sync(a);
  for (const p of [a, b]) assert.deepEqual([await p.files(), await p.read("n.md")], [["n.md"], "alice\nbob\ntyped\n"]);
  await cleanup();
});

test("an old copy of a note keeps both files (joining, a folder picked later): lines deleted long ago do not come back", async () => {
  const { a, b, ch, cleanup } = await trio();
  await b.write(DEVICE_IGNORE_FILE, deviceIgnore([], [], [], [], ".obsidian"));
  b.vault = await Vault.open(new NodeFiles(b.root), b.vault.me, b.vault.transport);
  await a.write("n.md", "one\ndeleted long ago\n"); await sync(a); await sync(b);
  await b.write("n.md", "one\ndeleted long ago\nbob\n");
  await a.write("n.md", "one\n"); await sync(a);
  const d = new Peer(join(dirname(a.root), "dave")), id = await newIdentity();
  await mkdir(d.root);
  await d.write("n.md", "one\ndeleted long ago\ndave\n");
  await a.vault.addMember(id.recipient, "dave", w.signerOf(id.signing));
  d.vault = await Vault.join(new NodeFiles(d.root), id, ch.transport(), a.vault.vaultId!);
  await sync(d);
  assert.deepEqual([await d.read("n.md"), (await d.files()).length], ["one\n", 2]);
  await a.write("n.md", "one\nnew\n"); await sync(a); // this edit comes down in the same sync as bob's pick
  await b.write(DEVICE_IGNORE_FILE, deviceIgnore(["."], [], [], [], ".obsidian"));
  b.vault = await Vault.open(new NodeFiles(b.root), b.vault.me, b.vault.transport);
  await sync(b);
  assert.deepEqual([await b.read("n.md"), (await b.files()).length], ["one\nnew\n", 3]);
  await cleanup();
});

test("union of two texts", () => {
  const t = (a: string, b: string) => union(a, b)!.text;
  assert.equal(t("a", "b"), "a\nb");
  assert.equal(t("a\nb", "a\nb\nc\n"), "a\nb\nc\n");
  assert.equal(t("", "b"), "b");
  assert.equal(t("a\n", ""), "a\n");
  assert.equal(t("---\nk: 1\n---", "text"), "---\nk: 1\n---\ntext");
  assert.equal(t("text\n", "---\nk: 1\n---\ntext\n"), "---\nk: 1\n---\ntext\n");
  assert.equal(t("---\n---\n", "---\ntags:\n  - x\n---\n"), "---\ntags:\n  - x\n---\n");
  const u = union("---\ntags:\n  - x\n---\n", "---\ntags:\n  - y\n---\n")!;
  assert.deepEqual([u.text, u.dropped], ["---\ntags:\n  - x\n---\n", [["tags", "tags:\n  - y"]]]);
});

test("nothing lost: a device offline for a while edits a note the others changed many times", async () => {
  const { a, b, c, cleanup } = await trio();
  await a.write("n.md", "top\n\nmiddle\n\nbottom\n");
  await sync(a); await sync(b); await sync(c);
  await c.write("n.md", "top\n\nmiddle\n\nbottom\ncarol, offline\n"); // carol is offline: no sync
  for (let i = 0; i < 5; i++) {
    await a.write("n.md", (await a.read("n.md")).replace("top", `top ${i}`));
    await sync(a); await sync(b);
    await b.write("n.md", (await b.read("n.md")).replace("middle", `middle ${i}`));
    await sync(b); await sync(a);
  }
  await sync(c); await sync(a); await sync(b);
  const want = await a.read("n.md");
  assert.ok(want.includes("top 4") && want.includes("middle 4") && want.includes("carol, offline"), want);
  for (const p of [b, c]) assert.equal(await p.read("n.md"), want);
  await cleanup();
});

test("joining: the vault's Obsidian settings replace the device's own (no conflict copies); phone UI state is not synced", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "tgsync-ts-"));
  const ch = new FakeChannel();
  const a = new Peer(join(tmp, "alice")), b = new Peer(join(tmp, "bob"));
  const ib = await newIdentity();
  await mkdir(a.root); await mkdir(b.root);
  a.vault = await Vault.create(new NodeFiles(a.root), await newIdentity(), ch.transport(), "alice");
  await a.write(".obsidian/app.json", "vault's");
  await a.write(".obsidian/workspace-mobile.json", "alice's open tabs");
  await a.vault.pushChanges();
  await a.vault.addMember(ib.recipient, "bob", w.signerOf(ib.signing));
  await b.write(".obsidian/app.json", "bob's own");
  await b.write(".obsidian/hotkeys.json", "only bob has this");
  await b.write(".obsidian/workspace-mobile.json", "bob's open tabs");
  b.vault = await Vault.join(new NodeFiles(b.root), ib, ch.transport(), a.vault.vaultId!);
  const r = await sync(b);
  await sync(a);
  assert.deepEqual(r.conflicts, []);
  assert.equal(await b.read(".obsidian/app.json"), "vault's");
  assert.equal(await a.read(".obsidian/hotkeys.json"), "only bob has this", "the device's other settings are shared");
  assert.deepEqual([await a.read(".obsidian/workspace-mobile.json"), await b.read(".obsidian/workspace-mobile.json")], ["alice's open tabs", "bob's open tabs"]);
  await rm(tmp, { recursive: true, force: true });
});

test("typed in a file while its new version downloads: what was typed stays, and the next sync merges it", async () => {
  const { a, b, cleanup } = await pair();
  for (const f of ["n.md", "pic.png", "gone.md"]) await a.write(f, "old\n");
  await sync(a); await sync(b);
  await a.write("n.md", "old\nalice\n"); await a.write("pic.png", "alice"); await a.write("new.md", "alice\n"); await unlink(join(a.root, "gone.md"));
  await sync(a);
  const asked: string[] = [];
  b.vault.beforeWrite = async (p) => { // the editor saves what bob typed, after the folder was read
    asked.push(p);
    if (p === "n.md") await b.write(p, "bob\nold\n");
    else await b.write(p, `bob ${p}`);
  };
  await b.vault.pullChanges();
  b.vault.beforeWrite = async () => {};
  assert.deepEqual(asked.sort(), ["gone.md", "n.md", "new.md", "pic.png"]);
  assert.deepEqual([await b.read("n.md"), await b.read("pic.png"), await b.read("new.md"), await b.read("gone.md")], ["bob\nold\n", "bob pic.png", "bob new.md", "bob gone.md"]);
  await sync(b); await sync(a); await sync(b);
  assert.equal(await a.read("n.md"), "bob\nold\nalice\n", "both edits");
  const texts = await Promise.all((await a.files()).map((f) => a.read(f)));
  assert.equal(await a.read("new.md"), "alice\nbob new.md\n", "a new note on both: one note");
  for (const t of ["alice", "bob pic.png", "bob gone.md"]) assert.ok(texts.includes(t), `kept: ${t}`);
  assert.deepEqual(await b.files(), await a.files());
  await cleanup();
});

test("typed on after an upload that merged with someone's edit, before the merged note came down: still one note", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "one\ntwo\nthree\n"); await sync(a); await sync(b);
  await a.write("n.md", "one\nalice\ntwo\nthree\n"); await sync(a);
  await b.write("n.md", "one\ntwo\nthree\nbob\n");
  await b.vault.pushChanges(); // merged in the vault; bob's file is still his own
  await b.write("n.md", "one\ntwo\nthree\nbob typed on\n");
  for (const v of [b, a, b]) assert.deepEqual((await sync(v)).conflicts, []);
  for (const v of [a, b]) assert.deepEqual([await v.read("n.md"), await v.files()], ["one\nalice\ntwo\nthree\nbob typed on\n", ["n.md"]]);
  await cleanup();
});

test("a file saved again as it was does not hold up its new version", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "old\n"); await sync(a); await sync(b);
  await a.write("n.md", "new\n"); await sync(a);
  b.vault.beforeWrite = (p) => b.write(p, "old\n");
  await b.vault.pullChanges();
  assert.equal(await b.read("n.md"), "new\n");
  await cleanup();
});

test("restore and go back before the newest versions came down: no conflict copy, everyone gets the choice", async () => {
  const { a, b, cleanup } = await pair();
  for (const [n, p] of [["1", "p1"], ["2", "p2"]]) { await a.write("n.md", `${n}\n`); await a.write("p.png", p); await sync(a); await sync(b); }
  const first = (await b.vault.log()).filter((r) => r.path === "p.png").at(-1)!.rev;
  await a.write("n.md", "3\n"); await a.write("p.png", "p3"); await a.write("late.png", "late"); await sync(a);
  await b.vault.fetchChanges(); // cut before the files
  await b.vault.restoreVersion("n.md", (await b.vault.versions("n.md")).at(-1)!.rev);
  await sync(b); await sync(a);
  assert.deepEqual([await a.read("n.md"), await a.files()], ["1\n", ["late.png", "n.md", "p.png"]]);

  await a.write("p.png", "p4"); await sync(a);
  await b.vault.fetchChanges();
  await b.vault.restoreTo("", first);
  await sync(b); await sync(a);
  assert.deepEqual([await a.read("p.png"), await a.files()], ["p1", ["n.md", "p.png"]]);
  await cleanup();
});

test("a big first upload goes out in parts; deletes only after all of it, but a change of case at once", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("0old.bin", "x"); await a.write("case.bin", "case"); await sync(a);
  await unlink(join(a.root, "0old.bin"));
  await rename(join(a.root, "case.bin"), join(a.root, "Case.bin"));
  for (let i = 100; i < 240; i++) await a.write(`f${i}.bin`, new Uint8Array(250 * 1024).fill(i)); // 35 MB
  const lists: string[] = [], plan = a.vault.engine.planPush.bind(a.vault.engine);
  a.vault.engine.planPush = (l, s) => { if (l) lists.push(l); return plan(l, s); };
  const r = await a.vault.pushChanges();
  assert.equal(lists.length, 2);
  assert.ok(lists.every((l) => l.length < 50 * 1024 * 1024));
  assert.ok(!JSON.parse(lists[1])["f150.bin"].bytes, "sent with the first part");
  assert.ok(r.pushed_paths.indexOf("0old.bin") > r.pushed_paths.indexOf("f200.bin"), "in the last part");
  assert.ok(r.pushed_paths.indexOf("case.bin") < r.pushed_paths.indexOf("Case.bin"));
  assert.deepEqual(await a.vault.pendingChanges(), []);
  await sync(b);
  assert.deepEqual(await b.files(), await a.files());
  await cleanup();
});

test("a sync with nothing new writes nothing", async () => {
  const { a, cleanup } = await pair();
  await a.write("n.md", "note\n"); await a.write("p.png", "pic");
  const old = new Date(Date.now() - 60_000);
  for (const f of ["n.md", "p.png", ".tgsyncignore"]) await utimes(join(a.root, f), old, old);
  await sync(a); await sync(a);
  const wrote: string[] = [], write = a.vault.files.write.bind(a.vault.files);
  a.vault.files.write = (p, d, m) => { wrote.push(p); return write(p, d, m); };
  await sync(a);
  assert.deepEqual(wrote, []);
  await cleanup();
});

const notesOf = async (p: Peer) => (await readdir(join(p.root, NOTES_DIR))).sort();

test("notes are saved apart: one edit writes one of their files; a state of 0.3.31 is taken over", async () => {
  const { a, ch, cleanup } = await pair();
  for (let i = 0; i < 100; i++) await a.write(`${i}.md`, `note ${i}\n`);
  await sync(a);
  const before = await notesOf(a);
  await a.write("7.md", "note 7, changed\n"); await sync(a);
  const after = await notesOf(a);
  assert.equal(after.filter((n) => !before.includes(n)).length, 1);
  assert.equal(after.length, before.length, "the old one is gone");

  await writeFile(join(a.root, ENGINE_FILE), a.vault.engine.save()); // all in one file
  await rm(join(a.root, NOTES_DIR), { recursive: true });
  await reopen(a, ch, "alice");
  assert.equal(a.vault.engine.text("7.md"), "note 7, changed\n");
  await a.write("8.md", "note 8, changed\n"); await sync(a);
  await reopen(a, ch, "alice");
  assert.equal(a.vault.engine.text("8.md"), "note 8, changed\n");
  assert.equal((await notesOf(a)).length, before.length);
  await cleanup();
});

test("a notes file is lost: the vault is read again from the group, with one history", async () => {
  const { a, ch, cleanup } = await pair();
  await a.write("n.md", "1\n"); await sync(a);
  await a.write("n.md", "1\n2\n"); await sync(a);
  const log = await a.vault.log();
  await unlink(join(a.root, NOTES_DIR, (await notesOf(a))[0]));
  await reopen(a, ch, "alice");
  const r = await sync(a);
  assert.deepEqual([r.pushed_paths, r.conflicts, await a.files()], [[], [], ["n.md"]]);
  assert.deepEqual(await a.vault.pendingChanges(), []);
  assert.deepEqual(await a.vault.log(), log);
  await cleanup();
});

test("a damaged notes file is written again after the group was read once more", async () => {
  const { a, ch, cleanup } = await pair();
  await a.write("n.md", "1\n"); await sync(a);
  const file = join(a.root, NOTES_DIR, (await notesOf(a))[0]), good = await readFile(file);
  await writeFile(file, "");
  await reopen(a, ch, "alice"); await sync(a);
  assert.deepEqual(await readFile(file), good);
  await cleanup();
});

test("killed while a download writes: what it wrote is not sent as an edit, also with newer edits in the group", async () => {
  for (const more of [false, true]) {
    const { a, b, ch, cleanup } = await pair();
    await a.write("n.md", "one\n"); await a.write("m.md", "m\n"); await sync(a); await sync(b);
    await a.write("n.md", "one\nadded\n"); await a.write("m.md", "m2\n"); await sync(a);
    const f = b.vault.files, write = f.write.bind(f);
    let wrote = 0;
    f.write = async (p, ...rest) => {
      if (wrote && p.startsWith(".tgsync/")) throw new Error("killed");
      if (p.endsWith(".md")) wrote++;
      return write(p, ...rest);
    };
    await assert.rejects(b.vault.pullChanges(), /killed/);
    assert.equal(wrote, 2);
    if (more) { await a.write("n.md", "one\nadded\nlater\n"); await sync(a); }
    await reopen(b, ch, "bob");
    assert.deepEqual((await sync(b)).pushed_paths, []);
    await sync(a);
    const want = { "m.md": "m2\n", "n.md": more ? "one\nadded\nlater\n" : "one\nadded\n" };
    assert.deepEqual([await all(a), await all(b)], [want, want]);
    await cleanup();
  }
});

test("two people make the same edit: it is there once", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("n.md", "one\n"); await sync(a); await sync(b);
  await a.write("n.md", "one\ntwo\n"); await b.write("n.md", "one\ntwo\n");
  await sync(a); await sync(b); await sync(a);
  for (const p of [a, b]) assert.deepEqual(await all(p), { "n.md": "one\ntwo\n" });
  await cleanup();
});

test("a renamed note typed in while the sync reads it is still a rename at the next sync", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("old.md", "one\ntwo\nthree\n"); await sync(a); await sync(b);
  await b.write("old.md", "one by B\ntwo\nthree\n");
  await mv(a, "old.md", "new.md"); await a.write("new.md", "one\ntwo\nthree\nfour\n");
  const f = a.vault.files, read = f.read.bind(f);
  let once = true;
  f.read = async (p) => { if (p === "new.md" && once) { once = false; await a.write("new.md", "one\ntwo\nthree\nfour\nfive\n"); } return read(p); };
  assert.deepEqual((await sync(a)).pushed_paths, []);
  await sync(a); assert.equal(a.vault.renamed.size, 0);
  await sync(b); await sync(a); await sync(b);
  const want = { "new.md": "one by B\ntwo\nthree\nfour\nfive\n" };
  assert.deepEqual([await all(a), await all(b)], [want, want]);
  await cleanup();
});

test("a new note made between upload and download, which someone else made too: one note", async () => {
  const { a, b, cleanup } = await pair();
  await a.write("day.md", "# Day\nfrom A\n"); await sync(a);
  await b.vault.pushChanges(); await b.write("day.md", "# Day\nfrom B\n"); await b.vault.pullChanges();
  assert.deepEqual((await sync(b)).conflicts, []);
  await sync(a);
  const want = { "day.md": "# Day\nfrom A\nfrom B\n" };
  assert.deepEqual([await all(a), await all(b)], [want, want]);
  await cleanup();
});

test("a synced file whose name is no longer allowed is not sent as deleted", async () => {
  const { a, cleanup } = await pair();
  const bad = `${"d".repeat(120)}/${"f".repeat(120)}.png`; // too long: a name with ":" cannot be made on Windows
  await a.write(bad, "x");
  a.vault.engine.materialized(JSON.stringify({ ...JSON.parse(a.vault.engine.synced()), [bad]: "0".repeat(64) }));
  assert.ok(!(await a.vault.pendingChanges()).some((c) => c.path === bad));
  await cleanup();
});

test("a message too big to be a record or a member list is not downloaded", async () => {
  const { a, b, ch, cleanup } = await pair();
  await sync(a);
  const ids = [await ch.transport().send(KIND.record, new Uint8Array(9)), await ch.transport().send(KIND.descriptor, new Uint8Array(9)), await ch.transport().send(KIND.join, new Uint8Array(9))];
  for (const p of [a, b]) {
    const t = p.vault.transport, iter = t.iterAfter, fetch = t.fetch;
    t.iterAfter = async function* (id) { for await (const m of iter(id)) yield ids.includes(m.id) ? { ...m, size: 33 * 1024 * 1024 } : m; };
    t.fetch = (id) => { assert.ok(!ids.includes(id), `downloaded ${id}`); return fetch(id); };
  }
  await a.write("n.md", "note\n"); await sync(a); await sync(b);
  assert.equal(await b.read("n.md"), "note\n");
  assert.deepEqual(await a.vault.pendingRequests(), []);
  assert.equal((await Vault.discover(b.vault.transport, b.vault.me)).size, 1);
  await cleanup();
});

test("a join request still waits until it is deleted, or we were let in and removed again", async () => {
  const { a, ch, cleanup } = await pair();
  const me = await newIdentity(), t = ch.transport("carol"), id = a.vault.vaultId!;
  const waits = (msg: number) => Vault.stillAsking(t, me, id, msg);
  const first = await Vault.postJoinRequest(t, me, id, "carol");
  await sync(a);
  assert.ok(await waits(first));
  await a.vault.acceptRequest((await a.vault.pendingRequests())[0]);
  await a.vault.removeMember("carol");
  assert.ok(!await waits(first), "let in, then removed");
  const second = await Vault.postJoinRequest(t, me, id, "carol");
  assert.ok(await waits(second));
  assert.equal((await a.vault.pendingRequests()).length, 1);
  ch.messages.delete(second);
  assert.ok(!await waits(second), "deleted");
  await cleanup();
});
