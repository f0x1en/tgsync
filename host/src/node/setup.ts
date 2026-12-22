// SPDX-License-Identifier: AGPL-3.0-or-later
// Setting a vault folder up: start a vault, ask to join one and finish joining, invite, accept.
// Used by the Obsidian plugin (src/setup.ts); nothing here asks questions or prints.
import { w } from "../core.ts";
import type { Files } from "../files.ts";
import { INTERNAL_DIR } from "../paths.ts";
import { platform } from "../platform.ts";
import { encodeInvite, type Identity, type Invite } from "../protocol.ts";
import type { Transport } from "../transport.ts";
import { ENGINE_FILE, NOTES_DIR, Vault, stateFiles, type Report } from "../vault.ts";
import { initIdentity, isSandboxLink, loadIdentity, mem, memSave } from "./home.ts";
import { TelegramTransport, exportInvite, resolveChat, savedPeer } from "./telegram.ts";
import type { TelegramClient } from "@mtcute/core/client.js";

/** A problem the user can fix; its message says how. */
export class SetupError extends Error {}

// ------------------------------------------------------------------ vault folders
export interface Cfg { chat: string; chat_peer?: string; profile: string; invite?: string; code?: string; [k: string]: unknown }

export const CFG_FILE = `${INTERNAL_DIR}/config.json`;
/** Saves a vault folder's config (VaultHost.saveCfg). */
export type SaveCfg = (cfg: Cfg) => Promise<void>;

/** The vault id of a vault folder; null if none. */
async function vaultAt(files: Files): Promise<string | null> {
  if (!(await files.stat(ENGINE_FILE))) return null;
  try { return (JSON.parse(new TextDecoder().decode(await files.read(ENGINE_FILE))) as { replica: { vault_id?: string } }).replica.vault_id ?? null; } catch {
    throw new SetupError(`${ENGINE_FILE} in this vault is damaged; move it away and join the vault there again`);
  }
}

// ------------------------------------------------------------------ keys and groups
/** The profile's key; made on first use. -> [identity, was it just made]. */
export async function ensureIdentity(profile: string): Promise<[Identity, boolean]> {
  try { return [await loadIdentity(profile), false]; } catch {
    return [await initIdentity(profile), true];
  }
}

/** The group behind a link, real or sandbox. `tg` is null in the sandbox. */
export async function openGroup(ref: string, tg: TelegramClient | null, peer?: string): Promise<Transport> {
  if (isSandboxLink(ref)) {
    try { return platform().sandboxGroup(ref); } catch (e) { throw new SetupError((e as Error).message); }
  }
  if (!tg) throw new SetupError("this vault's group is on Telegram, but TGSYNC_SANDBOX is set; unset it first");
  return new TelegramTransport(tg, await resolveChat(tg, ref, peer));
}

/** The invite line for a vault we are a member of (never one without a key fingerprint). `api`: the
 *  inviter's Telegram API key, so a new device only logs in (the person invited uses it to reach Telegram). */
export function inviteFor(v: Vault, link: string, api: [number, string] | null): string {
  const fp = v.fingerprint();
  if (v.removed || !v.hasKeys || !v.vaultId || !fp) throw new SetupError("This folder has no vault keys (were you removed?), so it cannot invite anyone.");
  return encodeInvite({ link, vaultId: v.vaultId, fingerprint: fp, api });
}

// ------------------------------------------------------------------ start, invite
/** Start a vault in `folder` on the group `chat` (link, if it can be shared). Saves the folder's config. */
export async function createVault(a: {
  files: Files; save: SaveCfg; ident: Identity; tr: Transport; profile: string; chat: string; link: string | null; name: string;
}): Promise<Vault> {
  const v = await Vault.create(a.files, a.ident, a.tr, a.name);
  const cfg: Cfg = { chat: a.chat, profile: a.profile };
  if (a.link) cfg.invite = a.link;
  if (a.tr instanceof TelegramTransport) cfg.chat_peer = savedPeer(a.tr.chat);
  await a.save(cfg);
  return v;
}

