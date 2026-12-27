// SPDX-License-Identifier: AGPL-3.0-or-later
// The plugin (engine inside) on a sandbox group, with a stub `obsidian` module. Alice and Bob each
// use Obsidian with the plugin, each with their own tgsync account (the Account setting).
// `npm test` bundles this file with `obsidian` aliased to ./obsidian-stub.ts.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileSystemAdapter, MarkdownView, Platform, Setting, menus, modals, noticeClicks, notices } from "obsidian";
import TgsyncPlugin from "../src/main.ts";
import { SYNC_VIEW, SyncView } from "../src/view.ts";
import { HistoryModal } from "../src/ui.ts";
import { w } from "tgsync-core/host/src/core.ts";
import { newIdentity } from "tgsync-core/host/src/crypto.ts";
import { NodeFiles } from "tgsync-core/host/src/node/files.ts";
import { LockBusy } from "tgsync-core/host/src/platform.ts";
import { nodePlatform } from "tgsync-core/host/src/node/platform.ts";
import { FakeChannel, OfflineError } from "tgsync-core/host/src/transport.ts";
import { Vault } from "tgsync-core/host/src/vault.ts";
import { AdapterFiles, keychainStore, memoryLock } from "../src/mobile.ts";
import { CONFIG, KINDS, deviceIgnore } from "tgsync-core/host/src/choices.ts";
import { makeIgnore, vaultIgnore } from "tgsync-core/host/src/paths.ts";
import { loadCreds, saveCreds } from "tgsync-core/host/src/node/telegram.ts";
import { decodeInvite } from "tgsync-core/host/src/protocol.ts";
import { rolesFor } from "tgsync-core/host/src/setup.ts";

(globalThis as any).window = globalThis; // timers, as in the app
const page = (globalThis as any).document = { visibilityState: "visible" };
const tmp = mkdtempSync(join(tmpdir(), "tgsync-plugin-"));
process.env.TGSYNC_SANDBOX = join(tmp, "sb"); // keys and the "Telegram group" live in the sandbox
delete process.env.TGSYNC_HOME;
const realDevice = TgsyncPlugin.prototype.devicePlatform;
TgsyncPlugin.prototype.devicePlatform = async () => nodePlatform; // Node's files: the sandbox groups need them
const A = join(tmp, "alice"), B = join(tmp, "bob");

const editor = new MarkdownView();

async function start(folder: string, settings: object = {}) {
  const edits: (() => void)[] = []; // what Obsidian calls when a file changes
  const app: any = {
    vault: { configDir: ".obsidian", adapter: new FileSystemAdapter(folder), getAbstractFileByPath: (p: string) => (existsSync(join(folder, p)) ? {} : null), on: (_ev: string, f: () => void) => { edits.push(f); return {}; } },
    workspace: { onLayoutReady: () => {}, getLeavesOfType: () => [{ view: editor }], getActiveFile: () => null, on: () => ({}) },
  };
  const p: any = new TgsyncPlugin(app);
  await p.saveData(settings);
  await p.onload();
  p.editDelay = 50;
  p.joinEvery = () => 0;
  p.edits = edits;
  return p;
}

/** Two plugins (alice's, bob's), syncing every kind of file; `fn` runs with both; both are closed after. */
async function both(fn: (a: any, b: any) => Promise<void>) {
  const a = await start(A, { account: "alice", folders: ["."], skip: [] }), b = await start(B, { account: "bob", folders: ["."], skip: [] });
  try { await fn(a, b); } finally {
    await a.running; await b.running;
    // A window may still be loading: the next test's plugin would find the folder locked. So no new jobs, and wait for the
    // running one (at most 5 s: a failed test can leave a job that never ends).
    for (const p of [a, b]) if (p.host) p.host.use = () => new Promise(() => {});
    const idle = Promise.all([a, b].map((p) => p.host?.exclusive(async () => {})));
    let t: any;
    await Promise.race([idle, new Promise((r) => { t = setTimeout(r, 5000); })]);
    clearTimeout(t);
    await a.onunload(); await b.onunload();
  }
}

/** A Sync activity pane open in `p`'s workspace: the plugin redraws it by itself. */
function paneOf(p: any): SyncView {
  const pane = new SyncView({}, p);
  const leaves = p.app.workspace.getLeavesOfType;
  p.app.workspace.getLeavesOfType = (t: string) => (t === SYNC_VIEW ? [{ view: pane }] : leaves(t));
  pane.draw(); // as when it opens
  return pane;
}
/** The pane's heading and status line (if any). */
const paneText = (pane: SyncView) => pane.contentEl.kids.filter((k: any, i: number) => !k.hidden && (i === 0 || k.classes.includes("tgsync-status"))).map((k: any) => k.text);
const buttons = (pane: SyncView) => pane.contentEl.kids.flatMap((k: any) => k.kids).filter((k: any) => k.classes.includes("button")).map((k: any) => k.text);

/** `admin` asks about requests now (not in 10 minutes). -> the requests it showed. */
async function requests(admin: any): Promise<any[]> {
  const asked: any[] = [];
  admin.askAccept = (r: any) => asked.push(r);
  admin.lastAsk = 0;
  await admin.sync(false);
  return asked;
}

test("alice starts a vault in Obsidian; bob asks to join, is let in with one click, and joins by himself", async () => {
  await both(async (a, b) => {
    mkdirSync(A, { recursive: true });
    writeFileSync(join(A, "welcome.md"), "hi from alice\n");
    await a.setup.create();
    assert.ok(a.host.cfg(), "the vault is set up");
    await a.sync(false);
    const inv = await a.setup.invite();
    assert.equal(await a.setup.invite(), inv, "the next invite, made from this device's copy at once, is the same");
    assert.deepEqual((await a.setup.membersNow()).members, (await a.setup.members()).members, "members at once = members from Telegram");
    const w = await b.setup.join(inv);
    assert.match(w?.code ?? "", /^[0-9a-f]{4}-[0-9a-f]{4}$/, "waiting, with the code alice sees beside his name");
    await b.sync(false);
    assert.equal(b.state, "waiting");
    assert.deepEqual(b.tab.getSettingDefinitions().map((g: any) => g.heading), ["Waiting to be let in"], "settings: only the wait, with Cancel");
    assert.deepEqual(await b.setup.waiting(), w);

    const asked = await requests(a);
    assert.equal(asked.length, 1, "alice is asked about the request");
    assert.equal(asked[0].code, w!.code, "with bob's code");
    assert.match(a.bars[0].text, /1 waiting to join/, "the request waits in the status bar");
    const top = a.tab.getSettingDefinitions().find((g: any) => g.heading === "Waiting to be let in");
    assert.ok(top?.visible && top.items.length === 1 && /asks to join/.test(top.items[0].name), "and at the top of tgsync's settings");
    assert.ok(a.commands.some((c: any) => c.id === "waiting"), "a command opens it");
    const again = await start(A, a.settings); // Obsidian restarted
    try {
      assert.match(again.bars[0].text, /1 waiting to join/, "after a restart: shown at once, before any sync");
      assert.equal((await requests(again)).length, 0, "and not asked about again");
    } finally { await again.onunload(); }
    await a.sync(false);
    assert.equal(asked.length, 1, "asked once; then it waits");
    await b.sync(false);
    assert.equal(b.state, "waiting", "nobody is in before alice says so");

    await a.setup.accept(asked[0]);
    a.decided(asked[0]);
    assert.doesNotMatch(a.bars[0].text, /waiting to join/);
    assert.equal(a.tab.getSettingDefinitions().find((g: any) => g.heading === "Waiting to be let in")?.visible, false);
    await assert.rejects(a.setup.accept(asked[0]), /no longer waiting/);
    await b.sync(false);
    assert.equal(b.state, "synced", "joined by himself");
    assert.equal(readFileSync(join(B, "welcome.md"), "utf8"), "hi from alice\n");
    assert.equal(await b.setup.waiting(), null);
    assert.equal((await requests(a)).length, 0, "nobody left waiting");
    const names = (await a.setup.members()).members.map((m: any) => m.name);
    assert.ok(names.every((n: string) => /\([0-9a-f]{4}-[0-9a-f]{4}\)$/.test(n)), `members show their code: ${names}`);
  });
});

test("sync downloads others' changes and uploads yours; quiet unless asked", async () => {
  await both(async (a, b) => {
    writeFileSync(join(A, "from-alice.md"), "hello bob\n");
    await a.sync(false);
    notices.length = 0;
    await b.sync(false);
    assert.equal(readFileSync(join(B, "from-alice.md"), "utf8"), "hello bob\n");
    assert.equal(b.state, "synced");
    assert.equal(b.bars[0].text, "✓ Synced");
    assert.deepEqual(notices, []); // automatic syncs say nothing
    assert.ok(editor.saved > 0, "open notes are saved before syncing");
    assert.ok(b.activity.some(([, t]: [number, string]) => t === "Downloaded from-alice.md"), "the sync log says what came down");

    writeFileSync(join(B, "from-bob.md"), "hi alice\n");
    await b.sync(true);
    assert.ok(notices.some((n) => n.includes("1 uploaded")), notices.join("\n"));
    await a.sync(false);
    assert.equal(readFileSync(join(A, "from-bob.md"), "utf8"), "hi alice\n");
  });
});

test("undo a member's changes: their edits go, others' later lines stay, deleted files come back, theirs go", async () => {
  await both(async (a, b) => {
    const u = (f: string, p: string) => join(f, "undo", p);
    mkdirSync(join(A, "undo"), { recursive: true });
    writeFileSync(u(A, "plan.md"), "plan\nmilk\n");
    writeFileSync(u(A, "keep.md"), "keep me\n");
    writeFileSync(u(A, "pic.bin"), "alice pic");
    await a.sync(false);
    await b.sync(false);
    const since = Math.floor(Date.now() / 1000) + 1; // records carry whole seconds: bob's older notes stay
    await new Promise((r) => setTimeout(r, since * 1000 - Date.now()));
    writeFileSync(u(B, "plan.md"), "plan\nJUNK\n");
    unlinkSync(u(B, "keep.md"));
    writeFileSync(u(B, "pic.bin"), "bob junk");
    writeFileSync(u(B, "spam.md"), "spam\n");
    await b.sync(false);
    await a.sync(false);
    writeFileSync(u(A, "plan.md"), "plan\nJUNK\nbread\n"); // alice writes after bob
    await a.sync(false);

    const bob = (await a.setup.members()).members.find((m: any) => !m.you);
    const dry = await a.setup.undoMember(bob.id, since, true);
    assert.deepEqual([...dry.restored].sort(), ["undo/keep.md", "undo/pic.bin", "undo/plan.md"]);
    assert.deepEqual(dry.removed, ["undo/spam.md"]);
    assert.ok(existsSync(u(A, "spam.md")), "a dry run changes nothing");
    assert.deepEqual(Object.fromEntries(dry.files.map((f: any) => [f.path, f.did])),
      { "undo/keep.md": "deleted", "undo/pic.bin": "changed", "undo/plan.md": "changed", "undo/spam.md": "added" });
    await a.setup.undoMember(bob.id, since, false, dry.files.map((f: any) => f.path).filter((p: string) => p !== "undo/pic.bin")); // untick pic.bin
    await a.sync(false);
    await b.sync(false);
    for (const f of [A, B]) {
      assert.equal(readFileSync(u(f, "plan.md"), "utf8"), "plan\nmilk\nbread\n", "junk gone, milk back, alice's bread kept");
      assert.equal(readFileSync(u(f, "keep.md"), "utf8"), "keep me\n");
      assert.equal(readFileSync(u(f, "pic.bin"), "utf8"), "bob junk", "an unticked file is left as it is");
      assert.ok(!existsSync(u(f, "spam.md")), "what bob made is gone");
    }
    assert.ok(existsSync(join(B, "from-bob.md")), "bob's changes from before `since` stay");
  });
});

