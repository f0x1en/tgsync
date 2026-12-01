// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync's windows and settings tab: log in, start or join a vault, invite, let people in.
import { diffLines } from "diff";
import { App, ButtonComponent, Modal, Notice, Platform, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import type { LoginPrompts } from "../host/src/node/telegram.ts";
import type TgsyncPlugin from "./main.ts";
import { CHOICES } from "./choices.ts";
import { named, type Ask } from "./setup.ts";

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
});

/** Run a button's action: the button waits while it runs; a problem is shown, not thrown. */
async function busy(b: ButtonComponent, fn: () => Promise<void>): Promise<void> {
  b.setDisabled(true);
  try { await fn(); } catch (e) {
    const msg = (e as Error).message || String(e);
    if (msg !== "Cancelled.") new Notice(`tgsync: ${msg}`, 15_000);
  } finally { b.setDisabled(false); }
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

/** Older versions of one file, from the vault's history: pick one to bring back. */
export class VersionsModal extends Modal {
  constructor(app: App, private plugin: TgsyncPlugin, private path: string) { super(app); }

  onOpen(): void {
    this.titleEl.setText(`Versions of ${this.path}`);
    const el = this.contentEl;
    el.createEl("p", { text: "Loading…" });
    this.plugin.setup.versions(this.path).then((rows) => {
      el.empty();
      if (!rows.length) { el.createEl("p", { text: "No versions yet: the file's history starts at its first upload." }); return; }
      el.createEl("p", { text: "Restoring puts that version in place of the current one. The current one stays in the history." });
      for (const [i, r] of rows.entries()) {
        new Setting(el).setName(new Date(r.ts * 1000).toLocaleString() + (i === 0 ? " · latest" : "")).setDesc(r.who)
          .addButton((b) => b.setButtonText("Compare").onClick(() => busy(b, async () => {
            const { old, now } = await this.plugin.setup.compare(this.path, r.rev);
            if (old === null) throw new Error("only text files can be compared");
            new DiffModal(this.app, `${this.path}: ${new Date(r.ts * 1000).toLocaleString()} → now`, old, now ?? "").open();
          })))
          .addButton((b) => b.setButtonText("Restore").onClick(() => busy(b, async () => {
            await this.plugin.setup.restore(this.path, r.rev);
            new Notice(`tgsync: ${this.path} is back as of ${new Date(r.ts * 1000).toLocaleString()}.`);
            this.close();
            void this.plugin.sync(false);
          })));
      }
    }).catch((e) => { el.empty(); el.createEl("p", { text: `Could not load the history: ${(e as Error).message}` }); });
  }
}

/** What sync did since Obsidian started, newest first. */
export class LogModal extends Modal {
  constructor(app: App, private plugin: TgsyncPlugin) { super(app); }

  onOpen(): void {
    this.titleEl.setText("Sync log");
    const rows = [...this.plugin.activity].reverse();
    if (!rows.length) { this.contentEl.createEl("p", { text: "Nothing synced yet since Obsidian started." }); return; }
    const pre = this.contentEl.createDiv({ cls: "tgsync-log" });
    for (const [t, text] of rows) {
      pre.createDiv({ text: `${new Date(t).toLocaleTimeString()}  ${text}`, cls: text.startsWith("Problem") ? "tgsync-problem" : undefined });
    }
  }
}

/** Files deleted from the vault: bring one back as it was last uploaded. */
export class DeletedModal extends Modal {
  constructor(app: App, private plugin: TgsyncPlugin) { super(app); }

  onOpen(): void {
    this.titleEl.setText("Deleted files");
    const el = this.contentEl;
    el.createEl("p", { text: "Loading…" });
    this.plugin.setup.deleted().then((rows) => {
      el.empty();
      if (!rows.length) { el.createEl("p", { text: "No deleted files." }); return; }
      for (const r of rows) {
        new Setting(el).setName(r.path).setDesc(`Deleted ${new Date(r.ts * 1000).toLocaleString()} · ${r.who}`)
          .addButton((b) => b.setButtonText("Restore").onClick(() => busy(b, async () => {
            await this.plugin.setup.restore(r.path, r.rev);
            new Notice(`tgsync: ${r.path} is back.`);
            b.buttonEl.closest(".setting-item")?.remove();
            if (!el.querySelector(".setting-item")) el.createEl("p", { text: "No deleted files." });
            void this.plugin.sync(false);
          })));
      }
    }).catch((e) => { el.empty(); el.createEl("p", { text: `Could not load deleted files: ${(e as Error).message}` }); });
  }
}

/** What changed between two texts, line by line: removed lines red, added lines green. */
export class DiffModal extends Modal {
  constructor(app: App, private title: string, private before: string, private after: string) { super(app); }

  onOpen(): void {
    this.titleEl.setText(this.title);
    const pre = this.contentEl.createEl("pre", { cls: "tgsync-diff" });
    const parts = diffLines(this.before, this.after);
    if (parts.every((p) => !p.added && !p.removed)) { this.contentEl.createEl("p", { text: "No difference." }); return; }
    for (const p of parts) {
      const [sign, cls] = p.added ? ["+ ", "tgsync-added"] : p.removed ? ["- ", "tgsync-removed"] : ["  ", "tgsync-same"];
      const lines = p.value.replace(/\n$/, "").split("\n");
      pre.createDiv({ text: lines.map((l) => sign + l).join("\n"), cls });
    }
  }
}

/** The vault's history (who changed what, newest first), optionally of one folder; any entry can be
 *  the point to go back to. */
export class HistoryModal extends Modal {
  private prefix = "";
  private list!: HTMLElement;
  constructor(app: App, private plugin: TgsyncPlugin) { super(app); }

  onOpen(): void {
    this.titleEl.setText("Vault history");
    const el = this.contentEl;
    el.createEl("p", { text: "Back to here puts the folder (empty: the whole vault) as it was right after that change. " +
      "Nothing leaves the history: you can go forward again the same way." });
    new Setting(el).setName("Folder").setDesc("Only this folder (or file). Empty: the whole vault.")
      .addText((t) => t.setPlaceholder("for example Projects/2026").onChange((v) => { this.prefix = v; }))
      .addButton((b) => b.setButtonText("Show").onClick(() => busy(b, () => this.load())));
    this.list = el.createDiv();
    void this.load().catch((e) => { this.list.empty(); this.list.createEl("p", { text: `Could not load the history: ${(e as Error).message}` }); });
  }

  private async load(): Promise<void> {
    this.list.empty();
    this.list.createEl("p", { text: "Loading…" });
    const rows = await this.plugin.setup.history(this.prefix);
    this.list.empty();
    if (!rows.length) { this.list.createEl("p", { text: "No changes here yet." }); return; }
    const verb: Record<string, string> = { put: "changed", delete: "deleted", mkdir: "made folder", rmdir: "removed folder", conflict: "both changed", noop: "uploaded unchanged" };
    for (const r of rows) {
      const when = new Date(r.ts * 1000).toLocaleString();
      new Setting(this.list).setName(`${verb[r.op] ?? r.op} ${r.path}`).setDesc(`${when} · ${r.who}${r.copy ? ` · other version: ${r.copy}` : ""}`)
        .addButton((b) => b.setButtonText("Back to here").onClick(() => busy(b, () => this.back(r.rev, when))));
    }
  }

  private async back(rev: string, when: string): Promise<void> {
    const where = this.prefix.trim() || "the whole vault";
    const plan = await this.plugin.setup.restoreTo(this.prefix, rev, true);
    if (!plan.restored.length && !plan.removed.length) { new Notice(`tgsync: ${where} is already as it was then.`); return; }
    const list = (ps: string[]) => ps.slice(0, 10).join(", ") + (ps.length > 10 ? ` and ${ps.length - 10} more` : "");
    const desc = [`${where} goes back to ${when}.`,
      plan.restored.length && `Older version for ${plan.restored.length}: ${list(plan.restored)}.`,
      plan.removed.length && `Removed (made later; they stay in the history) ${plan.removed.length}: ${list(plan.removed)}.`].filter(Boolean).join(" ");
    if (!(await confirm(this.app, "Go back?", desc, "Go back"))) return;
    const done = await this.plugin.setup.restoreTo(this.prefix, rev, false);
    for (const f of done.failed) new Notice(`tgsync: not restored: ${f}`, 15_000);
    new Notice(`tgsync: ${where} is back as of ${when}.`);
    this.close();
    void this.plugin.sync(false);
  }
}

/** "Someone asks to join": let in, or refuse (not asked again). Not now: it waits in the status bar. */
export class AcceptModal extends Modal {
  constructor(app: App, private plugin: TgsyncPlugin, private req: Ask) { super(app); }

  onOpen(): void {
    const who = named(this.req.name, this.req.code);
    this.titleEl.setText(`${who} asks to join this vault`);
    this.contentEl.createEl("p", { text: "They used an invite to this vault. Let them in only if you know who this is: " +
      `members can read and change everything in the vault. Their tgsync shows them the code ${this.req.code}; ` +
      "if two people have the same name, ask which code they see." });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Let in").setCta().onClick(() => busy(b, async () => {
        await this.plugin.setup.accept(this.req);
        this.plugin.decided(this.req);
        new Notice(`tgsync: ${who} is in. Their tgsync finishes joining by itself.`);
        this.close();
      })))
      .addButton((b) => b.setButtonText("Refuse").onClick(async () => { await this.plugin.refuse(this.req); this.close(); }))
      .addButton((b) => b.setButtonText("Not now").onClick(() => this.close()));
  }
}

