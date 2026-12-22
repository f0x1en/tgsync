# UX plan: everything feels instant (draft, 2026-12-21)

Goal: every click shows its result in under 100 ms. Telegram works behind it. If Telegram fails, the screen goes back
and a notice names the fix. The work goes from the bottom up: first the reason things wait, then each screen, then motion.

## Why the UI waits today (found in the code)

1. Every action waits behind a running sync. `host.use()` runs jobs one at a time (`exclusive`), so Invite, Let in,
   a role change, Restore and Members all wait until a sync of many files ends. This is the biggest cause.
2. Members load from Telegram (`members()` calls `v.pull()`) on the first opening of each Obsidian session. Until
   then the settings show "Loading…".
3. `Invite…` opens its window only after `inviteLink()` returns (it opens the vault under the lock).
4. Version history: a click on a row clears the right pane and waits for `change()` before it draws the header and buttons.
5. Buttons only turn grey while they wait (`busy()`): no spinner, no "working" state, no sign of progress.
6. Role dropdown, Let in, Restore, Bring back, Go back, Undo all: the screen changes only after Telegram answers.
7. Sync now: the state turns to "Syncing…" only after the run starts its first step (`writeChoices`, `finishJoin`).

## Steps, bottom up

1. User actions go before sync. A sync stops at its next file when a user job is waiting (the same gate as Pause),
   the job runs, the sync goes on. Files: `host/src/node/host.ts` (`exclusive`, `gate`). Test: a job started during a long
   sync finishes before the sync does.
2. Local first for reads. Members are drawn from `host.peek()` (the members the last sync saw) and kept in plugin data
   between sessions, then checked with Telegram. The invite line is kept after it is first made (it only changes when the
   vault key changes). Files: `src/setup.ts`, `src/ui.ts` (`members`, `loadTeam`).
3. One helper for instant actions: extend `busy()` into `act(b, { now, run, undo })`. `now()` changes the screen at
   once, `run()` talks to Telegram, `undo()` puts the screen back if it fails, with a notice that names the fix. The button
   shows a spinner while `run()` works. Files: `src/ui.ts`.
4. Use it on each screen:
   - Role dropdown: new role shows at once; on failure the old role comes back (half of this exists).
   - Remove…: after the confirm, the row fades out at once; on failure it comes back.
   - Let in, Restore, Bring back, Undo all: the window stays open with the button's spinner until Telegram answers
     (user decision 2026-12-21: a failure must leave you where you were, and quitting early must not drop the action).
     Go back (from a menu, no button) shows a notice while it checks and while it runs.
   - Invite…: the window opens at once with the QR area busy, and the link fills in when ready (at once with step 2).
   - Sync now: "Syncing…" and the spinner show on the click, before the run starts.
   - Version history: the right pane draws the header and buttons at once; the diff fills in. The first rows' changes are
     read ahead, so the first click has nothing to wait for.
5. Motion, CSS only, Obsidian's own colors and variables (no new colors):
   - spinner on a waiting button and on the status bar's ↻ while syncing;
   - short fade (120 ms) when a pane or list redraws, so a change is seen;
   - rows that go fade out, rows that come in fade in;
   - the progress bar moves smoothly between files;
   - all of it off under `prefers-reduced-motion`.
   Files: `styles.css`, small class toggles in `src/ui.ts`, `src/view.ts`, `src/main.ts`.
6. Smaller UX fixes found on the way:
   - skeleton rows in place of "Loading…" (Members, Version history);
   - Sync activity pane: redraws the whole log on each file; update only new rows (also less work on phones);
   - Add… folder: the picker opens at once from the last sync's paths; the disk walk adds to it after.
7. Check: `npm test`, plus a timing test on the phone (adb devtools) for Members, Invite, Let in and Version history,
   before and after. Then the user tests (no push before that).

## Not in this plan

- No new settings or options for any of this.
- No change to the protocol or the core (`core/`), except if step 1 needs the sync gate there.

## Open question

- Start with step 1 (actions go before sync) or with steps 3 to 5 (instant screens and motion, visible at once)?

## Status (2026-12-22)

- Steps 3 to 5: done (PR #41). Restore, Bring back, Undo all and Let in wait in their window by choice.
- Step 2: done (7afd0a8). Members and Invite from this device first.
- Step 6: pane log and Add folder done (e1313b5). Skeleton rows skipped: lists now come from this device in milliseconds.
- Step 1: done (PR #44). A cut download now saves what it wrote (review finding).
- Also: text cut to what is needed, let-in window, waiting list kept across restarts.
- Step 7: the user tests on PC and phone, then 0.3.32.
