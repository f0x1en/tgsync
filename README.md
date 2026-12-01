# tgsync

**Obsidian Sync, but free.** Your vault lives in a private Telegram group, end-to-end encrypted.
Telegram stores it and sees only gibberish. Share a vault with friends; when two people edit the
same note, the edits merge.

- Free, unlimited storage (Telegram's)
- End-to-end encrypted: AES-256-GCM, keys never leave your devices
- Syncs by itself, a few seconds after you type; other devices' changes arrive within seconds
- Choose what syncs on each device (images, videos, PDFs, themes, plugins, folders…)
- Notes merge (CRDT); other files keep both versions, nothing is lost
- Older versions of any file, deleted files, the whole vault as it was: one click back
- Computers (Windows, macOS, Linux) and phones (Android, iPhone, iPad)

> Alpha. Try it on a copy of your vault first.

<p>
  <img src="docs/setup.png" alt="First screen: join a vault with an invite, or start a new one" width="560">
  <img src="docs/phone-join.png" alt="Joining on a phone: paste the invite, then log in" width="220">
</p>
<img src="docs/synced.png" alt="Once synced: status, history, what syncs on this device" width="560">

## Install (2 minutes, the same on a computer and a phone)

1. Install **BRAT**: open this link (paste it into your browser's address bar) →
   `obsidian://show-plugin?id=obsidian42-brat` → **Install** → **Enable**.
   (Or Settings → Community plugins → Browse → search BRAT.)
2. Install tgsync: open `obsidian://brat?plugin=f0x1en/tgsync` → **Add plugin**.
   (Or command palette → **BRAT: Add a beta plugin** → paste `f0x1en/tgsync`.)
3. Settings → Community plugins → enable **tgsync**. If Obsidian asks, turn off restricted mode first.

BRAT keeps it updated on every device. No BRAT? Download `main.js`, `manifest.json` and `styles.css` from the
[latest release](https://github.com/f0x1en/tgsync/releases/latest) into
`<vault>/.obsidian/plugins/tgsync/`.

## Use

Settings → tgsync asks one thing first: **Join a vault** (you have an invite) or **Start a vault**.

Starting (you, the owner):

1. **Get your Telegram API key** (once, 1 minute): my.telegram.org → API development tools →
   create an app (any name) → paste its api_id and api_hash into the two boxes.
2. **Log in to Telegram**: phone number, then the code Telegram sends you.
3. **Start**: makes the private group and uploads the vault.
4. **Copy invite** and send it to a friend (or to yourself, for your phone or another computer).

Joining (the new device): **Join a vault** → paste the invite → **Join** → phone number → code.
No API key: the invite brings it. The owner gets a window: *"Sam (f17d-13fd) asks to join"* →
**Let in**. The new device's vault fills up by itself.

The code next to a name tells two Sams apart: ask your friend which code they see.

Then just write. The status bar shows ✓ Synced; click it to sync now. Settings → tgsync has the
status, **What syncs on this device**, **Deleted files**, **Vault history**, the **Sync log**,
members, and **Stop syncing** (files stay; then join or start another vault there). Right-click a
file → **Older versions (tgsync)**. Removing a member changes the key: they can't read anything new.

**Two accounts on one computer** (say two vault windows): Settings → tgsync → Advanced →
Account, give each vault a name before logging in. **Telegram blocked?** Advanced → Proxy (desktop);
on a phone, use a VPN app.

**Phones:** install the same way (BRAT works on phones), then log in and join from an invite, like a
second computer. Keys and the Telegram login stay in that vault's Keychain on the phone (Obsidian's encrypted
secret storage; each vault on a phone logs in once): reinstalling Obsidian there means joining again. A phone reads each file whole while uploading it, so very big files need the memory.

## How it works

```
 your vault ──► plugin: lists files, talks to Telegram ──► Rust core (WebAssembly) ──► sealed messages in
                                                           crypto, merging, members      your private group
```

The group is an append-only log of encrypted messages; every device replays it the same way and
reaches the same files, no server deciding anything. If Telegram says "slow down", tgsync does,
then speeds back up by itself. Details: [PROTOCOL.md](PROTOCOL.md), [HACKING.md](HACKING.md).

## tgsync web (no Obsidian)

`web/` is the same vault in a browser: file tree, Markdown editor and preview (Persian and English),
search, members, history, deleted files, versions, import and export. No server of its own: a static
site that talks to Telegram over WebSocket and keeps the vault in the browser's private storage (OPFS).
Its vaults and invites work with the Obsidian plugin too. Installable as an app (PWA).

```bash
npm run web          # build web/dist/ (host it anywhere static, or: npx serve web/dist)
npm run web-test     # tests in headless Chromium
```

Add `?demo` to the address for demo mode: groups live in the browser instead of Telegram, so two tabs
can play two people without a Telegram account. The web build never carries an API key: the vault's
owner types theirs once, and invites bring it to new members. Keys are kept in the browser's
localStorage; a strict Content-Security-Policy and HTML-free note rendering keep scripts out.

## Security and limits

* Telegram (and anyone in the group without a key) cannot read or forge content. A malicious or
  compromised **member** has the vault key and can read everything and write anything until removed;
  records are signed, so the history shows who wrote what.
* Only admins can add or remove members (descriptors are signed; PROTOCOL.md section 11). In vaults
  made by older versions (v1) any member can, as before. Anyone who can post in the group can still
  post junk; it is skipped and reported.
* Telegram can delete or withhold messages. Dropped messages in an author's sequence are reported;
  replays are ignored; tampering fails authentication.
* Joining trusts the fingerprint in the invite, which you got from a member out of band (like Signal
  safety numbers).
* A removed member keeps what they already synced; they cannot read data written after the key
  rotation, and their new records are rejected.
* Your age secret key and Ed25519 signing key live in your user config dir (`0600` on Unix; per-user
  profile ACLs on Windows). Protect your disk, and back them up: losing them means losing access.
* Not synced: symlinks, files matching `.tgsyncignore`. Empty folders are synced. A renamed,
  moved or copied file uploads no content again (the group already has it).
* Vaults made by older versions (protocol v1) keep working in a compatible mode (no merging, no
  admins) (PROTOCOL.md section 14).
* Automating a user account is a grey area under Telegram's ToS; keep traffic modest. The limiter
  caps sends at 18/min with >=1.2 s gaps, spaces downloads, honours FloodWait and slows itself
  down after one. Telegram does not publish exact limits.
  Each flood wait doubles the account's slow-down (sends, downloads and how often Obsidian looks
  for changes); every calm 10 minutes halve it again, back to the set speed. It is kept in
  `<profile>/pace.json`.
* Speed is bounded by Telegram and your network: ~100 MB took ~4 minutes each way through a proxy.

## Disclosures

* **Network use:** tgsync connects to Telegram's servers (MTProto; on phones over WebSocket, as
  web.telegram.org does) to store and fetch your vault's encrypted files in a private group. It
  connects nowhere else. No telemetry.
* **Account required:** a Telegram account. Starting a vault also needs a free Telegram API key
  (my.telegram.org); joining one does not (the invite brings it).
* **Outside the vault:** your keys and Telegram login are kept in your user config folder (computers)
  or Obsidian's Keychain (phones), never in the vault files.
* **Obsidian Sync:** tgsync never changes it. If it also syncs a vault tgsync syncs, tgsync warns once
  per start (two sync tools on one vault fight over every file).
* No ads, no payments.

## Build it yourself

```bash
npm install
make plugin                       # Rust core -> WebAssembly, tests, main.js
make install VAULT=~/my-vault     # copy it into a vault
```
`TGSYNC_API_ID`/`TGSYNC_API_HASH` in the environment build your own key into a private build;
never publish such a build. Releases carry none.

## License

AGPL-3.0-or-later (see `LICENSE`). Change it and run it for others as a service: offer them your source.
