// SPDX-License-Identifier: AGPL-3.0-or-later
// Vault path rules, ignore rules and conflict-copy names (PROTOCOL.md section 8).
import ignore from "ignore";

export const INTERNAL_DIR = ".tgsync";
export const TMP_SUFFIX = ".tgsync-tmp";
const MAX_PATH_LEN = 240;
// eslint-disable-next-line no-control-regex -- control characters are not allowed in file names on Windows
const BAD_CHARS = /[<>:"|?*\x00-\x1f\\]/;
const RESERVED = new Set(["CON", "PRN", "AUX", "NUL",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((i) => [`COM${i}`, `LPT${i}`])]);

export class PathError extends Error {}

/** Validate and normalise a vault-relative path; throws PathError for unsafe ones. */
export function normalize(rel: string): string {
  if (typeof rel !== "string" || !rel || [...rel].length > MAX_PATH_LEN) throw new PathError("bad path length");
  rel = rel.normalize("NFC");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) throw new PathError(`absolute path not allowed: ${rel}`);
  if (BAD_CHARS.test(rel)) throw new PathError(`illegal characters: ${rel}`);
  const parts = rel.split("/");
  for (const p of parts) {
    if (p === "" || p === "." || p === "..") throw new PathError(`bad path component in ${rel}`);
    if (p.endsWith(".") || p.endsWith(" ")) throw new PathError(`component ends with dot/space: ${rel}`);
    if (RESERVED.has(p.split(".")[0].toUpperCase())) throw new PathError(`reserved Windows name in ${rel}`);
  }
  if (parts[0] === INTERNAL_DIR || parts[0] === ".git") throw new PathError(`reserved directory: ${rel}`);
  if (rel.endsWith(TMP_SUFFIX)) throw new PathError("reserved suffix");
  return parts.join("/");
}

/** Built-in ignore rules; checked against spec/vectors.json. */
export const DEFAULT_IGNORE = "\n# tgsync ignore rules (gitignore syntax)\n.tgsync/\n.tgsync.was-*/\n.git/\n*.tgsync-tmp\n.DS_Store\nThumbs.db\ndesktop.ini\n# editor scratch files (vim/nvim swap + backup, emacs locks/autosaves, nvim's write probe)\n*.swp\n*.swo\n*.swx\n*~\n.#*\n\\#*#\n4913\n.netrwhist\n# Obsidian: per-device UI state churns constantly and conflicts for no reason\n.obsidian/workspace.json\n.obsidian/workspace-mobile.json\n.obsidian/workspaces.json\n.obsidian/cache\n.trash/\n# the tgsync plugin itself: each device has its own (phones need their build; settings are per device)\n.obsidian/plugins/tgsync/\n";

/** gitignore matcher for the built-in rules plus a vault's .tgsyncignore text. Folders end with "/". */
export function makeIgnore(extra = ""): (rel: string) => boolean {
  const ig = ignore().add(DEFAULT_IGNORE).add(extra);
  return (rel) => ig.ignores(rel);
}
