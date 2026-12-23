// SPDX-License-Identifier: AGPL-3.0-or-later
//! Push and materialize as plans (PROTOCOL.md section 9). Sans-IO: the caller lists the folder,
//! the core says what to upload or write, the caller does it. The simulator drives the same code.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::oplog::{INLINE_MAX, MAX_ENTRIES_PER_RECORD, RECORD_PAYLOAD_MAX};
use crate::replica::{Replica, Resend};
use crate::text::{is_text_path, TextEdit};
use crate::tree::DIR;
use crate::Result;

/// One file (or empty folder) in the local folder, as the caller read it.
#[derive(Debug, Clone, PartialEq)]
pub struct LocalFile {
    /// hex SHA-256 of the bytes (`"dir"` for an empty folder).
    pub sha: String,
    pub size: u64,
    pub mtime: f64,
    pub content: Content,
    /// A note that was renamed since the last sync: the path it had then.
    pub from: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Content {
    /// A note small enough to merge (`.md`, UTF-8, at most 256 KiB).
    Text(String),
    /// Bytes small enough to ride inside the record.
    Small(Vec<u8>),
    /// A big file whose chunks the caller already uploaded: its `blob` (section 5).
    Big(Value),
    /// An empty folder.
    Dir,
}

impl LocalFile {
    /// Build from file bytes: notes become `Text`, other small files `Small`.
    pub fn from_bytes(path: &str, bytes: Vec<u8>, mtime: f64) -> LocalFile {
        let sha = hex::encode(Sha256::digest(&bytes));
        let size = bytes.len() as u64;
        let content = if bytes.len() <= INLINE_MAX && is_text_path(path) {
            match String::from_utf8(bytes) {
                Ok(t) => Content::Text(t),
                Err(e) => Content::Small(e.into_bytes()),
            }
        } else {
            Content::Small(bytes)
        };
        LocalFile {
            sha,
            size,
            mtime,
            content,
            from: None,
        }
    }
}

/// What one push sends: one record (entries + payload) and the files to mark synced afterwards.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Push {
    pub entries: Vec<Value>,
    pub payload: Vec<u8>,
    /// path -> sha to record as synced once the record is posted (`None`: no longer synced).
    pub done: Vec<(String, Option<String>)>,
    /// How many queued re-send entries this record carries (they leave the queue once it is posted).
    pub resent: usize,
}

impl Push {
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn inline(&mut self, bytes: &[u8]) -> Value {
        self.payload.extend_from_slice(bytes);
        json!([self.payload.len() - bytes.len(), bytes.len()])
    }
}

/// Peer id of one text update: unique per (author, seq, entry index).
pub fn text_peer(author: &str, seq: u64, index: usize) -> u64 {
    let h = Sha256::digest(format!("{author}:{seq}:{index}").as_bytes());
    u64::from_be_bytes(h[..8].try_into().unwrap())
}

