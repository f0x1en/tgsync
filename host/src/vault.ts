// SPDX-License-Identifier: AGPL-3.0-or-later
// One vault folder. The protocol, replay, merging, membership and every sync decision live in the
// Rust core (core/, WebAssembly, `w.Engine`). This file only lists the folder, talks to the group
// and moves bytes. No printing, no prompts.
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { diffWordsWithSpace } from "diff";
import type { Files, Stat } from "./files.ts";
import { INTERNAL_DIR, PathError, TMP_SUFFIX, configDir, normalize, vaultIgnore } from "./paths.ts";
import { KeyRing } from "./crypto.ts";
import { DEFAULT_CHUNK, INLINE_MAX, KIND, openChunk, sealChunk, type Identity, type JoinRequest, type Member, type Role } from "./protocol.ts";
import { OfflineError, type Message, type Transport } from "./transport.ts";
import { w } from "./core.ts";
import { union } from "./union.ts";

export const BIG_FILE = 8 * 1024 * 1024; // files at least this big get a heads-up while moving
const HASH_PIECE = 4 * 1024 * 1024;
const BATCH = 32 * 1024 * 1024; // content of changed files held in memory at once
const MAX_BODY = 32 * 1024 * 1024; // no record, descriptor or join request is this big: a bigger one is junk
const RACY_MS = 2000; // a file modified this close to when we hashed it is hashed again
/** The same note uploaded from two devices at once becomes one only if it is new: changed this recently, and no more than
 *  this many at once. Else it is an old copy (a first upload, a folder added), where lines removed long ago would come back. */
const NEW_MS = 24 * 3600_000, NEW_MAX = 20;
export const ENGINE_FILE = ".tgsync/engine.json";
export const LOCAL_FILE = ".tgsync/local.json";
/** The notes' edit histories, in up to 64 files that never change: an edit writes a new one (Engine.shards). */
export const NOTES_DIR = ".tgsync/notes";
/** This device's own extra ignore rules (what it chose not to sync); never synced. */
export const DEVICE_IGNORE_FILE = ".tgsync/ignore";

export class VaultError extends Error {}
/** The file changed here while its new version came down: it stays, and the next sync merges the two. */
class ChangedHere extends Error {}

/** The files that hold the vault's state here (to move them aside when leaving or joining again), the main one first. */
export async function stateFiles(files: Files): Promise<string[]> {
  const out: string[] = [];
  for (const f of [ENGINE_FILE, LOCAL_FILE]) if (await files.stat(f)) out.push(f);
  return [...out, ...(await savedNotes(files)).map((n) => `${NOTES_DIR}/${n}`)];
}

const savedNotes = async (files: Files) => (await files.stat(NOTES_DIR) ? (await files.list(NOTES_DIR)).files : []);

/** A message's body; empty (so: skipped as junk) if it is too big to be a real one. */
const bodyOf = async (t: Transport, m: Message) => ((m.size ?? 0) > MAX_BODY ? new Uint8Array(0) : t.fetch(m.id));

export interface Report {
  pushed: number;
  pushed_paths: string[];
  applied_remote: number;
  written: string[];
  deleted: string[];
  /** Notes renamed here because someone renamed them: [old path, new path]. */
  renamed: [string, string][];
  conflicts: [string, string][];
  skipped: string[];
  problems: string[];
  /** Notes made on two devices that became one (for the log). */
  merged: string[];
}

export const newReport = (): Report => ({
  pushed: 0, pushed_paths: [], applied_remote: 0, written: [], deleted: [], renamed: [], conflicts: [], skipped: [], problems: [], merged: [],
});

/** A local change not uploaded yet. */
export interface Change { op: "put" | "delete" | "mkdir" | "rmdir"; path: string }

export interface Incoming { op: string; path: string; who: string; also_local: boolean }

/** [msg_id, entry index, ts, author id, op, path, conflict copy or null] */
type LogRow = [number, number, number, string, string, string, string | null];

interface Scanned { sha: string; st: Stat | null; raw: string }

interface Local {
  /** path -> [sha, size, mtime ms, when we hashed it (ms)]: skip re-hashing unchanged files. */
  stat: { [path: string]: [string, number, number, number] };
  log: LogRow[];
  /** "msg.index" -> [doc, text sha] for note versions (restore). */
  versions: { [rev: string]: [string, string] };
  problems: [number | null, string][];
  /** Big-file uploads not yet in a posted record, to resume after an interruption. */
  uploads?: { [path: string]: Upload };
  /** Join requests read so far, up to message `to`: each look reads only newer ones (they come down one by one, slowly). */
  requests?: { to: number; found: JoinRequest[] };
  /** Notes others made since the last finished download, not written here yet. */
  arrived?: string[];
  /** Notes the last upload sent under a new name (`from`: the one before) or as new, until the group is read again (see settleSent). */
  sent?: Sent[];
  /** Files a download is writing: path -> new sha. Still here at the next sync: that download was killed (see landed()). */
  landing?: Synced;
}

/** Message `id` put a note at `path`, with this sha, where the vault had nothing. */
interface Sent { id: number; path: string; sha: string; from?: string }

/** What a big-file upload has posted so far. `parts`: sha256 (hex) of each posted chunk's plain bytes. */
interface Upload { size: number; mtime: number; chunkSize: number; epoch: number | null; fileId: string; ids: number[]; parts: string[] }

// Shapes of the core's JSON answers (core/src).
const parse = <T>(s: string): T => JSON.parse(s) as T;
type Synced = { [p: string]: string };
type Tree = { [p: string]: { sha: string; doc: string | null } };
interface Blob { inline?: [number, number]; payload_msg: number; chunks?: number[]; chunk_size?: number; file_id: string }
interface Op { op: "write" | "move" | "delete" | "mkdir" | "rmdir"; path: string; from?: string; sha: string; mtime: number; text: string | null; blob: Blob }
interface Pulled {
  applied: [number, number, number, string, [string, string, string | null]][];
  text_versions: [number, number, string, string][];
  problems: [number, string][];
}
interface Joining { vault_id: string; recipient: string; name: string; signer?: string | null }

const REMOVED_MSG = "you were removed from this vault; local files are left untouched; to ask to come back, join again with an invite";
const enc = new TextEncoder();
const dec = new TextDecoder();
const seed = () => crypto.getRandomValues(new Uint8Array(32));
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const now = () => Math.floor(Date.now() / 1000);
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const isTextPath = (p: string) => p.toLowerCase().endsWith(".md");

function b64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

class LocalState {
  /** `saved`: the file's content now. */
  private constructor(private files: Files, public d: Local, private saved = "") {}

  /** `fresh`: start empty, whatever the file says. */
  static async load(files: Files, fresh = false): Promise<LocalState> {
    const empty: Local = { stat: {}, log: [], versions: {}, problems: [] };
    if (fresh || !(await files.stat(LOCAL_FILE))) return new LocalState(files, empty);
    const text = dec.decode(await files.read(LOCAL_FILE));
    return new LocalState(files, { ...empty, ...parse<Partial<Local>>(text) }, text);
  }

  async save(): Promise<void> {
    const text = JSON.stringify(this.d);
    if (text === this.saved) return;
    await this.files.write(LOCAL_FILE, enc.encode(text), Date.now());
    this.saved = text;
  }

  addProblem(msgId: number | null, what: string): void {
    this.d.problems.push([msgId, what]);
    if (this.d.problems.length > 200) this.d.problems.splice(0, this.d.problems.length - 200);
  }
}

export class Vault {
  members: Member[] = [];
  /** Join requests seen by pull() so far (new ones: someone may be waiting to be let in). */
  asks = 0;
  notify: (msg: string) => void = () => {};
  /** How far an upload or download is (files done of total, and the file now), for a progress display. */
  progress: (verb: "Uploading" | "Downloading", done: number, total: number, path: string) => void = () => {};
  /** Awaited before each file of an upload or download: holds the run while sync is paused. */
  gate: () => Promise<void> = async () => {};
  /** Awaited right before a downloaded file replaces (or removes) the one here: the plugin saves what is typed in it. */
  beforeWrite: (path: string) => Promise<void> = async () => {};
  /** Files renamed here since the last upload, as the host saw it: new path -> path before. A push takes out what it sent. */
  renamed = new Map<string, string>();
  private busy: Promise<unknown> = Promise.resolve();
  private cache = new Map<number, Uint8Array>();
  private cached = 0; // bytes in `cache`
  private notes: Set<string> | null = null; // names in NOTES_DIR
  private suspect = new Set<string>(); // of these, the ones there when the state could not be loaded: maybe damaged, written again

  private constructor(public files: Files, public me: Identity, public transport: Transport, public engine: w.Engine,
                      public state: LocalState, private ignored: (rel: string) => boolean) {
    this.refreshMembers();
  }

  get vaultId(): string | null { return this.engine.vaultId() ?? null; }
  get removed(): boolean { return this.engine.removed(); }
  /** We are a viewer here: we read, our changes are not uploaded. */
  get readOnly(): boolean { return this.engine.readOnly(); }
  get hasKeys(): boolean { return this.engine.hasKeys(); }
  /** Key epoch new data is sealed with (null without keys). */
  get epoch(): number | null { return this.engine.epoch() ?? null; }
  /** The vault key fingerprint, to compare out of band. */
  fingerprint(): string | null { return this.engine.fingerprint() ?? null; }
  get isAdmin(): boolean { return this.members.some((m) => m.recipient === this.me.recipient && m.admin); }
  get isOwner(): boolean { return this.members.some((m) => m.recipient === this.me.recipient && m.owner); }
  /** Our role here (editor until we are a member). */
  get role(): Role { return this.members.find((m) => m.recipient === this.me.recipient)?.role ?? "editor"; }

