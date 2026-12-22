// SPDX-License-Identifier: AGPL-3.0-or-later
// Setting this vault up from inside Obsidian: log in to Telegram, start a vault or join one, invite,
// let people in. No questions or windows here (ui.ts does those), so the tests can drive it.
import { w } from "../host/src/core.ts";
import { makeBackup, readBackup, restoreBackup, type BackupVault } from "../host/src/node/backup.ts";
import { checkProfileName, currentProfile, mem, memSave, newSandboxGroup, sandboxRoot } from "../host/src/node/home.ts";
import type { VaultHost } from "../host/src/node/host.ts";
import {
  CFG_FILE, SetupError, checkJoinFolder, createVault, ensureIdentity, inviteFor, inviteLine, joinStep, openGroup,
} from "../host/src/node/setup.ts";
import {
  connect, createGroup, hasLogin, interactiveLogin, loadCreds, logOut, saveCreds, telegramMe, type LoginPrompts,
} from "../host/src/node/telegram.ts";
import { platform } from "../host/src/platform.ts";
import { stateFiles, type Vault, VaultError } from "../host/src/vault.ts";
import { INTERNAL_DIR } from "../host/src/paths.ts";
import { OfflineError } from "../host/src/transport.ts";
import { decodeInvite, inviteLink, readInvite, type Invite, type JoinRequest, type Role } from "../host/src/protocol.ts";

/** The Sync activity pane's log: the last lines, [ms, text]. */
export const LOG_FILE = `${INTERNAL_DIR}/activity.json`;

type TelegramClient = Awaited<ReturnType<typeof connect>>;

declare const TGSYNC_API: [number, string] | null | undefined; // set by esbuild.config.mjs
/** The Telegram API key this build ships with, if any. */
export const SHARED_API: [number, string] | null = typeof TGSYNC_API !== "undefined" ? TGSYNC_API : null;

/** "Use my own" values from the plugin's Advanced settings (empty: use the shared key / no proxy). */
export interface Advanced { apiId: string; apiHash: string; proxy: string; account: string }

export interface Waiting { code: string; id: string }

/** A join request with the asker's short code, shown beside their name (two people can share a name). */
/** A join request as shown: their check code, and the role of whoever lets them in (`myRole`). */
export type Ask = JoinRequest & { code: string; myRole: Role };
export const withCode = (myRole: Role) => (r: JoinRequest): Ask => ({ ...r, code: w.shortCode(r.recipient), myRole });

/** Each role's name and what it may do. */
export const ROLE_TEXT: Record<Role, [string, string]> = {
  owner: ["Owner", "Can do everything, including making owners and admins."],
  admin: ["Admin", "Lets people in, removes editors and viewers, switches them between the two."],
  editor: ["Editor", "Reads and changes the notes."],
  viewer: ["Viewer", "Reads only: their changes are not uploaded."],
};

/** The roles `me` can give member `m`; empty: `me` cannot change it (never their own role). */
export function rolesFor(me: Role, m: { role: Role; you: boolean }): Role[] {
  const plain: Role[] = ["editor", "viewer"];
  if (m.you) return [];
  if (me === "owner") return ["owner", "admin", ...plain];
  if (me === "admin" && plain.includes(m.role)) return plain;
  return [];
}

/** The roles `me` can give someone they let in. */
export const letInRoles = (me: Role): Role[] =>
  me === "owner" ? ["owner", "admin", "editor", "viewer"] : me === "admin" ? ["editor", "viewer"] : [];

/** The role picked at first when letting `r` in: their own role for another device of theirs, else editor. */
export const firstRole = (r: Ask): Role => (r.fromMe && letInRoles(r.myRole).includes(r.myRole) ? r.myRole : "editor");
/** "Name (abcd-1234)". */
export const named = (name: string, code: string) => `${name || "Someone"} (${code})`;

/** Who is in vault `v`, as shown. */
const team = (v: Vault) => ({
  admin: v.isAdmin,
  owner: v.isOwner,
  readOnly: v.readOnly,
  members: v.members.map((m) => ({
    id: m.id!, name: named(m.name, w.shortCode(m.recipient)), admin: !!m.admin, owner: !!m.owner,
    role: m.role ?? "editor", you: m.recipient === v.me.recipient,
  })),
});

