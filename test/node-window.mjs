// The desktop code reads Node's modules and timers through `window`, as in Obsidian's desktop window.
// Under plain Node (tests, scripts) there is no window: this makes one. Loaded with `node --import`.
import { createRequire } from "node:module";
globalThis.window ??= globalThis;
globalThis.require ??= createRequire(import.meta.url);