  /** Give a (possibly fresh) engine the last seq this profile posted in this vault. */
  private adoptSeq(): void {
    const vid = this.vaultId;
    if (vid && this.me.seqs) this.engine.setSentSeq(this.me.seqs.get(vid));
  }

  private refreshMembers(): void {
    this.members = parse<{ members: Member[] }>(this.engine.members()).members;
  }

  private static signing(me: Identity): string {
    if (!me.signing) throw new VaultError("this profile has no signing key; log in from tgsync's settings once to create it");
    return me.signing;
  }

  /** Open the vault in a folder (works for a brand-new folder too). */
  static async open(files: Files, me: Identity, transport: Transport): Promise<Vault> {
    const signing = Vault.signing(me);
    const text = async (p: string) => await files.stat(p) ? dec.decode(await files.read(p)) : "";
    const ig = vaultIgnore(await text(".tgsyncignore"), await text(DEVICE_IGNORE_FILE));
    // Notes missing: a sync that runs now may just have replaced them (peek() reads without the lock): once more.
    const engine = await Vault.loadEngine(files, me) ?? await Vault.loadEngine(files, me);
    // No usable state: read the group again from its start, and the history with it.
    const state = await LocalState.load(files, !engine);
    const v = new Vault(files, me, transport, engine ?? new w.Engine(me.secret, me.recipient, signing, undefined), state, ig);
    if (!engine) v.suspect = new Set(await savedNotes(files));
    v.adoptSeq();
    return v;
  }

  /** The saved engine; null if there is none, or not all of its notes are there. */
  private static async loadEngine(files: Files, me: Identity): Promise<w.Engine | null> {
    if (!(await files.stat(ENGINE_FILE))) return null;
    const engine = w.Engine.load(me.secret, me.recipient, Vault.signing(me), await files.read(ENGINE_FILE));
    try {
      for (const n of engine.missingShards()) engine.addShard(n, await files.read(`${NOTES_DIR}/${n}`));
      return engine;
    } catch {
      engine.free();
      return null;
    }
  }

  /** The vault keys for big-file chunks, sealed and opened with the platform's AES-GCM (much faster
   * than AES in WebAssembly; same format, PROTOCOL.md section 6). Read fresh: keys rotate. */
  private chunkKeys(): KeyRing {
    const keys = parse<{ [e: string]: string }>(this.engine.vaultKeys());
    const hexBytes = (h: string) => Uint8Array.from(h.match(/../g)!, (b) => parseInt(b, 16));
    return new KeyRing(new Map(Object.entries(keys).map(([e, k]) => [Number(e), hexBytes(k)])));
  }

  /** New notes files first, then the state that names them, then the old ones go: cut off anywhere, what
   *  the state names is there. */
  private async saveEngine(): Promise<void> {
    const names = this.engine.shards(), there = this.notes ??= new Set(await savedNotes(this.files));
    for (const n of names) {
      if (there.has(n) && !this.suspect.has(n)) continue;
      await this.files.write(`${NOTES_DIR}/${n}`, this.engine.shard(n), Date.now());
      there.add(n);
      this.suspect.delete(n);
    }
    await this.files.write(ENGINE_FILE, this.engine.saveMain(), Date.now());
    for (const n of there) {
      if (names.includes(n)) continue;
      await this.files.remove(`${NOTES_DIR}/${n}`);
      there.delete(n);
    }
  }

  /** One operation at a time per vault (the plugin may trigger several). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.busy.then(fn, fn);
    this.busy = run.catch(() => {});
    return run;
  }

  // ------------------------------------------------------------------ setup
  static async create(files: Files, me: Identity, transport: Transport, name = ""): Promise<Vault> {
    const v = await Vault.open(files, me, transport);
    if (v.vaultId) throw new VaultError("this folder is already a tgsync vault");
    const c = parse<{ vault_id: string; descriptor: string }>(w.createVault(me.secret, me.recipient, Vault.signing(me), name, now(), seed()));
    await transport.send(KIND.descriptor, unb64(c.descriptor));
    v.engine.free();
    v.engine = new w.Engine(me.secret, me.recipient, Vault.signing(me), c.vault_id);
    v.adoptSeq();
    await v.pull();
    if (!v.hasKeys) throw new VaultError("failed to read back our own descriptor");
    await v.initFiles();
    return v;
  }

  /** Vaults in the group that currently include us: vault id -> fingerprint. */
  static async discover(transport: Transport, me: Identity): Promise<Map<string, string>> {
    const engines = new Map<string, w.Engine>();
    for await (const m of transport.iterAfter(0)) {
      if (m.kind !== KIND.descriptor) continue;
      let data: Uint8Array;
      let vid: unknown;
      try { data = await bodyOf(transport, m); vid = parse<{ vault_id?: unknown }>(dec.decode(data)).vault_id; } catch (e) {
        if (e instanceof OfflineError) throw e; // not "no vault here"
        continue;
      }
      if (typeof vid !== "string") continue;
      if (!engines.has(vid)) engines.set(vid, new w.Engine(me.secret, me.recipient, Vault.signing(me), vid));
      const e = engines.get(vid)!;
      e.beginPass();
      e.feed(m.id, m.kind, data);
    }
    const out = new Map<string, string>();
    for (const [vid, e] of engines) {
      if (e.hasKeys() && !e.removed()) out.set(vid, e.fingerprint()!);
      e.free();
    }
    return out;
  }

  /** `aside`: a member let back in; files changed or made while out move to this folder (see setAside). */
  static async join(files: Files, me: Identity, transport: Transport, vaultId: string, aside?: string): Promise<Vault> {
    const v = await Vault.open(files, me, transport);
    if (v.vaultId && v.hasKeys) throw new VaultError("this folder is already a tgsync vault");
    v.engine.free();
    v.engine = new w.Engine(me.secret, me.recipient, Vault.signing(me), vaultId);
    v.adoptSeq();
    await v.pull();
    if (!v.hasKeys || v.removed) {
      throw new VaultError(v.removed ? "you were removed from that vault"
        : "you are not a member of that vault (ask a member to approve you)");
    }
    await v.takeVaultConfig();
    const tree = parse<Tree>(v.engine.tree());
    if (aside) await v.setAside(aside, tree);
    await v.initFiles(false); // the vault's own .tgsyncignore comes down with the files
    return v;
  }

  /** Files that differ from the vault's version, or that it lacks, move to `dir` (never synced): what a
   *  removed member did while out does not upload, and the vault's versions come down instead. */
  private async setAside(dir: string, tree: Tree): Promise<void> {
    const out: string[] = [];
    for await (const [p, kind] of this.walk()) {
      if (kind === "file" && !p.startsWith(`${configDir()}/`) && tree[p]?.sha !== await this.hashFile(p)) out.push(p);
    }
    for (const p of out) {
      const mtime = (await this.files.stat(p))!.mtime, w = await this.files.writer(`${dir}/${p}`);
      for await (const part of this.files.readChunks(p, HASH_PIECE)) await w.write(part);
      await w.finish(mtime);
      await this.files.remove(p);
    }
  }

  private async initFiles(template = true): Promise<void> {
    if (template && !await this.files.stat(".tgsyncignore")) {
      await this.files.write(".tgsyncignore", enc.encode("# extra ignore patterns for this vault (gitignore syntax)\n"), Date.now());
    }
    await this.saveEngine();
    await this.state.save();
  }

  // ------------------------------------------------------------------- pull
  /** Replay new log messages in order (reads the group; writes no files). `rep`, here and in pushChanges and pullChanges:
   *  filled in as things happen, so the caller has what was done even if this throws. */
  async pull(rep = newReport()): Promise<Report> {
    let fed = 0;
    const joining = this.engine.cursor() === 0;
    for (let pass = 0; pass < 2; pass++) {
      this.engine.beginPass();
      for await (const m of this.transport.iterAfter(this.engine.cursor())) {
        const body = this.engine.wantsBody(m.kind, m.id) ? await bodyOf(this.transport, m) : new Uint8Array(0);
        this.engine.feed(m.id, m.kind, body);
        if (m.kind === KIND.join) this.asks++;
        fed++;
      }
      if (!(this.engine.blocked() && this.engine.hasKeys())) break;
    }
    const r = parse<Pulled>(this.engine.finishPull());
    if (!joining && r.applied.some((a) => a[4][0] === "text")) { // joining: every note is old, not made just now
      const there = new Set<string>(), made = new Set(this.state.d.arrived);
      const row = (op: string, path: string, copy: string | null) => { if (op === "delete") there.delete(path); else there.add(copy ?? path); };
      for (const [, , , , op, path, copy] of this.state.d.log) row(op, path, copy);
      for (const [, , , , [op, path, copy]] of r.applied) {
        if (op === "text" && !there.has(path)) made.add(path);
        row(op, path, copy);
      }
      this.state.d.arrived = [...made];
    }
    for (const [id, i, ts, who, [op, path, copy]] of r.applied) {
      rep.applied_remote++;
      this.state.d.log.push([id, i, ts, who, op === "text" ? "put" : op, path, copy]);
      if (op === "conflict" && copy !== null) rep.conflicts.push([path, copy]);
    }
    for (const [id, i, doc, sha] of r.text_versions) this.state.d.versions[`${id}.${i}`] = [doc, sha];
    for (const [id, what] of r.problems) {
      rep.problems.push(`msg ${id}: ${what}`);
      this.state.addProblem(id, what);
    }
    if (rep.conflicts.length) { // one that is gone again (two new notes became one): nothing to tell
      const tree = parse<Tree>(this.engine.tree());
      rep.conflicts = rep.conflicts.filter(([, copy]) => tree[copy]);
    }
    this.refreshMembers();
    if (fed) { // nothing new: nothing to save (saving a big vault's state takes a while)
      await this.saveEngine();
      await this.state.save();
    }
    if (this.engine.needsUpdate()) {
      throw new VaultError("This vault uses a newer tgsync, so syncing stopped. Update tgsync: in Obsidian, Settings → Community plugins → Check for updates; on the web, reload the page.");
    }
    return rep;
  }

