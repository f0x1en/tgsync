// SPDX-License-Identifier: AGPL-3.0-or-later
// tgsync for Obsidian (desktop and phones): keeps this vault in sync through its private Telegram group, like
// Obsidian Sync. The sync engine runs inside the plugin (no separate program). It uploads your
// changes a few seconds after you stop typing, and downloads others' changes every 30 seconds (slower when Telegram asks), when
// Obsidian opens and when you come back to it. Notes that two people edit merge; other files keep both.
import { FileSystemAdapter, MarkdownView, Menu, Notice, Platform, Plugin, TFile } from "obsidian";
import { Stopped, VaultHost, Yielded } from "tgsync-core/host/src/node/host.ts";
import { Pace } from "tgsync-core/host/src/node/pace.ts";
import { LockBusy, usePlatform, type Platform as Device } from "tgsync-core/host/src/platform.ts";
import { OfflineError } from "tgsync-core/host/src/transport.ts";
import { DEVICE_IGNORE_FILE, newReport, type Report } from "tgsync-core/host/src/vault.ts";
import { DEFAULT_SKIP, KINDS, deviceIgnore } from "tgsync-core/host/src/choices.ts";
import { phonePlatform } from "./mobile.ts";
import { LOG_FILE, VaultSetup, named, withCode, type Advanced, type Ask } from "tgsync-core/host/src/setup.ts";
import { SYNC_VIEW, SyncView } from "./view.ts";
import { AcceptModal, HistoryModal, STATUS_TEXT, TgsyncSettingTab } from "./ui.ts";
import { TMP_SUFFIX, setConfigDir } from "tgsync-core/host/src/paths.ts";

interface Settings extends Advanced {
  refused: string[]; // join requests refused (their keys): not asked again, until let in from the settings
  folders: string[]; // the folders this device syncs (none at first: nothing leaves the device unpicked)
  skipFolders: string[]; // folders inside those that this device does not sync
  skip: string[]; // kinds of files this device does not sync (choices.ts KINDS)
  config: string[]; // the parts of the Obsidian settings this device syncs (choices.ts CONFIG; none at first)
  asks: Ask[]; // join requests in the group (refused ones too), as last seen: shown at once after a restart, not asked about again
  paused: boolean; // Pause, until Resume: kept over a restart
}