export class TgsyncSettingTab extends PluginSettingTab {
  /** Not set up yet: the path picked on the first screen (null: not picked). */
  private path: "join" | "start" | null = null;
  private renders = 0;
  constructor(app: App, private plugin: TgsyncPlugin) { super(app, plugin); }

  // For Obsidian's settings search only: display() draws the tab, which changes with the setup state.
  getSettingDefinitions(): SettingDefinitionItem[] {
    const telegram = ["telegram", "sync", "tgsync"];
    return [
      { name: "Join a vault", aliases: [...telegram, "invite"] },
      { name: "Start a vault", aliases: [...telegram, "api key", "log in"] },
      { name: "Sync now", aliases: telegram },
      { name: "Copy invite", aliases: [...telegram, "share", "add device"] },
      { name: "What syncs on this device", aliases: [...telegram, "images", "videos", "pdf", "plugins", "themes", "folders", "exclude"] },
      { name: "Deleted files", aliases: [...telegram, "restore", "trash"] },
      { name: "Vault history", aliases: [...telegram, "restore", "versions"] },
      { name: "Sync log", aliases: telegram },
      { name: "Members", aliases: [...telegram, "share", "remove member"] },
      { name: "Stop syncing", aliases: [...telegram, "disconnect", "leave"] },
      { name: "Proxy", aliases: [...telegram, "socks", "blocked"] },
    ];
  }

