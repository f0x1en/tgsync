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
- [x] 6. Accessibility and speed pass: keyboard-only use works, focus visible, a 2,000-file vault opens
      and searches without freezing.
      Measured in headless Firefox, 2,000 notes in 40 folders (longest main-thread stall in brackets):
      import 3.9 s (22 ms), start and first upload 6.2 s (107 ms), open a note 118 ms (98 ms), filter while
      typing 239 ms (29 ms), search inside notes 1.8 s (27 ms), sync with nothing new 3.5 s (100 ms),
      reopen the vault 256 ms (75 ms). axe-core (WCAG 2.1 A/AA) finds nothing on 9 screens, light and dark.
      Not verifiable headless: Enter/Space on buttons (key actions do not activate even a bare button) and the
      focus ring itself (the window never has focus); the e2e checks every control is a native one instead,
      and that the :focus-visible rule is there.

## Out of scope (for now)

Obsidian extras: quick switcher, link rewriting on move, backlinks, tags, outline (dropped by the user,
2026-12-02). Plugins, canvas, graph view, tabs/split panes.

## Loop 2 (2026-12-03): from a working app to a very good one, bottom up

Same rule: an item is done only when `npm test` (where it touches host/ or src/), `npm run web-test` and
`npm run web-e2e` pass, the screenshots were looked at, and it is committed and pushed (`git push origin web`).
Colours: the desktop palette (neutral greys, amber for links/focus/highlights, no blue). Fonts: Estedad, Plex Mono.

- [x] 7. Bottom: `npm test` (host and plugin) passes; CI (`ci.yml`, `web.yml`) is green on GitHub. Fix what fails.
- [x] 8. Live: the GitHub Pages site (https://f0x1en.github.io/tgsync/) deploys from `web`, and `?demo` works
      there (checked in headless Firefox against the live address, not only locally).
      Done: CI ran the browser tests with a missing browser and raced Chrome on cleanup (fixed); the
      github-pages environment now lets `web` deploy. `E2E_URL=https://f0x1en.github.io/tgsync/?demo node
      web/e2e.mjs` passes against the live site.
- [x] 9. Tidy: no dead files or code from the old look (Vazirmatn, old screenshots in docs/), no unused
      dependencies, `npm audit` reviewed, `.gitignore` covers build output.
- [x] 10. Writing a note: when and by whom it was last changed; a small formatting bar on phones
      (bold, list, checkbox, link, picture); a key for a new note, Ctrl/Cmd+S save and sync, shown in Settings.
      Done: "Changed 5 min ago by bob" in the note's bar (from the local log, nothing fetched; hidden on phones);
      the bar under the editor on phones; Alt+N new note (browsers keep Ctrl+N for a new window), Ctrl/Cmd+S.
- [x] 11. Home and first run: vaults as notebook covers (name, files, last sync), a clear first step for a new
      person, demo mode explained in one line; toasts merge into one line instead of piling up.
      Done: covers show files and last sync (saved at each sync); "Name a vault, then start it or join a
      friend's"; one message line, messages of the same moment joined. Demo note kept at two lines: it says how.
- [x] 12. Look again as a user, every screen, desktop and phone, light and dark, Persian and English: fix what
      feels slow, unclear or ugly. List the fixes in the commit.
      Done: search inside notes is a visible row while typing (was only Enter); Edit/Preview shows which is on in
      dark; one font in "Changed … by …"; the last vault's menu left on the home page (fixed with item 11).
- [x] 13. GitHub page a friend can read: README opens with what it is, a "Try it in your browser" link to the
      live demo, fresh screenshots of the web app (light, dark, phone, Persian), then install and details.
      Repo description and homepage set. A "Use it" part: open the link on any device (Android, iPhone,
      computer), install it as an app, start or join a vault; where Telegram is blocked, a VPN is needed.
      Decided (2026-12-03): no server of our own, no friends hosting in shifts, no LAN hosting. The site is
      static and Telegram is the backend, so GitHub Pages is enough; a LAN address over http would lose the
      private storage and offline mode (both need https or localhost).
      Done on `web`: README opens with the demo link, four web screenshots and "Use it in your browser"; the
      plugin part follows. Homepage and description set. GitHub shows `main`'s README: it needs `web` merged.

## Loop 3 (2026-12-06): trust and safety, from the user's answers. Covers the plugin, the core and web.

Same rule as loop 2. Order: what can lose someone's notes first.

- [x] 14. Keys survive a lost device: export a device's keys (owners and admins included, with their rights) and
      import them on another device, in the plugin and on web. Also "add this device" from one that has access.
      Done: a password-locked key backup (age passphrase; keys, record numbers, API key, the vault's invite; never the
      Telegram login). Restoring it and pressing Join gets in at once with the old rights. Keys already on a device
      are never replaced if a vault may use them. A second device keeps its own keys: owners let it in with
      "let in as owner" (fewer conflicts than two devices sharing keys; a lost one can be removed alone).
- [x] 15. Errors name the fix, everywhere: every failure the user can meet (Telegram unreachable or blocked → a VPN
      is needed, wrong API key, flood wait, storage full, browser storage cleared, offline) gets one plain message
      that says what happened and what to do. Start with "cannot reach Telegram". List each case in the commit.
      Done (2026-12-07): can't reach Telegram (sync and login: says check online, VPN, proxy; a login no longer waits
      forever when Telegram is blocked, checked through a proxy that never answers: fails after 30 s); wrong API key;
      repeated flood waits; reading the group waits out a flood wait; browser storage full (web); web shows a failed
      automatic sync once as a message, not only in the status pill. Browser storage cleared: the vault is gone from
      the home page, and the "I have a key backup" door brings it back (covered by the doors below and the e2e).
      Done (2026-12-07, with the user): the first run is redone. The home page lists your vaults and 3 doors: Start
      a new vault, Join with an invite, I have a key backup. Each door is its own page with Back; its one button logs
      in if needed and then starts, joins or restores ("Log in and join"). Join fills in the name "Shared vault"
      (invites carry no name). A key backup brings its vaults back by name, in at once with the old rights. A vault
      shows up only when its door works; a vault never set up opens the doors with its name filled in. The restore
      box on the old setup page is gone. e2e: the browser loses alice's vault, her backup brings it back as owner.
