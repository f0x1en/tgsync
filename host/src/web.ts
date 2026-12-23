// SPDX-License-Identifier: AGPL-3.0-or-later
// Telegram over WebSocket (as web.telegram.org), for phones and browsers.
import { WebCryptoProvider, WebPlatform, WebSocketTransport } from "@mtcute/web";
import { SIMD_AVAILABLE, initSync } from "@mtcute/wasm";
import wasmSimd from "@mtcute/wasm/mtcute-simd.wasm";
import wasmPlain from "@mtcute/wasm/mtcute.wasm";

/** mtcute's crypto, with its wasm inside our bundle instead of fetched from a URL. */
export class Crypto extends WebCryptoProvider {
  override async initialize(): Promise<void> {
    initSync(SIMD_AVAILABLE ? wasmSimd : wasmPlain);
  }
}

/** mtcute over WebSocket (also usable on desktop, for tests). */
export function webMtcute(proxy: string | null) {
  if (proxy) throw new Error("phones connect without a proxy here; leave Proxy empty and use a VPN app if Telegram is blocked");
  return { platform: new WebPlatform(), crypto: new Crypto(), transport: new WebSocketTransport() };
}
