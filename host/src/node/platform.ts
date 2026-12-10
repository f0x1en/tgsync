// SPDX-License-Identifier: AGPL-3.0-or-later
// Desktop: files through Node, keys in the user config dir, Telegram over TCP (or a proxy).
// The plugin loads this with import() only on desktop.
import { NodePlatform, TcpTransport } from "@mtcute/node";
import { NodeCryptoProvider } from "@mtcute/node/utils.js";
import { SIMD_AVAILABLE, initSync } from "@mtcute/wasm";
import wasmSimd from "@mtcute/wasm/mtcute-simd.wasm";
import wasmPlain from "@mtcute/wasm/mtcute.wasm";
import { PREFIX, checkProfileName, isSandboxLink } from "./home.ts";
import { takeLock } from "./lock.ts";
import { NodeFiles } from "./files.ts";
import { DirTransport } from "./sandbox.ts";
import { parseProxy } from "./proxy.ts";
import { TransportError } from "../transport.ts";
import { env, type Platform, type Store } from "../platform.ts";
// Node's modules: only Obsidian's desktop window has require() (this file is loaded on desktop only)
const { randomBytes } = window.require?.("node:crypto") as typeof import("node:crypto");
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = window.require?.("node:fs") as typeof import("node:fs");
const { homedir } = window.require?.("node:os") as typeof import("node:os");
const { dirname, join, resolve } = window.require?.("node:path") as typeof import("node:path");

const expand = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

/** Sandbox root (TGSYNC_SANDBOX), or null for real Telegram. */
function sandboxRoot(): string | null {
  const v = env("TGSYNC_SANDBOX");
  return v ? resolve(expand(v)) : null;
}

/** Where profiles live (platformdirs.user_config_dir("tgsync") in the Python CLI). */
function configDir(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "tgsync");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "tgsync");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "tgsync");
}

export function rootDir(): string {
  const sb = sandboxRoot();
  const d = env("TGSYNC_HOME") || (sb ? join(sb, "config") : configDir()); // sandbox keys never mix with real ones
  mkdirSync(d, { recursive: true });
  return d;
}

/** A profile's folder: only this user may read it. */
export function appDir(profile: string): string {
  const d = join(rootDir(), checkProfileName(profile));
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

const fileOf = (key: string) => join(rootDir(), ...key.split("/"));
const ensureDir = (p: string) => mkdirSync(dirname(p), { recursive: true, mode: 0o700 }); // Windows: per-user ACLs

const store: Store = {
  get(key) {
    try { return readFileSync(fileOf(key), "utf8"); } catch { return null; }
  },
  set(key, text) {
    const p = fileOf(key), tmp = `${p}.${process.pid}.tmp`; // write, then rename: never half a file
    ensureDir(p);
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, p);
  },
  add(key, text) {
    const p = fileOf(key);
    ensureDir(p);
    try { writeFileSync(p, text, { mode: 0o600, flag: "wx" }); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  },
};

/** mtcute's crypto, with its wasm inside our bundle instead of looked up in node_modules (one-file plugin). */
class Crypto extends NodeCryptoProvider {
  override async initialize(): Promise<void> {
    initSync(SIMD_AVAILABLE ? wasmSimd : wasmPlain);
  }
}

export const nodePlatform: Platform = {
  store,
  files: (dir) => new NodeFiles(dir),
  lock: (dir) => takeLock(dir, 0),
  mtcute: (proxy) => ({ platform: new NodePlatform(), crypto: new Crypto(), transport: parseProxy(proxy) ?? new TcpTransport() }),
  sandboxRoot,
  newSandboxGroup() {
    const d = join(sandboxRoot()!, "groups", randomBytes(4).toString("hex"));
    mkdirSync(d, { recursive: true });
    return PREFIX + d;
  },
  sandboxGroup(link) {
    if (!isSandboxLink(link)) throw new TransportError(`not a sandbox link: ${link}`);
    if (sandboxRoot() === null) { // its keys live in the sandbox config dir
      const base = resolve(link.slice(PREFIX.length), "..", "..");
      throw new TransportError(`This is a sandbox vault. First run:  export TGSYNC_SANDBOX=${base}`);
    }
    if (!existsSync(link.slice(PREFIX.length))) throw new TransportError(`sandbox group ${link.slice(PREFIX.length)} does not exist (was the sandbox deleted?)`);
    return new DirTransport(link);
  },
};
