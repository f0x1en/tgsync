// SPDX-License-Identifier: AGPL-3.0-or-later
// Phones (Android, iOS), and desktop too (src/desktop.ts): no Node files. Vault files through Obsidian's adapter, keys in the app's
// localStorage (this device only, never in the vault), Telegram over WebSocket (as web.telegram.org).
import { WebCryptoProvider, WebPlatform, WebSocketTransport } from "@mtcute/web";
import { SIMD_AVAILABLE, initSync } from "@mtcute/wasm";
import { sha256 } from "@noble/hashes/sha2.js";
import wasmSimd from "@mtcute/wasm/mtcute-simd.wasm";
import wasmPlain from "@mtcute/wasm/mtcute.wasm";
import type { App, DataAdapter, SecretStorage } from "obsidian";
import type { Files, Stat, Writer } from "../host/src/files.ts";
import { TMP_SUFFIX } from "../host/src/paths.ts";
import { LockBusy, type Platform, type Store } from "../host/src/platform.ts";

const buf = (d: Uint8Array): ArrayBuffer => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;
/** A new version of a file, complete, while the old one makes way for it (AdapterFiles.replace). */
const DONE = ".done" + TMP_SUFFIX;
const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** The vault through Obsidian's DataAdapter (paths are vault-relative with "/", as in Files). */
export class AdapterFiles implements Files {
  /** Files being replaced now. */
  private busy = new Map<string, Promise<void>>();
  constructor(private a: DataAdapter) {}

  async list(dir: string) {
    const r = await this.a.list(dir || "/"), files = new Set(r.files.map(nameOf));
    for (const f of [...files]) {
      if (!f.endsWith(DONE)) continue;
      const name = f.slice(0, -DONE.length), path = dir ? `${dir}/${name}` : name;
      if (this.busy.has(path)) continue;
      files.delete(f);
      await this.finish(path);
      files.add(name);
    }
    return { files: [...files], dirs: r.folders.map(nameOf) };
  }

  /** Obsidian was killed during a replace: the new version takes its place now, if the old one is gone or half
   *  written over (then it is the start of the new one). Else the old one still counts. */
  private async finish(path: string): Promise<void> {
    if (this.busy.has(path)) return this.busy.get(path);
    const done = path + DONE;
    if (!(await this.a.exists(done))) return;
    if (!(await this.a.exists(path))) return this.a.rename(done, path);
    const now = new Uint8Array(await this.a.readBinary(path)), next = await this.a.readBinary(done), all = new Uint8Array(next);
    if (now.length < all.length && now.every((b, i) => b === all[i])) await this.a.writeBinary(path, next);
    await this.a.remove(done);
  }

  async stat(path: string): Promise<Stat | null> {
    const look = () => this.a.stat(path).catch(() => null);
    const s = await look() ?? (await this.finish(path), await look());
    return s && { type: s.type === "folder" ? "dir" : "file", size: s.size, mtime: s.mtime };
  }

  async read(path: string): Promise<Uint8Array> {
    const get = async () => new Uint8Array(await this.a.readBinary(path));
    return get().catch(async () => { await this.finish(path); return get(); });
  }

  // shortcut: the adapter has no ranged read, so a file is read whole once; fine for notes and photos,
  // upgrade if phones must sync files bigger than their memory.
  async *readChunks(path: string, size: number): AsyncIterable<Uint8Array> {
    const all = await this.read(path);
    for (let i = 0; i < all.length; i += size) yield all.subarray(i, i + size);
  }

  private async parent(path: string): Promise<void> {
    const d = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    if (d && !(await this.a.exists(d))) await this.a.mkdir(d);
  }

  /** The adapter's rename does not replace an existing file. The new version is marked as complete first, so if
   *  Obsidian is killed in between, the next look finds it. A file Obsidian shows is written over in place: if it
   *  went away, even for a moment, Obsidian would close the open note. */
  private replace(tmp: string, path: string, mtime?: number): Promise<void> {
    const run = (async () => {
      if (!(await this.a.exists(path))) return this.a.rename(tmp, path);
      const done = path + DONE;
      if (await this.a.exists(done)) await this.a.remove(done);
      await this.a.rename(tmp, done);
      if (/(^|\/)\./.test(path)) { // hidden from Obsidian (our state, settings)
        await this.a.remove(path);
        return this.a.rename(done, path);
      }
      await this.a.writeBinary(path, await this.a.readBinary(done), mtime === undefined ? undefined : { mtime });
      await this.a.remove(done);
    })().finally(() => this.busy.delete(path));
    this.busy.set(path, run.catch(() => {}));
    return run;
  }

  async writer(path: string): Promise<Writer> {
    const tmp = path + TMP_SUFFIX;
    await this.parent(path);
    await this.a.writeBinary(tmp, new ArrayBuffer(0));
    return {
      write: (data) => this.a.appendBinary(tmp, buf(data)),
      finish: () => this.replace(tmp, path), // keeps the time of the last append: the next scan hashes it once more
      abort: async () => { await this.a.remove(tmp).catch(() => {}); },
    };
  }

  async write(path: string, data: Uint8Array, mtime: number): Promise<void> {
    const tmp = path + TMP_SUFFIX;
    await this.parent(path);
    try {
      await this.a.writeBinary(tmp, buf(data), { mtime });
      await this.replace(tmp, path, mtime);
    } catch (e) {
      await this.a.remove(tmp).catch(() => {});
      throw e;
    }
  }

