// SPDX-License-Identifier: AGPL-3.0-or-later
// Dead connections. mtcute reconnects forever, so a call over a dead network or proxy would wait
// forever. A call fails once the client has been unable to connect for OFFLINE_MS in a row. Slow but
// working transfers (a big chunk over mobile data) are never cut: only "connecting"/"offline" time counts.
import type { TelegramTransport } from "@mtcute/core";
import { OfflineError } from "../transport.ts";

export const OFFLINE_MS = 60_000;
const downSince = new WeakMap<object, number | null>();
type Watched = { onConnectionState: { add(f: (s: string) => void): void } };

/** `tr`, but one attempt to connect ends after `ms` (mtcute then tries again). Begun while the VPN is off, an attempt
 *  gets no answer at all: without this it hangs on, also when the VPN is back. */
export function withConnectLimit(tr: TelegramTransport, ms = 10_000): TelegramTransport {
  const connect = tr.connect.bind(tr);
  tr.connect = async (dc, signal) => {
    const stop = new AbortController(), end = () => stop.abort(signal.reason);
    const cut = new Promise<never>((_, no) => stop.signal.addEventListener("abort", () => no(stop.signal.reason as Error)));
    if (signal.aborted) end();
    signal.addEventListener("abort", end);
    const t = window.setTimeout(() => stop.abort(new Error("connecting timed out")), ms);
    const conn = Promise.resolve(connect(dc, stop.signal));
    try { return await Promise.race([conn, cut]); } catch (e) {
      conn.then((c) => c.close(), () => {}); // a proxy's handshake does not hear `stop`: it may still finish
      throw e;
    } finally {
      window.clearTimeout(t);
      signal.removeEventListener("abort", end);
    }
  };
  return tr;
}

export function watchConnection(tg: Watched): void {
  downSince.set(tg, null);
  tg.onConnectionState.add((s) => {
    const down = s === "connecting" || s === "offline";
    downSince.set(tg, down ? (downSince.get(tg) ?? Date.now()) : null);
  });
}

/** `p`, or a TransportError once `tg` has been unable to reach Telegram for `ms` in a row. `then`: what to do next. */
export function whileReachable<T>(tg: object, p: Promise<T>, ms = OFFLINE_MS, then = ""): Promise<T> {
  let t: number | undefined;
  const dead = new Promise<never>((_, no) => {
    t = window.setInterval(() => {
      const since = downSince.get(tg);
      if (since != null && Date.now() - since >= ms) {
        no(new OfflineError(`Can't reach Telegram. Check your internet or VPN. ${then}`.trim()));
      }
    }, Math.min(1000, ms));
  });
  return Promise.race([p, dead]).finally(() => window.clearInterval(t));
}
