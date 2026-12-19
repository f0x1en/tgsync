# Plan: tgsync settings like Obsidian Sync (Telegram as the server)

Repo: `/home/user/vaults/code/tgsync`, branch `phone-demo-fixes`. Written 2026-12-19.
Resume: `/where-am-i`, then read this file. Durable copy: `docs/SETTINGS-PLAN.md` (step 0).

## Context

- The user wants tgsync to feel like an Obsidian Sync replacement. Today the settings page "does not click".
- Obsidian Sync's settings were studied from its help pages (setup, settings, collaborate, version-history). There were no screenshots: the pages name images only by filename, and the selective-sync and status pages return 404.
- A blind review of the 4 unpushed commits (`origin/phone-demo-fixes..HEAD`) found 6 bugs (R1-R6 below). The fixes go into this plan.
- State at the start: 4 commits ahead of origin, not pushed. The last one is `30bee5e` (count only files this device lacks). 94/94 tests pass, store-check is clean.

## Decisions (user, 2026-12-19)

- Default stays: **nothing syncs until folders are picked**. Not like Obsidian Sync. "." = whole vault.
- Bring back the **file-kind switches** in Obsidian's style. Default: images and files with no extension on (the noext switch, user decision 2026-12-17); PDFs, audio, videos and other types off. Notes, canvas and base files always sync.
- Add **vault configuration switches** like Obsidian's, **all off** by default.
- Turning a config switch on: the vault's copy replaces this device's. No conflict copies.
- No push, CI or review until the user says "checkpoint" (memory `tgsync-test-before-push`).

## Conflicts: how tgsync handles them (no change planned)

- Notes (`.md`): two devices editing at once get one merged note through Loro (CRDT, `PROTOCOL.md` section 13). This equals Obsidian's "automatically merge".
- Other files (images, PDFs, JSON): both versions are kept. The other one becomes `name (conflict <code> <date>).ext`, and the Sync log says so (`src/main.ts:340`).
- Obsidian settings: joining replaces this device's settings with the vault's (`host/src/vault.ts:247`). Step 4 does the same when a config switch is turned on.
- Obsidian has a "Conflict resolution" choice (merge or conflict file). It is not added here. It can be a later question.

## Steps

Rule for every step: write the test first and run it to see it fail. Then change the code, run `npm test`, and commit. One commit per step. Do not push.

0. **Save this plan** to `docs/SETTINGS-PLAN.md` and commit it. Update the handoff note (`/park`) so it points to that file.

1. **"." with other folders (R2)**. `src/choices.ts` `deviceIgnore`: when a whole-vault entry exists, add only the skip rules and no folder "ways". `src/ui.ts` `folderRow`: once "." is in Synced folders, Add… offers no other synced folders.
   - Test (`test/plugin.test.ts`, the "synced folders" test): `deviceIgnore([".", "A/B"], [])` syncs `A/x.md`, `A/B/y.md` and `n.md`.

2. **File-kind switches back**. Restore `CHOICES` (kinds only: images, audio, video, pdf, other) and the kind rules from `git show a3f5cee^:src/choices.ts`. "Files with no extension" folds into "other". Setting `skip: string[]`, default `["audio","video","pdf","other"]` (`src/main.ts` `DEFAULTS`). Kind rules come first, folder rules after them (the old code explains why: `!*/`). The UI is a "Selective sync" group of toggles.
   - Tests: with `folders ["Work"]` and the default skip: `Work/a.png` syncs, `Work/a.pdf` does not, `top.png` does not, `Work/Makefile` does not. With "other" on, `Work/x.zip` syncs.

3. **Vault configuration switches** (all off by default), in Obsidian's names and order:
   - Main settings: `app.json`
   - Appearance: `appearance.json`
   - Themes and snippets: `themes/`, `snippets/`
   - Hotkeys: `hotkeys.json`
   - Active core plugin list: `core-plugins.json`
   - Core plugin settings: other top-level `*.json`
   - Active community plugin list: `community-plugins.json`
   - Installed community plugins: `plugins/`

   Setting `config: string[]` (the switches turned on). The config folder leaves the folder picker (`folders()` in `src/ui.ts` skips `app.vault.configDir`). In the rules it stays hidden even with "." picked; only the switches let files back in. `defaultIgnore` keeps `plugins/tgsync/` and `workspace*.json` out.
   - Tests: "." alone does not sync `.obsidian/app.json`. Hotkeys on syncs only `hotkeys.json`. Installed plugins on never syncs `plugins/tgsync/`.