export class VaultSetup {
  /** `account`: the tgsync account named in this vault's settings ("" = the usual one). */
  constructor(readonly dir: string, private host: VaultHost, private account: () => string = () => "") {}

  private get sandbox(): boolean { return sandboxRoot() !== null; }

  /** The tgsync account this vault uses (or will use). */
  profile(): string {
    const named = this.account().trim();
    return this.host.cfg()?.profile ?? this.joinEntry()?.profile ?? (named ? checkProfileName(named) : currentProfile());
  }

  loggedIn(): boolean { return this.sandbox || hasLogin(this.profile()); }
  /** The Telegram account logged in here, as of its last connect (null: not known yet, or logged out). */
  telegramAccount() { return this.loggedIn() ? telegramMe(this.profile()) : null; }

  /** No Telegram API key yet (none built in, none saved): the person makes their own first. */
  needsApiKey(): boolean { return !SHARED_API && !loadCreds(this.profile()); }

  /** Log in to Telegram: the window asks for phone, code and 2FA password. -> "Name (@user)". */
  async login(adv: Advanced, ask: LoginPrompts): Promise<string> {
    const profile = this.profile(), saved = loadCreds(profile);
    const own: [number, string] | null = adv.apiId.trim() && adv.apiHash.trim() ? [Number(adv.apiId), adv.apiHash.trim()] : null;
    if (own && (!Number.isInteger(own[0]) || own[0] <= 0)) throw new SetupError("The API id is a number (from my.telegram.org → API development tools).");
    const api = own ?? SHARED_API ?? (saved ? [saved.api_id, saved.api_hash] as [number, string] : null);
    if (!api) throw new SetupError("Joining a vault? Paste the invite under “Got an invite?” and tap Join: it brings the API key, no need for one. " +
      "Starting your own vault? First fill in your Telegram API id and hash (my.telegram.org → API development tools).");
    const proxy = adv.proxy.trim() || saved?.proxy || null;
    try { platform().mtcute(proxy); } catch (e) { throw new SetupError(`Proxy: ${(e as Error).message}`); }
    const creds = { api_id: api[0], api_hash: api[1], proxy };
    saveCreds(profile, creds);
    return interactiveLogin(profile, creds, ask);
  }

  /** Log this device out of Telegram, to log in again (maybe as another account). The vault stays set up and the
   *  files stay; it syncs again after a log in. -> false if Telegram could not be told (offline). */
  logout(): Promise<boolean> {
    return this.host.exclusive(async () => {
      await this.host.close(); // the open connection uses the session that ends
      return this.sandbox || logOut(this.profile());
    });
  }

  /** Run `fn` with a Telegram connection (null in the sandbox), under the folder's lock. */
  private online<T>(fn: (tg: TelegramClient | null) => Promise<T>): Promise<T> {
    return this.host.exclusive(() => this.onlineNow(fn));
  }

  private async onlineNow<T>(fn: (tg: TelegramClient | null) => Promise<T>): Promise<T> {
    const release = await platform().lock(this.dir);
    let tg: TelegramClient | null = null;
    try {
      if (!this.sandbox) tg = await connect(this.profile());
      return await fn(tg);
    } finally {
      await tg?.destroy().catch(() => {});
      release();
    }
  }

  private async name(tg: TelegramClient | null): Promise<string> {
    return (tg && (await tg.getMe()).firstName) || this.profile();
  }

  /** Start a new vault here: a private Telegram group named after the vault; files here are uploaded. */
  async create(): Promise<void> {
    if (this.host.cfg()) throw new SetupError("This vault is already set up.");
    const profile = this.profile();
    await this.online(async (tg) => {
      const [ident] = await ensureIdentity(profile);
      const title = this.dir.split(/[\\/]/).pop() || "tgsync vault";
      const link = tg ? (await createGroup(tg, title))[1] : newSandboxGroup();
      const tr = await openGroup(link, tg);
      try {
        const v = await createVault({ files: this.host.files, save: (c) => this.host.saveCfg(c), ident, tr, profile, chat: link, link, name: await this.name(tg) });
        v.engine.free(); // syncing opens the vault afresh each time
      } finally { if (!tg) await tr.close(); }
    });
  }

