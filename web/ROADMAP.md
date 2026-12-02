# tgsync web roadmap

Goal: a simple notes app in the browser with the best UI/UX we can make, that works as well on a phone
as on a computer. Vaults sync through Telegram and stay compatible with the Obsidian plugin.

Work top to bottom. An item is done only when its check passes in Firefox (desktop and phone width),
`npm run web-test` passes, and the screenshots were looked at.

## Done when all of these are ticked

- [x] 0. Checks in the repo: `web/e2e.mjs` (headless Firefox, demo mode): two people, start, invite, join, let in,
      both edit one note, move a file, pictures render; saves screenshots (desktop + phone, light + dark).
- [x] 1. Live preview editor (CodeMirror 6): Markdown styled while typing, pictures shown inline, [[links]]
      clickable, checkboxes tickable, RTL lines right-to-left. Reading view stays.
- [x] 2. Paste or drop a picture into a note: saved next to the note (or the vault's attachment folder),
      `![[name.png]]` inserted.
- [x] 3. Vim mode: a switch in Settings (off by default); normal/insert/visual, :w and the usual motions; the
      mode shows at the bottom of the editor; the e2e drives it with keys.
- [x] 4. Phone polish: big enough tap targets, the keyboard does not hide the text, install as an app (PWA)
      works, ☰ for the file list. Toasts must not cover the text on phones (seen in e2e shots).
      Not verified on a real phone: the keyboard resize (`interactive-widget=resizes-content` and `100dvh`)
      and installing on iOS; Chromium reports the app installable with no errors.
- [x] 5. UX review pass, screen by screen (home, setup, vault, note, each dialog, errors, empty states; desktop
      and phone, light and dark): clear hierarchy, consistent spacing and wording, feedback for every action,
      nothing that needs explaining. Fix what is found; list the fixes in the commit.
- [ ] 6. Accessibility and speed pass: keyboard-only use works, focus visible, a 2,000-file vault opens
      and searches without freezing.

## Out of scope (for now)

Obsidian extras: quick switcher, link rewriting on move, backlinks, tags, outline (dropped by the user,
2026-12-02). Plugins, canvas, graph view, tabs/split panes.
