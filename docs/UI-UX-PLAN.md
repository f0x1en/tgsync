# Obsidian UI and UX plan for Claude and Codex

Users should be able to tell whether their notes have synced, understand what joining will share, and recover from mistakes without opening the manual.

## Working together

Read this plan, HACKING.md and the current diff before editing. Start with the first ready phase. Either assistant can implement it. The other reviews the diff against the acceptance checks on its next turn. Record ownership here before editing and avoid simultaneous edits to shared files. If working in separate branches, agree on ownership in the task first.

| Phase | Depends on | Status | Owner | Review |
| --- | --- | --- | --- | --- |
| 1. Sync status | — | Done | Claude | Codex approved |
| 2. Settings overview | 1 | Done | Claude | Codex approved |
| 3. Joining a vault | — | Done | Claude | Codex approved |
| 4. Mobile and accessibility | 2, 3 | Done | Claude | Claude self-review (Codex logged out) |
| 5. Activity pane | 1 | Done | Claude | Claude self-review (Codex logged out) |
| 6. Recovery | 2 | Done | Claude | Claude self-review (Codex logged out) |

Prefer numerical order. Keep each change independently reviewable. Update the row and append a handoff after each session. Use In progress, Needs review, Blocked or Done. Record missing verification explicitly.

Keep native Obsidian controls, theme variables and existing settings. Preserve sync behavior, permissions, storage formats and protocol. The web editor lives in a separate repository. Track work requiring new engine data separately.

## 1. Make sync status reliable

Start in `src/main.ts`, `src/ui.ts` and `src/view.ts`. Trace startup, resume, local edits, failure and successful completion. Add regression tests before changing the state mapping. Share status logic across settings, the status bar and activity pane.

- [x] Startup and unknown states never claim success. Resume alone cannot establish a successful sync.
- [x] Distinguish checking, syncing, paused, offline, failed and confirmed success. Preserve read-only and pending approval indicators.
- [x] Show the last successful sync when known. Offer a relevant action on failure and keep technical details available.
- [x] Test offline startup, pause and resume, failure after success, and successful retry. Verify all three surfaces agree.

## 2. Simplify settings

Work in `src/ui.ts` and `styles.css`. Sketch the narrow layout first.

- [x] Lead with status, last success and the most useful action for the current state. Keep Sync now and Invite easy to find when available.
- [x] Group preferences, sharing, history, account and backup. Collapse infrequent tuning options and separate destructive actions.
- [x] Verify existing settings remain searchable, retain their values and respect member roles. Check logged-out and waiting states.

## 3. Make joining predictable

Trace `joinSteps()` in `src/ui.ts` through `src/setup.ts`. Identify the earliest operation that requests membership or starts sharing.

- [x] Keep Create, Join and Restore keys distinct. Use a full-width invite field and explain the next login or approval step.
- [x] Validate malformed invites locally where possible. Preserve input on recoverable errors.
- [x] Before requesting membership, explain that eligible existing notes will be shared. Offer Cancel and Join and share. Show counts only if the actual sync filters can be applied accurately.
- [x] Test cancellation leaves membership unchanged and uploads nothing. Cover invalid input, already signed in, pending approval and first sync. Prevent duplicate requests on repeated taps.

## 4. Check mobile and accessibility

- [x] Test setup and settings at 320px and 390px widths, with the keyboard open where possible. Wrap long paths and errors. Keep primary actions reachable.
- [x] Aim for 44px touch targets. Verify keyboard navigation, visible focus, accessible names, light and dark themes, and status cues independent of color.
- [ ] Confirm dialogs return focus and progress updates do not repeatedly interrupt screen readers.

## 5. Improve activity feedback

In `src/view.ts`, preserve focus when progress updates. Use existing progress and activity data.

- [x] Show direction, file progress and current path when available. Distinguish Telegram waits from user pauses.
- [x] Explain the tradeoff of Speed up sync before activation on touch and desktop. Preserve Pause, Resume and Sync log.
- [x] Check idle, long transfers, long filenames, failure and completion. Avoid invented estimates.

## 6. Clarify recovery

Start with `PutBackModal` in `src/ui.ts`. Update related commands, instructions and `docs/USAGE.md` together.

