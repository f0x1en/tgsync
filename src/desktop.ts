// SPDX-License-Identifier: AGPL-3.0-or-later
// Desktop: the phone's parts (vault through Obsidian, keys in its Keychain), but Telegram over TCP, or
// the proxy set in Advanced. No Node file access. The plugin loads this with import() only on desktop:
// phones have no net/tls.
import { TcpTransport } from "@mtcute/node";
import { WebPlatform } from "@mtcute/web";
import type { App } from "obsidian";
import { parseProxy } from "tgsync-core/host/src/node/proxy.ts";
import type { Platform } from "tgsync-core/host/src/platform.ts";
import { Crypto } from "tgsync-core/host/src/web.ts";
import { phonePlatform } from "./mobile.ts";

export function desktopPlatform(app: App, old: Pick<Storage, "getItem"> | null): Platform {
  return {
    ...phonePlatform(app, old),
    mtcute: (proxy) => ({ platform: new WebPlatform(), crypto: new Crypto(), transport: parseProxy(proxy) ?? new TcpTransport() }),
  };
}
