// SPDX-License-Identifier: AGPL-3.0-or-later
// What differs between desktop (Node: node/platform.ts) and phones (Obsidian's own APIs: src/mobile.ts).
// The plugin picks one at start; nothing else in the shared code may import Node modules, or the
// plugin would not load on a phone.
import type { Files } from "./files.ts";
import type { Transport } from "./transport.ts";
import type { BaseTelegramClient } from "@mtcute/core/client.js";

/** Small texts kept on this device, never in the vault: keys, Telegram login, pace. Keys look like
 *  "<profile>/telegram.json" (the same layout as the files of older versions). */
export interface Store {
  get(key: string): string | null;
  /** Replaces the whole text at once; readable only by this user. */
  set(key: string, text: string): void;
  /** Only if `key` has no text yet (another window may make it at the same moment). -> whether it was set. */
  add(key: string, text: string): boolean;
}

/** mtcute's parts for one Telegram client (they differ per platform). */
export type Mtcute = Pick<ConstructorParameters<typeof BaseTelegramClient>[0], "platform" | "crypto" | "transport">;

export interface Platform {
  store: Store;
  /** The vault folder `dir` (its path on desktop, its name on a phone). */
  files(dir: string): Files;
  /** The folder's lock (LockBusy if another tgsync holds it). -> release. */
  lock(dir: string): Promise<() => void>;
  /** For a new Telegram client, through `proxy` if set; throws if that proxy is bad or not possible here. */
  mtcute(proxy: string | null): Mtcute;
  /** Sandbox groups (development, desktop only): their root (null: real Telegram), a new one, one by link. */
  sandboxRoot(): string | null;
  newSandboxGroup(): string;
  sandboxGroup(link: string): Transport;
}

export class LockBusy extends Error {
  constructor(public pid: number) { super(`another tgsync is running in this folder (process ${pid})`); }
}

let current: Platform | null = null;

export function usePlatform(p: Platform): void { current = p; }

export function platform(): Platform {
  if (!current) throw new Error("tgsync: no platform set (usePlatform)");
  return current;
}

/** An environment variable; phones have none. */
export const env = (name: string): string | undefined => (typeof process !== "undefined" ? process.env?.[name] : undefined);

declare global {
  /** Obsidian's desktop window has Node's require(); phones have none. */
  interface Window { require?: NodeJS.Require }
}
