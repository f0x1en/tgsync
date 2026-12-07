# tgsync

Shared notes that sync through a private Telegram group, end-to-end encrypted. Telegram stores them and
sees only gibberish. Write with friends in your browser, on your phone, or in Obsidian; when two people
edit the same note at once, both edits stay.

**Try it now, no account needed:** <https://f0x1en.github.io/tgsync/?demo>
(demo mode: everything stays in your browser; open a second tab to play a second person)

<p>
  <img src="docs/web-note.png" alt="A note open in tgsync web: the file list on a dark spine, the note on dotted paper" width="620">
  <img src="docs/web-phone.png" alt="The same note on a phone, with the formatting bar" width="170">
</p>
<p>
  <img src="docs/web-persian-dark.png" alt="A Persian note in dark mode, right to left" width="395">
  <img src="docs/web-home-dark.png" alt="The home page: each vault is a notebook cover" width="395">
</p>

- Free: Telegram keeps the files, as much as you like
- End-to-end encrypted (AES-256-GCM); keys never leave your devices
- Syncs by itself a few seconds after you type; notes merge, other files keep both versions
- History: older versions of any file, deleted files, the whole vault as it was
- Persian and English, light and dark, phones and computers
- Alpha: keep a copy of anything important

## Use it in your browser

1. Open <https://f0x1en.github.io/tgsync/> on a phone or a computer. To keep it as an app: on Android
   (Chrome) menu, **Install app**; on an iPhone (Safari) **Share**, **Add to Home Screen**; on a computer
   the install icon in the address bar.
2. Name a vault, then **start** it, or **join** a friend's with the invite they sent you.
3. Log in to Telegram: phone number, then the code Telegram sends.
   Starting a vault also needs a free Telegram API key, once (my.telegram.org, API development tools);
   joining does not, the invite brings it.
4. Write. The dot next to the vault's name shows the sync state; tap it to sync now. Invite people
   from the vault's menu, **Members**.

Nothing to install or host: the site is a static page, your notes live in your browser's private storage
and, encrypted, in your Telegram group. Where Telegram is blocked, syncing needs a VPN (the page itself
loads anyway).

## Use it in Obsidian

The same vaults and invites work in the Obsidian plugin, on computers and phones.

<p>
  <img src="docs/setup.png" alt="The plugin's first screen: join a vault with an invite, or start a new one" width="480">
  <img src="docs/phone-join.png" alt="Joining on a phone: paste the invite, then log in" width="190">
</p>

### Install (2 minutes, the same on a computer and a phone)

1. Install **BRAT**: open this link (paste it into your browser's address bar) →
   `obsidian://show-plugin?id=obsidian42-brat` → **Install** → **Enable**.
   (Or Settings → Community plugins → Browse → search BRAT.)
2. Install tgsync: open `obsidian://brat?plugin=f0x1en/tgsync` → **Add plugin**.
   (Or command palette → **BRAT: Add a beta plugin** → paste `f0x1en/tgsync`.)
3. Settings → Community plugins → enable **tgsync**. If Obsidian asks, turn off restricted mode first.

BRAT keeps it updated on every device. No BRAT? Download `main.js`, `manifest.json` and `styles.css` from the
[latest release](https://github.com/f0x1en/tgsync/releases/latest) into
`<vault>/.obsidian/plugins/tgsync/`.

### Use

Settings → tgsync asks one thing first: **Join a vault** (you have an invite) or **Start a vault**.

Starting (you, the owner):

1. **Get your Telegram API key** (once, 1 minute): my.telegram.org → API development tools →
   create an app (any name) → paste its api_id and api_hash into the two boxes.
2. **Log in to Telegram**: phone number, then the code Telegram sends you.
3. **Start**: makes the private group and uploads the vault.
4. **Copy invite** and send it to a friend (or to yourself, for your phone or another computer).

Joining (the new device): **Join a vault** → paste the invite → **Join** → phone number → code.
No API key: the invite brings it. The owner gets a window: *"Sam (f17d-13fd) asks to join"*, picks
a role and presses **Let in**. The new device's vault fills up by itself. A request sent from your own
Telegram account shows as *"Your device"*, with your role picked.

Roles (Settings → tgsync → Members, one dropdown per person): **Owner** can do everything; **Admin**
lets people in, removes editors and viewers, switches them between the two; **Editor** reads and
changes notes; **Viewer** only reads (their changes stay on their device; everyone's tgsync skips them).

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

<img src="docs/synced.png" alt="The plugin once synced: status, history, what syncs on this device" width="560">

## How it works

```
 your vault ──► plugin: lists files, talks to Telegram ──► Rust core (WebAssembly) ──► sealed messages in
                                                           crypto, merging, members      your private group
```

The group is an append-only log of encrypted messages; every device replays it the same way and
reaches the same files, no server deciding anything. If Telegram says "slow down", tgsync does,
then speeds back up by itself. Details: [PROTOCOL.md](PROTOCOL.md), [HACKING.md](HACKING.md).

## tgsync web, for developers

`web/` is the browser version: file tree, live-preview Markdown editor (vim keys optional), search,
members, history, deleted files, versions, import and export. No server of its own: a static site that
talks to Telegram over WebSocket and keeps the vault in the browser's private storage (OPFS). A strict
Content-Security-Policy and HTML-free note rendering keep scripts out. The web build never carries an API
key: the vault's owner types theirs once, and invites bring it to new members.

```bash
npm run web          # build web/dist/ (any static host works; GitHub Pages publishes it from CI)
npm run web-dev      # while working: serves web/dist/ and reloads the tab on every save (open the printed address + ?demo)
npm run web-test     # storage and sync tests in headless Chromium
npm run web-e2e      # two people in headless Firefox (demo mode): screenshots in web/dist-shots/
```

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
  for changes); every calm 10 minutes halve it again, down to the account's floor. The floor is
  what the account learned: each flood wait raises it 1.5x (a wait of 60 s or more: twice), up to
  8x, and every calm 3 days lower it one step, back to the set speed. Both are kept in
  `<profile>/pace.json`. Nothing about it is sent anywhere.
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
