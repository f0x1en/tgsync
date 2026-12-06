// SPDX-License-Identifier: AGPL-3.0-or-later
// The browser (tgsync web): vault files in the Origin Private File System (OPFS), keys and the Telegram
// login in localStorage (this browser profile only, never in the vault), Telegram over WebSocket
// (as on phones), one tab at a time per vault through the Web Locks API.
import type { Files, Stat, Writer } from "../host/src/files.ts";
import { TMP_SUFFIX } from "../host/src/paths.ts";
import { LockBusy, type Platform, type Store } from "../host/src/platform.ts";
import { PREFIX } from "../host/src/node/home.ts";
import { TransportError, type Message, type Transport } from "../host/src/transport.ts";
import { webMtcute } from "../src/mobile.ts";

/** Demo mode (`?demo` in the address): groups live in this browser instead of Telegram, so two tabs can
 *  play two people with no Telegram account. Its vaults and keys never mix with real ones. */
export const DEMO = typeof location !== "undefined" && new URLSearchParams(location.search).has("demo");

/** OPFS folder that holds one folder per vault. */
export const VAULTS_DIR = DEMO ? "demo-vaults" : "vaults";

const split = (path: string): [string, string] => {
  const i = path.lastIndexOf("/");
  return [path.slice(0, Math.max(0, i)), path.slice(i + 1)];
};

const isNotFound = (e: unknown) => (e as DOMException)?.name === "NotFoundError";
const isWrongKind = (e: unknown) => (e as DOMException)?.name === "TypeMismatchError";

/** One vault folder inside OPFS. Paths are vault-relative with "/", as in Files. OPFS cannot set a
 *  file's modification time: a written file has the time it was written, so the next scan hashes it once more. */
export class OpfsFiles implements Files {
  constructor(private top: Promise<FileSystemDirectoryHandle>) {}

  private async dir(path: string, create = false): Promise<FileSystemDirectoryHandle> {
    let d = await this.top;
    for (const p of path.split("/").filter(Boolean)) d = await d.getDirectoryHandle(p, { create });
    return d;
  }

  async list(dir: string) {
    const files: string[] = [], dirs: string[] = [];
    for await (const [name, h] of (await this.dir(dir)).entries()) (h.kind === "file" ? files : dirs).push(name);
    return { files, dirs };
  }

  async stat(path: string): Promise<Stat | null> {
    if (!path) return { type: "dir", size: 0, mtime: 0 };
    const [d, name] = split(path);
    let parent: FileSystemDirectoryHandle;
    try { parent = await this.dir(d); } catch (e) { if (isNotFound(e) || isWrongKind(e)) return null; throw e; }
    try {
      const f = await (await parent.getFileHandle(name)).getFile();
      return { type: "file", size: f.size, mtime: f.lastModified };
    } catch (e) {
      if (isNotFound(e)) return null;
      if (!isWrongKind(e)) throw e;
    }
    await parent.getDirectoryHandle(name);
    return { type: "dir", size: 0, mtime: 0 };
  }

  private async file(path: string): Promise<File> {
    const [d, name] = split(path);
    return (await (await this.dir(d)).getFileHandle(name)).getFile();
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.file(path)).arrayBuffer());
  }

  async *readChunks(path: string, size: number): AsyncIterable<Uint8Array> {
    const f = await this.file(path);
    for (let i = 0; i < f.size; i += size) yield new Uint8Array(await f.slice(i, i + size).arrayBuffer());
  }

  /** Write into `<name>.tgsync-tmp`, then put it in place: nothing half-written ever sits at the real path. */
  async writer(path: string): Promise<Writer> {
    const [d, name] = split(path);
    const parent = await this.dir(d, true);
    const tmp = await parent.getFileHandle(name + TMP_SUFFIX, { create: true });
    const out = await tmp.createWritable();
    const drop = () => parent.removeEntry(name + TMP_SUFFIX).catch(() => {});
    return {
      write: (data) => out.write(data as Uint8Array<ArrayBuffer>),
      finish: async () => {
        await out.close();
        // move() replaces a file already at `name` in one step: a sync reading it meanwhile never finds it gone
        await (tmp as unknown as { move(dir: FileSystemDirectoryHandle, name: string): Promise<void> }).move(parent, name);
      },
      abort: async () => { await out.abort().catch(() => {}); await drop(); },
    };
  }

  async write(path: string, data: Uint8Array, mtime: number): Promise<void> {
    const w = await this.writer(path);
    try { await w.write(data); await w.finish(mtime); } catch (e) { await w.abort(); throw e; }
  }

  async remove(path: string): Promise<void> {
    const [d, name] = split(path);
    await (await this.dir(d)).removeEntry(name);
  }

  async mkdir(path: string): Promise<void> { await this.dir(path, true); }

  async rmdirIfEmpty(path: string): Promise<boolean> {
    const l = await this.list(path).catch(() => null);
    if (!l || l.files.length || l.dirs.length) return false;
    const [d, name] = split(path);
    await (await this.dir(d)).removeEntry(name);
    return true;
  }
}

