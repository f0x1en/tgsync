// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync web: a notes app in the browser whose vault syncs, end-to-end encrypted, through a private
// Telegram group. No server of its own: the page talks to Telegram over WebSocket, keeps the vault in
// the browser (OPFS) and uses the same engine and Rust core as the Obsidian plugin, so one vault can be
// used from both.
import { Marked, type Tokens } from "marked";
import { applyPatch, createPatch } from "diff";
import { unzipSync, zipSync } from "fflate";
import { VaultHost } from "../host/src/node/host.ts";
import { connect, saveCreds, type LoginPrompts } from "../host/src/node/telegram.ts";
import { QR_HOW, qrCanvas } from "../src/qr.ts";
import { readBackup, restoreBackup } from "../host/src/node/backup.ts";
import { decodeInvite, inviteLink, readInvite } from "../host/src/protocol.ts";
import { Pace } from "../host/src/node/pace.ts";
import { LockBusy, usePlatform } from "../host/src/platform.ts";
import { INTERNAL_DIR, TMP_SUFFIX, makeIgnore, setConfigDir } from "../host/src/paths.ts";
import { OfflineError } from "../host/src/transport.ts";
import { DEVICE_IGNORE_FILE, type Report } from "../host/src/vault.ts";
import { CHOICES, deviceIgnore } from "../src/choices.ts";
import { VaultSetup, withCode, named, ROLE_TEXT, rolesFor, letInRoles, firstRole, type Advanced, type Ask } from "../src/setup.ts";
import type { Role } from "../host/src/protocol.ts";
import { DEMO, VAULTS_DIR, vaultNames, webPlatform } from "./platform.ts";
import { attachFiles, createEditor, format, freshState, replaceText, savedState } from "./editor.ts";
import type { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { createElement as svg, Bold, ChevronsUpDown, ImagePlus, Link, List, SquareCheck, Download, Ellipsis, Eye, File, FileText, FileUp, Folder, FolderInput, FolderOutput, FolderPlus, History, Image, Library, Pencil, Plus, RefreshCw, ScrollText, Search, Settings, TextCursorInput, Trash, Users, type IconNode } from "lucide";

usePlatform(webPlatform);
setConfigDir(".obsidian"); // the same built-in rules as Obsidian vaults: one vault works from both

// ------------------------------------------------------------------ small DOM helpers
type Kids = (Node | string | null | false | undefined)[];
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...kids: Kids): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k in el && typeof v !== "string") (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids) if (c !== null && c !== false && c !== undefined) el.append(c);
  return el;
}
/** A lucide icon; screen readers skip it, the text or label beside it says what it does. */
const icon = (node: IconNode) => svg(node, { class: "ic", "aria-hidden": "true", width: 16, height: 16 }) as unknown as Node;
const $ = (id: string) => document.getElementById(id)!;
const enc = new TextEncoder(), dec = new TextDecoder();
const when = (s: number) => new Date(s * 1000).toLocaleString();
/** "just now", "5 min ago", "3 h ago", "yesterday", then the date. */
function ago(s: number): string {
  const m = Math.round((Date.now() / 1000 - s) / 60);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
  if (m < 48 * 60) return "yesterday";
  return new Date(s * 1000).toLocaleDateString();
}
/** A time as "5 min ago", the full date and time on hover. */
const time = (s: number) => h("time", { title: when(s), datetime: new Date(s * 1000).toISOString() }, ago(s));
const msg = (e: unknown) => (e as Error)?.name === "QuotaExceededError"
  ? "This browser has no room left for tgsync's files. Free space on this device, or remove a vault you no longer use here (its Settings → Remove from this browser), then sync again."
  : (e as Error)?.message || String(e);

/** Long work in the status pill: "Uploading 40 / 300 files". The next state replaces it. */
function progress(text: string): void { $("status").textContent = text; $("status").dataset.state = "syncing"; }

/** One message line at a time; messages of the same moment ("1 uploaded", "1 downloaded") join into it. */
function toast(text: string, ms = 5000): void {
  let t = $("toasts").firstElementChild as HTMLElement | null;
  if (t && Date.now() - Number(t.dataset.at) < 1500) t.textContent = `${t.textContent!.replace(/[^.!?]$/, "$&.")} ${text}`;
  else { t?.remove(); const n = h("div", { class: "toast", role: "status", title: "Tap to close", onclick: () => n.remove() }, text); $("toasts").append(n); t = n; }
  t.dataset.at = String(Date.now());
  clearTimeout(Number(t.dataset.timer));
  const el = t;
  t.dataset.timer = String(setTimeout(() => el.remove(), ms));
}

/** Formatting buttons under the editor (phones only, see style.css). They keep the focus in the text. */
function formatBar(view: EditorView): HTMLElement {
  const b = (ic: IconNode, label: string, run: () => void) => h("button", { type: "button", class: "icon", title: label, "aria-label": label, onpointerdown: (e: Event) => e.preventDefault(), onclick: run }, icon(ic));
  return h("div", { class: "fmt", role: "toolbar", "aria-label": "Formatting" },
    b(Bold, "Bold", () => format(view, "bold")), b(List, "List", () => format(view, "list")), b(SquareCheck, "Checkbox", () => format(view, "task")),
    b(Link, "Link to a note", () => format(view, "link")),
    b(ImagePlus, "Add a picture", () => { const i = h("input", { type: "file", accept: "image/*", multiple: true, onchange: () => void attachFiles(view, [...(i.files ?? [])]) }); i.click(); }));
}

/** A small pop-up menu; a choice closes it. "-" is a divider. */
function menu(label: string | Node, title: string, items: (HTMLElement | "-")[]): HTMLElement {
  const d = h("details", { class: "menu" }, h("summary", { title, "aria-label": title }, label));
  d.append(h("div", { class: "menu-list" }, ...items.map((i) => i === "-" ? h("hr") : i)));
  d.addEventListener("click", (e) => { if ((e.target as HTMLElement).closest(".menu-list button")) d.open = false; });
  return d;
}
document.addEventListener("click", (e) => { // a click elsewhere closes open menus
  for (const m of document.querySelectorAll<HTMLDetailsElement>("details.menu[open]")) if (!m.contains(e.target as Node)) m.open = false;
});

/** A dialog; `build` fills it and gets `close(value)`. -> the value (null if dismissed). */
function modal<T>(title: string, build: (body: HTMLElement, close: (v: T | null) => void) => void, wide = false): Promise<T | null> {
  return new Promise((resolve) => {
    const d = h("dialog", { class: wide ? "wide" : "" });
    const body = h("div", { class: "body", tabindex: 0 }); // focusable: a long body scrolls with the keyboard too
    const close = (v: T | null) => { d.close(); d.remove(); resolve(v); };
    d.append(h("header", {}, h("h2", {}, title), h("button", { class: "ghost", "aria-label": "Close", onclick: () => close(null) }, "✕")), body);
    d.addEventListener("cancel", (e) => { e.preventDefault(); close(null); });
    document.body.append(d);
    build(body, close);
    d.showModal();
  });
}

function ask(title: string, label: string, opts: { type?: string; value?: string; hint?: string; ok?: string; placeholder?: string } = {}): Promise<string | null> {
  return modal<string>(title, (body, close) => {
    const input = h("input", { type: opts.type ?? "text", value: opts.value ?? "", autocomplete: "off", dir: "auto", placeholder: opts.placeholder ?? "" });
    const form = h("form", { onsubmit: (e: Event) => { e.preventDefault(); close(input.value.trim()); } },
      h("label", {}, label, input), opts.hint ? h("p", { class: "hint" }, opts.hint) : null,
      h("div", { class: "row end" }, h("button", { type: "button", class: "ghost", onclick: () => close(null) }, "Cancel"), h("button", { type: "submit" }, opts.ok ?? "OK")));
    body.append(form);
    setTimeout(() => input.focus(), 0);
  });
}

async function confirmBox(title: string, text: string, ok: string, danger = false): Promise<boolean> {
  return !!(await modal<boolean>(title, (body, close) => {
    body.append(h("p", {}, text), h("div", { class: "row end" },
      h("button", { class: "ghost", onclick: () => close(false) }, "Cancel"),
      h("button", { class: danger ? "danger" : "", onclick: () => close(true) }, ok)));
  }));
}

/** Run `fn` with `b` disabled; a problem becomes a toast. */
async function busy(b: HTMLButtonElement | null, fn: () => Promise<unknown>): Promise<void> {
  if (b) b.disabled = true;
  try { await fn(); } catch (e) { toast(msg(e), 10_000); } finally { if (b) b.disabled = false; }
}

// ------------------------------------------------------------------ markdown preview
const TEXT_EXT = /\.(md|markdown|txt|csv|json|css|js|ts|html|xml|yml|yaml|canvas)$/i;
const IMG_EXT = /\.(png|jpe?g|gif|bmp|svg|webp|avif)$/i;
const MIME: Record<string, string> = { pdf: "application/pdf", svg: "image/svg+xml", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
const ext = (p: string) => p.slice(p.lastIndexOf(".") + 1).toLowerCase();
const isText = (p: string) => TEXT_EXT.test(p);
/** Drag-and-drop type of a vault path being moved in the file list. */
const DRAG = "application/x-tgsync-path";
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));

const ALLOWED = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "A", "IMG", "CODE", "PRE", "BLOCKQUOTE", "EM", "STRONG", "DEL",
  "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "HR", "BR", "INPUT", "SPAN", "DIV"]);
const ATTRS = new Set(["href", "src", "alt", "title", "type", "checked", "disabled", "align", "start", "class", "dir"]);
const BLOCKS = new Set(["P", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "BLOCKQUOTE", "TD", "TH"]);

