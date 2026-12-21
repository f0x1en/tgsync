// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync's windows and settings tab: log in, start or join a vault, invite, let people in.
import { diffLines } from "diff";
import { App, ButtonComponent, type DropdownComponent, type ExtraButtonComponent, FuzzySuggestModal, Modal, Notice, Platform, PluginSettingTab, Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";
import type { LoginPrompts } from "../host/src/node/telegram.ts";
import type TgsyncPlugin from "./main.ts";
import { QR_HOW, qrCanvas } from "./qr.ts";
import type { Role } from "../host/src/protocol.ts";
import { ROLE_TEXT, firstRole, letInRoles, named, rolesFor, type Ask } from "./setup.ts";
import { CONFIG, KINDS, deviceIgnore } from "./choices.ts";
import { vaultIgnore } from "../host/src/paths.ts";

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
  phone: () => ask(app, "Log in to Telegram", "Your phone number, with the country code (for example +491701234567)."),
  code: (where) => ask(app, "Log in to Telegram", `Type the login code. ${where}.`),
  password: () => ask(app, "Log in to Telegram", "Your account has two-step verification. Type its password.", true),
  // a phone cannot scan its own screen: phones log in with the number
  ...(Platform.isMobile ? {} : { qr: () => {
    const m = new Modal(app);
    let pick!: () => void, cancel!: (e: Error) => void, done = false;
    const phone = new Promise<void>((ok, no) => { pick = ok; cancel = no; });
    m.titleEl.setText("Log in to Telegram");
    m.contentEl.createEl("p", { text: QR_HOW });
    const box = m.contentEl.createDiv({ cls: "tgsync-qr", text: "Getting a code from Telegram…" });
    new Setting(m.contentEl).addButton((b) => b.setButtonText("Use phone number instead").onClick(() => { done = true; pick(); m.close(); }));
    m.onClose = () => { if (!done) cancel(new Error("Cancelled.")); };
    m.open();
    return { show: (url: string) => box.replaceChildren(qrCanvas(createEl("canvas"), url)), phone, close: () => { done = true; m.close(); } };
  } }),
});

/** Show a text to take elsewhere (an invite, a key backup): selected in a box, to copy with Ctrl+C or a long press.
 *  tgsync itself copies nothing. `qr`: also as a QR code, for a phone's camera. */
export function showText(app: App, title: string, desc: string, text: string, qr = false): void {
  const m = new Modal(app);
  m.titleEl.setText(title);
  m.contentEl.createEl("p", { text: desc });
  const box = m.contentEl.createEl("textarea", { cls: "tgsync-text", attr: { readonly: "", rows: "4", spellcheck: "false" } });
  box.value = text;
  box.setAttr("aria-label", title);
  box.addEventListener("focus", () => box.select());
  window.setTimeout(() => { box.focus(); box.select(); }, 0);
  if (qr) m.contentEl.createDiv({ cls: "tgsync-qr" }).appendChild(qrCanvas(createEl("canvas"), text, 4, "QR code of the invite link"));
  new Setting(m.contentEl).addButton((b) => b.setButtonText("Done").setCta().onClick(() => m.close()));
  m.open();
}

