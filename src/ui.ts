// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync's windows and settings tab: log in, start or join a vault, invite, let people in.
import { diffLines } from "diff";
import { App, ButtonComponent, type DropdownComponent, type ExtraButtonComponent, FuzzySuggestModal, Menu, Modal, Notice, Platform, PluginSettingTab, Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import type { LoginPrompts } from "tgsync-core/host/src/node/telegram.ts";
import type TgsyncPlugin from "./main.ts";
import { QR_HOW, qrCanvas } from "tgsync-core/host/src/qr.ts";
import type { Role } from "tgsync-core/host/src/protocol.ts";
import { ROLE_TEXT, firstRole, letInRoles, named, rolesFor, type Ask } from "tgsync-core/host/src/setup.ts";
import { CONFIG, KINDS, deviceIgnore } from "tgsync-core/host/src/choices.ts";
import { vaultIgnore } from "tgsync-core/host/src/paths.ts";

/** Ask one thing in a window. Closing it without an answer cancels. */
export function ask(app: App, title: string, desc: string, secret = false): Promise<string> {
  return new Promise((ok, no) => {
    let answered = false, value = "";
    const m = new Modal(app);
    m.titleEl.setText(title);
    m.contentEl.createEl("p", { text: desc });
    const done = () => { if (!value.trim()) return; answered = true; m.close(); ok(value.trim()); };
    new Setting(m.contentEl)
      .addText((t) => {
        if (secret) t.inputEl.type = "password";
        t.inputEl.setAttr("aria-label", desc);
        t.onChange((v) => { value = v; });
        t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") done(); });
        window.setTimeout(() => t.inputEl.focus(), 0);
      })
      .addButton((b) => b.setButtonText("Continue").setCta().onClick(done));
    m.onClose = () => { if (!answered) no(new Error("Cancelled.")); };
    m.open();
  });
}

export const loginPrompts = (app: App): LoginPrompts => ({
  phone: () => ask(app, "Log in to Telegram", "Phone number with country code, like +491701234567."),
  code: (where) => ask(app, "Log in to Telegram", `Login code. ${where}.`),
  password: () => ask(app, "Log in to Telegram", "Two-step verification password.", true),
  // a phone cannot scan its own screen: phones log in with the number
  ...(Platform.isMobile ? {} : { qr: () => {
    const m = new Modal(app);
    let pick!: () => void, cancel!: (e: Error) => void, done = false;
    const phone = new Promise<void>((ok, no) => { pick = ok; cancel = no; });
    m.titleEl.setText("Log in to Telegram");
    m.contentEl.createEl("p", { text: QR_HOW });
    const box = m.contentEl.createDiv({ cls: "tgsync-qr", text: "Loading…" });
    new Setting(m.contentEl).addButton((b) => b.setButtonText("Use phone number instead").onClick(() => { done = true; pick(); m.close(); }));
    m.onClose = () => { if (!done) cancel(new Error("Cancelled.")); };
    m.open();
    return { show: (url: string) => box.replaceChildren(qrCanvas(createEl("canvas"), url)), phone, close: () => { done = true; m.close(); } };
  } }),
});

/** Show a text to take elsewhere (an invite, a key backup): selected in a box, to copy with Ctrl+C or a long press.
 *  tgsync itself copies nothing. `qr`: also as a QR code, for a phone's camera. A promise: the window opens at once
 *  and the text fills in when ready; if it fails, the window closes and a notice says why. */
export function showText(app: App, title: string, desc: string, text: string | Promise<string>, qr = false): void {
  const m = new Modal(app);
  m.titleEl.setText(title);
  if (desc) m.contentEl.createEl("p", { text: desc });
  const box = m.contentEl.createEl("textarea", { cls: "tgsync-text tgsync-loading", attr: { readonly: "", rows: "4", spellcheck: "false", placeholder: "Loading…" } });
  box.setAttr("aria-label", title);
  box.addEventListener("focus", () => box.select());
  const code = qr ? m.contentEl.createDiv({ cls: "tgsync-qr" }) : null;
  new Setting(m.contentEl).addButton((b) => b.setButtonText("Done").setCta().onClick(() => m.close()));
  m.open();
  Promise.resolve(text).then((t) => {
    box.value = t;
    box.removeClass("tgsync-loading");
    window.setTimeout(() => { box.focus(); box.select(); }, 0);
    code?.appendChild(qrCanvas(createEl("canvas"), t, 4, "QR code of the invite link"));
  }, (e) => {
    m.close();
    new Notice(`tgsync: ${(e as Error).message || String(e)}`, 15_000);
  });
}

/** A notice that says what runs now, until it ends (for an action with no button to show it). */
async function working<T>(text: string, fn: () => Promise<T>): Promise<T> {
  const n = new Notice(`tgsync: ${text}`, 0);
  try { return await fn(); } finally { n.hide(); }
}

/** Run a button's action: the button waits while it runs; a problem is shown, not thrown. */
async function busy(b: ButtonComponent, fn: () => Promise<void>): Promise<void> {
  if (b.disabled) return; // a second tap while it runs
  const doc = b.buttonEl.doc, had = doc.activeElement === b.buttonEl; // settings can be a window of its own
  b.setDisabled(true);
  b.buttonEl.addClass("tgsync-busy"); // a spinner (styles.css)
  try { await fn(); } catch (e) {
    const msg = (e as Error).message || String(e);
    if (msg !== "Cancelled.") new Notice(`tgsync: ${msg}`, 15_000);
  } finally {
    b.setDisabled(false);
    b.buttonEl.removeClass("tgsync-busy");
    if (had && b.buttonEl.isConnected && doc.activeElement === doc.body) b.buttonEl.focus(); // disabling it dropped focus
  }
}

/** Ask yes or no in a window. -> true for `yes`. */
export function confirm(app: App, title: string, desc: string, yes: string): Promise<boolean> {
  return new Promise((ok) => {
    let said = false;
    const m = new Modal(app);
    m.titleEl.setText(title);
    m.contentEl.createEl("p", { text: desc });
    new Setting(m.contentEl)
      .addButton((b) => b.setButtonText(yes).setDestructive().onClick(() => { said = true; m.close(); }))
      .addButton((b) => b.setButtonText("Cancel").onClick(() => m.close()));
    m.onClose = () => ok(said);
    m.open();
  });
}

/** What every recovery confirmation says it does to others. */
const EVERYONE = "Syncs to everyone. Can be undone from history.";
/** Up to 10 paths, then "and N more". */
const few = (ps: string[]) => ps.slice(0, 10).join(", ") + (ps.length > 10 ? ` and ${ps.length - 10} more` : "");

/** Two panes, as Obsidian Sync's version history: rows by group on the left, the chosen one on the right (`el` is
 *  the grid). Drawn at once from what this device knows, then again only if Telegram has news (the choice stays).
 *  `open(r, view, live)` draws the right pane at once; what it loads later goes in only while `live()` (no later click). */
async function panes<R>(el: HTMLElement, rows: (fresh: boolean) => Promise<R[]>, o: {
  key: (r: R) => string; group: (r: R) => string; unit: string; label: (r: R, i: number) => string; empty: string;
  open: (r: R, view: HTMLElement, live: () => boolean) => void;
  /** Several rows chosen, as in a file list: Ctrl or Cmd adds or drops one, Shift takes all up to it (`can`: rows that may be). */
  many: { can: (r: R) => boolean; open: (rs: R[], view: HTMLElement) => void };
}): Promise<void> {
  el.empty();
  el.createEl("p", { text: "Loading…", cls: "tgsync-loading" });
  let drawn: string | null = null, asked = 0;
  const chosen = new Set<string>();
  // Shift goes from the row `from`, on top of `kept` (what was chosen by then). `auto`: the newest row opened by itself, nobody chose it.
  let from = "", kept: string[] = [], auto = false;
  const draw = (list: R[]) => {
    const keys = list.map(o.key).join("\n");
    if (keys === drawn) return;
    drawn = keys;
    el.empty();
    if (!list.length) { el.createEl("p", { text: o.empty }); return; }
    const left = el.createDiv({ cls: "tgsync-versions-list" }), right = el.createDiv({ cls: "tgsync-versions-view" });
    const items: HTMLElement[] = [];
    let last: string | null = null;
    /** Draw what is chosen: one row as itself, more as a list. */
    const open = () => {
      for (const [i, el] of items.entries()) {
        el.removeClass("is-active"); el.removeAttribute("aria-current");
        if (chosen.has(o.key(list[i]))) { el.addClass("is-active"); el.setAttr("aria-current", "true"); }
      }
      const rs = list.filter((r) => chosen.has(o.key(r))), ask = ++asked;
      right.empty();
      if (rs.length === 1) o.open(rs[0], right, () => ask === asked); else if (rs.length) o.many.open(rs, right);
    };
    const pick = (i: number, e: MouseEvent | KeyboardEvent) => {
      const k = o.key(list[i]), add = e.ctrlKey || e.metaKey, can = (key: string) => list.some((r) => o.key(r) === key && o.many.can(r));
      if (e.shiftKey) {
        const on = list.flatMap((r, j) => (kept.includes(o.key(r)) ? [j] : []));
        let a = list.findIndex((r) => o.key(r) === from);
        if (!kept.includes(from) && on.length) a = on.reduce((x, y) => (Math.abs(y - i) < Math.abs(x - i) ? y : x)); // Ctrl dropped it: from the nearest chosen row
        if (a < 0) a = i;
        chosen.clear();
        for (const key of [...kept, ...list.slice(Math.min(a, i), Math.max(a, i) + 1).map(o.key)]) if (can(key)) chosen.add(key);
      } else {
        if (add && !can(k)) return;
        if (!add || auto) chosen.clear();
        for (const key of [...chosen]) if (!can(key)) chosen.delete(key); // a folder's row was open
        if (!chosen.delete(k)) chosen.add(k);
        from = k; kept = [...chosen];
      }
      auto = false;
      open();
    };
    for (const [i, r] of list.entries()) {
      const g = o.group(r);
      if (g !== last) {
        last = g;
        const n = list.filter((x) => o.group(x) === g).length;
        left.createDiv({ cls: "tgsync-versions-group", text: `${g} · ${n} ${o.unit}${n === 1 ? "" : "s"}` });
      }
      const item = left.createDiv({ cls: "tgsync-versions-item", text: o.label(r, i), attr: { role: "button", tabindex: "0" } });
      item.onClickEvent((e) => pick(i, e));
      item.addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(i, e); } });
      items.push(item);
    }
    for (const k of [...chosen]) if (!list.some((r) => o.key(r) === k)) chosen.delete(k);
    kept = kept.filter((k) => list.some((r) => o.key(r) === k));
    if (!chosen.size) { from = o.key(list[0]); chosen.add(from); kept = [from]; auto = true; }
    open(); // what was chosen before, else the newest, as in Obsidian Sync
  };
  draw(await rows(false));
  draw(await rows(true));
}

