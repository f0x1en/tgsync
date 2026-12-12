# tgsync: project overview

End-to-end encrypted note sync and collaboration, with a private Telegram group as the only backend.
Works as an Obsidian plugin and as a static web app. No server of its own.

| | |
| --- | --- |
| Live web app (demo, no account) | <https://f0x1en.github.io/tgsync-web/?demo> |
| Core + Obsidian plugin | <https://github.com/f0x1en/tgsync> |
| Web app | <https://github.com/f0x1en/tgsync-web> |
| Status | Alpha, v0.3.25, listed in the Obsidian community plugin store |
| License | AGPL-3.0 |

## The problem

Shared notes usually mean a paid sync service or a self-hosted server. tgsync uses Telegram as free,
durable storage, but treats it as untrusted: Telegram only ever sees ciphertext.

## How it works

```
vault ──► plugin / web app (files, UI, Telegram client) ──► Rust core (WASM) ──► sealed messages
                                                            crypto, op log,       in a private
                                                            replay, merging       Telegram group
```

- Every change is a signed, encrypted record appended to the group. The group is an append-only log.
- Every device replays the log with the same rules and reaches the same files. Nothing central decides.
- Concurrent text edits merge through a CRDT ([Loro](https://loro.dev)). Other files keep both versions.

## Engineering

- **One Rust core, two front ends.** Crypto, op log, replay and merging live in a sans-IO Rust crate
  (keys, nonces and the clock are inputs, not side effects). It compiles to WebAssembly and runs unchanged
  in Obsidian and in the browser.
- **Standard crypto only.** age (X25519) wraps the vault key per member; AES-256-GCM with HKDF subkeys for
  content; Ed25519 signatures on records and membership. Removing a member rotates the key. Replays are
  ignored, gaps reported, tampering rejected.
- **Roles enforced by every client.** Owner, admin, editor, viewer. Membership descriptors are signed, so
  a viewer's writes are skipped by everyone, without a server.
- **Written spec.** Wire format and replay rules in [PROTOCOL.md](../PROTOCOL.md), with shared test vectors
  that both Rust and TypeScript run.
- **Deterministic simulation testing.** `core/tgsync-sim` runs N clients against a fake Telegram with
  injected faults (flood waits, crashes mid-upload, duplicate posts, junk
  messages, writes beyond a role). A seed fixes every action, so any failure replays exactly.
  CI runs 2000 seeds per push.
- **Rate-limit aware.** Telegram limits are unpublished. The client caps and spaces sends, backs off on
  each flood wait, and learns a per-account floor that persists across restarts.
- **Backend-free web app.** TypeScript, CodeMirror 6 editor, vault in the browser's private file system
  (OPFS), MTProto over WebSocket, strict CSP, HTML-free rendering. Hosted on GitHub Pages.
  Persian (RTL) and English, light and dark, phone layout.

## Testing and CI

- Rust unit tests + shared test vectors, clippy, rustfmt
- TypeScript tests on Linux, Windows and macOS
- Browser storage and sync tests
- End-to-end: two users syncing in headless Firefox, with axe-core accessibility checks
- Reproducibility check: the committed WebAssembly build must match its source

## Stack

Rust, WebAssembly, TypeScript, CodeMirror 6, Loro (CRDT), mtcute (MTProto), age, AES-GCM, Ed25519,
GitHub Actions, GitHub Pages.

## Where to look first

1. Try the demo: <https://f0x1en.github.io/tgsync-web/?demo> (open a second tab to act as a second person)
2. [`core/tgsync-core`](../core/tgsync-core): the protocol engine
3. [`core/tgsync-sim`](../core/tgsync-sim): the deterministic simulator
4. [PROTOCOL.md](../PROTOCOL.md) and [HACKING.md](../HACKING.md): spec and code tour
