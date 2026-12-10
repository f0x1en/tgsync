// End-to-end check of tgsync web in headless Firefox (WebDriver BiDi), demo mode: no Telegram needed.
// Two people in two tabs: alice starts a vault with notes and a picture, invites bob, lets him in; both
// edit one note at once and both edits survive; a file moved by alice arrives moved at bob's.
// Screenshots (desktop and phone, light and dark) go to web/dist-shots/ for a look.
//   npm run web && node web/e2e.mjs
//   E2E_URL=https://f0x1en.github.io/tgsync/?demo node web/e2e.mjs   (the published site)
import { createServer } from "node:http";
import { readFile, writeFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";

const DIST = "web/dist", SHOTS = "web/dist-shots", PORT = 9336;
const AXE = await readFile("node_modules/axe-core/axe.min.js", "utf8");
const a11y = []; // serious or critical problems axe-core finds on any screen
await rm(SHOTS, { recursive: true, force: true });
await mkdir(SHOTS, { recursive: true });
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = createServer(async (req, res) => {
  const p = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^\/+/, "") || "index.html";
  try { const d = await readFile(join(DIST, p)); res.writeHead(200, { "content-type": TYPES[extname(p)] ?? "application/octet-stream" }); res.end(d); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL0 = process.env.E2E_URL ?? `http://localhost:${server.address().port}/?demo`; // E2E_URL: run against a live site

const profile = await mkdtemp(join(tmpdir(), "tgsync-e2e-"));
const ff = spawn("firefox", ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", String(PORT)], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
for (let i = 0; i < 80 && !ws; i++) {
  await sleep(250);
  try { const w = new WebSocket(`ws://127.0.0.1:${PORT}/session`); await new Promise((ok, no) => { w.onopen = ok; w.onerror = no; }); ws = w; } catch { /* not up yet */ }
}
if (!ws) { console.log("E2E FAILED: Firefox did not start"); process.exit(1); }
let n = 0; const wait = new Map(); const logs = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); }
  if (m.method === "log.entryAdded" && ["error", "warn"].includes(m.params.level)) logs.push(`${m.params.level}: ${m.params.text}`);
};
const send = (method, params = {}) => new Promise((r) => { const id = ++n; wait.set(id, r); ws.send(JSON.stringify({ id, method, params })); });

// In-page helpers. Note text goes through __text/__type so the editor can change without touching the steps.
const HELP = `
window.__btn = (t) => {
  const all = [...document.querySelectorAll("dialog[open] button, button")].reverse().filter((b) => (b.textContent.trim() === t || b.textContent.trim() === t + (b.querySelector(".badge")?.textContent ?? "") || b.getAttribute("aria-label") === t) && !b.disabled);
  let b = all.find((b) => b.offsetParent !== null);
  if (!b) { b = all.find((b) => { const m = b.closest("details.menu:not([open])"); return !!m && m.offsetParent !== null; }); if (b) b.closest("details.menu").open = true; } // in a closed menu: open it, as a person would
  if (!b) throw new Error("no button " + t); b.click(); return true; };
window.__fill = (sel, v) => { const e = document.querySelector(sel); if (!e) throw new Error("no " + sel); e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); return true; };
window.__door = (t) => { const b = [...document.querySelectorAll(".door")].find((b) => b.querySelector(".door-title").textContent === t); if (!b) throw new Error("no door " + t); b.click(); return true; };
window.__file = (p) => { const b = [...document.querySelectorAll(".file")].find((b) => b.title === p); if (!b) throw new Error("no file " + p); b.click(); return true; };
window.__text = () => { const e = document.querySelector(".editor"); if (!e) throw new Error("no editor"); return e.cmView ? e.cmView.state.doc.toString() : e.value; };
window.__type = (f) => { const e = document.querySelector(".editor"); if (e.cmView) { const v = e.cmView; v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: f(v.state.doc.toString()) } }); } else { e.value = f(e.value); e.dispatchEvent(new Event("input", { bubbles: true })); } return true; };
window.__drop = (sel, path) => { const el = typeof sel === "string" ? document.querySelector(sel) : sel; const dt = new DataTransfer(); dt.setData("application/x-tgsync-path", path); el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); return true; };
window.__folder = (name) => [...document.querySelectorAll(".tree details")].find((d) => d.querySelector("summary").textContent === name);
window.__pick = async (tree) => {
  const c = document.createElement("canvas"); c.width = 120; c.height = 80; const g = c.getContext("2d"); g.fillStyle = "#2f4a7a"; g.fillRect(0, 0, 120, 80); g.fillStyle = "#fff"; g.fillRect(20, 20, 80, 40);
  const png = await new Promise((r) => c.toBlob(r, "image/png"));
  HTMLInputElement.prototype.click = function () {
    const files = Object.entries(tree).map(([p, t]) => { const f = new File([t === "PNG" ? png : t], p.split("/").pop()); Object.defineProperty(f, "webkitRelativePath", { value: "Vault/" + p }); return f; });
    Object.defineProperty(this, "files", { value: files, configurable: true });
    this.dispatchEvent(new Event("change"));
  };
  return true;
};`;

async function tab(name, first) {
  const ctx = first ? (await send("browsingContext.getTree")).result.contexts[0].context : (await send("browsingContext.create", { type: "tab" })).result.context;
  const raw = async (expression) => {
    const r = await send("script.evaluate", { expression, target: { context: ctx }, awaitPromise: true, resultOwnership: "none" });
    if (r.error) throw new Error(`${name}: ${r.message ?? r.error}`);
    if (r.result.type === "exception") throw new Error(`${name}: ${expression.slice(0, 80)}: ${r.result.exceptionDetails.text}`);
    return r.result.result?.value;
  };
  const ev = async (e) => { await raw(HELP); return raw(e); };
  const until = async (expr, what, ms = 20000) => {
    const end = Date.now() + ms;
    for (;;) {
      try { if (await ev(expr)) return; } catch { /* loading */ }
      if (Date.now() > end) throw new Error(`${name}: timed out waiting for ${what}\nPAGE: ${(await ev("([...document.querySelectorAll(\"dialog[open]\")].pop() ?? document.body).innerText").catch(() => "")).slice(0, 600)}`);
      await sleep(250);
    }
  };
  const size = (w, h) => send("browsingContext.setViewport", { context: ctx, viewport: { width: w, height: h } });
  /** Real key presses (WebDriver BiDi input actions), not made-up events. */
  const key = async (...keys) => {
    const K = { Tab: "\uE004", Enter: "\uE007", Escape: "\uE00C" };
    for (const k of keys) await send("input.performActions", { context: ctx, actions: [{ type: "key", id: "kb", actions: [{ type: "keyDown", value: K[k] ?? k }, { type: "keyUp", value: K[k] ?? k }] }] });
    await sleep(150);
  };
  /** axe-core on what is on screen now (WCAG 2.1 A and AA rules). */
  const axe = async (screen) => {
    await raw(AXE);
    const found = JSON.parse(await raw(`axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] } }).then((r) => (window.__axePasses = r.passes.length, JSON.stringify(r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 3).map((n) => n.target.join(" ")) })))))`));
    console.log(`  axe ${screen}: ${await raw("window.__axePasses")} rules passed, ${found.length} failed`);
    for (const v of found) {
      const line = `${screen} (${name}): ${v.impact} ${v.id}: ${v.help} [${v.nodes.join(", ")}]`;
      if (v.impact === "serious" || v.impact === "critical") a11y.push(line); else console.log("  a11y note:", line);
    }
  };
  return {
    ev, until, size, key, axe,
    go: async (url) => { await send("browsingContext.navigate", { context: ctx, url, wait: "complete" }); await until("!!document.getElementById('status')", "page"); },
    synced: (what) => until(`document.getElementById("status").textContent === "Synced"`, what, 30000),
    shot: async (file) => { await sleep(400); const r = await send("browsingContext.captureScreenshot", { context: ctx }); await writeFile(join(SHOTS, `${file}.png`), Buffer.from(r.result.data, "base64")); },
    theme: (t) => ev(`(t => t ? document.documentElement.dataset.theme = t : delete document.documentElement.dataset.theme)(${JSON.stringify(t)}); true`),
  };
}

/** Desktop light, desktop dark, phone light, phone dark. */
async function shots(T, name, phone = true) {
  await T.shot(`${name}`);
  await T.theme("dark"); await T.shot(`${name}-dark`);
  if (phone) {
    await T.size(390, 844); await T.shot(`${name}-phone-dark`);
    await T.theme("light"); await T.shot(`${name}-phone`);
    await T.size(1280, 800);
  }
  await T.theme(null);
}

const step = (s) => console.log("-", s);
try {
  await send("session.new", { capabilities: {} });
  await send("session.subscribe", { events: ["log.entryAdded"] });
  const A = await tab("alice", true), B = await tab("bob", false);
  await A.size(1280, 800); await B.size(1280, 800);

  step("alice: home, the start door");
  await A.go(URL0);
  await A.until(`document.querySelectorAll(".door").length === 3`, "home with 3 doors");
  await shots(A, "01-home");
  await A.axe("home");
  await A.ev(`__door("Start a new vault")`);
  await A.until(`!!document.querySelector(".door-page")`, "start door");
  await A.ev(`__btn("Back")`);
  await A.until(`document.querySelectorAll(".door").length === 3`, "back on the doors");
  await A.ev(`__door("Start a new vault")`);
  await A.until(`!!document.querySelector(".door-page")`, "start door again");
  await A.ev(`__btn("Start")`);
  await A.until(`document.getElementById("toasts").innerText.includes("Give the vault a name")`, "a name is asked for");
  if ((await A.ev(`document.querySelectorAll(".door").length`)) !== 0) throw new Error("left the door page after a failed start");
  await A.ev(`__fill("[aria-label='Vault name']", "Team"); __fill("details.more input", "alice")`);
  await shots(A, "02-setup");
  await A.axe("setup");

  step("alice: import notes and a picture, start the vault");
  await A.ev(`__pick(${JSON.stringify({
    "Welcome.md": "# Welcome\n\nThis vault syncs through a private Telegram group.\n\n![[cover.png|240]]\n\n- [x] Make the vault\n- [ ] Invite the team\n\nSee [[Plans/Sprint]] and [[Ideas]]. The [whole plan](Plans/Sprint.md#Tasks).\n",
    "Plans/Sprint.md": "# برنامه اسپرینت\n\nاین هفته نمودارهای **use case** را تمام می‌کنیم.\n\n| کار | مسئول |\n|---|---|\n| نمودار کلاس | مسعود |\n| requirements | آرش |\n\nThis week: finish the diagrams.\n",
    "Ideas.md": "# Ideas\n\n1. Offline first\n2. Search inside notes\n3. Show how links look: `[[Plans/Sprint]]`\n\n```\n[[Plans/Sprint]]\n```\n",
    "Daily/2026-12-01.md": "# Monday\n",
    "attachments/cover.png": "PNG",
    ".obsidian/app.json": JSON.stringify({ attachmentFolderPath: "attachments" }) })})`);
  await A.ev(`__btn("Import a folder")`);
  await A.until(`document.body.innerText.includes("files picked")`, "import");
  await A.ev(`__btn("Start")`);
  await A.synced("alice synced");

  step("alice: the note shows its picture");
  await A.ev(`__file("Welcome.md")`);
  await A.until(`[...document.querySelectorAll("#view img")].some((i) => i.naturalWidth > 0)`, "picture shown");
  await shots(A, "03-note");
  await A.axe("note");
  await A.theme("dark"); await A.axe("note, dark"); await A.theme(null);

  step("alice: live preview: tick a checkbox, click a [[link]]");
  await A.ev(`document.querySelectorAll(".cm-task")[1].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); true`);
  await A.until(`__text().includes("- [x] Invite the team")`, "checkbox ticked in the text");
  await A.ev(`[...document.querySelectorAll(".cm-wikilink")].find((e) => e.textContent === "Ideas").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })); true`);
  await A.until(`document.querySelector(".crumbs")?.textContent === "Ideas"`, "link opened Ideas");

  step("alice: paste a screenshot and drop a picture into a note");
  await A.ev(`__file("Welcome.md")`); await A.until(`!!document.querySelector(".cm-content")`, "welcome editor");
  await A.ev(`(async () => {
    const c = document.createElement("canvas"); c.width = 60; c.height = 40; c.getContext("2d").fillRect(0, 0, 60, 40);
    const png = await new Promise((r) => c.toBlob(r, "image/png"));
    const v = document.querySelector(".editor").cmView;
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    const dt = new DataTransfer(); dt.items.add(new File([png], "image.png", { type: "image/png" }));
    const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: dt }); // Firefox leaves files out of a made-up paste
    document.querySelector(".cm-content").dispatchEvent(paste);
    const dt2 = new DataTransfer(); dt2.items.add(new File([png], "cover.png", { type: "image/png" }));
    const r = document.querySelector(".cm-content").getBoundingClientRect();
    document.querySelector(".cm-content").dispatchEvent(new DragEvent("drop", { dataTransfer: dt2, bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5 }));
    return true; })()`);
  await A.until(`/!\\[\\[Pasted image \\d{14}\\.png\\]\\]/.test(__text()) && __text().includes("![[cover 1.png]]")`, "both pictures linked in the text");
  await A.until(`[...document.querySelectorAll(".file")].some((b) => b.title.startsWith("attachments/Pasted image ")) && [...document.querySelectorAll(".file")].some((b) => b.title === "attachments/cover 1.png")`, "both pictures in Obsidian's attachment folder");
  await A.until(`[...document.querySelectorAll(".cm-picture img")].filter((i) => i.naturalWidth > 0).length >= 3`, "pasted pictures shown");
  await shots(A, "03b-pasted", false);
  await A.ev(`__file("Plans/Sprint.md")`);
  await A.until(`document.body.innerText.includes("اسپرینت")`, "persian note");
  await shots(A, "04-persian", false);
  await A.size(390, 844);
  await A.ev(`document.getElementById("menu").click(); true`);
  await A.shot("05-drawer-phone");
  const small = await A.ev(`JSON.stringify([...document.querySelectorAll("#rail button, #rail summary, #rail input, .filebar button, .filebar summary")]
    .filter((e) => e.offsetParent !== null).map((e) => [e.textContent.trim().slice(0, 20) || e.getAttribute("aria-label") || e.tagName, Math.round(e.getBoundingClientRect().height)]).filter(([, h]) => h < 44))`);
  if (small !== "[]") throw new Error(`tap targets under 44 px on a phone: ${small}`);
  await A.ev(`document.getElementById("menu").click(); true`);
  await A.size(1280, 800);

  step("alice: the Invite button gives a link");
  await A.ev(`__btn("Invite")`);
  await A.until(`!!document.querySelector("dialog[open] textarea[aria-label='Invite link']")?.value`, "invite link");
  const invite = await A.ev(`document.querySelector("dialog[open] textarea").value`);
  if (!/\?demo#invite=tgsync1-.*&name=Team$/.test(invite)) throw new Error(`not an invite link: ${invite.slice(0, 80)}`);
  await A.shot("06-invite");
  await A.ev(`__btn("Close")`);

  step("bob: join with the invite");
  await B.go(URL0); // a second tab on ?demo shows the doors, not alice's last vault
  await B.until(`document.querySelectorAll(".door").length === 3`, "bob home");
  await B.until(`/\\d+ files/.test(document.querySelector(".cover")?.textContent ?? "")`, "the vault's cover: its files and last sync");
  if (await B.ev(`!!document.getElementById("vault-menu")`)) throw new Error("home still shows the last vault's menu");
  await shots(B, "01b-vaults");
  await B.axe("home with a vault");
  await B.ev(`__door("Join with an invite")`);
  await B.until(`!!document.querySelector("[aria-label='Invite']")`, "join door");
  if (await B.ev(`!!document.querySelector("[aria-label='Vault name']")`)) throw new Error("the join page asks for a name to invent");
  await B.ev(`__fill("[aria-label='Invite']", "not an invite"); __btn("Join")`);
  await B.until(`document.getElementById("toasts").innerText.includes("not a whole tgsync invite")`, "a broken invite is named");
  if (await B.ev(`(async () => { for await (const [n] of (await (await navigator.storage.getDirectory()).getDirectoryHandle("demo-vaults")).entries()) if (n === "Shared vault") return true; return false; })()`)) throw new Error("a failed join left a vault behind");
  await B.go(invite); // the link opens the join page, filled in, under the vault's name
  await B.until(`document.querySelector("h1")?.textContent === "Join Team 2"`, "join page from the link");
  if (await B.ev(`location.hash !== "" || !!document.querySelector("[aria-label='Invite']")`)) throw new Error("the invite stays in the address bar, or is asked for again");
  if (!(await B.ev(`[...document.querySelectorAll("a")].some((a) => a.href.startsWith("obsidian://tgsync?invite=tgsync1-"))`))) throw new Error("no Open in Obsidian link");
  await shots(B, "06b-join-link");
  await B.ev(`__fill("details.more input", "bob"); __btn("Join")`);
  await B.until(`document.body.innerText.includes("Waiting to be let in")`, "bob waiting");
  const code = await B.ev(`document.querySelector(".code").textContent`);
  await B.shot("07-waiting");

  step(`alice: let bob in (code ${code})`);
  await A.ev(`__btn("Sync now")`);
  await A.synced("alice synced 2");
  await A.until(`document.getElementById("asks").innerText.includes(${JSON.stringify(code)} + ") wants to join")`, "bob's request above the files", 30000);
  await shots(A, "07b-asks");
  await A.ev(`__btn("Let in")`);
  await A.until(`document.getElementById("asks").innerText === ""`, "bob let in");

  step("bob: gets the notes and the picture");
  await B.ev(`__btn("Check now")`);
  await B.until(`[...document.querySelectorAll(".file")].some((b) => b.title === "Welcome.md")`, "bob has notes", 30000);
  await B.ev(`__file("Welcome.md")`);
  await B.until(`[...document.querySelectorAll("#view img")].some((i) => i.naturalWidth > 0)`, "bob sees the picture", 30000);

  step("alice makes bob a viewer: he reads, cannot write; then an owner");
  const bobRole = `dialog[open] select[aria-label^="Role of bob"]`;
  await A.ev(`__btn("Members")`);
  await A.until(`!!document.querySelector(${JSON.stringify(bobRole)})`, "members");
  await A.ev(`__fill(${JSON.stringify(bobRole)}, "viewer")`);
  await A.until(`document.querySelector(${JSON.stringify(bobRole)})?.value === "viewer" && !document.querySelector(${JSON.stringify(bobRole)}).disabled`, "bob is a viewer", 30000);
  await shots(A, "07b-members");
  await A.ev(`__btn("Close")`);
  await B.ev(`__btn("Sync now")`);
  await B.until(`document.getElementById("status").textContent === "Synced · read-only"`, "bob is read-only", 30000);
  await B.ev(`__btn("Edit")`);
  await B.until(`!!document.querySelector(".readonly") && document.querySelector(".editor")?.cmView.state.readOnly === true && !document.querySelector(".fmt")`, "bob's note is read-only", 10000);
  const before = await B.ev(`__text()`);
  await B.ev(`document.querySelector(".editor").cmView.dispatch({ changes: { from: 0, insert: "viewer typed " } }); document.querySelector(".cm-task")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); true`);
  if (await B.ev(`__text()`) !== before) throw new Error("a viewer's note changed");
  await shots(B, "07c-viewer");
  await A.ev(`__btn("Members")`);
  await A.until(`!!document.querySelector(${JSON.stringify(bobRole)})`, "members again");
  await A.ev(`__fill(${JSON.stringify(bobRole)}, "owner")`);
  await A.until(`document.querySelector(${JSON.stringify(bobRole)})?.value === "owner" && !document.querySelector(${JSON.stringify(bobRole)}).disabled`, "bob is an owner", 30000);
  await A.ev(`__btn("Close")`);
  await B.ev(`__btn("Sync now")`);
  await B.synced("bob synced, not read-only");
  await B.until(`!document.querySelector(".readonly")`, "bob's banner gone");
  await B.ev(`__btn("Members")`);
  await B.until(`[...document.querySelectorAll("dialog[open] select")].filter((s) => s.value === "owner").length === 2`, "bob sees two owners, himself one", 30000);
  await B.ev(`__btn("Close")`);

  step("both edit one note at once; both edits survive");
  await A.ev(`__file("Ideas.md")`); await A.until(`!!document.querySelector(".seg")`, "alice open");
  await A.ev(`__btn("Edit")`); await A.until(`!!document.querySelector(".editor")`, "alice editor");
  await B.ev(`__file("Ideas.md")`); await B.until(`!!document.querySelector(".seg")`, "bob open");
  await B.ev(`__btn("Edit")`); await B.until(`!!document.querySelector(".editor")`, "bob editor");
  await A.ev(`__type((t) => t.replace("Offline first", "Offline first (alice)"))`);
  await B.ev(`__type((t) => t + "3. bob was here\\n")`);
  await sleep(1500);
  await A.ev(`__btn("Sync now")`); await A.synced("alice pushed");
  await B.ev(`__btn("Sync now")`);
  await B.until(`__text().includes("Offline first (alice)")`, "bob sees alice's edit", 30000);
  await A.ev(`__btn("Sync now")`);
  await A.until(`__text().includes("bob was here")`, "alice sees bob's edit", 30000);
  const a = await A.ev(`__text()`), b = await B.ev(`__text()`);
  if (a !== b) throw new Error(`texts differ:\n${a}\n---\n${b}`);
  await shots(A, "08-editor");

  step("bob writes junk into the note; alice undoes bob's changes: the junk goes, her edit stays");
  await B.ev(`__type((t) => "JUNK FROM BOB\\n" + t)`);
  await sleep(1500);
  await B.ev(`__btn("Sync now")`); await B.synced("bob pushed junk");
  await A.ev(`__btn("Sync now")`);
  await A.until(`__text().includes("JUNK FROM BOB")`, "alice sees the junk", 30000);
  await A.shot("08a-junk");
  await A.ev(`__btn("Put things back")`);
  await A.until(`[...document.querySelectorAll("dialog[open]")].pop()?.innerText.includes("Untick what to keep") && [...document.querySelectorAll("dialog[open]")].pop().innerText.includes("Ideas.md")`, "bob's files, ticked");
  await shots(A, "08b-undo");
  await A.ev(`[...[...document.querySelectorAll("dialog[open]")].pop().querySelectorAll("button")].find((b) => /^Undo \\d+ files?$/.test(b.textContent)).click(); true`);
  await A.until(`![...document.querySelectorAll("dialog[open]")].some((d) => d.innerText.includes("Put things back"))`, "undo done", 30000);
  await A.ev(`__file("Ideas.md")`);
  await A.until(`!__text().includes("JUNK FROM BOB") && __text().includes("Offline first (alice)")`, "junk gone, alice's edit kept", 30000);
  await A.shot("08c-after-undo");
  await B.ev(`__btn("Sync now")`);
  await B.until(`!__text().includes("JUNK FROM BOB")`, "bob gets the undo", 30000);

  step("alice: vim keys: ggdd deletes the first line, u brings it back, :w saves");
  await A.ev(`__btn("Settings")`);
  await A.until(`!!document.querySelector("dialog[open]")`, "settings");
  await A.ev(`[...document.querySelectorAll("dialog[open] label")].find((l) => l.textContent.includes("Vim keys")).click(); true`);
  await A.ev(`__btn("Close")`);
  await A.until(`!!document.querySelector(".cm-vim-panel, .cm-fat-cursor")`, "vim editor");
  await A.ev(`window.__keys = (keys) => { const v = document.querySelector(".editor").cmView; v.focus(); for (const k of keys) v.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); return true; }; true`);
  await A.ev(`__keys(["Escape", "g", "g", "d", "d"])`);
  await A.until(`!__text().startsWith("# Ideas")`, "ggdd removed the first line");
  await A.ev(`__keys(["u"])`);
  await A.until(`__text().startsWith("# Ideas")`, "u put it back");
  await A.ev(`__keys(["i"])`);
  await A.until(`document.querySelector(".cm-vim-panel")?.textContent.includes("INSERT")`, "insert mode shown");
  await shots(A, "08b-vim", false);
  await A.key("Escape"); // a real key press: made-up events missed a real Esc that never left insert mode
  await A.until(`!document.querySelector(".cm-vim-panel")?.textContent.includes("INSERT")`, "Esc left insert mode");
  await A.until(`!!document.activeElement?.closest(".cm-content")`, "Esc keeps focus in the note (for normal-mode keys)");
  await A.ev(`document.querySelector(".editor").cmView.measure(); true`); // a hidden test tab draws no frames: measure by hand
  await A.until(`!!document.querySelector(".cm-vimCursorLayer .cm-fat-cursor")`, "block cursor in normal mode");
  await A.ev(`__keys([":"])`);
  await A.until(`!!document.querySelector(".cm-vim-panel input")`, "ex prompt");
  await A.ev(`const i = document.querySelector(".cm-vim-panel input"); i.value = "w"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true, cancelable: true })); true`);
  await A.until(`[...document.querySelectorAll(".toast")].some((t) => /up to date|uploaded/.test(t.textContent))`, ":w saved and synced");
  await A.ev(`localStorage.setItem("tgsync-web/vim", "0"); true`);

  step("alice: formatting bar (checkbox on, then off) and who changed the note last");
  await A.ev(`const v = document.querySelector(".editor").cmView; v.dispatch({ selection: { anchor: v.state.doc.line(3).from } }); document.querySelector('.fmt [aria-label="Checkbox"]').click(); true`);
  await A.until(`__text().split("\\n")[2].startsWith("- [ ] ")`, "checkbox added");
  await A.ev(`document.querySelector('.fmt [aria-label="Checkbox"]').click(); true`);
  await A.until(`!__text().split("\\n")[2].startsWith("- [ ] ")`, "checkbox taken off");
  await A.until(`/^Changed .+ by (alice|bob)$/.test(document.querySelector(".filebar .meta")?.textContent ?? "")`, "who changed the note last");

  step("alice: Ctrl+Z goes on past her typing, back through uploaded versions to the first; Ctrl+Shift+Z comes back");
  await A.ev(`__btn("Sync now")`); await A.synced("alice pushed the note");
  const now = await A.ev(`__text()`);
  await A.ev(`window.__z = (shift) => { document.querySelector(".editor").cmView.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: shift ? "Z" : "z", code: "KeyZ", keyCode: 90, ctrlKey: true, shiftKey: shift, bubbles: true, cancelable: true })); return false; }; true`);
  await A.until(`__z(false) || /^Version \\d+ of \\d+, /.test(document.querySelector(".filebar .meta").textContent)`, "an older version shown");
  await A.shot("08d-older-version");
  await A.until(`__z(false) || [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("This is the first version."))`, "the first version", 30000);
  await A.until(`!__text().includes("bob was here") && /^Version 1 of /.test(document.querySelector(".filebar .meta").textContent)`, "first version is from before bob");
  await A.until(`__z(true) || __text() === ${JSON.stringify(now)} && /^Changed /.test(document.querySelector(".filebar .meta").textContent)`, "back to now", 30000);

  step("alice moves a note into a folder; bob gets it moved");
  await A.ev(`__drop(__folder("Plans"), "Daily/2026-12-01.md")`);
  await A.until(`[...document.querySelectorAll(".file")].some((b) => b.title === "Plans/2026-12-01.md")`, "moved at alice");
  await A.ev(`__btn("Sync now")`); await A.synced("alice pushed move");
  await B.ev(`__btn("Sync now")`);
  await B.until(`[...document.querySelectorAll(".file")].some((b) => b.title === "Plans/2026-12-01.md") && ![...document.querySelectorAll(".file")].some((b) => b.title === "Daily/2026-12-01.md")`, "moved at bob", 30000);

  step("alice renames a note and a picture: the links to them follow");
  const rename = async (from, to) => {
    await A.ev(`__file(${JSON.stringify(from)})`); await A.until(`!!document.querySelector(".filebar .menu summary")`, "file open");
    await A.ev(`document.querySelector(".filebar .menu summary").click(); __btn("Rename")`);
    await A.until(`!!document.querySelector("dialog[open] input")`, "rename dialog");
    await A.ev(`__fill("dialog[open] input", ${JSON.stringify(to)}); __btn("Rename")`);
    await A.until(`[...document.querySelectorAll(".file")].some((b) => b.title === ${JSON.stringify(to)})`, `renamed to ${to}`);
  };
  await rename("Plans/Sprint.md", "Archive/Sprint plan.md");
  await A.until(`document.getElementById("toasts").innerText.includes("Updated links in 1 note")`, "links updated");
  await rename("attachments/cover.png", "attachments/cover art.png");
  await A.ev(`__file("Welcome.md")`); await A.until(`!!document.querySelector(".cm-content")`, "welcome editor");
  const welcome = await A.ev(`__text()`);
  for (const want of ["See [[Sprint plan]] and [[Ideas]].", "[whole plan](Archive/Sprint%20plan.md#Tasks)", "![[cover art.png|240]]"])
    if (!welcome.includes(want)) throw new Error(`Welcome.md lacks ${want}:\n${welcome}`);
  await A.until(`[...document.querySelectorAll(".cm-picture img")].some((i) => i.naturalWidth > 0)`, "the renamed picture still shows");
  await A.ev(`__file("Ideas.md")`); await A.until(`__text().startsWith("# Ideas")`, "ideas editor");
  const ideas = await A.ev(`__text()`);
  if (!ideas.includes("`[[Plans/Sprint]]`") || !ideas.includes("```\n[[Plans/Sprint]]\n```"))
    throw new Error(`links in code must stay as written:\n${ideas}`);

  step("alice removes bob; bob sees why, asks to join again; let back in, what he made while out is moved aside");
  await A.ev(`__btn("Members")`);
  await A.until(`!!document.querySelector(${JSON.stringify(bobRole)})`, "members for removal");
  await A.ev(`__fill(${JSON.stringify(bobRole)}, "editor")`);
  await A.until(`document.querySelector(${JSON.stringify(bobRole)})?.value === "editor" && !document.querySelector(${JSON.stringify(bobRole)}).disabled`, "bob is an editor", 30000);
  await A.ev(`__btn("Remove")`);
  await A.until(`[...document.querySelectorAll("dialog[open]")].some((d) => d.innerText.includes("Remove member"))`, "asked to confirm removal");
  await A.ev(`__btn("Remove")`);
  await A.until(`!document.querySelector(${JSON.stringify(bobRole)})`, "bob removed", 30000);
  await A.ev(`__btn("Close")`);
  await B.ev(`__btn("Sync now")`);
  await B.until(`document.body.innerText.includes("You were removed from")`, "bob sees he was removed", 30000);
  await shots(B, "10-removed");
  await B.axe("removed page");
  const bobDir = `(await (await navigator.storage.getDirectory()).getDirectoryHandle("demo-vaults")).getDirectoryHandle("Team 2")`;
  await B.ev(`(async () => { const w = await (await (await ${bobDir}).getFileHandle("junk.md", { create: true })).createWritable(); await w.write("made while out\\n"); await w.close(); return true; })()`);
  await B.ev(`__btn("Ask to join again")`);
  await B.until(`document.body.innerText.includes("Waiting to be let in")`, "bob asks again", 30000);
  const code2 = await B.ev(`document.querySelector(".code").textContent`);
  await A.ev(`__btn("Sync now")`);
  await A.synced("alice synced 3");
  await A.ev(`__btn("Members")`);
  await A.until(`document.querySelector("dialog[open]")?.innerText.includes(${JSON.stringify(code2)})`, "bob's new request", 30000);
  await A.ev(`__btn("Let in")`);
  await A.until(`!document.querySelector("dialog[open]")?.innerText.includes("Asking to join")`, "bob let in again");
  await A.ev(`__btn("Close")`);
  await B.ev(`__btn("Check now")`);
  await B.until(`[...document.querySelectorAll(".file")].some((b) => b.title === "Welcome.md")`, "bob back in, with the notes", 30000);
  if (await B.ev(`[...document.querySelectorAll(".file")].some((b) => b.title === "junk.md")`)) throw new Error("junk made while out is still in bob's vault");
  if (!(await B.ev(`(async () => { for await (const [n, d] of (await ${bobDir}).entries()) if (n.startsWith(".tgsync.was-removed-")) { await d.getFileHandle("junk.md"); return true; } return false; })()`))) throw new Error("junk not moved aside");
  await A.ev(`__btn("Sync now")`);
  await A.synced("alice synced 4");
  if (await A.ev(`[...document.querySelectorAll(".file")].some((b) => b.title === "junk.md")`)) throw new Error("junk made while out reached alice");

  step("alice downloads a key backup (restored at the end)");
  await A.ev(`const o = URL.createObjectURL; URL.createObjectURL = (b) => { b.text().then((t) => { window.__backup = t; }); return o.call(URL, b); }; __btn("Settings")`);
  await A.until(`!!document.querySelector("dialog[open] input[type=password]")`, "settings");
  await A.ev(`__fill("[aria-label='Backup password']", "long password"); __fill("[aria-label='Backup password again']", "long password"); __btn("Download key backup")`);
  await A.until(`(window.__backup ?? "").startsWith("-----BEGIN AGE ENCRYPTED FILE-----")`, "backup made", 30000).catch(async (e) => { throw new Error(e.message + "\nTOASTS: " + await A.ev(`document.getElementById("toasts").innerText`)); });
  const backup = await A.ev(`window.__backup`);
  await A.ev(`__btn("Close")`);

  step("history");
  await A.ev(`__btn("Put things back")`);
  await A.until(`!!document.querySelector("dialog[open] [data-tab=time]")`, "put things back");
  await A.ev(`__btn("By time")`);
  await A.until(`document.querySelector("dialog[open]")?.innerText.includes("Go back to here")`, "history rows");
  await A.shot("09-history");
  await A.ev(`__btn("Close")`);

  step("tour: every remaining screen, for a look");
  const dialog = async (button, name, ready = "true", tab = "") => {
    await A.ev(`__btn(${JSON.stringify(button)})`);
    if (tab) { await A.until(`!!document.querySelector("dialog[open] [role=tab]")`, name); await A.ev(`__btn(${JSON.stringify(tab)})`); }
    await A.until(`!!document.querySelector("dialog[open]") && (${ready})`, name);
    await sleep(500);
    await shots(A, name, true);
    await A.axe(name);
    await A.ev(`__btn("Close")`);
  };
  await dialog("Settings", "10-settings");
  await dialog("Put things back", "09-history", `!document.querySelector("dialog[open]").innerText.includes("Loading")`, "By time");
  await dialog("Members", "06-members", `document.querySelector("dialog[open]").innerText.includes("Remove")`);
  await dialog("Put things back", "11-deleted", `!document.querySelector("dialog[open]").innerText.includes("Loading")`, "Deleted files");
  await dialog("Sync log", "12-log");
  await A.ev(`__file("Welcome.md")`); await A.until(`!!document.querySelector(".filebar .menu")`, "welcome");
  await A.ev(`document.querySelector(".filebar .menu summary").click(); true`);
  await A.shot("13-file-menu");
  await A.ev(`document.querySelector(".filebar .menu").open = false; true`);
  await A.ev(`document.querySelector(".filebar .menu summary").click(); __btn("Versions")`);
  await A.until(`!!document.querySelector("dialog[open]") && !document.querySelector("dialog[open]").innerText.includes("Loading")`, "versions");
  await shots(A, "14-versions", false);
  await A.ev(`__btn("Close")`);
  await A.ev(`__btn("New note")`);
  await A.until(`!!document.querySelector("dialog[open] input")`, "new note dialog");
  await shots(A, "15-new-note", true);
  await A.ev(`__btn("Cancel")`);
  await A.ev(`__fill("#side input[type=search]", "sprint"); document.querySelector("#side input[type=search]").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); true`);
  await A.until(`document.body.innerText.includes("Results for")`, "search results");
  await shots(A, "16-search", false);
  await A.ev(`__fill("#side input[type=search]", "offline first"); true`);
  await A.until(`!!document.querySelector(".find-in")`, "the search-inside row while typing");
  await shots(A, "16b-filter", false);
  await A.ev(`__btn("Search inside notes for “offline first”")`);
  await A.until(`document.body.innerText.includes("Results for “offline first”") && document.body.innerText.includes("Ideas.md")`, "search inside notes from the row");

  step("keyboard: skip link, native controls only, focus is visible, Esc closes a menu");
  await A.go(await A.ev(`location.href`)); // the link names the vault (a bare ?demo shows the doors)
  await A.until(`document.querySelectorAll(".file").length > 0`, "vault again");
  await A.ev(`document.activeElement?.blur(); true`);
  await A.key("Tab");
  if (!(await A.ev(`document.activeElement?.classList.contains("skip")`))) throw new Error("the first Tab does not reach the skip link");
  await A.key("Enter");
  await A.until(`document.activeElement?.id === "view"`, "skip link moves focus to the note");
  // Headless Firefox's key actions do not activate buttons (not even on a bare page), so Enter itself is not
  // pressed here: every control must be a native <button>/<summary>/<a>/<input>, which browsers activate on
  // Enter and Space, and reachable with Tab (no tabindex below 0, nothing clickable that is a plain <div>).
  const odd = await A.ev(`JSON.stringify([...document.querySelectorAll("[onclick], .file, .menu-list > :not(hr), #actions > *, .menu > summary, .tree summary")]
    .filter((e) => !["BUTTON", "SUMMARY", "A", "INPUT"].includes(e.tagName) || e.tabIndex < 0).map((e) => e.outerHTML.slice(0, 60)))`);
  if (odd !== "[]") throw new Error(`controls a keyboard cannot use: ${odd}`);
  await A.ev(`document.querySelector("#side input[type=search]").focus(); true`);
  await A.key("Tab");
  // Headless, the window never has focus, so :focus never matches; then check the rule that draws the ring.
  const ring = await A.ev(`(() => {
    const e = document.activeElement;
    if (document.hasFocus()) { const st = getComputedStyle(e); return e.matches(":focus-visible") && st.outlineStyle !== "none" && parseFloat(st.outlineWidth) >= 2 ? "" : "no ring on " + e.outerHTML.slice(0, 60); }
    const rules = [...document.styleSheets].flatMap((sh) => { try { return [...sh.cssRules]; } catch { return []; } });
    return rules.some((r) => r.selectorText === ":focus-visible" && r.style.getPropertyValue("outline").startsWith("2px")) ? "" : "no :focus-visible rule with a 2px outline";
  })()`);
  if (ring) throw new Error(`keyboard focus not visible: ${ring}`);
  await A.ev(`__file("Ideas.md")`); await A.until(`!!document.querySelector(".filebar .menu summary")`, "note open");
  await A.ev(`const m = document.querySelector(".filebar .menu summary"); m.focus(); m.click(); true`);
  await A.until(`document.querySelector(".filebar .menu").open`, "file menu open");
  await A.key("Escape");
  await A.until(`!document.querySelector(".filebar .menu").open && document.activeElement === document.querySelector(".filebar .menu summary")`, "Esc closes the menu, focus back on its button");

  step("the browser loses alice's vault; her key backup brings it back at once, as an owner");
  await A.ev(`__btn("All vaults")`);
  await A.until(`[...document.querySelectorAll(".cover-name")].some((c) => c.textContent === "Team")`, "alice's vault listed");
  await A.ev(`[...document.querySelectorAll(".cover")].find((c) => c.querySelector(".cover-name").textContent === "Team").click(); true`);
  await A.until(`document.getElementById("vault-name").textContent === "Team" && document.querySelectorAll(".file").length > 0`, "alice's vault open");
  await A.ev(`__btn("Settings")`);
  await A.until(`!!document.querySelector("dialog[open]")?.innerText.includes("Remove from this browser")`, "settings");
  await A.ev(`__btn("Remove from this browser")`);
  await A.until(`[...document.querySelectorAll("dialog[open] button")].some((b) => b.textContent === "Delete")`, "asked to confirm");
  await A.ev(`__btn("Delete")`);
  await A.until(`document.querySelectorAll(".door").length === 3 && ![...document.querySelectorAll(".cover-name")].some((c) => c.textContent === "Team")`, "Team gone");
  await A.ev(`__door("I have a key backup")`);
  await A.until(`!!document.querySelector("[aria-label='Key backup']")`, "backup door");
  await A.ev(`__fill("[aria-label='Key backup']", ${JSON.stringify(backup)}); __fill("[aria-label='Backup password']", "wrong password"); __fill("details.more input", "alice"); __btn("Restore")`);
  await A.until(`document.getElementById("toasts").innerText.includes("Wrong password")`, "wrong password refused", 30000);
  await A.shot("08b-backup-door");
  await A.axe("backup door");
  await A.ev(`__fill("[aria-label='Backup password']", "long password"); __btn("Restore")`);
  await A.until(`[...document.querySelectorAll(".file")].some((b) => b.title === "Welcome.md")`, "Team back at once, with the notes", 30000);
  await A.ev(`__btn("Members")`);
  await A.until(`[...document.querySelectorAll("dialog[open] li")].some((l) => l.innerText.includes("You") && (l.querySelector("select")?.value ?? l.querySelector(".pill:last-child")?.textContent.toLowerCase()) === "owner")`, "an owner, as before", 30000);
  await A.ev(`__btn("Close")`);

  if (a11y.length) throw new Error(`accessibility problems (axe-core):\n  ${a11y.join("\n  ")}`);

  const bad = logs.filter((l) => !/favicon|downloadable font|Layout was forced|source map/i.test(l));
  for (const l of bad) console.log("  browser", l);
  console.log(`E2E PASSED (screenshots in ${SHOTS}/)`);
} catch (e) {
  console.log("E2E FAILED:", e.message);
  for (const l of logs) console.log("  browser", l);
  process.exitCode = 1;
} finally {
  ff.kill();
  server.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