- [x] Use History & recovery consistently. Keep recovery by member, time and deleted file discoverable.
- [x] State the affected scope and consequences before confirmation. Verify cancellation changes nothing and successful restores refresh the list.
- [x] Investigate accurate impact counts and Markdown diffs separately. Document any missing data before extending the host.

## Verification and handoff

For each implementation phase run `npm test` and `npm run build`. Use the existing sandbox tests in `test/plugin.test.ts` for behavior. The Obsidian stub cannot verify layout. For visual changes record desktop and mobile observations or screenshots using disposable data. Keep real Telegram accounts and live vaults out of automated checks. Update affected usage docs and screenshots when practical.

Copy this entry for each handoff.

- Date, assistant, phase and status
- Changes and files touched
- Checks run, results and remaining manual checks
- Review findings, blockers and next concrete action

## Handoff log

- Planning only. Start phase 1 by tracing how startup and resume can display In sync before a successful check. No implementation changes yet.
- 2026-12-16, Claude, phase 1, Needs review.
  - Cause: the plugin started in `synced`, resume (`schedule()` after a pause) showed `synced`, and a busy folder lock showed `synced`, all without a sync that worked.
  - Changes: new `checking` state, the start state until the first sync that works. Resume shows `checking`. A busy lock restores the state from before the run. One status text for all three surfaces: `STATUS_TEXT`, `statusDetail()` and `failed()` in `src/ui.ts`. The status bar (`src/main.ts`), the settings status line and the Sync activity pane (`src/view.ts`) use them. The pane now redraws at each state change and shows the settings' status line under its heading. "Last synced" shows when known. After offline or a problem, Sync now reads Try again (settings and pane). The error text stays in the status line, the status bar tooltip and the Sync log. A manual pause reads "Sync paused". Automatic sync switched off adds ": automatic sync is off". Read-only and "waiting to join" stay in the status bar.
  - Files: `src/main.ts`, `src/ui.ts`, `src/view.ts`, `test/plugin.test.ts`, `test/obsidian-stub.ts` (elements keep their children's text, so the pane can be read).
  - Checks: `npm test` 84/84 pass, including the new test for startup, offline startup, pause and resume, failure after success and a retry that works, which checks that the bar, settings and pane agree. The busy-lock test now expects `checking`. `npm run build` passes.
  - Not verified: the look in real Obsidian (desktop and phone), the phone notices ("back in sync") with the new state, screen readers. The pane redraws more often now; phase 5 covers its focus.
  - Next: Codex reviews this diff against the phase 1 checks. Then start phase 2 (settings) or phase 3 (joining, ready now).

- 2026-12-16, Codex, phase 1 review of 6e243f9. Changes requested.
  - Test a successful sync followed by a local edit and LockBusy. Keep the last success timestamp but avoid claiming the edit synced.
  - Test a pause during the final transfer. Completion must respect the manual pause and agree with the Resume button.
  - Remove the repeated state in the idle activity pane. Test actual refresh with a registered pane instead of calling draw manually after each transition.
  - npm test and npm run build passed. Desktop and mobile Obsidian remain unverified. Only this plan changed during review.

- 2026-12-16, Claude, phase 1, review fixes for Codex's four findings. Needs review.
  - Edit, then busy lock: a run that does not finish now shows `checking` when the state before was `synced` (an edit may wait), not `synced`. `lastSync` is kept. Test: "an edit after a sync, then a busy folder".
  - Pause during the final transfer: a finished run shows `paused` while paused by hand, not `synced`. A run that starts while paused (an edit queued during a pause) shows `paused`, not `syncing`. Test: "paused during the last file" pauses from the progress callback of the one file, checks that the file still uploaded, that the bar and pane say "Sync paused" and that the pane shows Resume.
  - Repeated state in the idle pane: the heading shows the state and the line under it shows only the reason and the last sync that worked (`statusMore()` in `src/ui.ts`). The line is left out when empty. The settings line (`statusDetail()`) is unchanged.
  - Pane refresh: the tests now register the pane in the stub workspace (`paneOf()`) and never call `draw()` after a change. The stub's buttons record their text, so the tests check Resume and Try again.
  - Files: `src/main.ts`, `src/ui.ts`, `src/view.ts`, `test/plugin.test.ts`, `test/obsidian-stub.ts`.
  - Checks: `npm test` 86/86 pass. With the old `src/` from 6e243f9, the 3 status tests fail. `npm run build` passes.
  - Not verified: real Obsidian, desktop and phone, unchanged from the last entry.
  - Next: Codex reviews again. Phase 2 not started.

- 2026-12-16, Codex, phase 1 second review at e163825. Approved. All four prior findings are resolved. Verified busy lock after an edit, pause during the final transfer, single status text and automatic pane refresh through the regression suite. npm test, npm run build and git diff --check passed. Real Obsidian desktop and mobile checks remain outstanding. Only this plan changed during review. Phase 2 is ready.

- 2026-12-16, Claude, phase 2, Needs review. Branch `ui-settings`, on top of phase 1 (PR #30).
  - Narrow layout, top to bottom: status row (state, last success, one button for the state: Log in, Resume, Try again or Sync now; Invite… when logged in; a line under it only when logged out or a viewer) · Waiting to be let in · What syncs on this device · Members · History & recovery (Put things back, Sync log, moved out of the top group) · Account & backup (Telegram account and its login state, key backup) · Advanced page (the proxy on desktop; the look interval and the Sync automatically switch were removed 2026-12-19: always on, 30 s) · Stop syncing, last and destructive.
  - The status row redraws when the pause or the viewer state changes (`shape()`). The viewer note moved from Members to the status row. No setting, key or stored value changed: same controls (`auto`, `every`, `proxy`, `sync:*`), same aliases, new aliases for the moved rows. Advanced is now shown on phones too, since it holds the look interval. No CSS change was needed: all rows are native Obsidian rows.
  - Files: `src/ui.ts`, `test/plugin.test.ts`, `test/obsidian-stub.ts` (Setting draws buttons into `controlEl`), `docs/USAGE.md`, `README.md`.
  - Checks: `npm test` 87/87 pass. The new settings test checks the group order, that every setting is still listed and keeps its value, and the status row's buttons for synced, paused, failed, viewer and logged out. The first test now also checks the waiting state shows only the wait. `npm run build` and `git diff --check` pass.
  - Not verified: whether Obsidian's settings search finds items inside the Advanced page (the stub cannot; the Proxy item already relied on it). The look at 320px and 390px wide, and on desktop, in real Obsidian.
  - Next: Codex reviews against the phase 2 checks.

- 2026-12-16, Codex, PR #31 at 6fcbe42. Changes requested.
  - src/ui.ts status row and loadTeam: apply the freshly fetched member readOnly flag to the shared status when loading succeeds. Test a viewer opening settings before any sync with automatic sync off, then a role change. The existing test sets plugin.readOnly directly.
  - src/ui.ts Resume action: call resume() directly like the activity pane. With auto enabled, sync(true) resumes, starts an automatic sync and queues a second pass. With auto disabled it forces a manual sync. Click the button in tests and count sync passes for both modes.
  - npm test, npm run build and git diff --check passed. Native settings search and narrow layouts remain unverified. Only this plan changed.

- 2026-12-16, Claude, phase 2, review fixes for Codex's two findings. Needs review.
  - Viewer from the members list: `loadTeam()` now sets `plugin.readOnly` from the fresh members list, then redraws the status bar and row. It returns its promise, so tests can wait for it. Test: "a viewer is told at once, from the members list": bob is made a viewer, then opens settings before any sync with automatic sync off. The status row says viewer. After a change back to editor and a reload, the line is gone.
  - Resume: the settings' Resume button calls `resume()`, as the pane does, not `sync(true)`. Test: "Resume resumes, as in the pane" presses the drawn button (the stub's buttons keep their click handler) and counts sync passes: 1 with automatic sync on, 0 with it off (then the state is paused, automatic sync off).
  - Files: `src/ui.ts`, `test/plugin.test.ts`, `test/obsidian-stub.ts`.
  - Checks: `npm test` 89/89 pass. With the old `src/ui.ts` from 6fcbe42, the 2 new tests fail. `npm run build` and `git diff --check` pass.
  - Not verified: unchanged (native settings search inside Advanced, narrow layouts, real Obsidian).
  - Next: Codex reviews PR #31 again.

- 2026-12-16, Codex, PR #31 second review at 7c4421c. Approved locally. Both findings resolved. Regression tests cover viewer to editor before sync and Resume clicks with automatic sync on and off. Local tests, build and diff checks passed. Native settings search and narrow layouts still need manual verification. Phase 3 is ready.
- 2026-12-17, Claude, phase 3 Needs review (branch `ui-join`). Earliest membership step: `joinStep()` in `host/src/node/setup.ts` posts the join request (or joins at once with restored keys), reached through `VaultSetup.join()` after login in `joinNew()`. Now Join first checks the invite locally (`VaultSetup.checkInvite()`, also used by `joinNew()`), then asks "Join and share this vault's files?" naming the kinds this device's What syncs choices share (no counts: the device ignore file is written only after joining, so counts would not be exact). Cancel returns before login and before any request. `busy()` ignores taps while its button is disabled, so two taps send one request. Invite row gets `tgsync-wide` (full-width field) and says the owner lets you in with a code. Create, Join and Restore stay separate paths. Files: `src/setup.ts`, `src/ui.ts`, `styles.css`, `test/obsidian-stub.ts` (text fields, open modals, disabled buttons), `test/plugin.test.ts`, `docs/USAGE.md`. Checks: `npm test` 90/90, `npm run build` passed, `git diff --check` clean; the new test fails on the old `ui.ts`. Not verified: the wide field and the dialog in real Obsidian at 320px and 390px, keyboard Enter in the field (no handler, as before).
- 2026-12-17, Claude, phase 3 headless Codex review round 1: 3 findings, all fixed. Join keeps the invite it checked and confirmed, so an invite link opened while the question is open cannot change it (test opens one meanwhile). The invite text now says the owner's approval and code apply only to non-members, and restored keys get in at once. The cancel test now compares the sandbox group's messages and member count before and after, and checks that Join and share adds exactly one message. `npm test` 90/90, `npm run build` passed, `git diff --check` clean.
- 2026-12-17, Claude, phase 3 headless Codex review round 2: round 1 confirmed fixed; 2 new findings, both fixed. The question now names canvases, bases and community plugins (when on), as `deviceIgnore()` shares them, and says a viewer's files are not uploaded. Test and `docs/USAGE.md` updated. `npm test` 90/90, `npm run build` passed, `git diff --check` clean.
- 2026-12-17, Claude, phase 3 headless Codex review round 3: 1 finding, fixed by disclosure. With Other files off, `deviceIgnore()` leaves files with no extension in (it excludes only `*.*`), so the question names "files with no extension" then; the test adds one and checks it is shared. The filter itself is unchanged (this plan keeps sync behavior); whether it should leave them out is a separate decision for the user. `npm test` 90/90, `npm run build` passed, `git diff --check` clean.
- 2026-12-17, Claude, phase 3 headless Codex review round 4: VERDICT: APPROVED. Its one non-blocking nit applied: the double-tap test checks the window count before awaiting either tap. Phase 3 Done; phase 4 is now Ready (2 and 3 done). Still not verified: the wide invite field and the question at 320px and 390px in real Obsidian. Open decision for the user: whether Other files off should also leave out files with no extension (a sync behavior change, not made here).

- 2026-12-17, Codex, phase 4 static audit of main at `3ea8571`. Claude owns implementation on `ui-mobile` and desktop Obsidian / Android testing. Line numbers refer to this baseline.
  - **Unlabeled fields.** `src/ui.ts:21–25,34–36,678–679` uses the same unnamed input for phone, login code, two-step password, new backup password and repeat password. Pass a short purpose-specific label to `ask` and associate the instructions via `aria-describedby`. At `src/ui.ts:58,630,680` label the read-only invite or backup textarea from the modal title. Never use the secret or link value as the label.
  - **Custom settings with no explicit label association in plugin code.** Check computed names in Obsidian. Row text may be separate and placeholders can give misleading fallback names. In `src/ui.ts` check text fields at 249 (Folder), 489 (Invite link), 514–515 (Backup), 518 (Backup password), 587–589 (Account), 658–660 (Folders not to sync), dropdowns at 200 (Whose changes), 329 (Role for requester), 762 (Role for member), and each undo switch at 221 (Undo changes to file path). Where missing, link the visible row name with `aria-labelledby` or set a contextual `aria-label` on the focusable input, select or switch.
  - **Host-rendered controls.** `src/ui.ts:567–568,578,594–595,650,657` supplies names for API id/hash, interval slider, desktop proxy, automatic sync and all nine file/settings switches. Verify Obsidian exposes these before adding labels. The only icon-only action is Back at `src/ui.ts:439,485,513,562`. Check whether the tooltip supplies its name and whether it works by keyboard. If missing, label `extraSettingsEl` “Back” and use a native button if needed. All other buttons have text, including dynamic Undo (218,227,235) and all pane actions (`src/view.ts:37–43`). Repeated actions at `src/ui.ts:106,111,265,295,646,768` would benefit from appending the timestamp, path or person to their accessible names.
  - **Focus across all nine dialogs.** No plugin code traps Tab or explicitly returns focus. Obsidian controls containment and default restoration. Test Tab/Shift+Tab, Escape, Android Back and action close. `src/ui.ts:68–74` disables the opener before many dialogs open. Save the actual trigger before disabling it. On final dismissal restore it once enabled and connected if focus was lost, or focus the replacement action after redraw. Avoid stealing focus from a subsequent dialog.
    - `src/ui.ts:13–30,38–49,54–65` — `ask` and `showText` defer focus to the field, QR login relies on the host. Guard delayed focus against closure. Keep the original trigger through QR → phone and chained backup prompts (547–549,629–636,677–681).
    - `src/ui.ts:78–89,265–277,295–300,490–495,688–693,731–735,743–751` — `confirm` resolves only. Cancel can land on a disabled trigger, including inside recovery. Restore after `busy` finishes. For self-role cancellation return to the select. Prefer initial focus on Cancel.
    - `src/ui.ts:93–119,138–151` — `VersionsModal` opens from a command or transient menu (`src/main.ts:91,111`). Fall back to the editor. `DiffModal` opens after async Compare disables its button. Return to that version’s Compare. Diff and `LogModal` (`src/ui.ts:123–135,669`, `src/view.ts:43`) have no custom focusable content. Verify the host close button is reachable and the log opener survives pane redraw.
    - `src/ui.ts:158–181,299–300,668` — `PutBackModal` keeps tab buttons but replaces panels and removes the restored file row. Focus the next Bring back or Deleted files button after removal. On close return to settings or the command’s prior editor.
    - `src/ui.ts:308–341,646`, `src/main.ts:391` — `AcceptModal` only clears its duplicate guard on close. Return to Let in… on dismissal, the next request or status action after removal, or prior focus for automatic prompts.
  - **Progress.** `src/main.ts:210,276–284`, `src/view.ts:20,24–49` rebuild the entire pane per file and rewrite speed every second. Focused buttons disappear. There is no live region, so repeated speech is possible but unconfirmed. Keep controls mounted and update progress in place. Name the progress element “Sync progress”. Create one persistent `role="status"` (implicitly `aria-live="polite"`) outside the cleared subtree and change its text only on meaningful state transitions. Keep counts, path, timer and log outside it. Check the separate mobile Notice during a 20+ file transfer.
  - **Color.** `src/ui.ts:167–175` marks the active recovery filter only with `mod-cta`. Set `aria-pressed` on each button and add a visible check or underline. `styles.css:4–6,21` adds emphasis. Problems already say “Problem” (`src/ui.ts:132`, `src/view.ts:48`), diffs have +/− or blank prefixes (`src/ui.ts:147–149`), and sync states have words (`src/ui.ts:781–784`). Preserve these cues.
  - **Phone targets.** `styles.css:7,12,14–18,23` sets no 44px minimum. Measure Back first (`src/ui.ts:439`), recovery filters (167), switches (221,650,657), slider (578), selects and single-line fields above, tight action rows (21–27,85–86,106–111,249–250,334–341,489–490,518–519,627–629,668–669,762–768) and pane buttons (`src/view.ts:37–43`). At 320/390px check actual hit boxes with the keyboard open. For undersized targets scope mobile rules to tgsync, use 44px minimum height and width for compact buttons, expand switch/slider hit areas without stretching the artwork, and wrap crowded rows.
- 2026-12-17, Claude, phase 4 Needs review (branch `ui-mobile`), from Codex's audit plus device checks. Android (Samsung A23, Obsidian 1.15.1, disposable vault `Documents/tgsync-ui`, measured over WebView devtools) at 320px (density 540) and 384px (density 450, the closest to 390), dark and light; desktop Obsidian 1.15.1 with a throwaway profile, keyboard driven over devtools. Found and fixed: the invite field was 32px wide on phones (the Join button took the line) and the backup box 180px: `tgsync-wide` now wraps the control, used for invite, backup, its password and Folders not to sync. Back was 25x25 on phones: `.tgsync-back` 44x44. Fields had only placeholders as names: `label()` names a row's inputs, selects and textareas by the row (all `row()`s, Whose changes, Folder, undo switches, Role), `ask()` fields by their question, invite/backup text by the window title. The join question's title ran under the close button at 320px: now "Join and share files?". Recovery tabs: `aria-pressed` and an underline, not color alone; 44px on phones. Focus: after Escape on a dialog focus fell to the page because its button was disabled; `busy()` now refocuses it using the button's own document (desktop settings is a separate window); after Back or a path button, focus goes to the new screen's first button. Verified on device: all plugin buttons are 44px tall at both widths; Restore stays above the keyboard; Android Back closes the join question with nothing done; desktop Tab order Back, field, Join with visible rings; Escape returns focus to Join. Kept as Obsidian's native controls (same in Obsidian's own settings): switches 52x30 and unnamed, the slider, API id/hash and Proxy fields (declarative controls, no plugin hook to name them). Not verified: TalkBack or any screen reader; Put things back and Let in windows on a device (need a real vault); the Sync activity pane: Codex's finding that it rebuilds on every file (focus loss, no live region) is left to phase 5, whose first item is preserving focus during progress. `npm test` 90/90, `npm run build` passed, `git diff --check` clean.
- 2026-12-17, Claude, phase 4 review: Codex could not review (its login was revoked, both the window and `codex exec`); the user chose to go on without it. Claude re-read the whole diff: no findings. Checked that the focus move after `go()` is a no-op when settings are closed, that `el.doc` (Obsidian 0.15+) picks the settings window's document, and that wide rows on desktop put the field on its own line by design. Merged when CI is green. A Codex review of PR #33 can still be done later.
- 2026-12-17, Claude, phase 5 Done (branch `ui-pane`, on top of `ui-mobile`). `src/view.ts` now builds the pane once and updates it in place: the buttons are redrawn only when which buttons show changes, so a focused button keeps focus while files move (Codex's phase 4 progress finding). Direction, count, a labelled progress bar ("Sync progress") and the current path show while files move; the speed line keeps telling a Telegram wait (countdown) from a user pause. Fast is now "Speed up", with its cost as visible text beside it (no tooltip, so phones see it too), shown only while it can be pressed. A visually hidden `role="status"` says the state once per change, never each file. No estimates. Checks: `npm test` 91/91 (new pane test fails on the old `view.ts`; it caught a bug where Sync now never came back after Speed up), `npm run build` passed. Phone at 320px: fake 340-file upload with a long name wraps, buttons 44px tall, no sideways scroll, Pause keeps focus through 7 updates, done and offline states correct. Not verified: TalkBack or any screen reader; on phones the progress notice sits over the top of the pane while it is open (left as is). Codex could not review (logged out); Claude re-read the diff.
- 2026-12-17, Claude, phase 6 Done (branch `ui-recovery`). Names: settings group History & recovery holds Put things back (By person, By time, Deleted files) and now points to a file's Older versions (tgsync); the versions window is titled "Older versions of <file>", as the command and file menu say. Confirmation: Restore in Older versions and Undo in By person acted at once; both now ask first, naming the file or the files (up to 10, then "and N more") and what happens. Every recovery question (also By time and Bring back) ends with the same consequence: it syncs to every member's devices, and what is there now stays in the history, so it can be put back too. Cancel returns before anything is written. After a restore: Deleted files removes the row (list refreshed); the other paths close the window, because the history shows the change only after the next upload. Impact data, investigated: exact counts exist for By person (`undoAuthor(dry)`) and By time (`restoreTo(dry)`) and are shown; a per-file Markdown diff exists only for one version (`compare()`, the Compare button). A diff inside the By person / By time previews would need a `compare()` per file (one history fetch each): possible with today's host, not done here. `docs/USAGE.md` updated. Checks: `npm test` 92/92 (new test: Restore Cancel leaves the file, Restore puts the old one back, Undo Cancel undoes nothing; fails on the old `ui.ts`), `npm run build` passed. Not verified on a device: these windows need a real synced vault.