const md = new Marked({ gfm: true, breaks: true });
// Notes come from other members: raw HTML in them is shown as text, never run.
md.use({ renderer: { html: (t: Tokens.HTML | Tokens.Tag) => t.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") } });

/** Notes and files of the open vault, for [[links]]. */
let allPaths: string[] = [];

/** A path in a Markdown link: also "(" and ")", which would end the link. */
const linkEnc = (p: string) => encodeURIComponent(p).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** "a/b/../c.png" -> "a/c.png" (null if it leaves the vault). */
function joinPath(dir: string, rel: string): string | null {
  const out: string[] = [];
  for (const x of `${dir}/${rel}`.split("/")) {
    if (!x || x === ".") continue;
    if (x === "..") { if (!out.length) return null; out.pop(); } else out.push(x);
  }
  return out.join("/");
}

/** `[[name]]` -> the vault path it means (exact path, else the file with that name), or null. */
function resolveLink(name: string, paths = allPaths): string | null {
  const n = name.trim();
  for (const c of [n, `${n}.md`]) if (paths.includes(c)) return c;
  const want = [n, `${n}.md`].map((x) => baseName(x).toLowerCase());
  return paths.find((p) => want.includes(baseName(p).toLowerCase())) ?? null;
}

/** The text of a note that was at `was` and is now at `now`, after files moved (`moved`: old path -> new path;
 *  `before`/`after`: the vault's files): each [[link]] and Markdown link that no longer finds its file points to
 *  where it went. [[links]] take the shortest form that finds it (as Obsidian does); #heading, |alias, |size stay.
 *  Links in code (``` or ~~~ blocks, `inline`) are text, not links: they stay as written, as in Obsidian. */
function relink(text: string, was: string, now: string, moved: Map<string, string>, before: string[], after: string[]): string {
  const find = (raw: string, wiki: boolean, note: string, paths: string[]) => {
    const near = wiki ? null : joinPath(dirOf(note), raw); // a Markdown link: next to the note first
    return near && paths.includes(near) ? near : resolveLink(raw, paths);
  };
  const fix = (raw: string, wiki: boolean): string | null => { // -> the new target, or null: leave the link
    const old = find(raw, wiki, was, before);
    if (!old) return null;
    const to = moved.get(old) ?? old;
    if (find(raw, wiki, now, after) === to) return null;
    if (!wiki) return to;
    const short = to.replace(/\.md$/i, "");
    return resolveLink(baseName(short), after) === to ? baseName(short) : short;
  };
  const links = (part: string) => part
    .replace(/(!?)\[\[([^\]|#^\n]+)([#^][^\]|\n]*)?(\|[^\]\n]*)?\]\]/g, (all, bang: string, t: string, sub = "", alias = "") => {
      const to = fix(t, true);
      return to === null ? all : `${bang}[[${to}${sub}${alias}]]`;
    })
    .replace(/(!?\[[^\]\n]*\]\()(<[^>\n]+>|[^()\s]+)\)/g, (all, head: string, t: string) => {
      const angle = t.startsWith("<"), inner = angle ? t.slice(1, -1) : t;
      const hash = inner.indexOf("#"), path = hash < 0 ? inner : inner.slice(0, hash), tail = hash < 0 ? "" : inner.slice(hash);
      if (!path || /^[a-z]+:/i.test(path)) return all;
      let raw = path;
      try { raw = decodeURIComponent(path); } catch { /* as written */ }
      const to = fix(raw, false);
      if (to === null) return all;
      return `${head}${angle ? `<${to}${tail}>` : to.replace(/[ ()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`) + tail})`;
    });
  // split keeps the code pieces at odd places; an unclosed fence runs to the end, as Markdown reads it
  return text.split(/(^```[\s\S]*?(?:^```.*$|(?![\s\S]))|^~~~[\s\S]*?(?:^~~~.*$|(?![\s\S]))|`[^`\n]+`)/m)
    .map((part, i) => (i % 2 ? part : links(part))).join("");
}

/** Markdown -> safe DOM: only an allow-list of tags and attributes stays (CSP blocks scripts as well). */
function renderMarkdown(text: string): HTMLElement {
  const pre = text
    // ![[pic.png]], ![[pic.png|200]] (200 px wide); ![[Some note]] is shown as a link to it
    .replace(/!\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, t: string, opt?: string) => {
      const p = resolveLink(t) ?? t;
      if (!IMG_EXT.test(p)) return `[${t}](tgsync:${linkEnc(p)})`;
      const w = /^\s*(\d+)(?:x\d+)?\s*$/.exec(opt ?? "")?.[1];
      return `![${t}](tgsync:${linkEnc(p)}${w ? `#${w}` : ""})`;
    })
    .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, t: string, alias?: string) => `[${alias || t}](tgsync:${linkEnc(resolveLink(t) ?? t)})`)
    // Obsidian takes ![](my file.png) with plain spaces; Markdown needs it as ![](<my file.png>)
    .replace(/(!?\[[^\]\n]*\])\(([^()<>\n"]* [^()<>\n"]*)\)/g, "$1(<$2>)");
  // parsed into an inert document: nothing in it runs or loads until walk() has cleaned it
  const doc = new DOMParser().parseFromString(md.parse(pre, { async: false }), "text/html");
  const walk = (el: Element | DocumentFragment) => {
    for (const c of [...el.children]) {
      if (!ALLOWED.has(c.tagName)) { c.replaceWith(document.createTextNode(c.textContent ?? "")); continue; }
      for (const a of [...c.attributes]) if (!ATTRS.has(a.name)) c.removeAttribute(a.name);
      if (c.tagName === "A") {
        const href = c.getAttribute("href") ?? "";
        if (!/^(https?:|mailto:|tgsync:|#)/i.test(href)) c.removeAttribute("href");
        else if (/^https?:/i.test(href)) { c.setAttribute("target", "_blank"); c.setAttribute("rel", "noopener noreferrer"); }
      }
      if (c.tagName === "INPUT" && c.getAttribute("type") !== "checkbox") { c.remove(); continue; }
      if (c.tagName === "IMG") { c.setAttribute("data-src", c.getAttribute("src") ?? ""); c.removeAttribute("src"); } // loaded only from the vault, below
      if (BLOCKS.has(c.tagName)) c.setAttribute("dir", "auto");
      // a table's cells (a list's items) carry their own dir, which dir="auto" on the table skips: take its first letter instead
      if (c.tagName === "TABLE" || c.tagName === "UL" || c.tagName === "OL") c.setAttribute("dir", /^[^A-Za-z\u0590-\u08ff]*[\u0590-\u08ff]/.test(c.textContent ?? "") ? "rtl" : "ltr");
      walk(c);
    }
  };
  walk(doc.body);
  const out = h("div", { class: "preview" });
  out.append(...doc.body.childNodes);
  return out;
}

// ------------------------------------------------------------------ settings (this browser)
interface Settings { auto: boolean; every: number; refused: string[]; skip: string[]; skipFolders: string; account: string }
const DEFAULTS: Settings = { auto: true, every: 30, refused: [], skip: [], skipFolders: "", account: "" };
const settingsKey = (v: string) => `tgsync-web/${DEMO ? "demo-" : ""}vault/${v}`;
/** Where "Logged in as …" is remembered for an account. */
const meKey = (profile: string) => `tgsync-web/me/${profile}`;
const LAST = DEMO ? "tgsync-web/demo-last" : "tgsync-web/last";
const loadSettings = (v: string): Settings => ({ ...DEFAULTS, ...JSON.parse(localStorage.getItem(settingsKey(v)) ?? "{}") as Partial<Settings> });

function applyTheme(): void {
  const t = localStorage.getItem("tgsync-web/theme") ?? "auto";
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}

type State = "synced" | "syncing" | "offline" | "paused" | "not set up" | "waiting" | "removed" | "error" | "busy";
type Door = "host" | "join" | "backup";

// ------------------------------------------------------------------ the app
class App {
  vault: string | null = null;
  host: VaultHost | null = null;
  setup!: VaultSetup;
  settings: Settings = { ...DEFAULTS };
  state: State = "synced";
  lastError = "";
  /** The last problem shown as a message (not shown again on every automatic sync). */
  private told = "";
  /** We are a viewer in the open vault (as of the last sync): nothing we change is uploaded. */
  readOnly = false;
  activity: [number, string][] = [];
  pending: Ask[] = [];
  /** The open file: its text as last read from or written to the vault (`base`), and unsaved typing. */
  open: { path: string; base: string; dirty: boolean; mode: "edit" | "preview" } | null = null;
  editor: EditorView | null = null;
  /** Ctrl+Z past the start of this session: which uploaded version is shown (`i`: index in `revs`, newest
   *  first) and the editor as it was before (`top`), to come back to. Null: the current text. */
  private walk: { path: string; top: EditorState; revs: { rev: string; ts: number; who: string }[]; i: number; texts: Map<string, string | null> } | null = null;
  /** Each note's editor state with its undo history, for this session, when another note is opened. */
  private histories = new Map<string, { doc: string }>();
  private running: Promise<void> | null = null;
  private again = false;
  private editTimer = 0;
  private saveTimer = 0;
  private pollTimer = 0;
  private lastAsk = 0;
  private lastJoinTry = 0;
  private blobs: string[] = [];
  private filter = "";

  async start(): Promise<void> {
    applyTheme();
    void navigator.storage.persist?.(); // ask the browser not to clear the vault when space runs low
    $("status").addEventListener("click", () => this.clickStatus());
    $("menu").addEventListener("click", () => this.drawer(!document.body.classList.contains("drawer")));
    document.addEventListener("keydown", (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyN" && this.host?.cfg()) { e.preventDefault(); void this.newNote(); return; } // Ctrl+N belongs to the browser
      if (e.key !== "Escape") return;
      const open = document.querySelector<HTMLDetailsElement>("details.menu[open]");
      if (open) { open.open = false; open.querySelector("summary")?.focus(); return; } // Esc closes a menu, back on its button
      if (document.body.classList.contains("drawer")) this.drawer(false);
    });
    window.addEventListener("focus", () => this.autoSync());
    window.addEventListener("beforeunload", (e) => { if (this.open?.dirty) { void this.saveNow(); e.preventDefault(); } });
    // Demo: only the vault in the link, so a second tab opened on ?demo gets the doors (to play another person).
    // an invite link (#invite=…): its join page, filled in; the invite leaves the address bar
    const opened = () => {
      if (!location.hash.startsWith("#invite=")) return null; // not #view (the skip link)
      const got = readInvite(location.hash);
      history.replaceState(null, "", location.pathname + location.search);
      return got;
    };
    window.addEventListener("hashchange", () => { const got = opened(); if (got) void this.home("join", "", got); });
    const link = opened();
    const want = new URLSearchParams(location.search).get("vault") ?? (DEMO ? null : localStorage.getItem(LAST));
    if (link) await this.home("join", "", link);
    else if (want && (await vaultNames()).includes(want)) await this.openVault(want);
    else await this.home();
  }

  // ---------------------------------------------------------------- vaults in this browser, and the 3 doors
  /** The vaults in this browser and the 3 doors (start, join, key backup); with `door`, that door's page.
   *  `name`: a vault here that was never set up, filled in on the door pages. */
  async home(door: Door | null = null, name = "", link: { code: string; name: string } | null = null): Promise<void> {
    await this.closeVault();
    document.title = "tgsync web";
    $("vault-name").textContent = "tgsync web";
    document.getElementById("vault-menu")?.remove();
    $("actions").replaceChildren(h("button", { onclick: () => void this.settingsDialog() }, icon(Settings), "Settings"));
    $("status").textContent = "";
    $("side").replaceChildren();
    document.body.classList.add("no-side");
    this.drawer(false);
    if (door) { await this.doorPage(door, name, link); return; }
    const names = await vaultNames();
    const open = (d: Door, title: string, text: string) => h("button", { class: "door", onclick: () => void this.home(d, name) },
      h("span", { class: "door-title" }, title), h("span", { class: "door-text" }, text));
    $("view").replaceChildren(h("div", { class: "page home" },
      h("h1", {}, names.length ? "Your vaults" : "Notes you share through Telegram"),
      h("p", { class: "lead" }, "A vault is a folder of notes. It lives in this browser and syncs, end-to-end encrypted, through a private Telegram group with your friends."),
      DEMO ? h("p", { class: "note" }, "Demo mode: groups live in this browser, not on Telegram. To play a second person, open a second tab, pick a door and open “Use another account”.") : null,
      names.length ? h("ul", { class: "vaults" }, ...names.map((n) => {
        const seen = JSON.parse(localStorage.getItem(`tgsync-web/seen/${n}`) ?? "null") as { files: number; at: number } | null;
        return h("li", {}, h("button", { class: "cover", onclick: () => this.openVault(n) }, h("span", { class: "cover-name", dir: "auto" }, n),
          h("span", { class: "cover-facts" }, seen ? `${seen.files} ${seen.files === 1 ? "file" : "files"}` : "Not synced yet", seen ? h("span", {}, "synced ", time(seen.at)) : null)));
      })) : null,
      h("h2", { class: "start" }, name ? `Set up ${name}` : names.length ? "Another vault" : "Start here"),
      h("div", { class: "doors" },
        open("host", "Start a new vault", "You own it: it gets a private Telegram group, and you decide who joins."),
        open("join", "Join with an invite", "A member sent you an invite."),
        open("backup", "I have a key backup", "This browser lost your vaults, or this is a new device: the backup brings them back.")),
    ));
  }

  /** One door's page: what it needs, then one button that logs in (if needed) and starts, joins or restores. */
  private async doorPage(door: Door, preset: string, link: { code: string; name: string } | null = null): Promise<void> {
    const names = await vaultNames();
    let account = "";
    // who would log in, before any vault is made (no folder: nothing to read)
    const probe = () => new VaultSetup("", { cfg: () => null } as unknown as VaultHost, () => account);
    const free = (base: string) => { for (let i = 1; ; i++) { const n = i === 1 ? base : `${base} ${i}`; if (!names.includes(n)) return n; } };
    const nameIn = h("input", { value: preset, placeholder: "for example Team notes", maxlength: 60, dir: "auto", "aria-label": "Vault name" });
    const checkName = () => {
      const n = nameIn.value.trim();
      if (!n) { nameIn.focus(); throw new Error("Give the vault a name."); }
      if (!/^[^/\\:*?"<>|.][^/\\:*?"<>|]{0,59}$/.test(n)) throw new Error("Use a name without / \\ : * ? \" < > | and not starting with a dot.");
      if (n !== preset && names.includes(n)) throw new Error(`A vault named ${n} is already in this browser. Pick another name.`);
      return n;
    };
    const invite = h("textarea", { rows: 3, placeholder: "Paste the invite link here", spellcheck: false, "aria-label": "Invite" });
    const apiId = h("input", { inputmode: "numeric", placeholder: "api_id", "aria-label": "API id" });
    const apiHash = h("input", { placeholder: "api_hash", autocomplete: "off", "aria-label": "API hash" });
    const picked: File[] = [];
    const pickNote = h("span", { class: "hint" }, "Optional: an Obsidian vault, say. You can also bring notes in later.");
    const pick = h("button", { class: "quiet", onclick: () => {
      const i = h("input", { type: "file", multiple: true });
      i.webkitdirectory = true;
      i.addEventListener("change", () => { picked.splice(0, picked.length, ...(i.files ?? [])); pickNote.textContent = `${picked.length} files picked: the vault's first upload.`; });
      i.click();
    } }, "Import a folder");
    const backup = h("textarea", { rows: 3, placeholder: "-----BEGIN AGE ENCRYPTED FILE-----", spellcheck: false, "aria-label": "Key backup" });
    const backupFile = h("input", { type: "file", accept: ".txt,text/plain", "aria-label": "Key backup file", onchange: async () => {
      const f = backupFile.files?.[0];
      if (f) backup.value = await f.text();
    } });
    const pw = h("input", { type: "password", autocomplete: "current-password", placeholder: "Its password", "aria-label": "Backup password" });
    const keyBox = h("div", {});
    const login = h("div", { class: "row" });
    const verb = { host: "start", join: "join", backup: "restore" }[door];
    // joining: no name to invent; the vault's own (from the link), made unique in this browser
    const joinAs = (got: { name: string }) => preset || free(got.name.replace(/[/\\:*?"<>|]/g, " ").replace(/^[\s.]+/, "").trim().slice(0, 50) || "Shared vault");
    const go = h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => {
      const got = link ?? readInvite(invite.value);
      if (door === "join") nameIn.value = joinAs(got);
      return this.doorAction(door, {
      account, checkName, invite: door === "join" ? got.code : invite.value, apiId: apiId.value, apiHash: apiHash.value, picked, backup: backup.value, password: pw.value, hereAlready: names.length > 0,
    }); }) });
    const draw = () => { // the parts that depend on the account: logged in? an API key needed?
      const s = probe(), inNow = s.loggedIn();
      go.textContent = inNow ? verb[0].toUpperCase() + verb.slice(1) : `Log in and ${verb}`;
      keyBox.replaceChildren(...(door === "host" && !DEMO && s.needsApiKey() ? [
        h("label", {}, "Your Telegram API key", h("div", { class: "row" }, apiId, apiHash)),
        h("p", { class: "hint" }, "Needed once in this browser. Get it at my.telegram.org: API development tools, create an app (any name).")] : []));
      login.replaceChildren(...(DEMO || !inNow ? [] : [
        h("span", { class: "grow hint", dir: "auto" }, `Logged in as ${localStorage.getItem(meKey(s.profile())) ?? "your Telegram account"}`),
        h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          if (!(await confirmBox("Log out", "Log out of Telegram in this browser? Syncing stops until you log in again.", "Log out"))) return;
          await this.logOut(s.profile());
          draw();
        }) }, "Log out")]));
    };
    const other = h("details", { class: "more" }, h("summary", {}, "Use another account"),
      h("label", {}, "Account name. Each name keeps its own Telegram login in this browser; empty is the usual one.",
        h("input", { placeholder: "for example work", onchange: (e: Event) => { account = (e.target as HTMLInputElement).value.trim(); draw(); } })));
    draw();
    const nameField = h("label", {}, "Name in this browser", nameIn);
    const page: Record<Door, [string, string, Node[]]> = {
      host: ["Start a new vault", "You become its owner: it gets its own private Telegram group, and you decide who joins.",
        [nameField, keyBox, h("div", { class: "tools-line" }, pick, pickNote)]],
      join: link ? [`Join ${joinAs(link)}`, "You were invited. Ask to join: one of the vault's admins then lets you in.",
        [h("p", { class: "hint" }, "Using the Obsidian app? ", h("a", { href: `obsidian://tgsync?${new URLSearchParams({ invite: link.code, name: link.name })}` }, "Open in Obsidian"), " instead.")]]
        : ["Join with an invite", "Paste the invite link a member sent you. One of the vault's admins then lets you in.",
        [h("label", {}, "Invite", invite)]],
      backup: ["I have a key backup", "Your vaults come back by name, with your old rights: no one has to let you in. Stop using the old device if you still have it.",
        [h("label", {}, "Key backup (the file, or its text)", backupFile, backup), h("label", {}, "Its password", pw)]],
    };
    const [title, intro, fields] = page[door];
    $("view").replaceChildren(h("div", { class: "page door-page" },
      h("button", { class: "quiet back", onclick: () => void this.home(null, preset) }, "Back"),
      h("h1", {}, title),
      h("p", { class: "hint" }, intro),
      h("div", { class: "panel" }, ...fields, login, h("div", { class: "row end" }, go), other)));
    (door === "backup" ? backupFile : door === "join" ? (link ? go : invite) : nameIn).focus();
  }

  /** A door's button: log in if needed, then start, join or restore. The vault appears only if it works. */
  private async doorAction(door: Door, d: { account: string; checkName: () => string; invite: string; apiId: string; apiHash: string;
    picked: File[]; backup: string; password: string; hereAlready: boolean }): Promise<void> {
    const logIn = async (invite = "") => { if (!this.setup.loggedIn()) await this.logIn({ invite, apiId: d.apiId, apiHash: d.apiHash }); };
    if (door === "host") {
      await this.enter(d.checkName(), d.account, async () => {
        await logIn();
        await this.setup.create();
        if (d.picked.length) await this.importFiles(d.picked, true);
      });
      toast("Vault started. Invite people with the Invite button.");
      return;
    }
    if (door === "join") {
      const code = d.invite.trim();
      if (!code) throw new Error("Paste the invite your friend sent you.");
      try { decodeInvite(code); } catch { throw new Error("That is not a whole tgsync invite. Copy all of it from the message, and paste it again."); }
      await this.enter(d.checkName(), d.account, async () => { await logIn(code); await this.setup.join(code); });
      return;
    }
    const b = await readBackup(d.backup, d.password);
    const set = new Set<string>();
    for (const n of await vaultNames()) if (await new VaultHost(n).load()) set.add(n);
    const todo = b.vaults.filter((v) => !set.has(v.name)), skipped = b.vaults.filter((v) => set.has(v.name)).map((v) => v.name);
    await restoreBackup(new VaultSetup("", { cfg: () => null } as unknown as VaultHost, () => d.account).profile(), b, d.hereAlready);
    if (!todo.length) {
      toast(skipped.length ? `Keys restored. ${skipped.join(", ")} is already here and syncing.` : "Keys restored. Join your vault with its invite: you are in at once.", 15_000);
      if (!skipped.length) await this.home("join");
      return;
    }
    for (const [i, v] of todo.entries()) await this.enter(v.name, d.account, async () => { if (i === 0) await logIn(v.code); await this.setup.join(v.code); });
    if (todo.length > 1) await this.openVault(todo[0].name);
    toast(`Keys restored. ${todo.map((v) => v.name).join(", ")} is back.${skipped.length ? ` ${skipped.join(", ")} was already here: left as it is.` : ""}`, 15_000);
  }

  /** Run a door's action in vault `name` (made for it if new). If it fails before the vault is set up, a vault
   *  made for it goes again; if it works, the vault opens and syncs. */
  private async enter(name: string, account: string, fn: () => Promise<unknown>): Promise<void> {
    const fresh = !(await vaultNames()).includes(name);
    this.vault = name;
    this.settings = { ...loadSettings(name), account };
    this.host = new VaultHost(name);
    await this.host.load();
    this.setup = new VaultSetup(name, this.host, () => this.settings.account);
    try { await fn(); } catch (e) {
      const keep = !fresh || !!this.host.cfg() || this.setup.isWaiting();
      await this.closeVault();
      if (!keep) await (await (await navigator.storage.getDirectory()).getDirectoryHandle(VAULTS_DIR)).removeEntry(name, { recursive: true }).catch(() => {});
      throw e;
    }
    this.saveSettings();
    await this.openVault(name);
    if (this.host?.cfg()) await this.sync(true);
  }

  /** Phones: the files and the vault menu slide over the page. */
  drawer(open: boolean): void {
    document.body.classList.toggle("drawer", open);
    $("menu").setAttribute("aria-expanded", String(open));
    $("menu").textContent = open ? "✕" : "☰";
  }

  async openVault(name: string): Promise<void> {
    await this.closeVault();
    this.vault = name;
    localStorage.setItem(LAST, name);
    history.replaceState(null, "", `?${DEMO ? "demo&" : ""}vault=${encodeURIComponent(name)}`);
    this.settings = loadSettings(name);
    this.host = new VaultHost(name);
    await this.host.load();
    this.host.onNews(() => this.autoSync());
    this.host.progress = (verb, done, total) => { if (total >= 20) progress(`${verb} ${done} / ${total} files`); };
    this.setup = new VaultSetup(name, this.host, () => this.settings.account);
    if (!this.host.cfg() && !this.setup.isWaiting()) { await this.home(null, name); return; } // never set up: the doors, its name filled in
    $("vault-name").textContent = name;
    document.title = `${name} · tgsync web`;
    await this.render();
    this.schedule();
    this.autoSync();
  }

  private async closeVault(): Promise<void> {
    await this.saveNow();
    this.stopTimers();
    await this.host?.close();
    this.host = null;
    this.vault = null;
    this.open = null;
    this.editor = null;
    this.activity = [];
    this.pending = [];
    this.filter = ""; // a search belongs to the vault it was typed in
  }

  saveSettings(): void { if (this.vault) localStorage.setItem(settingsKey(this.vault), JSON.stringify(this.settings)); }

  /** Set up: the workspace. Not yet: join or start. */
  async render(): Promise<void> {
    if (!this.host) return;
    const inside = !!this.host.cfg() && !this.setup.isWaiting() && this.state !== "removed";
    document.body.classList.toggle("no-side", !inside);
    this.renderActions();
    if (!inside) { $("side").replaceChildren(); await this.renderSetup(); return; }
    await this.refreshTree();
    if (this.open) await this.openFile(this.open.path, this.open.mode);
    else this.welcome();
  }

  private renderActions(): void {
    const set = !!this.host?.cfg();
    const b = (ic: IconNode, text: string, fn: () => void, title = text, extra: Node | null = null) => h("button", { title, onclick: () => { this.drawer(false); fn(); } }, icon(ic), text, extra);
    const n = this.pending.length;
    const items = [set && b(RefreshCw, "Sync now", () => void this.sync(true), "Upload your changes and get everyone else's"),
        set && b(Users, "Members", () => void this.membersDialog(), n ? `${n} waiting to join` : "Members and invites", n ? h("span", { class: "badge" }, String(n)) : null),
        set && b(History, "Put things back", () => void this.putBackDialog(), "Undo someone's changes, go back to an earlier point, or bring back a deleted file"),
        b(ScrollText, "Sync log", () => void this.logDialog()),
        b(Settings, "Settings", () => void this.settingsDialog()),
        b(Library, "All vaults", () => void this.home(), "All vaults in this browser")].filter((x): x is HTMLButtonElement => !!x);
    document.getElementById("vault-menu")?.remove();
    if (!set) { $("actions").replaceChildren(...items); return; }
    // a working vault: everything about the vault sits in one menu under its name, the files get the room;
    // inviting is the one thing kept in sight, and a request to join shows above the files
    $("actions").replaceChildren(h("button", { class: "invite", onclick: () => { this.drawer(false); void this.inviteDialog(); } }, icon(Users), "Invite"));
    this.renderAsks();
    const m = menu(h("span", { class: "vm" }, h("span", { class: "vm-name", dir: "auto" }, this.vault ?? ""), n ? h("span", { class: "badge" }, String(n)) : null, icon(ChevronsUpDown)),
      `${this.vault}${n ? ` ${n}` : ""}: vault menu (members, put things back, settings)`, [...items.slice(0, -1), "-", items[items.length - 1]]);
    m.id = "vault-menu";
    $("vault-name").after(m);
  }

  /** "bob (code) wants to join: Let in / Refuse", for admins, above the files; Members has the role choice. */
  private renderAsks(): void {
    const r = this.pending[0];
    if (!r || !this.host?.cfg()) { $("asks").replaceChildren(); return; }
    const who = r.fromMe ? `Your device (${r.code})` : named(r.name, r.code);
    const act = (text: string, fn: () => Promise<unknown>, cls: string) => h("button", { class: cls,
      onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => { await fn(); await this.lookForRequests(true); }) }, text);
    $("asks").replaceChildren(h("div", { class: "ask", role: "status" },
      h("p", { dir: "auto" }, h("strong", {}, who), " wants to join.", this.pending.length > 1 ? ` ${this.pending.length - 1} more in Members.` : ""),
      h("p", { class: "hint" }, "Check the code with them before you let them in."),
      h("div", { class: "row" },
        act("Let in", async () => { const role = firstRole(r); await this.setup.accept(r, role); toast(`${r.name || "They"} can sync now, as ${ROLE_TEXT[role][0].toLowerCase()}. Change it in Members.`); }, ""),
        act("Refuse", async () => { this.settings.refused.push(r.recipient); this.saveSettings(); }, "ghost danger"))));
  }

  /** The invite link: copied at once, and shown to copy by hand. */
  async inviteDialog(): Promise<void> {
    await modal<void>("Invite someone", (body) => {
      const out = h("div", {}, h("p", {}, "Making the invite…"));
      body.replaceChildren(
        h("p", { class: "hint" }, "Send this link to one person in a private chat, or open it on your other device (web or Obsidian). " +
          "Nothing reaches them until you let them in."), out);
      void (async () => {
        const link = inviteLink(await this.setup.invite(), this.vault ?? "", `${location.origin}${location.pathname}${DEMO ? "?demo" : ""}`);
        const copy = async () => navigator.clipboard.writeText(link).then(() => true, () => false);
        const copied = await copy();
        out.replaceChildren(
          h("textarea", { readOnly: true, rows: 3, spellcheck: false, "aria-label": "Invite link", onfocus: (e: Event) => (e.target as HTMLTextAreaElement).select() }, link),
          h("div", { class: "row" }, h("span", { class: "grow hint" }, copied ? "Copied." : ""),
            h("button", { onclick: async () => toast((await copy()) ? "Invite link copied." : "Select the link and copy it.") }, "Copy link")));
      })().catch((e) => out.replaceChildren(h("p", {}, `Could not make the invite: ${msg(e)}`)));
    });
  }

  // ---------------------------------------------------------------- setup: join or start
  private prompts(): LoginPrompts {
    const need = (v: string | null) => { if (v === null || v === "") throw new Error("Login cancelled."); return v; };
    return {
      phone: async () => need(await ask("Log in to Telegram", "Phone number, with country code", { hint: "Telegram sends a login code to this number.", placeholder: "+98 912 345 6789", type: "tel", ok: "Send code" })),
      code: async (where) => need(await ask("Log in to Telegram", "Login code", { hint: where, ok: "Log in" })),
      password: async () => need(await ask("Log in to Telegram", "Two-step verification password", { type: "password", ok: "Log in" })),
      // a touch screen is likely the phone itself, which cannot scan its own screen: the number there
      ...(matchMedia("(pointer: coarse)").matches ? {} : { qr: () => {
        let pick!: () => void, cancel!: (e: Error) => void, close!: (v: null) => void, done = false;
        const phone = new Promise<void>((ok, no) => { pick = ok; cancel = no; });
        const box = h("div", { class: "qr" }, "Getting a code from Telegram…");
        void modal<"phone">("Log in to Telegram", (body, c) => {
          close = c;
          body.append(h("p", {}, QR_HOW), box, h("div", { class: "row end" }, h("button", { class: "ghost", onclick: () => c("phone") }, "Use phone number instead")));
        }).then((v) => (v === "phone" ? pick() : done ? undefined : cancel(new Error("Login cancelled."))));
        return { show: (url: string) => box.replaceChildren(qrCanvas(url)), phone, close: () => { done = true; close(null); } };
      } }),
    };
  }

  private adv(apiId = "", apiHash = ""): Advanced { return { apiId, apiHash, proxy: "", account: this.settings.account }; }

  private async renderSetup(): Promise<void> {
    const waiting = await this.setup.waiting();
    if (waiting) {
      this.show("waiting");
      $("view").replaceChildren(h("div", { class: "page" },
        h("h1", {}, "Waiting to be let in"),
        h("p", {}, "The vault's admins see your request. Ask them to let you in, and to check that your code is:"),
        h("p", { class: "code" }, waiting.code),
        h("p", { class: "hint" }, "This page checks by itself every few minutes. The vault fills up once you are in."),
        h("div", { class: "row" },
          h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => this.sync(true)) }, "Check now"),
          h("button", { class: "ghost", onclick: async () => { this.setup.cancelJoin(); await this.render(); } }, "Stop asking")),
      ));
      return;
    }
    if (this.state === "removed") { this.removedPage(); return; }
    await this.home(null, this.vault!); // never set up (or stopped): the doors, its name filled in
  }

  /** Removed from this vault: ask to come back, or leave it (its files can stay in this browser). */
  private removedPage(): void {
    const del = h("input", { type: "checkbox" });
    $("view").replaceChildren(h("div", { class: "page" },
      h("h1", {}, `You were removed from “${this.vault}”`),
      h("p", {}, "Your files here stay, but they no longer sync. If you are let back in, files you changed or made meanwhile " +
        "move to the folder .tgsync.was-removed-<time> (not synced), and you get the vault as it is now."),
      h("div", { class: "row" }, h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
        this.show((await this.setup.rejoin()) ? "waiting" : "synced");
        await this.render();
      }) }, "Ask to join again")),
      h("h3", {}, "Leave this vault"),
      h("label", { class: "row" }, del, "Also delete its files from this browser"),
      h("div", { class: "row" }, h("button", { class: "quiet danger-text", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
        await this.setup.leave();
        this.show("not set up");
        if ((del as HTMLInputElement).checked) await this.forget(); else await this.render();
      }) }, "Leave")),
    ));
  }

  /** Delete the open vault and its files from this browser, then go home. */
  private async forget(): Promise<void> {
    const name = this.vault!;
    await this.closeVault();
    const root = await navigator.storage.getDirectory();
    await (await root.getDirectoryHandle(VAULTS_DIR)).removeEntry(name, { recursive: true });
    localStorage.removeItem(settingsKey(name));
    localStorage.removeItem(LAST);
    history.replaceState(null, "", location.pathname + (DEMO ? "?demo" : ""));
    await this.home();
  }

  /** Who is logged in to Telegram here, with Log in / Log out. `keys`: where a first login finds its API
   *  key (the invite pasted under Join, or the host's own key). */
  private accountBody(keys: () => { invite: string; apiId: string; apiHash: string } = () => ({ invite: "", apiId: "", apiHash: "" })): HTMLElement {
    const box = h("div", { class: "account" });
    const profile = this.setup.profile();
    const account = h("input", { value: this.settings.account, placeholder: "for example work", onchange: (e: Event) => {
      this.settings.account = (e.target as HTMLInputElement).value.trim(); this.saveSettings(); void this.render();
    } });
    const other = h("details", { class: "more" }, h("summary", {}, "Use another account"),
      h("label", {}, "Account name. Each name keeps its own Telegram login in this browser; empty is the usual one.", account));
    if (DEMO) { box.append(h("p", { class: "hint" }, "Demo mode: no Telegram login. Groups live in this browser; use another account name to play a second person."), other); return box; }
    if (this.setup.loggedIn()) {
      box.append(h("div", { class: "row" },
        h("span", { class: "grow", dir: "auto" }, `Logged in as ${localStorage.getItem(meKey(profile)) ?? "your Telegram account"}`),
        h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          if (!(await confirmBox("Log out", "Log out of Telegram in this browser? Syncing stops until you log in again.", "Log out"))) return;
          await this.logOut();
          await this.render();
        }) }, "Log out")), other);
      return box;
    }
    box.append(
      h("p", { class: "hint" }, "Scan a QR code with Telegram on your phone, or use your phone number and the code Telegram sends you. The login stays in this browser only."),
      this.setup.needsApiKey() ? h("p", { class: "hint" }, "First time in this browser: joining? Paste the invite in step 2 first, it brings the key Telegram needs. Hosting? Enter your API key in step 2 first.") : "",
      h("div", { class: "row" }, h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
        await this.logIn(keys());
        toast("Logged in.");
        await this.render();
      }) }, "Log in")), other);
    return box;
  }

  private async logIn(k: { invite: string; apiId: string; apiHash: string }): Promise<void> {
    const own = k.apiId.trim() && k.apiHash.trim();
    if (this.setup.needsApiKey() && !own) {
      let inv;
      try { inv = decodeInvite(k.invite.trim()); } catch {
        throw new Error("Logging in needs a Telegram API key. Starting a vault? Enter your API id and hash above. Joining? Use Join with an invite: the invite brings the key.");
      }
      if (!inv.api) throw new Error("This invite has no API key (made by an older tgsync). Ask the member for a new invite.");
      saveCreds(this.setup.profile(), { api_id: inv.api[0], api_hash: inv.api[1], proxy: null });
    }
    const me = await this.setup.login(this.adv(k.apiId, k.apiHash), this.prompts());
    localStorage.setItem(meKey(this.setup.profile()), me);
  }

  /** Forget the Telegram login in this browser (and end the session on Telegram's side when reachable). */
  private async logOut(profile = this.setup.profile()): Promise<void> {
    await this.host?.close();
    try {
      const tg = await connect(profile);
      await tg.logOut().catch(() => {});
      await tg.destroy().catch(() => {});
    } catch { /* offline or already logged out: forget it here anyway */ }
    localStorage.removeItem(`tgsync/${profile}/mtcute.session`);
    localStorage.removeItem(meKey(profile));
  }

  // ---------------------------------------------------------------- files
  /** All file paths in the vault (not tgsync's own; `hidden`: dot files too). */
  async listFiles(dir = "", hidden = false): Promise<string[]> {
    if (!this.host) return [];
    const out: string[] = [];
    const { files, dirs } = await this.host.files.list(dir);
    for (const n of files) if ((hidden || !n.startsWith(".")) && !n.endsWith(TMP_SUFFIX)) out.push(dir ? `${dir}/${n}` : n);
    for (const d of dirs) {
      if (d === INTERNAL_DIR || d.startsWith(".tgsync.was-") || (!hidden && d.startsWith("."))) continue;
      out.push(...await this.listFiles(dir ? `${dir}/${d}` : d, hidden));
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  private async listDirs(dir = ""): Promise<string[]> {
    const { dirs } = await this.host!.files.list(dir);
    const out: string[] = [];
    for (const d of dirs.filter((d) => !d.startsWith("."))) { const p = dir ? `${dir}/${d}` : d; out.push(p, ...await this.listDirs(p)); }
    return out;
  }

  async refreshTree(): Promise<void> {
    if (!this.host?.cfg()) return;
    allPaths = await this.listFiles();
    const dirs = await this.listDirs();
    const search = h("input", { type: "search", placeholder: "Search", "aria-label": "Search file names; Enter searches inside notes", title: "Enter searches inside notes too", value: this.filter, dir: "auto",
      oninput: (e: Event) => { this.filter = (e.target as HTMLInputElement).value; void this.refreshTree().then(() => ($("side").querySelector("input[type=search]") as HTMLInputElement | null)?.focus()); },
      onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") void this.searchContents(this.filter); } });
    const q = this.filter.trim().toLowerCase();
    const tree = h("nav", { class: "tree", title: "" });
    this.dropTarget(tree, "");
    if (q) {
      for (const p of allPaths.filter((p) => p.toLowerCase().includes(q))) tree.append(this.fileItem(p, p));
    } else {
      const nodes = new Map<string, HTMLElement>([["", tree]]);
      const holder = (d: string): HTMLElement => {
        const had = nodes.get(d);
        if (had) return had;
        const det = h("details", { open: localStorage.getItem(`tgsync-web/open/${this.vault}/${d}`) === "1" }, h("summary", { title: d, dir: "auto", draggable: true,
          ondragstart: (e: DragEvent) => { e.dataTransfer!.setData(DRAG, d); e.dataTransfer!.effectAllowed = "move"; } }, icon(Folder), baseName(d)));
        this.dropTarget(det, d);
        det.addEventListener("toggle", () => localStorage.setItem(`tgsync-web/open/${this.vault}/${d}`, det.open ? "1" : "0"));
        nodes.set(d, det);
        holder(dirOf(d)).append(det);
        return det;
      };
      for (const d of dirs) holder(d);
      for (const p of allPaths) holder(dirOf(p)).append(this.fileItem(p, baseName(p)));
    }
    if (!allPaths.length && !dirs.length && !q) tree.append(h("p", { class: "empty-tree" }, "No notes yet."));
    if (q && !tree.children.length) tree.append(h("p", { class: "empty-tree" }, "No file names match."));
    if (q) tree.append(h("button", { class: "file find-in", dir: "auto", onclick: () => { this.drawer(false); void this.searchContents(this.filter); } }, icon(Search), `Search inside notes for “${this.filter.trim()}”`));
    $("side").replaceChildren(h("label", { class: "find" }, icon(Search), search),
      h("div", { class: "side-tools" },
        h("button", { class: "new", onclick: () => void this.newNote() }, icon(Plus), "New note"),
        menu(icon(Ellipsis), "More: folders, import, export", [
          h("button", { onclick: () => void this.newFolder() }, icon(FolderPlus), "New folder"),
          "-",
          h("button", { title: "An Obsidian vault, say", onclick: () => this.pickFiles(true) }, icon(FolderInput), "Import a folder"),
          h("button", { title: "A .zip is unpacked", onclick: () => this.pickFiles(false) }, icon(FileUp), "Import files"),
          h("button", { onclick: () => void busy(null, () => this.exportZip()) }, icon(Download), "Download as zip"),
        ])),
      tree);
  }

  private fileItem(path: string, label: string): HTMLElement {
    const md = /\.md$/i.test(label);
    const dot = label.lastIndexOf(".");
    return h("button", { class: `file${this.open?.path === path ? " active" : ""}`, title: path, dir: "auto", draggable: true,
      ondragstart: (e: DragEvent) => { e.dataTransfer!.setData(DRAG, path); e.dataTransfer!.effectAllowed = "move"; },
      onclick: () => { this.drawer(false); void this.openFile(path); } },
      icon(md ? FileText : IMG_EXT.test(label) ? Image : File), md ? label.slice(0, -3) : dot > 0 ? label.slice(0, dot) : label, !md && dot > 0 ? h("span", { class: "ext" }, label.slice(dot)) : null);
  }

  /** Ask the browser for files, or a whole folder, and copy them into the vault. */
  private pickFiles(folder: boolean): void {
    const i = h("input", { type: "file", multiple: true });
    if (folder) i.webkitdirectory = true;
    i.addEventListener("change", () => void busy(null, () => this.importFiles([...(i.files ?? [])], folder)));
    i.click();
  }

  /** Copy files into the vault; a .zip is unpacked; a folder keeps its inner layout. */
  async importFiles(list: File[], folder: boolean, into = ""): Promise<void> {
    const f = this.host!.files;
    const ignored = makeIgnore(); // built-in rules: .git/, .trash/, editor swap files, Obsidian's cache: never synced, so not copied
    const bad = (p: string) => p.split("/").some((x) => x === INTERNAL_DIR || x === ".." || x === "") || ignored(p);
    let n = 0, seen = 0;
    for (const file of list) {
      if (list.length >= 20 && ++seen % 20 === 0) progress(`Importing ${seen} / ${list.length} files`);
      const rel = (into ? `${into}/` : "") + (folder ? file.webkitRelativePath.split("/").slice(1).join("/") : file.name);
      if (!rel || bad(rel)) continue;
      if (!folder && /\.zip$/i.test(file.name)) {
        for (const [p, data] of Object.entries(unzipSync(new Uint8Array(await file.arrayBuffer())))) {
          if (p.endsWith("/") || bad(p)) continue;
          await f.write(into ? `${into}/${p}` : p, data, Date.now()); n++;
        }
        continue;
      }
      await f.write(rel, new Uint8Array(await file.arrayBuffer()), Date.now()); n++;
    }
    toast(`Imported ${n} files.`);
    await this.render();
    this.edited();
  }

  async exportZip(): Promise<void> {
    await this.saveNow();
    const files: Record<string, Uint8Array> = {};
    for (const p of await this.listFiles("", true)) files[p] = await this.host!.files.read(p);
    const url = URL.createObjectURL(new Blob([zipSync(files) as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
    h("a", { href: url, download: `${this.vault}.zip` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  private async searchContents(query: string): Promise<void> {
    const q = query.trim().toLowerCase();
    if (!q) return;
    await this.saveNow();
    const hits: HTMLElement[] = [];
    for (const p of allPaths.filter(isText)) {
      const lines = dec.decode(await this.host!.files.read(p)).split("\n").filter((l) => l.toLowerCase().includes(q));
      if (lines.length || p.toLowerCase().includes(q)) {
        hits.push(h("li", {}, h("button", { class: "link", dir: "auto", onclick: () => void this.openFile(p) }, p),
          ...lines.slice(0, 3).map((l) => h("div", { class: "hint", dir: "auto" }, l.trim().slice(0, 160)))));
      }
    }
    this.open = null;
    this.editor = null;
    $("view").replaceChildren(h("div", { class: "page" }, h("h1", { dir: "auto" }, `Results for “${query.trim()}”`),
      hits.length ? h("ul", { class: "list" }, ...hits) : h("p", {}, "Nothing found.")));
  }

  private welcome(): void {
    $("view").replaceChildren(h("div", { class: "page" },
      h("h1", { dir: "auto" }, this.vault ?? ""),
      h("p", { class: "hint" }, allPaths.length ? `${allPaths.length} ${allPaths.length === 1 ? "file" : "files"}. Open one from the list, or start a new note.` : "The vault is empty. Write the first note, or bring in notes you already have."),
      h("div", { class: "tools-line" },
        h("button", { onclick: () => void this.newNote() }, "New note"),
        !allPaths.length && h("button", { class: "quiet", onclick: () => this.pickFiles(true) }, "Import a folder"),
        h("button", { class: "quiet", onclick: () => void this.inviteDialog() }, "Invite people"))));
  }

  private blobCache = new Map<string, Promise<string>>();
  private freeBlobs(): void { for (const u of this.blobs) URL.revokeObjectURL(u); this.blobs = []; this.blobCache.clear(); }

  /** A URL for a vault file, made once per file while the same note is open. */
  private blobUrl(path: string): Promise<string> {
    let u = this.blobCache.get(path);
    if (!u) { u = this.makeBlob(path); this.blobCache.set(path, u); }
    return u;
  }

  private async makeBlob(path: string): Promise<string> {
    const type = MIME[ext(path)] ?? (IMG_EXT.test(path) ? `image/${ext(path).replace("jpg", "jpeg")}` : "application/octet-stream");
    const u = URL.createObjectURL(new Blob([await this.host!.files.read(path) as Uint8Array<ArrayBuffer>], { type }));
    this.blobs.push(u);
    return u;
  }

  async openFile(path: string, mode: "edit" | "preview" = this.open?.mode ?? (localStorage.getItem("tgsync-web/mode") === "preview" ? "preview" : "edit")): Promise<void> {
    if (this.open?.path !== path) await this.saveNow();
    if (this.editor && this.open) this.histories.set(this.open.path, savedState(this.walk?.top ?? this.editor.state));
    this.walk = null;
    const st = await this.host!.files.stat(path);
    if (st?.type !== "file") { this.open = null; this.editor = null; this.welcome(); return; }
    this.freeBlobs();
    const bar = (extra: Kids) => h("div", { class: "filebar" },
      h("span", { class: "crumbs", dir: "auto", title: path }, dirOf(path) ? `${dirOf(path).replaceAll("/", " / ")} / ` : "", h("strong", {}, baseName(path).replace(/\.md$/i, ""))),
      ...extra,
      menu(icon(Ellipsis), "File: versions, rename, delete", [
        h("button", { onclick: () => void this.versionsDialog(path) }, icon(History), "Versions"),
        h("button", { onclick: () => void this.rename(path) }, icon(TextCursorInput), "Rename"),
        h("button", { onclick: () => void this.moveDialog(path) }, icon(FolderOutput), "Move to folder"),
        "-",
        h("button", { class: "danger", onclick: () => void this.remove(path) }, icon(Trash), "Delete"),
      ]));
    if (!isText(path)) {
      this.open = { path, base: "", dirty: false, mode };
      this.editor = null;
      const url = await this.blobUrl(path);
      const e = ext(path);
      const body = IMG_EXT.test(path) ? h("img", { src: url, alt: path, class: "media" })
        : e === "pdf" ? h("iframe", { src: url, class: "media pdf", title: path })
          : /^(mp3|wav|ogg|m4a)$/.test(e) ? h("audio", { src: url, controls: true })
            : /^(mp4|webm|mov)$/.test(e) ? h("video", { src: url, controls: true, class: "media" })
              : h("p", {}, "No preview for this kind of file.");
      $("view").replaceChildren(bar([]), h("div", { class: "page" }, body, h("p", {}, h("a", { href: url, download: baseName(path) }, "Download"))));
      void this.refreshTree();
      return;
    }
    const text = dec.decode(await this.host!.files.read(path));
    this.open = { path, base: text, dirty: false, mode };
    this.editor?.destroy();
    this.editor = null;
    const ed = h("div", { class: "editor" });
    if (mode === "edit") {
      const view = createEditor(ed, text, {
        change: (now) => {
          if (this.walk) { // typing on an older version: it becomes the newest, as a restore does
            const w = this.walk;
            this.walk = null;
            document.querySelector(".filebar .meta")?.replaceChildren(`Editing version ${w.revs.length - w.i} of ${w.revs.length}`);
          }
          if (!this.open || now === this.open.base) return; // a sync put new text in: nothing typed
          this.open.dirty = true;
          clearTimeout(this.saveTimer);
          this.saveTimer = window.setTimeout(() => void this.saveNow().then(() => this.edited()), 800);
        },
        image: async (target, wiki) => {
          let raw = target;
          if (!wiki) try { raw = decodeURIComponent(target); } catch { /* as written */ }
          if (/^[a-z]+:/i.test(raw)) return null; // no outside pictures: loading them would tell their site who reads the note
          const near = wiki ? null : joinPath(dirOf(path), raw);
          const p = near && allPaths.includes(near) ? near : resolveLink(raw);
          return p ? this.blobUrl(p) : null;
        },
        open: (target) => void this.openOrMake(target),
        render: (md) => renderMarkdown(md),
        attach: (files) => this.attach(files, path),
        save: () => void this.saveNow().then(() => this.sync(true)),
        undo: () => { if (this.walk || !undo(view)) void this.stepVersion(1); return true; },
        redo: () => { if (this.walk) void this.stepVersion(-1); else redo(view); return true; },
      }, { vim: localStorage.getItem("tgsync-web/vim") === "1", saved: this.histories.get(path), readOnly: this.readOnly });
      (ed as unknown as { cmView: EditorView }).cmView = view; // for web/e2e.mjs
      this.editor = view;
    }
    const tabs = h("div", { class: "seg" }, ...(["edit", "preview"] as const).map((m) => h("button", { class: m === mode ? "on" : "", "aria-pressed": String(m === mode), onclick: () => { localStorage.setItem("tgsync-web/mode", m); void this.saveNow().then(() => this.openFile(path, m)); } }, icon(m === "edit" ? Pencil : Eye), m === "edit" ? "Edit" : "Preview")));
    let body: HTMLElement = ed;
    if (mode === "preview") {
      body = renderMarkdown(text);
      body.addEventListener("click", (e) => {
        const a = (e.target as HTMLElement).closest("a");
        const href = a?.getAttribute("href") ?? "";
        if (href.startsWith("tgsync:")) { e.preventDefault(); void this.openOrMake(decodeURIComponent(href.slice(7))); }
      });
      for (const img of body.querySelectorAll("img")) {
        const [src, size] = (img.dataset.src ?? "").split("#");
        const w = /^\d+$/.test(size ?? "") ? size : /\|(\d+)(?:x\d+)?$/.exec(img.alt)?.[1]; // ![[a.png|200]], ![alt|200](a.png)
        if (w) img.width = Number(w);
        const raw = (() => { try { return decodeURIComponent(src); } catch { return src; } })();
        const near = joinPath(dirOf(path), raw); // a path next to the note first, as Obsidian does
        const p = src.startsWith("tgsync:") ? raw.slice(7) : /^[a-z]+:/i.test(src) ? null
          : near && allPaths.includes(near) ? near : resolveLink(raw) ?? raw;
        if (p && allPaths.includes(p)) void this.blobUrl(p).then((u) => { img.src = u; });
        else img.removeAttribute("src"); // no outside images: loading them would tell their site who reads the note
      }
    }
    const meta = h("span", { class: "meta", dir: "auto" });
    const ro = this.readOnly && h("p", { class: "readonly", role: "note" }, "Read-only: you are a viewer in this vault. You get the others' changes; an owner or admin can let you write.");
    $("view").replaceChildren(bar([meta, tabs]), ...(ro ? [ro] : []), body, ...(this.editor && !this.readOnly ? [formatBar(this.editor)] : []));
    if (mode === "edit") this.editor?.focus();
    this.showMeta();
    void this.refreshTree();
  }

  /** The filebar's line: which older version is shown, or who changed the file last (from the log this
   *  device already has: nothing is fetched). */
  private showMeta(): void {
    const meta = document.querySelector(".filebar .meta"), o = this.open, w = this.walk;
    if (!meta || !o) return;
    if (w) { const r = w.revs[w.i]; meta.replaceChildren(`Version ${w.revs.length - w.i} of ${w.revs.length}, `, time(r.ts), ` by ${r.who}`); return; }
    meta.replaceChildren();
    void this.host!.use((v) => v.versions(o.path, 1)).then(([r]) => { if (r && this.open === o && !this.walk) meta.replaceChildren("Changed ", time(r.ts), ` by ${r.who}`); }).catch(() => {});
  }

  /** Undo past this session (1) or back toward now (-1), one uploaded version at a time. Versions that read
   *  the same as the text on screen are skipped (the newest upload usually is that text). */
  private async stepVersion(dir: 1 | -1): Promise<void> {
    const view = this.editor, o = this.open;
    if (!view || !o || !this.host) return;
    if (!this.walk) {
      if (dir < 0) return;
      await this.saveNow(); // what is typed is on disk before older text shows: a late save must not write that
      const revs = await this.host.use((v) => v.versions(o.path, Infinity));
      this.walk = { path: o.path, top: view.state, revs, i: -1, texts: new Map() };
    }
    const w = this.walk, here = view.state.doc.toString();
    let i = w.i, text = "";
    for (;;) {
      i += dir;
      if (i < 0) break;
      if (i >= w.revs.length) { toast("This is the first version."); if (w.i < 0) this.walk = null; return; }
      const r = w.revs[i];
      // shortcut: a version that cannot be read (offline, not text) is skipped, not reported
      if (!w.texts.has(r.rev)) w.texts.set(r.rev, await this.host.use((v) => v.versionText(o.path, r.rev)).catch(() => null));
      const t = w.texts.get(r.rev);
      if (t != null && t !== here) { text = t; break; }
    }
    if (this.editor !== view || this.walk !== w) return; // another note, or typing, came first
    w.i = i;
    if (i < 0) { view.setState(w.top); this.walk = null; } else freshState(view, text);
    this.showMeta();
  }

  /** Where new attachments of a note in `noteDir` go: Obsidian's setting (.obsidian/app.json,
   *  attachmentFolderPath: "/" top, "./" the note's folder, "./sub" below it, "folder"), else the top. */
  private async attachmentFolder(noteDir: string): Promise<string> {
    let set = "/";
    try { set = (JSON.parse(dec.decode(await this.host!.files.read(".obsidian/app.json"))) as { attachmentFolderPath?: string }).attachmentFolderPath ?? "/"; } catch { /* no Obsidian settings */ }
    if (set === "/" || set === "") return "";
    if (set === "." || set.startsWith("./")) return joinPath(noteDir, set) ?? "";
    return set.replace(/^\/+|\/+$/g, "");
  }

  /** Store pasted or dropped files for the note `notePath` -> "![[name]]" lines for them. Names never repeat
   *  one already in the vault, so a short ![[name]] always finds this file. */
  private async attach(files: File[], notePath: string): Promise<string> {
    const f = this.host!.files;
    const folder = await this.attachmentFolder(dirOf(notePath));
    const taken = new Set(allPaths.map((p) => baseName(p).toLowerCase()));
    const links: string[] = [];
    for (const file of files) {
      const kind = file.type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") ?? "bin";
      const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14); // as Obsidian: Pasted image 20261202153000.png
      let name = file.name && !/^image\.\w+$/i.test(file.name) ? file.name : `Pasted image ${stamp}.${kind}`; // a screenshot comes as "image.png"
      const dot = name.lastIndexOf(".");
      const [stem, ext2] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
      for (let i = 1; taken.has(name.toLowerCase()); i++) name = `${stem} ${i}${ext2}`;
      taken.add(name.toLowerCase());
      const path = folder ? `${folder}/${name}` : name;
      await f.write(path, new Uint8Array(await file.arrayBuffer()), Date.now());
      allPaths.push(path);
      links.push(`![[${name}]]`);
    }
    this.edited();
    void this.refreshTree();
    return links.join("\n");
  }

  private async openOrMake(target: string): Promise<void> {
    const p = allPaths.includes(target) ? target : resolveLink(target);
    if (p) { await this.openFile(p); return; }
    const path = /\.\w+$/.test(target) ? target : `${target}.md`;
    if (await confirmBox("New note", `"${path}" does not exist yet. Make it?`, "Make it")) {
      await this.host!.files.write(path, new Uint8Array(), Date.now());
      this.edited();
      await this.openFile(path, "edit");
    }
  }

  /** Write what is typed in the open note to the vault. */
  async saveNow(): Promise<void> {
    clearTimeout(this.saveTimer);
    const o = this.open;
    if (!o?.dirty || !this.editor || !this.host) return;
    const text = this.editor.state.doc.toString();
    await this.host.files.write(o.path, enc.encode(text), Date.now());
    if (this.open === o) { o.base = text; o.dirty = this.editor?.state.doc.toString() !== text; }
  }

  /** After a sync: the open note may have changed underneath. Unsaved typing is kept on top of the new
   *  text (a 3-way patch); if that cannot apply, the typing goes to a copy next to it and nothing is lost. */
  private async reloadOpen(): Promise<void> {
    const o = this.open;
    if (!o || !this.editor || !isText(o.path) || !this.host) return;
    const st = await this.host.files.stat(o.path);
    if (!st) { toast(`${o.path} was deleted on another device.`); this.open = null; this.editor = null; await this.render(); return; }
    const theirs = dec.decode(await this.host.files.read(o.path));
    if (theirs === o.base) return;
    if (this.walk) { this.editor.setState(this.walk.top); this.walk = null; this.showMeta(); } // back to the current text first
    const mine = this.editor.state.doc.toString();
    const base = o.base;
    o.base = theirs; // before the text changes, so the editor does not take it for typing
    if (mine === base) {
      replaceText(this.editor, theirs);
    } else {
      const merged = applyPatch(theirs, createPatch(o.path, base, mine));
      if (merged !== false) { replaceText(this.editor, merged); o.dirty = true; } else {
        const stamp = new Date().toISOString().slice(0, 16).replace(":", "");
        const copy = /\.\w+$/.test(o.path) ? o.path.replace(/(\.\w+)$/, ` (unsaved ${stamp})$1`) : `${o.path} (unsaved ${stamp})`;
        await this.host.files.write(copy, enc.encode(mine), Date.now());
        replaceText(this.editor, theirs);
        o.dirty = false;
        toast(`${o.path} changed on another device while you typed. Your text is kept in "${copy}".`, 15_000);
        this.edited();
      }
    }
    if (o.dirty) void this.saveNow().then(() => this.edited());
  }

  private folderHere(): string { return this.open ? dirOf(this.open.path) : ""; }

  async newNote(): Promise<void> {
    const name = (await ask("New note", "Name", { value: this.folderHere() ? `${this.folderHere()}/` : "", placeholder: "Meeting notes", hint: "A / puts it in a folder: Projects/Plan.", ok: "Create note" }))?.replace(/^\/+/, "");
    if (!name) return;
    const path = /\.\w+$/.test(name) ? name : `${name}.md`;
    if (await this.host!.files.stat(path)) { toast(`${path} already exists.`); return; }
    await this.host!.files.write(path, new Uint8Array(), Date.now());
    this.edited();
    await this.openFile(path, "edit");
  }

  async newFolder(): Promise<void> {
    const name = (await ask("New folder", "Name", { value: this.folderHere() ? `${this.folderHere()}/` : "", placeholder: "Projects", ok: "Create folder" }))?.replace(/^\/+|\/+$/g, "");
    if (!name) return;
    await this.host!.files.mkdir(name);
    localStorage.setItem(`tgsync-web/open/${this.vault}/${dirOf(name)}`, "1");
    this.edited();
    await this.refreshTree();
  }

  async rename(path: string): Promise<void> {
    const to = (await ask("Rename", "New name", { value: path, ok: "Rename" }))?.replace(/^\/+|\/+$/g, "");
    if (to && to !== path) await this.movePath(path, to);
  }

  /** Pick a folder for `path` (a file or a folder) and move it there. */
  async moveDialog(path: string): Promise<void> {
    const dirs = ["", ...await this.listDirs()].filter((d) => d !== dirOf(path) && d !== path && !d.startsWith(`${path}/`));
    const to = await modal<string>(`Move ${baseName(path)} to`, (body, close) => {
      body.append(h("div", { class: "tree" }, ...dirs.map((d) => h("button", { class: "file", dir: "auto", onclick: () => close(d) }, d || "Top of the vault"))));
    });
    if (to !== null) await this.movePath(path, to ? `${to}/${baseName(path)}` : baseName(path));
  }

  /** Move a file, or a folder with everything in it, to `to`. Other devices see it moved at the next sync. */
  async movePath(from: string, to: string): Promise<void> {
    const f = this.host!.files;
    if (to === from) return;
    if (to.startsWith(`${from}/`)) { toast("A folder cannot go inside itself."); return; }
    if (await f.stat(to)) { toast(`${to} already exists.`); return; }
    await this.saveNow();
    const st = await f.stat(from);
    if (!st) return;
    const before = await this.listFiles();
    const moved = new Map((st.type === "file" ? [from] : await this.listFiles(from, true)).map((p) => [p, to + p.slice(from.length)]));
    if (st.type === "file") {
      await f.write(to, await f.read(from), Date.now());
      await f.remove(from);
    } else {
      const dirs = await this.listDirs(from);
      await f.mkdir(to);
      for (const d of dirs) await f.mkdir(to + d.slice(from.length)); // empty folders come along too
      for (const p of await this.listFiles(from, true)) { await f.write(to + p.slice(from.length), await f.read(p), Date.now()); await f.remove(p); }
      for (const d of dirs.reverse()) await f.rmdirIfEmpty(d);
      await f.rmdirIfEmpty(from);
    }
    const after = await this.listFiles(), back = new Map([...moved].map(([a, b]) => [b, a]));
    let n = 0;
    for (const p of after.filter((x) => /\.md$/i.test(x))) {
      const text = new TextDecoder().decode(await f.read(p));
      const out = relink(text, back.get(p) ?? p, p, moved, before, after);
      if (out !== text) { await f.write(p, new TextEncoder().encode(out), Date.now()); n++; }
    }
    if (n) toast(`Updated links in ${n} ${n === 1 ? "note" : "notes"}.`);
    if (dirOf(to)) localStorage.setItem(`tgsync-web/open/${this.vault}/${dirOf(to)}`, "1"); // show where it went
    if (this.open && (this.open.path === from || this.open.path.startsWith(`${from}/`))) this.open.path = to + this.open.path.slice(from.length);
    this.edited();
    await this.render();
  }

  /** `el` takes drops: a file or folder dragged in the list moves into `dir`; files from the computer are imported there. */
  private dropTarget(el: HTMLElement, dir: string): void {
    const ours = (e: DragEvent) => e.dataTransfer?.types.includes(DRAG) || e.dataTransfer?.types.includes("Files");
    el.addEventListener("dragover", (e) => { if (!ours(e)) return; e.preventDefault(); e.stopPropagation(); el.classList.add("drop"); });
    el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget as Node)) el.classList.remove("drop"); });
    el.addEventListener("drop", (e) => {
      if (!ours(e)) return;
      e.preventDefault(); e.stopPropagation(); el.classList.remove("drop");
      const from = e.dataTransfer!.getData(DRAG);
      if (from) { if (dirOf(from) !== dir) void busy(null, () => this.movePath(from, dir ? `${dir}/${baseName(from)}` : baseName(from))); return; }
      const files = [...e.dataTransfer!.files];
      if (files.length) void busy(null, () => this.importFiles(files, false, dir));
    });
  }

  async remove(path: string): Promise<void> {
    if (!(await confirmBox("Delete", `Delete ${path}? Put things back can bring it back.`, "Delete", true))) return;
    clearTimeout(this.saveTimer);
    await this.host!.files.remove(path);
    this.open = null;
    this.editor = null;
    this.edited();
    await this.render();
  }

  // ---------------------------------------------------------------- sync
  pace(): Pace { return Pace.of(this.setup.profile()); }
  pollEvery(): number { return this.settings.every * 1000 * this.pace().now(); }

  private stopTimers(): void { clearTimeout(this.pollTimer); clearTimeout(this.editTimer); clearTimeout(this.saveTimer); }

  schedule(): void {
    clearTimeout(this.pollTimer);
    if (!this.settings.auto) { this.show("paused"); return; }
    const next = () => { this.pollTimer = window.setTimeout(() => { this.autoSync(); next(); }, this.pollEvery()); };
    next();
  }

  edited(): void {
    if (!this.settings.auto) return;
    clearTimeout(this.editTimer);
    this.editTimer = window.setTimeout(() => this.autoSync(), 5000);
  }

  autoSync(): void { if (this.settings.auto && this.host) void this.sync(false); }

  private clickStatus(): void {
    if (this.pending.length) { void this.membersDialog(); return; }
    if (this.state === "error" || this.state === "offline") toast(this.lastError, 10_000);
    if (this.host) void this.sync(true);
  }

  show(state: State): void {
    this.state = state;
    const text: Record<State, string> = {
      synced: "Synced", syncing: "Syncing…", offline: "Offline", paused: "Sync paused", "not set up": "Not syncing yet",
      waiting: "Waiting to be let in", removed: "Removed from this vault", error: "Sync problem", busy: "Open in another tab",
    };
    const n = this.pending.length;
    const s = $("status");
    const first = this.pending[0]?.recipient ?? "";
    if ((n !== Number(s.dataset.pending ?? 0) || first !== (s.dataset.first ?? "")) && this.host) { s.dataset.pending = String(n); s.dataset.first = first; this.renderActions(); }
    s.textContent = text[state] + (this.readOnly && state === "synced" ? " · read-only" : "");
    s.title = state === "error" || state === "offline" ? this.lastError
      : this.readOnly ? "Read-only: you are a viewer in this vault. Click to sync now" : "Click to sync now";
    s.dataset.state = state;
  }

  /** Upload ours, then download others'. One at a time; a request during a run runs once more after it. */
  sync(loud: boolean): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do { this.again = false; await this.syncOnce(loud); } while (this.again);
    })().finally(() => { this.running = null; });
    return this.running;
  }

  private async syncOnce(loud: boolean): Promise<void> {
    const host = this.host;
    if (!host) return;
    if (this.state === "removed" && !this.setup.isWaiting()) return; // nothing to sync until asked to join again
    if ((!host.cfg() || this.setup.isWaiting()) && !(await this.finishJoin(loud))) return;
    this.show("syncing");
    try {
      await this.saveNow();
      const [pushed, pulled, asks, readOnly] = await host.use(async (v) => [await v.pushChanges(), await v.pullChanges(), v.asks, v.readOnly] as const);
      if (host !== this.host) return; // switched vaults meanwhile
      if (readOnly !== this.readOnly) {
        this.readOnly = readOnly;
        if (this.open) await this.saveNow().then(() => this.openFile(this.open!.path, this.open!.mode)); // the editor and its banner follow
      }
      this.record(pushed, pulled);
      this.tell(pushed, pulled, loud);
      if (pulled.written.length || pulled.deleted.length || pushed.conflicts.length || pulled.conflicts.length) {
        await this.refreshTree();
        await this.reloadOpen();
      }
      this.show(this.settings.auto ? "synced" : "paused");
      this.told = "";
      localStorage.setItem(`tgsync-web/seen/${this.vault}`, JSON.stringify({ files: allPaths.length, at: Math.floor(Date.now() / 1000) })); // for its cover on the home page
      await this.lookForRequests(asks > 0);
    } catch (e) {
      if (host !== this.host) return;
      if (e instanceof LockBusy) { this.show("busy"); this.again = false; return; }
      this.lastError = msg(e);
      if (/you were removed/.test(this.lastError)) { this.show("removed"); this.open = null; this.editor = null; await this.render(); return; }
      const offline = e instanceof OfflineError || /reach Telegram/i.test(this.lastError);
      this.show(offline ? "offline" : "error");
      this.note(`Problem: ${this.lastError}`);
      // say it once when sync stops working (the pill alone is easy to miss on a phone), and whenever asked
      if (loud || this.told !== this.lastError) toast(this.lastError, 10_000);
      this.told = this.lastError;
    }
  }

  private async finishJoin(loud: boolean): Promise<boolean> {
    if (!(await this.setup.waiting())) { this.show("not set up"); return false; }
    if (!loud && Date.now() - this.lastJoinTry < 3 * this.pollEvery()) return false;
    this.lastJoinTry = Date.now();
    this.show("syncing");
    try {
      if (await this.setup.join()) { this.show("waiting"); if (loud) toast("Not let in yet."); return false; }
    } catch (e) {
      if (e instanceof LockBusy) { this.show("busy"); return false; }
      this.lastError = msg(e);
      this.show(e instanceof OfflineError ? "offline" : "error");
      if (loud) toast(this.lastError, 10_000);
      return false;
    }
    toast("You were let in. This vault is now in sync.");
    await this.render();
    return true;
  }

  private async lookForRequests(news: boolean): Promise<void> {
    if (!news && Date.now() - this.lastAsk < 10 * 60_000 * this.pace().now()) return;
    this.lastAsk = Date.now();
    try {
      const reqs = await this.host!.use(async (v) => (v.isAdmin ? (await v.pendingRequests()).map(withCode(v.role)) : []));
      const known = new Set(this.pending.map((r) => r.recipient));
      this.pending = reqs.filter((r) => !this.settings.refused.includes(r.recipient));
      this.show(this.state);
      const fresh = this.pending.find((r) => !known.has(r.recipient));
      if (fresh) toast(`${fresh.fromMe ? "Your device" : named(fresh.name, fresh.code)} wants to join: Let in or Refuse, above the files.`, 15_000);
    } catch { /* next time */ }
  }

  private note(text: string): void {
    this.activity.push([Date.now(), text]);
    if (this.activity.length > 500) this.activity.splice(0, 100);
  }

  private record(pushed: Report, pulled: Report): void {
    for (const p of pushed.pushed_paths) this.note(`Uploaded ${p}`);
    for (const p of pulled.written) this.note(`Downloaded ${p}`);
    for (const p of pulled.deleted) this.note(`Deleted ${p} (deleted on another device)`);
    for (const [p, copy] of [...pushed.conflicts, ...pulled.conflicts]) this.note(`Changed on two devices at once: ${p}; the other version is ${copy}`);
    for (const s of [...pushed.skipped, ...pulled.skipped, ...pushed.problems, ...pulled.problems]) this.note(`Problem: ${s}`);
  }

  private tell(pushed: Report, pulled: Report, loud: boolean): void {
    for (const [p, copy] of [...pushed.conflicts, ...pulled.conflicts]) toast(`${p} was changed on two devices at once. Both versions are kept: the other one is "${copy}".`, 15_000);
    for (const s of [...pushed.skipped, ...pulled.skipped, ...pushed.problems, ...pulled.problems]) toast(s, 15_000);
    if (loud) {
      const n = pushed.pushed_paths.length, m = pulled.written.length + pulled.deleted.length;
      toast(n || m ? [n && `${n} uploaded`, m && `${m} downloaded`].filter(Boolean).join(", ") : "Everything is up to date.");
    }
  }

  // ---------------------------------------------------------------- dialogs
  async membersDialog(): Promise<void> {
    await modal<void>("Members", (body) => {
      const fill = async () => {
        body.replaceChildren(h("p", {}, "Loading…"));
        const m = await this.setup.members();
        this.pending = m.waiting.filter((r) => !this.settings.refused.includes(r.recipient));
        this.show(this.state);
        const act = (text: string, fn: () => Promise<unknown>, danger = false) => h("button", { class: danger ? "ghost danger" : "ghost",
          onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => { await fn(); await fill(); }) }, text);
        // as in the plugin (src/ui.ts): one role per member, from the roles you may give
        const me: Role = m.members.find((x) => x.you)?.role ?? "editor";
        const owners = m.members.filter((x) => x.role === "owner").length;
        const plain = (x: Role) => x === "editor" || x === "viewer";
        const roles = (can: Role[], value: Role, label: string, onchange?: (r: Role, sel: HTMLSelectElement) => void) => {
          const sel = h("select", { "aria-label": label, onchange: () => onchange?.(sel.value as Role, sel) },
            ...can.map((r) => h("option", { value: r, selected: r === value }, ROLE_TEXT[r][0])));
          return sel;
        };
        const change = async (p: (typeof m.members)[number], role: Role, sel: HTMLSelectElement) => {
          const name = ROLE_TEXT[role][0];
          if (p.you && !await confirmBox(`Become ${name.toLowerCase()}?`, `${ROLE_TEXT[role][1]} Only an owner can give you your role back.`, "Change")) { sel.value = p.role; return; }
          sel.disabled = true;
          try {
            await this.setup.setRole(p.id, role);
            toast(`${p.you ? "Your" : `${p.name.replace(/\s*\([0-9a-f]{4}-[0-9a-f]{4}\)$/, "")}'s`} role is now ${name}.`);
            await fill();
          } catch (e) { toast(msg(e), 10_000); sel.value = p.role; sel.disabled = false; }
        };
        body.replaceChildren(
          h("ul", { class: "list" }, ...m.members.map((p) => {
            const can = rolesFor(me, p, owners);
            return h("li", { class: "row" },
            h("span", { class: "grow who" }, h("strong", { dir: "auto" }, p.name.replace(/\s*\([0-9a-f]{4}-[0-9a-f]{4}\)$/, "")),
              h("span", { class: "hint", title: "Their check code" }, /\(([0-9a-f]{4}-[0-9a-f]{4})\)$/.exec(p.name)?.[1] ?? ""),
              p.you ? h("span", { class: "pill" }, "You") : null, can.length ? null : h("span", { class: "pill", title: ROLE_TEXT[p.role][1] }, ROLE_TEXT[p.role][0])),
            can.length ? roles(can, p.role, `Role of ${p.name}`, (r, sel) => void change(p, r, sel)) : null,
            !p.you && (me === "owner" || (me === "admin" && plain(p.role))) && act("Remove", async () => {
              if (await confirmBox("Remove member", `Remove ${p.name}? The vault key changes: they cannot read anything new. ` +
                "To take back what they changed, use Put things back, By person, first: once removed, they are no longer listed there.", "Remove", true)) await this.setup.remove(p.id);
            }, true),
          ); })),
          ...(m.readOnly ? [h("p", { class: "hint" }, "You are a viewer here: you get the others' changes; yours stay on this device.")] : []),
          ...(this.pending.length ? [h("h3", {}, "Asking to join")] : []),
          ...this.pending.map((r) => {
            const sel = roles(letInRoles(me), firstRole(r), `Role for ${named(r.name, r.code)}`);
            return h("div", { class: "row" },
              h("span", { class: "grow who" }, h("span", { dir: "auto" }, named(r.name, r.code)), r.fromMe ? h("span", { class: "pill", title: "Asked from your own Telegram account" }, "Your device") : null),
              sel,
              act("Let in", async () => { const role = sel.value as Role; await this.setup.accept(r, role); toast(`${r.name || "They"} can sync now, as ${ROLE_TEXT[role][0].toLowerCase()}.`); }),
              act("Refuse", async () => { this.settings.refused.push(r.recipient); this.saveSettings(); }, true));
          }),
          ...(this.pending.length ? [h("p", { class: "hint" }, "Check the code with the person (in person or on a call) before you let them in. " +
            "Editors read and change the notes, viewers only read, admins also let people in, owners can do everything.")] : []),
        );
      };
      void fill().catch((e) => body.replaceChildren(h("p", {}, `Could not load the members: ${msg(e)}`)));
    }, true);
  }

  /** One place to put things back: by person (undo what one member changed), by time (the vault's history, go back
   *  to a point), deleted files. Versions of one file stay on the file menu. */
  async putBackDialog(tab: "person" | "time" | "deleted" = "person"): Promise<void> {
    await this.saveNow();
    await modal<void>("Put things back", (body, close) => {
      let panel = h("div");
      const tabs: [typeof tab, string][] = [["person", "By person"], ["time", "By time"], ["deleted", "Deleted files"]];
      const bar = h("div", { class: "seg", role: "tablist" }, ...tabs.map(([t, text]) =>
        h("button", { role: "tab", "data-tab": t, onclick: () => show(t) }, text)));
      const show = (t: typeof tab) => {
        for (const x of bar.querySelectorAll("button")) { const on = x.dataset.tab === t; x.classList.toggle("on", on); x.setAttribute("aria-selected", String(on)); }
        // a fresh panel: a tab still loading then writes into the old one, out of sight
        const old = panel; panel = h("div"); old.replaceWith(panel);
        if (t === "person") this.personPanel(panel, close);
        else if (t === "time") this.timePanel(panel);
        else this.deletedPanel(panel);
      };
      body.append(bar, panel);
      show(tab);
    }, true);
  }

  /** By person: pick a member, see their files, untick what to keep, then Undo (as in the plugin's PutBackModal). */
  private personPanel(panel: HTMLElement, close: (v: null) => void): void {
    const list = h("div");
    const load = async (p: { id: string; name: string }) => {
      const name = p.name.replace(/\s*\([0-9a-f]{4}-[0-9a-f]{4}\)$/, "");
      list.replaceChildren(h("p", {}, "Loading…"));
      try {
        const plan = await this.setup.undoMember(p.id, 0, true);
        const part = (title: string, ps: string[]) => (ps.length ? [h("p", { dir: "auto" }, h("strong", {}, `${title} (${ps.length}): `), ps.join(", "))] : []);
        const boxes = plan.files.map((f) => h("input", { type: "checkbox", checked: true, value: f.path, onchange: () => count() }) as HTMLInputElement);
        const go = h("button", { onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          const done = await this.setup.undoMember(p.id, 0, false, boxes.filter((b) => b.checked).map((b) => b.value));
          for (const f of done.failed) toast(`Not undone: ${f}`, 15_000);
          close(null);
          await this.sync(false);
          await this.render();
          const n = done.restored.length + done.removed.length;
          toast(`${name}'s changes are undone in ${n === 1 ? "1 file" : `${n} files`}.`);
        }) }) as HTMLButtonElement;
        const count = () => { const n = boxes.filter((b) => b.checked).length; go.textContent = n === 1 ? "Undo 1 file" : `Undo ${n} files`; go.disabled = !n; };
        count();
        list.replaceChildren(...(plan.files.length ? [
          h("p", { class: "hint" }, "Untick what to keep."),
          h("div", { class: "undo-files" }, ...plan.files.map((f, i) => h("label", { class: "undo-file" }, boxes[i],
            h("span", { class: "grow", dir: "auto" }, f.path), h("span", { class: "hint" }, `${f.did} ${ago(f.ts)}`)))),
        ] : [h("p", {}, `Nothing of ${name}'s to undo.`)]),
        ...part("Left as they are: others changed these after them", plan.kept), ...part("Cannot be undone", plan.failed),
        ...(plan.files.length ? [h("div", { class: "row end" }, go)] : []));
      } catch (e) { list.replaceChildren(h("p", {}, `Could not look at the history: ${msg(e)}`)); }
    };
    panel.append(h("p", {}, "Loading…"));
    void this.setup.members().then((m) => {
      // as in Members: owners undo anyone, admins undo editors and viewers
      const me: Role = m.members.find((x) => x.you)?.role ?? "editor";
      const them = m.members.filter((x) => !x.you && (me === "owner" || (me === "admin" && (x.role === "editor" || x.role === "viewer"))));
      if (!them.length) {
        panel.replaceChildren(h("p", {}, me === "owner" || me === "admin" ? "No one else here yet whose changes you can undo." : "Only owners and admins can undo someone's changes."));
        return;
      }
      const who = h("select", { "aria-label": "Whose changes", onchange: () => void load(them[who.selectedIndex]) },
        ...them.map((x) => h("option", {}, x.name.replace(/\s*\([0-9a-f]{4}-[0-9a-f]{4}\)$/, ""))));
      panel.replaceChildren(h("p", { class: "hint" }, "Their edits are taken back and what others wrote stays. Notes they deleted come back; files they made go. " +
        "Nothing leaves the history: By time can bring it all back."), h("label", { class: "row" }, "Whose changes ", who), list);
      void load(them[0]);
    }, (e) => panel.replaceChildren(h("p", {}, `Could not load the members: ${msg(e)}`)));
  }

  /** By time: every change, newest first; any one is a point to go back to. */
  private timePanel(panel: HTMLElement): void {
    let timer = 0;
    const prefix = h("input", { type: "search", placeholder: "Only this folder or file (empty: the whole vault)", dir: "auto",
      oninput: () => { clearTimeout(timer); timer = window.setTimeout(() => void load().catch(() => {}), 300); } });
    const list = h("div");
    const verb: Record<string, string> = { put: "changed", delete: "deleted", mkdir: "made folder", rmdir: "removed folder", conflict: "both changed", noop: "uploaded unchanged" };
    const load = async () => {
      list.replaceChildren(h("p", {}, "Loading…"));
      const rows = await this.setup.history(prefix.value);
      list.replaceChildren(...(rows.length ? rows.map((r) => h("div", { class: "row item" },
        h("div", { class: "grow" }, h("div", { dir: "auto" }, h("strong", {}, r.path), " ", h("span", { class: "hint" }, verb[r.op] ?? r.op)),
          h("div", { class: "hint" }, time(r.ts), ` by ${r.who}${r.copy ? `; the other version is ${r.copy}` : ""}`)),
        h("button", { class: "quiet small", title: "Put it back as it was right after this change", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, () => this.backTo(prefix.value, r.rev, when(r.ts))) }, "Go back to here"))) : [h("p", {}, "No changes here yet.")]));
    };
    panel.append(h("p", { class: "hint" }, "Every change anyone made, newest first. Going back is a new change too: nothing is lost."),
      prefix, list);
    void load().catch((e) => list.replaceChildren(h("p", {}, `Could not load the history: ${msg(e)}`)));
  }

  private async backTo(prefix: string, rev: string, at: string): Promise<void> {
    await this.saveNow();
    const where = prefix.trim() || "the whole vault";
    const plan = await this.setup.restoreTo(prefix, rev, true);
    if (!plan.restored.length && !plan.removed.length) { toast(`${where} is already as it was then.`); return; }
    const few = (ps: string[]) => ps.slice(0, 10).join(", ") + (ps.length > 10 ? ` and ${ps.length - 10} more` : "");
    const text = [`${where} goes back to ${at}.`, plan.restored.length && `Older version for ${plan.restored.length}: ${few(plan.restored)}.`,
      plan.removed.length && `Removed (made later; they stay in the history) ${plan.removed.length}: ${few(plan.removed)}.`].filter(Boolean).join(" ");
    if (!(await confirmBox("Go back?", text, "Go back"))) return;
    await this.setup.restoreTo(prefix, rev, false);
    await this.sync(false);
    await this.render();
    toast(`${where} is back to ${at}.`);
  }

  /** Deleted files: bring one back as it was last uploaded. */
  private deletedPanel(panel: HTMLElement): void {
    panel.append(h("p", {}, "Loading…"));
    void this.setup.deleted().then((rows) => panel.replaceChildren(...(rows.length ? rows.map((r) => h("div", { class: "row item" },
      h("div", { class: "grow" }, h("div", { dir: "auto" }, r.path), h("div", { class: "hint" }, "Deleted ", time(r.ts), ` by ${r.who}`)),
      h("button", { class: "quiet small", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
        const item = (e.currentTarget as HTMLElement).closest(".item");
        if (!(await confirmBox("Bring back?", `${r.path} comes back as it was when ${r.who} deleted it, ${when(r.ts)}.`, "Bring back"))) return;
        await this.setup.restore(r.path, r.rev);
        item?.remove();
        if (!panel.querySelector(".item")) panel.replaceChildren(h("p", {}, "No deleted files."));
        toast(`${r.path} is back.`);
        await this.sync(false);
        await this.refreshTree();
      }) }, "Bring back"))) : [h("p", {}, "No deleted files.")])),
    (e) => panel.replaceChildren(h("p", {}, `Could not load: ${msg(e)}`)));
  }

  async versionsDialog(path: string): Promise<void> {
    await this.saveNow();
    await modal<void>(`Versions of ${baseName(path)}`, (body) => {
      const view = h("div");
      body.append(h("p", {}, "Loading…"));
      void this.setup.versions(path).then((rows) => body.replaceChildren(...(rows.length ? rows.map((r) => h("div", { class: "row item" },
        h("div", { class: "grow" }, time(r.ts), h("span", { class: "hint" }, ` by ${r.who}`)),
        isText(path) && h("button", { class: "ghost small", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          const c = await this.setup.compare(path, r.rev);
          view.replaceChildren(h("h3", {}, `As of ${when(r.ts)}`), h("pre", { class: "old", dir: "auto" }, c.old ?? "(not a text file)"));
        }) }, "Show"),
        h("button", { class: "quiet small", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          if (!(await confirmBox("Restore", `Put back the version of ${when(r.ts)}? The current one stays in the history.`, "Restore"))) return;
          await this.setup.restore(path, r.rev);
          toast("Restored.");
          await this.openFile(path);
          this.edited();
        }) }, "Restore"))) : [h("p", {}, "No uploaded versions yet.")]), view),
      (e) => body.replaceChildren(h("p", {}, `Could not load: ${msg(e)}`)));
    }, true);
  }

  async logDialog(): Promise<void> {
    await modal<void>("Sync log", (body) => {
      body.append(this.activity.length
        ? h("ul", { class: "list log" }, ...[...this.activity].reverse().map(([t, s]) => h("li", { dir: "auto" }, h("span", { class: "hint" }, new Date(t).toLocaleTimeString()), " ", s)))
        : h("p", {}, "Nothing synced since this page opened."));
    }, true);
  }

  async settingsDialog(): Promise<void> {
    await modal<void>("Settings", (body, close) => {
      const s = this.settings;
      const set = !!this.host?.cfg();
      const cur = localStorage.getItem("tgsync-web/theme") ?? "auto";
      const theme = h("select", { onchange: (e: Event) => { localStorage.setItem("tgsync-web/theme", (e.target as HTMLSelectElement).value); applyTheme(); } },
        ...[["auto", "Match the system"], ["light", "Light"], ["dark", "Dark"]].map(([t, name]) => h("option", { value: t, selected: cur === t }, name)));
      const vimKeys = h("input", { type: "checkbox", checked: localStorage.getItem("tgsync-web/vim") === "1", onchange: (e: Event) => {
        localStorage.setItem("tgsync-web/vim", (e.target as HTMLInputElement).checked ? "1" : "0");
        if (this.open && this.editor) void this.saveNow().then(() => this.openFile(this.open!.path, "edit"));
      } });
      body.append(h("h3", {}, "Appearance and typing"), h("label", { class: "row" }, "Theme", theme),
        h("label", { class: "row" }, vimKeys, "Vim keys in the editor"),
        h("p", { class: "hint" }, "Esc for normal mode, i to type, :w to save and sync."),
        h("p", { class: "hint" }, "Keys: Ctrl+S (⌘S) saves and syncs, Alt+N makes a new note, Ctrl+B bold, Ctrl+I italic."));
      if (!this.host) return;
      const auto = h("input", { type: "checkbox", checked: s.auto, onchange: (e: Event) => { s.auto = (e.target as HTMLInputElement).checked; this.saveSettings(); this.schedule(); } });
      const every = h("input", { type: "number", min: 10, max: 3600, value: String(s.every), onchange: (e: Event) => { s.every = Math.max(10, Number((e.target as HTMLInputElement).value) || 30); this.saveSettings(); this.schedule(); } });
      body.append(h("h3", {}, "Syncing"), h("label", { class: "row" }, auto, "Sync by itself"),
        h("label", { class: "row" }, "Check for others' changes every", every, "seconds"));
      if (set) {
        const kinds = Object.entries(CHOICES).map(([k, c]) => h("label", { class: "row" },
          h("input", { type: "checkbox", checked: !s.skip.includes(k), onchange: (e: Event) => {
            s.skip = (e.target as HTMLInputElement).checked ? s.skip.filter((x) => x !== k) : [...s.skip, k];
          } }), c.name));
        const folders = h("textarea", { rows: 2, placeholder: "Folders not synced here, one per line" });
        folders.value = s.skipFolders;
        body.append(h("details", { class: "more" }, h("summary", {}, "Choose what syncs in this browser"), ...kinds, folders,
          h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
            s.skipFolders = folders.value;
            this.saveSettings();
            await this.host!.exclusive(() => this.host!.files.write(DEVICE_IGNORE_FILE, enc.encode(deviceIgnore(s.skip, s.skipFolders, ".obsidian")), Date.now()));
            toast("Saved.");
            void this.sync(false);
          }) }, "Save what syncs")));
        const status = h("pre", { class: "old" }, "…");
        void this.host.use((v) => v.status()).then((st) => {
          status.textContent = `Fingerprint: ${st.fingerprint}\nFiles tracked: ${st.tracked}\nNot uploaded yet: ${st.pending.length}\nMembers: ${st.members.length}${st.problems.length ? `\nProblems: ${st.problems.join("; ")}` : ""}`;
        }, (e) => { status.textContent = msg(e); });
        const pw = h("input", { type: "password", autocomplete: "new-password", placeholder: "Password, at least 8 characters", "aria-label": "Backup password" });
        const pw2 = h("input", { type: "password", autocomplete: "new-password", placeholder: "The same password again", "aria-label": "Backup password again" });
        body.append(h("h3", {}, "Key backup"),
          h("p", { class: "hint" }, "If this device is lost, the backup lets a new one take its place, with your rights in this vault: on its setup page, " +
            "under Join, pick “Restore keys from a backup”. Keep the file and the password, for example in a password manager."),
          h("div", { class: "row" }, pw, pw2),
          h("button", { class: "quiet", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
            if (pw.value !== pw2.value) throw new Error("The two passwords differ.");
            const text = await this.setup.keyBackup(pw.value);
            const a = h("a", { href: URL.createObjectURL(new Blob([text], { type: "text/plain" })), download: `tgsync-keys-${this.vault}.txt` });
            a.click();
            pw.value = pw2.value = "";
            toast("Key backup downloaded. Keep it off this device.");
          }) }, "Download key backup"));
        body.append(h("h3", {}, "Telegram account"), this.accountBody(),
          h("details", { class: "more" }, h("summary", {}, "Sync details, for troubleshooting"), status),
          h("h3", {}, "Leave this vault"),
          h("p", { class: "hint" }, "This browser stops syncing this vault. The files stay here; the group and the other members are not touched."),
          h("button", { class: "quiet danger-text", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
            if (!(await confirmBox("Stop syncing", "Stop syncing this vault in this browser?", "Stop syncing", true))) return;
            await this.setup.leave();
            this.open = null;
            this.editor = null;
            close(null);
            await this.render();
          }) }, "Stop syncing"));
      }
      body.append(set ? "" : h("h3", {}, "Leave this vault"),
        h("p", { class: "hint" }, "Removing deletes this vault's files from this browser only. Synced files stay in the Telegram group and on other devices. Download a zip first if unsure."),
        h("button", { class: "quiet danger-text", onclick: (e: Event) => busy(e.currentTarget as HTMLButtonElement, async () => {
          const name = this.vault!;
          if (!(await confirmBox("Remove vault", `Delete "${name}" and its files from this browser? This cannot be undone here.`, "Delete", true))) return;
          if (set) await this.setup.leave();
          close(null);
          await this.forget();
        }) }, "Remove from this browser"));
    }, true);
  }
}

void new App().start().catch((e) => { $("view").replaceChildren(h("div", { class: "page" }, h("h1", {}, "Could not start"), h("p", {}, msg(e)))); });
