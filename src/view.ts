// SPDX-License-Identifier: AGPL-3.0-or-later
// The Sync activity pane (right sidebar): what syncs now, how far it is, how fast, Pause / Speed up, and the log.
import { ButtonComponent, ItemView, type WorkspaceLeaf } from "obsidian";
import type TgsyncPlugin from "./main.ts";
import { STATUS_TEXT, failed, statusMore } from "./ui.ts";

export const SYNC_VIEW = "tgsync-activity";

/** Obsidian Sync's log filters: which lines each shows. */
const FILTERS: Record<string, (text: string) => boolean> = {
  All: () => true,
  Errors: (t) => t.startsWith("Problem"),
  Skipped: (t) => t.startsWith("Skipped"),
  Conflicts: (t) => t.startsWith("Changed on two devices"),
};

/** The time; with the date if not today. */
const when = (ms: number) => { const d = new Date(ms); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : d.toLocaleString(); };

export class SyncView extends ItemView {
  /** The pane's parts, made once: updated in place, so a focused button stays focused while files move. */
  private els: Record<"head" | "said" | "status" | "path" | "speed" | "buttons" | "logBox" | "log", HTMLElement> & { bar: HTMLProgressElement; filters: HTMLElement[]; search: HTMLInputElement } | null = null;
  /** Which buttons are drawn, and what was last said to screen readers (each said once). */
  private drawn = "";
  private told = "";
  /** The log as drawn (lines, newest time, filter, search): redrawn only when that changes, not at each file. */
  private logged = "";
  private filter = "All";

  constructor(leaf: WorkspaceLeaf, private plugin: TgsyncPlugin) { super(leaf); }

  getViewType(): string { return SYNC_VIEW; }
  getDisplayText(): string { return "Sync activity"; }
  getIcon(): string { return "refresh-cw"; }

  async onOpen(): Promise<void> {
    this.draw();
    this.registerInterval(window.setInterval(() => this.els?.speed.setText(this.speed()), 1000)); // the Telegram wait counts down
  }

  private build(): NonNullable<SyncView["els"]> {
    const el = this.contentEl;
    el.empty();
    el.addClass("tgsync-pane");
    const parts = {
      head: el.createEl("h4"),
      said: el.createDiv({ cls: "tgsync-sr", attr: { role: "status" } }), // read out politely: state changes only, not each file
      status: el.createDiv({ cls: "tgsync-status" }),
      bar: el.createEl("progress", { attr: { "aria-label": "Sync progress" } }),
      path: el.createDiv({ cls: "tgsync-now" }),
      speed: el.createDiv({ cls: "tgsync-speed" }),
      buttons: el.createDiv({ cls: "tgsync-buttons" }),
      logBox: el.createDiv(),
    };
    const bar = parts.logBox.createDiv({ cls: "tgsync-log-filters" });
    const filters = Object.keys(FILTERS).map((name) => {
      const b = bar.createEl("button", { text: name });
      b.onClickEvent(() => { this.filter = name; this.drawLog(); });
      return b;
    });
    const search = parts.logBox.createEl("input", { type: "search", placeholder: "Search", cls: "tgsync-log-search", attr: { "aria-label": "Search the log" } });
    search.addEventListener("input", () => this.drawLog());
    return this.els = { ...parts, filters, search, log: parts.logBox.createDiv({ cls: "tgsync-log" }) };
  }

  /** What each sync did, newest first, as the filter and the search box say. */
  private drawLog(): void {
    const all = this.plugin.activity, e = this.els!, q = e.search.value.trim().toLowerCase();
    const key = [all.length, all.at(-1)?.[0], this.filter, q].join();
    if (key === this.logged) return;
    this.logged = key;
    e.logBox.toggle(all.length > 0);
    Object.keys(FILTERS).forEach((name, i) => {
      e.filters[i].toggleClass("is-active", name === this.filter);
      e.filters[i].setAttr("aria-pressed", String(name === this.filter));
    });
    e.log.empty();
    for (const [t, text] of [...all].reverse()) {
      if (!FILTERS[this.filter](text) || (q && !text.toLowerCase().includes(q))) continue;
      e.log.createDiv({ text: `${when(t)}  ${text}`, cls: text.startsWith("Problem") ? "tgsync-problem" : undefined });
    }
  }

  /** Show what is now (the plugin calls this at each file and each change of state). */
  draw(): void {
    const p = this.plugin, now = p.progressNow, e = this.els ?? this.build();
    e.head.setText(now ? `${now.verb} ${now.done} / ${now.total} files` : STATUS_TEXT[p.state]);
    if (this.told !== STATUS_TEXT[p.state]) e.said.setText(this.told = STATUS_TEXT[p.state]);
    const more = statusMore(p); // the rest of the settings' status line
    e.status.setText(more);
    e.status.toggle(!!more);
    e.bar.toggle(!!now);
    e.path.toggle(!!now);
    if (now) { e.bar.max = now.total; e.bar.value = now.done; e.path.setText(now.path); }
    e.speed.setText(this.speed());
    const fast = !p.paused && !!p.running && !p.pace().fast, again = !p.paused && !p.running;
    const shape = [p.paused, fast, again, again && failed(p)].join();
    if (shape !== this.drawn) { // the same buttons stay (and keep focus)
      this.drawn = shape;
      const doc = e.buttons.doc, had = e.buttons.contains(doc.activeElement) ? doc.activeElement?.textContent : null;
      e.buttons.empty();
      if (p.paused) new ButtonComponent(e.buttons).setButtonText("Resume").setCta().onClick(() => p.resume());
      else {
        new ButtonComponent(e.buttons).setButtonText("Pause").onClick(() => p.pause());
        if (fast) new ButtonComponent(e.buttons).setButtonText("Speed up").onClick(() => p.goFast());
        if (again) new ButtonComponent(e.buttons).setButtonText(failed(p) ? "Try again" : "Sync now").onClick(() => void p.sync(true));
      }
      if (had != null) { // focus was on a button that just went: same button if still there, else the first
        const bs = Array.from(e.buttons.querySelectorAll("button"));
        (bs.find((b) => b.textContent === had) ?? bs[0])?.focus();
      }
    }
    this.drawLog();
  }

  /** One line: how fast, and why. */
  private speed(): string {
    const p = this.plugin, pace = p.pace(), f = pace.now(), wait = Math.ceil((pace.until - Date.now()) / 1000);
    const how = p.paused ? "Paused."
      : pace.fast ? "Sped up until this sync ends."
      : f > 1 ? `${Math.round(f * 10) / 10}x slower: Telegram asked to slow down.`
      : "Normal speed.";
    return how + (wait > 0 ? ` Telegram wait: ${wait} s.` : "");
  }
}
