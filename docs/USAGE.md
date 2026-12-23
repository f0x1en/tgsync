# Using tgsync

How to start, join and use a vault, in the browser and in Obsidian. Back to the [README](../README.md).

## Use it in your browser

1. Open <https://f0x1en.github.io/tgsync-web/> on a phone or a computer. It is a website, not an app to install.
2. Pick a door: **Start a new vault**, **Join with an invite** a friend sent you, or **I have a key backup**.
3. Press **Log in and start** (or join, or restore): scan the QR code with Telegram on your phone (Settings → Devices → Link Desktop Device), or use your phone number and the code Telegram sends. On a phone, the number is used.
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
  <img src="setup.png" alt="The plugin's first screen: join a vault with an invite, start a new one, or restore a key backup" width="480">
  <img src="phone-join.png" alt="Joining on a phone: paste the invite, then log in" width="190">
</p>

### Install (1 minute, the same on a computer and a phone)

1. Settings → Community plugins. If Obsidian asks, turn off restricted mode first.
2. **Browse** → search **tgsync** → **Install** → **Enable**.
   (Or open `obsidian://show-plugin?id=tgsync`.)

Obsidian updates it like any community plugin. Without the store: download `main.js`, `manifest.json` and
`styles.css` from the [latest release](https://github.com/f0x1en/tgsync/releases/latest) into
`<vault>/.obsidian/plugins/tgsync/`.

### Use

Settings → tgsync asks one thing first: **Join a vault** (you have an invite) or **Start a vault**.

Starting (you, the owner):

1. **Get your Telegram API key** (once, 1 minute): my.telegram.org → API development tools →
   create an app (any name) → paste its api_id and api_hash into the two boxes.
2. **Log in to Telegram**: scan the QR code with Telegram on your phone (Settings → Devices → Link Desktop Device), or press **Use phone number instead**. On a phone: phone number, then the code Telegram sends you.
3. **Start**: makes the private group and uploads the vault.
4. **Invite…** shows the invite link, already selected, and its QR code: copy the link and send it to a
   friend (or to yourself), or scan the code with your phone's camera.

Joining (the new device): **Join a vault** → paste the invite → **Join** → scan the QR code (or phone number → code).
A mistyped invite is told at once, before logging in. No API key: the invite brings it.
**A device syncs nothing until you pick folders** (Settings → tgsync → **Synced folders** → **Add…**; hidden
folders too, and `.` for the whole vault). The list has the vault's folders, also those not on
this device yet: picking one brings down what was there before. Each asks first, with how many files come down.
Inside them, notes, canvases, bases, images and files with no extension (Makefile, LICENSE) sync; PDFs, audio, videos and
other types each have a switch (off at first).
Obsidian's own settings (main settings, appearance, themes, hotkeys, core and community plugins) have their own
switches under **Vault configuration sync**, all off at first; turning one on asks, then the vault's copy replaces this device's. The owner gets a window: *"Sam (f17d-13fd) asks to join"*, picks
a role and presses **Let in**. The new device's vault fills up by itself. A request sent from your own
Telegram account shows as *"Your device"*, with your role picked.
**Refuse**: tgsync does not ask again; as long as the request is in the group, Settings → tgsync → **Refused** can still let that person in.

Roles (Settings → tgsync → Members, one dropdown per person): **Owner** can do everything; **Admin**
lets people in, removes editors and viewers, switches them between the two; **Editor** reads and
changes notes; **Viewer** only reads (their changes stay on their device; everyone's tgsync skips them).

The code next to a name tells two Sams apart: ask your friend which code they see.

Then just write. The status bar shows ✓ Synced once a sync worked (↻ Checking… until then). Click it for Obsidian
Sync's menu: **Pause** (or **Resume**), **Version history** (of the open file; with none open, of the whole vault), **Sync activity**
(what syncs now, and the log of what synced, with filters: All, Errors, Skipped, Conflicts; and a search box) and **Sync settings**.
Settings → tgsync starts with **Remote vault** (the Telegram group, with **Disconnect…**: files stay; then join or
start another vault there), then the status, when it last synced, **Pause**, and the button that helps now (Sync now,
Resume, Try again or Log in) beside **Invite…**. Below, in Obsidian Sync's order: **Selective sync** (**Synced folders** and
**Excluded folders**, each picked from the vault's folders, then the file-kind switches), **Vault configuration sync**,
members, **History** (**Version history**, **Sync activity**), **Telegram** (account, key backup)
and **Advanced** (the proxy). **Version history** is one window: at the top a file or folder (empty: the whole vault),
whose changes (everyone, or one person) and what (all changes, only changes (no deletes, no new folders), or deleted files); on the left every change by day (one person's edits of one file, each sent less than 2 min after the last, are one change; a renamed note's changes under its earlier names too); on
the right what the chosen change did (the difference from the version before) with **Restore** (**Bring back** for a
deleted file), and **…** → **Go back to here** (that file or folder as it was right after this change). One person
picked: **Undo all** takes back their changes (owners: anyone's; admins: editors' and viewers'). Right-click a file →
**Open version history (tgsync)** opens it for that file. Every way of putting things back first says which files change and asks;
**Cancel** changes nothing. What it replaces stays in the history, and the change syncs to every member. Removing a member changes the key: they can't read anything new.

tgsync always syncs: your changes a few seconds after you stop typing, others' changes every 30 seconds
(longer when Telegram asks tgsync to slow down). No one can change their own role.
**Telegram blocked?** Advanced → Proxy (desktop);
on a phone, use a VPN app.

**Phones:** install the same way, then log in and join from an invite, like a second computer. A phone
reads each file whole while uploading it, so very big files need the memory.

**Keys:** each device keeps its keys and Telegram login in that vault's Keychain (Obsidian's secret storage),
never in the vault: each vault logs in once per device, and reinstalling Obsidian means joining again. Settings →
tgsync → **Telegram** → **Make a backup…** makes a backup locked with a password; with it, a new device gets the same access
(**I have a key backup**), with the same role, no one has to let it in, and the old device keeps working too, so a backup
can also add a second device; it can log in with another Telegram
account. The backup holds the keys, the Telegram API key and this vault's invite, not the Telegram login, the files
(they download again) or this device's settings. Restore works only on a device with no vault set up yet, and needs
the password: a lost password cannot be recovered. **A lost or stolen device keeps working with the same keys** after
you restore them elsewhere; to stop it: end its session in Telegram → Settings → Devices, and ask the vault's owner for a new
invite (the old one lets anyone with the keys join again). This does not help if someone copied the keys off it. On Linux without a keyring (Sway, i3, Hyprland) Obsidian shows *"Secrets are stored
without encryption"*; tgsync still works, and keeps its keys if you add a keyring later.

<img src="synced.png" alt="The plugin once synced: status, history, what syncs on this device" width="560">