test("an edit is uploaded by itself a moment later", async () => {
  await both(async (a, b) => {
    const started: Promise<void>[] = [];
    const sync = b.sync.bind(b);
    b.sync = (loud: boolean) => { const r = sync(loud); started.push(r); return r; };
    writeFileSync(join(B, "typed.md"), "typed in Obsidian\n");
    for (const h of b.edits) h({ path: "typed.md" }); // Obsidian reports the change
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(started.length > 0, "the edit started a sync by itself");
    await Promise.all(started);
    await a.sync(false);
    assert.equal(readFileSync(join(A, "typed.md"), "utf8"), "typed in Obsidian\n");
  });
});

test("an automatic sync shows \"syncing\" only while a file moves; by hand it shows on the click", async () => {
  await both(async (a, b) => {
    await a.sync(false); await b.sync(false);
    const states: string[] = [], show = b.show.bind(b);
    b.show = (s: string) => { states.push(s); show(s); };
    await b.sync(false);
    assert.equal(b.state, "synced", b.lastError);
    assert.ok(!states.includes("syncing"), `nothing moved: ${states}`);
    writeFileSync(join(A, "moves.md"), "one\n");
    await a.sync(false);
    await b.sync(false);
    assert.ok(states.includes("syncing"), "a file came down");
    assert.equal(b.state, "synced");
    states.length = 0;
    const run = b.sync(true);
    assert.deepEqual(states, ["syncing"]);
    await run;
    // files this device does not sync are looked at each time, but do not move
    writeFileSync(join(B, ".tgsync", "ignore"), "moves.md\nleft-out.md\n");
    writeFileSync(join(A, "left-out.md"), "not for bob\n");
    await a.sync(false); await b.sync(false);
    states.length = 0;
    await b.sync(false);
    assert.ok(!states.includes("syncing"), `left out here: ${states}`);
    await b.writeChoices();
    await b.sync(false);
  });
});

test("a file tgsync writes starts no second sync; a person's edit does", async () => {
  await both(async (a, b) => {
    mkdirSync(join(A, "new-dir"), { recursive: true });
    writeFileSync(join(A, "new-dir", "down.md"), "from alice\n");
    await a.sync(false); await b.sync(false);
    const event = (path: string) => { for (const h of b.edits) h({ path }); return b.editTimer !== null; };
    assert.equal(event("new-dir/down.md"), false, "just downloaded");
    assert.equal(event("new-dir"), false, "its new folder");
    assert.equal(event("x.md.tgsync-tmp"), false, "a file being written");
    assert.equal(event("mine.md"), true);
    b.stopTimers();
  });
});

test("the same problem is told once, not at every sync; Sync now tells it again; back after it was gone: told again", async () => {
  await both(async (_a, b) => {
    const link = join(B, "link.md"), told = () => notices.splice(0).filter((n) => n.includes("link.md")).length;
    const lines = () => b.activity.filter(([, t]: [number, string]) => t.startsWith("Skipped: link.md")).length;
    symlinkSync(join(tmp, "nowhere"), link);
    notices.length = 0;
    for (let i = 0; i < 3; i++) { await b.sync(false); writeFileSync(join(B, "between.md"), `${i}\n`); }
    assert.equal(b.state, "synced", b.lastError);
    assert.deepEqual([told(), lines()], [1, 1]);
    await b.sync(true);
    assert.deepEqual([told(), lines()], [1, 1], "by hand: a notice, no new log line");
    unlinkSync(link);
    await b.sync(false);
    symlinkSync(join(tmp, "nowhere"), link);
    await b.sync(false);
    assert.deepEqual([told(), lines()], [1, 2]);
    unlinkSync(link);
    await b.sync(false);
  });
});

test("the app goes to the background: a waiting edit is sent at once; back again: a look for others' changes", async () => {
  await both(async (_a, b) => {
    let runs = 0;
    b.autoSync = () => { runs++; };
    b.editDelay = 60_000;
    const go = (to: string) => { page.visibilityState = to; b.dom.visibilitychange(); };
    try {
      go("hidden");
      assert.equal(runs, 0, "nothing waits");
      go("visible");
      assert.equal(runs, 1);
      for (const h of b.edits) h({ path: "leaving.md" });
      go("hidden");
      assert.equal(runs, 2);
      assert.equal(b.editTimer, null, "not sent a second time");
      Platform.isMobile = true; // Obsidian saves the last words only now: Android may stop the app before any wait ends
      b.edits[0]({ path: "leaving.md" });
      assert.equal(runs, 3);
      const saved = editor.saved; // typed and left before Obsidian's own save: no edit is known yet
      go("hidden");
      assert.equal(editor.saved, saved + 1);
    } finally { Platform.isMobile = false; page.visibilityState = "visible"; b.stopTimers(); }
  });
});

test("a note renamed in Obsidian, twice, is renamed on the other device; its log says so", async () => {
  await both(async (a, b) => {
    writeFileSync(join(A, "name-1.md"), "text\n");
    await a.sync(false); await b.sync(false);
    const mv = (from: string, to: string) => { renameSync(join(A, from), join(A, to)); a.edits.at(-1)({ path: to }, from); };
    mv("name-1.md", "name-2.md"); mv("name-2.md", "name-3.md");
    writeFileSync(join(A, "name-3.md"), "text\nmore\n");
    a.stopTimers();
    await a.sync(false); await b.sync(false);
    assert.ok(b.activity.some(([, t]: [number, string]) => t === "Renamed name-1.md to name-3.md (renamed on another device)"));
    assert.equal(readFileSync(join(B, "name-3.md"), "utf8"), "text\nmore\n");
    assert.ok(!existsSync(join(B, "name-1.md")));
  });
});

test("a rename that came from another device is not told as one made here", async () => {
  await both(async (a, b) => {
    writeFileSync(join(A, "own-1.md"), "text\n");
    await a.sync(false); await b.sync(false);
    renameSync(join(A, "own-1.md"), join(A, "own-2.md"));
    await a.sync(false); await b.sync(false);
    assert.ok(existsSync(join(B, "own-2.md")));
    b.edits.at(-1)({ path: "own-2.md" }, "own-1.md"); // Obsidian reports tgsync's own rename
    assert.equal(b.host.renamed.size, 0);
    b.edits.at(-1)({ path: "own-3.md" }, "own-2.md"); // the person's
    assert.deepEqual([...b.host.renamed], [["own-3.md", "own-2.md"]]);
    b.host.renamed.clear();
  });
});

test("Obsidian starts: the notes sync first, then it looks who asked to join", async () => {
  await both(async (a) => {
    const did: string[] = [], open = a.host.use.bind(a.host);
    a.host.use = (f: any, urgent?: boolean) => open(async (v: any) => {
      const push = v.pushChanges.bind(v), look = v.pendingRequests.bind(v);
      v.pushChanges = (...x: any[]) => { did.push("notes"); return push(...x); };
      v.pendingRequests = () => { did.push("requests"); return look(); };
      return f(v);
    }, urgent);
    await a.sync(false);
    assert.deepEqual(did, ["notes", "requests"]);
  });
});

test("both changed one file: both versions kept and the user is told; notes merge", async () => {
  await both(async (a, b) => {
    writeFileSync(join(A, "plan.md"), "plan\n");
    await a.sync(false);
    await b.sync(false);
    writeFileSync(join(A, "pic.bin"), "alice");
    writeFileSync(join(B, "pic.bin"), "bob");
    writeFileSync(join(A, "plan.md"), "plan\nalice's line\n");
    writeFileSync(join(B, "plan.md"), "bob's line\nplan\n");
    await a.sync(false);
    notices.length = 0;
    await b.sync(false);
    assert.ok(notices.some((n) => n.includes("pic.bin was changed on two devices")), notices.join("\n"));
    const note = readFileSync(join(B, "plan.md"), "utf8");
    assert.ok(note.includes("alice's line") && note.includes("bob's line"), note);
  });
});

test("older versions of a file come back", async () => {
  await both(async (a) => {
    writeFileSync(join(A, "draft.md"), "first\n");
    await a.sync(false);
    writeFileSync(join(A, "draft.md"), "second\n");
    await a.sync(false);
    const rows = await a.setup.versions("draft.md");
    assert.ok(rows.length >= 2, JSON.stringify(rows));
    await a.setup.restore("draft.md", rows[rows.length - 1].rev);
    assert.equal(readFileSync(join(A, "draft.md"), "utf8"), "first\n");
  });
});

