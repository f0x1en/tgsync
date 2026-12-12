// SPDX-License-Identifier: AGPL-3.0-or-later
// How fast one Telegram account may go now: learned from Telegram's flood waits, kept between runs.
import { platform } from "../platform.ts";
import { checkProfileName } from "./home.ts";

const CALM_MS = 10 * 60_000; // this long without a flood wait halves the slow-down
const MAX_FACTOR = 64;
const FLOOR_STEP = 1.5; // each flood wait raises the lasting floor this much
const MAX_FLOOR = 8;
const FLOOR_CALM_MS = 3 * 24 * 60 * 60_000; // this long without a flood wait lowers the floor one step

/** How much slower than normal one Telegram account goes now (1 = normal). Each flood wait doubles it;
 *  each calm 10 minutes halve it again, down to the account's floor. The floor is what the account has
 *  learned: each flood wait raises it 1.5x (a wait of 60 s or more: twice), up to 8x, and each calm 3 days
 *  lower it one step, down to 1. Saved per account (`pace.json`), so a restart does not forget it. */
export class Pace {
  private static all = new Map<string, Pace>();
  factor = 1;
  /** Never slower than this now: learned from earlier flood waits. */
  floor = 1;
  /** Since when the floor holds (its calm time counts from here). */
  floorSince = Date.now();
  /** Since when the current factor holds (calm time counts from here). */
  since = Date.now();
  /** No calls before this (end of Telegram's last flood wait). */
  until = 0;
  /** By hand, for one sync: ignore the learned slow-down (Telegram's own wait, `until`, still holds). Not saved. */
  fast = false;

  private constructor(private key: string | null) {
    try { Object.assign(this, JSON.parse(platform().store.get(key!)!)); } catch { /* none yet */ }
  }

  static of(profile: string): Pace {
    let p = Pace.all.get(profile);
    if (!p) Pace.all.set(profile, (p = new Pace(`${checkProfileName(profile)}/pace.json`)));
    return p;
  }

  /** For tests and the sandbox: not saved. */
  static memory(): Pace { return new Pace(null); }

  now(): number {
    const days = Math.floor((Date.now() - this.floorSince) / FLOOR_CALM_MS);
    if (days > 0 && this.floor > 1) {
      const was = this.floor;
      this.floor = Math.max(1, this.floor / FLOOR_STEP ** days);
      if (this.factor <= was) this.factor = this.floor; // resting on the floor: it comes down with it
      this.floorSince += days * FLOOR_CALM_MS;
      this.save();
    }
    const calm = Math.floor((Date.now() - this.since) / CALM_MS);
    if (calm > 0 && this.factor > this.floor) {
      this.factor = Math.max(this.floor, this.factor / 2 ** calm);
      this.since += calm * CALM_MS;
      this.save();
    }
    return this.fast ? 1 : Math.max(this.factor, this.floor);
  }

  flood(seconds: number): void {
    this.now(); // brings factor and floor up to date
    const now = Math.max(this.factor, this.floor); // the learned pace, also while fast
    this.floor = Math.min(MAX_FLOOR, this.floor * FLOOR_STEP ** (seconds >= 60 ? 2 : 1));
    this.floorSince = Date.now();
    this.factor = Math.min(MAX_FACTOR, Math.max(now * 2, this.floor));
    this.since = Date.now();
    this.until = Math.max(this.until, Date.now() + seconds * 1000);
    this.save();
  }

  private save(): void {
    if (!this.key) return;
    try { platform().store.set(this.key, JSON.stringify({ factor: this.factor, since: this.since, until: this.until, floor: this.floor, floorSince: this.floorSince })); } catch { /* best effort */ }
  }
}