  display(): void {
    void this.render();
  }

  private async render(): Promise<void> {
    const { containerEl: el } = this;
    const p = this.plugin, s = p.setup;
    const turn = ++this.renders;
    const waiting = p.host?.cfg() ? null : await s.waiting();
    if (turn !== this.renders) return; // a newer display() is drawing: drawing too would show everything twice
    el.empty();
    if (p.host?.cfg()) { this.path = null; this.synced(el); return; }
    if (waiting) {
      heading(el, "Waiting to be let in");
      new Setting(el).setName(`Your code: ${waiting.code}`)
        .setDesc("The vault's owner sees your name with this code and lets you in. " +
                 "Joining finishes by itself after that; you can close this window.")
        .addButton((b) => b.setButtonText("Cancel").onClick(() => {
          s.cancelJoin();
          new Notice("tgsync: no longer asking to join.");
          this.display();
        }));
      return;
    }
    if (this.path === "join") this.joinSteps(el);
    else if (this.path === "start") this.startSteps(el);
    else {
      heading(el, "Set up syncing");
      el.createEl("p", { text: "tgsync keeps this vault in a private Telegram group, encrypted: free storage that only the vault's members can read. " +
                              "It syncs by itself on your computers and phones." });
      new Setting(el).setName("I have an invite")
        .setDesc("Someone (or you, on another device) sent you an invite to a vault.")
        .addButton((b) => b.setButtonText("Join a vault").setCta().onClick(() => { this.path = "join"; this.display(); }));
      new Setting(el).setName("Start a new vault")
        .setDesc("Sync this vault for the first time. Then invite your other devices or other people.")
        .addButton((b) => b.setButtonText("Start a vault").onClick(() => { this.path = "start"; this.display(); }));
    }
    this.advanced(el);
  }

