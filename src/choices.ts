// SPDX-License-Identifier: AGPL-3.0-or-later
// What this device syncs: only the folders picked (none at first), minus the folders left out, as ignore rules.

/** A folder as rule text: `\` read as `/`, no slash at either end ("" or ".": the whole vault), pattern characters escaped. */
const folder = (f: string) => f.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").replace(/^\.$/, "").replace(/[[\]*?]/g, "\\$&");

/** The ignore file: only the folders in `synced` sync (none: nothing but the vault's .tgsyncignore), except the
 *  folders in `skip`. The vault's Obsidian config folder is a folder like any other. */
export function deviceIgnore(synced: readonly string[], skip: readonly string[]): string {
  const out = ["# what this device syncs (tgsync settings, Synced folders)"];
  const whole = synced.some((f) => !folder(f)); // "." picked: everything
  if (!whole) out.push("/*", "!/.tgsyncignore");
  // shortcut: matching ignores letter case (as all rules do), so on Linux or Android "notes/" also syncs with "Notes"; fine while such pairs are rare
  const keep = whole ? [] : synced.map(folder).filter(Boolean), inside = (f: string) => keep.some((k) => f.startsWith(k + "/"));
  // each level: hide all, then let the way to a picked folder back in
  const ways = new Set(keep.filter((f) => !inside(f)).flatMap((f) => f.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"))));
  for (let d = 1; [...ways].some((w) => w.split("/").length === d); d++) {
    const level = [...ways].filter((w) => w.split("/").length === d);
    for (const parent of new Set(level.map((w) => w.split("/").slice(0, -1).join("/")))) if (parent) out.push(`/${parent}/*`);
    out.push(...level.map((w) => `!/${w}/`));
  }
  for (const f of skip.map(folder).filter(Boolean)) out.push(`/${f}/`);
  return out.join("\n") + "\n";
}
