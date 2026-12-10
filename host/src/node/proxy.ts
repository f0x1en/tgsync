// SPDX-License-Identifier: AGPL-3.0-or-later
// Telegram over a proxy (desktop): only network modules, no files, so the plugin can use it.
import { HttpProxyTcpTransport, SocksProxyTcpTransport } from "@mtcute/node";
import { TransportError } from "../transport.ts";
import { env } from "../platform.ts";

/** 'socks5://host:port' / 'http://host:port' (optionally user:pass@). A "mixed" port works with either. */
export function parseProxy(url: string | null | undefined) {
  url = url || env("TGSYNC_PROXY");
  if (!url) return null;
  let u: URL;
  try { u = new URL(url.includes("://") ? url : "socks5://" + url); } catch { u = new URL("bad://"); }
  const scheme = ({ "socks5:": "socks5", "socks5h:": "socks5", "socks4:": "socks4", "http:": "http", "https:": "http" } as const)[u.protocol as "http:"];
  if (!scheme || !u.hostname || !u.port) throw new TransportError(`bad proxy '${url}'; use e.g. socks5://127.0.0.1:10808`);
  const auth = { user: decodeURIComponent(u.username) || undefined, password: decodeURIComponent(u.password) || undefined };
  const host = u.hostname.replace(/^\[|\]$/g, ""), port = Number(u.port);
  return scheme === "http"
    ? new HttpProxyTcpTransport({ host, port, ...auth })
    : new SocksProxyTcpTransport({ host, port, version: scheme === "socks4" ? 4 : 5, ...auth });
}