- [x] 16. Roles: one per member, picked from a dropdown (Owner, Admin, Editor, Viewer), also when letting someone in
      (default Editor). Viewers sync down and cannot change anything: every client skips their records (the core,
      descriptor v3). A join request from your own Telegram account shows as "Your device", with your role picked.
      Older tgsync must update: a newer descriptor stops the sync with "Update tgsync".
      Done (2026-12-07): replaces the "let in as owner" button and the Make/Remove admin and owner buttons. Checked:
      core tests, plugin and web tests, e2e (viewer banner and read-only editor), real Telegram (`npm run -s live`:
      viewer's change stays local, then syncs as editor; a request from the owner's own account is marked).
      Real Obsidian 1.15 (over CDP): "Your device asks to join" with Owner picked, let in as Editor, then Viewer from the Members dropdown.
- [x] 17. Moving or renaming a note rewrites the [[links]] to it (web; the plugin gets this from Obsidian).
      Done (2026-12-07, the user's choices): rename, move and drag rewrite at once, with "Updated links in N notes".
      [[links]] take the shortest form that finds the file (as Obsidian does); #heading, |alias and |size stay.
      Markdown links ([text](path.md), ![](pic.png)) get the new path. A moved note's own relative links follow it.
      Links in code (``` or ~~~ blocks, `inline`) stay as written, as in Obsidian. e2e: a note and a picture renamed,
      Welcome.md follows, Ideas.md's links in code do not.
- [x] 18. Pace that keeps accounts safe: better default for "look for changes every N s"; the slow-down after a
      flood wait is remembered per account across restarts and learns from earlier waits; an opt-in report of
      flood waits (no note content) so the defaults can be tuned for everyone. How the report is sent: ask first.
      Done (2026-12-07, the user's choices): no report (Obsidian's store forbids client-side telemetry; the user
      dropped it). Each account learns instead: a lasting floor under its slow-down, 1.5x per flood wait (a wait of
      60 s or more: twice), up to 8x, one step down per calm 3 days. The default stays 30 s; the floor slows only
      accounts that were hit. Kept in pace.json (already remembered across restarts). Tests: host/test/pace.test.ts.
- [x] 19. Persian and English mixed in one note: typing, cursor movement, selection, lists and checkboxes on
      desktop and phone (e2e where it can, a real phone for the rest).
      Done on a Samsung A23 (Firefox, Persian keyboard driven over adb): the editor was right. The reading view
      put Persian list items on the left with their bullets on the right, aligned a Persian line after an
      English one to the left, and on phones shrank to its longest line (fixed). Not checked: selection handles.
- [x] 20. Real phone check (Android over adb): keyboard does not hide the text, install as an app, sync.
      Checked: the keyboard leaves the typed line and the formatting bar in view; 60+ lines typed at a person's
      speed arrive intact (adb's whole-line bursts can misplace a letter: not seen at human speed). Left: install.
      Decided (2026-12-07, the user): no app. Fennec on the A23 offered only a plain shortcut that opens in a tab,
      so the install part (manifest, app icons, service worker, offline start) is removed: tgsync web is a website.
- [x] 21. Undo a person's changes (2026-12-08, the user: "one button"). Members: "Undo changes…" beside each member an
      owner or admin may remove (plugin and web): from when (everything / 24 h / 7 days), the files it touches, then Undo.
      Their note edits are taken back as new edits, so what others wrote after them stays (core `undo_edits`); notes and
      files they deleted come back; files they made go; a non-note file someone changed after them is left as it is.
      Nothing leaves the history. Checked: core test, plugin test (two people), web e2e. Not done: a removed member is
      no longer listed, so undo before removing (the Remove dialog says so).
- [x] 22. Log in by QR code (2026-12-09, the user: no bots, make the login easy). On computers the login shows a QR code
      to scan in Telegram on the phone (Settings → Devices → Link Desktop Device); "Use phone number instead" falls back;
      a 2FA password is still asked. Phones (plugin on mobile, web on touch screens) keep the number. Checked: real
      Telegram issues the code and the fallback works (no scan); the QR window in real Obsidian 1.15.1. Not checked: a
      real scan through to a session, and the web QR dialog on screen (demo mode has no login).
      Bots instead of a login: not safe without a server (one shared bot token in the app could be taken out and used to
      wipe every vault); a bot per person needs BotFather and adding it to the group. Dropped by the user.

