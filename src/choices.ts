// SPDX-License-Identifier: AGPL-3.0-or-later
// What this device syncs: kinds of files and Obsidian settings it can leave out, as ignore rules.
// Rules are written for `.obsidian`; deviceIgnore() moves them to the vault's own config folder (Vault#configDir).

export const CHOICES = {
  images: { name: "Images", desc: "png, jpg, gif, svg, webp, heic…", rules: ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.bmp", "*.svg", "*.webp", "*.avif", "*.heic"] },
  audio: { name: "Audio", desc: "mp3, wav, m4a, ogg, flac…", rules: ["*.mp3", "*.wav", "*.m4a", "*.ogg", "*.flac", "*.3gp"] },
  video: { name: "Videos", desc: "mp4, mov, mkv, webm…", rules: ["*.mp4", "*.mov", "*.mkv", "*.webm", "*.ogv"] },
  pdf: { name: "PDFs", desc: "", rules: ["*.pdf"] },
  appearance: { name: "Appearance, themes and CSS snippets", desc: "", rules: [".obsidian/appearance.json", ".obsidian/themes/", ".obsidian/snippets/"] },
  hotkeys: { name: "Hotkeys", desc: "", rules: [".obsidian/hotkeys.json"] },
  plugins: { name: "Community plugins and their settings", desc: "", rules: [".obsidian/community-plugins.json", ".obsidian/plugins/"] },
  settings: { name: "All other Obsidian settings", desc: "Core plugins, editor, files and links…", rules: [".obsidian/*.json"] },
} as const;

export type Choice = keyof typeof CHOICES;

/** The ignore file for: these kinds left out, and these folders (one per line or comma).
 *  `configDir`: the vault's Obsidian config folder, if renamed. */
export function deviceIgnore(skip: readonly string[], folders: string, configDir = ".obsidian"): string {
  const out = ["# what this device does not sync (tgsync settings, What syncs)"];
  for (const k of skip) out.push(...(CHOICES[k as Choice]?.rules ?? []));
  // "all other settings" (.obsidian/*.json) left out: still sync the settings files of the kinds kept
  if (skip.includes("settings")) {
    for (const [k, c] of Object.entries(CHOICES)) if (!skip.includes(k)) out.push(...c.rules.filter((r) => r.endsWith(".json")).map((r) => `!${r}`));
  }
  for (const f of folders.split(/[\n,]/).map((f) => f.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean)) out.push(`/${f}/`);
  return out.map((r) => r.replace(/^(!?)\.obsidian\//, `$1${configDir}/`)).join("\n") + "\n";
}
