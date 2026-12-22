// SPDX-License-Identifier: AGPL-3.0-or-later
// Telegram through mtcute (MTProto, your own user account). Files are documents with a `tgs1:<kind>` caption, sends are paced, flood waits slow us down.
// The login is a session string in the profile (`mtcute.session`); nothing native. Node or web: platform().mtcute.
import { BaseTelegramClient, TelegramClient } from "@mtcute/core/client.js";
import { InputMedia, Long, MemoryStorage, MtArgumentError, MtPeerNotFoundError, networkMiddlewares, tl, type Chat, type Message as TgMessage } from "@mtcute/core";
import { caption, parseCaption } from "../protocol.ts";
import { TransportError, type Message, type Transport } from "../transport.ts";
import { env, platform } from "../platform.ts";
import { watchConnection, whileReachable, withConnectLimit } from "./reachable.ts";
import { checkProfileName } from "./home.ts";
import { Pace } from "./pace.ts";

// Telegram does not publish exact limits. Folklore: ~20 messages/minute and ~1/second per chat.
// Defaults sit just under that; when Telegram says "flood wait", the account's Pace (pace.ts) slows everything down.
const SEND_PER_MINUTE = 18;
const SEND_MIN_GAP = 1.2; // seconds between sends
const FETCH_MIN_GAP = 0.3; // seconds between downloads
const MAX_FLOOD_RETRIES = 6;
/** Logging in: how long Telegram may be unreachable before the login says so. */
const LOGIN_OFFLINE_MS = 30_000;
const paces = new WeakMap<TelegramClient, Pace>();
/** The Pace of the account this client is logged in to. */
export const paceOf = (tg: TelegramClient): Pace => paces.get(tg) ?? Pace.memory();

export class NotLoggedIn extends TransportError {}

// ------------------------------------------------------------------ credentials (telegram.json, shared with Python)
export interface Creds { api_id: number; api_hash: string; proxy: string | null }

const credsKey = (profile: string) => `${checkProfileName(profile)}/telegram.json`;

export function loadCreds(profile: string): Creds | null {
  const t = platform().store.get(credsKey(profile));
  if (t === null) return null;
  const d = JSON.parse(t) as { api_id: unknown; api_hash: unknown; proxy?: string | null };
  return { api_id: Number(d.api_id), api_hash: String(d.api_hash), proxy: d.proxy ?? null };
}

export function saveCreds(profile: string, c: Creds): void {
  platform().store.set(credsKey(profile), JSON.stringify(c));
}

// ------------------------------------------------------------------ client and login
const sessionKey = (profile: string) => `${checkProfileName(profile)}/mtcute.session`;
const meKey = (profile: string) => `${checkProfileName(profile)}/telegram-me.json`;

/** The Telegram account this profile logged in with, as of its last connect (no network). */
type TelegramMe = { id: number; name: string; username: string | null };
export function telegramMe(profile: string): TelegramMe | null {
  const t = platform().store.get(meKey(profile));
  return t ? JSON.parse(t) as TelegramMe : null;
}
const keepMe = (profile: string, me: { id: number; displayName: string; username: string | null }) =>
  platform().store.set(meKey(profile), JSON.stringify({ id: me.id, name: me.displayName, username: me.username }));

/** Has this profile an API key and a saved Telegram login? (The login may still have been revoked.) */
export const hasLogin = (profile: string) => !!platform().store.get(sessionKey(profile)) && loadCreds(profile) !== null; // "": logged out