  // ------------------------------------------------------------- local scan
  /** Obsidian's settings synced here for the first time (joining, or a settings switch turned on): the vault's
   *  replace this device's own, instead of a conflict copy of each file. Only files this device never synced. */
  async takeVaultConfig(): Promise<void> {
    const synced = parse<Synced>(this.engine.synced());
    for (const [p, n] of Object.entries(parse<Tree>(this.engine.tree()))) {
      if (p.startsWith(`${configDir()}/`) && n.sha !== "dir" && !(p in synced) && !this.ignores(p) && (await this.files.stat(p))?.type === "file") await this.files.remove(p);
    }
  }

  ignores(p: string): boolean { return this.ignored(p) || this.ignored(p + "/"); }

  /** Non-ignored files and empty folders under the vault. */
  private async *walk(dir = ""): AsyncGenerator<[string, "file" | "emptydir"]> {
    const { files, dirs } = await this.files.list(dir);
    const join = (n: string) => (dir ? `${dir}/${n}` : n);
    const keptDirs = dirs.filter((d) => !this.ignored(join(d) + "/"));
    const keptFiles = files.filter((f) => !this.ignored(join(f)));
    if (dir && !keptDirs.length && !keptFiles.length) yield [dir, "emptydir"];
    for (const f of keptFiles) yield [join(f), "file"];
    for (const d of keptDirs) yield* this.walk(join(d));
  }

  /** SHA-256 of a file on disk, read in pieces. */
  async hashFile(path: string): Promise<string> {
    const h = nobleSha256.create();
    for await (const part of this.files.readChunks(path, HASH_PIECE)) h.update(part);
    return hexOf(h.digest());
  }

  /** sha of a file (`raw`: its name on disk), from the stat cache when size and mtime did not change. */
  private async shaOf(rel: string, raw: string, st: Stat): Promise<string> {
    const c = this.state.d.stat[rel];
    if (c && c[1] === st.size && c[2] === st.mtime && c[3] - c[2] > RACY_MS) return c[0];
    const sha = await this.hashFile(raw);
    this.state.d.stat[rel] = [sha, st.size, st.mtime, Date.now()];
    return sha;
  }

  /**
   * Everything in the folder: vault path -> sha ("dir" for empty folders), its stat and its name on
   * disk (which may differ from the vault path in Unicode form, e.g. NFD names written by macOS).
   * `unreadable`: files that are there but could not be hashed; they must never look deleted.
   */
  private async scan(rep: Report): Promise<{ files: Map<string, Scanned>; unreadable: Set<string> }> {
    const files = new Map<string, Scanned>();
    const unreadable = new Set<string>();
    for await (const [raw, kind] of this.walk()) {
      let rel: string;
      try { rel = normalize(raw); } catch (e) {
        rep.skipped.push(`${raw}: ${(e as PathError).message}`);
        unreadable.add(raw.normalize("NFC"));
        continue;
      }
      if (kind === "emptydir") { files.set(rel, { sha: "dir", st: null, raw }); continue; }
      const st = await this.files.stat(raw);
      if (!st || st.type !== "file") { rep.skipped.push(`${rel}: not a regular file`); unreadable.add(rel); continue; }
      try { files.set(rel, { sha: await this.shaOf(rel, raw, st), st, raw }); } catch (e) { rep.skipped.push(`${rel}: ${String(e)}`); unreadable.add(rel); }
    }
    // Synced once, ignored now (the rules changed): left as it is, like an unreadable file; never sent as a delete.
    for (const p of Object.keys(parse<Synced>(this.engine.synced()))) if (!files.has(p) && this.ignores(p)) unreadable.add(p);
    return { files, unreadable };
  }

