// SPDX-License-Identifier: AGPL-3.0-or-later
// The Rust core (core/), compiled to WebAssembly and embedded in the bundle (esbuild --loader:.wasm=binary).
// Build it with `make wasm` (or fetch CI's build with `scripts/fetch-wasm.sh`).
import * as w from "../../core/pkg-web/tgsync_wasm.js";
import bytes from "../../core/pkg-web/tgsync_wasm_bg.wasm";
import { gunzipSync } from "fflate";

// The plugin build gzips it (esbuild.config.mjs); test builds embed it as it is.
const raw = bytes as unknown as Uint8Array; // esbuild's binary loader
w.initSync({ module: raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw });

export { w };