function makeClient(creds: Creds, profile: string): TelegramClient {
  const pace = Pace.of(profile), m = platform().mtcute(creds.proxy);
  const base = new BaseTelegramClient({
    apiId: creds.api_id, apiHash: creds.api_hash,
    storage: new MemoryStorage(),
    crypto: m.crypto,
    platform: m.platform,
    transport: withConnectLimit(m.transport),
    // tgsync reports one clear error instead of mtcute's connection chatter; TGSYNC_DEBUG=1 shows every call
    logLevel: env("TGSYNC_DEBUG") ? 4 : 0,
    updates: false,
    // the default middlewares; a flood wait (also a short one mtcute waits out itself) slows the account down
    // the file connections stay open 10 min, not 1: the first note after a quiet minute need not connect again
    network: { inactivityTimeout: 10 * 60_000, middlewares: networkMiddlewares.basic({ floodWaiter: { onBeforeWait: (_ctx, s) => pace.flood(s) } }) },
  });
  const tg = new TelegramClient({ client: base });
  paces.set(tg, pace);
  watchConnection(tg);
  return tg;
}

function unreachable(profile: string, creds: Creds, e: unknown): TransportError {
  const why = (e as Error)?.message ?? String(e);
  if (creds.proxy) {
    return new TransportError(`Can't reach Telegram through the proxy ${creds.proxy} (${why}).\n` +
      "Is the proxy running? Start it and try again.\n(The proxy is set in tgsync's settings, Advanced.)");
  }
  return new TransportError(`Can't reach Telegram (${why}). Check your internet or VPN.`);
}

/** `code(where)`: `where` says where Telegram sent the login code (codeWhere). `qr`, where a second device can
 *  scan the screen: show a login QR code first (`show` again each time it renews); `phone` resolves when the
 *  person picks the phone number instead and rejects when they cancel; `close` when done. */
export interface LoginPrompts {
  phone(): Promise<string>; code(where: string): Promise<string>; password(): Promise<string>;
  qr?(): { show(url: string): void; phone: Promise<void>; close(): void };
}

/** Where Telegram sent the login code, in words, from its delivery type. */
export function codeWhere(type: string): string {
  switch (type) {
    case "app": return "Telegram sent it as a message from \"Telegram\" in your Telegram app (on your phone or another device where you are logged in)";
    case "sms": case "sms_word": case "sms_phrase": case "firebase": return "Telegram sent it by SMS to your phone";
    case "call": return "Telegram is calling your phone and will read it out";
    case "flash_call": case "missed_call": return "Telegram is calling your phone: the code is the last digits of the calling number";
    case "email": return "Telegram sent it to your login email address";
    case "fragment": return "Telegram sent it to your number on fragment.com";
    default: return "Look in your Telegram app, your SMS and your email";
  }
}

/** Log in on the terminal (phone, code, 2FA password) and save the session. Returns "Name (@user)". */
export async function interactiveLogin(profile: string, creds: Creds, ask: LoginPrompts): Promise<string> {
  const tg = makeClient(creds, profile);
  try {
    let where = "";
    const viaQr = async () => { // -> the user, or null: they picked the phone number
      const q = ask.qr!(), stop = new AbortController();
      try {
        return await Promise.race([
          tg.signInQr({ onUrlUpdated: (url) => q.show(url), password: () => ask.password(), abortSignal: stop.signal }),
          q.phone.then(() => null),
        ]);
      } finally { stop.abort(); q.close(); }
    };
    // a dead network or a blocked Telegram must not leave the login waiting forever (seen on a phone whose VPN dropped)
    const me = (ask.qr && await whileReachable(tg, tg.connect().then(viaQr), LOGIN_OFFLINE_MS, "Then log in again.")
      .catch((e) => { throw wrapConnect(profile, creds, e); })) || await whileReachable(tg, tg.start({
      phone: () => ask.phone(), code: () => ask.code(where), password: () => ask.password(), invalidCodeCallback: () => {},
      codeSentCallback: (sent) => {
        if (sent.type === "email_required") {
          throw new TransportError("Telegram wants this account to have a login email first. Open Telegram on your phone, " +
            "set one up (Settings → Privacy and Security → Login Email), then log in here again.");
        }
        where = codeWhere(sent.type);
      },
    }), LOGIN_OFFLINE_MS, "Then log in again.").catch((e) => { throw wrapConnect(profile, creds, e); });
    platform().store.set(sessionKey(profile), await tg.exportSession());
    keepMe(profile, me);
    return `${me.firstName ?? ""} (@${me.username ?? me.id})`;
  } finally {
    await tg.destroy();
  }
}