  /** Local changes not uploaded yet (no content read beyond hashing). */
  async pendingChanges(rep = newReport()): Promise<Change[]> {
    const synced = parse<Synced>(this.engine.synced());
    const { files, unreadable } = await this.scan(rep);
    const out: Change[] = [];
    for (const [p, { sha }] of files) {
      if (synced[p] !== sha) out.push({ op: sha === "dir" ? "mkdir" : "put", path: p });
    }
    for (const [p, sha] of Object.entries(synced)) {
      if (!files.has(p) && !unreadable.has(p)) out.push({ op: sha === "dir" ? "rmdir" : "delete", path: p });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  // ------------------------------------------------------------------- push
  /** A new note here that someone else made too since the last sync (both from one template, say): the file gets the
   *  lines of both and counts as made from the vault's, so it stays one note. */
  private async joinNew(rep: Report): Promise<void> {
    if (this.readOnly || !this.state.d.arrived?.length) return;
    const synced = parse<Synced>(this.engine.synced()), tree = parse<Tree>(this.engine.tree());
    for (const p of this.state.d.arrived) {
      if (!tree[p]?.doc || synced[p] || this.ignores(p) || !await this.there(p)) continue;
      const theirs = this.engine.text(p);
      if (theirs === undefined) continue;
      const old = await this.sameNote(p, dec.decode(await this.files.read(p)), tree, synced);
      if (old !== undefined) { // an edit of the version synced under the old name
        synced[p] = synced[old];
        delete synced[old];
        this.engine.materialized(JSON.stringify(synced));
        await this.saveEngine();
        continue;
      }
      if (await this.unite(p, theirs, rep)) synced[p] = tree[p].sha;
    }
  }

  /** The file at `p` gets the lines of the vault's note there (`theirs`) and its own, and counts as made from the vault's.
   *  `copy`: where our own went meanwhile; it goes at the next push. -> done? If not, both files stay. */
  private async unite(p: string, theirs: string, rep: Report, copy?: string): Promise<boolean> {
    await this.gate();
    await this.beforeWrite(p);
    const st = await this.files.stat(p);
    if (st?.type !== "file" || st.size > INLINE_MAX) return false;
    let mine: string;
    try { mine = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await this.files.read(p)); } catch { return false; }
    if (mine === theirs && !copy) return false;
    const u = union(theirs, mine), data = enc.encode(u?.text), now = await this.files.stat(p);
    if (!u || data.length > INLINE_MAX || now?.size !== st.size || now.mtime !== st.mtime) return false;
    if (u.text !== mine) await this.files.write(p, data, Date.now());
    await this.onNewest(copy ? [p, copy] : [p]);
    rep.merged.push(`${p}: made on two devices, now one note${u.dropped.map(([k, v]) => `; property "${k}": the vault's stays, dropped "${v}"`).join("")}`);
    return true;
  }

  /** Is there a file with exactly this name? (stat() also finds one that differs in case, on some disks.) */
  private async there(p: string): Promise<boolean> {
    if (!await this.files.stat(p)) return false;
    const dir = parentOf(p);
    return (await this.files.list(dir)).files.some((n) => (dir ? `${dir}/${n}` : n).normalize("NFC") === p); // macOS: names in NFD
  }

  /** What the last upload sent, now that the group was read again: did someone else's message come just before it?
   *  An edit of a note we renamed: replay left the note at its old name, so the rename goes out again. The same new note:
   *  ours became a conflict copy, so the two become one. -> is there something to push? `copies`: the ones that go. */
  private async settleSent(rep: Report, copies: string[]): Promise<boolean> {
    const sent = this.state.d.sent;
    if (!sent) return false;
    const ids = new Set(sent.map((s) => s.id)), rows = new Map<string, LogRow>();
    for (const r of this.state.d.log) if (ids.has(r[0])) rows.set(`${r[0]} ${r[4]} ${r[5]}`, r);
    const tree = parse<Tree>(this.engine.tree()), synced = parse<Synced>(this.engine.synced());
    const has = (p: string, sha: string) => !!tree[p]?.doc && (this.engine.textAt(tree[p].doc, sha) ?? undefined) !== undefined;
    const later = sent.filter((s) => s.id > this.engine.cursor()), twice: [Sent, string][] = [];
    let again = false;
    for (const s of this.readOnly ? [] : sent) {
      if ((synced[s.path] ?? s.sha) !== s.sha) continue; // dealt with, or synced since
      if (s.from) {
        const row = rows.get(`${s.id} put ${s.from}`); // at its old name: our delete came too late
        if (!row || tree[s.path] || !has(s.from, s.sha) || this.docOf(row) !== tree[s.from].doc || await this.there(s.from)) continue;
        synced[s.from] = s.sha;
        delete synced[s.path];
        this.renamed.set([...this.renamed].find(([, from]) => from === s.path)?.[0] ?? s.path, s.from); // renamed once more meanwhile
        again = true;
      } else {
        const copy = rows.get(`${s.id} conflict ${s.path}`)?.[6];
        if (copy && tree[copy]?.sha === s.sha && tree[s.path]?.doc) twice.push([s, copy]); // else someone edited the copy: it stays
      }
    }
    if (again) {
      this.engine.materialized(JSON.stringify(synced));
      await this.saveEngine();
    }
    for (const [s, copy] of twice.length > NEW_MAX ? [] : twice) {
      const theirs = this.engine.text(s.path);
      if (theirs === undefined || !await this.unite(s.path, theirs, rep, copy)) continue;
      copies.push(copy);
      again = true;
    }
    if (later.length) this.state.d.sent = later; else delete this.state.d.sent;
    await this.state.save();
    return again;
  }

  /** The file at `p` (text `mine`) is the vault's note there, not one made here: it was synced under another name, which is gone here
   *  too (or differs only in case: one file on some disks). Joined, the lines removed since would come back.
   *  It has all the text synced then: else it may be a new note, which took the name. -> the old name */
  private async sameNote(p: string, mine: string, tree: Tree, synced: Synced): Promise<string | undefined> {
    const doc = tree[p].doc!, names = new Set(this.state.d.log.filter((r) => this.docOf(r) === doc).map((r) => r[5]));
    for (const [old, sha] of Object.entries(synced)) {
      if (tree[old] || !names.has(old) || [...this.renamed].some(([to, from]) => from === old && to !== p)) continue;
      const was = this.engine.textAt(doc, sha), diff = was && diffWordsWithSpace(was, mine, { timeout: 1000 });
      if (!was || !diff || diff.some((d) => d.removed)) continue;
      if (old.toLowerCase() === p.toLowerCase() || !await this.files.stat(old)) return old;
    }
    return undefined;
  }

  /** Upload a big file as sealed chunks; returns its blob for the record. */
  /** Upload a big file as sealed chunks; returns its blob for the record. An upload cut off earlier
   *  (same size, mtime, chunk size and key) continues: posted chunks whose bytes are unchanged are kept. */
  private async uploadChunks(rel: string, raw: string, size: number, mtime: number, chunkSize: number): Promise<{ sha: string; blob: object }> {
    const count = Math.max(1, Math.ceil(size / chunkSize));
    const uploads = (this.state.d.uploads ??= {});
    const prev = uploads[rel];
    const same = prev && prev.size === size && prev.mtime === mtime && prev.chunkSize === chunkSize && prev.epoch === this.epoch;
    const up: Upload = same ? prev : { size, mtime, chunkSize, epoch: this.epoch, fileId: hexOf(crypto.getRandomValues(new Uint8Array(8))), ids: [], parts: [] };
    uploads[rel] = up;
    if (size >= BIG_FILE) {
      this.notify(up.ids.length ? `resuming the upload of ${rel} (${up.ids.length} of ${count} parts were sent before)`
        : `uploading ${rel} (${humanSize(size)}); big files take a while`);
    }
    const h = nobleSha256.create();
    let total = 0, i = 0;
    const ring = this.chunkKeys();
    for await (const part of this.files.readChunks(raw, chunkSize)) {
      if (i >= count) break;
      h.update(part);
      total += part.length;
      const digest = hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", part as Uint8Array<ArrayBuffer>)));
      if (up.parts[i] !== digest) { // not sent yet, or the bytes changed since: send (again) from here
        up.ids.length = up.parts.length = i;
        up.ids.push(await this.transport.send(KIND.chunk, await sealChunk(ring, up.fileId, i, count, part)));
        up.parts.push(digest);
        await this.state.save(); // a cut-off upload continues from here
      }
      i++;
    }
    if (i !== count || total !== size) {
      delete uploads[rel];
      throw new Error("changed while uploading; it is uploaded at the next sync");
    }
    return { sha: hexOf(h.digest()), blob: { file_id: up.fileId, chunks: up.ids.slice(0, count), chunk_size: chunkSize, inline: null } };
  }

  /** Upload every local change: as many records as needed (500 entries / 4 MiB each). */
  async push(rep: Report, chunkSize = DEFAULT_CHUNK): Promise<void> {
    if (this.readOnly) return; // a viewer: changes stay on this device (the core refuses them anyway)
    const synced = parse<Synced>(this.engine.synced());
    // Content the group already has as a plain file: a copy or rename re-uses its blob (notes do not).
    const tree = parse<Tree>(this.engine.tree());
    const known = new Set(Object.values(tree).filter((n) => !n.doc && n.sha !== "dir").map((n) => n.sha));
    const told = [...this.renamed];
    const { files, unreadable } = await this.scan(rep);
    const moves = this.findMoves(files, unreadable, synced, new Map(told));
    /** Changed files read and not posted yet. */
    let content = new Map<string, object>(), bytes = 0;
    const skip = (rel: string, why: string) => { rep.skipped.push(`${rel}: ${why}`); };
    const changed = [...files].filter(([rel, f]) => f.sha !== "dir" && synced[rel] !== f.sha).length;
    let done = 0;
    for (const [rel, { sha, st, raw }] of files) {
      if (sha === "dir" || synced[rel] === sha) continue;
      if (bytes >= BATCH) { // not the whole vault in memory (the first upload)
        await this.post(rep, files, unreadable, content, moves, false);
        content = new Map();
        bytes = 0;
      }
      const base = { sha, size: st!.size, mtime: st!.mtime / 1000 };
      await this.gate();
      this.progress("Uploading", done++, changed, rel);
      try {
        if (st!.size <= INLINE_MAX) {
          const data = await this.files.read(raw);
          if (hexOf(nobleSha256(data)) !== sha) { skip(rel, "changed while reading; it is uploaded at the next sync"); continue; }
          let text: string | null = null;
          if (isTextPath(rel)) {
            // ignoreBOM: keep a byte-order mark, so the text hashes to the file's sha everywhere.
            try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); } catch { /* not UTF-8: plain file */ }
          }
          content.set(rel, text !== null ? { ...base, text, from: moves.get(rel) } : { ...base, bytes: b64(data) });
          bytes += data.length;
        } else if (known.has(sha)) {
          content.set(rel, { ...base, bytes: "" }); // the group has this content: the core re-uses its blob
        } else {
          const up = await this.uploadChunks(rel, raw, st!.size, st!.mtime, chunkSize);
          if (up.sha !== sha) { skip(rel, "changed while uploading; it is uploaded at the next sync"); continue; }
          content.set(rel, { ...base, blob: up.blob });
        }
      } catch (e) {
        if (e instanceof OfflineError) throw e;
        skip(rel, (e as Error).message);
      }
    }
    await this.post(rep, files, unreadable, content, moves, true);
    const left = parse<Synced>(this.engine.synced());
    for (const [to, from] of told) {
      if (moves.get(to) === from && left[from]) continue; // its new name could not be read: next time
      if (this.renamed.get(to) === from) this.renamed.delete(to); // not one renamed meanwhile
    }
    delete this.state.d.uploads; // all posted: nothing to resume
    await this.state.save();
  }

  /** Notes renamed since the last sync: new path -> old path. As the host was told; else (renamed while Obsidian was closed)
   *  one note gone and one new note with the same text. */
  private findMoves(files: Map<string, Scanned>, unreadable: Set<string>, synced: Synced, told: Map<string, string>): Map<string, string> {
    const out = new Map<string, string>(), left = new Map<string, string[]>(), fresh = new Map<string, string[]>();
    const gone = new Set(Object.keys(synced).filter((p) => isTextPath(p) && synced[p] !== "dir" && !files.has(p) && !unreadable.has(p)));
    if (!gone.size) return out;
    const add = (m: Map<string, string[]>, sha: string, p: string) => m.set(sha, [...m.get(sha) ?? [], p]);
    for (const [p, f] of files) {
      if (synced[p] || !isTextPath(p) || f.sha === "dir") continue;
      const from = told.get(p);
      if (from && gone.delete(from)) out.set(p, from);
      else if (f.st?.size) add(fresh, f.sha, p); // empty notes are all alike
    }
    for (const p of gone) if (fresh.has(synced[p])) add(left, synced[p], p);
    for (const [sha, from] of left) if (from.length === 1 && fresh.get(sha)!.length === 1) out.set(fresh.get(sha)![0], from[0]);
    return out;
  }

  /** Post the changed files in `content`, in as many records as needed. What else changed is listed as it was at the last
   *  sync (new files: not at all), so nothing is sent for it. `last`: deletes go out too. Before that only the old name
   *  of a renamed note (`moves`) or of a file whose name changed case, which must go together with the new one. */
  private async post(rep: Report, files: Map<string, Scanned>, unreadable: Set<string>, content: Map<string, object>, moves: Map<string, string>, last: boolean): Promise<void> {
    const synced = parse<Synced>(this.engine.synced()), tree = parse<Tree>(this.engine.tree());
    const names = new Set([...content.keys()].map((p) => p.toLowerCase()));
    const leaving = new Set([...content.keys()].map((p) => moves.get(p))), waiting = new Set(moves.values()); // its new name could not be read: next time
    const disk: { [p: string]: object } = Object.fromEntries(content);
    for (const [rel, { sha }] of files) if (sha === "dir") disk[rel] = { sha, size: 0, mtime: 0, dir: true };
    for (const [rel, sha] of Object.entries(synced)) {
      if (disk[rel]) continue;
      const gone = !files.has(rel) && !unreadable.has(rel);
      if (!gone || !(leaving.has(rel) || (last && !waiting.has(rel)) || names.has(rel.toLowerCase()))) disk[rel] = { sha, size: 0, mtime: 0, keep: true };
    }
    let listing: string | undefined = JSON.stringify(disk);
    for (let first = true; ; first = false) {
      const plan = this.engine.planPush(listing, seed());
      listing = undefined; // the engine keeps it for the next records
      if (plan === undefined) break;
      if (!first) await this.gate(); // the files of the first one passed it just now
      const p = parse<{ done: [string, string | null][] }>(plan);
      const body = this.engine.sealRecord(Date.now() / 1000, seed());
      await this.saveEngine(); // the seq is used now (write-ahead), in the folder and with the profile
      if (this.vaultId) this.me.seqs?.set(this.vaultId, this.engine.sentSeq());
      const id = await this.transport.send(KIND.record, body);
      const sent = p.done.flatMap(([path, sha]): Sent[] => (!sha || sha === "dir" || !isTextPath(path) || synced[path] || tree[path]
        || (!moves.has(path) && Date.now() - (files.get(path)?.st?.mtime ?? 0) > NEW_MS) ? [] : [{ id, path, sha, from: moves.get(path) }]));
      if (sent.length) {
        this.state.d.sent = [...this.state.d.sent ?? [], ...sent];
        await this.state.save();
      }
      this.engine.pushed();
      await this.saveEngine();
      rep.pushed += p.done.length;
      rep.pushed_paths.push(...p.done.map((d) => d[0]));
    }
  }