const day = (ts: number) => new Date(ts * 1000).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const hour = (ts: number) => new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

type Row = { rev: string; first?: string; ts: number; who: string; by: string; op: string; path: string; copy: string | null; now?: string };
const VERB: Record<string, string> = { put: "changed", delete: "deleted", mkdir: "made folder", rmdir: "removed folder", conflict: "both changed", noop: "uploaded unchanged" };
/** `prefix` (a folder or file; "" = the whole vault) holds `p`. */
const inside = (prefix: string) => { const dir = prefix.replace(/\/+$/, ""); return (p: string) => !dir || p === dir || p.startsWith(dir + "/"); };
const STALE = new Error("stale");
/** One person's uploads of one note, less than this apart (seconds), show as one change: a pause while typing is no new one. */
const ONE_CHANGE = 2 * 60;

/** Version history, as in Obsidian Sync: every change by day on the left (of a file or folder, of one person, all or
 *  only changes (no deletes, no new folders), or only deleted files), the chosen one on the right with what it changed and one button to put it back. One person
 *  picked: undo all they changed. "…": the folder back to that point. Same words as on the web. */
export class HistoryModal extends Modal {
  private prefix: string;
  private what = "all"; // all, changes (no deletes, no new folders) or deleted (only files deleted and not back)
  private by = ""; // one person's changes (member id); "": everyone's
  private people = new Map<string, string>(); // id -> name, of everyone seen in a list
  private who!: DropdownComponent;
  private undoEl!: HTMLElement;
  private list!: HTMLElement;
  private gen = 0;
  private undoAsked = 0;
  /** What each change did (this device's copy, read once): a click shows it at once when read ahead. */
  private changes = new Map<string, ReturnType<TgsyncPlugin["setup"]["change"]>>();

  constructor(app: App, private plugin: TgsyncPlugin, path = "") {
    super(app);
    this.prefix = path;
  }

  onOpen(): void {
    this.titleEl.setText("Version history");
    this.modalEl.addClass("tgsync-history");
    const el = this.contentEl;
    new Setting(el).setName("Show")
      .addText((t) => {
        t.setPlaceholder("File or folder").setValue(this.prefix).onChange((v) => { this.prefix = v; });
        t.inputEl.setAttr("aria-label", "File or folder");
        t.inputEl.addEventListener("change", () => void this.draw()); // Enter, or leaving the box
      })
      .addDropdown((d) => {
        this.who = d;
        d.selectEl.setAttr("aria-label", "Whose changes");
        d.addOption("", "Everyone").onChange((v) => { this.by = v; void this.draw(); });
      })
      .addDropdown((d) => {
        d.selectEl.setAttr("aria-label", "What");
        d.addOption("all", "All changes").addOption("changes", "Only changes").addOption("deleted", "Deleted files")
          .onChange((v) => { this.what = v; void this.draw(); });
      });
    this.undoEl = el.createDiv();
    this.list = el.createDiv({ cls: "tgsync-panes" });
    void this.draw();
  }