/** Network trouble becomes "can't reach Telegram"; anything else keeps its own message. */
function wrapConnect(profile: string, creds: Creds, e: unknown): Error {
  if (e instanceof TransportError) return e;
  if (/^(Login c|C)ancelled\.$/.test((e as Error | null)?.message ?? "")) return e as Error; // the person said no: not a Telegram problem
  if (tl.RpcError.is(e) && /^API_ID_(INVALID|PUBLISHED_FLOOD)$/.test(e.text)) {
    return new TransportError("Telegram does not accept this API key. Copy api_id and api_hash again from my.telegram.org → " +
      "API development tools (or make a new app there), paste both, and log in again.");
  }
  const net = /^E(CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|HOSTUNREACH|NETUNREACH|AI_AGAIN|PIPE)$/.test((e as { code?: string } | null)?.code ?? "") ||
    /ProxyConnectionError|timed? ?out|socket|connection/i.test(`${(e as Error | null)?.name} ${(e as Error | null)?.message}`);
  return net && !tl.RpcError.is(e) ? unreachable(profile, creds, e) : new TransportError(`Telegram: ${(e as Error)?.message ?? e}`);
}

/** Connect with the saved session; NotLoggedIn when there is none or Telegram revoked it. */
export async function connect(profile: string): Promise<TelegramClient> {
  const creds = loadCreds(profile);
  if (!creds) throw new NotLoggedIn("not logged in to Telegram yet; log in from tgsync's settings");
  const session = platform().store.get(sessionKey(profile));
  if (!session) throw new NotLoggedIn("not logged in to Telegram yet; log in from tgsync's settings");
  const tg = makeClient(creds, profile);
  try {
    await tg.importSession(session.trim());
    await whileReachable(tg, (async () => { await tg.connect(); keepMe(profile, await tg.getMe()); })());
  } catch (e) {
    await tg.destroy();
    if (tl.RpcError.is(e) && (e.code === 401 || /AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/.test(e.text))) {
      throw new NotLoggedIn("Telegram logged tgsync out; log in again from tgsync's settings");
    }
    throw wrapConnect(profile, creds, e);
  }
  return tg;
}

/** End this device's Telegram session and forget it here; the API key stays, so logging in again needs no key.
 *  -> false if Telegram could not be told (offline): then it ends only here. */
export async function logOut(profile: string): Promise<boolean> {
  let told = false;
  try {
    const tg = await connect(profile);
    try { await tg.logOut(); told = true; } finally { await tg.destroy().catch(() => {}); }
  } catch { /* offline, or already logged out by Telegram */ }
  platform().store.set(sessionKey(profile), "");
  platform().store.set(meKey(profile), "");
  return told;
}

// ------------------------------------------------------------------ groups
/** Invite link (t.me/+..., t.me/joinchat/...), @username or numeric id -> chat (joins via the link if needed).
 *  `peer` is what `savedPeer` returned on an earlier run. This login keeps no chat list between runs, and
 *  a private group needs its access hash, so the hash is saved; then the link (rate-limited lookups) is rarely used. */
export function resolveChat(tg: TelegramClient, ref: string, peer?: string): Promise<Chat> {
  return whileReachable(tg, resolveChatNow(tg, ref, peer));
}

