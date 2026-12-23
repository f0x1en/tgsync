# tgsync protocol, versions 1 to 3

What two tgsync programs must agree on to share a vault. Sections 1-10 are version 1 (the original
Python CLI wrote it). Sections 11-13 add version 2: admins, signed records, notes merged
with Loro; section 11 also has descriptor version 3 (viewers, who read only); the Rust core (`core/`) is its reference and also reads and writes version 1 vaults
(section 14). `spec/vectors.json` holds fixed examples; the TypeScript and Rust code
test against them. `spec/vectors_v2.json` is a fixed v2 log with the state each
person must reach from it (regenerate with `cargo run -p tgsync-sim --bin make_vectors_v2`).

Local state (cursor, synced hashes, history) is private to each implementation and not part of
this document. Only the messages in the group are shared.

Notation: `||` is byte concatenation. `u32be(n)` is 4 bytes, big-endian. Text is UTF-8.
`b64` is standard base64 with padding. `b64url` is URL-safe base64 without padding. `hex` is lowercase.

## 1. Transport

The group is an ordered list of messages. Each message has an integer id (strictly increasing),
a one-letter **kind** and a byte body.

| Kind | Name | Body |
|---|---|---|
| `d` | descriptor | JSON, plaintext (section 4) |
| `r` | record | sealed (section 5) |
| `c` | chunk | sealed (section 6) |
| `j` | join request | JSON, plaintext (section 7) |

- **Telegram:** a private supergroup. Each tgsync message is a document (file name `x.bin`, sent as
  a document, not as media) with caption exactly `tgs1:` + kind. Messages with any other caption,
  or without a document, are not tgsync messages and are skipped. Message id = Telegram message id.
- **Sandbox** (development only): a folder; each message is a file `<id, 8 digits zero-padded>.<kind>`.
  The link is `sandbox:<absolute folder path>`.

Readers process messages in id order. Unknown kinds are skipped.

## 2. Crypto primitives

**Vault key:** 32 random bytes per **epoch** (integer, starts at 1, +1 on each member removal).
A key ring maps epoch -> key. New data is always sealed with the highest epoch.

**Subkey:** `HKDF-SHA256(ikm = vault_key, salt = empty (= 32 zero bytes), info = "tgsync/v1/" || purpose || 0x00 || ctx, length 32)`.

**Seal** (`purpose`, `ctx`, `plaintext`) with epoch `e`:
```
header = "TGS1" || u32be(e)                         # 8 bytes
nonce  = 12 random bytes
aad    = header || purpose || 0x00 || ctx
blob   = header || nonce || AES-256-GCM(subkey(key[e], purpose, ctx), nonce, plaintext, aad)   # ct || 16-byte tag
```
**Open:** check length >= 36, magic `TGS1`, that the ring has epoch `e`, then decrypt with the same aad.
Any failure means the blob is rejected.

| Use | purpose | ctx |
|---|---|---|
| record | `record` | empty |
| chunk | `chunk` | `<file_id>:<index>:<count>` |
| roster | `roster` | vault id |
| descriptor proof | `descproof` | `<vault_id>:<epoch>` |

**mac**(key, parts...) = `HMAC-SHA256(key, u32be(len(p1)) || p1 || u32be(len(p2)) || p2 ...)`.

**Fingerprint** of a key: `hex(SHA256("tgsync/fingerprint/v1" || key))[:20]`, split into 5 groups of 4
separated by single spaces. The vault's fingerprint is that of the epoch-1 key (if held), else of the
lowest epoch held.

## 3. People

Each person has an **age X25519 identity** (`AGE-SECRET-KEY-1...`, public recipient `age1...`).
- **member id** = `hex(SHA256(recipient))[:16]`.
- **short code** (read aloud to confirm a join request) = first 8 hex chars of the member id as `xxxx-xxxx`.
- **wrap** = standard age encryption to one recipient (binary format, not armored).

## 4. Descriptor (kind `d`)

Says who the members are and gives each of them the vault keys. Canonical JSON:
**keys sorted, separators `,` and `:` with no spaces, ASCII only** (all values are ASCII).