  async remove(path: string): Promise<void> {
    if (await this.a.exists(path + DONE)) await this.a.remove(path + DONE);
    await this.a.remove(path);
  }

  /** An open note stays open (its tab follows), and links to it are not rewritten here: the others' edits of those come by themselves. */
  async move(from: string, to: string): Promise<void> {
    const recased = from.toLowerCase() === to.toLowerCase();
    // another case of the same name: "exists" may mean the file itself (Android, also when asked for the exact case)
    const taken = recased ? (await this.a.list(to.slice(0, Math.max(0, to.lastIndexOf("/"))) || "/")).files.some((f) => f.replace(/^\/+/, "") === to) : await this.a.exists(to);
    if (taken) throw new Error("the new name is taken");
    await this.parent(to);
    if (!recased) return this.a.rename(from, to);
    await this.a.rename(from, to + DONE); // Android does not rename to another case of the same name in one step
    await this.a.rename(to + DONE, to);
  }

  mkdir(path: string): Promise<void> { return this.a.mkdir(path); }

  async rmdirIfEmpty(path: string): Promise<boolean> {
    const r = await this.a.list(path).catch(() => null);
    if (!r || r.files.length || r.folders.length) return false;
    await this.a.rmdir(path, false);
    return true;
  }
}

/** A copy of tgsync's Keychain entries, kept only while Obsidian stores secrets as plain text (Linux with no
 *  keyring found). When Obsidian later gets a keyring, it cannot read the old secrets and wipes them all: the copy
 *  puts tgsync's back. It is no more exposed than the Keychain itself, which then sits as plain text in the same place. */
export interface KeyMirror {
  /** Obsidian stores secrets as plain text now. */
  plain(): boolean;
  load(): Record<string, string> | null;
  save(m: Record<string, string> | null): void;
}

/** Keys and logins in Obsidian's Keychain: encrypted, this vault's own. Versions before 0.3.14 kept them in
 *  localStorage (`old`), shared by the app's vaults: a key found only there is moved over when first read. */
export function keychainStore(secrets: Pick<SecretStorage, "getSecret" | "setSecret" | "listSecrets">, old: Pick<Storage, "getItem"> | null,
  mirror: KeyMirror | null = null): Store {
  // Keychain ids: lowercase letters, digits and dashes, at most 64 characters
  const id = (k: string) => "tgsync-" + Array.from(sha256(new TextEncoder().encode(k)).subarray(0, 20), (b) => b.toString(16).padStart(2, "0")).join("");
  const put = (i: string, t: string) => {
    secrets.setSecret(i, t);
    if (mirror?.plain()) mirror.save({ ...mirror.load(), [i]: t });
  };
  if (mirror) {
    for (const [i, t] of Object.entries(mirror.load() ?? {})) if (secrets.getSecret(i) === null) secrets.setSecret(i, t); // wiped: put back
    mirror.save(mirror.plain() ? Object.fromEntries(secrets.listSecrets().filter((i) => i.startsWith("tgsync-")).map((i) => [i, secrets.getSecret(i) ?? ""])) : null);
  }
  const s: Store = {
    get: (k) => {
      const v = secrets.getSecret(id(k));
      if (v !== null) return v;
      const was = old?.getItem("tgsync/" + k) ?? null;
      if (was !== null) put(id(k), was);
      return was;
    },
    set: (k, t) => put(id(k), t),
    add: (k, t) => { if (s.get(k) !== null) return false; s.set(k, t); return true; },
  };
  return s;
}

/** The KeyMirror in Obsidian's local storage of this vault. Obsidian does not say in its API whether it encrypts
 *  secrets: if it cannot tell (phones), no copy is kept. */
export function keyMirror(app: App): KeyMirror {
  const k = "tgsync-keys";
  return {
    plain: () => (app.secretStorage as unknown as { isEncryptionAvailable?: () => boolean }).isEncryptionAvailable?.() === false,
    load: () => (app.loadLocalStorage(k) as Record<string, string> | null) ?? null,
    save: (m) => app.saveLocalStorage(k, m),
  };
}

/** One app process on a phone: a lock in memory is enough. */
export function memoryLock(): Platform["lock"] {
  const held = new Set<string>();
  return async (dir) => {
    if (held.has(dir)) throw new LockBusy(0);
    held.add(dir);
    return () => { held.delete(dir); };
  };
}

/** mtcute's crypto, with its wasm inside our bundle instead of fetched from a URL. */
export class Crypto extends WebCryptoProvider {
  override async initialize(): Promise<void> {
    initSync(SIMD_AVAILABLE ? wasmSimd : wasmPlain);
  }
}

/** mtcute over WebSocket (also usable on desktop, for tests). */
export function webMtcute(proxy: string | null) {
  if (proxy) throw new Error("phones connect without a proxy here; leave Proxy empty and use a VPN app if Telegram is blocked");
  return { platform: new WebPlatform(), crypto: new Crypto(), transport: new WebSocketTransport() };
}

const noSandbox = (): never => { throw new Error("sandbox vaults work only in the test tools, not in Obsidian"); };

/** `old`: where keys of older versions are (moved into the Keychain when first read). */
export function phonePlatform(app: App, old: Pick<Storage, "getItem"> | null = window.localStorage): Platform {
  const files = new AdapterFiles(app.vault.adapter);
  return {
    store: keychainStore(app.secretStorage, old, keyMirror(app)),
    files: () => files,
    lock: memoryLock(),
    mtcute: webMtcute,
    sandboxRoot: () => null,
    newSandboxGroup: noSandbox,
    sandboxGroup: noSandbox,
  };
}