  /** The list again, as the filters say now; a list still loading for older filters is dropped. */
  private draw(): Promise<void> {
    const gen = ++this.gen, prefix = this.prefix.trim(), by = this.by, what = this.what, only = what === "deleted";
    this.changes.clear(); // a new list may know more (a version now on this device)
    void this.undoBar(by, prefix);
    return panes(this.list, async (fresh) => {
      const rows: Row[] = only // the filters apply before the newest 200 are taken
        ? (await this.plugin.setup.deleted(fresh, prefix, by))
          .map((d) => ({ rev: d.del, ts: d.ts, who: d.who, by: d.by, op: "delete", path: d.path, copy: null }))
        : await this.plugin.setup.history(prefix, fresh, what === "changes" ? ["delete", "rmdir", "mkdir"] : [], by, ONE_CHANGE);
      if (gen !== this.gen) throw STALE;
      for (const r of rows.filter((x) => x.op === "put" || x.op === "delete").slice(0, 3)) void this.change(r).catch(() => {}); // read ahead: the first clicks wait for nothing
      this.seen(rows); // shortcut: lists people among the newest 200 changes; a full list needs the core's names
      return rows;
    }, {
      key: (r) => r.rev, group: (r) => day(r.ts), unit: only ? "file" : "change",
      label: (r) => `${hour(r.ts)} · ${r.who} ${VERB[r.op] ?? r.op} ${r.path}`,
      empty: only ? "No deleted files here." : by ? `No changes by ${this.people.get(by) ?? "them"} here.` : "No changes here yet.",
      open: (r, view, live) => this.show(r, prefix, view, live),
      many: { can: (r) => r.op === "put" || r.op === "delete", open: (rs, view) => this.showMany(rs, view) },
    }).catch((e) => {
      if (gen !== this.gen) return;
      this.list.empty();
      this.list.createEl("p", { text: `Could not load the history: ${(e as Error).message}` });
    });
  }

  /** Several changes chosen: which, and one button to put them all back. */
  private showMany(rows: Row[], view: HTMLElement): void {
    const only = rows.every((r) => r.op === "delete");
    new Setting(view).setName(`${rows.length} selected`).addButton((b) => {
      b.setButtonText(only ? "Bring back" : "Restore").onClick(() => busy(b, () => this.putBackMany(rows, only)));
      if (only) b.setCta();
    });
    for (const r of rows) view.createDiv({ cls: "tgsync-same", text: r.now ?? r.path });
  }

  private async putBackMany(chosen: Row[], only: boolean): Promise<void> {
    const to = (r: Row) => r.now ?? r.path; // renamed since: the note as it is called now
    // one file chosen twice: its newest chosen version (the list is newest first)
    const rows = chosen.filter((r, i) => chosen.findIndex((x) => to(x) === to(r)) === i), many = (n: number) => (n === 1 ? "1 file" : `${n} files`);
    if (!(await confirm(this.app, `${only ? "Bring back" : "Restore"} ${many(rows.length)}?`, [`${few(rows.map((r) => (r.op === "put" ? `${to(r)} (${new Date(r.ts * 1000).toLocaleString()})` : to(r))))}.`,
      rows.length < chosen.length && "A file selected more than once: its newest selected version.", EVERYONE].filter(Boolean).join(" "), only ? "Bring back" : "Restore"))) return;
    const failed: string[] = [];
    for (const r of rows) try {
      const rev = r.op === "put" ? r.rev : (await this.change(r)).prev;
      if (!rev) throw new Error("never uploaded");
      await this.plugin.setup.restore(to(r), rev);
    } catch (e) { failed.push(`${to(r)}: ${(e as Error).message || String(e)}`); }
    const done = rows.length - failed.length;
    if (done) new Notice(`tgsync: ${many(done)} ${only ? "brought back" : "restored"}.`);
    if (failed.length) new Notice(`tgsync: not ${only ? "brought back" : "restored"}: ${few(failed)}`, 15_000);
    const gen = this.gen;
    void this.plugin.sync(false).finally(() => { if (gen === this.gen) void this.draw(); }); // the list without them, once shared
  }

  /** Everyone in `rows` into the person menu. */
  private seen(rows: Row[]): void {
    const n = this.people.size;
    for (const r of rows) if (!this.people.has(r.by)) this.people.set(r.by, r.who);
    if (this.people.size === n) return;
    this.who.selectEl.empty();
    this.who.addOption("", "Everyone");
    // with the short code Members shows: one person on two devices, or joined again, has two keys
    for (const [id, name] of this.people) this.who.addOption(id, `${name} · ${id.slice(0, 4)}-${id.slice(4, 8)}`);
    this.who.setValue(this.by);
  }

  /** One person picked, and you may undo their changes (owners: anyone; admins: editors and viewers): Undo all. */
  private async undoBar(by: string, prefix: string): Promise<void> {
    const ask = ++this.undoAsked;
    this.undoEl.empty();
    if (!by) return;
    const m = await this.plugin.setup.members().catch(() => null);
    if (ask !== this.undoAsked || !m) return; // filters changed meanwhile: a later call draws it
    this.undoEl.empty();
    const me = m.members.find((x) => x.you), x = m.members.find((x) => x.id === by), name = this.people.get(by) ?? x?.name ?? "them";
    if (x?.you) return;
    if (!(me?.role === "owner" || (me?.role === "admin" && (!x || x.role === "editor" || x.role === "viewer")))) {
      return;
    }
    new Setting(this.undoEl).setName(`Undo all of ${name}'s changes${prefix ? ` in ${prefix}` : ""}`)
      .addButton((b) => b.setButtonText("Undo all").onClick(() => busy(b, () => this.undo(by, name, prefix))));
  }

  private async undo(by: string, name: string, prefix: string): Promise<void> {
    const under = inside(prefix), plan = await this.plugin.setup.undoMember(by, 0, true);
    const paths = plan.files.map((f) => f.path).filter(under), kept = plan.kept.filter(under);
    const failed = plan.failed.filter((f) => under(f.slice(0, f.indexOf(": "))));
    if (!paths.length) { new Notice(`tgsync: nothing of ${name}'s to undo${prefix ? ` in ${prefix}` : ""}.`); return; }
    const desc = [`${paths.length === 1 ? "1 file goes" : `${paths.length} files go`} back to before ${name} changed ${paths.length === 1 ? "it" : "them"}: ${few(paths)}.`,
      kept.length && `Kept (others changed them later): ${few(kept)}.`,
      failed.length && `Cannot be undone: ${few(failed)}.`, EVERYONE].filter(Boolean).join(" ");
    if (!(await confirm(this.app, `Undo ${name}'s changes?`, desc, "Undo"))) return;
    const done = await this.plugin.setup.undoMember(by, 0, false, paths);
    for (const f of done.failed) new Notice(`tgsync: not undone: ${f}`, 15_000);
    const n = done.restored.length + done.removed.length;
    new Notice(`tgsync: ${name}'s changes are undone in ${n === 1 ? "1 file" : `${n} files`}.`);
    this.close();
    void this.plugin.sync(false);
  }