  /** "I have an invite": paste it, log in if needed (the invite brings the Telegram API key), ask to join. */
  private joinSteps(el: HTMLElement): void {
    const p = this.plugin, s = p.setup;
    this.back(heading(el, "Join a vault"));
    let line = "";
    new Setting(el).setName("Paste the invite")
      .setDesc(s.loggedIn() ? "Then press Join. Notes already in this vault are added to the shared one."
        : "Then press Join and log in to Telegram: your phone number, then the code Telegram sends you. " +
          "Notes already in this vault are added to the shared one.")
      .addText((t) => t.setPlaceholder("tgsync1-…").onChange((v) => { line = v; }))
      .addButton((b) => b.setButtonText("Join").setCta().onClick(() => busy(b, async () => {
        const w = await s.joinNew(line, p.settings, loginPrompts(this.app));
        if (w) new Notice(`tgsync: asked to join (your code: ${w.code}). You are in as soon as the vault's owner lets you in.`);
        else { new Notice("tgsync: joined. Your vault is in sync."); p.schedule(); }
        this.display();
      })));
  }

  /** "Start a new vault": (API key), log in, start. Steps already done are not shown. */
  private startSteps(el: HTMLElement): void {
    const p = this.plugin, s = p.setup;
    this.back(heading(el, "Start a new vault"));
    let n = 0;
    if (!s.loggedIn()) {
      if (s.needsApiKey()) {
        new Setting(el).setName(`${++n}. Get a Telegram API key (once)`)
          .setDesc("Open my.telegram.org, log in with your phone number, open “API development tools” and create an app " +
                   "(any name, for example tgsync). Copy its api_id and api_hash into the two boxes below.")
          .addButton((b) => b.setButtonText("Open my.telegram.org").onClick(() => window.open("https://my.telegram.org/apps")));
        this.keyFields(el);
      }
      new Setting(el).setName(`${++n}. Log in to Telegram`)
        .setDesc("With your phone number; Telegram sends you a code.")
        .addButton((b) => b.setButtonText("Log in").setCta().onClick(() => busy(b, async () => {
          new Notice(`tgsync: logged in as ${await s.login(p.settings, loginPrompts(this.app))}`);
          this.display();
        })));
    }
    const start = new Setting(el).setName(`${++n}. Start syncing`)
      .setDesc("Makes a private Telegram group for this vault and uploads its files there, encrypted.");
    start.addButton((b) => {
      b.setButtonText("Start").onClick(() => busy(b, async () => {
        await s.create();
        new Notice("tgsync: this vault now syncs. Invite others from the tgsync settings.");
        await p.sync(true);
        this.display();
      }));
      if (s.loggedIn()) b.setCta(); else b.setDisabled(true).setTooltip("Log in first");
    });
  }

  private back(row: Setting): void {
    row.settingEl.addClass("tgsync-back");
    row.addButton((b) => b.setButtonText("Back").onClick(() => { this.path = null; this.display(); }));
  }

  private keyFields(el: HTMLElement): void {
    field(el, this.plugin, "Telegram API id", "From my.telegram.org → API development tools.", "apiId", "1234567");
    field(el, this.plugin, "Telegram API hash", "Goes with the API id.", "apiHash", "0123456789abcdef…");
  }

  /** Rarely needed: another Telegram account, your own API key, a proxy. Folded away. */
  private advanced(el: HTMLElement): void {
    const p = this.plugin, s = p.setup;
    const set = !!p.host?.cfg();
    if (set && Platform.isMobile) return; // nothing to show: phones use a VPN app instead of a proxy
    const box = el.createEl("details");
    box.createEl("summary", { text: "Advanced" });
    if (!set) {
      new Setting(box).setName("Account")
        .setDesc("To use a second Telegram account on this device, give it a name (for example b). Set it before you log in.")
        .addText((t) => {
          t.setPlaceholder(s.profile()).setValue(p.settings.account).onChange(async (v) => { p.settings.account = v.trim(); await p.save(); });
          t.inputEl.addEventListener("change", () => this.display()); // shows that account's login state
        });
      if (!s.needsApiKey()) this.keyFields(box);
    }
    if (!Platform.isMobile) field(box, p, "Proxy", "If Telegram is blocked where you are. Used at the next log in.", "proxy", "socks5://127.0.0.1:1080");
  }

