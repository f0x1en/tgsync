// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync for Obsidian (desktop and phones): keeps this vault in sync through its private Telegram group, like
// Obsidian Sync. The sync engine runs inside the plugin (no separate program). It uploads your
// changes a few seconds after you stop typing, and downloads others' changes every 30 seconds (slower when Telegram asks), when
// Obsidian opens and when you come back to it. Notes that two people edit merge; other files keep both.
import { FileSystemAdapter, MarkdownView, Menu, Notice, Platform, Plugin, TFile } from "obsidian";
import { Stopped, VaultHost, Yielded } from "../host/src/node/host.ts";
import { Pace } from "../host/src/node/pace.ts";
import { LockBusy, usePlatform, type Platform as Device } from "../host/src/platform.ts";
import { OfflineError } from "../host/src/transport.ts";
import { DEVICE_IGNORE_FILE, type Report } from "../host/src/vault.ts";
import { DEFAULT_SKIP, KINDS, deviceIgnore } from "./choices.ts";
import { phonePlatform } from "./mobile.ts";
import { VaultSetup, withCode, type Advanced, type Ask } from "./setup.ts";
import { SYNC_VIEW, SyncView } from "./view.ts";
import { AcceptModal, HistoryModal, LogModal, STATUS_TEXT, TgsyncSettingTab } from "./ui.ts";
import { setConfigDir } from "../host/src/paths.ts";

interface Settings extends Advanced {
  refused: string[]; // join requests refused (their keys): not asked again
  folders: string[]; // the folders this device syncs (none at first: nothing leaves the device unpicked)
  skipFolders: string[]; // folders inside those that this device does not sync
  skip: string[]; // kinds of files this device does not sync (choices.ts KINDS)
  config: string[]; // the parts of the Obsidian settings this device syncs (choices.ts CONFIG; none at first)
  asks: Ask[]; // join requests waiting, as last seen: shown at once after a restart, not asked about again
}

const DEFAULTS: Settings = { apiId: "", apiHash: "", proxy: "", account: "", refused: [], folders: [], skipFolders: [], skip: DEFAULT_SKIP, config: [], asks: [] };

/** What the status bar shows. */
type State = "checking" | "synced" | "syncing" | "offline" | "paused" | "not set up" | "waiting" | "removed" | "error";

export default class TgsyncPlugin extends Plugin {
  settings: Settings = { ...DEFAULTS };
  host: VaultHost | null = null;
  setup!: VaultSetup;
  /** "synced" only right after a sync that worked; until the first one: "checking". */
  state: State = "checking";
  lastError = "";
  /** We are a viewer in this vault (as of the last sync): our changes are not uploaded. */
  readOnly = false;
  /** When the last sync finished without a problem (ms; 0: not yet since Obsidian started). */
  lastSync = 0;
  /** What sync did since Obsidian started, newest last (the Sync log window): [ms, text]. */
  activity: [number, string][] = [];
  /** Phones: the problem already shown in a notice (not repeated at every try). */
  private told: State | null = null;
  /** ms to wait after the last edit before uploading. */
  editDelay = 5_000;
  /** This account's Pace: how much Telegram wants us to slow down now (1 = not at all). */
  pace(): Pace { return Pace.of(this.setup.profile()); }
  /** ms between looks for others' changes (idle, one look is one Telegram call): 30 s, times the Pace. */
  pollEvery(): number { return 30_000 * this.pace().now(); }
  /** ms between looks while waiting to be let in (each reads the whole group: fewer). */
  joinEvery(): number { return 3 * this.pollEvery(); }
  private lastJoinTry = 0;
  /** ms between full looks for people asking to join (each reads all the group's join messages);
   *  a new join message seen while syncing triggers a look at once. */
  askEvery(): number { return 10 * 60_000 * this.pace().now(); }
  private lastAsk = 0;
  /** Admins: people asking to join, until let in or refused (shown in the status bar). */
  pending: Ask[] = [];
  private tab: TgsyncSettingTab | null = null;
  private bar!: HTMLElement;
  /** The sync run now, if any. */
  running: Promise<void> | null = null;
  /** Paused by hand (Sync activity pane): a run holds before its next file, and no new one starts. Not saved. */
  paused = false;
  private unpaused: Promise<void> | null = null;
  private open: (() => void) | null = null;
  /** The file a big or small upload or download is at now (Sync activity pane). */
  progressNow: { verb: string; done: number; total: number; path: string } | null = null;
  private again = false;
  private editTimer: number | null = null;
  private pollTimer: number | null = null;

