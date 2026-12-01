#!/bin/sh
# The hash of the Rust sources the WebAssembly core (core/pkg-web) is built from. core/pkg-web/source.sha256
# records it, so CI can tell a stale committed build (Rust builds are not byte-for-byte reproducible).
set -eu
cd "$(dirname "$0")/../core"
{ find tgsync-core/src tgsync-wasm/src -type f -name '*.rs' | LC_ALL=C sort | xargs sha256sum
  sha256sum Cargo.toml Cargo.lock tgsync-core/Cargo.toml tgsync-wasm/Cargo.toml; } | sha256sum | cut -d' ' -f1