async function resolveChatNow(tg: TelegramClient, ref: string, peer?: string): Promise<Chat> {
  const [id, hash] = (peer ?? "").split(":");
  if (id && hash) {
    try {
      return await tg.getChat({ _: "inputPeerChannel", channelId: Number(id), accessHash: Long.fromString(hash) });
    } catch { /* left the group, or another login: use the link */ }
  }
  if (/(?:t\.me|telegram\.me)\/(?:joinchat\/|\+)[\w-]+/.test(ref)) {
    try { return await tg.getChat(ref); } catch (e) {
      if (!(e instanceof MtArgumentError)) throw e; // only "You haven't joined" means: join now
    }
    const res = await tg.joinChat(ref);
    if (res.status === "ok") return res.chat;
    throw new TransportError("Joined, but Telegram did not return the chat (the group may require admin approval " +
      "to join). Ask an admin to approve you, then try again.");
  }
  if (!/^-?\d+$/.test(ref)) return tg.getChat(ref);
  try { return await tg.getChat(Number(ref)); } catch (e) {
    // A login that never saw the group (say, the old Python CLI's folder) cannot look it up by number:
    // find it in the account's chat list.
    for await (const d of tg.iterDialogs()) if (d.peer.type === "chat" && d.peer.id === Number(ref)) return d.peer;
    if (!(e instanceof MtPeerNotFoundError)) throw e;
    throw new TransportError("this account is not in the vault's Telegram group (it was deleted, or the account left it)");
  }
}

/** "channelId:accessHash" for a supergroup, to pass to `resolveChat` later. */
export function savedPeer(chat: Chat): string | undefined {
  const p = chat.inputPeer;
  return p._ === "inputPeerChannel" ? `${p.channelId}:${p.accessHash.toString()}` : undefined;
}

/** A private supergroup (everyone can post) and an invite link for it. */
export function createGroup(tg: TelegramClient, title: string): Promise<[Chat, string]> {
  return whileReachable(tg, (async (): Promise<[Chat, string]> => {
    const chat = await tg.createSupergroup({ title, description: "tgsync vault" });
    return [chat, (await tg.exportInviteLink(chat.id)).link];
  })());
}

/** A fresh invite link (needs admin rights in the group). */
export async function exportInvite(tg: TelegramClient, chat: Chat): Promise<string> {
  try { return (await whileReachable(tg, tg.exportInviteLink(chat.id))).link; } catch (e) {
    if (e instanceof TransportError) throw e; // no connection
    throw new TransportError(`cannot create an invite link (${(e as Error).message}); pass --link with the group's link`);
  }
}

// ------------------------------------------------------------------ the transport
/** At most `perMinute` calls a minute, `minGap` s apart, both divided by the account's current Pace. */
class RateLimiter {
  private stamps: number[] = [];
  constructor(private pace: Pace, private perMinute: number, private minGap = 0) {}

  async wait(): Promise<void> {
    for (;;) {
      const now = performance.now() / 1000, f = this.pace.now();
      while (this.stamps.length && now - this.stamps[0] > 60) this.stamps.shift();
      const gap = this.stamps.length ? this.minGap * f - (now - this.stamps.at(-1)!) : 0;
      const window = this.stamps.length >= Math.max(1, Math.floor(this.perMinute / f)) ? 60 - (now - this.stamps[0]) : 0;
      const delay = Math.max(gap, window, (this.pace.until - Date.now()) / 1000);
      if (delay <= 0) { this.stamps.push(performance.now() / 1000); return; }
      await sleep((delay + 0.05) * 1000);
    }
  }
}

/** Does this push from Telegram say the group `channelId` has a message we did not send ourselves? */
export function newIn(u: tl.TypeUpdates, channelId: number, mine: Set<number>): boolean {
  const list = u._ === "updates" || u._ === "updatesCombined" ? u.updates : u._ === "updateShort" ? [u.update] : [];
  return list.some((x) =>
    (x._ === "updateNewChannelMessage" && x.message.peerId?._ === "peerChannel" && x.message.peerId.channelId === channelId && !mine.has(x.message.id)) ||
    (x._ === "updateChannelTooLong" && x.channelId === channelId));
}

const sleep = (ms: number) => new Promise((ok) => window.setTimeout(ok, ms));

