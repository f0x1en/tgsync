// SPDX-License-Identifier: AGPL-3.0-or-later
//! Text notes merged with the Loro CRDT (PROTOCOL.md section 13).
//!
//! Every text file lineage is one Loro document, named by a `doc` id. A `text` entry carries a Loro
//! update (only the new operations). Replay imports updates in log order, so every replica holds the
//! same documents: concurrent edits of one note merge instead of making a conflict copy.

use std::collections::{BTreeMap, BTreeSet};

use loro::{ExportMode, Frontiers, LoroDoc, UpdateOptions, ID};
use sha2::{Digest, Sha256};

use crate::{Error, Result};

const TEXT: &str = "t";

fn err(m: impl Into<String>) -> Error {
    Error::Crypto(m.into())
}

pub fn sha_hex(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// Should a file be synced as a mergeable text note? Writers decide; readers follow the entry's op.
pub fn is_text_path(path: &str) -> bool {
    path.to_lowercase().ends_with(".md")
}

/// The Loro documents of one replica, plus for each (doc, text sha) the version that produced it,
/// so a writer can diff from the exact version it last synced.
#[derive(Default)]
pub struct Texts {
    docs: BTreeMap<String, LoroDoc>,
    versions: BTreeMap<(String, String), Vec<u8>>,
    /// Saved snapshot (base64) per doc, until the doc changes: saving a vault of thousands of notes
    /// re-exports only the notes that changed.
    saved: std::cell::RefCell<BTreeMap<String, String>>,
    /// doc -> every path it was sent for or placed at. Only used to find a note's doc after it moved or was
    /// deleted, and to see where a note went; replay does not depend on it.
    paths: BTreeMap<String, BTreeSet<String>>,
    /// Per doc, the shas in `versions` from oldest to newest (at most `MAX_VERSIONS`).
    order: BTreeMap<String, std::collections::VecDeque<String>>,
    /// Name of each saved shard, until a note in it changes.
    shards: std::cell::RefCell<BTreeMap<u8, String>>,
    /// Shards the loaded index names that were not given back yet ([`Texts::add_shard`]).
    missing: Vec<String>,
}

/// Notes are stored in up to this many files, so that one edit does not write every note again.
const SHARDS: u8 = 64;

fn shard_of(doc: &str) -> u8 {
    Sha256::digest(doc.as_bytes())[0] % SHARDS
}

/// Versions kept per note (to diff from, and for restore). Older ones are dropped: a writer that far
/// behind starts a new note (a conflict copy), and restore says the version is not available.
const MAX_VERSIONS: usize = 256;

fn shard_name(n: u8, data: &[u8]) -> String {
    format!("{n:02x}-{}", &hex::encode(Sha256::digest(data))[..16])
}

impl std::fmt::Debug for Texts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Texts")
            .field("docs", &self.docs.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Same docs with the same operations and text, and the same version index (snapshot bytes may differ).
impl PartialEq for Texts {
    fn eq(&self, other: &Self) -> bool {
        self.versions == other.versions
            && self.docs.len() == other.docs.len()
            && self.docs.iter().zip(&other.docs).all(|((ia, a), (ib, b))| {
                ia == ib && a.oplog_vv() == b.oplog_vv() && a.get_text(TEXT).to_string() == b.get_text(TEXT).to_string()
            })
    }
}

/// An edit ready to send: the doc id and the Loro update bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextEdit {
    pub doc: String,
    pub update: Vec<u8>,
}

impl Texts {
    /// Current text of a doc.
    pub fn text(&self, doc: &str) -> Option<String> {
        self.docs.get(doc).map(|d| d.get_text(TEXT).to_string())
    }

    pub fn doc_ids(&self) -> impl Iterator<Item = &String> {
        self.docs.keys()
    }

    /// The text of `doc` as it was when its sha was `sha` (a version seen during replay).
    pub fn text_at(&self, doc: &str, sha: &str) -> Option<String> {
        let f = Frontiers::decode(self.versions.get(&(doc.to_owned(), sha.to_owned()))?).ok()?;
        Some(self.docs.get(doc)?.fork_at(&f).ok()?.get_text(TEXT).to_string())
    }

    /// The current text of `doc` with some edits taken back, newest first: each `(after, before)` is the
    /// sha the note had right after the edit and the text it had right before. Taking one back is a new
    /// edit from `after` to `before`, merged like any concurrent edit, so later edits by others stay.
    /// Nothing is stored: the caller writes the text and the next push shares it. None: a version is
    /// no longer kept (or the doc is unknown).
    pub fn undo_edits(&self, doc: &str, edits: &[(String, String)]) -> Option<String> {
        let d = self.docs.get(doc)?;
        let work = d.fork();
        for (i, (after, before)) in edits.iter().enumerate() {
            let f = Frontiers::decode(self.versions.get(&(doc.to_owned(), after.clone()))?).ok()?;
            let fork = d.fork_at(&f).ok()?;
            fork.set_peer_id(u64::MAX / 2 + i as u64).ok()?; // one peer per edit: their counters never collide
            let from = fork.oplog_vv();
            fork.get_text(TEXT).update(before, UpdateOptions::default()).ok()?;
            fork.commit();
            work.import(&fork.export(ExportMode::updates(&from)).ok()?).ok()?;
        }
        Some(work.get_text(TEXT).to_string())
    }

    pub fn has_version(&self, doc: &str, sha: &str) -> bool {
        self.versions.contains_key(&(doc.to_owned(), sha.to_owned()))
    }

    fn remember_version(&mut self, doc: &str, sha: String) {
        let q = self.order.entry(doc.to_owned()).or_default();
        q.retain(|s| *s != sha);
        q.push_back(sha);
        while q.len() > MAX_VERSIONS {
            let old = q.pop_front().unwrap();
            self.versions.remove(&(doc.to_owned(), old));
        }
    }

    /// Replay placed `doc` (from an entry for `entry_path`) at `at`.
    pub fn placed(&mut self, doc: &str, entry_path: &str, at: &str) {
        let e = self.paths.entry(doc.to_owned()).or_default();
        e.extend([entry_path.to_owned(), at.to_owned()]);
    }

    /// Was the note `doc` ever at `path`?
    pub fn was_at(&self, doc: &str, path: &str) -> bool {
        self.paths.get(doc).is_some_and(|ps| ps.contains(path))
    }

    /// The text shas of the versions kept of `doc`, newest first.
    pub fn version_shas(&self, doc: &str) -> impl Iterator<Item = &String> {
        self.order.get(doc).into_iter().flat_map(|q| q.iter().rev())
    }

    /// The doc of the note that was at `path` with text sha `sha`, after it moved (a conflict copy of
    /// `path`, a rename) or was deleted. Only docs that were at `path` count: two notes
    /// with the same text (e.g. both empty) are different notes.
    pub fn doc_with_version_at(&self, sha: &str, path: &str) -> Option<String> {
        self.versions
            .keys()
            .filter(|(_, s)| s == sha)
            .map(|(d, _)| d)
            .find(|d| self.was_at(d, path))
            .cloned()
    }

    /// Save every doc (Loro snapshot) and the version index.
    pub fn save(&self) -> Result<serde_json::Value> {
        let mut v = self.index();
        v["docs"] = self.saved_docs(None)?.into();
        Ok(v)
    }

    /// The version index and the names of the shards that hold the notes: get each with [`Texts::shard`].
    pub fn save_index(&self) -> Result<serde_json::Value> {
        let mut v = self.index();
        v["shards"] = self.shard_names()?.into();
        Ok(v)
    }

    /// `[doc, snapshot]` of every note (of one shard).
    fn saved_docs(&self, shard: Option<u8>) -> Result<Vec<serde_json::Value>> {
        use base64::Engine;
        let mut saved = self.saved.borrow_mut();
        let mut docs = vec![];
        for (id, d) in self.docs.iter().filter(|(id, _)| shard.is_none_or(|n| shard_of(id) == n)) {
            if !saved.contains_key(id) {
                let snap = d
                    .export(ExportMode::Snapshot)
                    .map_err(|e| err(format!("cannot save note {id}: {e}")))?;
                saved.insert(id.clone(), base64::engine::general_purpose::STANDARD.encode(&snap));
            }
            docs.push(serde_json::json!([id, saved[id]]));
        }
        Ok(docs)
    }

    fn shard_bytes(&self, n: u8) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec(&self.saved_docs(Some(n))?).unwrap())
    }

    /// `<shard>-<hash of its content>` of every shard with notes: a name never changes its content, so a
    /// host that writes new shards, then the index, then drops old shards never loses a state it had.
    pub fn shard_names(&self) -> Result<Vec<String>> {
        let used: std::collections::BTreeSet<u8> = self.docs.keys().map(|d| shard_of(d)).collect();
        let mut names = vec![];
        for n in used {
            let known = self.shards.borrow().get(&n).cloned();
            let name = match known {
                Some(name) => name,
                None => shard_name(n, &self.shard_bytes(n)?),
            };
            self.shards.borrow_mut().insert(n, name.clone());
            names.push(name);
        }
        Ok(names)
    }

    /// The content of the shard called `name` now.
    pub fn shard(&self, name: &str) -> Result<Vec<u8>> {
        let n = name
            .get(..2)
            .and_then(|h| u8::from_str_radix(h, 16).ok())
            .ok_or_else(|| err("bad shard name"))?;
        self.shard_bytes(n)
    }

    /// Shards to give back with [`Texts::add_shard`] before anything else is done.
    pub fn missing_shards(&self) -> &[String] {
        &self.missing
    }

    pub fn add_shard(&mut self, name: &str, data: &[u8]) -> Result<()> {
        let bad = || err("saved notes are damaged");
        let at = self.missing.iter().position(|m| m == name).ok_or_else(bad)?;
        let n = name.get(..2).and_then(|h| u8::from_str_radix(h, 16).ok()).ok_or_else(bad)?;
        if shard_name(n, data) != name {
            return Err(bad());
        }
        self.load_docs(&serde_json::from_slice(data).map_err(|_| bad())?)?;
        self.missing.remove(at);
        self.shards.get_mut().insert(n, name.to_owned());
        Ok(())
    }

    fn load_docs(&mut self, docs: &serde_json::Value) -> Result<()> {
        use base64::Engine;
        let bad = || err("bad saved text state");
        for d in docs.as_array().ok_or_else(bad)? {
            let (id, snap) = (d[0].as_str().ok_or_else(bad)?, d[1].as_str().ok_or_else(bad)?);
            let bytes = base64::engine::general_purpose::STANDARD.decode(snap).map_err(|_| bad())?;
            let doc = LoroDoc::new();
            doc.import(&bytes).map_err(|e| err(e.to_string()))?;
            self.saved.get_mut().insert(id.to_owned(), snap.to_owned());
            self.docs.insert(id.to_owned(), doc);
        }
        Ok(())
    }

    fn index(&self) -> serde_json::Value {
        use base64::Engine;
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        // Oldest to newest per doc, so loading keeps the order.
        let versions: Vec<_> = self
            .order
            .iter()
            .flat_map(|(d, q)| q.iter().map(move |s| (d, s)))
            .filter_map(|(d, s)| {
                self.versions
                    .get(&(d.clone(), s.clone()))
                    .map(|f| serde_json::json!([d, s, b64(f)]))
            })
            .collect();
        let paths: Vec<Vec<&String>> = self.paths.iter().map(|(d, ps)| std::iter::once(d).chain(ps).collect()).collect();
        serde_json::json!({"versions": versions, "paths": paths})
    }

    pub fn load(v: &serde_json::Value) -> Result<Texts> {
        use base64::Engine;
        let bad = || err("bad saved text state");
        let unb64 = |x: &serde_json::Value| {
            x.as_str()
                .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok())
                .ok_or_else(bad)
        };
        let mut t = Texts::default();
        for p in v.get("paths").and_then(|x| x.as_array()).into_iter().flatten() {
            let mut names = p.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(str::to_owned));
            if let Some(d) = names.next() {
                t.paths.insert(d, names.collect());
            }
        }
        match v.get("shards").and_then(|x| x.as_array()) {
            Some(names) => t.missing = names.iter().filter_map(|n| n.as_str().map(str::to_owned)).collect(),
            None => t.load_docs(v.get("docs").ok_or_else(bad)?)?,
        }
        for x in v.get("versions").and_then(|x| x.as_array()).ok_or_else(bad)? {
            let key = (x[0].as_str().ok_or_else(bad)?.to_owned(), x[1].as_str().ok_or_else(bad)?.to_owned());
            t.versions.insert(key.clone(), unb64(&x[2])?);
            t.remember_version(&key.0, key.1);
        }
        Ok(t)
    }

    /// Does doc `doc` already contain every operation of `update`? (Checks that an edit was merged.)
    pub fn contains(&self, doc: &str, update: &[u8]) -> bool {
        let Some(d) = self.docs.get(doc) else { return false };
        let copy = d.fork();
        let before = copy.oplog_vv();
        copy.import(update).is_ok_and(|st| st.pending.as_ref().is_none_or(|p| p.is_empty())) && copy.oplog_vv() == before
    }

    /// Replay: import an update. Returns the doc's text afterwards. Importing twice is harmless.
    pub fn import(&mut self, doc: &str, update: &[u8]) -> Result<String> {
        self.saved.get_mut().remove(doc);
        self.shards.get_mut().remove(&shard_of(doc));
        // Keep an update only if it applied completely. Pending = it needs operations this doc does not
        // have (a record went missing): Loro would keep it queued inside the doc and apply it later, on
        // some replicas only (a restarted one no longer holds the queue). Then the doc is rebuilt as it
        // was before (a snapshot holds no queued updates). Importing into a copy every time would cost
        // a copy of the note's whole history per edit.
        let d = self.docs.entry(doc.to_owned()).or_default();
        let before = d.oplog_frontiers();
        let res = d.import(update).map_err(|e| format!("bad text update: {e}"));
        let res = res.and_then(|st| match st.pending {
            Some(p) if !p.is_empty() => Err("text update depends on edits that never arrived".to_owned()),
            _ => Ok(()),
        });
        if let Err(e) = res {
            if before.is_empty() {
                self.docs.remove(doc); // nothing was there before
            } else {
                let restore_failed = |e2: String| err(format!("{e}; restoring the note failed: {e2}"));
                let snap = d
                    .export(ExportMode::snapshot_at(&before))
                    .map_err(|e2| restore_failed(e2.to_string()))?;
                let back = LoroDoc::from_snapshot(&snap).map_err(|e2| restore_failed(e2.to_string()))?;
                self.docs.insert(doc.to_owned(), back);
            }
            return Err(err(e));
        }
        let d = &self.docs[doc];
        let text = d.get_text(TEXT).to_string();
        let sha = sha_hex(&text);
        self.versions.insert((doc.to_owned(), sha.clone()), d.oplog_frontiers().encode());
        self.remember_version(doc, sha);
        Ok(text)
    }

    /// Replay: `update` (imported already) was made while others edited too, so the text its writer had (sha `sha`) is
    /// not the merged one. Keep it as a version: the writer may type on before the merged text comes down.
    pub fn remember_writer(&mut self, doc: &str, update: &[u8], sha: &str) {
        let Some(d) = self.docs.get(doc) else { return };
        let Ok(meta) = LoroDoc::decode_import_blob_meta(update, false) else {
            return;
        };
        // One update is one peer's operations: its last one stands for the writer's whole version.
        let Some((peer, end)) = meta.partial_end_vv.iter().next().filter(|(_, end)| **end > 0) else {
            return;
        };
        let f = Frontiers::from_id(ID::new(*peer, *end - 1));
        // The entry only claims `sha`: check it.
        if d.fork_at(&f).is_ok_and(|w| sha_hex(&w.get_text(TEXT).to_string()) == sha) {
            self.versions.insert((doc.to_owned(), sha.to_owned()), f.encode());
            self.remember_version(doc, sha.to_owned());
        }
    }

    /// Writer: the update that turns the version we last synced (`doc` at text sha `base`) into
    /// `new_text`. With no known base, a new doc `new_doc` is started (replay then treats it as a new
    /// file: a conflict copy if the path is taken). `peer` must be unique per update (derive it from
    /// author, seq and entry index).
    pub fn prepare(&self, doc: Option<&str>, base: Option<&str>, new_text: &str, new_doc: &str, peer: u64) -> Result<TextEdit> {
        let known = match (doc, base) {
            (Some(doc), Some(base)) => self.versions.get(&(doc.to_owned(), base.to_owned())).map(|f| (doc, f)),
            _ => None,
        };
        let (doc_id, fork) = match known {
            Some((doc, frontiers)) => {
                let f = Frontiers::decode(frontiers).map_err(|e| err(e.to_string()))?;
                let d = self.docs.get(doc).ok_or_else(|| err("saved state names a note that is missing"))?;
                (doc.to_owned(), d.fork_at(&f).map_err(|e| err(e.to_string()))?)
            }
            None => (new_doc.to_owned(), LoroDoc::new()),
        };
        fork.set_peer_id(peer).map_err(|e| err(e.to_string()))?;
        let from = fork.oplog_vv();
        fork.get_text(TEXT)
            .update(new_text, UpdateOptions::default())
            .map_err(|_| err("text diff timed out"))?;
        fork.commit();
        let update = fork.export(ExportMode::updates(&from)).map_err(|e| err(e.to_string()))?;
        Ok(TextEdit { doc: doc_id, update })
    }
}
