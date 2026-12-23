// SPDX-License-Identifier: AGPL-3.0-or-later
// Just enough of the `obsidian` module to load the plugin in Node and watch what it does.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
export const notices: string[] = [];
/** What a click on the notice does, by its text. */
export const noticeClicks = new Map<string, () => void>();
export class Notice {
  constructor(private msg: string) { notices.push(msg); } hide() {}
  messageEl = { addEventListener: (_ev: string, f: () => void) => { noticeClicks.set(this.msg, f); } };
}
export const Platform = { isMobile: false };
export class FileSystemAdapter {
  constructor(private base: string) {} getBasePath() { return this.base; }
  async exists(p: string) { return existsSync(join(this.base, p)); }
  async read(p: string) { return readFileSync(join(this.base, p), "utf8"); }
  async list(dir: string) { // Obsidian's: paths from the vault's top
    const es = readdirSync(join(this.base, dir), { withFileTypes: true }), at = (n: string) => (dir === "/" || !dir ? n : `${dir}/${n}`);
    return { folders: es.filter((e) => e.isDirectory()).map((e) => at(e.name)), files: es.filter((e) => e.isFile()).map((e) => at(e.name)) };
  }
}
export class MarkdownView { saved = 0; async save() { this.saved++; } }
export class TFile { constructor(public path: string) {} }
class El {
  text = ""; id = ""; classes: string[] = []; kids: El[] = []; hidden = false;
  toggle(show: boolean) { this.hidden = !show; }
  setText(t: string) { this.text = t; }
  setAttr(_k: string, _v: string) {}
  removeAttribute(_k: string) {}
  addClass(c: string) { this.classes.push(c); }
  removeClass(c: string) { this.classes = this.classes.filter((x) => x !== c); }
  click() { this.clicked?.({}); }
  clicked?: (e: unknown) => void;
  onClickEvent(f: (e: unknown) => void) { this.clicked = f; }
  value = ""; children: El[] = []; toggleClass() {} listeners: Record<string, () => void> = {};
  addEventListener(ev: string, f: () => void) { this.listeners[ev] = f; }
  empty() { this.kids = []; }
  createEl(_tag?: string, o?: { text?: string; cls?: string }) { const e = new El(); e.text = o?.text ?? ""; if (o?.cls) e.classes.push(o.cls); this.kids.push(e); return e; }
  createDiv(o?: { text?: string; cls?: string }) { return this.createEl("div", o); }
  doc = { activeElement: null };
  contains() { return false; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
}
export class Plugin {
  bars: El[] = []; commands: { id: string; callback: () => unknown }[] = [];
  private data: unknown = null;
  constructor(public app: any) {}
  addStatusBarItem() { const e = new El(); this.bars.push(e); return e; }
  addRibbonIcon() {}
  addCommand(c: { id: string; callback: () => unknown }) { this.commands.push(c); }
  addSettingTab() {}
  registerEvent() {}
  registerView() {}
  registerObsidianProtocolHandler() {}
  dom: Record<string, () => void> = {};
  registerDomEvent(_el: unknown, ev: string, f: () => void) { this.dom[ev] = f; }
  registerInterval(n: number) { return n; }
  async loadData() { return this.data; }
  async saveData(d: unknown) { this.data = d; }
}
export class PluginSettingTab { containerEl = new El(); constructor(public app: any, public plugin: any) {} update() {} hide() {} }
export class TextComponent { value = ""; inputEl: any = { type: "", listeners: {}, setAttr() {}, addEventListener(ev: string, f: () => void) { this.listeners[ev] = f; } }; change = (_v: string) => {};
  setPlaceholder() { return this; } setValue(v: string) { this.value = v; return this; } onChange(f: (v: string) => unknown) { this.change = (v) => { this.value = v; f(v); }; return this; } }
export class Setting {
  nameEl = new El(); controlEl = new El(); settingEl = new El(); texts: TextComponent[] = [];
  constructor(el?: unknown) { if (el instanceof El) el.kids.push(this.controlEl); }
  setName(t: string) { this.nameEl.setText(t); return this; } setDesc() { return this; }
  addToggle(f?: (t: any) => unknown) { const e: any = this.controlEl.createEl("div", { cls: "toggle" }); const t: any = { toggleEl: { querySelector: () => null, setAttribute: (k: string, v: string) => { e[k] = v; } }, setTooltip: () => t, setValue: (v: boolean) => { e.value = v; return t; }, onChange: (g: (v: boolean) => unknown) => { e.change = (v: boolean) => { e.value = v; return g(v); }; return t; } }; f?.(t); return this; }
  addText(f?: (t: TextComponent) => unknown) { const t = new TextComponent(); this.texts.push(t); f?.(t); return this; }
  addButton(f?: (b: ButtonComponent) => unknown) { f?.(new ButtonComponent(this.controlEl)); return this; }
  addDropdown(f?: (d: any) => unknown) { const e: any = this.controlEl.createEl("select", { cls: "dropdown" }); e.options = []; const d: any = { selectEl: { setAttr() {}, empty: () => { e.options = []; } }, addOption: (v: string, t: string) => { e.options.push([v, t]); return d; }, setValue: (v: string) => { e.value = v; return d; }, onChange: (g: (v: string) => unknown) => { e.change = (v: string) => { e.value = v; return g(v); }; return d; } }; f?.(d); return this; }
  addExtraButton(f?: (b: any) => unknown) { const e: any = this.controlEl.createEl("div", { cls: "extra" }); const b: any = { extraSettingsEl: { setAttr() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) }, setIcon: () => b, setTooltip: () => b, onClick: (g: () => unknown) => { e.click = g; return b; } }; f?.(b); return this; }
}
/** Open windows, newest last; close() takes one off. */
export const menus: Menu[] = [];
export class MenuItem { title = ""; f = () => {}; setTitle(t: string) { this.title = t; return this; } setIcon() { return this; } onClick(f: () => void) { this.f = f; return this; } }
export class Menu { items: MenuItem[] = []; addItem(f: (i: MenuItem) => void) { const i = new MenuItem(); f(i); this.items.push(i); return this; } showAtMouseEvent() { menus.push(this); } showAtPosition() { menus.push(this); } }
export const modals: Modal[] = [];
export class Modal { titleEl = new El(); contentEl = new El(); modalEl = new El(); constructor(public app: any) {} open() { modals.push(this); } close() { modals.splice(modals.indexOf(this), 1); this.onClose(); } onClose() {} }
export class FuzzySuggestModal extends Modal { setPlaceholder() {} }
export class ButtonComponent { buttonEl = { isConnected: false, focus() {}, addClass() {}, removeClass() {}, doc: { activeElement: null, body: {} } }; constructor(private el?: El) {} setButtonText(t: string) { const e: any = this.el?.createEl("button", { text: t, cls: "button" }); if (e && this.f) e.click = this.f; return this; } private f?: () => unknown; setCta() { return this; } setTooltip() { return this; } setDestructive() { return this; } disabled = false; setDisabled(d: boolean) { this.disabled = d; return this; }
  onClick(f: () => unknown) { this.f = f; const e = this.el?.kids.at(-1); if (e) (e as any).click = f; return this; } }
export class ItemView { contentEl = new El(); constructor(public leaf: unknown) {} registerInterval(n: number) { return n; } }
export type WorkspaceLeaf = any;
export type App = any;