/** The invite line for an open vault: its saved group link, else a new one. */
export async function inviteLine(v: Vault, cfg: Cfg, save: SaveCfg, api: [number, string] | null = null): Promise<string> {
  await v.pull();
  const tr = v.transport;
  const use = cfg.invite ?? (tr instanceof TelegramTransport ? await exportInvite(tr.tg, tr.chat) : String(cfg.chat));
  if (cfg.invite !== use) await save({ ...cfg, invite: use });
  return inviteFor(v, use, api);
}

// ------------------------------------------------------------------ join
/** Can this folder (`files`, its config `cfg`) take vault `vaultId`? -> true if this vault is already
 *  there (back in after a removal?). */
export async function checkJoinFolder(files: Files, cfg: Cfg | null, vaultId: string): Promise<boolean> {
  if (!cfg) return false;
  if (await vaultAt(files) !== vaultId) {
    throw new SetupError("This vault already syncs a different vault. Open an empty vault in Obsidian and join from there.");
  }
  return true;
}

export type JoinResult =
  | { state: "waiting"; who: string; code: string; id: string }
  | { state: "joined"; v: Vault; report: Report };

/** One step of joining: before they accept us, post a join request (and remember it); after, join
 *  and download the files. `same`: from checkJoinFolder. `folder` names it in remembered joins. */
export async function joinStep(a: {
  folder: string; files: Files; save: SaveCfg; ident: Identity; tr: Transport; profile: string;
  inv: Invite; code: string; same: boolean; who: () => Promise<string>;
}): Promise<JoinResult> {
  const { folder, ident, tr, inv } = a;
  let rejoin = false;
  if (a.same) { // catch up first: this folder may not know yet that we were removed
    const old = await Vault.open(a.files, ident, tr);
    await old.pull();
    rejoin = old.removed;
    old.engine.free(); // its state files are moved aside below; this object must not save them again
    if (!rejoin) throw new SetupError("You already joined this vault here.");
  }
  const found = await Vault.discover(tr, ident);
  if (!found.has(inv.vaultId)) {
    const m = mem(), who = await a.who(), had = m.joins?.[inv.vaultId];
    // asked already from here: while that request waits in the group, only look whether let in
    const asked = had?.folder === folder && had.profile === a.profile && had.msg && await Vault.stillAsking(tr, ident, inv.vaultId, had.msg);
    const msg = asked ? had.msg : await Vault.postJoinRequest(tr, ident, inv.vaultId, who);
    (m.joins ??= {})[inv.vaultId] = { code: a.code, profile: a.profile, folder, msg };
    memSave(m);
    return { state: "waiting", who, code: w.shortCode(ident.recipient), id: ident.id };
  }
  if (found.get(inv.vaultId)!.replace(/ /g, "") !== inv.fingerprint.replace(/ /g, "")) {
    throw new SetupError("KEY FINGERPRINT MISMATCH between the invite and the vault - refusing to join");
  }
  const stamp = Math.floor(Date.now() / 1000);
  if (rejoin) { // start the vault state fresh; the old one is kept next to it, files stay
    for (const f of await stateFiles(a.files)) {
      const aside = f.startsWith(`${NOTES_DIR}/`) ? f.replace(NOTES_DIR, `${NOTES_DIR}.removed-${stamp}`) : `${f}.removed-${stamp}`;
      await a.files.write(aside, await a.files.read(f), Date.now());
      await a.files.remove(f);
    }
  }
  const v = await Vault.join(a.files, ident, tr, inv.vaultId, rejoin ? `.tgsync.was-removed-${stamp}` : undefined);
  await a.save({ chat: inv.link, chat_peer: tr instanceof TelegramTransport ? savedPeer(tr.chat) : undefined,
                    profile: a.profile, invite: inv.link, code: a.code });
  const m = mem();
  if (m.joins?.[inv.vaultId]) { delete m.joins[inv.vaultId]; memSave(m); }
  return { state: "joined", v, report: await v.pullChanges() };
}