export class TelegramTransport implements Transport {
  private sendRl: RateLimiter;
  private fetchRl: RateLimiter;
  private seen = new Map<number, TgMessage>();
  /** Ids this program sent: Telegram also pushes those back, and they are no news. */
  private mine = new Set<number>();
  log: (s: string) => void = () => {};

  constructor(public tg: TelegramClient, public chat: Chat) {
    this.sendRl = new RateLimiter(paceOf(tg), SEND_PER_MINUTE, SEND_MIN_GAP);
    this.fetchRl = new RateLimiter(paceOf(tg), 120, FETCH_MIN_GAP);
  }

  private async retry<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; i < MAX_FLOOD_RETRIES; i++) {
      try {
        return await whileReachable(this.tg, fn());
      } catch (e) {
        if (tl.RpcError.is(e, "FLOOD_WAIT_%d")) {
          paceOf(this.tg).flood(e.seconds);
          this.log(`Telegram flood-wait: sleeping ${e.seconds}s, then slowing down`);
          await sleep((e.seconds + 1) * 1000);
          continue;
        }
        if (tl.RpcError.is(e) && (e.code === 401 || /AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/.test(e.text))) {
          throw new TransportError("Telegram logged tgsync out; log in again from tgsync's settings");
        }
        if (e instanceof TransportError) throw e;
        throw new TransportError(`Telegram error: ${(e as Error)?.message ?? e}`);
      }
    }
    throw new TransportError("Telegram asked tgsync to slow down several times in a row (flood wait). Nothing was lost: " +
      "tgsync tries again later by itself, more slowly.");
  }

  async send(kind: string, data: Uint8Array): Promise<number> {
    await this.sendRl.wait();
    const msg = await this.retry(() => this.tg.sendMedia(this.chat.id,
      InputMedia.document(data, { fileName: "x.bin", caption: caption(kind) })));
    this.mine.add(msg.id);
    return msg.id;
  }

  onNew(fn: () => void): () => void {
    const p = this.chat.inputPeer;
    if (p._ !== "inputPeerChannel") return () => {};
    const h = (u: tl.TypeUpdates) => { if (newIn(u, p.channelId, this.mine)) fn(); };
    this.tg.onServerUpdate.add(h);
    return () => this.tg.onServerUpdate.remove(h);
  }

  async *iterAfter(afterId: number): AsyncIterable<Message> {
    let last = afterId; // after a flood-wait, read on from the last message seen
    for (let floods = 0; ;) {
      const it = this.tg.iterHistory(this.chat.id, { reverse: true, offset: { id: last + 1, date: 0 } })[Symbol.asyncIterator]();
      let r: Awaited<ReturnType<typeof it.next>>;
      for (;;) {
        try {
          r = await whileReachable(this.tg, it.next());
        } catch (e) {
          if (!tl.RpcError.is(e, "FLOOD_WAIT_%d") || ++floods >= MAX_FLOOD_RETRIES) throw e;
          paceOf(this.tg).flood(e.seconds);
          this.log(`Telegram flood-wait while reading the group: sleeping ${e.seconds}s, then slowing down`);
          await sleep((e.seconds + 1) * 1000);
          break;
        }
        if (r.done) return;
        const m = r.value;
        if (m.id <= last) continue;
        last = m.id;
        const kind = parseCaption(m.text);
        if (kind && m.media?.type === "document") {
          this.seen.set(m.id, m);
          yield { id: m.id, kind, mine: m.isOutgoing, size: m.media.fileSize };
        }
      }
    }
  }

  async fetch(id: number): Promise<Uint8Array> {
    await this.fetchRl.wait();
    return this.retry(async () => {
      let m = this.seen.get(id) ?? null;
      this.seen.delete(id);
      if (!m) [m] = await this.tg.getMessages(this.chat.id, id);
      if (!m || m.media?.type !== "document") throw new TransportError(`message ${id} is missing (deleted from the chat?)`);
      return this.tg.downloadAsBuffer(m.media);
    });
  }

  async close(): Promise<void> {
    await this.tg.destroy();
  }
}