/// Plan the next record: entries to re-send first (old-key rejections), then every difference
/// between the folder (`disk`) and what was last synced (`synced`: path -> sha). One record holds at
/// most 500 entries and about 4 MiB of payload: the caller posts it, marks it pushed and plans again
/// until the plan is empty.
/// `seq` is the record's seq; `new_doc` gives a fresh 16-hex doc id for a new note.
pub fn plan_push(
    replica: &Replica,
    disk: &BTreeMap<String, LocalFile>,
    synced: &BTreeMap<String, String>,
    resend: &[Resend],
    seq: u64,
    new_doc: &mut dyn FnMut() -> String,
) -> Result<Push> {
    let mut push = Push::default();
    for r in resend {
        if push.entries.len() >= MAX_ENTRIES_PER_RECORD || push.payload.len() >= RECORD_PAYLOAD_MAX {
            break; // the rest waits for the next record
        }
        let mut e = r.entry.clone();
        // (An entry that re-uses another record's blob keeps pointing there.)
        if !r.bytes.is_empty() && e["blob"].get("payload_msg").is_none() {
            e["blob"]["inline"] = push.inline(&r.bytes);
        }
        push.entries.push(e);
        push.resent += 1;
    }
    let me = replica.me.id();
    // A vault without admins is a protocol v1 vault (older clients may share it): notes go as plain
    // `put`s there, since v1 readers know no `text` entries.
    let v2 = replica.admins.is_some();
    let paths: BTreeSet<&String> = disk.keys().chain(synced.keys()).collect();
    // A name whose case changed (`readme.md` -> `Readme.md`): the old name goes first, else replay sees two
    // files whose names clash and makes a conflict copy.
    let new_names: BTreeSet<String> = disk.keys().filter(|p| !synced.contains_key(*p)).map(|p| p.to_lowercase()).collect();
    let recased = |p: &&String| !disk.contains_key(*p) && new_names.contains(&p.to_lowercase());
    let (first, rest): (Vec<&String>, Vec<&String>) = paths.into_iter().partition(recased);
    let (moved, full) = plan_moves(replica, disk, synced, seq, new_doc, &mut push)?;
    if full {
        return Ok(push); // the other renames next: apart, their deletes would go alone
    }
    for p in first.into_iter().chain(rest) {
        let (now, then) = (disk.get(p), synced.get(p));
        if now.map(|f| &f.sha) == then || moved.contains(p) {
            continue;
        }
        // The vault has just this already (our saved state was lost, a download was cut off before it was saved, or two
        // people wrote the same): sent again, it would be a conflict copy, or the same lines twice.
        if now.is_some() && now.map(|f| &f.sha) == replica.tree.get(p).map(|n| &n.sha) {
            continue;
        }
        if push.entries.len() >= MAX_ENTRIES_PER_RECORD || push.payload.len() >= RECORD_PAYLOAD_MAX {
            break; // the rest goes in the next record
        }
        let mut base = then.cloned();
        // A file became a folder of the same name, or the other way round: remove the old kind first,
        // else replay keeps it (a folder never replaces a file) and the next pull writes it back.
        let was_dir = then.map(String::as_str) == Some(DIR);
        let is_dir = matches!(now.map(|f| &f.content), Some(Content::Dir));
        if let (Some(_), Some(_)) = (now, then) {
            if was_dir != is_dir {
                push.entries.push(if was_dir {
                    json!({"op": "rmdir", "path": p})
                } else {
                    json!({"op": "delete", "path": p, "base": base})
                });
                base = None;
            }
        }
        let entry = match now {
            None if then.map(String::as_str) == Some(DIR) => json!({"op": "rmdir", "path": p}),
            None => json!({"op": "delete", "path": p, "base": base}),
            Some(f) => match &f.content {
                Content::Dir => json!({"op": "mkdir", "path": p}),
                Content::Text(text) if !v2 => {
                    let inline = push.inline(text.as_bytes());
                    json!({"op": "put", "path": p, "sha": f.sha, "size": f.size, "mtime": f.mtime, "base": base,
                           "blob": {"file_id": file_id(&f.sha), "chunks": null, "inline": inline}})
                }
                Content::Text(text) => {
                    // The fresh id makes the peer unique even when two devices share one key (and so a seq).
                    let fresh = new_doc();
                    let peer = text_peer(&format!("{me}:{fresh}"), seq, push.entries.len());
                    let edit = replica.prepare_text(p, base.as_deref(), text, &fresh, peer)?;
                    text_entry(&mut push, p, f, &edit, base.as_deref())
                }
                other => {
                    // Content the group already has (a rename, move or copy): re-use its blob.
                    let reuse = replica
                        .tree
                        .nodes
                        .values()
                        .find(|n| n.sha == f.sha && n.doc.is_none() && n.sha != DIR);
                    let blob = match (reuse, other) {
                        (Some(n), _) => Value::Object(n.blob.clone()),
                        (None, Content::Small(bytes)) => {
                            let inline = push.inline(bytes);
                            json!({"file_id": file_id(&f.sha), "chunks": null, "inline": inline})
                        }
                        (None, Content::Big(blob)) => blob.clone(),
                        _ => unreachable!(),
                    };
                    json!({"op": "put", "path": p, "sha": f.sha, "size": f.size, "mtime": f.mtime, "base": base, "blob": blob})
                }
            },
        };
        push.entries.push(entry);
        push.done.push((p.clone(), now.map(|f| f.sha.clone())));
    }
    Ok(push)
}

