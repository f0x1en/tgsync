// SPDX-License-Identifier: AGPL-3.0-or-later
//! Taking back one person's edits of a note keeps what others wrote after them.
use tgsync_core::text::{sha_hex, Texts};

#[test]
fn undoing_bobs_edits_keeps_alices_later_lines() {
    let mut t = Texts::default();
    let put = |t: &mut Texts, base: Option<&str>, text: &str, peer: u64| {
        let e = t.prepare(base.map(|_| "d"), base, text, "d", peer).unwrap();
        assert_eq!(t.import(&e.doc, &e.update).unwrap(), text);
        sha_hex(text)
    };
    let v1 = put(&mut t, None, "plan\nmilk\n", 1); // alice
    let v2 = put(&mut t, Some(&v1), "plan\nJUNK\n", 2); // bob: deletes milk, writes junk
    let v3 = put(&mut t, Some(&v2), "plan\nJUNK\nbread\n", 3); // alice, after bob
    let v4 = put(&mut t, Some(&v3), "JUNK AGAIN\nplan\nJUNK\nbread\n", 4); // bob again
    let back = t
        .undo_edits("d", &[(v4, "plan\nJUNK\nbread\n".into()), (v2.clone(), "plan\nmilk\n".into())])
        .unwrap();
    assert_eq!(back, "plan\nmilk\nbread\n", "bob's junk gone, milk back, alice's bread kept");
    assert_eq!(t.text("d").unwrap(), "JUNK AGAIN\nplan\nJUNK\nbread\n", "nothing stored");
    assert!(t.undo_edits("d", &[("no such version".into(), String::new())]).is_none());
}
