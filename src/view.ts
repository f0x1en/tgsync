// SPDX-License-Identifier: AGPL-3.0-or-later
// The Sync activity pane (right sidebar): what syncs now, how far it is, how fast, and Pause / Fast.
import { ButtonComponent, ItemView, type WorkspaceLeaf } from "obsidian";
import type TgsyncPlugin from "./main.ts";
import { LogModal, STATUS_TEXT, failed, statusMore } from "./ui.ts";

export const SYNC_VIEW = "tgsync-activity";

export class SyncView extends ItemView {
  private speedEl!: HTMLElement;

  constructor(leaf: WorkspaceLeaf, private plugin: TgsyncPlugin) { super(leaf); }

  getViewType(): string { return SYNC_VIEW; }
  getDisplayText(): string { return "Sync activity"; }
  getIcon(): string { return "refresh-cw"; }

  async onOpen(): Promise<void> {
    this.draw();
    this.registerInterval(window.setInterval(() => this.speedEl?.setText(this.speed()), 1000)); // the Telegram wait counts down
  }

  /** Redraw all (the plugin calls this at each file and each change of state). */
  draw(): void {
    const p = this.plugin, now = p.progressNow, el = this.contentEl;
    el.empty();
    el.addClass("tgsync-pane");
    el.createEl("h4", { text: now ? `${now.verb} ${now.done} / ${now.total} files` : STATUS_TEXT[p.state] });
    const more = statusMore(p); // the rest of the settings' status line
    if (more) el.createDiv({ text: more, cls: "tgsync-status" });
    if (now) {
      el.createEl("progress", { attr: { max: String(now.total), value: String(now.done) } });
      el.createDiv({ text: now.path, cls: "tgsync-now" });
    }
    this.speedEl = el.createDiv({ text: this.speed(), cls: "tgsync-speed" });
    const buttons = el.createDiv({ cls: "tgsync-buttons" });
    if (p.paused) new ButtonComponent(buttons).setButtonText("Resume").setCta().onClick(() => p.resume());
    else {
      new ButtonComponent(buttons).setButtonText("Pause").onClick(() => p.pause());
      if (p.running && !p.pace().fast) new ButtonComponent(buttons).setButtonText("Fast").setTooltip("Ignore tgsync's slow-down until this sync ends. If Telegram is still strict, it makes the account wait longer.").onClick(() => p.goFast());
      if (!p.running) new ButtonComponent(buttons).setButtonText(failed(p) ? "Try again" : "Sync now").onClick(() => void p.sync(true));
    }
    new ButtonComponent(buttons).setButtonText("Sync log").onClick(() => new LogModal(this.app, p).open());
    const done = p.activity.slice(-50).reverse(); // the Sync log's last lines: what each sync really did
    if (done.length) {
      el.createEl("h6", { text: "Last synced" });
      const list = el.createDiv({ cls: "tgsync-log" });
      for (const [t, text] of done) list.createDiv({ text: `${new Date(t).toLocaleTimeString()}  ${text}`, cls: text.startsWith("Problem") ? "tgsync-problem" : undefined });
    }
  }

  /** One line: how fast, and why. */
  private speed(): string {
    const p = this.plugin, pace = p.pace(), f = pace.now(), wait = Math.ceil((pace.until - Date.now()) / 1000);
    const how = p.paused ? "Paused: nothing moves until you resume."
      : pace.fast ? "Fast until this sync ends."
      : f > 1 ? `Automatic: ${Math.round(f * 10) / 10}x slower, because Telegram asked this account to slow down.`
      : "Automatic: normal speed.";
    return how + (wait > 0 ? ` Telegram makes this account wait ${wait} s more; nothing can skip that.` : "");
  }
}
