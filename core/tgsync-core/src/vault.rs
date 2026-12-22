// SPDX-License-Identifier: AGPL-3.0-or-later
//! Everything one folder needs between runs: the replica, what was last synced, edits to re-send,
//! and the last record seq we posted. Sans-IO; a host (Node CLI, Obsidian plugin, simulator) does
//! the reading and writing around it.
//!
//! Push: `plan_push` -> `seal_record` (sets the seq first, write-ahead) -> post -> `pushed`.
//! Pull: `replica` begin_pass / wants_body / feed, then `pulled`; then `plan_materialize` -> write
//! files -> `materialized`.

use std::collections::BTreeMap;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::crypto::NONCE_LEN;
use crate::descriptor::Identity;
use crate::oplog::{encode_record, Record};
use crate::replica::{Fate, Replica, Report, Resend};
use crate::sync::{plan_materialize, plan_push, DiskOp, LocalFile, Push};
use crate::{Error, Result};

#[derive(Debug)]
pub struct Vault {
    pub replica: Replica,
    /// path -> sha at the last sync (`base` of the next change).
    pub synced: BTreeMap<String, String>,
    /// Our entries readers rejected (sealed with a replaced key), to send with the next push.
    pub resend: Vec<Resend>,
    /// Last record seq we posted (saved before posting, so a crash never reuses a seq).
    pub sent_seq: u64,
    /// Records this device posted (or tried to) and has not read back from the group yet.
    pub sent: Vec<Sent>,
    /// Loaded from a state saved before `sent` existed: until the next pull, any of our records may be ours.
    old_state: bool,
}

/// A record on its way, to know what to do when it is read back.
#[derive(Debug, Clone, PartialEq)]
pub struct Sent {
    /// SHA-256 of the message.
    hash: [u8; 32],
    /// path, its sha in the record (`None`: deleted), what was synced before.
    done: Vec<(String, Option<String>, Option<String>)>,
    /// How many re-sent entries it starts with.
    resent: usize,
    /// Telegram said it has it (else: the reply was lost, or it never arrived).
    posted: bool,
}

/// Why a viewer's device does not push.
pub const READ_ONLY: &str = "Read-only in this vault: your changes stay on this device";

impl Vault {
    pub fn new(me: Identity, vault_id: Option<String>) -> Self {
        Vault {
            replica: Replica::new(me, vault_id),
            synced: BTreeMap::new(),
            resend: vec![],
            sent_seq: 0,
            sent: vec![],
            old_state: false,
        }
    }

    pub fn next_seq(&self) -> u64 {
        self.sent_seq.max(self.replica.next_seq() - 1) + 1
    }

    /// Plan the next record. Empty if nothing changed and nothing waits to be re-sent.
    pub fn plan_push(&self, disk: &BTreeMap<String, LocalFile>, new_doc: &mut dyn FnMut() -> String) -> Result<(u64, Push)> {
        if self.replica.removed || !self.replica.has_keys() {
            return Err(Error::Crypto("not a member of this vault (no keys)".into()));
        }
        if self.replica.read_only() {
            return Err(Error::Crypto(READ_ONLY.into()));
        }
        let seq = self.next_seq();
        Ok((seq, plan_push(&self.replica, disk, &self.synced, &self.resend, seq, new_doc)?))
    }

    /// Seal the planned record. Records `seq` as used (save the vault before posting, so a crash never
    /// reuses it). The re-send queue is emptied by `pushed`, once the record is posted.
    pub fn seal_record(&mut self, seq: u64, push: &Push, ts: f64, nonce: &[u8; NONCE_LEN]) -> Result<Vec<u8>> {
        let me = &self.replica.me;
        let rec = Record {
            author: me.id(),
            seq,
            ts,
            entries: push.entries.clone(),
            payload: push.payload.clone(),
            signer: None,
        };
        // v1 vaults (no admins): unsigned v1 records, readable by older clients.
        // v2 readers reject unsigned records, so never write one there.
        let signing = if self.replica.admins.is_some() {
            Some(
                me.signing
                    .as_ref()
                    .ok_or_else(|| Error::Crypto("no signing key: this vault needs signed records".into()))?,
            )
        } else {
            None
        };
        let body = encode_record(&self.replica.keys, &rec, nonce, signing)?;
        self.sent_seq = seq;
        self.sent.retain(|s| s.posted); // an earlier try that no pull has shown never arrived
        self.sent.push(Sent {
            hash: Sha256::digest(&body).into(),
            done: push
                .done
                .iter()
                .map(|(p, sha)| (p.clone(), sha.clone(), self.synced.get(p).cloned()))
                .collect(),
            resent: push.resent,
            posted: false,
        });
        Ok(body)
    }

    /// The record is posted: its files count as synced.
    pub fn pushed(&mut self, push: &Push) {
        if let Some(s) = self.sent.last_mut() {
            s.posted = true;
        }
        // The re-sent entries went out with this record.
        self.resend.drain(..push.resent.min(self.resend.len()));
        for (p, sha) in &push.done {
            self.set_synced(p, sha);
        }
    }