  /** The status card's first line, e.g. "✓ In sync · last sync 2 min ago". */
  private statusLine(): string {
    const p = this.plugin;
    const status: Record<string, string> = {
      synced: "✓ In sync", syncing: "↻ Syncing…", paused: "Paused: automatic sync is off",
      offline: `Offline: ${p.lastError}`, error: `⚠ Problem: ${p.lastError}`,
    };
    return `${status[p.state] ?? "✓ In sync"}${p.lastSync ? ` · last sync ${ago(p.lastSync)}` : ""}`;
  }

  /** Sync's state changed: the open settings page shows it at once (nothing else is redrawn). */
  refreshStatus(): void {
    if (this.statusEl?.isConnected) this.statusEl.setText(this.statusLine());
  }
  private statusEl: HTMLElement | null = null;

  /** Set up: status first, then the sync options, members, and stopping last. */
  private synced(el: HTMLElement): void {
    const p = this.plugin, s = p.setup;
    const card = new Setting(el).setName(this.statusLine())
      .setDesc(`Telegram account '${s.profile()}'.` + (s.loggedIn() ? "" : " Logged out on this device: log in again to sync."));
    this.statusEl = card.nameEl;
    if (s.loggedIn()) {
      card.addButton((b) => b.setButtonText("Sync now").onClick(() => busy(b, async () => { await p.sync(true); this.display(); })))
        .addButton((b) => b.setButtonText("Copy invite").setCta().onClick(() => busy(b, async () => {
          await navigator.clipboard.writeText(await s.invite());
          new Notice("tgsync: invite copied. Send it to a person or another device; when they use it, you are asked to let them in.");
        })));
    } else {
      card.addButton((b) => b.setButtonText("Log in").setCta().onClick(() => busy(b, async () => {
        new Notice(`tgsync: logged in as ${await s.login(p.settings, loginPrompts(this.app))}`);
        this.display();
      })));
    }

    new Setting(el).setName("History").setDesc("Bring back a deleted file, put the vault (or a folder) back as it was, or see what synced.")
      .addButton((b) => b.setButtonText("Deleted files").onClick(() => new DeletedModal(this.app, p).open()))
      .addButton((b) => b.setButtonText("Vault history").onClick(() => new HistoryModal(this.app, p).open()))
      .addButton((b) => b.setButtonText("Sync log").onClick(() => new LogModal(this.app, p).open()));

    heading(el, "Sync");
    new Setting(el)
      .setName("Sync automatically")
      .setDesc("Uploads your changes a few seconds after you stop typing. Downloads others' changes regularly and when you come back to Obsidian.")
      .addToggle((t) => t.setValue(p.settings.auto).onChange(async (v) => {
        p.settings.auto = v;
        await p.save();
        p.schedule();
      }));
    const f = p.pace().now();
    new Setting(el)
      .setName("Also look for changes every")
      .setDesc(`Every ${p.settings.every} seconds. Others' changes usually arrive within seconds by themselves; this catches anything missed. ` + (f > 1
        ? `Telegram asked tgsync to slow down, so for now it is every ${Math.round(p.settings.every * f)} seconds; ` +
          "it goes back by itself once Telegram is calm."
        : "If Telegram asks tgsync to slow down, it waits longer by itself, then goes back to this."))
      .addSlider((sl) => sl.setLimits(5, 120, 5).setValue(p.settings.every).onChange(async (v) => {
        p.settings.every = v;
        await p.save();
        p.schedule();
      }));

    heading(el, "What syncs on this device");
    el.createEl("p", { cls: "setting-item-description", text: "Turning something off keeps what is already here and does not touch it for others. " +
      "Turning it back on brings it down." });
    for (const [k, c] of Object.entries(CHOICES)) {
      new Setting(el).setName(c.name).setDesc(c.desc).addToggle((t) => t.setValue(!p.settings.skip.includes(k)).onChange(async (on) => {
        p.settings.skip = on ? p.settings.skip.filter((x) => x !== k) : [...p.settings.skip, k];
        await p.saveChoices();
      }));
    }
    new Setting(el).setName("Folders not to sync").setDesc("From the vault's top, one per line, for example Archive or Work/Private.")
      .addTextArea((t) => {
        t.setPlaceholder("Archive").setValue(p.settings.skipFolders).onChange((v) => { p.settings.skipFolders = v; });
        t.inputEl.addEventListener("change", () => void p.saveChoices());
      });

    if (s.loggedIn()) this.members(el);
    this.advanced(el);

    heading(el, "Stop syncing");
    new Setting(el).setName("Stop syncing this vault on this device")
      .setDesc("Your files stay here. The Telegram group and the other members are not touched. Afterwards you can join or start another vault here.")
      .addButton((b) => b.setButtonText("Stop syncing…").setDestructive().onClick(() => busy(b, async () => {
        if (!await confirm(this.app, "Stop syncing this vault?", "This device stops syncing it. Your files stay here; the group and the other " +
          "members are not touched. Then you can start or join another vault here.", "Stop syncing")) return;
        await s.leave();
        new Notice("tgsync: this vault no longer syncs on this device.");
        this.display();
      })));
  }