fn text_entry(push: &mut Push, path: &str, f: &LocalFile, edit: &TextEdit, base: Option<&str>) -> Value {
    let inline = push.inline(&edit.update);
    json!({"op": "text", "path": path, "doc": edit.doc, "sha": f.sha, "size": f.size, "mtime": f.mtime, "base": base,
           "blob": {"inline": inline}})
}

/// Renamed notes (`LocalFile::from`): a delete at the old path, then the same doc at the new one, in one record. So an
/// edit someone else makes at the old path meanwhile follows the note. All deletes go first (a new name may be
/// another's old one). A rename that cannot go this way is left to `plan_push`: a delete and a new note.
/// -> the paths dealt with; is the record full, with renames left?
fn plan_moves(
    replica: &Replica,
    disk: &BTreeMap<String, LocalFile>,
    synced: &BTreeMap<String, String>,
    seq: u64,
    new_doc: &mut dyn FnMut() -> String,
    push: &mut Push,
) -> Result<(BTreeSet<String>, bool)> {
    let (mut moved, mut texts, mut full) = (BTreeSet::new(), vec![], false);
    if replica.admins.is_none() || disk.values().all(|f| f.from.is_none()) {
        return Ok((moved, full));
    }
    let gone: Vec<(String, &String)> = synced
        .keys()
        .filter(|p| !disk.contains_key(*p))
        .map(|p| (p.to_lowercase(), p))
        .collect();
    let gone_as: BTreeMap<String, &String> = gone.into_iter().collect();
    let me = replica.me.id();
    for (p, f) in disk {
        let (Some(from), Content::Text(text)) = (&f.from, &f.content) else {
            continue;
        };
        let Some(base) = synced.get(from).filter(|s| *s != DIR) else {
            continue;
        };
        if disk.contains_key(from) || synced.contains_key(p) || moved.contains(from) || replica.doc_of(from, base).is_none() {
            continue;
        }
        // The vault has just this file there already, or a third name that differs only in case goes away too.
        if replica.tree.get(p).is_some_and(|n| n.sha == f.sha) || gone_as.get(&p.to_lowercase()).is_some_and(|q| *q != from) {
            continue;
        }
        if push.entries.len() + texts.len() + 2 > MAX_ENTRIES_PER_RECORD || push.payload.len() >= RECORD_PAYLOAD_MAX {
            full = true;
            break;
        }
        let fresh = new_doc();
        let peer = text_peer(&format!("{me}:{fresh}"), seq, push.entries.len());
        let edit = replica.prepare_text(from, Some(base), text, &fresh, peer)?;
        texts.push(text_entry(push, p, f, &edit, Some(base)));
        // Edited by someone else since: that edit merges, so delete what is there now (else replay ignores the delete).
        let there = replica
            .tree
            .get(from)
            .filter(|n| n.doc.as_ref() == Some(&edit.doc))
            .map_or(base, |n| &n.sha);
        push.entries.push(json!({"op": "delete", "path": from, "base": there}));
        push.done.extend([(from.clone(), None), (p.clone(), Some(f.sha.clone()))]);
        moved.extend([from.clone(), p.clone()]);
    }
    push.entries.append(&mut texts);
    Ok((moved, full))
}

fn file_id(sha: &str) -> String {
    sha[..16.min(sha.len())].to_string()
}

