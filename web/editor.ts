// SPDX-License-Identifier: AGPL-3.0-or-later
// The note editor (CodeMirror 6) with live preview, as in Obsidian: Markdown is styled while you type and
// its marks (#, **, [[ ]], ![](…)) hide on every line except the one with the cursor. Pictures show inline,
// [[links]] open on click, task checkboxes tick. Each line takes its own direction (Persian and English).
import { EditorSelection, EditorState, type Extension, StateField, Transaction, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType, drawSelection, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyField, historyKeymap, indentWithTab } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { markdown, markdownKeymap, markdownLanguage } from "@codemirror/lang-markdown";
import { tags as t } from "@lezer/highlight";
import { Vim, vim } from "@replit/codemirror-vim";

export interface EditorHooks {
  /** Typing changed the text. */
  change(text: string): void;
  /** A picture's address as written in the note (`wiki`: from ![[…]]) -> a URL to show, or null if missing. */
  image(target: string, wiki: boolean): Promise<string | null>;
  /** A clicked [[link]] or a link to a vault file. */
  open(target: string): void;
  /** Markdown -> safe HTML (the reading view's renderer), for tables. */
  render(markdown: string): HTMLElement;
  /** Pasted or dropped files: store them in the vault -> the text to insert (![[name.png]] …). */
  attach(files: File[]): Promise<string>;
  /** Vim's :w — write the note now. */
  save(): void;
  /** Ctrl+Z, vim u: undo typing, then go back through the file's uploaded versions. */
  undo(): boolean;
  /** Ctrl+Shift+Z, Ctrl+Y, vim Ctrl+R: the other way. */
  redo(): boolean;
}

/** `saved`: an earlier state.toJSON (with its undo history) of this note, used if its text still matches. */
/** `readOnly`: a viewer's note: it can be read and copied, not changed. */
export interface EditorOptions { vim: boolean; saved?: { doc: string }; readOnly?: boolean }

/** Which hooks belong to which editor, for Vim's :w (Vim commands are global). */
const hooksOf = new WeakMap<EditorView, EditorHooks>();
Vim.defineEx("write", "w", (cm: { cm6: EditorView }) => hooksOf.get(cm.cm6)?.save());
// shortcut: one step per key, a count (3u) is not repeated; repeat in the hooks if anyone misses it
// undo puts back a selection (the deleted line); vim would take it for visual mode, so keep only a cursor, as vim's u does
const cursorOnly = (v: EditorView) => { const r = v.state.selection.main; if (!r.empty) v.dispatch({ selection: { anchor: r.from } }); };
Vim.defineAction("tgUndo", (cm: { cm6: EditorView }) => { hooksOf.get(cm.cm6)?.undo(); cursorOnly(cm.cm6); });
Vim.defineAction("tgRedo", (cm: { cm6: EditorView }) => { hooksOf.get(cm.cm6)?.redo(); cursorOnly(cm.cm6); });
Vim.mapCommand("u", "action", "tgUndo", {}, { context: "normal" });
Vim.mapCommand("<C-r>", "action", "tgRedo", {}, { context: "normal" });

/** Each editor's extensions, to start it over on other text (an older version) with no undo history. */
const extsOf = new WeakMap<EditorView, Extension[]>();

/** Drag-and-drop type of a vault path dragged from the file list (as in app.ts). */
const DRAG = "application/x-tgsync-path";

/** `text` with line breaks added so it sits on lines of its own at `from`..`to` (a picture mid-line would
 *  break a heading or a list item). */
function ownLines(view: EditorView, from: number, to: number, text: string): string {
  const a = view.state.doc.lineAt(from), b = view.state.doc.lineAt(to);
  return (from > a.from ? "\n" : "") + text + (to < b.to ? "\n" : "");
}

/** The link Obsidian writes for a vault file: pictures embed, notes link by name. */
function linkTo(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return IMG.test(base) ? `![[${base}]]` : `[[${base.replace(/\.md$/i, "")}]]`;
}

const IMG = /\.(png|jpe?g|gif|bmp|svg|webp|avif)$/i;
const WIKI = /(!?)\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g;