  // ------------------------------------------------------------ materialize
  /** After a download that was killed: the files it did write count as synced, else they would go out as edits made here.
   *  Typed in since: counts too if the text is nearer to the new version than to the one before, and has all of
   *  it, and nothing it removed (else the file may never have been written, and the push would undo that change). */
  private async landed(): Promise<void> {
    const landing = this.state.d.landing;
    if (!landing) return;
    const synced = parse<Synced>(this.engine.synced()), tree = parse<Tree>(this.engine.tree());
    const typedOn = async (p: string, sha: string): Promise<boolean> => {
      const doc = tree[p]?.doc, text = (s: string) => (doc ? this.engine.textAt(doc, s) ?? undefined : undefined);
      const theirs = text(sha), old = [synced[p] ?? "", ...synced[p] ? [] : Object.values(synced)].map(text).find((t) => t !== undefined); // renamed too: synced under its old name
      if (theirs === undefined || old === undefined) return false; // a new note: joinNew sees to it
      const mine = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await this.files.read(p));
      const diff = (x: string, y: string) => diffWordsWithSpace(x, y, { timeout: 1000 });
      const news = diff(old, theirs), a = diff(theirs, mine), b = diff(old, mine);
      if (!news || !a || !b) return false; // too different to compare quickly
      const far = (ds: typeof a) => ds.reduce((n, d) => n + (d.added || d.removed ? d.value.length : 0), 0);
      return far(a) < far(b) && !a.some((d) => d.removed) && !news.some((d) => d.removed && d.value.trim() && mine.includes(d.value.trim()));
    };
    for (const [p, sha] of Object.entries(landing)) {
      const st = synced[p] === sha ? null : await this.files.stat(p);
      if (st?.type !== "file") continue;
      if (await this.hashFile(p).catch(() => "") === sha || (st.size <= INLINE_MAX && await typedOn(p, sha).catch(() => false))) synced[p] = sha;
    }
    this.engine.materialized(JSON.stringify(synced));
    await this.saveEngine();
    delete this.state.d.landing;
    await this.state.save();
  }

  private async payloadOf(msgId: number): Promise<Uint8Array> {
    let p = this.cache.get(msgId);
    if (!p) {
      p = this.engine.recordPayload(await this.transport.fetch(msgId));
      if (this.cached + p.length > BATCH) { this.cache.clear(); this.cached = 0; }
      this.cache.set(msgId, p);
      this.cached += p.length;
    }
    return p;
  }

  /** Write one file the core asked for: verified before it replaces anything; big files stream.
   *  `ready`: awaited right before the file is replaced (throws to leave it). */
  private async writeFile(path: string, sha: string, mtimeS: number, text: string | null, blob: Blob, ready = async () => {}): Promise<void> {
    let mtime = Math.round(mtimeS * 1000);
    const st = await this.files.stat(path);
    if (st && st.mtime === mtime) mtime += 1; // never keep the same (size, mtime) as the old version
    if (text !== null && text !== undefined) {
      const data = enc.encode(text);
      if (hexOf(nobleSha256(data)) !== sha) throw new Error("merged note does not match its hash");
      await ready();
      await this.files.write(path, data, mtime); // the writer's time, so the stat cache can trust it
      return;
    }
    if (blob.inline) {
      const [off, len] = blob.inline;
      const data = (await this.payloadOf(blob.payload_msg)).slice(off, off + len);
      if (hexOf(nobleSha256(data)) !== sha) throw new Error("content hash mismatch after decryption");
      await ready();
      await this.files.write(path, data, mtime);
      return;
    }
    const ids: number[] = blob.chunks ?? [];
    const size = ids.length * (blob.chunk_size ?? 0);
    if (size >= BIG_FILE) this.notify(`downloading ${path} (${humanSize(size)}); big files take a while and only appear when finished`);
    const h = nobleSha256.create();
    const wr = await this.files.writer(path);
    const ring = this.chunkKeys();
    try {
      for (const [i, mid] of ids.entries()) {
        const part = await openChunk(ring, blob.file_id, i, ids.length, await this.transport.fetch(mid));
        h.update(part);
        await wr.write(part);
      }
      if (hexOf(h.digest()) !== sha) throw new Error("content hash mismatch after decryption");
      await ready();
      await wr.finish(mtime);
    } catch (e) {
      await wr.abort();
      throw e;
    }
  }

  /** Remove now-empty parent folders, but never a synced empty folder. */
  private async pruneEmpty(dir: string, tree: { [p: string]: { sha: string } }): Promise<void> {
    while (dir && !tree[dir] && await this.files.rmdirIfEmpty(dir)) dir = parentOf(dir);
  }

  /** Write the tree into the folder, never overwriting local edits that are not uploaded yet. */
  async materialize(rep: Report): Promise<void> {
    const { files, unreadable } = await this.scan(rep);
    const shas: { [p: string]: string } = {};
    for (const [p, { sha }] of files) shas[p] = sha;
    const before = parse<Synced>(this.engine.synced());
    // Unreadable files count as unchanged for planning; any op on them is dropped below.
    for (const p of unreadable) if (before[p]) shas[p] = before[p];
    const tree = parse<Tree>(this.engine.tree());
    const plan = parse<{ synced: Synced; ops: Op[] }>(this.engine.planMaterialize(JSON.stringify(shas)));
    const synced = plan.synced;
    const onDisk = (p: string) => files.get(p)?.raw ?? p; // the file's own name (Unicode form) if it exists
    const undo = (p: string) => { if (before[p] === undefined) delete synced[p]; else synced[p] = before[p]; };
    // The person may have typed in a file since the scan (a long download): theirs stays, and the next sync merges.
    const unchanged = async (p: string) => {
      await this.beforeWrite(onDisk(p));
      const was = files.get(p), st = await this.files.stat(onDisk(p));
      if (st?.type !== "file" || (st.size === was?.st?.size && st.mtime === was.st.mtime)) return;
      if (!was || await this.hashFile(was.raw) !== was.sha) throw new ChangedHere(); // saved again as it was: fine
    };
    let offline: OfflineError | null = null, cut: Error | null = null;
    const remove = async (p: string) => {
      await unchanged(p);
      if (await this.files.stat(onDisk(p))) await this.files.remove(onDisk(p)); // already gone: fine
      delete this.state.d.stat[p];
      rep.deleted.push(p);
      await this.pruneEmpty(parentOf(onDisk(p)), tree);
    };
    // only the case of a name changed (the core says delete and write): rename the file, so an open note stays open
    const recased = new Set<Op>();
    for (const w of plan.ops) {
      const from = w.op !== "write" || files.has(w.path) ? undefined : plan.ops.find((d) => d.op === "delete" && d.path.toLowerCase() === w.path.toLowerCase());
      if (!from) continue;
      from.op = "move"; from.from = from.path; from.path = w.path;
      recased.add(from);
    }
    const total = plan.ops.filter((op) => op.op !== "move" && !this.ignores(op.path) && !unreadable.has(op.path)).length;
    const writes = plan.ops.filter((op) => op.op === "write" && !this.ignores(op.path));
    if (writes.length) {
      this.state.d.landing = Object.fromEntries(writes.map((op) => [op.path, op.sha]));
      await this.state.save();
    }
    const kept = new Set<string>(); // new names of notes that could not be renamed now: the next sync does it
    let done = 0;
    for (const op of plan.ops) {
      if (!cut) try { await this.gate(); } catch (e) { cut = e as Error; } // stopped, or a person's action first: save what is done, as offline
      if (offline || cut || kept.has(op.path)) { undo(op.path); if (op.from) undo(op.from); continue; } // not done: stays as it was, for the next pull
      if (op.op === "move") {
        const from = op.from!, to = op.path;
        if (unreadable.has(from)) { // stays; the note comes down under its new name
          if (!this.ignores(from)) rep.skipped.push(`${from}: could not read your copy; left alone`);
          undo(from);
          continue;
        }
        try {
          if (this.ignores(to)) { await remove(from); continue; }
          await this.beforeWrite(to);
          await unchanged(from);
          const was = files.get(from)!;
          const there = await this.files.stat(to); // another case of the name may be the same file
          if ((there && !(recased.has(op) && there.size === was.st?.size && there.mtime === was.st.mtime)) || !await this.files.stat(was.raw)) throw new ChangedHere();
          await this.files.move(was.raw, to);
          const st = await this.files.stat(to);
          files.delete(from);
          files.set(to, { sha: was.sha, st, raw: to });
          delete this.state.d.stat[from];
          if (st) this.state.d.stat[to] = [was.sha, st.size, st.mtime, Date.now()];
          delete before[from];
          before[to] = was.sha; // its new text, if any, is still to come: not a new file here
          rep.renamed.push([from, to]);
          await this.pruneEmpty(parentOf(was.raw), tree);
        } catch (e) {
          if (recased.has(op) && !(e instanceof ChangedHere) && await remove(from).then(() => true, () => false)) continue; // the write follows
          undo(from);
          kept.add(to);
          if (!(e instanceof ChangedHere)) rep.problems.push(`${from}: could not rename to ${to}: ${(e as Error).message}`);
        }
        continue;
      }
      if (this.ignores(op.path)) { undo(op.path); continue; } // ignored here: this device keeps its own (say the tgsync plugin)
      if (unreadable.has(op.path)) { // never write over (or delete) a file we could not read
        rep.skipped.push(`${op.path}: could not read your copy; left alone`);
        undo(op.path);
        continue;
      }
      this.progress("Downloading", done++, total, op.path);
      try {
        if (op.op === "write" && files.get(op.path)?.sha === op.sha) continue; // renamed just now, same text
        if (op.op === "write") {
          await this.writeFile(onDisk(op.path), op.sha, op.mtime, op.text, op.blob, () => unchanged(op.path));
          const st = await this.files.stat(onDisk(op.path));
          if (st) this.state.d.stat[op.path] = [op.sha, st.size, st.mtime, Date.now()];
          rep.written.push(op.path);
        } else if (op.op === "delete") {
          await remove(op.path);
        } else if (op.op === "mkdir") {
          await this.beforeWrite(op.path);
          await this.files.mkdir(op.path);
          rep.written.push(op.path + "/");
        } else if (op.op === "rmdir") {
          await this.beforeWrite(onDisk(op.path));
          if (await this.files.rmdirIfEmpty(onDisk(op.path))) {
            rep.deleted.push(op.path + "/");
            await this.pruneEmpty(parentOf(onDisk(op.path)), tree);
          }
        }
      } catch (e) {
        undo(op.path);
        if (e instanceof ChangedHere) continue;
        if (e instanceof OfflineError) { offline = e; continue; }
        rep.problems.push(`${op.path}: could not ${op.op}: ${(e as Error).message}`);
      }
    }
    for (const [p, n] of Object.entries(tree)) {
      const mine = shas[p];
      if (n.sha !== "dir" && mine !== undefined && mine !== n.sha && mine !== before[p] && before[p] !== n.sha) {
        rep.skipped.push(`${p}: you changed it and so did someone else; ${this.readOnly ? "you are a viewer, so your change stays on this device only" : "the next sync keeps both versions"}`);
      }
    }
    for (const [p, last] of Object.entries(before)) {
      if (!tree[p] && last !== "dir" && shas[p] !== undefined && shas[p] !== last) {
        rep.skipped.push(`${p}: deleted by someone else, but you changed it; kept ${this.readOnly ? "on this device only (you are a viewer)" : "(the next sync shares it again)"}`);
      }
    }
    if (plan.ops.length || !this.engine.active() || JSON.stringify(synced) !== JSON.stringify(before)) { // else nothing to save
      this.engine.materialized(JSON.stringify(synced));
      await this.saveEngine();
    }
    // A note made here meanwhile keeps theirs from coming down: the next push joins the two.
    delete this.state.d.landing;
    if (!cut && !offline) this.state.d.arrived = this.state.d.arrived?.filter((p) => tree[p] && synced[p] === undefined && !this.ignores(p));
    await this.state.save();
    if (cut) throw cut;
    if (offline) throw offline; // what was written is saved; the next pull does the rest
  }

  // ---------------------------------------------------- the user's commands
  private checkMember(): void {
    if (this.removed) throw new VaultError(REMOVED_MSG);
    if (!this.hasKeys) throw new VaultError("no vault keys; are you a member?");
  }

  /** Download and apply others' changes; uploads nothing. */
  pullChanges(rep = newReport()): Promise<Report> {
    return this.exclusive(async () => {
      await this.pull(rep);
      this.checkMember();
      await this.landed();
      await this.materialize(rep);
      return rep;
    });
  }

  /** Upload your changes; never touches your files. */
  pushChanges(chunkSize = DEFAULT_CHUNK, rep = newReport()): Promise<Report> {
    return this.exclusive(async () => {
      await this.pull(rep); // log only: needed to know the vault state
      this.checkMember();
      await this.landed();
      const copies: string[] = [];
      await this.settleSent(rep, copies); // of a push that was cut off
      await this.joinNew(rep);
      for (let round = 0; ; round++) {
        const before = rep.pushed;
        await this.push(rep, chunkSize);
        if (rep.pushed === before) break;
        await this.pull(rep);
        if (round === 3 || !await this.settleSent(rep, copies)) break;
      }
      rep.pushed_paths = [...new Set(rep.pushed_paths)].filter((p) => !copies.includes(p));
      return rep;
    });
  }

  /** Read what others posted (like `git fetch`); touches no files. */
  fetchChanges(): Promise<Report> {
    return this.exclusive(async () => {
      const rep = await this.pull();
      this.checkMember();
      return rep;
    });
  }

  /** Others' changes that are not in your folder yet; `also_local`: you changed that file too. */
  async incoming(): Promise<Incoming[]> {
    const synced = parse<Synced>(this.engine.synced());
    const tree = parse<Tree>(this.engine.tree());
    const local = new Set((await this.pendingChanges()).map((c) => c.path));
    const names = this.memberNames();
    const who = (path: string) => {
      const row = [...this.state.d.log].reverse().find((r) => r[5] === path || r[6] === path);
      return row ? names.get(row[3]) ?? row[3].slice(0, 8) : "?";
    };
    const out: Incoming[] = [];
    for (const path of Object.keys(tree).sort()) {
      const sha = tree[path].sha;
      if ((synced[path] ?? null) !== sha) out.push({ op: sha === "dir" ? "mkdir" : "put", path, who: who(path), also_local: local.has(path) });
    }
    for (const path of Object.keys(synced).sort()) {
      if (!tree[path]) out.push({ op: synced[path] === "dir" ? "rmdir" : "delete", path, who: who(path), also_local: local.has(path) });
    }
    return out;
  }

  /** Every path in the vault, as of the last fetch. */
  /** Every file in the vault (no folders). */
  paths(): string[] { return Object.entries(parse<Tree>(this.engine.tree())).filter(([, n]) => n.sha !== "dir").map(([p]) => p); }

  async status() {
    const rep = newReport();
    const changes = await this.pendingChanges(rep);
    await this.state.save();
    return {
      vault_id: this.vaultId,
      epoch: this.epoch,
      fingerprint: this.fingerprint(),
      members: this.members.map((m) => [m.name, m.recipient] as [string, string]),
      tracked: Object.keys(parse<Tree>(this.engine.tree())).length,
      pending: changes.map((c) => [c.op, c.path] as [string, string]),
      skipped: rep.skipped,
      problems: this.state.d.problems.slice(-10),
      cursor: this.engine.cursor(),
    };
  }

  /** The note (its doc id, kept over a rename) that log entry `r` uploaded; undefined: not a note. */
  private docOf(r: LogRow): string | undefined { return this.state.d.versions[`${r[0]}.${r[1]}`]?.[0]; }

  /** The note at `path` now, or the last one there. */
  private docAt(path: string): string | null | undefined {
    const n = parse<Tree>(this.engine.tree())[path];
    if (n) return n.doc;
    const r = this.state.d.log.filter((x) => x[5] === path && x[4] === "put").sort((a, b) => b[0] - a[0] || b[1] - a[1])[0];
    return r && this.docOf(r);
  }

  /** Who changed what, newest first (local copy of the log; works offline). `path`: a folder, or a file (a note: under its
   *  earlier names too); `now`: the name the note has now, if another. `skip`: leave out these ops;
   *  `by`: only this member's (id). Both before `limit`. `gap` (seconds; 0: no): uploads of one file by one member, each
   *  within `gap` of the one before and nothing else done to the file between, are one entry: the newest, with the oldest's `first`. */
  async log(path?: string, limit = 50, skip: string[] = [], by = "", gap = 0) {
    const names = this.memberNames();
    const first = new Map<LogRow, LogRow>(), inner = new Set<LogRow>(), last = new Map<string, LogRow>();
    if (gap) for (const r of [...this.state.d.log].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      const p = last.get(r[5]);
      if (p && p[4] === "put" && r[4] === "put" && p[3] === r[3] && r[2] - p[2] <= gap) { first.set(r, first.get(p) ?? p); inner.add(p); }
      last.set(r[5], r);
    }
    let rows = this.state.d.log.filter((r) => !inner.has(r) && !skip.includes(r[4]) && (!by || r[3] === by));
    if (path) {
      const dir = path.replace(/\/+$/, "") + "/";
      const doc = this.docAt(path);
      rows = rows.filter((r) => r[5] === path || r[6] === path || r[5].startsWith(dir) || (doc && this.docOf(r) === doc));
    }
    const at = new Map(Object.entries(parse<Tree>(this.engine.tree())).flatMap(([p, n]) => (n.doc ? [[n.doc, p] as const] : [])));
    return [...rows].sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, limit)
      .map((r) => {
        const [msg, i, ts, a, op, p, other] = r, f = first.get(r) ?? r, now = at.get(this.docOf(r) ?? "");
        return { rev: `${msg}.${i}`, first: `${f[0]}.${f[1]}`, ts, who: names.get(a) ?? a.slice(0, 8), by: a, op, path: p, copy: other, ...(now && now !== p ? { now } : {}) };
      });
  }

  /** Files deleted and not back since, newest first, each with its last uploaded version
   *  (`rev`, for restoreVersion()) and the log entry of the delete (`del`, see log()). A renamed file shows here
   *  under its old name. `prefix` (a folder or file) and `by` (a member id): only those, before `limit`. */
  async deleted(limit = 200, prefix = "", by = "") {
    const dir = prefix.replace(/\/+$/, ""), under = (p: string) => !dir || p === dir || p.startsWith(dir + "/");
    const names = this.memberNames();
    const tree = parse<Tree>(this.engine.tree());
    const del = new Map<string, LogRow>(), put = new Map<string, LogRow>();
    for (const r of [...this.state.d.log].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      if (r[4] === "delete") del.set(r[5], r);
      else if (r[4] === "put") put.set(r[5], r);
    }
    return [...del].filter(([p, r]) => !tree[p] && put.has(p) && under(p) && (!by || r[3] === by))
      .sort(([, a], [, b]) => b[0] - a[0] || b[1] - a[1]).slice(0, limit)
      .map(([p, [msg, i, ts, a]]) => { const v = put.get(p)!; return { path: p, ts, who: names.get(a) ?? a.slice(0, 8), by: a, rev: `${v[0]}.${v[1]}`, del: `${msg}.${i}` }; });
  }

  /** Uploaded versions of a file (a note: under its earlier names too), newest first. Each one can come back with restoreVersion(). */
  async versions(path: string, limit = 20) {
    const names = this.memberNames(), doc = this.docAt(path);
    return this.state.d.log.filter((r) => r[4] === "put" && (r[5] === path || (doc && this.docOf(r) === doc)))
      .sort((a, b) => b[0] - a[0] || b[1] - a[1]).slice(0, limit)
      .map(([msg, i, ts, a]) => ({ rev: `${msg}.${i}`, ts, who: names.get(a) ?? a.slice(0, 8) }));
  }

  /** The version of `path` uploaded before log entry `rev`: of the same note if there is one (it may have had another name). */
  before(path: string, rev: string): string | null {
    const [m, i] = rev.split(".").map(Number), doc = this.state.d.versions[rev]?.[0];
    const old = this.state.d.log.filter((r) => r[4] === "put" && (r[0] < m || (r[0] === m && r[1] < i))).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
    const r = (doc && old.find((x) => this.docOf(x) === doc)) || old.find((x) => x[5] === path);
    return r ? `${r[0]}.${r[1]}` : null;
  }

  /** Where version `rev` of `path` is: a note's text, or the uploaded file to download. */
  private async findVersion(path: string, rev: string): Promise<{ text: string } | { sha: string; blob: Blob }> {
    const m = /^(\d+)\.(\d+)$/.exec(rev);
    const row = m && this.state.d.log.find((r) => r[0] === +m[1] && r[1] === +m[2] && r[4] === "put");
    const doc = row && this.docOf(row); // under another name: only a version of a note that was at `path`
    if (!row || (row[5] !== path && !(doc && this.state.d.log.some((r) => r[5] === path && this.docOf(r) === doc)))) throw new VaultError(`${rev} is not a version of ${path}`);
    const ver = this.state.d.versions[rev];
    if (ver) {
      const text = this.engine.textAt(ver[0], ver[1]);
      if (text === undefined || text === null) throw new VaultError(`${rev}: that version of the note is not available`);
      return { text };
    }
    const entry = parse<{ entries: { op: string; sha: string; blob: Omit<Blob, "payload_msg"> }[] }>(this.engine.openRecord(await this.transport.fetch(row[0]))).entries[row[1]];
    if (entry.op === "text") { // a note edit carries Loro operations, not the file: needs its saved version
      throw new VaultError(`${rev}: that version of the note is not available here (it was merged before this folder kept versions)`);
    }
    return { sha: entry.sha, blob: { payload_msg: row[0], ...entry.blob } };
  }

  /** A person chose what `paths` are now: count them as made from the vault's newest versions, even if those were not
   *  downloaded here yet. Else the next push would take the choice for an edit of an older version. */
  private async onNewest(paths: string[]): Promise<void> {
    const mine = paths.filter((p) => !this.ignores(p));
    if (!mine.length) return;
    const synced = parse<Synced>(this.engine.synced()), tree = parse<Tree>(this.engine.tree());
    for (const p of mine) if (tree[p]) synced[p] = tree[p].sha; else delete synced[p];
    this.engine.materialized(JSON.stringify(synced));
    await this.saveEngine();
  }

  private async putVersion(path: string, v: { text: string } | { sha: string; blob: Blob }): Promise<void> {
    if ("text" in v) await this.files.write(path, enc.encode(v.text), Date.now());
    else await this.writeFile(path, v.sha, Date.now() / 1000, null, v.blob);
  }

  /** Version `rev` of `path` as text, to compare with the current one; null if it is not a small text file. */
  versionText(path: string, rev: string): Promise<string | null> {
    return this.exclusive(async () => {
      const v = await this.findVersion(path, rev);
      if ("text" in v) return v.text;
      if (!v.blob.inline) return null;
      const [off, len] = v.blob.inline;
      const data = (await this.payloadOf(v.blob.payload_msg)).slice(off, off + len);
      if (hexOf(nobleSha256(data)) !== v.sha) throw new Error("content hash mismatch after decryption");
      try { return new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return null; }
    });
  }

  /** Put an older version of `path` into the folder (the next push shares it). */
  restoreVersion(path: string, rev: string): Promise<void> {
    return this.exclusive(async () => {
      this.checkMember();
      const st = await this.files.stat(path);
      const synced = parse<Synced>(this.engine.synced());
      if (st?.type === "file" && await this.hashFile(path) !== synced[path]) {
        throw new VaultError(`${path} has changes not uploaded yet; sync first so they stay in the history`);
      }
      await this.putVersion(path, await this.findVersion(path, rev));
      await this.onNewest([path]);
    });
  }

  /** Put `prefix` (a folder or file; "" = the whole vault) back as it was right after log entry `rev`
   *  (see log()): files changed since get that version back, files made since are removed. Nothing
   *  leaves the history; the next push shares it. `dry`: only say what would change. */
  restoreTo(prefix: string, rev: string, dry = false) {
    return this.exclusive(async () => {
      this.checkMember();
      const m = /^(\d+)\.(\d+)$/.exec(rev);
      if (!m) throw new VaultError(`${rev} is not a point in the history`);
      const dir = prefix.replace(/\/+$/, "");
      const under = (p: string) => !dir || p === dir || p.startsWith(dir + "/");
      if (!dry && (await this.pendingChanges()).some((c) => under(c.path))) {
        throw new VaultError("there are changes not uploaded yet; sync first so they stay in the history");
      }
      // per path: the version it had then and has now (null: no file); conflict copies count as made at their entry
      const then = new Map<string, string | null>(), now = new Map<string, string | null>();
      const rows = [...this.state.d.log].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const doc = parse<Tree>(this.engine.tree())[dir]?.doc; // one note: what it was under an earlier name counts for it
      for (const r of rows) {
        const [msg, i, , , op, was, copy] = r, path = doc && this.docOf(r) === doc ? dir : was;
        const early = msg < +m[1] || (msg === +m[1] && i <= +m[2]);
        const [p, has] = op === "conflict" ? [copy, "copy"] : op === "put" ? [path, `${msg}.${i}`] : op === "delete" ? [path, null] : [null, null];
        if (!p || !under(p)) continue;
        now.set(p, has);
        if (early) then.set(p, has);
        else if (!then.has(p)) then.set(p, null);
      }
      const changes = [...then].filter(([p, r]) => r !== "copy" && now.get(p) !== r);
      const out = { restored: changes.filter(([, r]) => r).map(([p]) => p), removed: changes.filter(([, r]) => !r).map(([p]) => p), failed: [] as string[] };
      if (dry) return out;
      const tree = parse<Tree>(this.engine.tree());
      const settled: string[] = [];
      try {
        for (const [p, r] of changes) {
          try {
            if (r) await this.putVersion(p, await this.findVersion(p, r));
            else if (await this.files.stat(p)) { await this.files.remove(p); await this.pruneEmpty(parentOf(p), tree); }
            settled.push(p);
          } catch (e) {
            if (!(e instanceof VaultError)) throw e;
            out.failed.push(`${p}: ${e.message}`);
          }
        }
      } finally { await this.onNewest(settled); }
      return out;
    });
  }

  /** Take back what member `author` changed since `since` (seconds; 0: ever). Notes: each of their edits
   *  is taken back and what others wrote stays; notes they deleted come back. Other files: back to how
   *  they were before them, unless someone changed them after (`kept`). Files they made go. Nothing leaves
   *  the history; the next push shares it. `dry`: only say what would change. `only`: just these paths.
   *  `files`: what is undone, newest first: what they did to each file (`did`) and when (`ts`, seconds). */
  undoAuthor(author: string, since = 0, dry = false, only: string[] | null = null) {
    return this.exclusive(async () => {
      this.checkMember();
      const rows = [...this.state.d.log].filter((r) => r[4] === "put" || r[4] === "delete")
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const byPath = new Map<string, LogRow[]>();
      for (const r of rows) byPath.set(r[5], [...byPath.get(r[5]) ?? [], r]);
      const theirs = (r: LogRow) => r[3] === author && r[2] >= since;
      const rev = (r: LogRow) => `${r[0]}.${r[1]}`;
      const out = { restored: [] as string[], removed: [] as string[], kept: [] as string[], failed: [] as string[],
        files: [] as { path: string; did: "added" | "changed" | "deleted"; ts: number }[] };
      const todo: [string, () => Promise<void>][] = [];
      const info = new Map<string, { did: "added" | "changed" | "deleted"; ts: number }>();
      for (const [p, rs] of byPath) {
        if (!rs.some(theirs) || (only && !only.includes(p))) continue;
        const mine = rs.filter(theirs), lastMine = mine[mine.length - 1];
        info.set(p, { did: theirs(rs[0]) ? "added" : lastMine[4] === "delete" ? "deleted" : "changed", ts: lastMine[2] });
        const before = (i: number) => (i > 0 && rs[i - 1][4] === "put" ? rs[i - 1] : null); // the version before row i
        const last = rs[rs.length - 1];
        const lastPut = rs.findLast((r) => r[4] === "put");
        if (last[4] === "delete" && !theirs(last)) continue; // someone else deleted it since: leave it
        if (isTextPath(p) && lastPut && this.state.d.versions[rev(lastPut)]) {
          const doc = this.state.d.versions[rev(lastPut)][0];
          const afters: string[] = [], befores: string[] = [];
          let ok = true;
          for (let i = rs.length - 1; i >= 0; i--) {
            if (!theirs(rs[i]) || rs[i][4] !== "put") continue;
            const a = this.state.d.versions[rev(rs[i])], b = before(i), bv = b && this.state.d.versions[rev(b)];
            const bt = !b ? "" : bv && bv[0] === doc ? this.engine.textAt(bv[0], bv[1]) : null;
            if (!a || a[0] !== doc || bt === null || bt === undefined) { ok = false; break; }
            afters.push(a[1]);
            befores.push(bt);
          }
          const text = ok ? this.engine.undoEdits(doc, afters, befores) : undefined;
          if (text === undefined || text === null) { out.failed.push(`${p}: an older version of the note is no longer kept`); continue; }
          const made = theirs(rs[0]); // they made the note: gone if nothing of anyone else's is left
          if (made && !text.trim()) { out.removed.push(p); todo.push([p, async () => { if (await this.files.stat(p)) await this.files.remove(p); }]); continue; }
          out.restored.push(p);
          todo.push([p, () => this.putVersion(p, { text })]);
          continue;
        }
        if (!theirs(last)) { out.kept.push(p); continue; }
        let i = rs.length - 1;
        while (i > 0 && theirs(rs[i - 1])) i--; // their changes at the end, in a row
        const b = before(i);
        if (b) { out.restored.push(p); todo.push([p, async () => this.putVersion(p, await this.findVersion(p, rev(b)))]); }
        else if (last[4] === "put") { out.removed.push(p); todo.push([p, async () => { if (await this.files.stat(p)) await this.files.remove(p); }]); }
      }
      out.files = [...out.restored, ...out.removed].map((path) => ({ path, ...info.get(path)! })).sort((a, b) => b.ts - a.ts);
      if (dry) return out;
      const touched = new Set(todo.map(([p]) => p));
      if ((await this.pendingChanges()).some((c) => touched.has(c.path))) {
        throw new VaultError("there are changes not uploaded yet; sync first so they stay in the history");
      }
      const tree = parse<Tree>(this.engine.tree()), settled: string[] = [];
      try {
        for (const [p, run] of todo) {
          try {
            await run();
            settled.push(p);
            if (out.removed.includes(p)) await this.pruneEmpty(parentOf(p), tree);
          } catch (e) {
            if (!(e instanceof VaultError)) throw e;
            out.restored = out.restored.filter((x) => x !== p);
            out.removed = out.removed.filter((x) => x !== p);
            out.failed.push(`${p}: ${e.message}`);
          }
        }
      } finally { await this.onNewest(settled); }
      return out;
    });
  }

  /** Names by member id: members now, and people who were members (their last name in the vault). */
  private memberNames(): Map<string, string> {
    const past = Object.entries(parse<Record<string, string>>(this.engine.pastNames())).filter(([, n]) => n);
    return new Map([...past, ...this.members.map((m): [string, string] => [m.id!, m.name || m.recipient.slice(0, 12)])]);
  }

  // ------------------------------------------------------------------ members (admins only)
  private postDescriptor(make: () => Uint8Array): Promise<void> {
    return this.exclusive(() => this.postDescriptorNow(make));
  }

  private async postDescriptorNow(make: () => Uint8Array): Promise<void> {
    await this.pull();
    this.checkMember();
    const id = await this.transport.send(KIND.descriptor, make());
    const rep = await this.pull();
    // Only our own message matters here; others' problems in the same pull are not about this change.
    const ours = rep.problems.filter((p) => p.startsWith(`msg ${id}:`));
    if (ours.length) throw new VaultError(`the change was not accepted: ${ours.join("; ")}`);
  }

  addMember(recipient: string, name = "", signer: string | null = null): Promise<void> {
    return this.postDescriptor(() => this.engine.addMember(recipient, name, signer ?? undefined, now(), seed()));
  }

  /** -> the request's message id. */
  static postJoinRequest(transport: Transport, me: Identity, vaultId: string, name: string): Promise<number> {
    return transport.send(KIND.join, w.encodeJoinRequest(vaultId, me.recipient, name, w.signerOf(Vault.signing(me))));
  }

  /** Does the join request `msgId` still wait? Not if it is gone from the group, or a later member list had us
   *  in it (let in, then removed before this device saw it): then only a new request helps. */
  static async stillAsking(transport: Transport, me: Identity, vaultId: string, msgId: number): Promise<boolean> {
    let there = false;
    for await (const m of transport.iterAfter(msgId - 1)) {
      if (!there && m.id !== msgId) return false;
      there = true;
      if (m.kind !== KIND.descriptor) continue;
      try {
        const d = parse<{ vault_id?: string; members?: { id?: string }[] }>(dec.decode(await bodyOf(transport, m)));
        if (d.vault_id === vaultId && d.members?.some((x) => x.id === me.id)) return false;
      } catch (e) { if (e instanceof OfflineError) throw e; } // else junk
    }
    return there;
  }

  /** Join requests for this vault from people who are not members yet (latest per key). */
  pendingRequests(): Promise<JoinRequest[]> {
    return this.exclusive(() => this.pendingRequestsNow());
  }

  private async pendingRequestsNow(): Promise<JoinRequest[]> {
    await this.pull();
    const have = new Set(this.members.map((m) => m.recipient));
    const open = (r: JoinRequest) => !have.has(r.recipient) && r.msgId > this.engine.lastListed(r.recipient);
    const seen = this.state.d.requests ??= { to: 0, found: [] };
    let read = 0;
    for await (const m of this.transport.iterAfter(seen.to)) {
      if (m.kind === KIND.join) {
        if (++read % 10 === 0) await this.state.save(); // cut off (a phone stops the app): goes on from here
        let r: Joining | null = null;
        try { r = parse<Joining>(w.decodeJoinRequest(await bodyOf(this.transport, m))); } catch (e) {
          if (e instanceof OfflineError) throw e; // not "no requests"; read again from here next time
        }
        if (r && r.vault_id === this.vaultId) {
          // Requests are not authenticated: anyone could post one with someone else's key and their own
          // signing key. Two requests for one key with different signing keys: accept neither.
          const prev = seen.found.find((x) => x.recipient === r.recipient), live = prev && open(prev) ? prev : null;
          const conflict = !!live && (live.conflict || (live.signer ?? null) !== (r.signer ?? null));
          seen.found = [...seen.found.filter((x) => x !== prev), { vaultId: r.vault_id, recipient: r.recipient, name: r.name, msgId: m.id, signer: r.signer, conflict, fromMe: !!m.mine }];
        }
      }
      seen.to = m.id;
    }
    seen.found = seen.found.filter(open); // dealt with: never open again
    await this.state.save();
    return [...seen.found].sort((a, b) => a.msgId - b.msgId);
  }

  /** Let in someone who asked to join, with a role (typing their code is the confirmation). */
  acceptRequest(req: JoinRequest, role: Role = "editor", name?: string): Promise<void> {
    if (req.conflict) {
      return Promise.reject(new VaultError("this person's join request was posted twice with different signing keys, so one of them is not theirs; " +
        "nothing was accepted. Ask them to make a new tgsync profile (`--profile NEW`) and ask to join again"));
    }
    return this.postDescriptor(() => this.engine.addMemberAs(req.recipient, name || req.name, req.signer ?? undefined, role, now(), seed()));
  }

  /** Remove by name, member id or key; rotates the vault key. */
  removeMember(target: string): Promise<void> {
    return this.postDescriptor(() => this.engine.removeMember(target, now(), seed()));
  }

  /** Give a member (name, member id or key) a role. Owners: any role; admins: editor or viewer for
   *  editors and viewers, and a lower role for themselves. The last owner is refused. */
  setRole(target: string, role: Role): Promise<void> {
    return this.postDescriptor(() => this.engine.setRole(target, role, now(), seed()));
  }
}

export function humanSize(n: number): string {
  let x = n;
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (x < 1024 || unit === "GB") return unit === "B" ? `${x.toFixed(0)} ${unit}` : `${x.toFixed(1)} ${unit}`;
    x /= 1024;
  }
  return `${n} B`;
}

export { INTERNAL_DIR, TMP_SUFFIX };
