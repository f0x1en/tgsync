# Dev shortcuts. Once: `npm install`.

.PHONY: check plugin live rust sim wasm install phone

check: rust plugin ## everything CI runs except the long simulation

plugin: wasm ## type check, tests (host + plugin), build main.js
	npm run build && npm test

install: ## build and copy the plugin into VAULT=~/path/to/vault
	@test -n "$(VAULT)" || { echo "usage: make install VAULT=~/path/to/vault"; exit 1; }
	npm run -s build && mkdir -p "$(VAULT)/.obsidian/plugins/tgsync" && cp main.js manifest.json styles.css "$(VAULT)/.obsidian/plugins/tgsync/"

phone: ## build and copy the plugin onto an Android phone over adb, into PHONE_VAULT (default /sdcard/vaults/c); then reload it in Obsidian
	npm run -s build && adb push main.js manifest.json styles.css "$(or $(PHONE_VAULT),/sdcard/vaults/c)/.obsidian/plugins/tgsync/"

live:   ## two-person test on REAL Telegram (accounts default + b logged in); KEEP=1 keeps folders
	npm run -s live -- $(if $(KEEP),--keep)

rust:   ## Rust core (core/): tests, incl. spec/vectors.json
	cd core && cargo test

sim:    ## deterministic simulation: many clients, faults, convergence check. SEEDS=n (default 10000)
	cd core && cargo run --release -q -p tgsync-sim -- --seeds $(or $(SEEDS),10000)

wasm:   ## Rust core -> WebAssembly (core/pkg-web). Without the wasm32 target, fetches CI's build
	@if rustup target list --installed 2>/dev/null | grep -qx wasm32-unknown-unknown && command -v wasm-bindgen >/dev/null; then \
	  cd core && cargo build --profile wasm -p tgsync-wasm --target wasm32-unknown-unknown && \
	  wasm-bindgen --target web --out-dir pkg-web target/wasm32-unknown-unknown/wasm/tgsync_wasm.wasm && \
	  sed -i '/^\/\* eslint-disable \*\/$$/d' pkg-web/*.d.ts && ../scripts/core-source-hash.sh > pkg-web/source.sha256 && \
	  wasm-bindgen --target nodejs --out-dir pkg target/wasm32-unknown-unknown/wasm/tgsync_wasm.wasm; \
	else scripts/fetch-wasm.sh; fi