  /** What change `r` did, read once (see `changes`); a failed read is tried again at the next click. */
  private change(r: Row): ReturnType<TgsyncPlugin["setup"]["change"]> {
    const k = `${r.path}\n${r.rev}`, had = this.changes.get(k);
    if (had) return had;
    const c = this.plugin.setup.change(r.path, r.rev, r.first);
    this.changes.set(k, c);
    const drop = () => { if (this.changes.get(k) === c) this.changes.delete(k); };
    c.then((x) => { if (x.later) drop(); }, drop);
    return c;
  }

  /** The right pane, at once: what the change was, its buttons and "…" (Go back to here); what it did fills in. */
  private show(r: Row, prefix: string, view: HTMLElement, live: () => boolean): void {
    const when = new Date(r.ts * 1000).toLocaleString();
    const head = new Setting(view).setName(`${r.who} ${VERB[r.op] ?? r.op} ${r.path}`).setDesc(`${when}${r.copy ? ` · other version: ${r.copy}` : ""}`);
    if (r.op === "put") head.addButton((b) => b.setButtonText("Restore").onClick(() => busy(b, async () => {
      if (!(await confirm(this.app, "Restore this version?", EVERYONE, "Restore"))) return;
      const at = r.now ?? r.path; // renamed since: the note as it is called now
      await this.plugin.setup.restore(at, r.rev);
      new Notice(`tgsync: ${at} is back as of ${when}.`);
      this.close();
      void this.plugin.sync(false);
    })));
    let more = null as HTMLElement | null;
    head.addExtraButton((b) => { more = b.extraSettingsEl; more.setAttr("role", "button"); b.setIcon("more-horizontal").setTooltip("More").onClick(() => {
      const box = b.extraSettingsEl.getBoundingClientRect();
      new Menu().addItem((i) => i.setTitle("Go back to here").setIcon("history").onClick(() => {
        this.back(prefix, r.rev, when).catch((e) => { if ((e as Error).message !== "Cancelled.") new Notice(`tgsync: ${(e as Error).message}`, 15_000); });
      })).showAtPosition({ x: box.left, y: box.bottom });
    }); });
    const out = view.createDiv({ cls: "tgsync-diff" }), say = (text: string) => out.createEl("p", { text });
    if (r.op !== "put" && r.op !== "delete") return;
    say("Loading…").addClass("tgsync-loading");
    this.change(r).then((c) => {
      if (!live()) return;
      out.empty();
      const prev = c.prev;
      if (r.op === "delete" && prev) head.addButton((b) => {
        b.setButtonText("Bring back").setCta().onClick(() => busy(b, async () => {
          if (!(await confirm(this.app, `Bring back ${r.path}?`, EVERYONE, "Bring back"))) return;
          await this.plugin.setup.restore(r.path, prev);
          new Notice(`tgsync: ${r.path} is back.`);
          view.empty();
          view.createEl("p", { text: `${r.path} is back.` });
          const gen = this.gen;
          void this.plugin.sync(false).finally(() => { if (gen === this.gen) void this.draw(); }); // the list without it, once shared
        }));
        if (more) head.controlEl.insertBefore?.(b.buttonEl, more); // before "…", as when drawn together
      });
      if (r.op === "delete") {
        if (!prev) say("Never uploaded: nothing to bring back.");
        else if (c.before === null) say("No preview.");
        else out.createDiv({ cls: "tgsync-versions-text", text: c.before });
      } else if (c.after === null) say("No preview.");
      else if (c.before === null) out.createDiv({ cls: "tgsync-versions-text", text: c.after });
      else if (!prev) { say("First version."); out.createDiv({ cls: "tgsync-versions-text", text: c.after }); }
      else if (!drawDiff(out, c.before, c.after)) say("No change.");
    }, (e) => {
      if (!live()) return;
      out.empty();
      say(`Could not load it: ${(e as Error).message}`);
    });
  }

  /** `prefix` back as it was right after `rev`, once the person saw what changes. */
  private async back(prefix: string, rev: string, when: string): Promise<void> {
    const where = prefix || "the whole vault";
    const plan = await working("checking what changes…", () => this.plugin.setup.restoreTo(prefix, rev, true));
    if (!plan.restored.length && !plan.removed.length) { new Notice(`tgsync: ${where} is already as it was then.`); return; }
    const desc = [`${where} goes back to ${when}.`,
      plan.restored.length && `Older version: ${few(plan.restored)}.`,
      plan.removed.length && `Removed (made later): ${few(plan.removed)}.`, EVERYONE].filter(Boolean).join(" ");
    if (!(await confirm(this.app, "Go back?", desc, "Go back"))) return;
    const done = await working(`${where} goes back…`, () => this.plugin.setup.restoreTo(prefix, rev, false)); // from a menu: no button to spin
    for (const f of done.failed) new Notice(`tgsync: not restored: ${f}`, 15_000);
    new Notice(`tgsync: ${where} is back as of ${when}.`);
    this.close();
    void this.plugin.sync(false);
  }
}

/** What changed between two texts, line by line, into `el`: removed lines red, added lines green. -> any change. */
function drawDiff(el: HTMLElement, before: string, after: string): boolean {
  const parts = diffLines(before, after);
  if (parts.every((p) => !p.added && !p.removed)) return false;
  for (const p of parts) {
    const [sign, cls] = p.added ? ["+ ", "tgsync-added"] : p.removed ? ["- ", "tgsync-removed"] : ["  ", "tgsync-same"];
    el.createDiv({ text: p.value.replace(/\n$/, "").split("\n").map((l) => sign + l).join("\n"), cls });
  }
  return true;
}

/** Pick one of these folders. */
class FolderPicker extends FuzzySuggestModal<string> {
  constructor(app: App, private folders: string[], private pick: (path: string) => void) { super(app); this.setPlaceholder("Folder"); }
  getItems(): string[] { return this.folders; }
  getItemText(f: string): string { return f; }
  onChooseItem(f: string): void { this.pick(f); }
}

/** "Someone asks to join": let in, or refuse (not asked again). Closed: it waits in the status bar. */
export class AcceptModal extends Modal {
  /** Requests with a window open now: one window per request. */
  private static showing = new Set<string>();
  constructor(app: App, private plugin: TgsyncPlugin, private req: Ask) { super(app); }

  open(): void {
    if (AcceptModal.showing.has(this.req.recipient)) return;
    AcceptModal.showing.add(this.req.recipient);
    super.open();
  }

  onClose(): void { AcceptModal.showing.delete(this.req.recipient); }

