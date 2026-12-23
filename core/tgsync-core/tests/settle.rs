// SPDX-License-Identifier: AGPL-3.0-or-later
//! What a vault does with its own records when they come back, which descriptors it takes, and how it is saved.

use std::collections::BTreeMap;

use age::secrecy::ExposeSecret;
use base64::Engine;
use ed25519_dalek::Signer;
use serde_json::Value;
use sha2::Digest;
use tgsync_core::crypto::KeyRing;
use tgsync_core::descriptor::{self, Identity, Member, Signing};
use tgsync_core::oplog::decode_record;
use tgsync_core::replica::Report;
use tgsync_core::sync::{DiskOp, LocalFile};
use tgsync_core::vault::Vault;

const ID: &str = "a1b2c3d4e5f60718";
type Disk = BTreeMap<String, LocalFile>;

fn person(k: u8) -> Identity {
    let id = age::x25519::Identity::generate();
    let mut p = Identity::new(id.to_string().expose_secret(), &id.to_public().to_string());
    p.signing = Some([k; 32]);
    p
}

fn member(p: &Identity, name: &str) -> Member {
    let mut m = Member::new(&p.recipient, name);
    m.signer = p.signer();
    m
}

fn ring(newest: &[u8]) -> KeyRing {
    let mut r = KeyRing::new();
    for (i, k) in newest.iter().enumerate() {
        r.add(i as u32 + 1, &[*k; 32]).unwrap();
    }
    r
}

fn disk(files: &[(&str, &str)]) -> Disk {
    let file = |(p, d): &(&str, &str)| (p.to_string(), LocalFile::from_bytes(p, d.as_bytes().to_vec(), 1.0));
    files.iter().map(file).collect()
}

fn shas(d: &Disk) -> BTreeMap<String, String> {
    d.iter().map(|(p, f)| (p.clone(), f.sha.clone())).collect()
}

#[derive(Default)]
struct Group {
    msgs: Vec<(i64, char, Vec<u8>)>,
    n: u64,
}

impl Group {
    fn post(&mut self, kind: char, body: Vec<u8>) {
        self.msgs.push((self.msgs.len() as i64 + 1, kind, body));
    }

    fn nonce(&mut self) -> [u8; 12] {
        self.n += 1;
        let mut b = [0; 12];
        b[..8].copy_from_slice(&self.n.to_le_bytes());
        b
    }

    /// A descriptor signed by `by`, the only owner; `viewers` are read-only.
    fn members(&mut self, keys: &KeyRing, by: &Identity, members: &[Member], proof: Option<u32>, viewers: &[String]) {
        let admins = [by.signer().unwrap()];
        let signing = Signing {
            admins: &admins,
            owners: Some(&admins),
            viewers,
            key: by.signing.as_ref().unwrap(),
        };
        let d = descriptor::build(keys, ID, members, proof, 1, Some(signing), &mut || self.nonce()).unwrap();
        self.post('d', d);
    }

    fn pull(&self, v: &mut Vault) -> Report {
        let mut rep = Report::default();
        for _ in 0..2 {
            v.replica.begin_pass();
            let cursor = v.replica.cursor;
            for (id, kind, body) in self.msgs.iter().filter(|m| m.0 > cursor) {
                let body = if v.replica.wants_body(*kind, *id) { body.as_slice() } else { &[] };
                v.replica.feed(*id, *kind, body, &mut rep);
            }
            if !(v.replica.blocked() && v.replica.has_keys()) {
                break;
            }
        }
        rep
    }

    /// Pull, settle our own records, and take the tree over: the state a host is in after a sync.
    fn sync(&self, v: &mut Vault, on_disk: &Disk) -> Vec<i64> {
        let rep = self.pull(v);
        let again = v.pulled(&rep);
        let (_, synced) = v.plan_materialize(&shas(on_disk));
        v.materialized(synced);
        again
    }

    /// Plan, seal and post one record; `reply`: we got Telegram's answer.
    fn push(&mut self, v: &mut Vault, on_disk: &Disk, reply: bool) {
        let mut n = self.n * 1000;
        let (seq, plan) = v
            .plan_push(on_disk, &mut || {
                n += 1;
                format!("{n:016x}")
            })
            .unwrap();
        let body = v.seal_record(seq, &plan, 1.0, &self.nonce()).unwrap();
        self.post('r', body);
        if reply {
            v.pushed(&plan);
        }
    }
}

fn nothing_to_send(v: &Vault, on_disk: &Disk) -> bool {
    v.plan_push(on_disk, &mut || "00000000000000ff".into())
        .unwrap()
        .1
        .entries
        .is_empty()
}