```json
{"created": 1762850000, "epoch": 2, "keycheck": "<hex>", "members": [{"id": "<member id>", "wrapped": "<b64>"}],
 "proof": "<b64>", "proof_epoch": 1, "roster": "<b64>", "v": 1, "vault_id": "<16 hex>"}
```
- `wrapped` = b64(wrap(recipient, JSON `{"keys": {"<epoch>": "<b64 key>", ...}}`)): every epoch key the vault has.
- `roster` = b64(seal(`roster`, vault_id, JSON `[{"id", "recipient", "name"}, ...]`, epoch)).
- `keycheck` = hex(mac(key[epoch], "descriptor", vault_id, str(epoch))).
- `proof_epoch` = `epoch` when adding a member; `epoch - 1` when the key was rotated (member removed).
- `proof` = b64(seal(`descproof`, `"<vault_id>:<epoch>"`, SHA256(canonical JSON of all other fields), proof_epoch)).

**Accepting a descriptor** (with our identity and our current ring):
1. Parse; `v` must be 1; all fields above present. If we know the vault id, it must match.
2. If our ring is not empty and `epoch` < our highest epoch: reject (replay).
3. Find our member id in `members`. Not there -> the descriptor **excludes us** (result: none). If our ring
   is not empty, first verify `proof` with our ring as in step 6 (the proof epoch must be one we hold);
   if that fails, reject it. Otherwise anyone who can post in the group could make us believe we were
   removed. (Python and the TypeScript engine skip this check; the Rust core does it.)
