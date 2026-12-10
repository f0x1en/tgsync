// SPDX-License-Identifier: AGPL-3.0-or-later
// A QR code drawn on the canvas given (plugin and web each make their own), black on white with a quiet zone,
// so phone cameras read it in dark mode too.
import { encode } from "uqr";

export function qrCanvas(c: HTMLCanvasElement, text: string, px = 6, label = "QR code to scan in Telegram"): HTMLCanvasElement {
  const { data, size } = encode(text, { border: 2 });
  c.width = c.height = size * px;
  c.setAttribute("role", "img");
  c.setAttribute("aria-label", label);
  const g = c.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#000";
  data.forEach((row, y) => row.forEach((on, x) => { if (on) g.fillRect(x * px, y * px, px, px); }));
  return c;
}

/** Where to scan it, the same words in the plugin and on web. */
export const QR_HOW = "Open Telegram on your phone: Settings → Devices → Link Desktop Device, and scan this. " +
  "No phone number or code needed.";