  private members(el: HTMLElement): void {
    const p = this.plugin;
    heading(el, "Members");
    const list = el.createDiv();
    list.createEl("p", { text: "Loading members…" });
    p.setup.members().then(({ admin, owner, members, waiting }) => {
      list.empty();
      const act = (row: Setting, text: string, done: string, fn: () => Promise<void>, ask?: [string, string, string]) =>
        row.addButton((b) => {
          b.setButtonText(text).onClick(() => busy(b, async () => {
            if (ask && !await confirm(this.app, ask[0], ask[1], ask[2])) return;
            await fn();
            if (done) new Notice(`tgsync: ${done}`);
            this.display();
          }));
          if (ask) b.setDestructive();
        });
      const owners = members.filter((m) => m.owner).length;
      for (const m of members) {
        const role = m.owner ? "Owner: can do everything, including making admins and owners." :
          m.admin ? "Admin: can let people in and remove plain members." : "";
        const row = new Setting(list).setName(m.name + (m.you ? " (you)" : "")).setDesc(role);
        if (m.you) {
          if (m.owner && owners > 1) act(row, "Stop being owner", "", () => p.setup.takeOwner(m.id));
          if (m.admin && !m.owner) {
            act(row, "Stop being admin", "", () => p.setup.dropAdmin(),
              ["Stop being an admin?", "You can no longer let people in or remove them. An owner can make you one again.", "Stop"]);
          }
          continue;
        }
        if (owner) {
          if (!m.admin) act(row, "Make admin", `${m.name} is now an admin.`, () => p.setup.giveAdmin(m.id));
          else if (!m.owner) act(row, "Make owner", `${m.name} is now an owner.`, () => p.setup.giveOwner(m.id));
          if (m.owner) act(row, "Remove owner", `${m.name} is an admin now, not an owner.`, () => p.setup.takeOwner(m.id));
          else if (m.admin) act(row, "Remove admin", `${m.name} is a plain member now.`, () => p.setup.takeAdmin(m.id));
        }
        if (owner || (admin && !m.admin)) {
          act(row, "Remove…", `${m.name} was removed.`, () => p.setup.remove(m.id),
            [`Remove ${m.name}?`, "They keep what they already have, but cannot read anything new: the vault gets a new key.", "Remove"]);
        }
      }
      for (const r of waiting.filter((r) => !p.settings.refused.includes(r.recipient))) {
        new Setting(list).setName(`${named(r.name, r.code)} asks to join`)
          .addButton((b) => b.setButtonText("Let in…").setCta().onClick(() => new AcceptModal(this.app, p, r).open()));
      }
      if (members.length === 1) list.createEl("p", { cls: "setting-item-description", text: "Only you so far. To add your phone, another computer or a person: Copy invite (at the top) and send it." });
      if (!admin) list.createEl("p", { text: "Only admins can let people in." });
      else if (!owner) list.createEl("p", { text: "Only owners can make admins or remove them." });
    }).catch((e) => { list.empty(); list.createEl("p", { text: `Could not load members: ${(e as Error).message}` }); });
  }
}

function heading(el: HTMLElement, name: string): Setting {
  return new Setting(el).setName(name).setHeading();
}

function field(el: HTMLElement, p: TgsyncPlugin, name: string, desc: string, key: "apiId" | "apiHash" | "proxy", hint: string): void {
  new Setting(el).setName(name).setDesc(desc).addText((t) => t.setPlaceholder(hint).setValue(p.settings[key]).onChange(async (v) => {
    p.settings[key] = v.trim();
    await p.save();
  }));
}

/** "just now", "5 min ago", "2 h ago", or the date. */
function ago(ms: number): string {
  const min = Math.floor((Date.now() - ms) / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : min < 24 * 60 ? `${Math.floor(min / 60)} h ago` : new Date(ms).toLocaleString();
}