/** Run a button's action: the button waits while it runs; a problem is shown, not thrown. */
async function busy(b: ButtonComponent, fn: () => Promise<void>): Promise<void> {
  if (b.disabled) return; // a second tap while it runs
  const doc = b.buttonEl.doc, had = doc.activeElement === b.buttonEl; // settings can be a window of its own
  b.setDisabled(true);
  try { await fn(); } catch (e) {
    const msg = (e as Error).message || String(e);
    if (msg !== "Cancelled.") new Notice(`tgsync: ${msg}`, 15_000);
  } finally {
    b.setDisabled(false);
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
const EVERYONE = "This syncs to every member's devices. What is there now stays in the history, so this can be put back too.";
/** Up to 10 paths, then "and N more". */
const few = (ps: string[]) => ps.slice(0, 10).join(", ") + (ps.length > 10 ? ` and ${ps.length - 10} more` : "");

/** Two panes, as Obsidian Sync's version history: rows by group on the left, the chosen one on the right (`el` is
 *  the grid). Drawn at once from what this device knows, then again only if Telegram has news (the choice stays).
 *  `load(r)` fetches what the right pane needs; a slower answer for an earlier click is dropped. */
async function panes<R>(el: HTMLElement, rows: (fresh: boolean) => Promise<R[]>, o: {
  key: (r: R) => string; group: (r: R) => string; unit: string; label: (r: R, i: number) => string; empty: string;
  load: (r: R) => Promise<(view: HTMLElement) => void>;
}): Promise<void> {
  el.empty();
  el.createEl("p", { text: "Loading…" });
  let drawn: string | null = null, chosen = "", asked = 0;
  const draw = (list: R[]) => {
    const keys = list.map(o.key).join("\n");
    if (keys === drawn) return;
    drawn = keys;
    el.empty();
    if (!list.length) { el.createEl("p", { text: o.empty }); return; }
    const left = el.createDiv({ cls: "tgsync-versions-list" }), right = el.createDiv({ cls: "tgsync-versions-view" });
    let last: string | null = null, active: HTMLElement | null = null, first: HTMLElement | null = null;
    for (const [i, r] of list.entries()) {
      const g = o.group(r);
      if (g !== last) {
        last = g;
        const n = list.filter((x) => o.group(x) === g).length;
        left.createDiv({ cls: "tgsync-versions-group", text: `${g} · ${n} ${o.unit}${n === 1 ? "" : "s"}` });
      }
      const item = left.createDiv({ cls: "tgsync-versions-item", text: o.label(r, i), attr: { role: "button", tabindex: "0" } });
      item.onClickEvent(() => {
        active?.removeClass("is-active"); item.addClass("is-active"); active = item; chosen = o.key(r);
        const ask = ++asked;
        o.load(r).then((paint) => { if (ask === asked) { right.empty(); paint(right); } },
          (e) => { if (ask === asked) { right.empty(); right.createEl("p", { text: `Could not load it: ${(e as Error).message}` }); } });
      });
      item.addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); item.click(); } });
      if (o.key(r) === chosen) first = item; else first ??= item;
    }
    first?.click(); // the one chosen before, else the newest, as in Obsidian Sync
  };
  draw(await rows(false));
  draw(await rows(true));
}

const day = (ts: number) => new Date(ts * 1000).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
const hour = (ts: number) => new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** Older versions of one file, as Obsidian Sync shows them: versions by day and person on the left; the chosen
 *  one on the right, with "Show changes" (to the file now) and Restore. */
export class VersionsModal extends Modal {
  constructor(app: App, private plugin: TgsyncPlugin, private path: string) { super(app); }

  onOpen(): void {
    this.titleEl.setText(`Older versions of ${this.path}`);
    this.modalEl.addClass("tgsync-versions");
    const el = this.contentEl;
    panes(el, (fresh) => this.plugin.setup.versions(this.path, fresh), {
      key: (r) => r.rev, group: (r) => `${day(r.ts)} · ${r.who}`, unit: "version", label: (r, i) => hour(r.ts) + (i === 0 ? " · latest" : ""),
      empty: "No versions yet: the file's history starts at its first upload.", load: (r) => this.show(r),
    }).catch((e) => { el.empty(); el.createEl("p", { text: `Could not load the history: ${(e as Error).message}` }); });
  }