4. **Turning a config switch on takes the vault's copy (R3)**. Move the loop at `host/src/vault.ts:247-251` into one `Vault` method. Call it from `join` (as now) and from the plugin when a config switch goes from off to on, before `writeChoices`. A confirm dialog says: "The vault's <name> replaces this device's."
   - Test: bob has his own `hotkeys.json`, alice's differs. Bob turns Hotkeys on and syncs: bob has alice's file, and no conflict copy exists.

5. **Migration from 0.3.29 (R1)**. In `onload` (`src/main.ts:76-77`): if the saved data has no `folders` key and the vault is set up:
   - `folders: ["."]`
   - `skipFolders` text becomes a list (exists)
   - kind entries of the old `skip` stay; `noext` becomes `other`
   - old config kinds (`appearance`, `hotkeys`, `plugins`, `settings`) not in `skip` become config switches on

   Then save and `writeChoices`.
   - Test: load `{ skip: ["audio"], skipFolders: "Old" }`. Everything syncs except `Old/` and audio, and the Appearance switch is on.

6. **Count and texts (R4, R6)**. The Add… count counts only file nodes (not `dir`), not ignored by the would-be rules (`makeIgnore` of the new `deviceIgnore`), and not on this device (done in `30bee5e`). Viewers do not see the "uploaded" sentence (`p.readOnly`).
   - Test (R7): drive Add… through the settings stub: pick a folder, check the confirm text and the count, and check that "." replaces the list. If the stub cannot catch the confirm modal, add a small catch in the test file only.

7. **`known()` without Telegram (R5)**. After each sync, the plugin keeps `me` and `paths` from the same `use()` call in `syncOnce` (`src/main.ts:312`). `known()` (`src/setup.ts:260`) returns them, and calls `use()` only before the first sync.
   - Test: after one sync, with the transport failing, `known()` still returns the paths.

8. **Settings page in Obsidian Sync's order and names** (`src/ui.ts` `synced()`):
   - Status row: Sync now / Resume, Invite (as now)
   - Waiting to be let in (as now)
   - **Selective sync**: Synced folders, Excluded folders (renamed from "Folders not to sync"), kind toggles
   - **Vault configuration sync**: the 8 toggles
   - **Members** (as now)
   - **Deleted files**: View; **Version history**: View (the Put things back window); **Sync log**: View
   - **Telegram**: account, key backup; Advanced page
   - **Disconnect** (renamed from "Stop syncing", same behavior)

   Add a file-menu item "Open version history" (`workspace.on("file-menu")`) that opens the existing `VersionsModal`. Keep the search aliases.

9. **Docs and phone build**. Update `docs/USAGE.md`. Run `npm test` and `scripts/store-check.sh`. Then `make phone` (adb; if the device is not found: `adb kill-server; adb start-server`). The user tests on the phone.

10. **At the user's "checkpoint" only**: push (SSH rules in CLAUDE.md), CI on PR #39, blind subagent review of the new commits, fix, merge when green, release 0.3.30 (version bump to main and a tag, no PR wait).

## Verification

- Each step: its new test fails first, then passes. `npm test` stays fully green.
- End: `npm test`, `scripts/store-check.sh`, `make phone`.
- Phone checklist for the user (vault `c`):
  1. Fresh settings: nothing syncs, and all config switches are off.
  2. Pick "." and check the count.
  3. Turn on PDFs and check that a PDF arrives.
  4. Turn on Hotkeys and check that the vault's hotkeys replace the phone's, with no conflict file.
  5. Remove the leftover "/" button.

## Time

About 3 to 4 hours of Claude work for steps 0 to 9, plus about 15 minutes of phone testing by the user.