  /** The join this vault waits on (asked, not let in yet), if any. */
  private joinEntry() {
    return Object.values(mem().joins ?? {}).find((j) => j.folder === this.dir) ?? null;
  }

  /** Asked to join here (or again, after being removed) and not let in yet? (No waiting(): this one is instant.) */
  isWaiting(): boolean { return !!this.joinEntry(); }

  /** Waiting to be let in? null if not. */
  async waiting(): Promise<Waiting | null> {
    const j = this.joinEntry();
    if (!j) return null;
    const [ident] = await ensureIdentity(j.profile);
    return { code: w.shortCode(ident.recipient), id: ident.id };
  }

  /** Stop waiting to be let in: this folder no longer asks to join (the owner may still see the old request). */
  cancelJoin(): void {
    const m = mem();
    for (const [id, j] of Object.entries(m.joins ?? {})) if (j.folder === this.dir) delete m.joins![id];
    memSave(m);
  }

  /** Join with an invite line (pasted, or the saved one). -> Waiting until let in; null once joined
   *  (files downloaded). */
  async join(line?: string): Promise<Waiting | null> {
    const code = (line ?? this.joinEntry()?.code ?? "").trim();
    if (!code) throw new SetupError("Paste the invite your friend sent you.");
    let inv;
    try { inv = decodeInvite(code); } catch (e) { throw new SetupError((e as Error).message); }
    const profile = this.profile();
    const same = await checkJoinFolder(this.host.files, this.host.cfg(), inv.vaultId);
    return this.online(async (tg) => {
      const [ident] = await ensureIdentity(profile);
      const tr = await openGroup(inv.link, tg);
      try {
        const r = await joinStep({
          folder: this.dir, files: this.host.files, save: (c) => this.host.saveCfg(c), ident, tr, profile, inv, code, same,
          who: () => this.name(tg),
        });
        if (r.state === "joined") { r.v.engine.free(); return null; }
        return { code: r.code, id: r.id };
      } finally { if (!tg) await tr.close(); }
    });
  }

  /** Removed from this vault: ask to join it again with the invite this folder joined with. -> as join(). */
  rejoin(): Promise<Waiting | null> { return this.join(this.host.cfg()?.code); }

  /** A pasted invite (the link, or the bare invite), checked here without Telegram. -> [invite line, invite]. */
  checkInvite(pasted: string): [string, Invite] {
    const line = readInvite(pasted).code.trim();
    if (!line) throw new SetupError("Paste the invite link you were sent.");
    try { return [line, decodeInvite(line)]; } catch (e) { throw new SetupError((e as Error).message); }
  }

  /** A new device with an invite: the invite brings the Telegram API key, so log in (phone number and
   *  code) and ask to join in one go. -> as join(). */
  async joinNew(pasted: string, adv: Advanced, ask: LoginPrompts): Promise<Waiting | null> {
    const [line, inv] = this.checkInvite(pasted);
    if (!this.loggedIn()) {
      if (this.needsApiKey() && !(adv.apiId.trim() && adv.apiHash.trim())) {
        if (!inv.api) throw new SetupError("This invite carries no Telegram API key (made by an older tgsync). Ask for a new invite, or fill in your own key below.");
        saveCreds(this.profile(), { api_id: inv.api[0], api_hash: inv.api[1], proxy: adv.proxy.trim() || null });
      }
      await this.login(adv, ask);
    }
    return this.join(line);
  }

  /** This device stops syncing this vault, to start or join another one here. The files stay; the group
   *  and the other members are not touched. tgsync's state for it moves to `.tgsync.was-<time>/` (never synced). */
  leave(): Promise<void> {
    this.last = null;
    this.host.stop(true); // else it waits for a running download to finish
    return this.host.exclusive(async () => {
      const release = await platform().lock(this.dir);
      try {
        const f = this.host.files, stamp = Math.floor(Date.now() / 1000);
        for (const src of [CFG_FILE, ...await stateFiles(f)]) {
          if (!(await f.stat(src))) continue;
          await f.write(src.replace(INTERNAL_DIR, `.tgsync.was-${stamp}`), await f.read(src), Date.now());
          await f.remove(src);
        }
      } finally { release(); }
      await this.host.forget();
      if (await this.host.files.stat(LOG_FILE)) await this.host.files.remove(LOG_FILE); // after forget(): nothing writes it any more
    }).finally(() => this.host.stop(false));
  }