4. Unwrap our keys. They must contain `epoch`. Every epoch we already hold must have the same key, else reject.
5. Check `keycheck`. `proof_epoch` must be `epoch` or `epoch - 1`.
6. Verify `proof` (open it, compare to the digest of the body without `proof`):
   - with our existing ring, if it is not empty (the proof epoch must be one we already hold);
   - with the keys from this descriptor, if we hold no keys yet (joining: trust on first use;
     the invite's fingerprint is the out-of-band check).
7. Add the keys to the ring, open the roster: that list is now the member list.
8. Vaults with admins (section 11): the ids in `members` must be exactly the ids of the roster's members.
   Joining (we held no keys): the descriptor must also be valid in the membership history (section 12), and
   no earlier descriptor signed by an admin may have changed the key to one these keys lack. Else reject it
   and forget its keys. A `v: 1` vault has no admins, so there is nothing to check there.

Creating a vault: random 8-byte vault id (hex), epoch 1 key, a descriptor with the creator as only member.
Adding a member: same keys, roster + new member, `proof_epoch = epoch`.
Removing a member: new epoch key, roster without them, `proof_epoch = old epoch`.
Any current member may post descriptors.

## 5. Record (kind `r`)

One batch of file operations from one author. Body = seal(`record`, empty, plain), where
```
plain  = u32be(len(header)) || header || payload
header = JSON {"v": 1, "author": "<member id>", "seq": <int>, "ts": <unix seconds, float>, "entries": [...]}
```
`payload` holds the bytes of small files, back to back. Readers must accept any key order and spacing.

- `seq` starts at 1 per author and goes up by 1 per record.
- At most 500 entries and about 4 MiB of payload per record (writer limits; readers accept more).

**Entries:**

| op | fields | meaning |
|---|---|---|
| `put` | `path`, `sha`, `size`, `mtime`, `base`, `blob` | file content is now `sha` (hex SHA-256 of the bytes) |
| `delete` | `path`, `base` | file deleted |
| `mkdir` | `path` | empty folder exists |
| `rmdir` | `path` | empty folder removed |

- `base` = the sha the author last synced for that path, or `null` for a new file.
- `mtime` = float unix seconds (the file's modification time).
- `blob` describes where the content is:
  - small file: `{"file_id": "<16 hex>", "chunks": null, "inline": [offset, length]}`: the bytes are
    `payload[offset : offset+length]` of the record message `payload_msg`;
  - big file: `{"file_id": "<16 hex>", "chunks": [msg ids], "chunk_size": n, "inline": null}`;
  - optional `payload_msg`: message id of the record that holds the inline payload. **Absent means
    this record.** A writer that re-uses content the group already has (rename, move, copy) copies the
    existing node's `blob` including its `payload_msg`, and sends no data.
- Small file = 256 KiB or less (writer choice; readers handle both forms).
- Readers always check SHA-256 of the downloaded bytes against `sha`.

## 6. Chunk (kind `c`)

Body = seal(`chunk`, `"<file_id>:<index>:<count>"`, bytes). A big file is `count` chunks of
`chunk_size` bytes (the last may be shorter), each its own message, sent **before** the record that
references them. Writer default chunk size: 32 MiB.

## 7. Join request (kind `j`) and invite code

Join request body (plaintext, from someone with no key yet):
`{"v": 1, "vault": "<vault id>", "recipient": "age1...", "name": "<at most 40 chars>"}`.
Ignore if malformed or the recipient does not start with `age1`. A member approves by posting a
descriptor that adds the recipient, after both sides compare the short code. Latest request per
recipient wins; requests from current members are ignored.

Invite code (shared out of band, e.g. in a chat): `"tgsync1-" || b64url(JSON {"l": "<group link>", "v": "<vault id>", "f": "<fingerprint>", "a": [api_id, "api_hash"]})`.
`a` is optional (Telegram app credentials). Whitespace inside a pasted code is removed before decoding.

## 8. Paths

Vault paths are relative, `/`-separated, NFC-normalized. A path is **unsafe** (entry skipped) if:
empty or longer than 240 chars; starts with `/` or a drive letter `X:`; contains `< > : " | ? * \`
or a control char (0x00-0x1f); has an empty, `.` or `..` component; a component ends with `.` or
space; a component's part before the first `.` is a reserved Windows name (`CON PRN AUX NUL COM1-9 LPT1-9`,
any case); the first component is `.tgsync` or `.git`; it ends with `.tgsync-tmp`. (The Rust core
compares these last two in any case, since `.TGSYNC` is the same folder as `.tgsync` on macOS and
Windows; Python and the TypeScript engine compare them exactly.)

**Conflict copy name** for `path` written by `author` (member id) at `ts`:
`<dir>/<stem> (conflict <author[:6]> <YYYY-MM-DD HHMM in UTC of ts>)<ext>`, where ext is the last
`.xxx` of the file name (none if no dot, and a leading dot does not count, as Python `splitext`).
The copy's path may be longer than 240 characters; it is never shortened, since every client must get the same name.
If that name is taken (lowercase comparison, section 9), use `author[:5] + "2"`, then `"3"`, ... in place of `author[:6]`.

**Ignore rules** (gitignore syntax, not synced): the built-in list in `ts/src/paths.ts`
(`DEFAULT_IGNORE`) plus the vault's `.tgsyncignore` file. `.tgsyncignore` itself is synced.

## 9. Replay: turning the log into the file tree

Every client applies the same messages in the same order, so all reach the same tree,
including the same conflict-copy names. The tree maps path -> node `{sha, size, mtime, blob, author, msg_id}`;
folders are nodes with `sha = "dir"`. Path clashes are checked case-insensitively, meaning
**Unicode lowercase** (Python `str.lower()`, JavaScript `toLowerCase()`; not `casefold`, so `ß` and `ss` differ).

For each message after the last processed id:
- **`d`:** first, a descriptor whose content (everything but `proof`) equals one earlier in the log
  is a re-post (anyone can forward one): skip it. Adding a member keeps the epoch, so the epoch check
  alone would let an old add bring back an old member list. Otherwise accept (section 4). Excludes
  us and we already used this vault -> we were removed: stop applying records. Excludes us and we
  never synced -> forget keys (a later re-add is a fresh join).
  Rejected -> record a problem, continue.
- **`r`:** if we hold no keys, or the record's epoch (header bytes 4-8) is one we do not hold yet:
  stop advancing the cursor here (read it again once a descriptor gives the key). Else open it.
  Unreadable -> problem. `seq` <= last seq seen from that author -> duplicate, skip whole record.
  `seq` > last + 1 -> problem "gap" (still applied). Then apply each entry:
  - Unsafe path or missing fields -> skip the entry.
  - **put:** node = entry, `author`, `msg_id` = this message, `blob.payload_msg` = this message unless present.
    - another node's path equals this one case-insensitively but not exactly -> conflict;
    - no node, or current sha == new sha (no change), or current sha == `base` -> set node;
    - else -> conflict: node goes to the conflict-copy path, the original stays.
  - **delete:** only if current node's sha == `base`; else ignored (an edit beats a delete).
    (Rust core: never a folder node; folders go with `rmdir`. A `put` with sha `dir` or a negative
    size is skipped.)
  - **mkdir:** only if no node at that path (exact or case-insensitive); creates a folder node.
  - **rmdir:** only if the current node is a folder.
- **`c`, `j`:** nothing to apply.

**Materialize** (write the tree to disk): write each file whose disk content differs from the tree,
unless the disk copy has local edits not yet pushed (then leave it; the next push sorts it out).
Delete files that left the tree (only if unchanged locally); one whose name differs only in case from a
file to write is deleted first, since both names are one file on macOS, Windows and Android. Create folder nodes; remove folders that
left the tree if empty. When removing a file leaves empty parent folders, remove them too, but never
a folder that is a folder node. Write files via a temporary name (`<name>.tgsync-tmp`) and rename.

**Push** (local -> group): compare disk with what was last synced: changed or new files -> `put`
(with `base`), missing files -> `delete`, new empty folders -> `mkdir`, missing synced folders -> `rmdir`.
A file whose content the tree already has at that path is not sent.
When only the case of a name changed, its `delete` goes before the new name's `put`.
If the tree already holds a node with the same sha, re-use its blob (section 5). Send chunks, then
records. Then pull again: a put that lost a race appears as a conflict copy.

**Our own records** (Rust core): a client keeps the SHA-256 of each record it posts until it reads the
record back. Applied, but the reply to the upload was lost: its files count as synced. Skipped (another
device with the same key took the `seq`, or we were made a viewer): its files do not count as synced, so
they stay on disk, and the next push sends them if we may write. Sealed with a replaced key: section 12.

## 10. Versions

Messages carry `v: 1` (descriptor, record header, join request), `TGS1` (sealed blobs), `tgs1:`
(captions), `tgsync1-` (invites). Readers reject versions they do not know. New optional fields may
be added; readers ignore unknown fields. Changing the meaning of a field needs a new version.

## 11. Owners and admins (descriptor `v: 2`; implemented in the Rust core `core/`)

Only **admins** may change who is in the vault. Everyone else can only sync. Among the admins, the
**owners** may also change who the admins and owners are. Plain admins let people in and remove plain
members.

- Each person has an **Ed25519 signing key** next to their age key. Its public key (`signer`,
  b64 of 32 bytes) is in their join request (`"signer": ...`, optional field) and in their roster entry.
- A `v: 2` descriptor adds three fields to the `v: 1` fields:
  - `admins`: sorted list of signer public keys allowed to post descriptors (at least one; each must
    belong to a member in the roster);
  - `signer`: the public key that signed this descriptor;
  - `owners` (optional): sorted list of signer public keys of the owners, each also in `admins`.
    Without it, the owners of the previous accepted `v: 2` descriptor carry over (descriptors from
    clients older than this field); the vault's first `v: 2` descriptor without it makes its `signer`
    the only owner.
  - `sig`: b64 Ed25519 signature by `signer` over `"tgsync/desc/v2" || canonical JSON of every field except sig`.
  `proof` is computed as in v1, over every field except `proof` and `sig`.
- **Accepting** (in addition to section 4): `sig` must verify; and
  - if this vault already has an accepted `v: 2` descriptor: `signer` must be in **that** descriptor's
    `admins`; otherwise reject ("not signed by an admin");
  - if not (new vault, or the one-time upgrade of a `v: 1` vault): `signer` must be in its own `admins`
    (trust on first use, like the vault key).
  After a vault's first `v: 2` descriptor, `v: 1` descriptors for it are rejected.
- **Roles** (checked against the previous accepted `v: 2` descriptor, P; the new one is N):
  - `signer` an owner in P: any change, as long as N has at least one owner and every owner is an admin;
  - `signer` a plain admin in P: N's owners must equal P's ("only an owner can change who the owners
    are"); N's admins must equal P's, or P's without the signer ("only an owner can make or unmake
    admins"); a member of P whose signer is an admin in P may leave N only if it is the signer ("an
    admin can only remove plain members, not other admins or owners", checked from the member ids
    in `members`, so even the member it leaves out can check it); a member in both keeps their
    signer ("only an owner can change a member's signing key").
  A client checks this before concluding it was removed, so a plain admin cannot fool an owner into
  thinking they were thrown out.
- Operations (descriptors posted by an admin): create (the creator is the only admin and owner);
  accept a join request (add member); remove a member (also drops them from `admins` and `owners`;
  rotates the key; plain admins: plain members or themselves only); owners only: **give admin**,
  **take admin** (also takes owner; anyone may take their own), **give owner** (also makes admin),
  **take owner** (they stay admin). Refused when it would leave no admin or no owner.
- Records are unchanged: any member writes files (but see viewers below).

**Viewers (descriptor `v: 3`).** Every descriptor a client builds is `v: 3`: a `v: 2` descriptor plus
`viewers`, a sorted list of signer public keys of members who may read but not write. Rules, on top of
the `v: 2` ones:
- each viewer belongs to a member in the roster, and no viewer is an admin ("a viewer cannot be an admin");
- a plain admin may change `viewers` freely (switch members between editor and viewer); everything else
  stays as for `v: 2` (owners and admins unchanged, or the admin drops themselves);
- after a vault's first `v: 3` descriptor, `v: 2` (and `v: 1`) descriptors for it are rejected
  ("descriptor made by an old tgsync in a vault that has viewers").

So each member has one **role**: owner (in `owners`), admin (in `admins`, not `owners`), viewer (in
`viewers`) or editor (none of these). Operations: let someone in with a role in one descriptor (only an
owner may let someone in as owner or admin), and **set role**: owners any role for anyone (the last
owner is refused); a plain admin switches editors and viewers, and may take a lower role themselves.

A descriptor whose `v` a client does not know (above 3) stops its sync there: nothing after it is read,
and the client says "This vault uses a newer tgsync. Update tgsync" instead of skipping it. This counts
only with our `vault_id` and a `signer` and `sig` as in `v: 2`, by a current admin (so later versions must
keep these fields); others are skipped. In a vault without admins every version above 3 stops the sync. A
descriptor with no `v`, or one that is not a positive integer, is malformed. (Clients
before `v: 3` do skip a `v: 3` descriptor, as "unsupported descriptor version", and keep syncing with
the roster they had: they do not see people let in later, and they apply viewers' records. Everyone
must update; newer clients still read the records older clients write.)

## 12. Signed records and membership history (vaults with admins; Rust core only)

In a vault whose descriptors are `v: 2` (section 11), every record is signed by its author, and a
record counts only if its author was a member, using the newest key, at the record's place in the log.
This stops a removed member from writing, and keeps new notes away from keys a removed member holds.

**Record v2.** Header `v: 2` plus `"signer": "<b64 Ed25519 public key>"`. The sealed plaintext is
```
u32be(len(header)) || header || payload || sig        # sig: 64 bytes
sig = Ed25519(signer, "tgsync/rec/v2" || u32be(epoch) || u32be(len(header)) || header || payload)
```
where `epoch` is the epoch in the blob header (the key it is sealed with). The signature is inside the
seal, so Telegram does not see who wrote what.

**Membership history.** Every client keeps, for each valid descriptor in log order, (message id, epoch,
roster, admins). A descriptor is valid for the history if, with keys the client holds, its proof and
keycheck verify, its roster opens, its epoch is not below the previous entry's, and (v2) its signature
and admin rules from section 11 hold. This includes descriptors that do not list the client. A client
that joins later checks the earlier descriptors once it has the keys (a descriptor carries every
epoch key), so every client builds the same history.

**Checking a record** at message id `m` against the last history entry before `m`:
- if that entry is `v: 1` (no admins): no check (section 9 as before);
- unsigned record: skip it (problem "unsigned record in a vault that has admins");
- no member has both id == `author` and signer == `signer`: skip (problem "record not signed by a member");
- `signer` is in that entry's `viewers` (section 11, `v: 3`): skip, but count its `seq` (problem "written
  by a viewer (read-only member): skipped"). A viewer's own client does not write records.
- sealed with an epoch below the entry's epoch: skip, but count its `seq` (problem "record sealed with a
  key that was already replaced"). If we are its author, upload its entries again with the next push:
  same content (read from the old record, which we can still open) and same `base`. Nothing is lost. An
  entry whose blob names a `payload_msg` keeps that blob. Another device with the same key leaves these
  records to the one that posted them; a client that joins afresh takes all of its author's.

**Known limit.** The keys wrapped for a member (`wrapped`) can only be opened by that member, so other
clients cannot check them: an admin can post a descriptor whose keys one member, an owner too, cannot use.

## 13. Text notes merged with Loro (Rust core only)

Notes (`.md`, valid UTF-8, at most 256 KiB) can be sent as `text` entries instead of `put`. Two people
editing the same note at once then get one merged note, not a conflict copy.

Every note lineage is one [Loro](https://loro.dev) document with a text container named `t`, named by a
`doc` id (16 random hex chars, chosen by the writer who starts the note).

**Entry** (in a record, section 5):
```json
{"op": "text", "path": "...", "doc": "<doc id>", "sha": "<hex SHA-256 of the writer's new text>",
 "size": n, "mtime": t, "base": "<SHA-256 of the text the writer last synced, or null>",
 "blob": {"inline": [offset, length]}}
```
The inline bytes are a Loro update (`export(updates since the writer's base version)`): only the
operations of this edit. `payload_msg` is not allowed (text always travels in its own record).

**Writer.** Fork the doc at the version whose text has sha `base`, set a peer id unique to this update
(derived from author, a fresh random id, seq and entry index), replace the text with the new text (Loro `update`, a
character diff), export the new operations. No known base (a new note, or the base cannot be found):
start a new doc.

**Renamed note:** `delete` at the old path, then `text` at the new path with the **same `doc`** and the `base` last synced at the
old path, in one record (several renames: all deletes first). The update may hold no operations. An edit made meanwhile at the
old path lands in the renamed note. The `base` of the `delete` is the sha the tree has at the old path when the record is written
(if that doc is still there), so an edit the writer has read but not downloaded does not undo the rename. An edit the writer had
not read yet, earlier in the log, does: the `delete` is ignored and the note stays at the old path, with both edits (step 3
below). The writer sees that when it reads its own record back, and sends the rename again, unless someone else renamed or
deleted the note, or the new path is taken. Readers need nothing new for this.

**New note, made on two devices at once:** if the writer's new note comes back as a conflict copy, of a path that had nothing in the
tree when the record was written, the writer puts the lines of both in the note at the path (an ordinary edit of it) and sends a
`delete` of its copy, with the sha it sent as `base`: an edit of the copy made meanwhile keeps the copy. Only for notes
changed in the last day, at most 20 at once: older ones, or many, are copies of a folder, and both files stay.

**Materialize:** a note file unchanged since the last sync, whose path left the tree, and whose doc (it was at that path, and
has the synced text as a version) is now at a path with no file: rename the file, then write the new text if it differs.

**Replay** (in log order, after the record checks of sections 9 and 12):
1. Import the update into doc `doc` (create it if new). A bad update skips the entry. Documents are
   kept even when their file is deleted.
2. The node gets `sha` = SHA-256 of the doc's text after the import, `doc` = the doc id. If the entry's
   `sha` is another one (others edited too), also remember the version its writer had under that sha: it is
   the `base` of the writer's next edit if they type on before the merged text reaches their file.
3. Place it: if the doc already sits at another path (a conflict copy), it stays there. Else, if
   the path has no node or a node of the same doc, set it there (an edit beats a delete). If the
   path holds a plain file (no doc) whose sha is the entry's `base`, the note takes it over (e.g. a
   note that was too big to merge before). Else (another file or doc at that path, or a case clash)
   it goes to a conflict-copy path (section 8).

Loro merges concurrent operations the same way in every replica, so every client ends with the same
text. `put` and `delete` still work on note paths with the section 9 rules (sha = SHA-256 of the text).

## 14. Old (v1) vaults and new clients

A vault whose descriptors are all `v: 1` has no admins. The Rust core still syncs it the v1 way so
older clients can share it: it writes unsigned `v: 1` records, sends notes as plain `put` entries (no
`text`), and lets any member add or remove people with `v: 1` descriptors, as v1 clients do. New vaults are
`v: 2` from the start.