class ImageWidget extends WidgetType {
  constructor(readonly target: string, readonly wiki: boolean, readonly width: number | null, readonly hooks: EditorHooks) { super(); }
  eq(o: ImageWidget) { return o.target === this.target && o.wiki === this.wiki && o.width === this.width; }
  toDOM() {
    const box = document.createElement("span");
    box.className = "cm-picture";
    const img = document.createElement("img");
    img.alt = this.target;
    if (this.width) img.width = this.width;
    box.append(img);
    void this.hooks.image(this.target, this.wiki).then((url) => {
      if (url) img.src = url;
      else { box.textContent = `Missing picture: ${this.target}`; box.classList.add("missing"); }
    });
    return box;
  }
  ignoreEvent() { return false; }
}

class CheckWidget extends WidgetType {
  constructor(readonly on: boolean) { super(); }
  eq(o: CheckWidget) { return o.on === this.on; }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.on;
    box.className = "cm-task";
    box.setAttribute("aria-label", this.on ? "Done" : "Not done");
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const at = view.posAtDOM(box);
      view.dispatch({ changes: { from: at, to: at + 3, insert: this.on ? "[ ]" : "[x]" } });
    });
    return box;
  }
  ignoreEvent() { return true; }
}

/** A Markdown table, drawn as the reading view draws it; a click puts the cursor in its text. */
class TableWidget extends WidgetType {
  constructor(readonly source: string, readonly hooks: EditorHooks) { super(); }
  eq(o: TableWidget) { return o.source === this.source; }
  toDOM(view: EditorView) {
    const box = document.createElement("div");
    box.className = "cm-table";
    box.append(this.hooks.render(this.source));
    box.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("a")) return;
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(box) } });
      view.focus();
    });
    return box;
  }
  ignoreEvent() { return true; }
}

/** Tables span lines, which only a state field may replace: drawn unless the cursor is inside. */
function tables(hooks: EditorHooks) {
  const make = (state: EditorState): DecorationSet => {
    const out: Range<Decoration>[] = [];
    const sel = state.selection.main;
    syntaxTree(state).iterate({
      enter: (n) => {
        if (n.name !== "Table") return;
        if (!(sel.to < n.from || sel.from > n.to)) return false;
        out.push(Decoration.replace({ widget: new TableWidget(state.sliceDoc(n.from, n.to), hooks), block: true }).range(n.from, n.to));
        return false;
      },
    });
    return Decoration.set(out, true);
  };
  return StateField.define<DecorationSet>({
    create: make,
    update: (deco, tr) => (tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? make(tr.state) : deco),
    provide: (f) => EditorView.decorations.from(f),
  });
}

class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() { const s = document.createElement("span"); s.className = "cm-bullet"; s.textContent = "•"; return s; }
}

const hide = Decoration.replace({});
const lineDir = Decoration.line({ attributes: { dir: "auto" } });
const mark = (cls: string, attrs?: Record<string, string>) => Decoration.mark({ class: cls, attributes: attrs });