/** The button labelled `text` anywhere in a stub element. */
const button = (el: any, text: string): any => el.text === text && el.click ? el : el.kids.map((k: any) => button(k, text)).find(Boolean);
/** Wait until `f()` is truthy (a window loading its list). */
async function until<T>(f: () => T): Promise<T> {
  for (let i = 0; i < 200; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("timed out");
}

test("the status icon opens Obsidian Sync's menu: pause, version history, activity, settings", async () => {
  await both(async (a) => {
    const titles = () => { a.bars[0].clicked({}); return menus.at(-1)!.items.map((i) => i.title); };
    assert.deepEqual(titles(), ["Pause", "Version history", "Sync activity", "Sync settings"]);
    menus.at(-1)!.items[0].f();
    assert.ok(a.paused, "Pause pauses");
    assert.equal(titles()[0], "Resume");
    menus.at(-1)!.items[0].f();
    assert.ok(!a.paused, "Resume resumes");
    await a.running; // Resume started a sync: done before the next test uses the folder
    a.app.workspace.getActiveFile = () => null;
  });
});

test("the activity pane's log filters like Obsidian Sync's: all, errors, skipped, conflicts, and a search box; older days show their date", async () => {
  await both(async (_a, b) => {
    const now = Date.now(), old = now - 3 * 86_400_000;
    b.activity = [[old, "Uploaded a.md"], [now, "Problem: no network"], [now, "Skipped: big.mov is over 2 GB"], [now, "Changed on two devices at once: b.png; the other version is b (conflict).png"], [now, "Downloaded notes/c.md"]];
    const { filters, search, log } = (paneOf(b) as any).els;
    const shown = () => log.kids.map((k: any) => k.text.split("  ")[1]);
    assert.deepEqual(filters.map((k: any) => k.text), ["All", "Errors", "Skipped", "Conflicts"]);
    assert.equal(shown().length, 5);
    assert.equal(log.kids.at(-1).text, `${new Date(old).toLocaleString()}  Uploaded a.md`);
    assert.equal(log.kids[0].text, `${new Date(now).toLocaleTimeString()}  Downloaded notes/c.md`);
    filters[1].clicked({}); assert.deepEqual(shown(), ["Problem: no network"]);
    filters[2].clicked({}); assert.deepEqual(shown(), ["Skipped: big.mov is over 2 GB"]);
    filters[3].clicked({}); assert.match(shown().join(), /^Changed on two devices/);
    filters[0].clicked({}); search.value = "notes/"; search.listeners.input();
    assert.deepEqual(shown(), ["Downloaded notes/c.md"]);
  });
});

test("the log is still there after a restart; the same problem again and again is one line; Disconnect removes it", async () => {
  const L = join(tmp, "log"), file = join(L, ".tgsync", "activity.json");
  mkdirSync(L);
  let p = await start(L, { account: "logan", folders: ["."] });
  await p.setup.create();
  writeFileSync(join(L, "n.md"), "note\n");
  await p.sync(false);
  const use = p.host.use;
  p.host.use = () => Promise.reject(new OfflineError("no network"));
  await p.sync(false); await p.sync(false);
  p.host.use = use;
  assert.equal(p.activity.filter(([, t]: [number, string]) => t === "Problem: no network").length, 1);
  await until(() => existsSync(file) && /no network/.test(readFileSync(file, "utf8")));
  await p.onunload();
  p = await start(L, { account: "logan", folders: ["."] });
  assert.ok(p.activity.some(([, t]: [number, string]) => t === "Uploaded n.md"));
  await p.setup.leave();
  assert.ok(!existsSync(file));
  await p.onunload();
});

test("version history: a preview missing only because Telegram was not connected is asked for again", async () => {
  let connected = false, asked = 0;
  const change = async () => { asked++; return { prev: null, before: "", after: connected ? "text" : null, later: !connected }; };
  const h: any = new HistoryModal({} as any, { setup: { change } } as any), r = { path: "p.bin", rev: "1.0" };
  assert.equal((await h.changes.get(r)).after, null);
  connected = true;
  assert.equal((await h.changes.get(r)).after, "text");
  await h.changes.get(r);
  assert.equal(asked, 2, "and kept once known");
});

test("a sync cut off for a person's action still tells its conflicts, and still looks who asked to join", async () => {
  await both(async (a, b) => {
    writeFileSync(join(A, "cut.bin"), "base");
    await a.sync(false); await b.sync(false);
    for (let i = 10; i < 30; i++) writeFileSync(join(B, `cut-${i}.md`), `${i}\n`);
    writeFileSync(join(B, "cut.bin"), "bob");
    await b.sync(false);
    writeFileSync(join(A, "cut.bin"), "alice!");
    const asked: any[] = [], show = a.host.progress, gate = a.host.gate;
    a.askAccept = (r: any) => asked.push(r);
    a.lastAsk = Date.now(); // the next look by itself is far away
    const C = await start(mkdtempSync(join(tmpdir(), "tgsync-carol-")), { account: "carol" });
    await C.setup.join(await a.setup.invite());
    notices.length = 0;
    let down = false;
    a.host.progress = (v: string, ...x: any[]) => { if (v === "Downloading") down = true; show(v, ...x); };
    a.host.gate = () => new Promise((ok) => setTimeout(ok, 20));
    const run = a.sync(false);
    await until(() => down);
    await a.host.use(async () => {}, true);
    await run;
    a.host.progress = show; a.host.gate = gate;
    assert.equal(notices.filter((n) => /cut\.bin was changed on two devices/.test(n)).length, 1);
    assert.equal(a.activity.filter(([, t]: [number, string]) => /^Changed on two devices at once: cut\.bin/.test(t)).length, 1);
    assert.equal(asked.length, 1);
    await a.setup.accept(asked[0]); // and out again: the vault as the next tests expect it
    a.decided(asked[0]);
    await a.setup.remove((await a.setup.members()).members.find((m: any) => m.name.includes(asked[0].code))!.id);
    await C.onunload();
  });
});

test("recovery: every put-back first says what changes and that it syncs to everyone; Cancel changes nothing", async () => {
  await both(async (a, b) => {
    // Version history of one file: changes by day on the left, the chosen one's difference from the one before on the right
    writeFileSync(join(A, "rec.md"), "one\n");
    await a.sync(false);
    writeFileSync(join(A, "rec.md"), "two\n");
    await a.sync(false);
    let v = new HistoryModal(a.app, a, "rec.md");
    v.onOpen();
    assert.equal(v.titleEl.text, "Version history");
    const panes = (h: any) => h.contentEl.kids[2].kids; // under the filters and the Undo all row
    const items = (h: any) => (panes(h)[0]?.kids ?? []).filter((k: any) => k.classes.includes("tgsync-versions-item"));
    await until(() => panes(v)[1]?.kids[1]?.kids.some((k: any) => k.text === "two\n")); // both edits, seconds apart, are one change
    assert.equal(items(v).length, 1);
    assert.equal(panes(v)[1].kids[1].kids[0].text, "First version.", "compared with before the first of them");
    const history = a.setup.history.bind(a.setup);
    a.setup.history = (p: string, fresh: boolean, skip: string[], by: string) => history(p, fresh, skip, by, 0); // from here on as if made long apart
    v = new HistoryModal(a.app, a, "rec.md");
    v.onOpen();
    await until(() => items(v).length >= 2);
    const [left, right] = panes(v);
    assert.match(left.kids[0].text, /· 2 changes$/, "one group: today, 2 changes");
    await until(() => right.kids[1]?.kids.some((k: any) => k.classes[0] === "tgsync-added")); // the newest, chosen at once
    assert.deepEqual(right.kids[1].kids.map((k: any) => k.classes[0]), ["tgsync-removed", "tgsync-added"]);
    const more = right.kids[0].kids.find((k: any) => k.classes.includes("extra"));
    more.click(); // "…": Go back to here
    assert.deepEqual(menus.at(-1)!.items.map((i) => i.title), ["Go back to here"]);
    items(v).at(-1).clicked({}); // the oldest
    await until(() => right.kids[1]?.kids[0]?.text === "First version.");
    const answer = (yes: string | null) => button(modals.at(-1)!.contentEl, yes ?? "Cancel").click();
    let go = button(right, "Restore").click();
    const q = modals.at(-1)!;
    assert.equal(q.titleEl.text, "Restore this version?");
    assert.match(q.contentEl.kids[0].text, /^Syncs to everyone\. Can be undone from history\.$/);
    answer(null);
    await go;
    assert.equal(readFileSync(join(A, "rec.md"), "utf8"), "two\n", "Cancel: unchanged");
    go = button(right, "Restore").click();
    answer("Restore");
    await go;
    assert.equal(readFileSync(join(A, "rec.md"), "utf8"), "one\n", "Restore: the old version is back");
    await a.sync(false);

    // One person picked: Undo all asks first, naming the files
    writeFileSync(join(A, "rec2.md"), "alice\n");
    await a.sync(false);
    await b.sync(false);
    writeFileSync(join(B, "rec2.md"), "bob\n");
    await b.sync(false);
    await a.sync(false);
    const bob = (await a.setup.members()).members.find((m: any) => !m.you);
    const h = new HistoryModal(a.app, a);
    h.onOpen();
    const who = h.contentEl.kids[0].kids.find((k: any) => k.classes.includes("dropdown"));
    await until(() => who.options.some(([id]: string[]) => id === bob.id));
    const [bobName, bobCode] = who.options.find(([id]: string[]) => id === bob.id)[1].split(" · ");
    assert.equal(bobCode, `${bob.id.slice(0, 4)}-${bob.id.slice(4, 8)}`, "name and the short code (PROTOCOL.md section 3)");
    await who.change(bob.id);
    await until(() => items(h).length && items(h).every((k: any) => k.text.includes(` ${bobName} `)));
    go = (await until(() => button(h.contentEl.kids[1], "Undo all"))).click();
    await until(() => modals.length);
    assert.equal(modals.at(-1)!.titleEl.text, `Undo ${bobName}'s changes?`);
    assert.match(modals.at(-1)!.contentEl.kids[0].text, /go(es)? back to before .* changed (it|them): .*rec2\.md.* Syncs to everyone/);
    answer(null);
    await go;
    assert.equal(readFileSync(join(A, "rec2.md"), "utf8"), "bob\n", "Cancel: nothing undone");
    assert.equal(modals.length, 0);

    // Deleted files: the same window, its menu on Deleted files; the chosen file's last text and one Bring back on the right
    unlinkSync(join(A, "rec2.md"));
    await a.sync(false);
    const del: any = new HistoryModal(a.app, a);
    del.onOpen();
    const what = del.contentEl.kids[0].kids.filter((k: any) => k.classes.includes("dropdown"))[1];
    await what.change("changes"); // only changes: rec2.md's delete is not listed, its edits are
    await until(() => items(del).some((k: any) => / changed rec2\.md$/.test(k.text)));
    assert.ok(!items(del).some((k: any) => / deleted /.test(k.text)));
    await what.change("deleted");
    await until(() => items(del).some((k: any) => / deleted rec2\.md$/.test(k.text)));
    const [dl, dr] = panes(del);
    assert.ok(!button(dl, "Bring back"), "no button in the list");
    await until(() => dr.kids[1]?.kids.some((k: any) => k.text === "bob\n"));
    go = button(dr, "Bring back").click();
    answer("Bring back");
    await go;
    assert.equal(readFileSync(join(A, "rec2.md"), "utf8"), "bob\n", "back as it was deleted");
    await until(() => del.gen > 1); // the list again, once shared

    // Two deleted files chosen with Ctrl: brought back together
    unlinkSync(join(A, "rec.md"));
    unlinkSync(join(A, "rec2.md"));
    await a.sync(false);
    const two: any = new HistoryModal(a.app, a);
    two.onOpen();
    await two.contentEl.kids[0].kids.filter((k: any) => k.classes.includes("dropdown"))[1].change("deleted");
    const recs = () => items(two).filter((k: any) => /deleted rec2?\.md$/.test(k.text));
    await until(() => recs().length === 2);
    recs()[0].clicked({});
    recs()[1].clicked({ ctrlKey: true });
    assert.equal(items(two).filter((k: any) => k.classes.includes("is-active")).length, 2);
    go = button(panes(two)[1], "Bring back").click();
    assert.equal(modals.at(-1)!.titleEl.text, "Bring back 2 files?");
    answer("Bring back");
    await go;
    assert.equal(readFileSync(join(A, "rec.md"), "utf8"), "one\n");
    assert.equal(readFileSync(join(A, "rec2.md"), "utf8"), "bob\n");
    await until(() => two.gen > 2);

    // Changes chosen in All changes: each file goes to its chosen version, a file chosen twice to the newer one
    writeFileSync(join(A, "m1.md"), "m1 old\n");
    writeFileSync(join(A, "m2.md"), "m2 old\n");
    await a.sync(false);
    writeFileSync(join(A, "m1.md"), "m1 mid\n");
    await a.sync(false);
    writeFileSync(join(A, "m1.md"), "m1 new\n");
    writeFileSync(join(A, "m2.md"), "m2 new\n");
    await a.sync(false);
    const some: any = new HistoryModal(a.app, a);
    some.onOpen();
    const of = (re: RegExp) => items(some).filter((k: any) => re.test(k.text));
    await until(() => of(/changed m1\.md$/).length === 3 && of(/changed m2\.md$/).length === 2);
    const on = () => items(some).filter((k: any) => k.classes.includes("is-active")).length;
    items(some)[1].clicked({ ctrlKey: true });
    assert.equal(on(), 1, "the row that opened by itself is not chosen");
    items(some)[0].clicked({});
    items(some)[2].clicked({ shiftKey: true });
    assert.equal(on(), 3, "Shift: all up to it");
    items(some)[1].clicked({ ctrlKey: true });
    assert.equal(on(), 2, "Ctrl on a chosen one drops it");
    items(some)[0].clicked({});
    items(some)[2].clicked({ ctrlKey: true });
    items(some)[4].clicked({ shiftKey: true });
    assert.equal(on(), 4, "Shift after Ctrl keeps what Ctrl chose");
    items(some)[3].clicked({ shiftKey: true });
    assert.equal(on(), 3, "Shift again: a shorter range");
    items(some)[2].clicked({ ctrlKey: true });
    items(some)[4].clicked({ shiftKey: true });
    assert.equal(items(some)[2].classes.includes("is-active"), false, "Shift does not bring back what Ctrl dropped");
    items(some)[0].clicked({});
    items(some)[0].clicked({ ctrlKey: true });
    assert.equal(on(), 0, "Ctrl drops the last one too");
    of(/changed m1\.md$/)[1].clicked({}); // a plain click: only this one
    assert.equal(on(), 1);
    of(/changed m1\.md$/)[2].clicked({ ctrlKey: true });
    of(/changed m2\.md$/)[1].clicked({ metaKey: true });
    go = button(panes(some)[1], "Restore").click();
    assert.equal(modals.at(-1)!.titleEl.text, "Restore 2 files?");
    assert.match(modals.at(-1)!.contentEl.kids[0].text, /selected more than once: its newest selected version/);
    answer("Restore");
    await go;
    assert.equal(readFileSync(join(A, "m1.md"), "utf8"), "m1 mid\n");
    assert.equal(readFileSync(join(A, "m2.md"), "utf8"), "m2 old\n");
    await until(() => some.gen > 1);
  });
});

test("history shows at once while a sync runs (what this device knows), not after it; also before the first sync ends", async () => {
  await both(async (a) => {
    writeFileSync(join(A, "w.md"), "x\n");
    await a.sync(false);
    let done: (() => void) | null = null;
    const running = a.host.use(() => new Promise<void>((r) => { done = r; })); // a sync that does not end yet
    await until(() => done);
    const rows = await a.setup.history("", false);
    assert.ok(rows.some((r: any) => r.path === "w.md"));
    const c = await a.setup.change("w.md", rows.find((r: any) => r.path === "w.md").rev);
    assert.equal(c.after, "x\n");
    a.host.recent = null; // as just after Obsidian started: no job finished yet, the first sync still connecting
    assert.ok((await a.setup.history("", false)).some((r: any) => r.path === "w.md"), "read from the vault's files");
    done!();
    await running;
  });
});

test("another program holding the folder: skipped quietly, no error", async () => {
  await both(async (_a, b) => {
    writeFileSync(join(B, ".tgsync", "lock"), String(process.pid)); // held by "someone" alive
    notices.length = 0;
    await b.sync(false);
    assert.equal(b.state, "checking", "nothing synced yet: not shown as synced");
    assert.deepEqual(notices, []);
    b.state = "offline"; b.lastError = "can't reach Telegram";
    await b.sync(true); // Sync now shows "syncing" on the click; the busy folder brings the problem back
    assert.equal(b.state, "offline", "a busy folder proves nothing: still offline, with Try again");
    notices.length = 0;
    writeFileSync(join(B, ".tgsync", "lock"), "999999999"); // gone: taken over
    await b.sync(false);
    assert.ok(!existsSync(join(B, ".tgsync", "lock")), "lock released after the sync");
  });
});

test("the status bar, settings and Sync activity pane agree, and show Synced only after a sync works", async () => {
  await both(async (_a, b) => {
    const pane = paneOf(b);
    const line = () => b.tab.getSettingDefinitions()[0].items[1].name;
    const surfaces = () => [b.bars[0].text, line(), ...paneText(pane)]; // the pane redraws by itself: no draw() here
    assert.deepEqual(surfaces(), ["↻ Checking…", "↻ Checking…", "↻ Checking…"], "startup: not known yet");

    const use = b.host.use;
    b.host.use = async () => { throw new OfflineError("can't reach Telegram"); };
    await b.sync(false);
    assert.equal(b.state, "offline", "offline startup");
    assert.deepEqual(surfaces(), ["Offline", "Offline: can't reach Telegram", "Offline", "can't reach Telegram"]);

    b.host.use = use;
    await b.sync(false);
    assert.equal(b.state, "synced", b.lastError);
    assert.deepEqual(surfaces(), ["✓ Synced", "✓ Synced · last synced just now", "✓ Synced", "last synced just now"], "the pane says each thing once");

    b.pause();
    assert.deepEqual(surfaces(), ["Sync paused", "Sync paused · last synced just now", "Sync paused", "last synced just now"]);
    assert.ok(buttons(pane).includes("Resume"));
    b.resume();
    assert.equal(b.state, "checking", "resuming alone proves nothing");
    await b.running;
    assert.equal(b.state, "synced");

    b.host.use = async () => { throw new Error("boom"); };
    await b.sync(false);
    assert.deepEqual(surfaces(), ["⚠ Sync problem", "⚠ Sync problem: boom · last synced just now", "⚠ Sync problem", "boom · last synced just now"], "failure after success keeps the last success");
    assert.ok(buttons(pane).includes("Try again"));

    b.host.use = use;
    await b.sync(false);
    assert.equal(b.state, "synced", "a retry that works");
    assert.equal(b.bars[0].text, "✓ Synced");
  });
});

test("an edit after a sync, then a busy folder: not shown as synced; the last success stays", async () => {
  await both(async (_a, b) => {
    const pane = paneOf(b);
    await b.sync(false);
    assert.equal(b.state, "synced", b.lastError);
    const last = b.lastSync;
    writeFileSync(join(B, "edited.md"), "not uploaded yet\n");
    writeFileSync(join(B, ".tgsync", "lock"), String(process.pid)); // held by "someone" alive
    try { await b.sync(false); } finally { unlinkSync(join(B, ".tgsync", "lock")); }
    assert.equal(b.state, "checking", "the edit is not claimed as synced");
    assert.equal(b.lastSync, last, "the last success is kept");
    assert.deepEqual([b.bars[0].text, ...paneText(pane)], ["↻ Checking…", "↻ Checking…", "last synced just now"]);
    await b.sync(false);
    assert.equal(b.state, "synced");
  });
});

test("Sync activity pane: buttons stay put while files move (focus kept); Speed up says its cost first; state said once", async () => {
  await both(async (_a, b) => {
    const pane = paneOf(b), e = (pane as any).els;
    let release!: () => void;
    b.running = new Promise<void>((r) => { release = r; }); // a sync running, as far as the pane can tell
    b.show("syncing");
    const long = "Projects/2026/" + "a very long file name ".repeat(8) + ".md";
    b.showProgress("Uploading", 3, 40, long);
    const before = e.buttons.kids.slice();
    assert.deepEqual(buttons(pane), ["Pause", "Speed up"]);
    const said = e.said.text;
    b.showProgress("Uploading", 4, 40, long);
    b.showProgress("Uploading", 5, 40, "b.md");
    assert.deepEqual(e.buttons.kids, before, "the same buttons: a focused one stays focused");
    assert.equal(e.head.text, "Uploading 5 / 40 files", "direction and how far");
    assert.equal(e.path.text, "b.md");
    assert.equal(e.said.text, said, "screen readers are not told each file");
    b.goFast();
    assert.deepEqual(buttons(pane), ["Pause"], "sped up: the button goes");
    release();
    b.running = b.progressNow = null;
    b.show("synced");
    assert.equal(e.said.text, "✓ Synced", "the new state is said once");
    assert.equal(e.bar.hidden, true);
    assert.equal(e.path.hidden, true);
    assert.deepEqual(buttons(pane), ["Pause", "Sync now"]);
    b.pace().fast = false;
  });
});

test("while paused, a person's action does not wait for Resume; a download first saves the open note it replaces", async () => {
  await both(async (a, b) => {
    await a.sync(false); await b.sync(false);
    writeFileSync(join(A, "typed.md"), "v1\n"); writeFileSync(join(A, "other.md"), "v1\n");
    await a.sync(false); await b.sync(false);
    writeFileSync(join(A, "typed.md"), "v1\nalice\n"); writeFileSync(join(A, "other.md"), "v2\n");
    await a.sync(false);
    b.pause();
    const run = b.sync(false);
    await new Promise((ok) => setTimeout(ok, 100));
    const view: any = new MarkdownView(); // bob types while the sync waits; Obsidian has not saved it yet
    view.file = { path: "typed.md" };
    view.save = async () => { view.save = async () => {}; writeFileSync(join(B, "typed.md"), "bob\nv1\n"); };
    b.app.workspace.getLeavesOfType = () => [{ view }];
    await Promise.race([b.host.use((v: any) => v.pullChanges(), true), new Promise((_, no) => setTimeout(() => no(new Error("the action waited for Resume")), 5000))]);
    assert.ok(b.paused);
    assert.equal(readFileSync(join(B, "other.md"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(B, "typed.md"), "utf8"), "bob\nv1\n", "what he typed stays");
    b.resume();
    await run; await b.running;
    await b.sync(false);
    assert.equal(readFileSync(join(B, "typed.md"), "utf8"), "bob\nv1\nalice\n", "merged");
  });
});

test("paused during the last file: the sync finishes, but stays paused, with Resume", async () => {
  await both(async (_a, b) => {
    const pane = paneOf(b);
    await b.sync(false);
    writeFileSync(join(B, "last-file.md"), "one file to upload\n");
    const progress = b.host.progress;
    b.host.progress = (...args: any[]) => { b.pause(); progress(...args); }; // its one (so last) file is being sent
    try { await b.sync(false); } finally { b.host.progress = progress; }
    assert.ok(b.paused);
    assert.ok(b.activity.some(([, t]: [number, string]) => t === "Uploaded last-file.md"), "the file being sent finished");
    assert.equal(b.state, "paused", "not shown as synced while paused");
    assert.deepEqual([b.bars[0].text, ...paneText(pane)], ["Sync paused", "Sync paused", "last synced just now"]);
    assert.ok(buttons(pane).includes("Resume"));
    b.resume();
    await b.running;
    assert.equal(b.state, "synced");
  });
});

test("settings: status and its action first, then grouped; every setting kept and findable", async () => {
  await both(async (_a, b) => {
    await b.sync(false);
    const realUse = b.host.use;
    b.host.use = () => Promise.reject(new Error("no Telegram now"));
    assert.ok((await b.setup.known()).paths.length > 0, "the vault's files, as of the last sync: nothing asked of Telegram");
    b.host.use = realUse;
    const defs = () => b.tab.getSettingDefinitions();
    assert.deepEqual(defs().map((g: any) => g.heading ?? g.name), [undefined, "Waiting to be let in", "Refused", "Selective sync", "Vault configuration sync",
      "Members", "History", "Telegram", "Advanced"], "in Obsidian Sync's order and names");
    assert.equal(defs()[0].items[0].name, "Remote vault", "first, as in Obsidian Sync: the remote vault, with Disconnect");
    const all = (items: any[]): any[] => items.flatMap((d: any) => [d, ...all(d.items ?? [])]);
    const names = all(defs()).map((d: any) => d.name).filter(Boolean);
    for (const n of ["Synced folders", "Excluded folders", "Version history", "Sync activity", "Telegram account",
      "Back up this device's keys", "Proxy", "Remote vault"]) assert.ok(names.includes(n), `${n} is still there`);
    const keys = all(defs()).map((d: any) => d.control?.key).filter(Boolean).sort();
    assert.deepEqual(keys, ["proxy"], "no interval, no sync switch");
    const switches = defs().filter((g: any) => /sync$/.test(g.heading ?? "")).flatMap((g: any) => g.items).filter((d: any) => !/folders$/.test(d.name)).map((d: any) => {
      const r = new Setting();
      d.render(r);
      return [d.name, r.controlEl.kids.filter((k: any) => k.classes.includes("toggle")).map((k: any) => { assert.deepEqual([k.role, k["aria-label"], k["aria-checked"]], ["switch", d.name, String(k.value)], d.name); return k.value; })];
    });
    assert.deepEqual(switches, [...Object.values(KINDS).map((c) => c.name), ...Object.values(CONFIG).map((c) => c.name)].map((n) =>
      [n, [Object.entries(KINDS).some(([k, c]) => c.name === n && !b.settings.skip.includes(k))]]), "the 6 kind and 8 config switches, each as it is set");

    const top = () => { // the status row, drawn: [name, desc, buttons]
      const d = defs()[0].items[1], s = new Setting();
      d.render(s);
      return [s.nameEl.text, d.desc, s.controlEl.kids.map((k: any) => k.text)];
    };
    assert.deepEqual(top(), ["✓ Synced · last synced just now", "", ["Pause", "Sync now", "Invite…"]], "status, last success, Pause, Sync now and Invite");
    b.pause();
    assert.deepEqual(top()[2], ["Resume", "Invite…"], "paused: Resume");
    b.resume();
    await b.running;
    const use = b.host.use;
    b.host.use = async () => { throw new Error("boom"); };
    await b.sync(false);
    b.host.use = use;
    assert.deepEqual(top().slice(0, 1).concat([top()[2]]), ["⚠ Sync problem: boom · last synced just now", ["Pause", "Try again", "Invite…"]], "a problem: Try again");
    b.readOnly = true;
    assert.match(top()[1], /Viewer/, "a viewer is told first");
    b.readOnly = false;
    const loggedIn = b.setup.loggedIn;
    b.setup.loggedIn = () => false;
    try {
      assert.deepEqual([top()[1], top()[2]], ["", ["Log in"]], "logged out: Log in, no Invite");
      assert.equal(defs().find((g: any) => g.heading === "Members").visible, false, "members need a login");
      assert.match(all(defs()).find((d: any) => d.name === "Telegram account").desc, /Logged out/);
    } finally { b.setup.loggedIn = loggedIn; }
  });
});

test("settings: Pause pauses; Resume resumes, as in the pane: one sync", async () => {
  await both(async (_a, b) => {
    await b.sync(false);
    let passes = 0;
    const once = b.syncOnce.bind(b);
    b.syncOnce = (loud: boolean) => { passes++; return once(loud); };
    const press = (text: string) => {
      const s = new Setting();
      b.tab.getSettingDefinitions()[0].items[1].render(s); // the sync status row, after Remote vault
      const button = s.controlEl.kids.find((k: any) => k.text === text);
      assert.ok(button, `${text} is shown`);
      (button as any).click();
    };
    press("Pause");
    assert.ok(b.paused, "paused");
    press("Resume");
    await b.running;
    assert.ok(!b.paused, "resumed");
    assert.equal(passes, 1, "1 sync");
    assert.equal(b.state, "synced", b.lastError);
  });
});

test("Pause stays after a restart, until Resume", async () => {
  await both(async (_a, b) => {
    b.pause();
    const saved = await b.loadData();
    await b.onunload();
    const again = await start(B, saved);
    try {
      assert.ok(again.paused);
      assert.equal(again.state, "paused");
      await again.autoSync();
      assert.equal(again.running, null, "no sync by itself");
      again.resume();
      await again.running;
      assert.equal(again.state, "synced", again.lastError);
      assert.equal((await again.loadData()).paused, false);
    } finally { await again.onunload(); }
  });
});

test("a folder taken off the synced folders comes back with a click on the notice, in its place", async () => {
  await both(async (_a, b) => {
    b.settings.folders = ["P", "Q", "R"];
    const s: any = new Setting();
    b.tab.getSettingDefinitions().flatMap((d: any) => d.items ?? [d]).find((d: any) => d.name === "Synced folders").render(s);
    s.controlEl.kids.find((k: any) => k.text === "Q ×").click();
    assert.deepEqual(b.settings.folders, ["P", "R"]);
    const undo = noticeClicks.get(notices.findLast((n) => n.startsWith("tgsync: Q removed"))!)!;
    undo(); undo();
    assert.deepEqual(b.settings.folders, ["P", "Q", "R"]);
    b.settings.folders = ["."];
    await b.saveChoices(); // the ignore file stays for the next tests
  });
});

test("settings: a viewer is told at once, from the members list (before any sync)", async () => {
  await both(async (a, b) => {
    const bob = (await a.setup.members()).members.find((m: any) => !m.you);
    await a.setup.setRole(bob.id, "viewer");
    try {
      assert.equal(b.readOnly, false, "no sync yet: not known");
      const desc = () => b.tab.getSettingDefinitions()[0].items[1].desc;
      await b.tab.loadTeam();
      assert.ok(b.readOnly, "the members list says viewer");
      assert.match(desc(), /Viewer/);
      await a.setup.setRole(bob.id, "editor");
      b.tab.reloadTeam();
      await b.tab.loadTeam();
      assert.equal(b.readOnly, false, "an editor again");
      assert.equal(desc(), "");
    } finally { await a.setup.setRole(bob.id, "editor").catch(() => {}); } // editor again, if a check failed early
  });
});

test("not a vault", async () => {
  const plain = mkdtempSync(join(tmpdir(), "tgsync-plain-"));
  const p = await start(plain);
  await p.sync(false);
  assert.equal(p.state, "not set up");
  await p.onunload();
});

test("an account named in the vault's settings is used for setup", async () => {
  const F = mkdtempSync(join(tmpdir(), "tgsync-frank-"));
  const p = await start(F, { account: "frank" });
  assert.equal(p.setup.profile(), "frank");
  await p.setup.create();
  assert.equal(p.host.cfg().profile, "frank");
  await p.onunload();
});

test("a refused request is not asked about again, but can still be let in", async () => {
  const G = mkdtempSync(join(tmpdir(), "tgsync-gus-"));
  await both(async (a) => {
    const g = await start(G, { account: "gus" });
    await g.setup.join(await a.setup.invite());
    const asked = await requests(a);
    assert.equal(asked.length, 1);
    a.refuse(asked[0]);
    assert.equal((await requests(a)).length, 0, "not asked again");
    await g.sync(false);
    assert.equal(g.state, "waiting");
    assert.ok(!a.pending.length && !/waiting to join/.test(a.bars[0].text));
    const again = await start(A, a.settings); // after a restart too
    const group = again.tab.getSettingDefinitions().find((d: any) => d.heading === "Refused");
    await again.host.exclusive(async () => {}); // the settings load the members: done before alice's own plugin uses the folder
    await again.onunload();
    const mine = a.refused.find((r: any) => r.recipient === asked[0].recipient);
    assert.ok(group.visible && group.items.some((i: any) => i.name.includes(mine.code)), "listed in the settings");
    await a.setup.accept(mine);
    a.decided(mine);
    assert.ok(![...a.refused, ...a.pending].some((r: any) => r.recipient === mine.recipient) && !a.settings.refused.includes(mine.recipient));
    await g.sync(false);
    assert.equal(g.state, "synced", g.lastError);
    await a.setup.remove((await a.setup.members()).members.find((m: any) => m.name.includes(mine.code))!.id);
    await g.onunload();
  });
});

test("someone asks to join while a person types: a notice, no window; a click on it opens the window", async () => {
  const H = mkdtempSync(join(tmpdir(), "tgsync-hal-"));
  await both(async (a) => {
    const h = await start(H, { account: "hal" });
    await h.setup.join(await a.setup.invite());
    a.dom.keydown();
    assert.equal((await requests(a)).length, 0, "no window");
    assert.equal(a.pending.length, 1, "still waits in the status bar");
    const asked: any[] = [];
    a.askAccept = (r: any) => asked.push(r);
    noticeClicks.get(notices.findLast((n) => n.includes("asks to join."))!)!();
    assert.equal(asked[0].recipient, a.pending[0].recipient);
    a.refuse(a.pending[0]);
    await h.onunload();
  });
});

test("the settings page and a sync at the same moment: both finish (no 'another tgsync is running')", async () => {
  await both(async (a) => {
    writeFileSync(join(A, "at-once.md"), "uploaded while the settings page loads\n");
    const slow = a.host.use(async (v: any) => { await new Promise((ok) => setTimeout(ok, 500)); return v.members; }); // as slow as Telegram
    const [m] = await Promise.all([slow, a.sync(false)]);
    assert.ok(m.length >= 1);
    assert.equal(a.state, "synced", a.lastError);
    assert.deepEqual(await a.host.use((v: any) => v.pendingChanges()), [], "the sync did run (it was not skipped as busy)");
  });
});

test("a person's action goes before a running sync: the sync leaves off at its next file, then sends the rest", async () => {
  await both(async (a) => {
    for (let i = 0; i < 30; i++) writeFileSync(join(A, `first-${i}.md`), `${i}\n`);
    const sent: string[] = [], show = a.host.progress, gate = a.host.gate;
    a.host.gate = () => new Promise((ok) => setTimeout(ok, 20)); // as slow as Telegram: 20 ms a file
    a.host.progress = (verb: string, done: number, total: number, path: string) => { sent.push(path); show(verb, done, total, path); };
    let ended = false;
    const run = a.sync(false).then(() => { ended = true; });
    await until(() => sent.length >= 2);
    let shown: unknown = "unset";
    await a.host.use(async () => { shown = a.progressNow; }, true); // as Restore, Let in, a role change
    assert.equal(ended, false, "the action did not wait for the sync's 30 files");
    assert.equal(shown, null, "while the action ran, no file of the left-off sync was shown");
    await run;
    a.host.progress = show;
    a.host.gate = gate;
    assert.equal(a.state, "synced", a.lastError);
    assert.deepEqual(await a.host.use((v: any) => v.pendingChanges()), [], "then the sync sent the rest");
  });
});

test("a download cut for a person's action keeps what it wrote: nothing downloaded is sent back up", async () => {
  await both(async (a, b) => {
    for (let i = 0; i < 30; i++) writeFileSync(join(A, `down-${i}.md`), `${i}\n`);
    await a.sync(false);
    const got: string[] = [], show = b.host.progress, gate = b.host.gate;
    b.host.progress = (verb: string, done: number, total: number, path: string) => { got.push(path); show(verb, done, total, path); };
    b.host.gate = () => new Promise((ok) => setTimeout(ok, 20));
    const run = b.sync(false);
    await until(() => got.length >= 5);
    await b.host.use(async () => {}, true);
    await run;
    b.host.progress = show;
    b.host.gate = gate;
    assert.equal(readFileSync(join(B, "down-29.md"), "utf8"), "29\n", "all came down");
    assert.ok(!b.activity.some(([, t]: [number, string]) => /^Uploaded down-/.test(t)), "none went back up as b's change");
  });
});

test("Obsidian's own Sync is never changed; in use in a synced vault: one warning", async () => {
  await both(async (a) => {
    const sync = (vaultId: string | null) => ({ enabled: true, instance: { vaultId }, disable() { this.enabled = false; } });
    a.app.internalPlugins = { plugins: { sync: sync(null) } };
    notices.length = 0;
    await a.sync(false);
    assert.equal(a.app.internalPlugins.plugins.sync.enabled, true, "not set up: left alone");
    assert.deepEqual(notices, []);
    a.app.internalPlugins = { plugins: { sync: sync("abc") } };
    await a.sync(false);
    await a.sync(false);
    assert.equal(a.app.internalPlugins.plugins.sync.enabled, true, "in use: not touched");
    assert.equal(notices.filter((n) => n.includes("Obsidian Sync also syncs this vault")).length, 1, notices.join("\n"));
  });
});

test("a new device joins with only the invite: it brings the inviter's API key; the device logs in and asks to join", async () => {
  await both(async (a) => {
    const b = await start(join(tmp, "carol"), { account: "carol" });
    saveCreds("alice", { api_id: 4242, api_hash: "0123456789abcdef0123456789abcdef", proxy: null });
    const line = await a.setup.invite();
    assert.deepEqual(decodeInvite(line).api, [4242, "0123456789abcdef0123456789abcdef"], "the invite carries the key");
    let logins = 0;
    b.setup.loggedIn = () => logins > 0; // a fresh device: no key, no login (the sandbox needs none)
    b.setup.login = async () => { logins++; return "Bob"; };
    const adv = { apiId: "", apiHash: "", proxy: "", account: "carol" };
    assert.ok(b.setup.needsApiKey());
    const w = await b.setup.joinNew(line, adv, {} as any);
    assert.equal(logins, 1, "logged in once");
    assert.deepEqual(loadCreds("carol"), { api_id: 4242, api_hash: "0123456789abcdef0123456789abcdef", proxy: null }, "key saved from the invite");
    assert.match(w?.code ?? "", /^[0-9a-f]{4}-[0-9a-f]{4}$/, "asked to join");
    await b.onunload();
  });
});

test("joining: a typo is told before logging in; one request for two taps; nothing is shared until a folder is picked", async () => {
  await both(async (a) => {
    const E = join(tmp, "erin");
    mkdirSync(join(E, "Notes"), { recursive: true });
    writeFileSync(join(E, "Notes", "mine.md"), "erin's note\n");
    writeFileSync(join(E, "top.md"), "at the top\n");
    const b = await start(E, { account: "erin" });
    let logins = 0, asks = 0;
    b.setup.loggedIn = () => logins > 0;
    b.setup.login = async () => { logins++; return "Erin"; };
    const post = Vault.postJoinRequest;
    Vault.postJoinRequest = (...x: Parameters<typeof post>) => { asks++; return post(...x); };
    try {
      b.tab.go("join");
      /** The join row, drawn: its field and its Join button. */
      const draw = () => {
        const item = b.tab.getSettingDefinitions()[0].items[0], s = new Setting();
        item.render(s);
        return { field: s.texts[0], join: () => s.controlEl.kids.find((k: any) => k.text === "Join").click() };
      };
      let r = draw();
      r.field.change("not an invite");
      notices.length = 0;
      await r.join();
      assert.ok(notices.length === 1 && logins === 0 && asks === 0, `a typo: told at once, before logging in: ${notices}`);
      assert.equal(draw().field.value, "not an invite", "the field keeps the text to fix");

      mkdirSync(join(A, "Shared"), { recursive: true });
      writeFileSync(join(A, "Shared", "s.md"), "there before erin\n");
      mkdirSync(join(A, "Shared", "Old"), { recursive: true });
      writeFileSync(join(A, "Shared", "Old", "o.md"), "left out\n");
      writeFileSync(join(A, "Shared", "a.pdf"), "a pdf");
      await a.sync(false);
      const line = await a.setup.invite();
      r = draw();
      r.field.change(line);
      await Promise.all([r.join(), r.join()]);
      assert.ok(logins === 1 && asks === 1 && b.setup.isWaiting(), "logged in, asked once, also for two taps");
      assert.deepEqual(b.tab.getSettingDefinitions().map((g: any) => g.heading), ["Waiting to be let in"]);
      await b.finishJoin(true); // a later look whether let in
      assert.equal(asks, 1, "a look whether let in asks no more");

      const cancel = new Setting(); // Cancel: back to Join, the invite still there; already logged in, so no new login
      b.tab.getSettingDefinitions()[0].items[0].render(cancel);
      button(cancel.controlEl, "Cancel").click();
      assert.ok(!b.setup.isWaiting());
      r = draw();
      assert.equal(r.field.value, line, "the invite still filled in");
      await r.join();
      assert.ok(logins === 1 && asks === 2 && b.setup.isWaiting(), "asked again without a new login");

      const w = await b.setup.waiting();
      const asked = (await requests(a)).filter((q) => q.code === w!.code);
      assert.equal(asked.length, 1);
      await a.setup.accept(asked[0]);
      a.decided(asked[0]);
      await b.sync(false);
      assert.equal(b.state, "synced", "the first sync, once let in");
      assert.match(b.tab.getSettingDefinitions()[0].items[1].desc, /Nothing syncs yet/);
      await a.sync(false);
      assert.ok(!existsSync(join(A, "Notes", "mine.md")) && !existsSync(join(A, "top.md")), "no folder picked: nothing shared");
      assert.ok(!existsSync(join(E, "Shared", "s.md")), "nor downloaded");
      assert.ok((await b.setup.known()).paths.includes("Shared/s.md"), "but the vault's folders are known, to pick from");
      b.settings.folders = ["Notes"];
      b.settings.skipFolders = ["Shared/Old"];
      const all = (items: any[]): any[] => items.flatMap((d: any) => [d, ...all(d.items ?? [])]);
      const add = async () => { // Synced folders → Add…: the folder list, drawn and pressed
        const s = new Setting(), n = modals.length;
        all(b.tab.getSettingDefinitions()).find((d: any) => d.name === "Synced folders").render(s);
        button(s.controlEl, "Add…").click();
        await until(() => modals.length > n);
        return modals.at(-1)! as any;
      };
      const picker = await add();
      assert.ok(picker.getItems().includes(".") && picker.getItems().includes("Shared") && !picker.getItems().includes("Notes"), "the vault, its folders, not those picked");
      picker.close();
      (await add()).onChooseItem("Shared");
      await until(() => modals.at(-1)?.titleEl.text === "Sync Shared?");
      assert.match(modals.at(-1)!.contentEl.kids[0].text, /^1 file in the vault comes down\. Your files in it are uploaded/, "only the file not here yet, not left out, not a PDF");
      button(modals.at(-1)!.contentEl, "Sync").click();
      await until(() => b.settings.folders.length === 2);
      assert.deepEqual(b.settings.folders, ["Notes", "Shared"]);
      await b.running;
      await a.sync(false);
      assert.equal(readFileSync(join(A, "Notes", "mine.md"), "utf8"), "erin's note\n", "the folder picked is shared");
      assert.ok(!existsSync(join(A, "top.md")), "the top of the vault is not");
      assert.equal(readFileSync(join(E, "Shared", "s.md"), "utf8"), "there before erin\n", "what was there before comes down");
      const erin = (await a.setup.members()).members.find((m: any) => m.name.includes(w!.code));
      await a.setup.remove(erin!.id); // the vault as the next tests expect it
    } finally {
      Vault.postJoinRequest = post;
      await b.onunload();
    }
  });
});

test("stop syncing a vault: files stay, its state moves aside (never synced), and the vault can join another", async () => {
  await both(async (a) => {
    const D = join(tmp, "dora");
    mkdirSync(D, { recursive: true });
    writeFileSync(join(D, "mine.md"), "dora's note\n");
    const d = await start(D, { account: "dora" });
    try {
      await d.setup.create();
      assert.ok(d.host.cfg());
      Object.assign(d.settings, { folders: ["."] });
      await d.writeChoices();
      await d.sync(false);
      const notes = readdirSync(join(D, ".tgsync", "notes"));
      assert.equal(notes.length, 1);
      await d.setup.leave();
      assert.deepEqual(readdirSync(join(D, ".tgsync", "notes")), []);
      assert.deepEqual(readdirSync(join(D, readdirSync(D).find((n) => n.startsWith(".tgsync.was-"))!, "notes")), notes);
      assert.equal(d.host.cfg(), null, "not a vault any more");
      assert.equal(readFileSync(join(D, "mine.md"), "utf8"), "dora's note\n", "files stay");
      assert.ok(readdirSync(D).some((n) => n.startsWith(".tgsync.was-")), "old state kept aside");
      await d.setup.create(); // again, to stop it mid-sync: a paused upload must not hold Stop syncing
      writeFileSync(join(D, "more.md"), "not uploaded\n");
      d.pause();
      const run = d.sync(false);
      await new Promise((r) => setTimeout(r, 200)); // the run waits at its first file
      await Promise.race([d.setup.leave(), new Promise((_, no) => setTimeout(() => no(new Error("Stop syncing waited for the sync")), 5000))]);
      await run;
      assert.equal(d.state, "not set up");
      d.resume();
      const w = await d.setup.join(await a.setup.invite());
      assert.match(w?.code ?? "", /^[0-9a-f]{4}-[0-9a-f]{4}$/, "asks to join another vault");
    } finally { await d.onunload(); }
  });
});

test("roles: owners give any role, an admin cannot touch the owner, a viewer's changes are not uploaded", async () => {
  await both(async (a, b) => {
    const list = await a.setup.members();
    assert.ok(list.owner, "the vault's creator is its owner");
    const bob = list.members.find((m: any) => !m.you), alice = list.members.find((m: any) => m.you);
    assert.deepEqual([alice.role, bob.role], ["owner", "editor"]);
    await a.setup.setRole(bob.id, "admin");
    assert.ok((await b.setup.members()).admin, "bob is an admin now");
    await assert.rejects(b.setup.remove(alice.id), /only remove plain members/);
    await assert.rejects(b.setup.setRole(alice.id, "viewer"), /only an owner/);
    await a.setup.setRole(bob.id, "viewer");
    const t = await b.setup.members();
    assert.ok(t.readOnly && !t.admin, "bob is a viewer");
    writeFileSync(join(B, "by-viewer.md"), "x\n");
    await b.sync(false);
    assert.equal(b.state, "synced", b.lastError);
    assert.ok(b.readOnly);
    await a.sync(false);
    assert.ok(!existsSync(join(A, "by-viewer.md")), "a viewer's change is not uploaded");
    writeFileSync(join(B, "welcome.md"), "bob's own line\n" + readFileSync(join(B, "welcome.md"), "utf8"));
    writeFileSync(join(A, "welcome.md"), readFileSync(join(A, "welcome.md"), "utf8") + "more\n");
    await a.sync(false);
    notices.length = 0;
    await b.sync(false); await b.sync(false); await b.sync(false);
    assert.deepEqual(notices.filter((n) => n.includes("welcome.md")), ["tgsync: welcome.md: you changed it and so did someone else; you are a viewer, so your change stays on this device only"]);
    await a.setup.setRole(bob.id, "owner");
    assert.ok((await b.setup.members()).owner, "two owners");
    await b.sync(false);
    await a.sync(false);
    assert.ok(existsSync(join(A, "by-viewer.md")), "uploaded once bob may write again");
    await b.setup.setRole(bob.id, "editor");
    assert.ok(!(await b.setup.members()).admin, "bob stepped down");
    await a.setup.remove(bob.id);
    assert.equal((await a.setup.members()).members.length, 1);
    assert.deepEqual(await requests(a), [], "bob's old join request does not come back as waiting");
    await b.sync(false);
    assert.equal(b.state, "removed");
    assert.match(b.lastError, /removed/);

    // bob asks to join again; what he changed while out is moved aside, not uploaded
    writeFileSync(join(B, "junk.md"), "made while out\n");
    writeFileSync(join(B, "welcome.md"), "changed while out\n");
    const w = await b.setup.rejoin();
    assert.match(w?.code ?? "", /^[0-9a-f]{4}-[0-9a-f]{4}$/, "asked again, with a code");
    await b.sync(false);
    assert.equal(b.state, "waiting");
    const ask = (await requests(a)).find((r) => r.code === w.code);
    assert.ok(ask, "alice sees bob's new request");
    await a.setup.accept(ask, "editor");
    await b.sync(false);
    assert.equal(b.state, "synced", b.lastError);
    await a.sync(false);
    assert.ok(!existsSync(join(A, "junk.md")), "a file made while out is not uploaded");
    assert.equal(readFileSync(join(B, "welcome.md"), "utf8"), readFileSync(join(A, "welcome.md"), "utf8"), "bob has the vault's version");
    assert.ok(readdirSync(join(B, ".tgsync")).some((n) => n.startsWith("notes.removed-")), "the old state is kept whole");
    const aside = readdirSync(B).find((n) => n.startsWith(".tgsync.was-removed-"))!;
    assert.equal(readFileSync(join(B, aside, "junk.md"), "utf8"), "made while out\n", "moved aside, not lost");
    assert.equal(readFileSync(join(B, aside, "welcome.md"), "utf8"), "changed while out\n");
    assert.ok(!existsSync(join(B, aside, "by-viewer.md")), "files the vault has as they are stay put");
  });
});

test("my second device is let in as an owner; a key backup brings a lost device back with its rights", async () => {
  await both(async (a) => {
    const P = join(tmp, "alice-phone"), N = join(tmp, "alice-new"), O = join(tmp, "other");
    for (const d of [P, N, O]) mkdirSync(d, { recursive: true });
    const phone = await start(P, { account: "alicephone" }), lost = await start(N, { account: "alicenew" }), other = await start(O, { account: "bob" });
    try {
      const w = await phone.setup.join(await a.setup.invite());
      const ask = (await requests(a)).find((r) => r.code === w.code);
      assert.equal(ask.myRole, "owner");
      await a.setup.accept(ask, "owner");
      await phone.sync(false);
      assert.equal(phone.state, "synced", phone.lastError);
      assert.ok((await phone.setup.members()).owner, "the second device is an owner at once");

      const text = await a.setup.keyBackup("long password");
      await assert.rejects(a.setup.restoreKeys(text, "long password"), /already set up/);
      await assert.rejects(other.setup.restoreKeys(text, "long password"), /already uses other keys/);
      await assert.rejects(lost.setup.restoreKeys(text, "wrong password"), /Wrong password/);
      const vaults = await lost.setup.restoreKeys(text, "long password");
      assert.deepEqual(vaults.map((v: any) => v.name), ["alice"]);
      assert.equal(await lost.setup.join(vaults[0].code), null, "in at once: no one has to let it in");
      const t = await lost.setup.members();
      assert.ok(t.owner, "with the old device's rights");
      assert.equal(t.members.find((m: any) => m.you).id, (await a.setup.members()).members.find((m: any) => m.you).id, "as the same member");
      assert.ok(existsSync(join(N, "welcome.md")), "the files came down");
    } finally { await phone.onunload(); await lost.onunload(); await other.onunload(); }
  });
});

// ---------------------------------------------------------------------------------- phones
/** Obsidian's DataAdapter as the phone app behaves: full vault paths in list(), stat() null when
 *  missing, rename() refuses to replace a file. On a real folder, so the test can look at it. */
class PhoneAdapter {
  constructor(private root: string) {}
  private abs = (p: string) => join(this.root, p === "/" ? "" : p);
  async list(p: string) {
    const files: string[] = [], folders: string[] = [];
    for (const e of readdirSync(this.abs(p), { withFileTypes: true })) {
      const rel = p === "/" ? e.name : `${p}/${e.name}`;
      (e.isDirectory() ? folders : files).push(rel);
    }
    return { files, folders };
  }
  async stat(p: string) {
    try { const s = statSync(this.abs(p)); return { type: s.isDirectory() ? "folder" : "file", size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs }; } catch { return null; }
  }
  async exists(p: string) { return existsSync(this.abs(p)); }
  async readBinary(p: string) { const b = readFileSync(this.abs(p)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
  async writeBinary(p: string, d: ArrayBuffer, o?: { mtime?: number }) {
    writeFileSync(this.abs(p), new Uint8Array(d));
    if (o?.mtime) utimesSync(this.abs(p), o.mtime / 1000, o.mtime / 1000);
  }
  async appendBinary(p: string, d: ArrayBuffer) { appendFileSync(this.abs(p), new Uint8Array(d)); }
  async rename(a: string, b: string) {
    if (existsSync(this.abs(b))) throw new Error("Destination file already exists!");
    renameSync(this.abs(a), this.abs(b));
  }
  async remove(p: string) { unlinkSync(this.abs(p)); }
  async mkdir(p: string) { mkdirSync(this.abs(p), { recursive: true }); }
  async rmdir(p: string, recursive: boolean) {
    if (!recursive) throw new Error("Path is a directory: rm returned EISDIR"); // desktop, even for an empty folder
    rmdirSync(this.abs(p)); // refuses a folder that is not empty: tgsync must never ask for that
  }
}

test("phones: a vault on Obsidian's adapter syncs with a desktop one (notes, folders, big files, deletes, merges)", async () => {
  const ch = new FakeChannel();
  const D = join(tmp, "desk"), P = join(tmp, "phone");
  mkdirSync(D); mkdirSync(P);
  const id = await newIdentity(), ip = await newIdentity();
  const desk = await Vault.create(new NodeFiles(D), id, ch.transport(), "desk");
  await desk.addMember(ip.recipient, "phone", w.signerOf(ip.signing));
  const phone = await Vault.join(new AdapterFiles(new PhoneAdapter(P) as any), ip, ch.transport(), desk.vaultId!);
  const sync = async (v: Vault, chunk?: number) => { await v.pushChanges(chunk); return v.pullChanges(); };

  mkdirSync(join(D, "sub"));
  writeFileSync(join(D, "sub", "a.md"), "line one\n");
  const big = new Uint8Array(300_000).map((_, i) => (i * 7) % 253); // 3 chunks of 100 KB: the writer path
  writeFileSync(join(D, "big.bin"), big);
  await sync(desk, 100_000);
  await sync(phone);
  assert.equal(readFileSync(join(P, "sub", "a.md"), "utf8"), "line one\n");
  assert.ok(Buffer.from(big).equals(readFileSync(join(P, "big.bin"))), "big file arrives whole");
  assert.ok(!existsSync(join(P, "big.bin.tgsync-tmp")));

  writeFileSync(join(P, "sub", "a.md"), "line one\nfrom the phone\n"); // the phone edits, both edit one note
  writeFileSync(join(D, "sub", "a.md"), "from the desk\nline one\n");
  mkdirSync(join(P, "pics"));
  writeFileSync(join(P, "pics", "p.bin"), new Uint8Array([1, 2, 3]));
  await sync(phone);
  const r = await sync(desk);
  await sync(phone);
  assert.deepEqual(r.conflicts, [], "notes merge");
  const merged = "from the desk\nline one\nfrom the phone\n";
  assert.equal(readFileSync(join(D, "sub", "a.md"), "utf8"), merged);
  assert.equal(readFileSync(join(P, "sub", "a.md"), "utf8"), merged, "the phone file is replaced in place");
  assert.deepEqual([...readFileSync(join(D, "pics", "p.bin"))], [1, 2, 3]);

  mkdirSync(join(D, "new"));
  renameSync(join(D, "sub", "a.md"), join(D, "new", "b.md"));
  await sync(desk);
  assert.deepEqual((await sync(phone)).renamed, [["sub/a.md", "new/b.md"]], "renamed on the phone, not deleted and made again");
  assert.equal(readFileSync(join(P, "new", "b.md"), "utf8"), merged);
  renameSync(join(P, "new", "b.md"), join(P, "sub", "a.md"));
  await sync(phone); await sync(desk);

  unlinkSync(join(D, "big.bin"));
  unlinkSync(join(D, "sub", "a.md"));
  await sync(desk);
  await sync(phone);
  assert.ok(!existsSync(join(P, "big.bin")) && !existsSync(join(P, "sub", "a.md")), "deletes reach the phone");
  assert.ok(existsSync(join(P, "sub")), "the desk still has the empty folder: so does the phone");
  assert.deepEqual((await phone.status()).pending, [], "nothing left to upload");

  // the last file of a folder deleted elsewhere: the folder goes too, and is not uploaded again
  mkdirSync(join(D, "gone"));
  writeFileSync(join(D, "gone", "x.md"), "x\n");
  await sync(desk);
  await sync(phone);
  assert.ok(existsSync(join(P, "gone", "x.md")));
  rmSync(join(D, "gone"), { recursive: true });
  await sync(desk);
  assert.deepEqual((await sync(phone)).problems, []);
  assert.ok(!existsSync(join(P, "gone")), "the emptied folder is gone");
  await sync(phone);
  await sync(desk);
  assert.ok(!existsSync(join(D, "gone")), "and does not come back");
  desk.engine.free(); phone.engine.free();
});

test("Obsidian killed while a file is replaced on a phone: the old or the new version is there, never none", async () => {
  const R = join(tmp, "killed"), at = (n: string) => join(R, n);
  mkdirSync(R);
  const data = (t: string) => new TextEncoder().encode(t), text = async (f: AdapterFiles, n = "n.md") => new TextDecoder().decode(await f.read(n));
  // a note is written over in place, a hidden file is swapped
  for (const name of ["n.md", ".state"]) for (let steps = 0; steps < 4; steps++) { // killed before change 0, 1, … of the disk
    for (const look of ["stat", "read", "list"] as const) {
      writeFileSync(at(name), "old");
      const dies: any = new PhoneAdapter(R);
      let left = steps;
      for (const k of ["writeBinary", "rename", "remove"]) {
        const f = dies[k].bind(dies);
        dies[k] = async (...a: any[]) => {
          if (left-- > 0) return f(...a);
          if (k === "writeBinary" && a[0] === name) writeFileSync(at(name), "n"); // half written
          throw new Error("killed");
        };
      }
      await assert.rejects(new AdapterFiles(dies).write(name, data("new"), 1000), /killed/);
      const f = new AdapterFiles(new PhoneAdapter(R) as any);
      if (look === "stat") assert.equal((await f.stat(name))?.type, "file");
      if (look === "list") assert.ok((await f.list("")).files.includes(name));
      if (name === "n.md") await f.list(""); // every sync lists the folder first
      assert.equal(await text(f, name), steps < (name === "n.md" ? 2 : 3) ? "old" : "new", `${name}, ${steps} changes, ${look}`);
      await f.list("");
      assert.deepEqual(readdirSync(R).filter((n) => n.includes(".done")), []);
      for (const n of readdirSync(R)) unlinkSync(at(n));
    }
  }
  const f = new AdapterFiles(new PhoneAdapter(R) as any);
  await f.write("n.md", data("old"), 1000);
  const [, st, seen, files] = await Promise.all([f.write("n.md", data("new"), 2000), f.stat("n.md"), text(f), f.list("")]); // looked at meanwhile
  assert.ok(st && ["old", "new"].includes(seen) && files);
  assert.deepEqual([await text(f), readdirSync(R)], ["new", ["n.md"]]);
  const gone: string[] = [], ob: any = new PhoneAdapter(R), rm = ob.remove.bind(ob), mv = ob.rename.bind(ob);
  ob.remove = (p: string) => { gone.push(p); return rm(p); };
  ob.rename = (p: string, q: string) => { gone.push(p); return mv(p, q); };
  await new AdapterFiles(ob).write("n.md", data("newer"), 3000);
  assert.ok(!gone.includes("n.md"), "the note never goes away: Obsidian would close it");
  assert.deepEqual([await text(f), (await f.stat("n.md"))!.mtime], ["newer", 3000]);
});

/** Obsidian's app, as far as the Keychain goes: secrets in `keychain`, local storage in `local`, encrypted or not. */
function fakeApp(keychain: Map<string, string>, local: Map<string, unknown>, encrypted: boolean) {
  return {
    vault: { adapter: {} },
    secretStorage: {
      getSecret: (k: string) => keychain.get(k) ?? null, setSecret: (k: string, v: string) => { keychain.set(k, v); },
      listSecrets: () => [...keychain.keys()], isEncryptionAvailable: () => encrypted,
    },
    loadLocalStorage: (k: string) => local.get(k) ?? null,
    saveLocalStorage: (k: string, v: unknown) => { if (v === null) local.delete(k); else local.set(k, v); },
  };
}

test("desktop: Obsidian gets a keyring and wipes its plain-text Keychain; tgsync's keys come back by themselves", async () => {
  const keychain = new Map([["other-plugin", "x"]]), local = new Map<string, unknown>();
  const before = await realDevice.call({ app: fakeApp(keychain, local, false) } as any); // no keyring: plain text
  before.store.set("p/identity.age-key", "secret");
  assert.ok(before.store.add("p/signing.key", "sig"));
  assert.equal(Object.keys(local.get("tgsync-keys") as object).length, 2, "a copy while plain text");
  keychain.clear(); // Obsidian with a keyring cannot read the old secrets: it wipes them
  const after = await realDevice.call({ app: fakeApp(keychain, local, true) } as any);
  assert.equal(after.store.get("p/identity.age-key"), "secret");
  assert.equal(after.store.get("p/signing.key"), "sig");
  assert.equal(local.has("tgsync-keys"), false, "no plain-text copy once encrypted");
  after.store.set("p/telegram.json", "creds");
  assert.equal(local.has("tgsync-keys"), false);
  assert.equal(keychain.size, 3);
});

test("desktop: keys in the Keychain only (no files), Telegram through the proxy", async () => {
  nodePlatform.store.set("p/telegram.json", "creds"); // as a version before 0.3.21 saved it: no longer read
  const m = new Map<string, string>();
  const app = fakeApp(m, new Map(), true);
  const d = await realDevice.call({ app } as any);
  assert.equal(d.store.get("p/telegram.json"), null);
  d.store.set("p/telegram.json", "new");
  assert.equal(d.store.get("p/telegram.json"), "new");
  assert.equal(m.size, 1, "in the Keychain");
  assert.equal(d.mtcute("socks5://127.0.0.1:10808").transport?.constructor.name, "SocksProxyTcpTransport");
  assert.throws(() => d.mtcute("socks5://nohost"), /bad proxy/);
});

test("phones: keys in the Keychain (older ones moved over from localStorage), a lock in memory", async () => {
  const m = new Map<string, string>();
  const old = new Map([["tgsync/p/telegram.json", "creds"]]);
  const s = keychainStore({ getSecret: (k) => m.get(k) ?? null, setSecret: (k, v) => { m.set(k, v); } }, { getItem: (k) => old.get(k) ?? null });
  assert.equal(s.add("p/signing.key", "x"), true);
  assert.equal(s.add("p/signing.key", "y"), false, "never replaces a key");
  assert.equal(s.get("p/signing.key"), "x");
  assert.ok([...m.keys()].every((k) => /^[a-z0-9-]{1,64}$/.test(k)), "Keychain ids: lowercase letters, digits, dashes, at most 64");
  assert.equal(s.get("p/telegram.json"), "creds", "a key from an older version is found");
  assert.equal(m.size, 2, "and moved into the Keychain");
  assert.equal(s.get("p/none"), null);
  const lock = memoryLock();
  const release = await lock("v");
  await assert.rejects(lock("v"), LockBusy);
  release();
  (await lock("v"))();
});

test("phones: a file renamed to another case of its name, on a disk where both are one file", async () => {
  const names = new Set(["dir/Note.md", "Top.md"]), has = (p: string) => [...names].some((n) => n.toLowerCase() === p.toLowerCase());
  const f = new AdapterFiles({
    exists: async (p: string) => p === "dir" || has(p), // Android: whatever the case, also when asked for the exact one
    list: async (d: string) => ({ folders: [], files: [...names].filter((n) => (n.includes("/") ? "dir" : "/") === d) }),
    rename: async (from: string, to: string) => { if (has(to)) throw new Error("Destination file already exists!"); names.delete(from); names.add(to); },
    mkdir: async () => {},
  } as any);
  await f.move("dir/Note.md", "dir/note.md");
  await f.move("Top.md", "TOP.md");
  assert.deepEqual([...names], ["dir/note.md", "TOP.md"]);
  names.add("dir/NOTE.md"); // a disk that keeps both
  await assert.rejects(f.move("dir/note.md", "dir/NOTE.md"), /taken/);
});

test("a device's folder rules never sync what the vault leaves out; the vault's own ! rules still work", () => {
  for (const synced of [["/"], ["Private", "x"]]) {
    const ig = vaultIgnore("Private/\ndrafts.md\n*.log", deviceIgnore(synced, []));
    assert.ok(["Private/secret.md", "Private/README", "drafts.md", "x.log", "x/drafts.md"].every(ig), synced.join());
  }
  assert.ok(!vaultIgnore("!.trash/", deviceIgnore(["/"], []))(".trash/old.md"));
});

test("no one changes their own role; owners change anyone else's, admins only editors and viewers", () => {
  for (const me of ["owner", "admin", "editor", "viewer"] as const) assert.deepEqual(rolesFor(me, { role: me, you: true }), [], me);
  assert.deepEqual(rolesFor("owner", { role: "admin", you: false }), ["owner", "admin", "editor", "viewer"]);
  assert.deepEqual(rolesFor("admin", { role: "viewer", you: false }), ["editor", "viewer"]);
  assert.deepEqual(rolesFor("admin", { role: "owner", you: false }), []);
});

test("synced folders: nothing else syncs (none: nothing), hidden folders too", () => {
  const ig = makeIgnore(deviceIgnore(["Work", "A/B/", "/A/C", ".obsidian"], ["Work/Secret"]));
  const synced = ["x.md", "Other/x.md", "Work/x.md", "Work/sub/z.png", "Work/Secret/x.md", "A/x.md", "A/B/x.md", "A/C/y.pdf", "A/D/x.md", ".obsidian/app.json", ".obsidian/workspace.json", ".attachments/p.png", ".tgsyncignore"]
    .filter((p) => !ig(p));
  assert.deepEqual(synced, ["Work/x.md", "Work/sub/z.png", "A/B/x.md", "A/C/y.pdf", ".tgsyncignore"], "the config folder is no folder to pick: its switches say");
  const odd = makeIgnore(deviceIgnore(["[Draft]", "X\\Y"], []));
  assert.deepEqual(["[Draft]/a.md", "D/a.md", "X/Y/a.md", "XY/a.md"].filter((p) => !odd(p)), ["[Draft]/a.md", "X/Y/a.md"], "names taken as written, \\ as /");
  assert.ok(!makeIgnore(deviceIgnore(["."], []))("top.md"), '"." picked: the whole vault');
  const all = makeIgnore(deviceIgnore([".", "A/B"], []));
  assert.deepEqual(["A/x.md", "A/B/y.md", "n.md"].filter((p) => !all(p)), ["A/x.md", "A/B/y.md", "n.md"], '"." with a nested folder: still the whole vault');
  const kinds = makeIgnore(deviceIgnore(["Work"], [], ["audio", "video", "pdf", "other"]));
  assert.deepEqual(["Work/a.md", "Work/a.canvas", "Work/a.base", "Work/a.png", "Work/a.pdf", "Work/a.mp3", "Work/a.mp4", "Work/x.zip", "Work/Makefile", "top.png", ".tgsyncignore"].filter((p) => !kinds(p)),
    ["Work/a.md", "Work/a.canvas", "Work/a.base", "Work/a.png", "Work/Makefile", ".tgsyncignore"], "default kinds: notes, canvases, bases, images and files with no extension");
  const other = makeIgnore(deviceIgnore(["Work"], [], ["audio", "noext"]));
  assert.deepEqual(["Work/x.zip", "Work/Makefile", "Work/a.pdf", "Work/a.mp3", "Work/a.md"].filter((p) => !other(p)), ["Work/x.zip", "Work/a.pdf", "Work/a.md"], "other types on, no extension off");
  const cfg = [".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/hotkeys.json", ".obsidian/core-plugins.json", ".obsidian/graph.json",
    ".obsidian/community-plugins.json", ".obsidian/themes/t/theme.css", ".obsidian/snippets/s.css", ".obsidian/plugins/x/main.js", ".obsidian/plugins/tgsync/main.js", ".obsidian/workspace.json"];
  const conf = (synced: string[], on: string[]) => { const ig = makeIgnore(deviceIgnore(synced, [], [], on)); return cfg.filter((p) => !ig(p)); };
  assert.deepEqual(conf(["."], []), [], '"." alone: no Obsidian settings');
  assert.deepEqual(conf(["Work"], ["hotkeys"]), [".obsidian/hotkeys.json"], "Hotkeys on: only hotkeys.json");
  assert.deepEqual(conf(["."], ["plugins"]), [".obsidian/plugins/x/main.js"], "installed plugins on: never tgsync itself");
  assert.deepEqual(conf(["."], ["coreSettings", "themes"]), [".obsidian/graph.json", ".obsidian/themes/t/theme.css", ".obsidian/snippets/s.css"], "core plugin settings: the other json files only");
  assert.deepEqual(conf([], ["app", "appearance", "corePlugins", "communityPlugins"]), [".obsidian/app.json", ".obsidian/appearance.json", ".obsidian/core-plugins.json", ".obsidian/community-plugins.json"], "switches work with no folder picked");
  const none = makeIgnore(deviceIgnore([], []));
  assert.deepEqual(["a.md", "A/b.md", ".obsidian/app.json", ".tgsyncignore"].filter((p) => !none(p)), [".tgsyncignore"], "nothing picked: nothing syncs");
});

test("an Obsidian settings switch turned on asks, then takes the vault's copy (no conflict copy)", async () => {
  await both(async (a, b) => {
    b.activity = []; // the log of the tests before
    mkdirSync(join(A, ".obsidian"), { recursive: true }); mkdirSync(join(B, ".obsidian"), { recursive: true });
    a.settings.config = ["hotkeys"];
    writeFileSync(join(A, ".obsidian", "hotkeys.json"), "alice's\n");
    await a.saveChoices(); await a.running; await a.sync(false);
    writeFileSync(join(B, ".obsidian", "hotkeys.json"), "bob's\n");
    await b.sync(false);
    const flip = (v: boolean) => {
      const s = new Setting();
      b.tab.getSettingDefinitions().find((g: any) => g.heading === "Vault configuration sync").items.find((d: any) => d.name === "Hotkeys").render(s);
      return (s.controlEl.kids[0] as any).change(v);
    };
    let drawn = 0; const update = b.tab.update;
    b.tab.update = () => { drawn++; };
    const no = flip(true);
    await until(() => modals.length > 0);
    button(modals.at(-1)!.contentEl, "Cancel").click();
    await no;
    assert.deepEqual([b.settings.config, drawn > 0], [[], true], "Cancel: off, and the switch drawn again");
    b.tab.update = update;
    const on = flip(true);
    await until(() => modals.length > 0);
    assert.equal(modals.at(-1)!.titleEl.text, "Sync Hotkeys?");
    assert.equal(modals.at(-1)!.contentEl.kids[0].text, "The vault's hotkeys replace this device's.");
    button(modals.at(-1)!.contentEl, "Sync").click();
    await on; await b.running; await a.sync(false);
    assert.deepEqual([readFileSync(join(B, ".obsidian", "hotkeys.json"), "utf8"), readFileSync(join(A, ".obsidian", "hotkeys.json"), "utf8")], ["alice's\n", "alice's\n"]);
    assert.deepEqual([...readdirSync(join(A, ".obsidian")), ...readdirSync(join(B, ".obsidian"))].filter((f) => f.includes("conflict")), []);
    assert.ok(!b.activity.some(([, t]: [number, string]) => t.startsWith("Changed on two devices")), "no conflict copy anywhere");
    a.settings.config = b.settings.config = [];
    await a.saveChoices(); await b.saveChoices(); await a.running; await b.running;
  });
});

test("0.3.29 with nothing saved (no switch ever changed): still the whole vault and its settings", async () => {
  writeFileSync(join(A, ".tgsync", "ignore"), ""); // 0.3.29's file: nothing left out
  const p = await start(A, null as unknown as object);
  try {
    assert.deepEqual([p.settings.folders, p.settings.skip.includes("pdf"), p.settings.config.length], [["."], true, 8]);
    assert.deepEqual((await p.loadData()).folders, ["."], "saved");
  } finally {
    p.settings.folders = []; p.settings.config = []; await p.saveChoices(); await p.running; await p.onunload();
  }
});

test("0.3.29 settings: the whole vault still syncs, minus the kinds and folders left out; its settings switches on", async () => {
  const p = await start(A, { account: "alice", skip: ["audio"], skipFolders: "Old" });
  try {
    assert.deepEqual([p.settings.folders, p.settings.skipFolders, p.settings.skip], [["."], ["Old"], ["audio"]]);
    assert.deepEqual([...p.settings.config].sort(), ["app", "appearance", "communityPlugins", "corePlugins", "coreSettings", "hotkeys", "plugins", "themes"]);
    const ig = makeIgnore(readFileSync(join(A, ".tgsync", "ignore"), "utf8"));
    assert.deepEqual(["top.md", "Old/x.md", "a.mp3", "a.pdf", ".obsidian/appearance.json"].filter((f) => !ig(f)), ["top.md", "a.pdf", ".obsidian/appearance.json"]);
    assert.deepEqual((await p.loadData()).folders, ["."], "saved");
  } finally {
    p.settings.folders = []; p.settings.config = []; await p.saveChoices(); await p.running; await p.onunload();
  }
});