const DEFAULTS: Settings = { apiId: "", apiHash: "", proxy: "", account: "", refused: [], folders: [], skipFolders: [], skip: DEFAULT_SKIP, config: [], asks: [], paused: false };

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
  /** What sync did, newest last (the Sync activity pane; kept in LOG_FILE): [ms, text]. */
  activity: [number, string][] = [];
  private logged = false; // a line not in LOG_FILE yet
  /** Phones: the problem already shown in a notice (not repeated at every try). */
  private told: State | null = null;
  /** ms to wait after the last edit before uploading. Not much longer: Android stops our timers (and so the
   *  upload) once the app is in the background. History shows the pieces of one long text as one change (ONE_CHANGE). */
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
  /** A join message came, and no look for requests has worked since. */
  private asked = false;
  /** Admins: people asking to join, until let in or refused (shown in the status bar). */
  get pending(): Ask[] { return this.settings.asks.filter((r) => !this.settings.refused.includes(r.recipient)); }
  /** Admins: people refused whose request is still there: they can still be let in (settings). */
  get refused(): Ask[] { return this.settings.asks.filter((r) => this.settings.refused.includes(r.recipient)); }
  private tab: TgsyncSettingTab | null = null;
  private bar!: HTMLElement;
  /** The sync run now, if any. */
  running: Promise<void> | null = null;
  /** Paused by hand (Sync activity pane): a run holds before its next file, and no new one starts. */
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
    if (typeof this.settings.skipFolders === "string") this.settings.skipFolders = (this.settings.skipFolders as string).split(/[\n,]/).map((f) => f.trim()).filter(Boolean); // before 0.3.30: text
    this.bar = this.addStatusBarItem();
    this.bar.addClass("mod-clickable");
    this.bar.onClickEvent((e) => this.clickBar(e));
    this.registerView(SYNC_VIEW, (leaf) => new SyncView(leaf, this));
    this.addCommand({ id: "activity", name: "Sync activity (what synced, problems, progress, pause, speed)", callback: () => void this.openActivity() });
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
    // next to Obsidian's own "Open version history" (Obsidian Sync's, which says it is unable without Sync)
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!this.host?.cfg() || !(file instanceof TFile)) return;
      menu.addItem((i) => i.setTitle("Open version history (tgsync)").setIcon("history").onClick(() => new HistoryModal(this.app, this, file.path).open()));
    }));
    usePlatform(await this.devicePlatform());
    this.host = new VaultHost(this.folder());
    await this.host.load();
    if (this.host.cfg()) await this.loadLog();
    // 0.3.29 saved nothing until a switch changed: no data but an ignore file there means that version (writeChoices saves now)
    if (this.host.cfg() && (saved ? !("folders" in saved) : !!await this.host.files.stat(DEVICE_IGNORE_FILE))) await this.fromOld(saved?.skip ?? ["audio", "video", "pdf", "other"]);
    this.host.onNews(() => this.autoSync());
    this.host.progress = (verb, done, total, path) => this.showProgress(verb, done, total, path); // another device changed something: fetch it now, not at the next look
    this.host.gate = () => this.unpaused ?? Promise.resolve();
    this.host.beforeWrite = async (path) => {
      await this.saveEditors(path);
      for (let p = path; p; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) this.wrote.set(p, Date.now()); // its folders too: they may be new
    };
    this.setup = new VaultSetup(this.folder(), this.host, () => this.settings.account);
    this.addSettingTab(this.tab = new TgsyncSettingTab(this.app, this)); // after setup: it reads the definitions at once
    this.show(this.state);
    if (this.settings.paused && this.host.cfg()) {
      this.pause();
      if (Platform.isMobile) new Notice("tgsync: sync is paused.", 10_000); // no status bar there
    }
    // an invite link's "Open in Obsidian" (obsidian://tgsync?invite=…): the join path, filled in
    this.registerObsidianProtocolHandler("tgsync", (q) => {
      if (this.host?.cfg()) { new Notice("tgsync: this vault already syncs. To join another vault, open the link in an empty Obsidian vault."); return; }
      this.tab?.openJoin(q.invite ?? "");
      this.openSettings();
    });
    for (const ev of ["modify", "create", "delete", "rename"] as const) {
      this.registerEvent(this.app.vault.on(ev as "modify", (f, old?: string) => { if (old) this.renamed(f.path, old); this.edited(f.path); }));
    }
    this.registerDomEvent(window, "focus", () => this.autoSync());
    this.registerDomEvent(window.document, "keydown", () => { this.typed = Date.now(); });
    // phones: Android may stop the app in the background, before the wait after an edit ends (or mid-upload: the next start finishes it)
    this.registerDomEvent(window.document, "visibilitychange", () => {
      if (window.document.visibilityState === "hidden") {
        if (this.editTimer === null) {
          if (Platform.isMobile) void this.saveEditors().catch(() => {}); // the last words may not be on disk yet: saving them calls edited(), which syncs
          return;
        }
        window.clearTimeout(this.editTimer);
        this.editTimer = null;
      }
      this.autoSync();
    });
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

  closeSettings(): void {
    (this.app as unknown as { setting?: { close(): void } }).setting?.close();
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

  /** What tgsync wrote or removed itself, and when: Obsidian reports those as edits too. */
  private wrote = new Map<string, number>();

  private justWrote(path: string): boolean { return Date.now() - (this.wrote.get(path) ?? 0) < 2_000; }

  /** Told to the next upload, so the others rename their file too, instead of a delete and a new one. */
  private renamed(path: string, old: string): void {
    if (path.endsWith(TMP_SUFFIX) || old.endsWith(TMP_SUFFIX) || (this.justWrote(path) && this.justWrote(old))) return; // our own rename, from another device: the vault has it
    const m = this.host!.renamed, to = path.normalize("NFC"), was = old.normalize("NFC"), first = m.get(was) ?? was;
    m.delete(was);
    if (first !== to) m.set(to, first);
  }

  private edited(path: string): void {
    // shortcut: a person's edit within 2 s of our own write to that file waits for the next look (30 s); compare content if that is too slow
    if (path.endsWith(TMP_SUFFIX) || this.justWrote(path)) return;
    if (this.editTimer !== null) window.clearTimeout(this.editTimer);
    if (Platform.isMobile && window.document.visibilityState === "hidden") { this.editTimer = null; this.autoSync(); return; } // saved while leaving
    this.editTimer = window.setTimeout(() => { this.editTimer = null; this.autoSync(); }, this.editDelay);
  }

  private autoSync(): void {
    if (!this.paused) void this.sync(false);
  }

  /** Obsidian Sync's status menu (pause, version history, its log as the activity pane, settings). */
  private clickBar(e: MouseEvent): void {
    if (this.pending.length) { this.askAccept(this.pending[0]); return; }
    if (this.state === "not set up" || this.state === "waiting") { this.openSettings(); return; }
    if (this.state === "error" || this.state === "offline") new Notice(`tgsync: ${this.lastError}`, 10_000);
    const m = new Menu(), file = this.app.workspace.getActiveFile();
    const item = (title: string, icon: string, f: () => unknown) => m.addItem((i) => i.setTitle(title).setIcon(icon).onClick(() => void f()));
    if (this.paused) item("Resume", "circle-play", () => this.resume());
    else item("Pause", "pause", () => this.pause());
    item("Version history", "history", () => new HistoryModal(this.app, this, file?.path).open()); // no open file: the whole vault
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
    this.keepPause();
    this.unpaused = new Promise((r) => { this.open = r; });
    this.schedule(); // stops the timers, shows "Sync paused"
    this.drawActivity();
  }

  private keepPause(): void {
    if (this.settings.paused === this.paused) return;
    this.settings.paused = this.paused;
    void this.save();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.keepPause();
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
        new Notice(`tgsync: ${this.lastError}`, 10_000);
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
    if (this.running && !this.paused && this.state !== "syncing") this.show("syncing"); // a file really moves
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
    if (loud && this.host?.cfg() && !this.setup.isWaiting() && this.state !== "removed") { if (!this.running) this.clicked = this.state; this.show("syncing"); } // on the click, not after the first step
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do {
        this.again = false;
        await this.syncOnce(loud);
      } while (this.again);
    })().finally(() => {
      this.running = this.progressNow = null;
      this.pace().fast = false;
      void this.saveLog();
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
    if (this.paused) this.show("paused");
    else if (loud) this.show("syncing");
    else if (was === "not set up" || was === "waiting") this.show("checking"); // else as it was, until a file moves (showProgress)
    const pushed = newReport(), pulled = newReport(); // filled in as it goes: a sync cut off tells what it did too
    try {
      if (this.lastAsk) await this.lookForRequests(); // before the files: a request shows in seconds. Not when Obsidian just started: the notes first
      await this.saveEditors();
      await this.host!.use(async (v) => {
        try {
          if (this.takeConfig) { await v.takeVaultConfig(); this.takeConfig = false; }
          await v.pushChanges(undefined, pushed);
          await v.pullChanges(pulled);
          this.setup.remember(v);
          this.readOnly = v.readOnly;
        } finally { this.asked ||= v.asks > 0; }
      });
      const { all, fresh } = this.problems(pushed, pulled, true);
      this.tell(pushed, pulled, loud ? all : fresh, loud);
      this.record(pushed, pulled, fresh);
      this.warnObsidianSync();
      this.lastSync = Date.now();
      this.show(this.paused ? "paused" : "synced"); // paused during the last file: still paused
      await this.lookForRequests();
    } catch (e) {
      pushed.skipped.length = pulled.skipped.length = 0; // the next sync finds these again
      const { fresh } = this.problems(pushed, pulled, false);
      this.tell(pushed, pulled, fresh, false);
      this.record(pushed, pulled, fresh);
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

  /** The problem lines of the last finished sync: told once, not at every sync. */
  private seen = new Set<string>();

  /** What a sync skipped and its problems, each once (push and pull both find them); `fresh`: not told yet. */
  private problems(pushed: Report, pulled: Report, finished: boolean): { all: string[]; fresh: string[] } {
    const all = [...new Set([...[...pushed.skipped, ...pulled.skipped].map((s) => `Skipped: ${s}`), ...[...pushed.problems, ...pulled.problems].map((s) => `Problem: ${s}`)])];
    const fresh = all.filter((s) => !this.seen.has(s));
    this.seen = new Set(finished ? all : [...this.seen, ...all]); // gone, then back: told again
    return { all, fresh };
  }

  private note(text: string): void {
    const last = this.activity.at(-1);
    if (last?.[1] === text) { last[0] = Date.now(); return; } // offline for hours: one line, not one per try
    this.activity.push([Date.now(), text]);
    if (this.activity.length > 500) this.activity.splice(0, this.activity.length - 500);
    this.logged = true;
  }

  private async loadLog(): Promise<void> {
    try { this.activity = JSON.parse(new TextDecoder().decode(await this.host!.files.read(LOG_FILE))) as [number, string][]; } catch { /* none yet */ }
  }

  private saving: Promise<void> = Promise.resolve();
  /** One write after the other: two at once would share a temp file and damage the log. */
  private saveLog(): Promise<void> {
    return this.saving = this.saving.then(async () => {
      if (!this.logged || !this.host?.cfg()) return;
      this.logged = false;
      await this.host.files.write(LOG_FILE, new TextEncoder().encode(JSON.stringify(this.activity)), Date.now()).catch(() => { this.logged = true; });
    });
  }

  /** One line per file a sync touched, for the Sync activity pane. */
  private record(pushed: Report, pulled: Report, problems: string[]): void {
    for (const p of pushed.pushed_paths) this.note(this.app.vault.getAbstractFileByPath(p) ? `Uploaded ${p}` : `Deleted ${p} (the others get the delete)`);
    for (const p of pulled.written) this.note(`Downloaded ${p}`);
    for (const [p, to] of pulled.renamed) this.note(`Renamed ${p} to ${to} (renamed on another device)`);
    for (const p of pulled.deleted) this.note(`Deleted ${p} (deleted on another device)`);
    for (const [p, copy] of [...pushed.conflicts, ...pulled.conflicts]) this.note(`Changed on two devices at once: ${p}; the other version is ${copy}`);
    for (const s of [...pushed.merged, ...pulled.merged]) this.note(s);
    for (const s of problems) this.note(s);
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
   *  status bar until let in or refused (never asked again if refused). */
  private async lookForRequests(): Promise<void> {
    if (!this.asked && Date.now() - this.lastAsk < this.askEvery()) return;
    this.lastAsk = Date.now();
    let reqs: Ask[];
    try {
      reqs = await this.host!.use(async (v) => (v.isAdmin ? (await v.pendingRequests()).map(withCode(v.role)) : []));
    } catch { return; } // next time
    this.asked = false;
    const known = new Set(this.pending.map((r) => r.recipient));
    this.setPending(reqs);
    for (const r of this.pending) if (!known.has(r.recipient)) {
      if (Date.now() - this.typed > 30_000) { this.askAccept(r); continue; }
      const n = new Notice(`tgsync: ${named(r.name, r.code)} asks to join. ${Platform.isMobile ? "Tap" : "Click"} here to answer.`, 15_000); // a window would take the keys typed
      n.messageEl.addEventListener("click", () => this.askAccept(r));
    }
  }
  /** The last key press (ms). */
  private typed = 0;

  askAccept(r: Ask): void {
    new AcceptModal(this.app, this, r).open();
  }

  /** Let in: no longer waiting, nor refused. */
  decided(r: Ask): void {
    this.settings.refused = this.settings.refused.filter((k) => k !== r.recipient);
    this.setPending(this.settings.asks.filter((p) => p.recipient !== r.recipient));
  }

  /** The requests in the group now, shown and kept for the next start. */
  setPending(reqs: Ask[]): void {
    this.settings.asks = reqs;
    this.show(this.state);
    void this.save();
  }

  refuse(r: Ask): void {
    this.settings.refused = [...new Set([...this.settings.refused, r.recipient])];
    this.setPending(this.settings.asks);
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
  private tell(pushed: Report, pulled: Report, problems: string[], loud: boolean): void {
    for (const [path, copy] of [...pushed.conflicts, ...pulled.conflicts]) {
      new Notice(`tgsync: ${path} was changed on two devices at once. Both versions are kept: the other one is "${copy}".`, 15_000);
    }
    for (const s of problems) new Notice(`tgsync: ${s.replace(/^\w+: /, "")}`, 15_000);
    if (loud) {
      const n = pushed.pushed_paths.length, m = pulled.written.length + pulled.deleted.length + pulled.renamed.length;
      new Notice(`tgsync: ${n || m ? [n && `${n} uploaded`, m && `${m} downloaded`].filter(Boolean).join(", ") : "everything is up to date"}`);
    }
  }

  /** Write what is typed in open notes (or only in `path`) to disk first (Obsidian saves with a short delay). */
  private async saveEditors(path?: string): Promise<void> {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof MarkdownView && (!path || leaf.view.file?.path === path)) await leaf.view.save();
    }
  }

  async save(): Promise<void> {
    await this.saveData(this.settings);
  }
}