  async onload(): Promise<void> {
    setConfigDir(this.app.vault.configDir); // the built-in rules (per-device UI state, this plugin) live there
    const saved = await this.loadData() as Partial<Settings> | null;
    this.settings = { ...DEFAULTS, ...saved };
    this.pending = this.settings.asks;
    if (typeof this.settings.skipFolders === "string") this.settings.skipFolders = (this.settings.skipFolders as string).split(/[\n,]/).map((f) => f.trim()).filter(Boolean); // before 0.3.30: text
    this.bar = this.addStatusBarItem();
    this.bar.addClass("mod-clickable");
    this.bar.onClickEvent((e) => this.clickBar(e));
    this.registerView(SYNC_VIEW, (leaf) => new SyncView(leaf, this));
    this.addCommand({ id: "activity", name: "Sync activity (files, progress, pause, speed)", callback: () => void this.openActivity() });
    this.addRibbonIcon("refresh-cw", "Sync now (tgsync)", () => this.sync(true));
    this.addCommand({ id: "sync", name: "Sync now", callback: () => this.sync(true) });
    this.addCommand({
      id: "versions", name: "Open version history of this file",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || !this.host?.cfg()) return false;
        if (!checking) new HistoryModal(this.app, this, f.path).open();
        return true;
      },
    });
    this.addCommand({
      id: "put-back", name: "Version history of the vault (undo someone's changes, go back in time, deleted files)",
      checkCallback: (checking) => {
        if (!this.host?.cfg()) return false;
        if (!checking) new HistoryModal(this.app, this).open();
        return true;
      },
    });
    this.addCommand({
      id: "waiting", name: "People waiting to join",
      callback: () => (this.pending.length ? this.openSettings() : new Notice("tgsync: no one is waiting to join.")),
    });
    this.addCommand({ id: "log", name: "Sync log (what synced, and problems)", callback: () => new LogModal(this.app, this).open() });
    // next to Obsidian's own "Open version history" (Obsidian Sync's, which says it is unable without Sync)
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!this.host?.cfg() || !(file instanceof TFile)) return;
      menu.addItem((i) => i.setTitle("Open version history (tgsync)").setIcon("history").onClick(() => new HistoryModal(this.app, this, file.path).open()));
    }));
    usePlatform(await this.devicePlatform());
    this.host = new VaultHost(this.folder());
    await this.host.load();
    // 0.3.29 saved nothing until a switch changed: no data but an ignore file there means that version (writeChoices saves now)
    if (this.host.cfg() && (saved ? !("folders" in saved) : !!await this.host.files.stat(DEVICE_IGNORE_FILE))) await this.fromOld(saved?.skip ?? ["audio", "video", "pdf", "other"]);
    this.host.onNews(() => this.autoSync());
    this.host.progress = (verb, done, total, path) => this.showProgress(verb, done, total, path); // another device changed something: fetch it now, not at the next look
    this.host.gate = () => this.unpaused ?? Promise.resolve();
    this.setup = new VaultSetup(this.folder(), this.host, () => this.settings.account);
    this.addSettingTab(this.tab = new TgsyncSettingTab(this.app, this)); // after setup: it reads the definitions at once
    this.show(this.state);
    // an invite link's "Open in Obsidian" (obsidian://tgsync?invite=…): the join path, filled in
    this.registerObsidianProtocolHandler("tgsync", (q) => {
      if (this.host?.cfg()) { new Notice("tgsync: this vault already syncs. To join another vault, open the link in an empty Obsidian vault."); return; }
      this.tab?.openJoin(q.invite ?? "");
      this.openSettings();
    });
    for (const ev of ["modify", "create", "delete", "rename"] as const) {
      this.registerEvent(this.app.vault.on(ev as "modify", () => this.edited()));
    }
    this.registerDomEvent(window, "focus", () => this.autoSync());
    this.app.workspace.onLayoutReady(() => { this.schedule(); this.autoSync(); void this.firstRun(); });
  }

  /** Not set up yet: say how, once per start. */
  private async firstRun(): Promise<void> {
    if (this.host?.cfg() || await this.setup.waiting()) return;
    const n = new Notice(`tgsync: ${Platform.isMobile ? "tap" : "click"} here to set up syncing for this vault.`, 15_000);
    n.messageEl.addEventListener("click", () => this.openSettings());
  }

  openSettings(): void {
    const s = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    s?.open();
    s?.openTabById(this.manifest?.id ?? "tgsync");
  }

  onunload(): void {
    this.stopTimers();
    void this.host?.close();
  }

  /** This device's parts (the tests swap in Node's, with sandbox groups). net/tls only on desktop: a phone has
   *  none, and loading them would stop the plugin there. */
  async devicePlatform(): Promise<Device> {
    if (Platform.isMobile) return phonePlatform(this.app);
    // 0.3.21 moved desktop keys from files (~/.config/tgsync) into the Keychain; main.js has no Node file access since 0.3.22
    return (await import("./desktop.ts")).desktopPlatform(this.app, null);
  }

  private folder(): string {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : this.app.vault.getName(); // phones: files go through the adapter
  }

  private stopTimers(): void {
    if (this.pollTimer !== null) window.clearTimeout(this.pollTimer);
    if (this.editTimer !== null) window.clearTimeout(this.editTimer);
    this.pollTimer = this.editTimer = null;
  }

  /** (Re)start the timers (after a pause). */
  schedule(): void {
    this.stopTimers();
    if (this.paused) { this.show("paused"); return; }
    const next = () => { // a timeout each time: the gap follows the Pace
      this.pollTimer = window.setTimeout(() => { this.autoSync(); next(); }, this.pollEvery());
    };
    next();
    if (this.state === "paused") this.show("checking"); // resuming proves nothing: the next sync says
  }

  private edited(): void {
    if (this.editTimer !== null) window.clearTimeout(this.editTimer);
    this.editTimer = window.setTimeout(() => { this.editTimer = null; this.autoSync(); }, this.editDelay);
  }

  private autoSync(): void {
    if (!this.paused) void this.sync(false);
  }

  /** Obsidian Sync's status menu (pause, version history, sync log, deleted files, settings), plus the activity pane. */
  private clickBar(e: MouseEvent): void {
    if (this.pending.length) { this.askAccept(this.pending[0]); return; }
    if (this.state === "not set up" || this.state === "waiting") { this.openSettings(); return; }
    if (this.state === "error" || this.state === "offline") new Notice(`tgsync: ${this.lastError}`, 10_000);
    const m = new Menu(), file = this.app.workspace.getActiveFile();
    const item = (title: string, icon: string, f: () => unknown) => m.addItem((i) => i.setTitle(title).setIcon(icon).onClick(() => void f()));
    if (this.paused) item("Resume", "circle-play", () => this.resume());
    else item("Pause", "pause", () => this.pause());
    item("Version history", "history", () => new HistoryModal(this.app, this, file?.path).open()); // no open file: the whole vault
    item("Sync log", "align-left", () => new LogModal(this.app, this).open());
    item("Sync activity", "activity", () => this.openActivity());
    item("Sync settings", "settings", () => this.openSettings());
    m.showAtMouseEvent(e);
  }

  /** Open the Sync activity pane in the right sidebar (or show it if open). */
  async openActivity(): Promise<void> {
    const leaf = this.app.workspace.getLeavesOfType(SYNC_VIEW)[0] ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: SYNC_VIEW, active: true });
    void this.app.workspace.revealLeaf(leaf);
  }

  /** Redraw the Sync activity pane, if open. */
  private drawActivity(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(SYNC_VIEW)) if (leaf.view instanceof SyncView) leaf.view.draw();
  }

  /** Hold syncing: a run stops before its next file (the one being sent finishes), no new run starts. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.unpaused = new Promise((r) => { this.open = r; });
    this.schedule(); // stops the timers, shows "Sync paused"
    this.drawActivity();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.open?.();
    this.unpaused = this.open = null;
    this.schedule();
    if (this.running) this.show("syncing");
    this.drawActivity();
    this.autoSync();
  }

  /** Ignore the learned slow-down until this sync ends (Telegram's own waits still hold). */
  goFast(): void {
    this.pace().fast = true;
    this.drawActivity();
  }

  show(state: State): void {
    // phones have no status bar: say it once when sync stops working, and once when it works again
    if (Platform.isMobile) {
      if ((state === "offline" || state === "error") && this.told !== state) {
        new Notice(state === "offline" ? "tgsync: can't reach Telegram. Your changes upload once it can. If Telegram is blocked where you are, turn on a VPN." : `tgsync: ${this.lastError}`, 10_000);
        this.told = state;
      } else if (state === "synced" && this.told) {
        new Notice("tgsync: back in sync.");
        this.told = null;
      }
    }
    this.state = state;
    const n = this.pending.length;
    this.bar.setText(STATUS_TEXT[state] + (this.readOnly && state === "synced" ? " · read-only" : "") + (n ? ` · ${n} waiting to join` : ""));
    this.bar.toggleClass("tgsync-working", state === "syncing" || state === "checking"); // pulses (styles.css)
    this.tab?.refreshStatus();
    this.drawActivity();
    this.bar.setAttr?.("aria-label", state === "error" || state === "offline" ? this.lastError
      : this.readOnly ? "tgsync: read-only in this vault (you are a viewer): your changes stay on this device. Click to sync now"
      : "tgsync: click to sync now");
  }

  /** What syncs changed (settings): save it, write this device's ignore file, sync with the new rules. */
  /** Settings of 0.3.29 and before (`skip`: the kinds left out then): the whole vault synced, its Obsidian settings too. */
  private async fromOld(skip: string[]): Promise<void> {
    const had = (k: string) => !skip.includes(k);
    this.settings.folders = ["."];
    this.settings.skip = skip.filter((k) => k in KINDS);
    this.settings.config = [...had("settings") ? ["app", "corePlugins", "coreSettings"] : [], ...had("appearance") ? ["appearance", "themes"] : [],
      ...had("hotkeys") ? ["hotkeys"] : [], ...had("plugins") ? ["communityPlugins", "plugins"] : []];
    await this.writeChoices();
  }

  /** A settings switch was turned on: at the next sync the vault's settings replace this device's own. */
  private takeConfig = false; // shortcut: kept in memory only, so a restart before that sync gives conflict copies instead; persist if seen

  async saveChoices(takeConfig = false): Promise<void> {
    await this.writeChoices();
    this.takeConfig ||= takeConfig; // after the new rules: a sync queued before them must not use up the flag
    void this.sync(false);
  }

  private async writeChoices(): Promise<void> {
    const host = this.host!;
    await this.save();
    await host.exclusive(() => host.files.write(DEVICE_IGNORE_FILE, new TextEncoder().encode(deviceIgnore(this.settings.folders, this.settings.skipFolders, this.settings.skip, this.settings.config, this.app.vault.configDir)), Date.now()));
  }

  /** Phones: the notice that shows a long upload or download (no status bar there). */
  private progressNotice: Notice | null = null;

  /** A big upload or download (the first sync, say): "Uploading 120 / 3400 files". Small ones show nothing extra. */
  private showProgress(verb: string, done: number, total: number, path: string): void {
    this.progressNow = { verb, done, total, path };
    this.drawActivity();
    if (total < 20 || this.paused) return;
    const text = `${verb} ${done} / ${total} files`;
    this.bar.setText(`↻ ${text}`);
    if (!Platform.isMobile) return;
    if (!this.progressNotice) this.progressNotice = new Notice(`tgsync: ${text}`, 0);
    else this.progressNotice.setMessage(`tgsync: ${text}`);
  }

  /** The state before Sync now showed "syncing" on the click (a busy folder shows it again). */
  private clicked: State | null = null;

  /** Upload yours, then download others'. One at a time; a request during a run runs once more after it. */
  sync(loud: boolean): Promise<void> {
    if (this.paused && loud) this.resume(); // "Sync now" by hand ends a pause
    if (loud && !this.running && this.host?.cfg() && !this.setup.isWaiting() && this.state !== "removed") { this.clicked = this.state; this.show("syncing"); } // on the click, not after the first step
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do {
        this.again = false;
        await this.syncOnce(loud);
      } while (this.again);
    })().finally(() => {
      this.running = this.progressNow = null;
      this.pace().fast = false;
      this.progressNotice?.hide(); this.progressNotice = null;
      this.drawActivity();
    });
    this.drawActivity();
    return this.running;
  }

  private async syncOnce(loud: boolean): Promise<void> {
    if (this.host && !(await this.host.files.stat(DEVICE_IGNORE_FILE))) await this.writeChoices(); // before the first upload or download
    if ((!this.host?.cfg() || this.setup.isWaiting()) && !(await this.finishJoin(loud))) return;
    // a run that does not finish proves nothing new: "synced" (an edit may wait) and "syncing" (just let in) become "checking"
    const was = this.clicked ?? this.state, before = was === "synced" || was === "syncing" ? "checking" : was;
    this.clicked = null;
    this.show(this.paused ? "paused" : "syncing");
    try {
      await this.lookForRequests(false); // first: a request shows in seconds, not after the files (at most every askEvery())
      await this.saveEditors();
      const [pushed, pulled, asks, readOnly] = await this.host!.use(async (v) => {
        if (this.takeConfig) { await v.takeVaultConfig(); this.takeConfig = false; }
        const r = [await v.pushChanges(), await v.pullChanges(), v.asks, v.readOnly] as const;
        this.setup.remember(v);
        return r;
      });
      this.readOnly = readOnly;
      this.tell(pushed, pulled, loud);
      this.record(pushed, pulled);
      this.warnObsidianSync();
      this.lastSync = Date.now();
      this.show(this.paused ? "paused" : "synced"); // paused during the last file: still paused
      await this.lookForRequests(asks > 0);
    } catch (e) {
      if (e instanceof LockBusy) { this.show(before); this.again = false; return; } // a terminal run is busy: next time; nothing new is known
      if (e instanceof Stopped) { this.show("not set up"); this.again = false; return; } // Disconnect: leave() takes it from here
      if (e instanceof Yielded) { // a person's action runs now; this sync goes on after it
        this.again = true;
        this.progressNow = null; // not the left-off file while the action runs
        this.progressNotice?.hide(); this.progressNotice = null;
        return;
      }
      this.lastError = (e as Error).message || String(e);
      this.show(e instanceof OfflineError || /reach Telegram/i.test(this.lastError) ? "offline" : /you were removed/.test(this.lastError) ? "removed" : "error");
      this.note(`Problem: ${this.lastError}`);
      if (loud) new Notice(`tgsync: ${this.lastError}`, 10_000);
    }
  }

  private note(text: string): void {
    this.activity.push([Date.now(), text]);
    if (this.activity.length > 500) this.activity.splice(0, 100);
  }

  /** One line per file a sync touched, for the Sync log. */
  private record(pushed: Report, pulled: Report): void {
    for (const p of pushed.pushed_paths) this.note(this.app.vault.getAbstractFileByPath(p) ? `Uploaded ${p}` : `Deleted ${p} (the others get the delete)`);
    for (const p of pulled.written) this.note(`Downloaded ${p}`);
    for (const p of pulled.deleted) this.note(`Deleted ${p} (deleted on another device)`);
    for (const [p, copy] of [...pushed.conflicts, ...pulled.conflicts]) this.note(`Changed on two devices at once: ${p}; the other version is ${copy}`);
    for (const s of [...pushed.skipped, ...pulled.skipped]) this.note(`Skipped: ${s}`);
    for (const s of [...pushed.problems, ...pulled.problems]) this.note(`Problem: ${s}`);
  }

  /** Not set up: if this vault asked to join, see whether we were let in (then download). -> set up now? */
  async finishJoin(loud: boolean): Promise<boolean> {
    if (this.host?.cfg() && !this.setup.isWaiting()) return true;
    const w = await this.setup.waiting();
    if (!w) {
      this.show("not set up");
      if (loud) new Notice("tgsync: this vault is not set up for syncing yet (see the tgsync settings)");
      return false;
    }
    if (!loud && Date.now() - this.lastJoinTry < this.joinEvery()) return false;
    this.lastJoinTry = Date.now();
    this.show("syncing");
    try {
      if (await this.setup.join()) {
        this.show("waiting");
        if (loud) new Notice("tgsync: not let in yet. The vault's owner is asked to let you in.");
        return false;
      }
    } catch (e) {
      if (e instanceof LockBusy) { this.show("waiting"); return false; }
      this.lastError = (e as Error).message || String(e);
      this.show(e instanceof OfflineError || /reach Telegram/i.test(this.lastError) ? "offline" : "error");
      if (loud) new Notice(`tgsync: ${this.lastError}`, 10_000);
      return false;
    }
    new Notice("tgsync: you were let in. Pick what syncs: Settings → tgsync → Synced folders.", 15_000);
    return true;
  }

  /** Admins: someone asks to join? Ask at once whether to let them in; the request then waits in the
   *  status bar until let in or refused (never asked again if refused). `news`: a join message just came. */
  private async lookForRequests(news: boolean): Promise<void> {
    if (!news && Date.now() - this.lastAsk < this.askEvery()) return;
    this.lastAsk = Date.now();
    let reqs: Ask[];
    try {
      reqs = await this.host!.use(async (v) => (v.isAdmin ? (await v.pendingRequests()).map(withCode(v.role)) : []));
    } catch { return; } // next time
    const known = new Set(this.pending.map((r) => r.recipient));
    this.setPending(reqs);
    for (const r of this.pending) if (!known.has(r.recipient)) this.askAccept(r);
  }

  askAccept(r: Ask): void {
    new AcceptModal(this.app, this, r).open();
  }

  /** Let in or refused: no longer waiting. */
  decided(r: Ask): void {
    this.setPending(this.pending.filter((p) => p.recipient !== r.recipient));
  }

  /** The requests waiting now (but refused ones), shown and kept for the next start. */
  setPending(reqs: Ask[]): void {
    this.pending = this.settings.asks = reqs.filter((r) => !this.settings.refused.includes(r.recipient));
    this.show(this.state);
    void this.save();
  }

  async refuse(r: Ask): Promise<void> {
    this.settings.refused.push(r.recipient);
    await this.save();
    this.decided(r);
  }

  private warnedSync = false;

  /** Obsidian's own Sync also syncing this vault: the two would fight over every file. Say so, once
   *  per start; change nothing (only reads Obsidian's internals, and not at all if they changed). */
  warnObsidianSync(): void {
    if (this.warnedSync) return;
    let inUse = false;
    try { const s = (this.app as unknown as { internalPlugins?: { plugins?: { sync?: { enabled?: boolean; instance?: { vaultId?: string } } } } }).internalPlugins?.plugins?.sync; inUse = !!(s?.enabled && s.instance?.vaultId); } catch { /* changed: say nothing */ }
    if (!inUse) return;
    this.warnedSync = true;
    new Notice("tgsync: Obsidian Sync also syncs this vault. Two sync tools on one vault fight over every file: " +
      "turn one of them off (Settings → Core plugins → Sync, or tgsync's Disconnect).", 0);
  }

  /** Only what needs the user's attention; quiet otherwise (like Obsidian Sync). */
  private tell(pushed: Report, pulled: Report, loud: boolean): void {
    for (const [path, copy] of [...pushed.conflicts, ...pulled.conflicts]) {
      new Notice(`tgsync: ${path} was changed on two devices at once. Both versions are kept: the other one is "${copy}".`, 15_000);
    }
    for (const s of [...pushed.skipped, ...pulled.skipped, ...pushed.problems, ...pulled.problems]) new Notice(`tgsync: ${s}`, 15_000);
    if (loud) {
      const n = pushed.pushed_paths.length, m = pulled.written.length + pulled.deleted.length;
      new Notice(`tgsync: ${n || m ? [n && `${n} uploaded`, m && `${m} downloaded`].filter(Boolean).join(", ") : "everything is up to date"}`);
    }
  }

  /** Write what is typed in open notes to disk first (Obsidian saves with a short delay). */
  private async saveEditors(): Promise<void> {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof MarkdownView) await leaf.view.save();
    }
  }

  async save(): Promise<void> {
    await this.saveData(this.settings);
  }
}