function build(view: EditorView, hooks: EditorHooks): DecorationSet {
  const { state } = view;
  const active = new Set<number>(); // lines with the cursor or a selection: shown as plain Markdown
  if (view.hasFocus) for (const r of state.selection.ranges) {
    for (let l = state.doc.lineAt(r.from).number; l <= state.doc.lineAt(r.to).number; l++) active.add(l);
  }
  const on = (pos: number) => active.has(state.doc.lineAt(pos).number);
  const out: Range<Decoration>[] = [];
  const hidden: [number, number][] = [];
  const replace = (from: number, to: number, deco: Decoration = hide) => {
    if (from >= to || hidden.some(([a, b]) => from < b && to > a)) return;
    hidden.push([from, to]);
    out.push(deco.range(from, to));
  };
  const code = new Set<number>(); // lines inside fenced code: no live preview there

  for (const { from, to } of view.visibleRanges) {
    for (let p = from; p <= to;) { const l = state.doc.lineAt(p); out.push(lineDir.range(l.from)); p = l.to + 1; }
    syntaxTree(state).iterate({
      from, to,
      enter: (n) => {
        const name = n.name;
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) { out.push(Decoration.line({ class: `cm-h cm-h${heading[1]}` }).range(state.doc.lineAt(n.from).from)); return; }
        if (name === "FencedCode") {
          for (let p = n.from; p <= n.to;) { const l = state.doc.lineAt(p); code.add(l.number); out.push(Decoration.line({ class: "cm-codeblock" }).range(l.from)); p = l.to + 1; }
          return false;
        }
        if (name === "Blockquote") { for (let p = n.from; p <= n.to;) { const l = state.doc.lineAt(p); out.push(Decoration.line({ class: "cm-quote" }).range(l.from)); p = l.to + 1; } return; }
        if (name === "HorizontalRule") { out.push(Decoration.line({ class: "cm-hr" }).range(state.doc.lineAt(n.from).from)); if (!on(n.from)) replace(n.from, n.to); return; }
        if (name === "Emphasis") out.push(mark("cm-em").range(n.from, n.to));
        if (name === "StrongEmphasis") out.push(mark("cm-strong").range(n.from, n.to));
        if (name === "Strikethrough") out.push(mark("cm-strike").range(n.from, n.to));
        if (name === "InlineCode") out.push(mark("cm-inline-code").range(n.from, n.to));
        if (on(n.from)) return;
        if (name === "HeaderMark") replace(n.from, Math.min(n.to + 1, state.doc.lineAt(n.from).to));
        else if (name === "EmphasisMark" || name === "StrikethroughMark" || name === "QuoteMark") replace(n.from, name === "QuoteMark" && state.sliceDoc(n.to, n.to + 1) === " " ? n.to + 1 : n.to);
        else if (name === "CodeMark" && n.node.parent?.name === "InlineCode") replace(n.from, n.to);
        else if (name === "ListMark" && /^[-*+]$/.test(state.sliceDoc(n.from, n.to)) && !/^\s*\[[ xX]\]/.test(state.sliceDoc(n.to + 1, n.to + 5))) replace(n.from, n.to, Decoration.replace({ widget: new BulletWidget() }));
        else if (name === "TaskMarker") {
          const listMark = n.node.parent?.parent?.getChild("ListMark");
          if (listMark) replace(listMark.from, n.from - 1);
          replace(n.from, n.to, Decoration.replace({ widget: new CheckWidget(/x/i.test(state.sliceDoc(n.from, n.to))) }));
        } else if (name === "Image") {
          const url = n.node.getChild("URL");
          if (!url) return;
          const alt = state.sliceDoc(n.from + 2, state.sliceDoc(n.from, n.to).indexOf("]") + n.from);
          const w = /\|(\d+)(?:x\d+)?$/.exec(alt)?.[1];
          replace(n.from, n.to, Decoration.replace({ widget: new ImageWidget(state.sliceDoc(url.from, url.to).replace(/^<|>$/g, ""), false, w ? Number(w) : null, hooks) }));
          return false;
        } else if (name === "Link") {
          const marks = n.node.getChildren("LinkMark");
          const url = n.node.getChild("URL");
          if (marks.length < 2 || !url) return;
          const href = state.sliceDoc(url.from, url.to).replace(/^<|>$/g, "");
          out.push(mark("cm-link", { "data-href": href }).range(marks[0].to, marks[1].from));
          replace(marks[0].from, marks[0].to);
          replace(marks[1].from, n.to);
          return false;
        }
        return;
      },
    });
    // [[links]] and ![[pictures]]: Obsidian's own syntax, outside the Markdown grammar
    for (let p = from; p <= to;) {
      const l = state.doc.lineAt(p);
      p = l.to + 1;
      if (code.has(l.number)) continue;
      for (const m of l.text.matchAll(WIKI)) {
        const a = l.from + m.index!, b = a + m[0].length;
        const [, bang, target, opt] = m;
        if (bang && IMG.test(target.trim())) {
          const w = /^\s*(\d+)(?:x\d+)?\s*$/.exec(opt ?? "")?.[1];
          const widget = new ImageWidget(target.trim(), true, w ? Number(w) : null, hooks);
          if (active.has(l.number)) out.push(Decoration.widget({ widget, side: 1 }).range(b));
          else replace(a, b, Decoration.replace({ widget }));
          continue;
        }
        if (active.has(l.number)) { out.push(mark("cm-wikilink raw").range(a, b)); continue; }
        const shown = opt !== undefined ? b - 2 - opt.length : a + 2 + bang.length + target.length;
        replace(a, opt !== undefined ? shown : a + 2 + bang.length);
        out.push(mark("cm-wikilink", { "data-target": target.trim() }).range(opt !== undefined ? shown : a + 2 + bang.length, b - 2));
        replace(b - 2, b);
      }
    }
  }
  return Decoration.set(out, true);
}