  /** The right pane: one version, its text or its changes to the file now, and Restore. */
  private async show(r: { rev: string; ts: number; who: string }): Promise<(view: HTMLElement) => void> {
    const when = new Date(r.ts * 1000).toLocaleString();
    const { old, now } = await this.plugin.setup.compare(this.path, r.rev);
    return (view) => {
      let changes = false;
      const head = new Setting(view).setName(`${when} · ${r.who}`)
        .addToggle((t) => t.setValue(false).setTooltip("Show changes").onChange((v) => { changes = v; body(); }))
        .addButton((b) => b.setButtonText("Restore").onClick(() => busy(b, async () => {
          if (!(await confirm(this.app, "Restore this version?", `${this.path} becomes the version ${r.who} uploaded ${when}. ` + EVERYONE, "Restore"))) return;
          await this.plugin.setup.restore(this.path, r.rev);
          new Notice(`tgsync: ${this.path} is back as of ${when}.`);
          this.close();
          void this.plugin.sync(false);
        })));
      const out = view.createDiv({ cls: "tgsync-diff" });
      const body = () => {
        out.empty();
        if (old === null) out.createEl("p", { text: "Not a text file: it cannot be shown here. Restore still brings it back." });
        else if (!changes) out.createDiv({ cls: "tgsync-versions-text", text: old });
        else if (!drawDiff(out, old, now ?? "")) out.createEl("p", { text: "Same as the file now." });
      };
      head.setDesc(old === null ? "" : "Show changes: what is different in the file now.");
      body();
    };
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

/** Obsidian Sync's log filters: which rows each shows. */
const LOG_FILTERS: Record<string, (text: string) => boolean> = {
  All: () => true,
  Errors: (t) => t.startsWith("Problem"),
  Skipped: (t) => t.startsWith("Skipped"),
  Conflicts: (t) => t.startsWith("Changed on two devices"),
};

/** What sync did since Obsidian started, newest first; filters and a search box, as in Obsidian Sync's log. */
export class LogModal extends Modal {
  constructor(app: App, private plugin: TgsyncPlugin) { super(app); }

  onOpen(): void {
    this.titleEl.setText("Sync log");
    const rows = [...this.plugin.activity].reverse();
    if (!rows.length) { this.contentEl.createEl("p", { text: "Nothing synced yet since Obsidian started." }); return; }
    const bar = this.contentEl.createDiv({ cls: "tgsync-log-filters" });
    const search = this.contentEl.createEl("input", { type: "search", placeholder: "Search the log", cls: "tgsync-log-search" });
    const list = this.contentEl.createDiv({ cls: "tgsync-log" });
    let filter = "All";
    const draw = () => {
      list.empty();
      const q = search.value.trim().toLowerCase();
      for (const b of Array.from(bar.children)) b.toggleClass("is-active", b.textContent === filter);
      for (const [t, text] of rows) {
        if (!LOG_FILTERS[filter](text) || (q && !text.toLowerCase().includes(q))) continue;
        list.createDiv({ text: `${new Date(t).toLocaleTimeString()}  ${text}`, cls: text.startsWith("Problem") ? "tgsync-problem" : undefined });
      }
    };
    for (const name of Object.keys(LOG_FILTERS)) bar.createEl("button", { text: name }).onClickEvent(() => { filter = name; draw(); });
    search.addEventListener("input", draw);
    draw();
  }
}

type Tab = "person" | "time" | "deleted";

/** One place to put things back: By person (undo what one member changed), By time (the vault's history, go back
 *  to a point), Deleted files. Versions of one file stay on the file menu. Same words as on the web. */
export class PutBackModal extends Modal {
  private panel!: HTMLElement;
  private bar!: HTMLElement;
  constructor(app: App, private plugin: TgsyncPlugin, private tab: Tab = "person") { super(app); }

  onOpen(): void {
    this.titleEl.setText("Put things back");
    this.modalEl.addClass("tgsync-putback");
    this.bar = this.contentEl.createDiv({ cls: "tgsync-tabs" });
    for (const [t, text] of [["person", "By person"], ["time", "By time"], ["deleted", "Deleted files"]] as [Tab, string][]) {
      const b = this.bar.createEl("button", { text, attr: { "data-tab": t } });
      b.onclick = () => this.show(t);
    }
    this.panel = this.contentEl.createDiv();
    this.show(this.tab);
  }

  private show(t: Tab): void {
    for (const b of Array.from(this.bar.querySelectorAll("button"))) {
      b.toggleClass("mod-cta", b.dataset.tab === t);
      b.setAttr("aria-pressed", String(b.dataset.tab === t)); // also underlined: not by color alone
    }
    // a fresh panel: a tab still loading then writes into the old one, out of sight
    const old = this.panel; this.panel = createDiv(); old.replaceWith(this.panel);
    const el = this.panel, fail = (what: string) => (e: unknown) => { el.empty(); el.createEl("p", { text: `Could not load ${what}: ${(e as Error).message}` }); };
    if (t === "person") void this.person().catch(fail("the members"));
    else if (t === "time") this.time();
    else void this.deleted().catch(fail("deleted files"));
  }

  // ---- By person: pick a member, see their files, untick what to keep, then undo
  private async person(): Promise<void> {
    const el = this.panel;
    el.createEl("p", { text: "Loading…" });
    const m = await this.plugin.setup.members();
    el.empty();
    // as in Members: owners undo anyone, admins undo editors and viewers
    const me: Role = m.members.find((x) => x.you)?.role ?? "editor";
    const them = m.members.filter((x) => !x.you && (me === "owner" || (me === "admin" && (x.role === "editor" || x.role === "viewer"))));
    if (!them.length) {
      el.createEl("p", { text: me === "owner" || me === "admin" ? "No one else here yet whose changes you can undo." : "Only owners and admins can undo someone's changes." });
      return;
    }
    el.createEl("p", { text: "Their edits are taken back and what others wrote stays. Notes they deleted come back; files they made go. " +
      "Nothing leaves the history: By time can bring it all back." });
    const list = createDiv();
    label(new Setting(el).setName("Whose changes").addDropdown((d) => {
      for (const [i, x] of them.entries()) d.addOption(String(i), x.name);
      d.onChange((v) => void this.undo(list, them[Number(v)]));
    }));
    el.append(list);
    void this.undo(list, them[0]);
  }

  private async undo(el: HTMLElement, who: { id: string; name: string }): Promise<void> {
    el.empty();
    el.createEl("p", { text: "Loading…" });
    try {
      const plan = await this.plugin.setup.undoMember(who.id, 0, true);
      el.empty();
      const keep = new Set<string>();
      if (plan.files.length) el.createEl("p", { text: "Untick what to keep." });
      else el.createEl("p", { text: `Nothing of ${who.name}'s to undo.` });
      let go: ButtonComponent | null = null;
      const count = () => { const n = plan.files.length - keep.size; go?.setButtonText(n === 1 ? "Undo 1 file" : `Undo ${n} files`).setDisabled(!n); };
      for (const f of plan.files) {
        label(new Setting(el).setName(f.path).setDesc(`${f.did} ${ago(f.ts * 1000)}`)
          .addToggle((t) => t.setValue(true).onChange((v) => { if (v) keep.delete(f.path); else keep.add(f.path); count(); })));
      }
      const part = (title: string, ps: string[]) => { if (ps.length) el.createEl("p", { text: `${title} (${ps.length}): ${ps.join(", ")}` }); };
      part("Left as they are: others changed these after them", plan.kept);
      part("Cannot be undone", plan.failed);
      if (!plan.files.length) return;
      new Setting(el).addButton((b) => { go = b; b.setCta().onClick(() => busy(b, async () => {
        const paths = plan.files.map((f) => f.path).filter((p) => !keep.has(p));
        if (!(await confirm(this.app, `Undo ${who.name}'s changes?`, `${paths.length === 1 ? "1 file goes" : `${paths.length} files go`} back to before ` +
          `${who.name} changed ${paths.length === 1 ? "it" : "them"}: ${few(paths)}. ${EVERYONE}`, "Undo"))) return;
        const done = await this.plugin.setup.undoMember(who.id, 0, false, paths);
        for (const f of done.failed) new Notice(`tgsync: not undone: ${f}`, 15_000);
        const n = done.restored.length + done.removed.length;
        new Notice(`tgsync: ${who.name}'s changes are undone in ${n === 1 ? "1 file" : `${n} files`}.`);
        this.close();
        void this.plugin.sync(false);
      })); });
      count();
    } catch (e) {
      el.empty();
      el.createEl("p", { text: `Could not look at the history: ${(e as Error).message}` });
    }
  }

  // ---- By time: the vault's history, optionally of one folder; any entry is a point to go back to
  private prefix = "";
  private time(): void {
    const el = this.panel;
    el.createEl("p", { text: "Every change anyone made, newest first. Going back is a new change too: nothing is lost." });
    const list = el.createDiv({ cls: "tgsync-panes" });
    const show = () => this.history(list).catch((e) => { list.empty(); list.createEl("p", { text: `Could not load the history: ${(e as Error).message}` }); });
    label(new Setting(el).setName("Folder").setDesc("Only this folder (or file). Empty: the whole vault.")
      .addText((t) => { t.setPlaceholder("for example Projects/2026").setValue(this.prefix).onChange((v) => { this.prefix = v; });
        t.inputEl.addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter") void show(); }); })
      .addButton((b) => b.setButtonText("Show").onClick(() => busy(b, show))));
    el.append(list);
    void show();
  }

  private history(list: HTMLElement): Promise<void> {
    const verb: Record<string, string> = { put: "changed", delete: "deleted", mkdir: "made folder", rmdir: "removed folder", conflict: "both changed", noop: "uploaded unchanged" };
    const prefix = this.prefix;
    return panes(list, (fresh) => this.plugin.setup.history(prefix, fresh), {
      key: (r) => r.rev, group: (r) => day(r.ts), unit: "change", label: (r) => `${hour(r.ts)} · ${r.who} ${verb[r.op] ?? r.op} ${r.path}`,
      empty: "No changes here yet.",
      load: async (r) => {
        const when = new Date(r.ts * 1000).toLocaleString();
        const v = r.op === "put" ? await this.plugin.setup.compare(r.path, r.rev) : null;
        return (view) => {
          new Setting(view).setName(`${r.who} ${verb[r.op] ?? r.op} ${r.path}`).setDesc(`${when}${r.copy ? ` · other version: ${r.copy}` : ""}`)
            .addButton((b) => b.setButtonText("Go back to here").onClick(() => busy(b, () => this.back(r.rev, when))));
          const out = view.createDiv({ cls: "tgsync-diff" });
          if (!v) out.createEl("p", { text: `Go back to here: ${prefix.trim() || "the whole vault"} becomes as it was right after this.` });
          else if (v.old === null) out.createEl("p", { text: "Not a text file: it cannot be shown here." });
          else {
            const said = out.createEl("p", { text: "From this version to the file now:" });
            if (!drawDiff(out, v.old, v.now ?? "")) said.setText("This version is the same as the file now.");
          }
        };
      },
    });
  }

  private async back(rev: string, when: string): Promise<void> {
    const where = this.prefix.trim() || "the whole vault";
    const plan = await this.plugin.setup.restoreTo(this.prefix, rev, true);
    if (!plan.restored.length && !plan.removed.length) { new Notice(`tgsync: ${where} is already as it was then.`); return; }
    const desc = [`${where} goes back to ${when}.`,
      plan.restored.length && `Older version for ${plan.restored.length}: ${few(plan.restored)}.`,
      plan.removed.length && `Removed (made later) ${plan.removed.length}: ${few(plan.removed)}.`, EVERYONE].filter(Boolean).join(" ");
    if (!(await confirm(this.app, "Go back?", desc, "Go back"))) return;
    const done = await this.plugin.setup.restoreTo(this.prefix, rev, false);
    for (const f of done.failed) new Notice(`tgsync: not restored: ${f}`, 15_000);
    new Notice(`tgsync: ${where} is back as of ${when}.`);
    this.close();
    void this.plugin.sync(false);
  }

  // ---- Deleted files: bring one back as it was last uploaded
  private deleted(): Promise<void> {
    const el = this.panel;
    el.addClass("tgsync-panes");
    return panes(el, (fresh) => this.plugin.setup.deleted(fresh), {
      key: (r) => r.path, group: (r) => day(r.ts), unit: "file", label: (r) => r.path, empty: "No deleted files.",
      load: async (r) => {
        const when = new Date(r.ts * 1000).toLocaleString();
        const { old } = await this.plugin.setup.compare(r.path, r.rev);
        return (view) => {
          new Setting(view).setName(r.path).setDesc(`Deleted ${when} · ${r.who}`)
            .addButton((b) => b.setButtonText("Bring back").setCta().onClick(() => busy(b, async () => {
              if (!(await confirm(this.app, "Bring back?", `${r.path} comes back as it was when ${r.who} deleted it, ${when}. ${EVERYONE}`, "Bring back"))) return;
              await this.plugin.setup.restore(r.path, r.rev);
              new Notice(`tgsync: ${r.path} is back.`);
              view.empty();
              view.createEl("p", { text: `${r.path} is back.` });
              void this.plugin.sync(false).finally(() => { if (this.panel === el) this.show("deleted"); }); // the list without it, once shared
            })));
          if (old === null) view.createEl("p", { text: "Not a text file: it cannot be shown here. Bring back still brings it back." });
          else view.createDiv({ cls: "tgsync-versions-text", text: old });
        };
      },
    });
  }
}

/** Pick one of these folders. */
class FolderPicker extends FuzzySuggestModal<string> {
  constructor(app: App, private folders: string[], private pick: (path: string) => void) { super(app); this.setPlaceholder("Folder"); }
  getItems(): string[] { return this.folders; }
  getItemText(f: string): string { return f; }
  onChooseItem(f: string): void { this.pick(f); }
}

/** "Someone asks to join": let in, or refuse (not asked again). Not now: it waits in the status bar. */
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
    this.titleEl.setText(r.fromMe ? "Your device asks to join this vault" : `${who} asks to join this vault`);
    this.contentEl.createEl("p", { text: `Check that ${r.fromMe ? "it" : "they"} see${r.fromMe ? "s" : ""} the code ${r.code}.` });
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
      .addButton((b) => b.setButtonText("Refuse").onClick(async () => { await this.plugin.refuse(this.req); this.close(); }))
      .addButton((b) => b.setButtonText("Not now").onClick(() => this.close()));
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
/** A paragraph of text (an item with no name is drawn only through render). */
const note = (desc: string): SettingDefinition => ({ name: "", searchable: false, render: (s) => { s.setDesc(desc); } });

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
    return [!!p.host?.cfg(), s.isWaiting(), p.state === "removed", failed(p), p.paused, p.readOnly, s.loggedIn(), s.needsApiKey(), ...p.pending.map((r) => r.recipient)].join();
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
        note("Syncs this vault through a private, encrypted Telegram group."),
        row("I have an invite", "",
          (r) => r.addButton((b) => b.setButtonText("Join a vault").setCta().onClick(() => this.go("join"))), ["join", "invite"]),
        row("Start a new vault", "",
          (r) => r.addButton((b) => b.setButtonText("Start a vault").onClick(() => this.go("start"))), ["start", "telegram"]),
        row("I have a key backup", "For a lost device.",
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
        row("Your code: …", "The owner sees this code when letting you in.", (r) => {
          void s.waiting().then((w) => { if (w) r.setName(`Your code: ${w.code}`); });
          r.addButton((b) => b.setButtonText("Cancel").onClick(() => {
            s.cancelJoin();
            new Notice("tgsync: no longer asking to join.");
            this.update();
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
        note("Your files stay here but no longer sync."),
        row("Ask to join again", "", (r) => r
          .addButton((b) => b.setButtonText("Ask to join again").setCta().onClick(() => busy(b, async () => {
            await s.rejoin();
            this.update();
          }))), ["removed", "join", "rejoin"]),
        row("Disconnect here", "Your files stay here.", (r) => r
          .addButton((b) => b.setButtonText("Disconnect").onClick(() => busy(b, async () => {
            await s.leave();
            new Notice("tgsync: this vault no longer syncs on this device.");
            this.update();
          }))), ["removed", "leave"]),
      ],
    };
  }

  /** "I have an invite": paste it, log in if needed (the invite brings the Telegram API key), ask to join. */
  private joinSteps(): SettingDefinitionItem {
    const p = this.plugin, s = p.setup;
    return {
      type: "group", heading: "Join a vault", extraButtons: [this.back()], items: [
        row("Paste the invite link", "", (r) => { r
          .addText((t) => t.setPlaceholder("https://f0x1en.github.io/tgsync-web/#invite=…").setValue(this.invite).onChange((v) => { this.invite = v; }))
          .addButton((b) => b.setButtonText("Join").setCta().onClick(() => busy(b, async () => {
            const invite = this.invite; // the one confirmed, even if an invite link opens meanwhile
            s.checkInvite(invite); // a typo is told now, before logging in
            const w = await s.joinNew(invite, p.settings, loginPrompts(this.app));
            if (w) new Notice(`tgsync: asked to join (your code: ${w.code}). You are in as soon as the vault's owner lets you in.`);
            else { new Notice("tgsync: joined. Your vault is in sync."); p.schedule(); }
            this.invite = "";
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
        row("Paste the backup", "", (r) => r.addTextArea((t) => {
          t.setPlaceholder("-----BEGIN AGE ENCRYPTED FILE-----").onChange((v) => { text = v; });
        }).settingEl.addClass("tgsync-wide")),
        row("Its password", "", (r) => r
          .addText((t) => { t.inputEl.type = "password"; t.onChange((v) => { password = v.trim(); }); })
          .addButton((b) => b.setButtonText("Restore").setCta().onClick(() => busy(b, async () => {
            const vaults = await s.restoreKeys(text, password);
            if (vaults.length) {
              this.invite = vaults[0].code;
              new Notice(`tgsync: keys restored. Press Join to reconnect ${vaults[0].name}: you are in at once, with your old rights.`, 15_000);
              this.go("join");
            } else {
              new Notice("tgsync: keys restored. Join your vault with its invite: you are in at once, with your old rights.", 15_000);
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
        items.push(row(`${++n}. Get a Telegram API key (once)`, "my.telegram.org → API development tools → create an app.",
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
      { name: "Telegram API id", control: { type: "text", key: "apiId", placeholder: "1234567" } },
      { name: "Telegram API hash", control: { type: "text", key: "apiHash", placeholder: "0123456789abcdef…" } },
    ];
  }

  /** Rarely needed: your own API key (not set up), a proxy. A page of its own. */
  private advanced(): SettingDefinitionItem {
    const p = this.plugin, s = p.setup, set = !!p.host?.cfg();
    const items: SettingDefinition[] = [];
    if (!set && !s.needsApiKey()) items.push(...this.keyFields());
    if (!Platform.isMobile) {
      items.push({ name: "Proxy", desc: "Used at the next log in.",
        control: { type: "text", key: "proxy", placeholder: "socks5://127.0.0.1:1080" }, aliases: ["socks", "blocked"] });
    }
    return {
      type: "page", name: "Advanced",
      desc: set ? "Proxy." : `Your own API key${Platform.isMobile ? "" : ", proxy"}.`,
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
        row("Remote vault", "A Telegram group. Disconnect stops syncing on this device; your files stay here.", (r) => r
          .addButton((b) => b.setButtonText("Disconnect…").setDestructive().onClick(() => busy(b, async () => {
            if (!await confirm(this.app, "Disconnect this vault?", "It stops syncing on this device. Your files stay here. Others are not affected.", "Disconnect")) return;
            await s.leave();
            new Notice("tgsync: this vault no longer syncs on this device.");
            this.update();
          }))), ["remote vault", "disconnect", "leave", "unlink", "stop syncing"]),
        row(this.statusLine(), !s.loggedIn() ? "Logged out on this device: log in again to sync."
          : p.readOnly ? "You are a viewer: your changes are not uploaded."
          : !p.settings.folders.length ? "No folders sync yet: add them under Synced folders." : "", (r) => {
          this.statusEl = r.nameEl;
          r.setName(this.statusLine());
          if (s.loggedIn()) {
            if (p.paused) r.addButton((b) => b.setButtonText("Resume").onClick(() => { p.resume(); this.update(); })); // as in the pane: no extra sync
            else r.addButton((b) => b.setButtonText("Pause").onClick(() => { p.pause(); this.update(); })).addButton((b) => b.setButtonText(failed(p) ? "Try again" : "Sync now").onClick(() => busy(b, async () => { await p.sync(true); this.update(); })));
            r.addButton((b) => b.setButtonText("Invite…").setCta().onClick(() => busy(b, async () => {
                showText(this.app, "Invite", "Send this link to one person or device, or scan the code.", await s.inviteLink(), true);
              })));
          } else {
            r.addButton((b) => b.setButtonText("Log in").setCta().onClick(() => busy(b, async () => {
              new Notice(`tgsync: logged in as ${await s.login(p.settings, loginPrompts(this.app))}`);
              this.update();
            })));
          }
        }, ["status", "sync now", "resume", "try again", "log in", "copy invite", "invite", "invite link", "qr", "add device", "share"]),
      ],
    }, {
      // after "Not now" a request waits here, at the top, until let in or refused
      type: "group", heading: "Waiting to be let in", visible: p.pending.length > 0, items: p.pending.map((r) =>
        row(r.fromMe ? `Your device (${named(r.name, r.code)}) asks to join` : `${named(r.name, r.code)} asks to join`,
          "",
          (x) => x.addButton((b) => b.setButtonText("Let in…").setCta().onClick(() => new AcceptModal(this.app, p, r).open())),
          ["waiting", "join request", "let in", "asks to join"])),
    }, {
      type: "group", heading: "Selective sync", items: [
        this.folderRow("Synced folders", "folders", "None yet: nothing leaves this device.", ["include", "only", "folder", "subfolder", "synced folders", "what syncs"]),
        this.folderRow("Excluded folders", "skipFolders", "", ["exclude", "ignore", "folders", "folders not to sync"]),
        ...Object.entries(KINDS).map(([k, c]): SettingDefinition => ({ name: c.name, desc: c.desc, control: { type: "toggle", key: `kind:${k}` } })),
      ],
    }, {
      type: "group", heading: "Vault configuration sync", items:
        Object.entries(CONFIG).map(([k, c]): SettingDefinition => ({ name: c.name, control: { type: "toggle", key: `config:${k}` } })),
    }, {
      type: "group", heading: "Members", visible: s.loggedIn(), items: this.members(),
    }, {
      type: "group", heading: "History", items: [
        row("Deleted files", "Bring back files deleted on any device.", (r) => r
          .addButton((b) => b.setButtonText("View").onClick(() => new PutBackModal(this.app, p, "deleted").open())), ["deleted files", "restore", "trash"]),
        row("Version history", "Undo a member's changes, or go back in time. One file: its menu → Open version history.", (r) => r
          .addButton((b) => b.setButtonText("View").onClick(() => new PutBackModal(this.app, p).open())),
        ["put things back", "undo changes", "vault history", "versions", "restore"]),
        row("Sync log", "What synced since Obsidian started.", (r) => r
          .addButton((b) => b.setButtonText("View").onClick(() => new LogModal(this.app, p).open())), ["sync log", "activity"]),
      ],
    }, {
      type: "group", heading: "Telegram", items: [
        row("Telegram account", `${s.loggedIn() ? "Logged in" : "Logged out"} on this device.`, (r) => {
          void s.known().then((k) => { if (k.me) r.setDesc(`${k.me}, ${s.loggedIn() ? "logged in" : "logged out"} on this device.`); }, () => {});
          if (s.loggedIn()) r.addButton((b) => b.setButtonText("Log out…").onClick(() => busy(b, async () => {
            if (!await confirm(this.app, "Log out of Telegram?", "Syncing stops on this device until you log in again, with this account or another one. " +
              "The vault stays set up and your files stay here.", "Log out")) return;
            new Notice(await s.logout() ? "tgsync: logged out of Telegram." : "tgsync: logged out here. Telegram could not be reached: end the session in Telegram → Settings → Devices.", 10_000);
            this.update();
          })));
        }, ["telegram", "account", "profile", "log out", "logout", "sign out", "switch account"]),
        row("Back up this device's keys", "For when this device is lost. To restore: on the new device, open tgsync's settings before setting up a vault → I have a key backup.", (r) => r
          .addButton((b) => b.setButtonText("Make a backup…").onClick(() => busy(b, async () => {
            const pw = await ask(this.app, "Key backup", "Choose a password of at least 8 characters. Without it the backup cannot be opened.", true);
            if (await ask(this.app, "Key backup", "Type the password again.", true) !== pw) throw new Error("The two passwords differ. Try again.");
            showText(this.app, "Key backup", "Keep this and the password somewhere safe, off this device.", await s.keyBackup(pw));
          }))), ["backup", "keys", "lost device", "export"]),
      ],
    }, this.advanced()];
  }

  /** A folder list in one row: a button per folder (press: take it off), then Add…. Adding a synced folder asks first. */
  private folderRow(name: string, key: "folders" | "skipFolders", empty: string, aliases: string[]): SettingDefinition {
    const p = this.plugin, list = p.settings[key];
    const set = async (next: string[]) => { p.settings[key] = next; await p.saveChoices(); this.update(); };
    return row(name, list.length ? "" : empty, (r) => {
      for (const f of list) r.addButton((b) => b.setButtonText(`${f} ×`).setTooltip(`Remove ${f}`).onClick(() => void set(p.settings[key].filter((x) => x !== f))));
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
              (p.readOnly ? "You are a viewer: your files are not uploaded." : "Your files in it are uploaded, encrypted, for every member: Telegram keeps what was uploaded."), "Sync")) return;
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
      p.pending = t.waiting.filter((r) => !p.settings.refused.includes(r.recipient)); // fresher than the last sync's look
      p.readOnly = t.readOnly; // so is our role: the status row and bar say viewer at once
      p.show(p.state);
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
    if (!this.teamAsked) { this.teamAsked = true; void this.loadTeam(); } // once per opening; the last ones show meanwhile
    if (t === null) return [row("Members", "Loading…", () => {}, ["members"])];
    if (typeof t === "string") return [row("Could not load members", t, (r) => r.addButton((b) => {
      b.setButtonText(this.teamLoad ? "Loading…" : "Try again").setDisabled(!!this.teamLoad).onClick(() => this.reloadTeam());
    }), ["members", "load members"])];
    const { admin, members } = t;
    const me: Role = members.find((m) => m.you)?.role ?? "editor";
    const act = (r: Setting, text: string, done: string, fn: () => Promise<void>, ask?: [string, string, string]) =>
      r.addButton((b) => {
        b.setButtonText(text).onClick(() => busy(b, async () => {
          if (ask && !await confirm(this.app, ask[0], ask[1], ask[2])) return;
          await fn();
          if (done) new Notice(`tgsync: ${done}`);
          this.reloadTeam();
        }));
        if (ask) b.setDestructive();
      });
    const plain = (x: Role) => x === "editor" || x === "viewer";
    const setRole = async (m: (typeof members)[number], role: Role, d: DropdownComponent) => {
      const name = ROLE_TEXT[role][0];
      d.setDisabled(true);
      try {
        await p.setup.setRole(m.id, role);
        new Notice(`tgsync: ${m.name}'s role is now ${name}.`);
        this.reloadTeam();
      } catch (e) {
        new Notice(`tgsync: ${(e as Error).message}`, 10_000);
        d.setValue(m.role).setDisabled(false);
      }
    };
    const out: SettingDefinition[] = [row(`${members.length} ${members.length === 1 ? "member" : "members"}`, this.teamLoad ? "Checking for changes…" : "", () => {}, ["members"]), ...members.map((m) => row(m.name + (m.you ? " (you)" : ""),
      ROLE_TEXT[m.role][0],
      (r) => {
        const can = rolesFor(me, m);
        if (can.length) {
          r.addDropdown((d) => {
            for (const x of can) d.addOption(x, ROLE_TEXT[x][0]);
            d.setValue(m.role).onChange((x) => void setRole(m, x as Role, d));
          });
        }
        if (!m.you && (me === "owner" || (me === "admin" && plain(m.role)))) {
          act(r, "Remove…", `${m.name} was removed.`, () => p.setup.remove(m.id),
            [`Remove ${m.name}?`, "They keep what they have but get nothing new. To undo their changes, use Put things back first.", "Remove"]);
        }
      }, ["member", "remove member", "role", "admin", "owner", "editor", "viewer", "read-only"]))];
    if (!admin) out.push(note("Only owners and admins can let people in."));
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
