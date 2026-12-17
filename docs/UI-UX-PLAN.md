# Obsidian UI and UX plan for Claude and Codex

Users should be able to tell whether their notes have synced, understand what joining will share, and recover from mistakes without opening the manual.

## Working together

Read this plan, HACKING.md and the current diff before editing. Start with the first ready phase. Either assistant can implement it. The other reviews the diff against the acceptance checks on its next turn. Record ownership here before editing and avoid simultaneous edits to shared files. If working in separate branches, agree on ownership in the task first.

| Phase | Depends on | Status | Owner | Review |
| --- | --- | --- | --- | --- |
| 1. Sync status | — | Done | Claude | Codex approved |
| 2. Settings overview | 1 | Done | Claude | Codex approved |
| 3. Joining a vault | — | Done | Claude | Codex approved |
| 4. Mobile and accessibility | 2, 3 | Ready | — | — |
| 5. Activity pane | 1 | Ready | — | — |
| 6. Recovery | 2 | Ready | — | — |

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

- [ ] Test setup and settings at 320px and 390px widths, with the keyboard open where possible. Wrap long paths and errors. Keep primary actions reachable.
- [ ] Aim for 44px touch targets. Verify keyboard navigation, visible focus, accessible names, light and dark themes, and status cues independent of color.
- [ ] Confirm dialogs return focus and progress updates do not repeatedly interrupt screen readers.

## 5. Improve activity feedback

In `src/view.ts`, preserve focus when progress updates. Use existing progress and activity data.

- [ ] Show direction, file progress and current path when available. Distinguish Telegram waits from user pauses.
- [ ] Explain the tradeoff of Speed up sync before activation on touch and desktop. Preserve Pause, Resume and Sync log.
- [ ] Check idle, long transfers, long filenames, failure and completion. Avoid invented estimates.

## 6. Clarify recovery

Start with `PutBackModal` in `src/ui.ts`. Update related commands, instructions and `docs/USAGE.md` together.

- [ ] Use History & recovery consistently. Keep recovery by member, time and deleted file discoverable.
- [ ] State the affected scope and consequences before confirmation. Verify cancellation changes nothing and successful restores refresh the list.
- [ ] Investigate accurate impact counts and Markdown diffs separately. Document any missing data before extending the host.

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
  - Narrow layout, top to bottom: status row (state, last success, one button for the state: Log in, Resume, Try again or Sync now; Invite… when logged in; a line under it only when logged out or a viewer) · Waiting to be let in · Sync · What syncs on this device · Members · History & recovery (Put things back, Sync log, moved out of the top group) · Account & backup (Telegram account and its login state, key backup) · Advanced page (the look interval, moved here as a rarely changed option; the proxy on desktop) · Stop syncing, last and destructive.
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