const highlight = HighlightStyle.define([
  { tag: t.heading, fontWeight: "750" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.monospace], fontFamily: "var(--mono)", fontSize: ".92em" },
  { tag: [t.link, t.url], color: "var(--accent)" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--muted)" },
  { tag: t.quote, color: "var(--muted)" },
]);

/** Wrap the selection in `m` (Ctrl+B: **, Ctrl+I: *), or unwrap it if already wrapped. */
const wrap = (m: string) => (view: EditorView) => {
  view.dispatch(view.state.changeByRange((r) => {
    const s = view.state.sliceDoc(r.from - m.length, r.to + m.length);
    if (s.startsWith(m) && s.endsWith(m) && s.length >= 2 * m.length) {
      return { changes: [{ from: r.from - m.length, to: r.from }, { from: r.to, to: r.to + m.length }], range: EditorSelection.range(r.from - m.length, r.to - m.length) };
    }
    return { changes: [{ from: r.from, insert: m }, { from: r.to, insert: m }], range: EditorSelection.range(r.from + m.length, r.to + m.length) };
  }));
  return true;
};

export function createEditor(parent: HTMLElement, text: string, hooks: EditorHooks, opts: EditorOptions = { vim: false }): EditorView {
  const live = ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    constructor(view: EditorView) { this.decorations = build(view, hooks); }
    update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged) this.decorations = build(u.view, hooks); }
  }, { decorations: (v) => v.decorations });

  const extensions: Extension[] = [
    opts.vim ? vim({ status: true }) : [], // first, so its keys come before the others
    // read-only: no typing, and no change from a checkbox, paste, drop or key either; only a sync's new text
    // (replaceText, kept out of the undo history) comes in
    opts.readOnly ? [EditorState.readOnly.of(true),
      EditorState.transactionFilter.of((tr) => (tr.docChanged && tr.annotation(Transaction.addToHistory) !== false ? [] : tr))] : [],
    // the editor's own base styles come in a <style> tag; index.html's CSP lets that one in by this nonce.
    // Notes cannot carry it: their HTML keeps only an allow-list of attributes.
    EditorView.cspNonce.of("tgsync-editor"),
    history({ minDepth: Infinity }), drawSelection(), EditorView.lineWrapping, EditorView.perLineTextDirection.of(true),
    markdown({ base: markdownLanguage }), syntaxHighlighting(highlight), live, tables(hooks),
    placeholder("Start writing…"),
    keymap.of([{ key: "Mod-s", run: () => { hooks.save(); return true; } }, { key: "Mod-z", run: () => hooks.undo(), preventDefault: true },
      { key: "Mod-Shift-z", run: () => hooks.redo(), preventDefault: true }, { key: "Mod-y", run: () => hooks.redo(), preventDefault: true }, { key: "Mod-b", run: wrap("**") }, { key: "Mod-i", run: wrap("*") }, ...markdownKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
    EditorView.contentAttributes.of({ spellcheck: "true", "aria-label": "Note text" }),
    EditorView.updateListener.of((u) => { if (u.docChanged) hooks.change(u.state.doc.toString()); }),
    EditorView.domEventHandlers({
      paste: (e, view) => {
        const files = [...(e.clipboardData?.files ?? [])];
        if (!files.length) return false;
        e.preventDefault();
        void hooks.attach(files).then((text) => {
          const { from, to } = view.state.selection.main;
          if (text) view.dispatch(view.state.replaceSelection(ownLines(view, from, to, text)));
        });
        return true;
      },
      dragover: (e) => {
        if (!e.dataTransfer?.types.some((x) => x === DRAG || x === "Files")) return false;
        e.preventDefault();
        return true;
      },
      drop: (e, view) => {
        const dt = e.dataTransfer;
        const from = dt?.getData(DRAG);
        const files = [...(dt?.files ?? [])];
        if (!from && !files.length) return false;
        e.preventDefault();
        const at = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
        const put = (text: string) => { if (text) view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length } }); view.focus(); };
        if (from) put(linkTo(from)); // a file dragged from the list: a link to it, as in Obsidian
        else void hooks.attach(files).then((text) => put(text && ownLines(view, at, at, text)));
        return true;
      },
      mousedown: (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>(".cm-wikilink:not(.raw), .cm-link");
        if (!el || e.shiftKey || e.button !== 0) return false;
        e.preventDefault();
        const href = el.dataset.href, target = el.dataset.target;
        if (target) hooks.open(target);
        else if (href && /^(https?:|mailto:)/i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
        else if (href) { try { hooks.open(decodeURIComponent(href)); } catch { hooks.open(href); } }
        return true;
      },
    }),
  ];
  const json = opts.saved?.doc === text ? opts.saved : null; // its history only fits the same text
  const view = new EditorView({ parent, state: json ? EditorState.fromJSON(json, { extensions }, { history: historyField }) : EditorState.create({ doc: text, extensions }) });
  hooksOf.set(view, hooks);
  extsOf.set(view, extensions);
  return view;
}