/** The OPFS folder of vault `name` (made if missing). */
export async function vaultDir(name: string): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return (await root.getDirectoryHandle(VAULTS_DIR, { create: true })).getDirectoryHandle(name, { create: true });
}

/** Names of the vaults in this browser. */
export async function vaultNames(): Promise<string[]> {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(VAULTS_DIR, { create: true });
  const out: string[] = [];
  for await (const [name, h] of top.entries()) if (h.kind === "directory") out.push(name);
  return out.sort();
}

/** Keys and logins in localStorage, under "tgsync/" ("tgsync-demo/" in demo mode). */
export function localStore(ls: Storage = localStorage): Store {
  const k = (key: string) => (DEMO ? "tgsync-demo/" : "tgsync/") + key;
  return {
    get: (key) => ls.getItem(k(key)),
    set: (key, text) => ls.setItem(k(key), text),
    add: (key, text) => { if (ls.getItem(k(key)) !== null) return false; ls.setItem(k(key), text); return true; },
  };
}

/** The vault's lock across this browser's tabs (Web Locks): LockBusy if another tab holds it. */
export function tabLock(dir: string): Promise<() => void> {
  return new Promise((ok, fail) => {
    navigator.locks.request(`tgsync:${dir}`, { ifAvailable: true }, (lock) => {
      if (!lock) { fail(new LockBusy(0)); return; }
      return new Promise<void>((done) => ok(done));
    }).catch(fail);
  });
}

/** A demo group: OPFS folder `demo-groups/<id>`, one file per message, `<id, 8 digits>.<kind>` (as the
 *  desktop sandbox). Tabs of this browser share it; a BroadcastChannel tells the others of a new message. */
export class OpfsGroup implements Transport {
  private bc: BroadcastChannel;
  constructor(private id: string) { this.bc = new BroadcastChannel(`tgsync-demo:${id}`); }

  private async dir(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return (await root.getDirectoryHandle("demo-groups", { create: true })).getDirectoryHandle(this.id, { create: true });
  }

  private async ids(): Promise<[number, string][]> {
    const out: [number, string][] = [];
    for await (const name of (await this.dir()).keys()) {
      const m = /^(\d+)\.(.+)$/.exec(name);
      if (m) out.push([Number(m[1]), m[2]]);
    }
    return out.sort((a, b) => a[0] - b[0]);
  }

  send(kind: string, data: Uint8Array): Promise<number> {
    return navigator.locks.request(`tgsync-demo-send:${this.id}`, async () => { // one sender at a time across tabs
      const ids = await this.ids();
      const id = (ids.length ? ids[ids.length - 1][0] : 0) + 1;
      const out = await (await (await this.dir()).getFileHandle(`${String(id).padStart(8, "0")}.${kind}`, { create: true })).createWritable();
      await out.write(data as Uint8Array<ArrayBuffer>);
      await out.close();
      this.bc.postMessage(id);
      return id;
    });
  }

  async *iterAfter(afterId: number): AsyncIterable<Message> {
    for (const [id, kind] of await this.ids()) if (id > afterId) yield { id, kind };
  }

  async fetch(id: number): Promise<Uint8Array> {
    const hit = (await this.ids()).find(([i]) => i === id);
    if (!hit) throw new TransportError(`message ${id} missing`);
    const f = await (await (await this.dir()).getFileHandle(`${String(id).padStart(8, "0")}.${hit[1]}`)).getFile();
    return new Uint8Array(await f.arrayBuffer());
  }

  async close(): Promise<void> { this.bc.close(); }

  onNew(fn: () => void): () => void {
    const h = () => fn();
    this.bc.addEventListener("message", h);
    return () => this.bc.removeEventListener("message", h);
  }
}

const noSandbox = (): never => { throw new Error("demo groups work only in demo mode (add ?demo to the address)"); };

export const webPlatform: Platform = {
  store: localStore(),
  files: (dir) => new OpfsFiles(vaultDir(dir)),
  lock: tabLock,
  mtcute: webMtcute,
  sandboxRoot: () => (DEMO ? "demo" : null),
  newSandboxGroup: DEMO ? () => PREFIX + Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("") : noSandbox,
  sandboxGroup: (link) => (DEMO ? new OpfsGroup(link.slice(PREFIX.length)) : noSandbox()),
};