/// One change to make in the local folder.
#[derive(Debug, Clone, PartialEq)]
pub enum DiskOp {
    /// Write the file. `text`: a merged note (write it as is). Otherwise fetch the bytes `blob` points
    /// to (inline in record `payload_msg`, or chunks) and check them against `sha` before writing.
    Write {
        path: String,
        sha: String,
        mtime: f64,
        text: Option<String>,
        blob: Map<String, Value>,
    },
    /// A note someone renamed (the file is unchanged here): rename the file. A `Write` for `to` always follows, for when
    /// the text changed too; it has nothing to do if not.
    Move {
        from: String,
        to: String,
    },
    /// Delete the file (it was unchanged since the last sync).
    Delete {
        path: String,
    },
    Mkdir {
        path: String,
    },
    /// Remove the folder if it is empty.
    Rmdir {
        path: String,
    },
}

/// Plan writing the tree to the folder: write what changed remotely, never touch local edits not
/// pushed yet. `disk`: path -> sha of what is in the folder now. Returns the ops and the new
/// `synced` map to store once the ops are done.
pub fn plan_materialize(
    replica: &Replica,
    disk: &BTreeMap<String, String>,
    synced: &BTreeMap<String, String>,
) -> (Vec<DiskOp>, BTreeMap<String, String>) {
    let mut ops = vec![];
    let mut out = synced.clone();
    let mut written: BTreeSet<String> = BTreeSet::new();
    for n in replica.tree.nodes.values() {
        let (local, last) = (disk.get(&n.path), synced.get(&n.path));
        if local == Some(&n.sha) {
            out.insert(n.path.clone(), n.sha.clone());
        } else if local == last {
            // Unchanged here since the last sync (or new on both sides of nothing): take theirs.
            written.insert(n.path.to_lowercase());
            ops.push(if n.sha == DIR {
                DiskOp::Mkdir { path: n.path.clone() }
            } else {
                DiskOp::Write {
                    path: n.path.clone(),
                    sha: n.sha.clone(),
                    mtime: n.mtime,
                    text: replica.text(&n.path),
                    blob: n.blob.clone(),
                }
            });
            out.insert(n.path.clone(), n.sha.clone());
        }
    }
    let moves = moved_notes(replica, disk, synced);
    let mut recased = vec![];
    for (p, last) in synced {
        if replica.tree.get(p).is_some() {
            continue;
        }
        if disk.get(p) == Some(last) && !moves.contains_key(p) {
            // Only the case of the name changed: on macOS, Windows and Android both names are one file, so the
            // old one goes before the new one is written.
            let list = if written.contains(&p.to_lowercase()) {
                &mut recased
            } else {
                &mut ops
            };
            list.push(if last == DIR {
                DiskOp::Rmdir { path: p.clone() }
            } else {
                DiskOp::Delete { path: p.clone() }
            });
        }
        out.remove(p);
    }
    let mut all: Vec<DiskOp> = moves.into_iter().map(|(from, to)| DiskOp::Move { from, to }).collect();
    all.append(&mut recased);
    all.append(&mut ops);
    (all, out)
}

/// Notes unchanged here that are at another path in the tree now, where there is nothing yet: old path -> new path.
/// (Only another case of the same name: a delete and a write, see above.)
fn moved_notes(replica: &Replica, disk: &BTreeMap<String, String>, synced: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut left: BTreeMap<&String, Vec<&String>> = BTreeMap::new();
    for (p, last) in synced {
        if last != DIR && disk.get(p) == Some(last) && replica.tree.get(p).is_none() && is_text_path(p) {
            left.entry(last).or_default().push(p);
        }
    }
    let mut out = BTreeMap::new();
    if left.is_empty() {
        return out;
    }
    let taken: BTreeSet<String> = disk.keys().map(|p| p.to_lowercase()).collect();
    for n in replica.tree.nodes.values() {
        let Some(doc) = n.doc.as_deref().filter(|_| !synced.contains_key(&n.path)) else {
            continue;
        };
        if taken.contains(&n.path.to_lowercase()) {
            continue;
        }
        let from = replica
            .texts
            .version_shas(doc)
            .filter_map(|sha| left.get(sha))
            .flatten()
            .find(|p| replica.texts.was_at(doc, p) && !out.contains_key(**p));
        if let Some(p) = from {
            out.insert((*p).clone(), n.path.clone());
        }
    }
    out
}