/** Show `text` (an older version) as a fresh start: no undo history, so Ctrl+Z steps on through versions. */
export function freshState(view: EditorView, text: string): void {
  view.setState(EditorState.create({ doc: text, extensions: extsOf.get(view), selection: { anchor: Math.min(view.state.selection.main.head, text.length) } }));
}

/** The state to give back as EditorOptions.saved when the note opens again. */
export const savedState = (state: EditorState) => state.toJSON({ history: historyField }) as { doc: string };

/** The formatting bar (phones): bold, a list or checkbox line (again: off), a [[link]]. */
export function format(view: EditorView, kind: "bold" | "list" | "task" | "link"): void {
  if (kind === "bold") wrap("**")(view);
  else if (kind === "link") view.dispatch(view.state.changeByRange((r) => ({ changes: [{ from: r.from, insert: "[[" }, { from: r.to, insert: "]]" }], range: EditorSelection.range(r.from + 2, r.to + 2) })));
  else {
    const mark = kind === "list" ? "- " : "- [ ] ", doc = view.state.doc, lines = new Set<number>();
    for (const r of view.state.selection.ranges) for (let n = doc.lineAt(r.from).number; n <= doc.lineAt(r.to).number; n++) lines.add(n);
    view.dispatch({ changes: [...lines].map((n) => { const l = doc.line(n); return l.text.startsWith(mark) ? { from: l.from, to: l.from + mark.length } : { from: l.from, insert: mark }; }) });
  }
  view.focus();
}

/** Pictures picked from the formatting bar: saved like pasted ones, linked at the cursor. */
export async function attachFiles(view: EditorView, files: File[]): Promise<void> {
  const text = await hooksOf.get(view)!.attach(files);
  const { from, to } = view.state.selection.main;
  if (text) view.dispatch(view.state.replaceSelection(ownLines(view, from, to, text)));
  view.focus();
}

/** Put new text in from a sync, keeping the cursor where it was (clamped). */
export function replaceText(view: EditorView, text: string): void {
  const old = view.state.doc.toString();
  let a = 0, b = 0; // change only the middle that differs, so the undo history of the rest still fits
  while (a < old.length && a < text.length && old[a] === text[a]) a++;
  while (b < old.length - a && b < text.length - a && old[old.length - 1 - b] === text[text.length - 1 - b]) b++;
  // no selection given: CodeMirror moves the cursor with the text around it (a change above it shifts it)
  view.dispatch({ changes: { from: a, to: old.length - b, insert: text.slice(a, text.length - b) },
    annotations: Transaction.addToHistory.of(false) }); // a sync, not typing: Ctrl+Z must not take a friend's change out
}
