// SPDX-License-Identifier: AGPL-3.0-or-later
// What this device syncs: only the folders picked (none at first), minus the folders left out, and only the kinds
// of files turned on, as ignore rules. `@/` in a rule: the vault's Obsidian config folder; deviceIgnore() fills it in.
import { configDir as vaultConfigDir, defaultIgnore } from "../host/src/paths.ts";

/** Kinds of files a device can leave out (Selective sync). Notes, canvases and bases always sync. */
export const KINDS = {
  images: { name: "Images", desc: "png, jpg, gif, svg, webp, heic…", rules: ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.bmp", "*.svg", "*.webp", "*.avif", "*.heic"] },
  audio: { name: "Audio", desc: "mp3, wav, m4a, ogg, flac…", rules: ["*.mp3", "*.wav", "*.m4a", "*.ogg", "*.flac", "*.3gp"] },
  video: { name: "Videos", desc: "mp4, mov, mkv, webm…", rules: ["*.mp4", "*.mov", "*.mkv", "*.webm", "*.ogv"] },
  pdf: { name: "PDFs", desc: "", rules: ["*.pdf"] },
  other: { name: "Other types", desc: "zip, docx, exe… anything with an extension not a note, canvas, base or kind above", rules: [] },
  noext: { name: "Files with no extension", desc: "Makefile, LICENSE, Dockerfile…", rules: [] },
} as const;

export type Kind = keyof typeof KINDS;

/** A new device syncs notes, their pictures and files with no extension; PDFs, audio, video and other types only when turned on. */
export const DEFAULT_SKIP: Kind[] = ["audio", "video", "pdf", "other"];

/** Obsidian settings a device can sync (Vault configuration sync), in the config folder. All off at first. */
export const CONFIG = {
  app: { name: "Main settings", rules: ["app.json"] },
  appearance: { name: "Appearance", rules: ["appearance.json"] },
  themes: { name: "Themes and snippets", rules: ["themes/", "snippets/"] },
  hotkeys: { name: "Hotkeys", rules: ["hotkeys.json"] },
  corePlugins: { name: "Active core plugin list", rules: ["core-plugins.json", "core-plugins-migration.json"] },
  coreSettings: { name: "Core plugin settings", rules: ["*.json"] }, // every other settings file of the folder's top
  communityPlugins: { name: "Active community plugin list", rules: ["community-plugins.json"] },
  plugins: { name: "Installed community plugins", rules: ["plugins/"] },
} as const;

export type ConfigPart = keyof typeof CONFIG;

/** A folder as rule text: `\` read as `/`, no slash at either end ("" or ".": the whole vault), pattern characters escaped. */
const folder = (f: string) => f.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").replace(/^\.$/, "").replace(/[[\]*?]/g, "\\$&");

/** The ignore file: only the folders in `synced` sync (none: nothing but the vault's .tgsyncignore), except the
 *  folders in `skip` and the kinds in `kinds`. Of the config folder only the parts in `config` sync. `configDir`: the vault's Obsidian config folder (Vault#configDir). */
export function deviceIgnore(synced: readonly string[], skip: readonly string[], kinds: readonly string[] = [], config: readonly string[] = [], configDir = vaultConfigDir()): string {
  const out = ["# what this device syncs (tgsync settings, Selective sync)"];
  // kinds first: the folder rules after them hide more, never let these back in
  if (kinds.includes("noext")) out.push("*", "!*.*", "!*/", "!@/**", defaultIgnore(configDir)); // the config folder has its own switches; what "!*.*" lets back in stays out
  if (kinds.includes("other")) { // every file with an extension, except notes, the config folder and the kinds kept
    out.push("*.*", "!*/", "!*.md", "!*.canvas", "!*.base", "!.tgsyncignore", "!@/**");
    for (const [k, c] of Object.entries(KINDS)) if (!kinds.includes(k)) out.push(...c.rules.map((r) => `!${r}`));
    out.push(defaultIgnore(configDir)); // what the lines above let back in (.trash/, workspace.json…) stays out
  }
  for (const k of kinds) out.push(...(KINDS[k as Kind]?.rules ?? []));
  const whole = synced.some((f) => !folder(f)); // "." picked: everything
  if (!whole) out.push("/*", "!/.tgsyncignore");
  // shortcut: matching ignores letter case (as all rules do), so on Linux or Android "notes/" also syncs with "Notes"; fine while such pairs are rare
  const keep = whole ? [] : synced.map(folder).filter((f) => f && f !== configDir && !f.startsWith(configDir + "/")), inside = (f: string) => keep.some((k) => f.startsWith(k + "/"));
  // each level: hide all, then let the way to a picked folder back in
  const ways = new Set(keep.filter((f) => !inside(f)).flatMap((f) => f.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"))));
  for (let d = 1; [...ways].some((w) => w.split("/").length === d); d++) {
    const level = [...ways].filter((w) => w.split("/").length === d);
    for (const parent of new Set(level.map((w) => w.split("/").slice(0, -1).join("/")))) if (parent) out.push(`/${parent}/*`);
    out.push(...level.map((w) => `!/${w}/`));
  }
  for (const f of skip.map(folder).filter(Boolean)) out.push(`/${f}/`);
  // the config folder: hidden but for the parts turned on ("*.json" first: the named files after it say for themselves)
  if (!whole && config.length) out.push("!/@/");
  out.push("/@/*");
  for (const [k, c] of Object.entries(CONFIG).sort(([a], [b]) => +(b === "coreSettings") - +(a === "coreSettings"))) {
    if (config.includes(k)) out.push(...c.rules.map((r) => `!/@/${r}`));
    else if (k !== "coreSettings") out.push(...c.rules.map((r) => `/@/${r}`));
  }
  if (config.length) out.push(defaultIgnore(configDir)); // what the lines above let back in (workspace.json, plugins/tgsync/…) stays out
  return out.map((r) => r.replace(/^(!?\/?)@\//, `$1${configDir}/`)).join("\n") + "\n";
}
