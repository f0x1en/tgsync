// SPDX-License-Identifier: AGPL-3.0-or-later
// Telegram's pushes: only a message in our group that we did not send means "fetch now".
import assert from "node:assert/strict";
import { test } from "node:test";
import { newIn } from "../src/node/telegram.ts";

const msg = (channelId: number, id: number) => ({ _: "updateNewChannelMessage", message: { _: "message", id, peerId: { _: "peerChannel", channelId } } });
const wrap = (...updates: unknown[]) => ({ _: "updates", updates, users: [], chats: [], date: 0, seq: 0 }) as any;

test("a new message in our group is news; ours, or another group's, is not", () => {
  assert.equal(newIn(wrap(msg(7, 1)), 7, new Set()), true);
  assert.equal(newIn(wrap(msg(7, 1)), 7, new Set([1])), false);
  assert.equal(newIn(wrap(msg(8, 1)), 7, new Set()), false);
  assert.equal(newIn({ _: "updateShort", update: msg(7, 2), date: 0 } as any, 7, new Set()), true);
  assert.equal(newIn(wrap({ _: "updateChannelTooLong", channelId: 7 }), 7, new Set()), true);
  assert.equal(newIn({ _: "updatesTooLong" } as any, 7, new Set()), false);
});
