// SPDX-License-Identifier: AGPL-3.0-or-later
// A vault folder kept open by a long-running program (the Obsidian plugin): one Telegram
// connection for its whole life; the vault itself is opened fresh, under the folder lock, for each
// operation, so another window's run in between is never overwritten by stale state.
import type { TelegramClient } from "@mtcute/core/client.js";
import type { Files } from "../files.ts";
import { platform } from "../platform.ts";
import { OfflineError, TransportError, type Transport } from "../transport.ts";
import { Vault } from "../vault.ts";
import { isSandboxLink, loadIdentity } from "./home.ts";
import { CFG_FILE, type Cfg } from "./setup.ts";
import { TelegramTransport, connect, resolveChat, savedPeer } from "./telegram.ts";

/** A run ended by stop() (Stop syncing): not a problem to show. */
export class Stopped extends Error {}
/** A run left off at its next file because a person's action waits (it runs again after). */
export class Yielded extends Error {}

export class VaultHost {
  private tg: TelegramClient | null = null;
  private tr: Transport | null = null;
  private conf: Cfg | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private recent: Vault | null = null; // as the last finished job left it: no job touches it again
  private news: (() => void) | null = null;
  /** Passed on to every vault opened here (Vault.progress, Vault.gate, Vault.beforeWrite, Vault.renamed). */
  progress: Vault["progress"] = () => {};
  gate: Vault["gate"] = async () => {};
  beforeWrite: Vault["beforeWrite"] = async () => {};
  renamed: Vault["renamed"] = new Map();
  private halted = false;
  private wake = () => {};
  /** A person's actions waiting for the folder (`use(fn, true)`), and whether one runs now. */
  private urgent = 0;
  private acting = false;
  readonly files: Files;

  constructor(readonly dir: string) { this.files = platform().files(dir); }

  /** Read the folder's config (once at start; saveCfg keeps it current). -> cfg(). */
  async load(): Promise<Cfg | null> {
    try { this.conf = JSON.parse(new TextDecoder().decode(await this.files.read(CFG_FILE))) as Cfg; } catch { this.conf = null; }
    return this.conf;
  }

  /** null if this folder is not a tgsync vault. */
  cfg(): Cfg | null { return this.conf; }

  async saveCfg(cfg: Cfg): Promise<void> {
    await this.files.write(CFG_FILE, new TextEncoder().encode(JSON.stringify(cfg, null, 2)), Date.now());
    this.conf = cfg;
  }

  private async transport(cfg: Cfg): Promise<Transport> {
    if (this.tr) return this.tr;
    const chat = String(cfg.chat);
    let t: Transport;
    if (isSandboxLink(chat)) t = platform().sandboxGroup(chat);
    else {
      this.tg ??= await connect(cfg.profile ?? "default");
      const tg = new TelegramTransport(this.tg, await resolveChat(this.tg, chat, cfg.chat_peer));
      const peer = savedPeer(tg.chat); // find the group without its link next time
      if (peer && cfg.chat_peer !== peer) await this.saveCfg({ ...cfg, chat_peer: peer });
      t = tg;
    }
    if (this.news) t.onNew?.(this.news); // demo groups too: else a join request waits for the next poll
    return (this.tr = t);
  }

  /** Call `fn` when another device or member posts to the vault (while connected). */
  onNews(fn: () => void): void {
    this.news = fn;
    this.tr?.onNew?.(fn);
  }

  /** One job at a time from this program (sync, the settings page, setup): the others wait their turn
   *  instead of finding the folder locked. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Run `fn` on the vault, under the folder lock (LockBusy if another program holds it). A lost
   *  connection is dropped, so the next call connects again. */
  use<T>(fn: (v: Vault) => Promise<T>, urgent = false): Promise<T> {
    if (!urgent) return this.exclusive(() => this.useNow(fn));
    this.urgent++; // a running sync leaves off at its next file (Yielded), so this goes next
    this.wake();
    return this.exclusive(async () => {
      this.urgent--;
      this.acting = true;
      try { return await this.useNow(fn); } finally { this.acting = false; }
    });
  }

  /** Run a read-only `fn` at once, not after a running sync: on the vault as the last finished job left
   *  it (no lock, nothing may be written); before any job finished, as its files say now. */
  async peek<T>(fn: (v: Vault) => Promise<T>): Promise<T> {
    return fn(this.recent ?? await this.fromDisk());
  }

  /** The vault read from its files, while the first sync still connects (Obsidian just started). No lock:
   *  files are replaced whole, never written in place (shortcut: a sync between writing its two state files
   *  can be read half-done; shown until the next job ends, never written back). Telegram only if already connected. */
  private async fromDisk(): Promise<Vault> {
    const cfg = this.cfg();
    if (!cfg) throw new TransportError("this folder is not a tgsync vault");
    const later = () => Promise.reject(new OfflineError("not connected to Telegram yet; try again in a moment"));
    const now = this.tr, tr: Transport = now ?? { send: later, fetch: later, close: async () => {}, iterAfter: () => { throw new OfflineError("not connected to Telegram yet"); } };
    const v = await Vault.open(this.files, await loadIdentity(cfg.profile ?? "default"), tr);
    if (!this.recent && this.tr === now) this.recent = v; // not over a job finished meanwhile, nor after close()
    return this.recent ?? v;
  }

  private async useNow<T>(fn: (v: Vault) => Promise<T>): Promise<T> {
    const cfg = this.cfg();
    if (!cfg) throw new TransportError("this folder is not a tgsync vault");
    const release = await platform().lock(this.dir);
    try {
      const tr = await this.transport(cfg);
      const v = await Vault.open(this.files, await loadIdentity(cfg.profile ?? "default"), tr);
      v.progress = this.progress;
      v.beforeWrite = this.beforeWrite;
      v.renamed = this.renamed;
      const yields = () => this.urgent > 0 && !this.acting; // a person's action never waits for a sync's files
      v.gate = async () => { // stop() ends the run at its next file, even while paused; a person's action does not wait for the pause to end
        if (!this.halted && !this.acting && !yields()) await Promise.race([this.gate(), new Promise<void>((r) => { this.wake = r; })]);
        if (this.halted) throw new Stopped("Stopped.");
        if (yields()) throw new Yielded("a person's action goes first");
      };
      const out = await fn(v);
      this.recent = v;
      return out;
    } catch (e) {
      if (e instanceof OfflineError || e instanceof TransportError) await this.close();
      throw e;
    } finally {
      release();
    }
  }

  /** on: the run in progress (and any next one) stops at its next file; off: runs go on again. */
  stop(on: boolean): void {
    this.halted = on;
    if (on) this.wake();
  }

  /** Not a vault any more (leave): forget the config and the connection. */
  async forget(): Promise<void> {
    this.conf = null;
    await this.close();
  }

  async close(): Promise<void> {
    const tg = this.tg;
    this.tg = null;
    this.tr = null;
    this.recent = null;
    await tg?.destroy().catch(() => {});
  }
}
