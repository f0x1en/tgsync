// SPDX-License-Identifier: AGPL-3.0-or-later
// This device's tgsync data: profiles (one age key + Telegram login each) and remembered input, in
// the platform's Store. On desktop that is the same layout as the Python CLI, so existing keys keep working.
import { identityToRecipient } from "age-encryption";
import { memberId, newIdentity } from "../crypto.ts";
import { env, platform } from "../platform.ts";
import type { Identity } from "../protocol.ts";

export class HomeError extends Error {}

/** Links of sandbox groups (a folder plays the Telegram group; development only). */
export const PREFIX = "sandbox:";

/** Sandbox root (TGSYNC_SANDBOX), or null for real Telegram. */
export const sandboxRoot = (): string | null => platform().sandboxRoot();

export const isSandboxLink = (ref: string) => ref.startsWith(PREFIX);

/** A new, empty sandbox group -> its link. */
export const newSandboxGroup = (): string => platform().newSandboxGroup();

export function checkProfileName(name: string): string {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new HomeError("profile names may only use letters, digits, '_' and '-' (max 32)");
  return name;
}

export const currentProfile = () => checkProfileName(env("TGSYNC_PROFILE") || "default");

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export async function loadIdentity(profile: string): Promise<Identity> {
  const text = platform().store.get(`${checkProfileName(profile)}/identity.age-key`);
  // desktop versions up to 0.3.20 kept keys in files (~/.config/tgsync); only 0.3.21 moves them into the Keychain
  if (text === null) throw new HomeError(`this device's tgsync keys (profile '${profile}') are not in this vault's Keychain. ` +
    "If this vault synced on this computer with tgsync 0.3.20 or older: install tgsync 0.3.21 once " +
    "(github.com/f0x1en/tgsync/releases/tag/0.3.21), open this vault, then update again. " +
    "Otherwise: Settings > tgsync > Stop syncing, then I have a key backup > Restore keys; or ask an owner of the vault for a new invite");
  const secret = text.trim().split("\n").at(-1)!.trim();
  const recipient = await identityToRecipient(secret);
  return { secret, recipient, id: await memberId(recipient), signing: signingKey(profile), seqs: seqStore(profile) };
}

/** `<profile>/seqs/<vault id>`: the last record seq we posted in that vault (kept outside the folder,
 *  so a re-join never reuses one). One entry per vault: two tgsync runs in different vaults never
 *  write the same one. `<profile>/seqs.json` (older versions: all vaults in one file) is still read. */
export function seqStore(profile: string): NonNullable<Identity["seqs"]> {
  const { store } = platform();
  const old = `${checkProfileName(profile)}/seqs.json`;
  const damaged = (k: string) => new HomeError(`tgsync's ${k} is damaged; it keeps record numbers safe after a re-join. Remove it only if you have not re-joined a vault since`);
  const keyOf = (v: string) => {
    if (!/^[0-9a-f]{1,64}$/.test(v)) throw new HomeError(`unexpected vault id ${JSON.stringify(v)}`);
    return `${profile}/seqs/${v}`;
  };
  const readNum = (k: string): number => {
    const t = store.get(k);
    if (t === null) return 0;
    const n = Number(t.trim());
    if (!Number.isSafeInteger(n) || n < 0) throw damaged(k);
    return n;
  };
  const readOld = (v: string): number => {
    const t = store.get(old);
    if (t === null) return 0;
    try { return (JSON.parse(t) as { [v: string]: number | undefined })[v] ?? 0; } catch { throw damaged(old); }
  };
  const get = (v: string) => Math.max(readNum(keyOf(v)), readOld(v));
  return {
    get,
    set: (v, seq) => { if (get(v) < seq) store.set(keyOf(v), String(seq)); },
  };
}

/** The profile's Ed25519 signing key (64 hex), made on first use. Never leaves this device. */
function signingKey(profile: string): string {
  const { store } = platform(), k = `${checkProfileName(profile)}/signing.key`;
  store.add(k, hex(crypto.getRandomValues(new Uint8Array(32))) + "\n"); // no-op if it exists (or another tgsync made it just now)
  const key = (store.get(k) ?? "").trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new HomeError(`tgsync's ${k} is not a signing key (64 hex characters); it may be damaged`);
  return key;
}

export async function initIdentity(profile: string): Promise<Identity> {
  const k = `${checkProfileName(profile)}/identity.age-key`;
  const ident = await newIdentity();
  if (!platform().store.add(k, `# public key: ${ident.recipient}\n${ident.secret}\n`)) throw new HomeError(`identity already exists (${k})`);
  return { ...ident, signing: signingKey(profile), seqs: seqStore(profile) };
}

// Join requests this device sent (invite line, account, folder): the folder finishes joining by
// itself once let in.
export interface Remembered { joins?: { [vaultId: string]: { code: string; profile: string; folder: string; msg?: number /* the request's message id */ } } }

export function mem(): Remembered {
  try { return JSON.parse(platform().store.get("remembered.json") ?? "{}") as Remembered; } catch { return {}; }
}

export function memSave(m: Remembered): void {
  platform().store.set("remembered.json", JSON.stringify(m, null, 2));
}