  onOpen(): void {
    const r = this.req, who = named(r.name, r.code);
    this.titleEl.setText(r.fromMe ? `Your device (${r.code}) asks to join this vault` : `${who} asks to join this vault`); // the code, to check
    let role = firstRole(r);
    label(new Setting(this.contentEl).setName("Role").addDropdown((d) => {
      for (const x of letInRoles(r.myRole)) d.addOption(x, ROLE_TEXT[x][0]);
      d.setValue(role).onChange((x) => { role = x as Role; });
    }));
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Let in").setCta().onClick(() => busy(b, async () => {
        await this.plugin.setup.accept(r, role);
        this.plugin.decided(r);
        new Notice(`tgsync: ${who} is in, as ${ROLE_TEXT[role][0].toLowerCase()}. ${r.fromMe ? "That device" : "Their tgsync"} finishes joining by itself.`);
        this.close();
      })))
      .addButton((b) => b.setButtonText("Refuse").onClick(() => { this.plugin.refuse(this.req); this.close(); }));
  }
}

type Team = Awaited<ReturnType<TgsyncPlugin["setup"]["members"]>>;

/** A row with buttons or inputs, drawn by `render`. */
const row = (name: string, desc: string, draw: (s: Setting) => unknown, aliases?: string[]): SettingDefinition =>
  ({ name, desc, render: (s) => { draw(s); label(s, name); }, aliases });
/** Screen readers: a row's fields, menus and switches are named by the row (Obsidian does not link them). */
function label(s: Setting, name = s.nameEl.textContent ?? ""): Setting {
  for (const e of Array.from(s.controlEl.querySelectorAll("input, textarea, select"))) if (!e.hasAttribute("aria-label")) e.setAttribute("aria-label", name);
  return s;
}

export class TgsyncSettingTab extends PluginSettingTab {
  /** Not set up yet: the path picked on the first screen (null: not picked). */
  private path: "join" | "start" | "restore" | null = null;
  /** The invite pasted on the join path (kept across redraws). */
  private invite = "";

  /** An obsidian://tgsync?invite=… link was opened: the join path, filled in. */
  openJoin(invite: string): void {
    this.invite = invite;
    this.go("join");
  }
  /** Members: null until loaded (when the Members rows are drawn); a string: why they could not load. */
  private team: Team | string | null = null;
  private statusEl: HTMLElement | null = null;
  constructor(app: App, private plugin: TgsyncPlugin) { super(app, plugin); }

  // Obsidian draws the definitions of the last update(), also when the tab opens again: update() whenever they change.
  hide(): void {
    super.hide();
    this.teamAsked = false; // the members stay, shown at once next time, and are loaded afresh
    this.update();
  }
  private teamAsked = false;

  /** What decides which rows show; drawn: as of the last update(). */
  private shape(): string {
    const p = this.plugin, s = p.setup;
    return [!!p.host?.cfg(), s.isWaiting(), p.state === "removed", failed(p), p.paused, p.readOnly, s.loggedIn(), s.needsApiKey(), ...p.pending.map((r) => r.recipient), "", ...p.refused.map((r) => r.recipient)].join();
  }
  private drawn = "";

  getSettingDefinitions(): SettingDefinitionItem[] {
    const p = this.plugin, s = p.setup;
    this.drawn = this.shape();
    if (s.isWaiting()) return [this.waiting()]; // before set up: asking again after being removed
    if (p.host?.cfg()) { this.path = null; return p.state === "removed" ? [this.removed(), this.advanced()] : this.synced(); }
    if (this.path === "join") return [this.joinSteps(), this.advanced()];
    if (this.path === "start") return [this.startSteps(), this.advanced()];
    if (this.path === "restore") return [this.restoreSteps(), this.advanced()];
    return [{
      type: "group", heading: "Set up syncing", items: [
        row("I have an invite", "",
          (r) => r.addButton((b) => b.setButtonText("Join a vault").setCta().onClick(() => this.go("join"))), ["join", "invite"]),
        row("Start a new vault", "",
          (r) => r.addButton((b) => b.setButtonText("Start a vault").onClick(() => this.go("start"))), ["start", "telegram"]),
        row("I have a key backup", "",
          (r) => r.addButton((b) => b.setButtonText("Restore keys").onClick(() => this.go("restore"))), ["backup", "restore", "lost", "keys"]),
      ],
    }, this.advanced()];
  }

