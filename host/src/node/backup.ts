// SPDX-License-Identifier: AGPL-3.0-or-later
// Key backup: a profile's keys (and the vaults they open) in one text, locked with a password
// (age's passphrase mode, so `age -d` opens it too). For a lost device: import it on the new one,
// log in to Telegram, and each vault reconnects with the same rights. Never the Telegram login.
import { Decrypter, Encrypter, armor, identityToRecipient } from "age-encryption";
import { platform } from "../platform.ts";
import { decodeInvite } from "../protocol.ts";
import { HomeError, checkProfileName, loadIdentity, seqStore } from "./home.ts";
import { loadCreds, saveCreds } from "./telegram.ts";

/** A vault in the backup: its name here and its invite line. */
export interface BackupVault { name: string; code: string }

export interface Backup {
  v: 1;
  /** The age identity (AGE-SECRET-KEY-...) and the Ed25519 signing key (64 hex): who we are in every vault. */
  identity: string;
  signing: string;
  /** The Telegram API key of this profile, if it has one (only a vault's creator made one). */
  api: [number, string] | null;
  /** `seq`: the last record number posted there (the new device must not reuse one). */
  vaults: (BackupVault & { seq: number })[];
}

export const MIN_PASSWORD = 8;

export async function makeBackup(profile: string, password: string, vaults: BackupVault[]): Promise<string> {
  if (password.length < MIN_PASSWORD) throw new HomeError(`Use a password of at least ${MIN_PASSWORD} characters.`);
  const me = await loadIdentity(profile);
  const seqs = seqStore(profile), creds = loadCreds(profile);
  const b: Backup = {
    v: 1, identity: me.secret, signing: me.signing!,
    api: creds ? [creds.api_id, creds.api_hash] : null,
    vaults: vaults.map((x) => ({ ...x, seq: seqs.get(decodeInvite(x.code).vaultId) })),
  };
  const e = new Encrypter();
  e.setPassphrase(password);
  return armor.encode(await e.encrypt(JSON.stringify(b)));
}

export async function readBackup(text: string, password: string): Promise<Backup> {
  let file: Uint8Array;
  try { file = armor.decode(text.trim()); } catch {
    throw new HomeError("This is not a tgsync key backup (it should start with -----BEGIN AGE ENCRYPTED FILE-----).");
  }
  const d = new Decrypter();
  d.addPassphrase(password);
  let json: string;
  try { json = await d.decrypt(file, "text"); } catch {
    throw new HomeError("Wrong password, or the backup is damaged.");
  }
  const b = JSON.parse(json) as Backup;
  if (b.v !== 1 || !b.identity?.startsWith("AGE-SECRET-KEY-") || !/^[0-9a-f]{64}$/.test(b.signing ?? "")) {
    throw new HomeError("This backup was made by a newer tgsync, or is damaged. Update tgsync and try again.");
  }
  return b;
}

/** Put the backup's keys into `profile`. `inUse`: a vault on this device uses the profile's keys now;
 *  then only the same keys may come in (else that vault would lose its member). Other keys there are
 *  kept aside, never deleted. */
export async function restoreBackup(profile: string, b: Backup, inUse: boolean): Promise<void> {
  const { store } = platform(), p = checkProfileName(profile);
  const idKey = `${p}/identity.age-key`, signKey = `${p}/signing.key`;
  const old = store.get(idKey);
  if (old !== null && old.trim().split("\n").at(-1)!.trim() !== b.identity) {
    if (inUse) throw new HomeError("This device already uses other keys in a vault here. Restore the backup on a new device, or in a browser or Obsidian with no tgsync vault set up yet.");
    const stamp = Math.floor(Date.now() / 1000);
    store.set(`${idKey}.replaced-${stamp}`, old);
    const sign = store.get(signKey);
    if (sign !== null) store.set(`${signKey}.replaced-${stamp}`, sign);
  }
  store.set(idKey, `# public key: ${await identityToRecipient(b.identity)}\n${b.identity}\n`);
  store.set(signKey, b.signing + "\n");
  const seqs = seqStore(p);
  for (const x of b.vaults) seqs.set(decodeInvite(x.code).vaultId, x.seq);
  if (b.api && !loadCreds(p)) saveCreds(p, { api_id: b.api[0], api_hash: b.api[1], proxy: null });
}