  /** The invite line to send a friend (shown by the settings tab). */
  invite(): Promise<string> {
    const c = loadCreds(this.profile());
    const api: [number, string] | null = c ? [c.api_id, c.api_hash] : SHARED_API, link = this.host.cfg()!.invite;
    const fresh = () => this.host.use((v) => inviteLine(v, this.host.cfg()!, (c) => this.host.saveCfg(c), api), true);
    // the group link is kept and the fingerprint is the first key's: this device's copy makes the same invite, at once
    return link ? this.host.peek(async (v) => inviteFor(v, link, api)).catch(fresh) : fresh();
  }

  /** The invite as a link to send: it opens the web join page, which can hand it to Obsidian. */
  async inviteLink(): Promise<string> {
    return inviteLink(await this.invite(), this.dir.split(/[\\/]/).pop() || "vault");
  }

  /** A password-locked backup of this device's keys, with this vault's invite line. */
  async keyBackup(password: string): Promise<string> {
    const vaults = this.host.cfg() ? [{ name: this.dir.split(/[\\/]/).pop() || "vault", code: await this.invite() }] : [];
    return makeBackup(this.profile(), password, vaults);
  }

  /** Put a backup's keys on this device (before this vault is set up). `inUse`: keys already here may be
   *  in use by a vault (always so in Obsidian: other vaults share them), so other keys are refused.
   *  -> the vaults in the backup; join() with their invite line reconnects one, no one has to let you in. */
  async restoreKeys(text: string, password: string, inUse = true): Promise<BackupVault[]> {
    if (this.host.cfg()) throw new SetupError("This vault is already set up. Restore a key backup before setting a vault up.");
    const b = await readBackup(text, password);
    await restoreBackup(this.profile(), b, inUse);
    return b.vaults;
  }

  /** Members (as the group says now), and people waiting to be let in (only admins can let them in). */
  members() {
    return this.host.use(async (v) => (await v.pull(), { ...team(v), waiting: v.isAdmin ? (await v.pendingRequests()).map(withCode(v.role)) : [] }));
  }

  /** Members as of the last sync, at once (nothing asked of Telegram; no one waiting is known). */
  membersNow() {
    return this.host.peek(async (v) => ({ ...team(v), waiting: [] as Ask[] }));
  }

  /** As of the last sync: your name in this vault, and every file in it (kept by `remember`). */
  last: { me: string; paths: string[] } | null = null;

  /** Keep what `known` gives, from an open vault (each sync does this). */
  remember(v: Vault): void {
    this.last = { me: v.members.find((m) => m.recipient === v.me.recipient)?.name ?? "", paths: v.paths() };
  }

  /** As of the last sync, nothing asked of Telegram: your name in this vault, and every file in it. Before the first
   *  sync since Obsidian started: read from the vault's files. */
  known(): Promise<{ me: string; paths: string[] }> {
    return this.last ? Promise.resolve(this.last) : this.host.peek(async (v) => { this.remember(v); return this.last!; });
  }

  /** Remove a member (by member id): the vault key changes, so they cannot read anything new. */
  remove(id: string): Promise<void> { return this.host.use((v) => v.removeMember(id), true); }
  /** Give a member (by member id) a role; yourself included (a lower one). */
  setRole(id: string, role: Role): Promise<void> { return this.host.use((v) => v.setRole(id, role), true); }

  /** Uploaded versions of a file, newest first (rev, when, who). `fresh`: ask Telegram for news first; else what
   *  this device knows, at once. */
  versions(path: string, fresh = true) {
    return fresh ? this.host.use(async (v) => { await v.fetchChanges(); return v.versions(path); }) : this.host.peek((v) => v.versions(path));
  }

