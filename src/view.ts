// SPDX-License-Identifier: AGPL-3.0-or-later
// The Sync activity pane (right sidebar): what syncs now, how far it is, how fast, and Pause / Speed up.
import { ButtonComponent, ItemView, type WorkspaceLeaf } from "obsidian";
import type TgsyncPlugin from "./main.ts";
import { LogModal, STATUS_TEXT, failed, statusMore } from "./ui.ts";

export const SYNC_VIEW = "tgsync-activity";

export class SyncView extends ItemView {
  /** The pane's parts, made once: updated in place, so a focused button stays focused while files move. */
  private els: Record<"head" | "said" | "status" | "path" | "speed" | "buttons" | "why" | "logHead" | "log", HTMLElement> & { bar: HTMLProgressElement } | null = null;
  /** Which buttons are drawn, and what was last said to screen readers (each said once). */
  private drawn = "";
  private told = "";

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
    return this.els = {
      head: el.createEl("h4"),
      said: el.createDiv({ cls: "tgsync-sr", attr: { role: "status" } }), // read out politely: state changes only, not each file
      status: el.createDiv({ cls: "tgsync-status" }),
      bar: el.createEl("progress", { attr: { "aria-label": "Sync progress" } }),
      path: el.createDiv({ cls: "tgsync-now" }),
      speed: el.createDiv({ cls: "tgsync-speed" }),
      buttons: el.createDiv({ cls: "tgsync-buttons" }),
      why: el.createDiv({ cls: "tgsync-speed" }),
      logHead: el.createEl("h6", { text: "Last synced" }),
      log: el.createDiv({ cls: "tgsync-log" }),
    };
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
      new ButtonComponent(e.buttons).setButtonText("Sync log").onClick(() => new LogModal(this.app, p).open());
      if (had != null) { // focus was on a button that just went: same button if still there, else the first
        const bs = Array.from(e.buttons.querySelectorAll("button"));
        (bs.find((b) => b.textContent === had) ?? bs[0])?.focus();
      }
    }
    e.why.setText(fast ? "Speed up: ignores tgsync's slow-down until this sync ends. If Telegram is still strict, it makes this account wait longer." : "");
    e.why.toggle(fast);
    const done = p.activity.slice(-50).reverse(); // the Sync log's last lines: what each sync really did
    e.logHead.toggle(done.length > 0);
    e.log.empty();
    for (const [t, text] of done) e.log.createDiv({ text: `${new Date(t).toLocaleTimeString()}  ${text}`, cls: text.startsWith("Problem") ? "tgsync-problem" : undefined });
  }

  /** One line: how fast, and why. */
  private speed(): string {
    const p = this.plugin, pace = p.pace(), f = pace.now(), wait = Math.ceil((pace.until - Date.now()) / 1000);
    const how = p.paused ? "Paused: nothing moves until you resume."
      : pace.fast ? "Sped up until this sync ends."
      : f > 1 ? `Automatic: ${Math.round(f * 10) / 10}x slower, because Telegram asked this account to slow down.`
      : "Automatic: normal speed.";
    return how + (wait > 0 ? ` Telegram makes this account wait ${wait} s more; nothing can skip that.` : "");
  }
}
