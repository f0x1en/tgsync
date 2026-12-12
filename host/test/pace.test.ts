// SPDX-License-Identifier: AGPL-3.0-or-later
// Pace: a flood wait slows the account down; calm time brings it back down to what the account has learned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pace } from "../src/node/pace.ts";

test("a flood wait doubles the slow-down; each calm 10 minutes halve it, down to the learned floor", () => {
  const p = Pace.memory();
  assert.equal(p.now(), 1);
  p.flood(5);
  p.flood(5);
  assert.equal(p.now(), 4);
  assert.ok(p.until > Date.now(), "no calls until Telegram's wait is over");
  p.since -= 10 * 60_000;
  assert.equal(p.now(), 2.25, "halved, but not below the floor of two waits (1.5 x 1.5)");
  p.since -= 60 * 60_000;
  assert.equal(p.now(), 2.25, "the floor stays after a calm hour: the next wait is harder to hit");
});

test("the floor: a long wait counts twice, it stops at 8x, and calm days lower it back to normal", () => {
  const p = Pace.memory();
  p.flood(90);
  assert.equal(p.floor, 2.25, "a wait of 60 s or more raises the floor twice");
  for (let i = 0; i < 10; i++) p.flood(5);
  assert.equal(p.floor, 8);
  p.since -= 24 * 60 * 60_000;
  assert.equal(p.now(), 8);
  p.floorSince -= 3 * 24 * 60 * 60_000;
  assert.equal(p.now(), 8 / 1.5, "3 calm days: one step down");
  p.floorSince -= 30 * 24 * 60 * 60_000;
  p.since -= 24 * 60 * 60_000;
  assert.equal(p.now(), 1, "a calm month: back to the set speed, not lower");
});

test("fast, by hand for one sync: normal speed now, but it still learns, and Telegram's wait still holds", () => {
  const p = Pace.memory();
  p.flood(5);
  p.fast = true;
  assert.equal(p.now(), 1);
  p.flood(5);
  assert.equal(p.now(), 1);
  assert.ok(p.until > Date.now(), "Telegram's wait is not ours to skip");
  p.fast = false;
  assert.equal(p.now(), 4, "after the sync: the learned slow-down, as if fast had not been on");
});