    fn set_synced(&mut self, path: &str, sha: &Option<String>) {
        match sha {
            Some(s) => self.synced.insert(path.to_owned(), s.clone()),
            None => self.synced.remove(path),
        };
    }

    /// After a pull: settle the records of this device that came back from the group.
    /// - Applied, but the reply to our upload was lost: its files are synced (else they go out twice).
    /// - Sealed with a replaced key: queue its entries for re-sending.
    /// - Skipped by everyone (another device with the same key took its seq, or we were made a viewer): its
    ///   files are not synced after all, so they stay here and the next push sends them.
    ///
    /// Returns the ids of skipped records that go out again: no problem to report.
    pub fn pulled(&mut self, rep: &Report) -> Vec<i64> {
        let mut again = vec![];
        for o in &rep.own {
            let Some(at) = self.sent.iter().position(|s| s.hash == o.hash) else {
                // A fresh vault (we were removed and let in again) does not know what it sent before: take all.
                if o.fate == Fate::Stale && (self.old_state || !self.replica.active) {
                    self.resend.extend(o.entries.iter().cloned());
                }
                continue; // another device's with our key, or one we settled before
            };
            let s = self.sent.drain(..=at).next_back().unwrap();
            if !s.posted && o.fate != Fate::Skipped {
                self.resend.drain(..s.resent.min(self.resend.len()));
                for (p, new, before) in &s.done {
                    if self.synced.get(p) == before.as_ref() {
                        self.set_synced(p, new);
                    }
                }
            }
            match o.fate {
                Fate::Applied => {}
                Fate::Stale => self.resend.extend(o.entries.iter().cloned()),
                Fate::Skipped => {
                    if s.posted {
                        self.resend.extend(o.entries.iter().take(s.resent).cloned());
                        for (p, new, before) in &s.done {
                            if self.synced.get(p) == new.as_ref() {
                                self.set_synced(p, before);
                            }
                        }
                    }
                    if !self.replica.read_only() {
                        again.push(o.id);
                    }
                }
            }
        }
        self.old_state = false;
        again
    }

    /// `disk`: path -> sha of what is in the folder now.
    pub fn plan_materialize(&self, disk: &BTreeMap<String, String>) -> (Vec<DiskOp>, BTreeMap<String, String>) {
        plan_materialize(&self.replica, disk, &self.synced)
    }

    /// The ops are done: store the new synced map.
    pub fn materialized(&mut self, synced: BTreeMap<String, String>) {
        if self.replica.has_keys() {
            self.replica.active = true;
        }
        self.synced = synced;
    }

    pub fn save(&self) -> Result<Vec<u8>> {
        self.save_with(self.replica.save_value()?)
    }

    /// [`Vault::save`] without the notes: the host stores those by themselves (`replica.texts`: `shard_names`,
    /// `shard`) and gives them back after [`Vault::load`] (`missing_shards`, `add_shard`).
    pub fn save_main(&self) -> Result<Vec<u8>> {
        self.save_with(self.replica.save_main()?)
    }

    fn save_with(&self, replica: Value) -> Result<Vec<u8>> {
        use base64::Engine;
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let sent: Vec<Value> = self
            .sent
            .iter()
            .map(|s| json!([hex::encode(s.hash), s.done, s.resent, s.posted]))
            .collect();
        let resend: Vec<Value> = self.resend.iter().map(|r| json!([r.entry, b64(&r.bytes)])).collect();
        Ok(
            serde_json::to_vec(&json!({"v": 1, "replica": replica, "synced": self.synced, "resend": resend,
                "sent_seq": self.sent_seq, "sent": sent}))
            .unwrap(),
        )
    }

    pub fn load(me: Identity, data: &[u8]) -> Result<Vault> {
        use base64::Engine;
        let bad = || Error::Crypto("bad saved vault state".into());
        let v: Value = serde_json::from_slice(data).map_err(|_| bad())?;
        let replica = Replica::load_value(me, &v["replica"])?;
        let synced = v["synced"]
            .as_object()
            .ok_or_else(bad)?
            .iter()
            .map(|(k, s)| (k.clone(), s.as_str().unwrap_or("").to_owned()))
            .collect();
        let mut resend = vec![];
        for r in v["resend"].as_array().ok_or_else(bad)? {
            let bytes = r[1]
                .as_str()
                .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok())
                .ok_or_else(bad)?;
            resend.push(Resend {
                entry: r[0].clone(),
                bytes,
            });
        }
        let mut sent = vec![];
        for s in v.get("sent").and_then(Value::as_array).into_iter().flatten() {
            let hash = s[0].as_str().and_then(|h| hex::decode(h).ok()).and_then(|b| b.try_into().ok());
            sent.push(Sent {
                hash: hash.ok_or_else(bad)?,
                done: serde_json::from_value(s[1].clone()).map_err(|_| bad())?,
                resent: s[2].as_u64().ok_or_else(bad)? as usize,
                posted: s[3].as_bool().ok_or_else(bad)?,
            });
        }
        Ok(Vault {
            replica,
            synced,
            resend,
            sent_seq: v["sent_seq"].as_u64().ok_or_else(bad)?,
            sent,
            old_state: v.get("sent").is_none(),
        })
    }
}