  getControlValue(key: string): unknown {
    const p = this.plugin;
    if (key.startsWith("kind:")) return !p.settings.skip.includes(key.slice(5));
    if (key.startsWith("config:")) return p.settings.config.includes(key.slice(7));
    return (p.settings as unknown as Record<string, unknown>)[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const p = this.plugin;
    if (key.startsWith("kind:")) { // a Selective sync switch
      const k = key.slice(5), rest = p.settings.skip.filter((x) => x !== k);
      p.settings.skip = value ? rest : [...rest, k];
      await p.saveChoices();
      return;
    }
    if (key.startsWith("config:")) { // a Vault configuration sync switch
      const k = key.slice(7), rest = p.settings.config.filter((x) => x !== k), name = CONFIG[k as keyof typeof CONFIG]?.name ?? k;
      if (value && p.host?.cfg() && !await confirm(this.app, `Sync ${name}?`, `The vault's ${name.toLowerCase()} replace${name.endsWith("s") ? "" : "s"} this device's.`, "Sync")) { this.update(); return; }
      p.settings.config = value ? [...rest, k] : rest;
      await p.saveChoices(!!value);
      return;
    }
    Object.assign(p.settings, { [key]: typeof value === "string" ? value.trim() : value });
    await p.save();
  }

  private go(path: "join" | "start" | "restore" | null): void {
    this.path = path;
    this.update();
    // the button pressed is gone: keyboard focus goes to the new screen's first button, not the page
    window.setTimeout(() => this.containerEl.querySelector<HTMLElement>(".extra-setting-button, button")?.focus(), 0);
  }

  private back(): (b: ExtraButtonComponent) => unknown {
    return (b) => { b.setIcon("arrow-left").setTooltip("Back").onClick(() => this.go(null)); b.extraSettingsEl.addClass("tgsync-back"); };
  }

  private waiting(): SettingDefinitionItem {
    const s = this.plugin.setup;
    return {
      type: "group", heading: "Waiting to be let in", items: [
        row("Your code: …", "", (r) => {
          void s.waiting().then((w) => { if (w) r.setName(`Your code: ${w.code}`); });
          r.addButton((b) => b.setButtonText("Cancel").onClick(() => {
            s.cancelJoin();
            new Notice("tgsync: no longer asking to join.");
            this.go("join"); // the invite still filled in
          }));
        }),
      ],
    };
  }

  /** Removed from this vault: ask to come back, or stop syncing it here. */
  private removed(): SettingDefinitionItem {
    const s = this.plugin.setup;
    return {
      type: "group", heading: "You were removed from this vault", items: [
        row("", "", (r) => r // two ways out, side by side: back into this vault, or set this one up anew (files stay)
          .addButton((b) => b.setButtonText("Ask to join again").setCta().onClick(() => busy(b, async () => {
            await s.rejoin();
            this.update();
          })))
          .addButton((b) => b.setButtonText("Start over").onClick(() => busy(b, async () => {
            await s.leave();
            this.plugin.resume(); // the pause was this vault's
            this.plugin.setPending([]); // this vault's requests are not this device's business now
            this.update();
          }))), ["removed", "join", "rejoin", "leave", "start over"]),
      ],
    };
  }

  /** "I have an invite": paste it, log in if needed (the invite brings the Telegram API key), ask to join. */
  private joinSteps(): SettingDefinitionItem {
    const p = this.plugin, s = p.setup;
    return {
      type: "group", heading: "Join a vault", extraButtons: [this.back()], items: [
        row("Invite link", "", (r) => { r
          .addText((t) => t.setValue(this.invite).onChange((v) => { this.invite = v; }))
          .addButton((b) => b.setButtonText("Join").setCta().onClick(() => busy(b, async () => {
            const invite = this.invite; // the one confirmed, even if an invite link opens meanwhile
            s.checkInvite(invite); // a typo is told now, before logging in
            const w = await s.joinNew(invite, p.settings, loginPrompts(this.app));
            if (w) new Notice(`tgsync: asked to join (your code: ${w.code}). You are in as soon as the vault's owner lets you in.`);
            else { new Notice("tgsync: joined. Your vault is in sync."); p.schedule(); this.invite = ""; } // waiting: kept for Cancel
            this.update();
          })));
          r.settingEl.addClass("tgsync-wide");
        }, ["invite", "join"]),
      ],
    };
  }

  /** "I have a key backup": paste it, type its password; then join its vault (no one has to let you in). */
  private restoreSteps(): SettingDefinitionItem {
    const s = this.plugin.setup;
    let text = "", password = "";
    return {
      type: "group", heading: "Restore keys from a backup", extraButtons: [this.back()], items: [
        row("Key backup", "", (r) => r.addTextArea((t) => {
          t.onChange((v) => { text = v; });
        }).settingEl.addClass("tgsync-wide")),
        row("Password", "", (r) => r
          .addText((t) => { t.inputEl.type = "password"; t.onChange((v) => { password = v.trim(); }); })
          .addButton((b) => b.setButtonText("Restore").setCta().onClick(() => busy(b, async () => {
            const vaults = await s.restoreKeys(text, password);
            if (vaults.length) {
              this.invite = vaults[0].code;
              new Notice(`tgsync: keys restored. Press Join to reconnect ${vaults[0].name}.`, 15_000);
              this.go("join");
            } else {
              new Notice("tgsync: keys restored. Join your vault with its invite.", 15_000);
              this.go(null);
            }
          }))).settingEl.addClass("tgsync-wide"), ["backup", "restore"]),
      ],
    };
  }

  /** "Start a new vault": (API key), log in, start. Steps already done are not shown. */
  private startSteps(): SettingDefinitionItem {
    const p = this.plugin, s = p.setup;
    const items: SettingDefinition[] = [];
    let n = 0;
    if (!s.loggedIn()) {
      if (s.needsApiKey()) {
        items.push(row(`${++n}. Get a Telegram API key (once)`, "",
          (r) => r.addButton((b) => b.setButtonText("Open my.telegram.org").onClick(() => window.open("https://my.telegram.org/apps"))),
          ["api key", "api id", "api hash"]), ...this.keyFields());
      }
      items.push(row(`${++n}. Log in to Telegram`, "",
        (r) => r.addButton((b) => b.setButtonText("Log in").setCta().onClick(() => busy(b, async () => {
          new Notice(`tgsync: logged in as ${await s.login(p.settings, loginPrompts(this.app))}`);
          this.update();
        }))), ["log in", "telegram"]));
    }
    items.push(row(`${++n}. Start syncing`, "",
      (r) => r.addButton((b) => {
        b.setButtonText("Start").onClick(() => busy(b, async () => {
          await s.create();
          new Notice("tgsync: vault started. Pick what syncs: Synced folders, below.", 15_000);
          await p.sync(true);
          this.update();
        }));
        if (s.loggedIn()) b.setCta(); else b.setDisabled(true).setTooltip("Log in first");
      })));
    return { type: "group", heading: "Start a new vault", extraButtons: [this.back()], items };
  }

  private keyFields(): SettingDefinition[] {
    return [
      { name: "Telegram API id", control: { type: "text", key: "apiId" } },
      { name: "Telegram API hash", control: { type: "text", key: "apiHash" } },
    ];
  }

  /** Rarely needed: your own API key (not set up), a proxy. A page of its own. */
  private advanced(): SettingDefinitionItem {
    const p = this.plugin, s = p.setup, set = !!p.host?.cfg();
    const items: SettingDefinition[] = [];
    if (!set && !s.needsApiKey()) items.push(...this.keyFields());
    if (!Platform.isMobile) {
      items.push({ name: "Proxy",
        control: { type: "text", key: "proxy", placeholder: "socks5://127.0.0.1:1080" }, aliases: ["socks", "blocked"] });
    }
    return {
      type: "page", name: "Advanced",
      visible: items.length > 0,
      items: [{ type: "group", items }],
    };
  }

  /** The status card's first line, e.g. "✓ Synced · last synced 2 min ago". */
  private statusLine(): string {
    return statusDetail(this.plugin);
  }

  /** Sync's state changed: the open settings page shows it at once (nothing else is redrawn). */
  refreshStatus(): void {
    if (this.shape() !== this.drawn) this.update(); // say, let in by the owner: the synced rows now
    else if (this.statusEl?.isConnected) this.statusEl.setText(this.statusLine());
  }

  /** Set up, in Obsidian Sync's order: the remote vault (Disconnect), status and its action; then what syncs,
   *  members, history, account and backup; rare options in Advanced. */
  private synced(): SettingDefinitionItem[] {
    const p = this.plugin, s = p.setup;
    return [{
      type: "group", items: [
        row("Remote vault", "", (r) => r
          .addButton((b) => b.setButtonText("Disconnect…").setDestructive().onClick(() => busy(b, async () => {
            if (!await confirm(this.app, "Disconnect this vault?", "Your files stay here. Others are not affected.", "Disconnect")) return;
            await s.leave();
            p.resume(); // the pause was this vault's
            p.setPending([]);
            p.activity = [];
            new Notice("tgsync: this vault no longer syncs on this device.");
            this.update();
          }))), ["remote vault", "disconnect", "leave", "unlink", "stop syncing"]),
        row(this.statusLine(), !s.loggedIn() ? ""
          : p.readOnly ? "Viewer: your changes are not uploaded."
          : !p.settings.folders.length ? "Nothing syncs yet: add Synced folders." : "", (r) => {
          this.statusEl = r.nameEl;
          r.setName(this.statusLine());
          if (s.loggedIn()) {
            if (p.paused) r.addButton((b) => b.setButtonText("Resume").onClick(() => { p.resume(); this.update(); })); // as in the pane: no extra sync
            else r.addButton((b) => b.setButtonText("Pause").onClick(() => { p.pause(); this.update(); })).addButton((b) => b.setButtonText(failed(p) ? "Try again" : "Sync now").onClick(() => busy(b, async () => { await p.sync(true); this.update(); })));
            r.addButton((b) => b.setButtonText("Invite…").setCta().onClick(() => {
              showText(this.app, "Invite", "", s.inviteLink(), true);
            }));
          } else {
            r.addButton((b) => b.setButtonText("Log in").setCta().onClick(() => busy(b, async () => {
              new Notice(`tgsync: logged in as ${await s.login(p.settings, loginPrompts(this.app))}`);
              this.update();
            })));
          }
        }, ["status", "sync now", "resume", "try again", "log in", "copy invite", "invite", "invite link", "qr", "add device", "share"]),
      ],
    }, {
      // a request whose window was closed waits here, at the top, until let in or refused
      type: "group", heading: "Waiting to be let in", visible: p.pending.length > 0, items: p.pending.map((r) =>
        row(r.fromMe ? `Your device (${named(r.name, r.code)}) asks to join` : `${named(r.name, r.code)} asks to join`,
          "",
          (x) => x.addButton((b) => b.setButtonText("Let in…").setCta().onClick(() => new AcceptModal(this.app, p, r).open())),
          ["waiting", "join request", "let in", "asks to join"])),
    }, {
      type: "group", heading: "Refused", visible: p.refused.length > 0, items: p.refused.map((r) =>
        row(named(r.name, r.code), "", (x) => x.addButton((b) => b.setButtonText("Let in…").onClick(() => new AcceptModal(this.app, p, r).open())),
          ["refused", "join request", "let in"])),
    }, {
      type: "group", heading: "Selective sync", items: [
        this.folderRow("Synced folders", "folders", "", ["include", "only", "folder", "subfolder", "synced folders", "what syncs"]),
        this.folderRow("Excluded folders", "skipFolders", "", ["exclude", "ignore", "folders", "folders not to sync"]),
        ...Object.entries(KINDS).map(([k, c]) => this.switchRow(c.name, `kind:${k}`)),
      ],
    }, {
      type: "group", heading: "Vault configuration sync", items:
        Object.entries(CONFIG).map(([k, c]) => this.switchRow(c.name, `config:${k}`)),
    }, {
      type: "group", heading: "Members", visible: s.loggedIn(), items: this.members(),
    }, {
      type: "group", heading: "History", items: [
        row("Version history", "", (r) => r
          .addButton((b) => b.setButtonText("View").onClick(() => new HistoryModal(this.app, p).open())),
        ["put things back", "undo changes", "vault history", "versions", "restore", "deleted files", "trash"]),
        row("Sync activity", "", (r) => r
          .addButton((b) => b.setButtonText("View").onClick(() => { p.closeSettings(); void p.openActivity(); })), ["sync log", "activity", "problems"]),
      ],
    }, {
      type: "group", heading: "Telegram", items: [
        row("Telegram account", ((t) => t ? `${t.name}${t.username ? ` (@${t.username})` : ""} · ID ${t.id}, logged in on this device.`
          : `${s.loggedIn() ? "Logged in" : "Logged out"} on this device.`)(s.telegramAccount()), (r) => {
          if (s.loggedIn()) r.addButton((b) => b.setButtonText("Log out…").onClick(() => busy(b, async () => {
            if (!await confirm(this.app, "Log out of Telegram?", "Syncing stops here until you log in again. Your files stay.", "Log out")) return;
            new Notice(await s.logout() ? "tgsync: logged out of Telegram." : "tgsync: logged out here. Telegram could not be reached: end the session in Telegram → Settings → Devices.", 10_000);
            this.update();
          })));
        }, ["telegram", "account", "profile", "log out", "logout", "sign out", "switch account"]),
        row("Back up this device's keys", "", (r) => r
          .addButton((b) => b.setButtonText("Make a backup…").onClick(() => busy(b, async () => {
            const pw = await ask(this.app, "Key backup", "Password, at least 8 characters. It cannot be recovered.", true);
            if (await ask(this.app, "Key backup", "Type the password again.", true) !== pw) throw new Error("The two passwords differ. Try again.");
            showText(this.app, "Key backup", "", s.keyBackup(pw));
          }))), ["backup", "keys", "lost device", "export"]),
      ],
    }, this.advanced()];
  }

  /** A switch drawn by us, not as a `control`: Obsidian gives those no name for screen readers. */
  private switchRow(name: string, key: string): SettingDefinition {
    return row(name, "", (r) => r.addToggle((t) => {
      // the keyboard is on the box drawn around the checkbox: the box is the switch (named here: Android does not tell a name given by id)
      const box = t.toggleEl, on = (v: boolean) => box.setAttribute("aria-checked", String(v));
      box.setAttribute("role", "switch");
      box.setAttribute("aria-label", name);
      const input = box.querySelector("input");
      if (input) input.hidden = true; // else read as a second switch, with a state of its own
      on(!!this.getControlValue(key));
      t.setValue(!!this.getControlValue(key)).onChange((v) => { on(v); return this.setControlValue(key, v); });
    }));
  }

  /** A folder list in one row: a button per folder (press: take it off), then Add…. Adding a synced folder asks first. */
  private folderRow(name: string, key: "folders" | "skipFolders", empty: string, aliases: string[]): SettingDefinition {
    const p = this.plugin, list = p.settings[key];
    const set = async (next: string[]) => { p.settings[key] = next; await p.saveChoices(); this.update(); };
    return row(name, list.length ? "" : empty, (r) => {
      for (const f of list) r.addButton((b) => b.setButtonText(`${f} ×`).setTooltip(`Remove ${f}`).onClick(() => {
        const at = p.settings[key].indexOf(f);
        void set(p.settings[key].filter((x) => x !== f));
        const n = new Notice(`tgsync: ${f} removed from ${name}. ${Platform.isMobile ? "Tap" : "Click"} here to undo.`, 10_000);
        n.messageEl.addEventListener("click", () => {
          const now = p.settings[key];
          if (!now.includes(f) && !now.includes(".")) void set(f === "." ? ["."] : [...now.slice(0, at), f, ...now.slice(at)]);
        });
      }));
      r.addButton((b) => b.setButtonText("Add…").onClick(() => busy(b, async () => {
        const paths = (await this.plugin.setup.known().catch(() => null))?.paths ?? [];
        if (key === "folders" && list.includes(".")) throw new Error("the whole vault syncs already: remove . first to pick folders");
        const all = [...(key === "folders" ? ["."] : []), ...await this.folders(paths)].filter((f) => !list.includes(f));
        if (!all.length) throw new Error("no other folders in this vault");
        new FolderPicker(this.app, all, (f) => void (async () => {
          const next = f === "." ? ["."] : [...p.settings[key], f]; // the whole vault takes in every folder; the list now, not when drawn (a save can wait behind a sync)
          if (key === "folders") {
            const a = this.app.vault.adapter, s = p.settings, vault = await a.exists(".tgsyncignore") ? await a.read(".tgsyncignore") : "";
            const ig = vaultIgnore(vault, deviceIgnore(next, s.skipFolders, s.skip, s.config, this.app.vault.configDir));
            const inF = paths.filter((x) => (f === "." || x.startsWith(f + "/")) && !ig(x));
            const n = (await Promise.all(inF.map((x) => a.exists(x)))).filter((here) => !here).length; // only what this device lacks
            if (!await confirm(this.app, `Sync ${f === "." ? "the whole vault" : f}?`, (n ? `${n === 1 ? "1 file" : `${n} files`} in the vault come${n === 1 ? "s" : ""} down. ` : "") +
              (p.readOnly ? "" : "Your files in it are uploaded for every member and stay in Telegram."), "Sync")) return;
          }
          await set(next);
        })()).open();
      })));
      r.settingEl.addClass("tgsync-wide");
    }, aliases);
  }

  /** Every folder here (hidden ones too) and of these vault `paths`, but tgsync's own and the config folder (its switches say). */
  private async folders(paths: string[]): Promise<string[]> {
    const a = this.app.vault.adapter, out = new Set<string>();
    const walk = async (dir: string): Promise<void> => {
      for (const f of (await a.list(dir)).folders.map((x) => x.replace(/^\/+/, ""))) {
        if (/^(\.tgsync|\.git(\/|$))/.test(f)) continue;
        out.add(f);
        await walk(f);
      }
    };
    await walk("/");
    for (const p of paths) p.split("/").slice(0, -1).forEach((_, i, a) => out.add(a.slice(0, i + 1).join("/")));
    const cfg = this.app.vault.configDir;
    return [...out].filter((f) => f !== cfg && !f.startsWith(cfg + "/")).sort();
  }

  /** Members loading now, if they are. */
  private teamLoad: Promise<void> | null = null;

  /** Load the members from Telegram (Load members, or after a change to them), then draw the tab again. */
  private loadTeam(): Promise<void> {
    const p = this.plugin;
    return this.teamLoad ??= p.setup.members().then((t) => {
      this.team = t;
      p.readOnly = t.readOnly; // so is our role: the status row and bar say viewer at once
      p.setPending(t.waiting); // fresher than the last sync's look
    }, (e) => { this.team = (e as Error).message; })
      .finally(() => { this.teamLoad = null; this.update(); });
  }

  /** After a change to the members: load them again. */
  private reloadTeam(): void {
    void this.loadTeam();
    this.update();
  }

  private members(): SettingDefinition[] {
    const p = this.plugin, t = this.team;
    if (!this.teamAsked) {
      this.teamAsked = true; // once per opening; the last ones show meanwhile
      if (t === null) void p.setup.membersNow().then((now) => { if (this.team === null) { this.team = now; this.update(); } }, () => {}); // this device's copy, at once
      void this.loadTeam();
    }
    if (t === null) return [row("Members", "Loading…", () => {}, ["members"])];
    if (typeof t === "string") return [row("Could not load members", t, (r) => r.addButton((b) => {
      b.setButtonText(this.teamLoad ? "Loading…" : "Try again").setDisabled(!!this.teamLoad).onClick(() => this.reloadTeam());
    }), ["members", "load members"])];
    const { members } = t;
    const me: Role = members.find((m) => m.you)?.role ?? "editor";
    const act = (r: Setting, text: string, done: string, fn: () => Promise<void>, ask?: [string, string, string]) =>
      r.addButton((b) => {
        b.setButtonText(text).onClick(() => busy(b, async () => {
          if (ask && !await confirm(this.app, ask[0], ask[1], ask[2])) return;
          r.settingEl.addClass("tgsync-going"); // fades at once; back if it fails
          try { await fn(); } catch (e) { r.settingEl.removeClass("tgsync-going"); throw e; }
          if (done) new Notice(`tgsync: ${done}`);
          this.reloadTeam();
        }));
        if (ask) b.setDestructive();
      });
    const plain = (x: Role) => x === "editor" || x === "viewer";
    const setRole = async (m: (typeof members)[number], role: Role, d: DropdownComponent, r: Setting) => {
      const name = ROLE_TEXT[role][0];
      d.setDisabled(true);
      r.setDesc(name); // at once; the old one again if it fails
      try {
        await p.setup.setRole(m.id, role);
        new Notice(`tgsync: ${m.name}'s role is now ${name}.`);
        this.reloadTeam();
      } catch (e) {
        new Notice(`tgsync: ${(e as Error).message}`, 10_000);
        d.setValue(m.role).setDisabled(false);
        r.setDesc(ROLE_TEXT[m.role][0]);
      }
    };
    const out: SettingDefinition[] = [row(`${members.length} ${members.length === 1 ? "member" : "members"}`, this.teamLoad ? "Checking…" : "", () => {}, ["members"]), ...members.map((m) => row(m.name + (m.you ? " (you)" : ""),
      ROLE_TEXT[m.role][0],
      (r) => {
        const can = rolesFor(me, m);
        if (can.length) {
          r.addDropdown((d) => {
            for (const x of can) d.addOption(x, ROLE_TEXT[x][0]);
            d.setValue(m.role).onChange((x) => void setRole(m, x as Role, d, r));
          });
        }
        if (!m.you && (me === "owner" || (me === "admin" && plain(m.role)))) {
          act(r, "Remove…", `${m.name} was removed.`, () => p.setup.remove(m.id),
            [`Remove ${m.name}?`, "They keep what they have, but get nothing new.", "Remove"]);
        }
      }, ["member", "remove member", "role", "admin", "owner", "editor", "viewer", "read-only"]))];
    return out;
  }
}

/** The sync state in a few words: the same in the status bar, the settings and the Sync activity pane. */
export const STATUS_TEXT: Record<TgsyncPlugin["state"], string> = {
  checking: "↻ Checking…", synced: "✓ Synced", syncing: "↻ Syncing…", offline: "Offline", paused: "Sync paused",
  "not set up": "tgsync: not set up", waiting: "tgsync: waiting to be let in", removed: "tgsync: you were removed", error: "⚠ Sync problem",
};

/** Why (offline, a problem) and when the last sync worked: [why, last]; "" when not known. */
function statusWhy(p: TgsyncPlugin): [string, string] {
  const why = failed(p) ? p.lastError : "";
  return [why, p.lastSync ? `last synced ${ago(p.lastSync)}` : ""];
}

/** The state with its reason and, when known, the last sync that worked, e.g. "✓ Synced · last synced 2 min ago". */
export function statusDetail(p: TgsyncPlugin): string {
  const [why, last] = statusWhy(p);
  return STATUS_TEXT[p.state] + (why && `: ${why}`) + (last && ` · ${last}`);
}

/** statusDetail without the state itself (the Sync activity pane's heading shows that), e.g. "boom · last synced just now". */
export function statusMore(p: TgsyncPlugin): string {
  return statusWhy(p).filter(Boolean).join(" · ");
}

/** The last sync failed (offline or a problem): the action offered is Try again. */
export const failed = (p: TgsyncPlugin): boolean => p.state === "offline" || p.state === "error";

/** "just now", "5 min ago", "2 h ago", or the date. */
function ago(ms: number): string {
  const min = Math.floor((Date.now() - ms) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 24 * 60 ? `${Math.floor(min / 60)} h ago` : new Date(ms).toLocaleString();
}
