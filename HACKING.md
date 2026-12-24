# Hacking on tgsync for Obsidian

See the [UI and UX plan](docs/UI-UX-PLAN.md) for plugin improvements and handoffs. In older plans, `src/setup.ts`,
`src/choices.ts`, `host/` and `core/` are now in [tgsync-core](https://github.com/f0x1en/tgsync-core).

```bash
npm install
make check               # type check, main.js, tests
make install VAULT=~/v   # build and copy the plugin into a vault
npm run dev              # rebuild main.js on every change
scripts/store-check.sh   # the store's linters and audit
```

## Where things are

| File | What it does |
|---|---|
| `src/main.ts` | The plugin: runs the engine through `tgsync-core/host/src/node/host.ts`, syncs automatically. |
| `src/ui.ts`, `src/view.ts` | Windows and settings; the Sync activity pane. |
| `src/mobile.ts`, `src/desktop.ts` | The vault through Obsidian's adapter, keys in the Keychain, a lock in memory. Phones talk to Telegram over WebSocket, desktop over TCP or a proxy (loaded with `import()` on desktop only). |
| `test/plugin.test.ts` | Two plugins on a sandbox folder that plays the Telegram group; `test/obsidian-stub.ts` plays Obsidian. |

## The engine

`package.json` pins `tgsync-core` to a commit. To take a newer one: change the commit there, `npm install`, `make check`.
`.npmrc` lets npm 12 install it (git packages are off by default). Shared versions (`@mtcute/*`, `@noble/hashes`,
`diff`, `fflate`) must equal the engine's, or `main.js` carries two copies.
Setup steps and sync choices are in the engine, so the web app shares them; only their windows are here.

## Releases

Run `scripts/store-check.sh`, bump `manifest.json`, `package.json` and `versions.json`, then push a tag equal to
`manifest.json`'s version: `.github/workflows/release.yml` publishes `main.js`, `manifest.json` and `styles.css` with
attestations. The store rebuilds `main.js` from the tagged commit and checks that it matches byte for byte.
`main.js` must stay free of Node file access and the clipboard (the store flags both): desktop gets only `node:net` and
`node:tls`. Releases carry no Telegram API key. A private build takes one from `TGSYNC_API_ID`/`TGSYNC_API_HASH`;
never publish such a build.
