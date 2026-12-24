# tgsync for Obsidian

[![CI](https://github.com/f0x1en/tgsync/actions/workflows/ci.yml/badge.svg)](https://github.com/f0x1en/tgsync/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

**End-to-end encrypted shared notes, synced through a private Telegram group.** Write with friends in the
browser, on a phone, or in Obsidian. Telegram stores the data but sees only ciphertext; there is no
server of our own. When two people edit the same note at once, both edits are kept.

**Try it now, no account needed:** <https://f0x1en.github.io/tgsync-web/?demo>
(demo mode: everything stays in your browser; open a second tab to play a second person)

- **Free storage:** Telegram keeps the files, as much as you like
- **Private:** end-to-end encrypted; keys never leave your devices
- **Collaborative:** syncs a few seconds after you type; concurrent edits merge
- **Recoverable:** older versions of any file, deleted files, the whole vault as it was
- **Roles:** owner, admin, editor, viewer; removing a member rotates the key
- **Everywhere:** web app and Obsidian plugin share one engine; Persian and English, light and dark
- Alpha: keep a copy of anything important

## Get started

- **In the browser:** open <https://f0x1en.github.io/tgsync-web/>, pick **Start a new vault**,
  **Join with an invite**, or **I have a key backup**, and log in to Telegram.
- **In Obsidian:** Settings → Community plugins → Browse → search **tgsync** → Install → Enable, then
  Settings → tgsync → **Join a vault** or **Start a vault**.

Step-by-step guide, roles and settings: [docs/USAGE.md](docs/USAGE.md).

## How it works

```
 your vault ──► this plugin: windows, settings, sync ──► tgsync-core ──►  sealed messages in
                                                         (Rust core inside)  your private group
```

This repository is the plugin only. The engine (encryption, merging, Telegram) and the wire format are in
[tgsync-core](https://github.com/f0x1en/tgsync-core), installed as a package pinned to one commit; the browser app is
[tgsync-web](https://github.com/f0x1en/tgsync-web). Code notes: [HACKING.md](HACKING.md).

## Security and limits

* Telegram (and anyone in the group without a key) cannot read or forge content. A malicious or
  compromised **member** has the vault key and can read everything and write anything until removed;
  records are signed, so the history shows who wrote what.
* Only admins can add or remove members, and viewers cannot write: every tgsync skips their changes
  (descriptors and records are signed; tgsync-core's PROTOCOL.md sections 11 and 12). In vaults
  made by older versions (v1) any member can, as before. Anyone who can post in the group can still
  post junk; it is skipped and reported.
* Telegram can delete or withhold messages. Dropped messages in an author's sequence are reported;
  replays are ignored; tampering fails authentication.
* Joining trusts the fingerprint in the invite, which you got from a member out of band (like Signal
  safety numbers).
* A removed member keeps what they already synced; they cannot read data written after the key
  rotation, and their new records are rejected.
* Your age secret key, Ed25519 signing key and Telegram login live in Obsidian's Keychain, per vault
  (in the browser: that browser's local storage). Obsidian encrypts the Keychain with the system's
  keychain on Windows, macOS and Linux with a keyring (GNOME, KDE). On Linux without one (Sway, i3,
  Hyprland) Obsidian keeps it as plain text; if a keyring is added later, Obsidian wipes the old
  Keychain and tgsync puts its keys back by itself. Back them up (Settings → tgsync → Telegram):
  losing them means losing access.
* Not synced: symlinks, files matching `.tgsyncignore`. Empty folders are synced. A renamed,
  moved or copied file uploads no content again (the group already has it).
* Vaults made by older versions (protocol v1) keep working in a compatible mode (no merging, no
  admins) (tgsync-core's PROTOCOL.md section 14).
* Automating a user account is a grey area under Telegram's ToS; keep traffic modest. The limiter
  caps sends at 18/min with >=1.2 s gaps, spaces downloads, honours FloodWait and slows itself
  down after one. Telegram does not publish exact limits.
  Each flood wait doubles the account's slow-down (sends, downloads and how often Obsidian looks
  for changes); every calm 10 minutes halve it again, down to the account's floor. The floor is
  what the account learned: each flood wait raises it 1.5x (a wait of 60 s or more: twice), up to
  8x, and every calm 3 days lower it one step, back to the set speed. Both are kept on the device,
  with the keys. Nothing about it is sent anywhere.
  The Sync activity pane (click the status bar, then Sync activity) shows the file syncing now, a progress bar, the
  slow-down, any Telegram wait, and the log (the last 500 lines, kept on this device). Pause holds syncing before the next file; Speed up (its cost is shown beside it) ignores the learned
  slow-down until that sync ends. Telegram's own waits always hold.
* Speed is bounded by Telegram and your network: ~100 MB took ~4 minutes each way through a proxy.

## Disclosures

* **Network use:** tgsync connects to Telegram's servers (MTProto: on computers over TCP, or the
  SOCKS/HTTP proxy you set; on phones over WebSocket, as web.telegram.org does) to store and fetch
  your vault's encrypted files in a private group. It connects nowhere else. No telemetry.
* **Account required:** a Telegram account. Starting a vault also needs a free Telegram API key
  (my.telegram.org); joining one does not (the invite brings it).
* **Outside the vault:** your keys and Telegram login are kept in Obsidian's Keychain, never in the
  vault files. tgsync reads no other files on your computer and never uses the clipboard.
* **Obsidian Sync:** tgsync never changes it. If it also syncs a vault tgsync syncs, tgsync warns once
  per start (two sync tools on one vault fight over every file).
* No ads, no payments.

## Build and test

```bash
npm install
make check                        # type check, main.js, tests
make install VAULT=~/my-vault     # copy the plugin into a vault
```
`TGSYNC_API_ID`/`TGSYNC_API_HASH` in the environment build your own key into a private build;
never publish such a build. Releases carry none.

## License

AGPL-3.0-or-later (see `LICENSE`). Change it and run it for others as a service: offer them your source.

Built by [@f0x1en](https://github.com/f0x1en).