  /** Files deleted from the vault (newest first) that can come back with restore(). `fresh`: as in versions(). */
  deleted(fresh = true, prefix = "", by = "") {
    return fresh ? this.host.use(async (v) => { await v.fetchChanges(); return v.deleted(200, prefix.trim(), by); })
      : this.host.peek((v) => v.deleted(200, prefix.trim(), by));
  }

  /** Bring back version `rev` of `path`; what is there now is uploaded first, so it stays in the history. */
  restore(path: string, rev: string): Promise<void> {
    return this.host.use(async (v) => { await v.pushChanges(); await v.restoreVersion(path, rev); }, true);
  }

  /** Version `rev` of `path` and the file as it is now, as text (null: not a text file, or gone). */
  compare(path: string, rev: string): Promise<{ old: string | null; now: string | null }> {
    return this.host.use(async (v) => {
      const st = await this.host.files.stat(path);
      let now: string | null = null;
      if (st?.type === "file") try { now = new TextDecoder("utf-8", { fatal: true }).decode(await this.host.files.read(path)); } catch { /* binary */ }
      return { old: await v.versionText(path, rev), now };
    });
  }

  /** History entry `rev` of `path` (an upload or a delete): the version uploaded before it (`prev`, null: none) and,
   *  as text (null: not a text file, or not kept), that one (`before`, "" if none) and this upload (`after`). `later`: Telegram is
   *  not connected now, so a text is missing that a later look can show. `first`: the oldest upload of a grouped entry. */
  change(path: string, rev: string, first = rev): Promise<{ prev: string | null; before: string | null; after: string | null; later: boolean }> {
    return this.host.peek(async (v) => { // read only: not after a running sync
      const n = (r: string) => r.split(".").map(Number), [m, i] = n(first);
      const vs = await v.versions(path, Infinity);
      const prev = vs.find((x) => { const [a, b] = n(x.rev); return a < m || (a === m && b < i); })?.rev ?? null;
      // not kept here, or Telegram not connected yet: shown as "cannot be shown", the buttons still work
      let later = false;
      const text = (r: string) => v.versionText(path, r).catch((e) => {
        if (e instanceof OfflineError) later = true;
        else if (!(e instanceof VaultError)) throw e;
        return null;
      });
      const before = prev ? await text(prev) : "", after = vs.some((x) => x.rev === rev) ? await text(rev) : null;
      return { prev, before, after, later };
    });
  }

  /** Who changed what in `prefix` ("" = everywhere), newest first. `fresh`: as in versions(). `skip`, `by`, `gap`: as in Vault.log. */
  history(prefix: string, fresh = true, skip: string[] = [], by = "", gap = 0) {
    return fresh ? this.host.use(async (v) => { await v.fetchChanges(); return v.log(prefix.trim(), 200, skip, by, gap); })
      : this.host.peek((v) => v.log(prefix.trim(), 200, skip, by, gap));
  }

  /** `prefix` back as it was right after history entry `rev`; `dry`: only say what would change.
   *  What is there now is uploaded first, so it stays in the history. */
  /** Take back member `id`'s changes since `since` (seconds; 0: ever); see VaultHost undoAuthor. */
  undoMember(id: string, since: number, dry: boolean, only: string[] | null = null) {
    return this.host.use(async (v) => { if (!dry) await v.pushChanges(); return v.undoAuthor(id, since, dry, only); }, true);
  }

  restoreTo(prefix: string, rev: string, dry: boolean) {
    return this.host.use(async (v) => { if (!dry) await v.pushChanges(); return v.restoreTo(prefix.trim(), rev, dry); }, true);
  }

  /** Let `req` in with `role` (read again first: it may be gone, or found to be posted with two signing keys). */
  async accept(req: JoinRequest, role: Role = "editor"): Promise<void> {
    await this.host.use(async (v) => {
      const now = (await v.pendingRequests()).find((r) => r.recipient === req.recipient);
      if (!now) throw new SetupError(`${req.name || "This person"} is no longer waiting (already let in?).`);
      await v.acceptRequest(now, role);
    }, true);
  }
}
