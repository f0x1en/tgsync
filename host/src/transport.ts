// SPDX-License-Identifier: AGPL-3.0-or-later
// The group, as the engine sees it: an ordered list of (id, kind, bytes). Telegram, the sandbox
// folder and the in-memory fake below all implement this.

/** `mine`: posted from the Telegram account this device is logged in with. `size`: of its body, in bytes, if known. */
export interface Message { id: number; kind: string; mine?: boolean; size?: number }

export interface Transport {
  send(kind: string, data: Uint8Array): Promise<number>;
  iterAfter(afterId: number): AsyncIterable<Message>;
  fetch(id: number): Promise<Uint8Array>;
  close(): Promise<void>;
  /** Call `fn` when someone else posts in the group, as it happens (Telegram pushes it). -> stop listening. */
  onNew?(fn: () => void): () => void;
}

export class TransportError extends Error {}
/** No connection to Telegram: stop the whole command (every further call would fail the same way). */
export class OfflineError extends TransportError {}

/** Shared in-memory group for tests; each client gets its own `transport()`. */
export class FakeChannel {
  messages = new Map<number, [string, Uint8Array]>();
  nextId = 1;
  sent = 0;
  /** Who posted each message (the `account` of the transport that sent it). */
  senders = new Map<number, string>();

  /** `account`: the Telegram account this client is logged in with (marks its messages `mine`). */
  transport(account = ""): Transport {
    return {
      send: async (kind, data) => {
        const id = this.nextId++;
        this.messages.set(id, [kind, data.slice()]);
        this.senders.set(id, account);
        this.sent++;
        return id;
      },
      iterAfter: (afterId) => {
        const ids = [...this.messages.keys()].filter((i) => i > afterId).sort((a, b) => a - b);
        const msgs = this.messages, senders = this.senders;
        return (async function* () {
          for (const id of ids) yield { id, kind: msgs.get(id)![0], size: msgs.get(id)![1].length, mine: !!account && senders.get(id) === account };
        })();
      },
      fetch: async (id) => {
        const m = this.messages.get(id);
        if (!m) throw new TransportError(`message ${id} missing`);
        return m[1].slice();
      },
      close: async () => {},
    };
  }
}
