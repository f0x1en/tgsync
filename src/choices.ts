// SPDX-License-Identifier: AGPL-3.0-or-later
// What this device syncs: kinds of files and Obsidian settings it can leave out, as ignore rules.
// `@/` in a rule: the vault's Obsidian config folder (Vault#configDir); deviceIgnore() fills it in.
import { defaultIgnore } from "../host/src/paths.ts";

export const CHOICES = {
  images: { name: "Images", desc: "png, jpg, gif, svg, webp, heic…", rules: ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.bmp", "*.svg", "*.webp", "*.avif", "*.heic"] },
  audio: { name: "Audio", desc: "mp3, wav, m4a, ogg, flac…", rules: ["*.mp3", "*.wav", "*.m4a", "*.ogg", "*.flac", "*.3gp"] },
  video: { name: "Videos", desc: "mp4, mov, mkv, webm…", rules: ["*.mp4", "*.mov", "*.mkv", "*.webm", "*.ogv"] },
  pdf: { name: "PDFs", desc: "", rules: ["*.pdf"] },
  other: { name: "Other files", desc: "zip, docx, exe… anything with an extension not a note, canvas, base or kind above", rules: [] },
  noext: { name: "Files with no extension", desc: "Makefile, LICENSE, Dockerfile…", rules: [] },
  appearance: { name: "Appearance, themes and CSS snippets", desc: "", rules: ["@/appearance.json", "@/themes/", "@/snippets/"] },
  hotkeys: { name: "Hotkeys", desc: "", rules: ["@/hotkeys.json"] },
  plugins: { name: "Community plugins and their settings", desc: "", rules: ["@/community-plugins.json", "@/plugins/"] },
  settings: { name: "All other Obsidian settings", desc: "Core plugins, editor, files and links…", rules: ["@/*.json"] },
} as const;

export type Choice = keyof typeof CHOICES;

/** A new device syncs notes, their pictures and Obsidian settings; PDFs, audio, video and other files only when turned on. */
export const DEFAULT_SKIP: Choice[] = ["audio", "video", "pdf", "other"];

/** A folder as rule text: `\` read as `/`, no slash at either end ("" = the vault's top), pattern characters escaped. */
const folder = (f: string) => f.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").replace(/[[\]*?]/g, "\\$&");

/** The ignore file for: these kinds left out, and these folders not synced (one per line or comma); only the folders
 *  in `synced` sync ("/": the whole vault; none: no folder), the config folder following its own switches.
 *  `configDir`: the vault's Obsidian config folder (Vault#configDir). */
export function deviceIgnore(skip: readonly string[], folders: string, configDir: string, synced: readonly string[] = ["/"]): string {
  const out = ["# what this device does not sync (tgsync settings, What syncs)"];
  // first: the rules after it may leave out more, never let these back in
  if (skip.includes("noext")) out.push("*", "!*.*", "!*/", "!@/**", defaultIgnore(configDir)); // the config folder follows its own switches; what "!*.*" lets back in stays out
  if (skip.includes("other")) { // every file with an extension, except notes, Obsidian's config and the kinds kept
    out.push("*.*", "!*/", "!*.md", "!*.canvas", "!*.base", "!.tgsyncignore", "!@/**");
    for (const [k, c] of Object.entries(CHOICES)) if (!skip.includes(k)) out.push(...c.rules.map((r) => `!${r}`));
    out.push(defaultIgnore(configDir)); // what the lines above let back in (.trash/, workspace.json…) stays out
  }
  for (const k of skip) out.push(...(CHOICES[k as Choice]?.rules ?? []));
  // "all other settings" (@/*.json) left out: still sync the settings files of the kinds kept
  if (skip.includes("settings")) {
    for (const [k, c] of Object.entries(CHOICES)) if (!skip.includes(k)) out.push(...c.rules.filter((r) => r.endsWith(".json")).map((r) => `!${r}`));
  }
  // after the kind rules: their "!*/" would let every folder back in. Each level: hide all, then let the way in back.
  // shortcut: matching ignores letter case (as all rules do), so on Linux or Android "notes/" also syncs with "Notes"; fine while such pairs are rare
  const keep = synced.map(folder);
  if (!keep.includes("")) {
    const mine = keep.filter((f) => f && f !== configDir && !f.startsWith(configDir + "/")), inside = (f: string) => mine.some((k) => f.startsWith(k + "/"));
    const ways = new Set(mine.filter((f) => !inside(f)).flatMap((f) => f.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"))));
    out.push("/*", "!/.tgsyncignore", `!/${configDir}/`);
    for (let d = 1; [...ways].some((w) => w.split("/").length === d); d++) {
      const level = [...ways].filter((w) => w.split("/").length === d);
      for (const parent of new Set(level.map((w) => w.split("/").slice(0, -1).join("/")))) if (parent) out.push(`/${parent}/*`);
      out.push(...level.map((w) => `!/${w}/`));
    }
  }
  for (const f of folders.split(/[\n,]/).map(folder).filter(Boolean)) out.push(`/${f}/`);
  return out.map((r) => r.replace(/^(!?)@\//, `$1${configDir}/`)).join("\n") + "\n";
}
