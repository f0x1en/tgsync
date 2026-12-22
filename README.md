# tgsync

[![CI](https://github.com/f0x1en/tgsync/actions/workflows/ci.yml/badge.svg)](https://github.com/f0x1en/tgsync/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

**End-to-end encrypted shared notes, synced through a private Telegram group.** Write with friends in the
browser, on a phone, or in Obsidian. Telegram stores the data but sees only ciphertext; there is no
server of our own. When two people edit the same note at once, both edits are kept.

**Try it now, no account needed:** <https://f0x1en.github.io/tgsync-web/?demo>
(demo mode: everything stays in your browser; open a second tab to play a second person)

<p>
  <img src="docs/web-note.png" alt="A note open in tgsync web: the file list on a dark spine, the note on dotted paper" width="620">
  <img src="docs/web-phone.png" alt="The same note on a phone, with the formatting bar" width="170">
</p>
<p>
  <img src="docs/web-persian-dark.png" alt="A Persian note in dark mode, right to left" width="395">
  <img src="docs/web-home-dark.png" alt="The home page: each vault is a notebook cover" width="395">
</p>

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

## Engineering highlights

- **One Rust core, two front ends.** Crypto, the operation log, replay and merging live in a sans-IO Rust
  crate (`core/tgsync-core`: no I/O, every input such as keys, nonces and the clock is an argument). It
  compiles to WebAssembly and runs unchanged in the Obsidian plugin and in the browser.
- **Telegram as an untrusted, append-only log.** Every change is a sealed, signed message in a private
  group. Each device replays the log the same way and reaches the same files: no server decides anything.
  The wire format is specified in [PROTOCOL.md](PROTOCOL.md), with test vectors in `spec/`.
- **Standard cryptography, no home-made primitives.** age (X25519) to wrap vault keys per member, AES-256-GCM
  with HKDF-derived subkeys for content, Ed25519 signatures on records and membership descriptors.
  Removing a member rotates the key; replays are ignored, dropped messages reported, tampering rejected.
- **Conflict-free merging.** Text notes merge with [Loro](https://loro.dev) (a CRDT), so concurrent edits
  converge on every replica; other files keep both versions. A note renamed on one device is renamed on
  the others; the same new note made on two devices (a daily note) becomes one.
- **Deterministic simulation testing.** `core/tgsync-sim` runs N clients against a fake Telegram group
  with injected faults. A seed picks every action and fault, so any failure replays exactly; after each
  run every replica must hold the same tree and every disk must match it.
- **Good citizen on a rate-limited API.** Sends are capped and spaced; each Telegram flood wait slows the
  account down, and each account learns a lasting floor from its own waits, kept across restarts.
  No telemetry.
- **A static web app with no backend.** TypeScript, CodeMirror 6 live-preview editor, the vault in the
  browser's private file system (OPFS), Telegram over WebSocket (MTProto via mtcute), a strict
  Content-Security-Policy and HTML-free note rendering. Hosted on GitHub Pages.
- **Tested at every layer.** Rust unit tests and shared test vectors, TypeScript tests for the plugin and
  host, browser storage and sync tests, and an end-to-end run of two people in headless Firefox that checks
  its screens with axe-core for accessibility problems. CI runs `cargo test`, 2000 simulation seeds,
  clippy and rustfmt, the TypeScript tests on Linux and Windows, the browser tests, and a check
  that the committed WebAssembly build matches its source.

## How it works

```
 your vault ──► plugin or web app: files, UI, Telegram ──► Rust core (WebAssembly) ──► sealed messages in
                                                            crypto, op log, merging     your private group
```

| Part | Language | Path |
| --- | --- | --- |
| Core: crypto, op log, replay, merging | Rust | `core/tgsync-core` |
| Deterministic simulator | Rust | `core/tgsync-sim` |
| WebAssembly bindings | Rust | `core/tgsync-wasm` |
| Host: files, Telegram client, pace | TypeScript | `host/` |
| Obsidian plugin | TypeScript | `src/` |
| Web app | TypeScript | [tgsync-web](https://github.com/f0x1en/tgsync-web) (its own repo; uses this one as a submodule) |

More: [PROTOCOL.md](PROTOCOL.md) (wire format and replay rules), [HACKING.md](HACKING.md) (code tour).

## Security and limits

* Telegram (and anyone in the group without a key) cannot read or forge content. A malicious or
  compromised **member** has the vault key and can read everything and write anything until removed;
  records are signed, so the history shows who wrote what.
* Only admins can add or remove members, and viewers cannot write: every tgsync skips their changes
  (descriptors and records are signed; PROTOCOL.md sections 11 and 12). In vaults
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
  admins) (PROTOCOL.md section 14).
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
make plugin                       # Rust core -> WebAssembly, tests, main.js
make install VAULT=~/my-vault     # copy the plugin into a vault
npm test                          # TypeScript tests (plugin and host)
cd core && cargo test             # Rust core, against the shared test vectors
cargo run --release -p tgsync-sim -- --seeds 200   # deterministic multi-client simulation (from core/)
```
`TGSYNC_API_ID`/`TGSYNC_API_HASH` in the environment build your own key into a private build;
never publish such a build. Releases carry none.

## License

AGPL-3.0-or-later (see `LICENSE`). Change it and run it for others as a service: offer them your source.

Built by [@f0x1en](https://github.com/f0x1en).
