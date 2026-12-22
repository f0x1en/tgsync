// SPDX-License-Identifier: AGPL-3.0-or-later
// The same new note made on two devices (a daily note from a template, say): one text with the lines of both.
import { diffLines } from "diff";

const PROPS = /^---\r?\n([\s\S]*?\n)?---[ \t]*(?:\r?\n|$)/;

/** A note's properties, in order: name -> its lines ("" for lines before the first name). */
function props(block: string): Map<string, string> {
  const out = new Map<string, string>();
  let key = "";
  for (const line of block.match(/[^\n]*\n/g) ?? []) {
    key = /^([^\s#-][^:]*):/.exec(line)?.[1] ?? key;
    out.set(key, (out.get(key) ?? "") + line);
  }
  return out;
}

/** Every line of `theirs` and `mine`, the lines they share once. Properties: the ones of `theirs`, and those only `mine`
 *  has; `dropped`: mine with another value ([name, its lines]). null: too different to compare quickly. */
export function union(theirs: string, mine: string): { text: string; dropped: [string, string][] } | null {
  const [a, b] = [PROPS.exec(theirs), PROPS.exec(mine)];
  const dropped: [string, string][] = [];
  let head = a?.[0] ?? b?.[0] ?? "";
  if (a && b) {
    const have = props(a[1] ?? "");
    let extra = "";
    for (const [k, lines] of props(b[1] ?? "")) {
      const v = have.get(k);
      if (v === undefined && k) extra += lines;
      else if (lines.trim() && v?.trim() !== lines.trim()) dropped.push([k, lines.trim()]);
    }
    head = `---\n${a[1] ?? ""}${extra}---\n`;
  }
  const [x, y] = [theirs.slice(a?.[0].length ?? 0), mine.slice(b?.[0].length ?? 0)];
  if (head && !head.endsWith("\n") && (x || y)) head += "\n";
  const line = (t: string) => (!t || t.endsWith("\n") ? t : t + "\n"); // else a last line without its end counts as another line
  const parts = diffLines(line(x), line(y), { timeout: 1000 });
  if (!parts) return null;
  const body = parts.map((p) => p.value).join("");
  return { text: head + (x.endsWith("\n") || y.endsWith("\n") ? body : body.slice(0, -1)), dropped };
}
