# Plan: tgsync looks and works like Obsidian Sync (round 2)

Branch `obsidian-look` (from main at 0.3.30). Written 2026-12-19. Resume: `/where-am-i`, then read this file.

## Source

Obsidian's help, from its GitHub repo `obsidianmd/obsidian-help` (`en/Obsidian Sync/*.md`):
"Sync settings and selective syncing", "Status icon and messages", "Version history", plus the screenshot
`en/Attachments/version-history-collaboration.png` (the Version history window). No screenshot of the Sync
settings page exists there.

## Decisions (user, 2026-12-19)

- Do items 1-4 below.
- No "Conflict resolution" setting: notes merge through Loro (CRDT, no lost edits) and every version stays in the
  history, so the "conflict file" escape Obsidian offers is not needed. Other files get a conflict copy, as now.
- Not copied: Storage usage (Telegram has no quota), Manage vaults (one Obsidian vault = one tgsync vault),
  Device name (names come from Telegram).
- No push until the user says "checkpoint".

## Steps

Rule for every step: test first and see it fail, then code, `npm test`, commit. One commit per step.

1. **Status icon menu.** Clicking the status bar opens a menu, as Obsidian's does: Pause (or Resume),
   Version history (only with a file open), Sync log, Deleted files, Sync activity (the pane, tgsync's own),
   Sync settings. Unchanged: people waiting to join and "not set up" still go straight where they went.
   - Stub: a `Menu` class that records item titles.
   - Test: click the bar on a synced vault: the titles, in that order; with no open file, no Version history.

2. **Sync log filters and search.** Filter buttons All, Errors, Skipped, Conflicts, and a search box. Skipped
   files are logged as `Skipped: …` (now `Problem: …`).
   - Test: a log with one of each: each filter shows only its rows; search narrows by text.

3. **Version history in two panes** (as in the screenshot). Left: versions grouped by day and person
   ("Fri, Dec 8 · Alice · 2 versions"), then the times. Right: the chosen version's text, a "Show changes"
   switch (the difference from the file now), and Restore. Not a text file: "Not a text file", Restore still
   works. No Copy button: the store scan stays free of clipboard use.
   - Test: the recovery test picks the oldest version, then Restore asks first (as now); "Show changes" shows
     the diff.

4. **Top of the settings page.** A "Remote vault" row first ("A Telegram group. Your files stay here if you
   disconnect.") with **Disconnect…**; the bottom Disconnect group goes. The status row gets **Pause** while
   syncing is on (Resume when paused, as now).
   - Test: the headings and row names list (updated); Pause pauses.

5. **Docs and phone.** `docs/USAGE.md`, `npm test`, `scripts/store-check.sh`, `make phone`. The user tests:
   status menu, log filters, version history on a note and on an image, Remote vault row, Pause.

6. **At "checkpoint" only:** push, PR, CI, blind review, merge when green, release 0.3.31.

## Time

About 2 to 2.5 hours for steps 1-5, plus about 10 minutes of phone testing.