#[test]
fn a_joiner_takes_only_a_descriptor_that_follows_from_the_history() {
    let (alice, gone, joiner) = (person(1), person(2), person(3));
    let mut g = Group::default();
    g.members(&ring(&[1]), &alice, &[member(&alice, "alice"), member(&gone, "gone")], None, &[]);
    g.members(&ring(&[1, 2]), &alice, &[member(&alice, "alice")], Some(1), &[]);
    g.members(
        &ring(&[1, 66]),
        &gone,
        &[member(&gone, "alice"), member(&joiner, "j")],
        Some(1),
        &[],
    );
    let mut v = Vault::new(joiner.clone(), Some(ID.into()));
    let rep = g.pull(&mut v);
    assert!(!v.replica.has_keys() && !v.replica.removed, "{:?}", rep.problems);

    g.members(&ring(&[1, 2]), &alice, &[member(&alice, "alice"), member(&joiner, "j")], None, &[]);
    let rep = g.pull(&mut v);
    assert!(v.replica.has_keys(), "{:?}", rep.problems);
    assert_eq!(v.replica.keys.key(2).unwrap(), ring(&[1, 2]).key(2).unwrap());
}

#[test]
fn listed_ids_must_match_the_roster() {
    let (alice, carol, other) = (person(1), person(3), person(4));
    let mut g = Group::default();
    g.members(&ring(&[1]), &alice, &[member(&alice, "alice"), member(&carol, "carol")], None, &[]);
    let mut v = Vault::new(carol.clone(), None);
    g.pull(&mut v);

    // Alice's roster entry gets another key; the ids in the clear stay the same.
    let two = ring(&[1, 2]);
    let mut swapped = member(&alice, "alice");
    swapped.recipient = other.recipient.clone();
    g.members(&two, &alice, &[swapped, member(&carol, "carol")], Some(1), &[]);
    let (_, _, raw) = g.msgs.pop().unwrap();
    let mut d: Value = serde_json::from_slice(&raw).unwrap();
    for m in d["members"].as_array_mut().unwrap() {
        if m["id"] == other.id().as_str() {
            m["id"] = alice.id().into();
        }
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    d.as_object_mut().unwrap().remove("proof");
    d.as_object_mut().unwrap().remove("sig");
    let digest = sha2::Sha256::digest(descriptor::canon(&d).as_bytes());
    let proof = two
        .seal(b"descproof", format!("{ID}:2").as_bytes(), &digest, &g.nonce(), Some(1))
        .unwrap();
    d["proof"] = b64.encode(proof).into();
    let msg = [b"tgsync/desc/v2".as_slice(), descriptor::canon(&d).as_bytes()].concat();
    d["sig"] = b64
        .encode(ed25519_dalek::SigningKey::from_bytes(&[1; 32]).sign(&msg).to_bytes())
        .into();
    g.post('d', descriptor::canon(&d).into_bytes());

    let rep = g.pull(&mut v);
    assert!(
        rep.problems.iter().any(|p| p.1.contains("do not match the roster")),
        "{:?}",
        rep.problems
    );
    assert_eq!(v.replica.keys.current_epoch().unwrap(), 1);
}

fn vault_of(g: &mut Group, alice: &Identity, bob: &Identity) -> Vault {
    g.members(&ring(&[1]), alice, &[member(alice, "alice"), member(bob, "bob")], None, &[]);
    let mut v = Vault::new(bob.clone(), None);
    g.sync(&mut v, &Disk::new());
    v
}

#[test]
fn a_record_whose_reply_was_lost_is_not_sent_twice() {
    let (alice, bob) = (person(1), person(2));
    let mut g = Group::default();
    let mut v = vault_of(&mut g, &alice, &bob);
    let d = disk(&[("a.png", "1"), ("n.md", "one\n")]);
    g.push(&mut v, &d, true);
    g.sync(&mut v, &d);
    let d = disk(&[("a.png", "2"), ("n.md", "one\ntwo\n")]);
    g.push(&mut v, &d, false);
    let mut v = Vault::load(bob, &v.save().unwrap()).unwrap();
    // Changed once more before the record is read back: the change is on top of what was sent.
    let d = disk(&[("a.png", "3"), ("n.md", "one\ntwo\nthree\n")]);
    g.sync(&mut v, &d);
    assert!(v.sent.is_empty());
    g.push(&mut v, &d, true);
    g.sync(&mut v, &d);
    let tree: BTreeMap<String, String> = v.replica.tree.nodes.values().map(|n| (n.path.clone(), n.sha.clone())).collect();
    assert_eq!(tree, shas(&d), "no conflict copy, nothing twice");
    assert!(nothing_to_send(&v, &d));
}

#[test]
fn a_record_that_lost_its_seq_to_a_second_device_goes_out_again() {
    let (alice, bob) = (person(1), person(2));
    let mut g = Group::default();
    let mut one = vault_of(&mut g, &alice, &bob);
    let mut two = Vault::new(bob, None);
    g.sync(&mut two, &Disk::new());
    let (d1, d2) = (disk(&[("one.md", "from device 1")]), disk(&[("two.md", "from device 2")]));
    g.push(&mut one, &d1, true);
    g.push(&mut two, &d2, true);
    let rep = g.pull(&mut two);
    assert_eq!(two.pulled(&rep), [3]);
    let (ops, synced) = two.plan_materialize(&shas(&d2));
    assert!(!format!("{ops:?}").contains("Delete"), "the file stays: {ops:?}");
    two.materialized(synced);
    assert!(two.replica.tree.get("two.md").is_none() && !two.synced.contains_key("two.md"));
    assert!(g.sync(&mut one, &d1).is_empty(), "not a record of this device");

    let both = disk(&[("one.md", "from device 1"), ("two.md", "from device 2")]);
    g.push(&mut two, &both, true);
    g.sync(&mut two, &both);
    g.sync(&mut one, &d1);
    assert!(one.replica.tree.get("two.md").is_some() && nothing_to_send(&two, &both));
}

#[test]
fn files_of_someone_made_a_viewer_while_uploading_stay() {
    let (alice, bob) = (person(1), person(2));
    let mut g = Group::default();
    let mut v = vault_of(&mut g, &alice, &bob);
    let d = disk(&[("mine.md", "bob's work")]);
    let both = [member(&alice, "alice"), member(&bob, "bob")];
    g.members(&ring(&[1]), &alice, &both, None, &[bob.signer().unwrap()]);
    g.push(&mut v, &d, true);
    let rep = g.pull(&mut v);
    assert!(v.pulled(&rep).is_empty(), "a viewer sends nothing again");
    let (ops, _) = v.plan_materialize(&shas(&d));
    assert!(v.replica.read_only() && ops.is_empty(), "{ops:?}");
}

#[test]
fn a_resent_entry_keeps_the_blob_it_points_to() {
    let (alice, bob) = (person(1), person(2));
    let mut g = Group::default();
    let mut v = vault_of(&mut g, &alice, &bob);
    let old = disk(&[("old.png", "IMAGE")]);
    g.push(&mut v, &old, true);
    g.sync(&mut v, &old);
    // The key changes; bob does not know yet, renames the image and adds a file.
    let both = [member(&alice, "alice"), member(&bob, "bob")];
    g.members(&ring(&[1, 2]), &alice, &both, Some(1), &[]);
    let new = disk(&[("a.png", "another file"), ("new.png", "IMAGE")]);
    g.push(&mut v, &new, true);
    let rep = g.pull(&mut v);
    v.pulled(&rep);
    assert_eq!(v.resend.len(), rep.resend.len());
    assert!(!v.resend.is_empty());
    g.push(&mut v, &new, true);
    g.pull(&mut v);

    let node = v.replica.tree.get("new.png").unwrap();
    let from = node.blob["payload_msg"].as_i64().unwrap_or(g.msgs.len() as i64);
    let payload = decode_record(&ring(&[1, 2]), &g.msgs[from as usize - 1].2).unwrap().payload;
    let at = |i: usize| node.blob["inline"][i].as_u64().unwrap() as usize;
    assert_eq!(&payload[at(0)..at(0) + at(1)], b"IMAGE");
}

/// Uploaded with a key that was just replaced, then removed and let in again before the next upload.
#[test]
fn a_fresh_vault_sends_its_rejected_uploads_again() {
    let (alice, bob) = (person(1), person(2));
    let mut g = Group::default();
    let mut v = vault_of(&mut g, &alice, &bob);
    let both = [member(&alice, "alice"), member(&bob, "bob")];
    g.members(&ring(&[1, 2]), &alice, &both, Some(1), &[]);
    g.push(&mut v, &disk(&[("a.png", "image")]), true);
    let mut fresh = Vault::new(bob, None);
    let rep = g.pull(&mut fresh);
    fresh.pulled(&rep);
    assert_eq!(fresh.resend.len(), 1);
}

#[test]
fn a_change_of_case_removes_the_old_name_first() {
    let (alice, bob) = (person(1), person(2));
    for (old, new) in [
        ("readme.md", "Readme.md"),
        ("Readme.md", "readme.md"),
        ("img.png", "Img.png"),
        ("Img.png", "img.png"),
    ] {
        let mut g = Group::default();
        let mut v = vault_of(&mut g, &alice, &bob);
        let mut other = Vault::new(alice.clone(), None);
        let (before, after) = (disk(&[(old, "text\n")]), disk(&[(new, "text\n")]));
        g.push(&mut v, &before, true);
        g.sync(&mut v, &before);
        g.sync(&mut other, &before);
        g.push(&mut v, &after, true);
        g.pull(&mut other);
        let names: Vec<&String> = other.replica.tree.nodes.values().map(|n| &n.path).collect();
        assert_eq!(names, [new], "no conflict copy");
        let (ops, _) = other.plan_materialize(&shas(&before));
        assert_eq!(ops.len(), 2);
        assert!(format!("{:?}", ops[0]).starts_with("Delete"), "{ops:?}");
    }
}

#[test]
fn notes_saved_in_shards_come_back() {
    let (alice, bob) = (person(1), person(2));
    let mut g = Group::default();
    let mut v = vault_of(&mut g, &alice, &bob);
    let mut d: Disk = (0..200)
        .flat_map(|i| disk(&[(format!("{i}.md").as_str(), format!("note {i}\n").as_str())]))
        .collect();
    g.push(&mut v, &d, true);
    g.sync(&mut v, &d);
    let names = v.replica.texts.shard_names().unwrap();
    assert!(names.len() > 1 && names.len() <= 64);

    let mut back = Vault::load(bob, &v.save_main().unwrap()).unwrap();
    assert_eq!(back.replica.texts.missing_shards(), names);
    let first = v.replica.texts.shard(&names[0]).unwrap();
    assert!(back.replica.texts.add_shard(&names[1], &first).is_err(), "content of another shard");
    for n in &names {
        back.replica.texts.add_shard(n, &v.replica.texts.shard(n).unwrap()).unwrap();
    }
    assert!(back.replica.texts.missing_shards().is_empty());
    assert_eq!(back.save().unwrap(), v.save().unwrap());

    // One edit changes one shard.
    d.extend(disk(&[("7.md", "note 7, changed\n")]));
    g.push(&mut back, &d, true);
    g.sync(&mut back, &d);
    let now = back.replica.texts.shard_names().unwrap();
    assert_eq!(now.iter().filter(|n| !names.contains(n)).count(), 1);
}

/// Alice and Bob in one vault, both with `files`.
fn two(g: &mut Group, files: &Disk) -> (Vault, Vault) {
    let (alice, bob) = (person(1), person(2));
    let mut b = vault_of(g, &alice, &bob);
    let mut a = Vault::new(alice, None);
    g.sync(&mut a, &Disk::new());
    g.push(&mut a, files, true);
    g.sync(&mut a, files);
    g.sync(&mut b, files);
    (a, b)
}

fn renamed(files: &[(&str, &str)], names: &[(&str, &str)]) -> Disk {
    let mut d = disk(files);
    for (from, to) in names {
        d.get_mut(*to).unwrap().from = Some(from.to_string());
    }
    d
}

fn plan(v: &Vault, on_disk: &Disk) -> Vec<String> {
    let (ops, _) = v.plan_materialize(&shas(on_disk));
    let show = |o: &DiskOp| match o {
        DiskOp::Move { from, to } => format!("move {from} {to}"),
        DiskOp::Write { path, text, .. } => format!("write {path} {:?}", text.as_deref().unwrap_or("")),
        DiskOp::Delete { path } => format!("delete {path}"),
        _ => "folder".into(),
    };
    ops.iter().map(show).collect()
}

fn notes(v: &Vault) -> Vec<(String, String)> {
    let r = &v.replica;
    r.tree.nodes.keys().map(|p| (p.clone(), r.text(p).unwrap())).collect()
}

fn note(p: &str, t: &str) -> (String, String) {
    (p.into(), t.into())
}

#[test]
fn a_renamed_note_is_the_same_note_at_the_new_path() {
    let mut g = Group::default();
    let old = disk(&[("e1.md", ""), ("e2.md", ""), ("old.md", "one\n")]);
    let (mut a, mut b) = two(&mut g, &old);
    let doc = |v: &Vault, p: &str| v.replica.tree.get(p).unwrap().doc.clone();
    let was = doc(&a, "old.md");
    let new = renamed(
        &[("f2.md", ""), ("f1.md", ""), ("sub/new.md", "one\n")],
        &[("old.md", "sub/new.md"), ("e1.md", "f1.md"), ("e2.md", "f2.md")],
    );
    g.push(&mut a, &new, true);
    g.sync(&mut a, &new);
    assert!(nothing_to_send(&a, &new));
    assert_eq!(doc(&a, "sub/new.md"), was);
    g.pull(&mut b);
    let ops = plan(&b, &old);
    assert_eq!(ops[..3], ["move e1.md f1.md", "move e2.md f2.md", "move old.md sub/new.md"]);
    assert!(!ops.iter().any(|o| o.starts_with("delete")), "{ops:?}");

    // Bob, still at the old path, edits: his edit follows the note, also after a second rename and a restart.
    let again = renamed(
        &[("f2.md", ""), ("f1.md", ""), ("last.md", "zero\none\n")],
        &[("sub/new.md", "last.md")],
    );
    g.push(&mut a, &again, true);
    g.pull(&mut b);
    let mut b = Vault::load(b.replica.me.clone(), &b.save().unwrap()).unwrap();
    g.push(&mut b, &disk(&[("e1.md", ""), ("e2.md", ""), ("old.md", "one\nbob\n")]), true);
    g.pull(&mut a);
    let want = [note("f1.md", ""), note("f2.md", ""), note("last.md", "zero\none\nbob\n")];
    assert_eq!(notes(&a), want);
}

#[test]
fn a_rename_wins_over_an_edit_that_came_before_it() {
    let mut g = Group::default();
    let old = disk(&[("old.md", "one\n")]);
    let new = renamed(&[("new.md", "alice\none\n")], &[("old.md", "new.md")]);
    let (mut a, mut b) = two(&mut g, &old);
    g.push(&mut b, &disk(&[("old.md", "one\nbob\n")]), true);
    g.pull(&mut a); // the log only: her folder is as it was
    g.push(&mut a, &new, true);
    for v in [&mut a, &mut b] {
        g.pull(v);
        assert_eq!(notes(v), [note("new.md", "alice\none\nbob\n")]);
    }
    assert_eq!(a.replica.tree, b.replica.tree);
}

#[test]
fn an_edit_not_seen_when_the_rename_was_sent_keeps_the_old_name_and_everything_written() {
    let mut g = Group::default();
    let old = disk(&[("old.md", "one\n")]);
    let (mut a, mut b) = two(&mut g, &old);
    g.push(&mut b, &disk(&[("old.md", "one\nbob\n")]), true);
    let new = renamed(&[("new.md", "alice\none\n")], &[("old.md", "new.md")]);
    g.push(&mut a, &new, true);
    g.pull(&mut a);
    assert_eq!(notes(&a), [note("old.md", "alice\none\nbob\n")]);
    assert_eq!(plan(&a, &new), ["move new.md old.md", "write old.md \"alice\\none\\nbob\\n\""]);
}

#[test]
fn a_rename_leaves_another_note_that_took_the_old_name() {
    let mut g = Group::default();
    let old = disk(&[("old.md", "one\n")]);
    let (mut a, mut b) = two(&mut g, &old);
    g.push(&mut b, &renamed(&[("his.md", "one\n")], &[("old.md", "his.md")]), true);
    g.sync(&mut b, &disk(&[("his.md", "one\n")]));
    g.push(&mut b, &disk(&[("his.md", "one\n"), ("old.md", "other\n")]), true);
    g.pull(&mut a);
    g.push(&mut a, &renamed(&[("new.md", "one\n")], &[("old.md", "new.md")]), true);
    g.pull(&mut a);
    assert_eq!(notes(&a), [note("his.md", "one\n"), note("old.md", "other\n")]);
}

#[test]
fn many_renames_go_out_in_full_records_with_each_delete_beside_its_note() {
    let mut g = Group::default();
    let names: Vec<(String, String)> = (0..300).map(|i| (format!("a/{i}.md"), format!("b/{i}.md"))).collect();
    let text = |i: usize| format!("note {i}\n");
    let at = |new: bool| -> Disk {
        let f = |(i, (o, n)): (usize, &(String, String))| {
            let p = if new { n } else { o };
            let mut f = LocalFile::from_bytes(p, text(i).into_bytes(), 1.0);
            f.from = new.then(|| o.clone());
            (p.clone(), f)
        };
        names.iter().enumerate().map(f).collect()
    };
    let (mut a, mut b) = two(&mut g, &at(false));
    g.push(&mut a, &at(true), true);
    g.pull(&mut b);
    assert_eq!(b.replica.tree.nodes.len(), 300, "no note is gone between two records");
    g.push(&mut a, &at(true), true);
    g.sync(&mut a, &at(true));
    assert!(nothing_to_send(&a, &at(true)));
    g.pull(&mut b);
    assert_eq!(plan(&b, &at(false)).iter().filter(|o| o.starts_with("move")).count(), 300);
}
