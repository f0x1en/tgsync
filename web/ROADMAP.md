# tgsync web roadmap

Goal: a notes app in the browser that feels like Obsidian, only simpler, and works as well on a phone
as on a computer. Vaults sync through Telegram and stay compatible with the Obsidian plugin.

Work top to bottom. An item is done only when its check passes in Firefox (desktop and phone width),
`npm run web-test` passes, and the screenshots were looked at.

## Done when all of these are ticked

- [x] 0. Checks in the repo: `web/e2e.mjs` (headless Firefox, demo mode): two people, start, invite, join, let in,
      both edit one note, move a file, pictures render; saves screenshots (desktop + phone, light + dark).
- [ ] 1. Live preview editor (CodeMirror 6): Markdown styled while typing, pictures shown inline, [[links]]
      clickable, checkboxes tickable, RTL lines right-to-left. Reading view stays.
- [ ] 2. Paste or drop a picture into a note: saved next to the note (or the vault's attachment folder),
      `![[name.png]]` inserted.
- [ ] 3. Quick switcher (Ctrl+O, and a search button on phones): jump to any note by typing part of its name;
      Enter on no match makes the note.
- [ ] 4. Moving or renaming a note rewrites `[[links]]` and `![](paths)` that point to it, as Obsidian does.
- [ ] 5. Backlinks: under a note, the notes that link to it.
- [ ] 6. Phone polish: big enough tap targets, the keyboard does not hide the text, install as an app (PWA)
      works, swipe or ☰ for the file list. Toasts must not cover the text on phones (seen in e2e shots).
- [ ] 7. Tags (#tag) clickable to a search; headings outline for long notes.
- [ ] 8. Accessibility and speed pass: keyboard-only use works, focus visible, a 2,000-file vault opens
      and searches without freezing.

## Out of scope (for now)

Plugins, canvas, graph view, tabs/split panes.
