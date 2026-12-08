// Adversarial chaos probe for grabfold layout switching.
// Run: PLAYWRIGHT_BROWSERS_PATH=... node .probe2/chaos.mjs [baseUrl]
import { chromium } from "playwright";

const BASE = process.argv[2] ?? "http://localhost:5199";
const WIDE = 1100;
const NARROW = 420;
const violations = [];
const findings = [];
const ok = (name, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` :: ${detail}` : ""}`);
  if (!cond) violations.push(`${name}${detail ? ` :: ${detail}` : ""}`);
};
const note = (name, detail) => { console.log(`NOTE  ${name} :: ${detail}`); findings.push({ name, detail }); };

const browser = await chromium.launch({
  headless: true,
  args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"],
});

async function open(config = "") {
  const page = await browser.newPage({ viewport: { width: WIDE, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(`${BASE}/.probe2/harness.html${config ? `?${config}` : ""}`);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 15000 });
  await page.waitForTimeout(150);
  return { page, errors };
}

const snap = (page) => page.evaluate(() => {
  const b = window.book;
  const q = (s) => [...document.querySelectorAll(s)];
  const sides = q(".grabfold-page").map((el) => ({
    side: el.dataset.side,
    display: getComputedStyle(el).display,
    keys: [...el.querySelectorAll(".grabfold-content")].map((c) => c.dataset.page),
  }));
  const visibleKeys = sides.filter((s) => s.display !== "none").flatMap((s) => s.keys);
  if (typeof gc === "function") gc();
  return {
    layout: b.layout, position: b.position, raw: b.raw, turning: b.isTurning,
    view: [b.view.left && window.canonical(b.view.left), b.view.right && window.canonical(b.view.right)],
    bounds: b.bounds, visibleKeys,
    contentDom: q(".grabfold-content").length,
    painted: b.painted?.size ?? -1,
    sheetVisible: q(".grabfold-sheet").filter((el) => getComputedStyle(el).display !== "none").length,
    sheetRoots: q(".grabfold-sheet").length,
    styles: q("#grabfold-styles").length,
    frames: q(".grabfold-frame").length,
    attachedCanvas: q("canvas").filter((c) => c.isConnected).length,
    heap: performance.memory?.usedJSHeapSize ?? null,
  };
});

const setWidth = (page, w) => page.setViewportSize({ width: w, height: 800 });
const waitLayout = async (page, w) => {
  await page.waitForFunction((want) => window.book.layout === want, w < 640 ? "single" : "spread", { timeout: 5000 });
};
const settle = async (page, extra = 250) => {
  await page.waitForFunction(() => !window.book.isTurning, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(extra);
};

/** Same reading place: identical page key, or the two faces of one leaf. */
const sameReadingPlace = (a, b) => {
  if (a === b) return true;
  const face = (k) => {
    const [kind, sheet] = k.split(":");
    return { kind, sheet };
  };
  const fa = face(a);
  const fb = face(b);
  return (fa.sheet === fb.sheet && ((fa.kind === "front" && fb.kind === "back") || (fa.kind === "back" && fb.kind === "front")));
};

/* --------------------------------------------- full position mapping table */
async function mappingTable(config, label) {
  console.log(`\n== mapping table [${label}] ==`);
  const { page, errors } = await open(config);
  await waitLayout(page, WIDE);
  const bounds = await page.evaluate(() => ({ ...window.book.bounds }));
  let gaps = 0;
  for (let p = bounds.first; p <= bounds.last; p++) {
    await page.evaluate((p) => window.book.jumpTo(p), p);
    await page.waitForTimeout(40);
    const wide = await snap(page);
    await setWidth(page, NARROW);
    await waitLayout(page, NARROW);
    await page.waitForTimeout(80);
    const narrow = await snap(page);
    await setWidth(page, WIDE);
    await waitLayout(page, WIDE);
    await page.waitForTimeout(80);
    const wide2 = await snap(page);
    const wideKeys = new Set(wide.visibleKeys);
    const continuity = narrow.visibleKeys.some((k) => [...wideKeys].some((w) => sameReadingPlace(k, w)));
    const dup = new Set(narrow.visibleKeys).size !== narrow.visibleKeys.length;
    if (dup) { ok(`map/${label}/p${p} no dup`, false, JSON.stringify(narrow.visibleKeys)); }
    if (!continuity) {
      gaps++;
      note(`map/${label}/p${p} spread->single anchor gap`, `wide=${JSON.stringify(wide.view)} narrow=${JSON.stringify(narrow.view)}`);
    }
    const roundTrip = wide2.visibleKeys.some((k) => wide.visibleKeys.some((w) => sameReadingPlace(k, w)));
    if (!roundTrip) {
      ok(`map/${label}/p${p} round-trip keeps the reading place`, false, `before=${JSON.stringify(wide.view)} after=${JSON.stringify(wide2.view)}`);
    }
  }
  ok(`map/${label} every spread position maps to a visible page from the spread`, gaps === 0, `gaps=${gaps}/${bounds.last - bounds.first + 1}`);

  // Reverse direction: start narrow at every single position, expand wide.
  await setWidth(page, NARROW);
  await waitLayout(page, NARROW);
  const sb = await page.evaluate(() => ({ ...window.book.bounds }));
  let rgaps = 0;
  for (let p = sb.first; p <= sb.last; p++) {
    await page.evaluate((p) => window.book.jumpTo(p), p);
    await page.waitForTimeout(40);
    const narrow = await snap(page);
    await setWidth(page, WIDE);
    await waitLayout(page, WIDE);
    await page.waitForTimeout(80);
    const wide = await snap(page);
    const nKeys = new Set(narrow.visibleKeys);
    if (!wide.visibleKeys.some((k) => nKeys.has(k))) {
      rgaps++;
      note(`map-rev/${label}/p${p} single->spread anchor gap`, `narrow=${JSON.stringify(narrow.view)} wide=${JSON.stringify(wide.view)}`);
    }
  }
  ok(`map-rev/${label} every single position expands to a spread containing it`, rgaps === 0, `gaps=${rgaps}`);
  if (errors.length) ok(`map/${label} no page errors`, false, errors.join(" | "));
  await page.close();
}

/* ------------------------------------------------------- chaos interleaving */
async function chaos(config, label, rounds = 40) {
  console.log(`\n== chaos [${label}] rounds=${rounds} ==`);
  const { page, errors } = await open(config);
  await page.evaluate(() => window.book.jumpTo(3));
  let dup = 0, mismatch = 0, residual = 0, extra = 0;
  let maxContent = 0, maxPainted = 0, maxSheetVisible = 0, maxCanvas = 0;
  const heaps = [];
  for (let r = 0; r < rounds; r++) {
    const action = r % 4;
    if (action === 0) await page.evaluate(() => { window.book.next(); });
    else if (action === 1) await page.evaluate(() => { window.book.prev(); });
    else if (action === 2) await page.evaluate((r) => window.book.jumpTo(1 + (r % 7)), r);
    else await page.evaluate(() => { window.book.next(); window.book.next(); });
    // Smash widths immediately, without waiting for layout events.
    await setWidth(page, r % 2 ? NARROW : WIDE);
    await page.waitForTimeout(12 + (r % 3) * 10);
    await setWidth(page, r % 2 ? WIDE : NARROW);
    await settle(page, 200);
    const s = await snap(page);
    heaps.push(s.heap);
    maxContent = Math.max(maxContent, s.contentDom);
    maxPainted = Math.max(maxPainted, s.painted);
    maxSheetVisible = Math.max(maxSheetVisible, s.sheetVisible);
    maxCanvas = Math.max(maxCanvas, s.attachedCanvas);
    const expected = s.layout === "single" ? 1 : 2;
    if (s.visibleKeys.length > expected) { extra++; console.log(`  r${r} extra ${s.layout}: ${JSON.stringify(s.visibleKeys)}`); }
    if (new Set(s.visibleKeys).size !== s.visibleKeys.length) { dup++; console.log(`  r${r} dup: ${JSON.stringify(s.visibleKeys)}`); }
    const a = [...s.visibleKeys].sort().join("|");
    const b = s.view.filter(Boolean).sort().join("|");
    if (a !== b) { mismatch++; console.log(`  r${r} mismatch dom=${JSON.stringify(s.visibleKeys)} view=${JSON.stringify(s.view)}`); }
    if (s.turning || s.sheetVisible > 0) { residual++; console.log(`  r${r} residual turning=${s.turning} sheetVisible=${s.sheetVisible}`); }
  }
  console.log("CHAOS-STATS", JSON.stringify({ label, maxContent, maxPainted, maxSheetVisible, maxCanvas, heapsFirst: heaps[0], heapsLast: heaps[heaps.length - 1] }));
  ok(`chaos/${label} no duplicate visible keys`, dup === 0, `dup=${dup}`);
  ok(`chaos/${label} visible set == book.view`, mismatch === 0, `mismatch=${mismatch}`);
  ok(`chaos/${label} visible count within layout`, extra === 0, `extra=${extra}`);
  ok(`chaos/${label} no residual turn/sheet after settle`, residual === 0, `residual=${residual}`);
  ok(`chaos/${label} content elements bounded (<=6)`, maxContent <= 6, `maxContent=${maxContent}`);
  ok(`chaos/${label} painted cache bounded (<=24)`, maxPainted <= 24, `maxPainted=${maxPainted}`);
  if (errors.length) ok(`chaos/${label} no page errors`, false, errors.join(" | "));
  await page.close();
}

/* ----------------------------------------- mid-flight switch outcome semantics */
async function midFlightOutcome(config, label) {
  console.log(`\n== mid-flight outcome [${label}] ==`);
  const { page, errors } = await open(config);
  await page.evaluate(() => window.book.jumpTo(2));
  const info = await page.evaluate(() => {
    window.__out = "pending";
    window.book.next().then((ok) => { window.__out = String(ok); });
    return { layout: window.book.layout, pos: window.book.position };
  });
  await page.waitForTimeout(160); // ~24% of 680ms
  await setWidth(page, NARROW);
  await waitLayout(page, NARROW);
  await settle(page, 1000);
  const s = await snap(page);
  const out = await page.evaluate(() => window.__out);
  console.log("MID-OUT", JSON.stringify({ info, out, final: { layout: s.layout, position: s.position, view: s.view, visible: s.visibleKeys } }));
  note(`midflight/${label} turn promise after switch`, `outcome=${out} finalPos=${s.position} view=${JSON.stringify(s.view)}`);
  ok(`midflight/${label} clean`, !s.turning && s.sheetVisible === 0);
  // The committed next turn from position 2 heads to spread position 3, whose
  // right page is front:4; the switch must land there in the new layout and
  // the turn promise must resolve true instead of being cancelled.
  ok(`midflight/${label} turn completes at mapped destination`, out === "true" && s.position === 3 && s.view[1] === "front:4",
    `out=${out} pos=${s.position} right=${s.view[1]}`);
  ok(`midflight/${label} no duplicate page`, new Set(s.visibleKeys).size === s.visibleKeys.length, JSON.stringify(s.visibleKeys));
  if (errors.length) ok(`midflight/${label} no page errors`, false, errors.join(" | "));
  await page.close();
}

/* --------------------------------------------- create/destroy cycles in-page */
async function cycles(label) {
  console.log(`\n== create/destroy cycles [${label}] ==`);
  const page = await browser.newPage({ viewport: { width: WIDE, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${BASE}/.probe2/blank.html`);
  const stats = await page.evaluate(async () => {
    const { Grabfold } = await import("/dist/index.js");
    const rows = [];
    for (let i = 0; i < 12; i++) {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const b = new Grabfold(host, {
        sheets: 6, covers: i % 2 ? "hard" : "inside", layout: "auto", duration: 120, peek: false,
        render(slot, page) { slot.textContent = `${page.kind}:${page.sheet ?? page.side}`; },
      });
      await b.turnTo(2);
      // Start a turn and switch the layout while it is running.
      const turn = b.next();
      b.setOptions({ layout: i % 2 ? "single" : "spread" });
      const turnOk = await turn;
      await new Promise((r) => setTimeout(r, 150));
      b.destroy();
      host.remove();
      if (typeof gc === "function") gc();
      rows.push({
        turnOk,
        styles: document.querySelectorAll("#grabfold-styles").length,
        frames: document.querySelectorAll(".grabfold-frame").length,
        contents: document.querySelectorAll(".grabfold-content").length,
        sheets: document.querySelectorAll(".grabfold-sheet").length,
        grabNodes: [...document.querySelectorAll("*")].filter((n) => typeof n.className === "string" && n.className.includes("grabfold")).length,
        heap: performance.memory?.usedJSHeapSize ?? null,
      });
    }
    return rows;
  });
  console.log("CYCLES", JSON.stringify(stats));
  const last = stats[stats.length - 1];
  ok(`cycles/${label} every mid-switch turn completed`, stats.every((r) => r.turnOk === true), JSON.stringify(stats.map((r) => r.turnOk)));
  ok(`cycles/${label} no frames after destroys`, stats.every((r) => r.frames === 0), JSON.stringify(last));
  ok(`cycles/${label} no content after destroys`, stats.every((r) => r.contents === 0), JSON.stringify(last));
  ok(`cycles/${label} no sheets after destroys`, stats.every((r) => r.sheets === 0), JSON.stringify(last));
  ok(`cycles/${label} no grabfold nodes after destroys`, stats.every((r) => r.grabNodes === 0), `last=${last.grabNodes}`);
  ok(`cycles/${label} shared stylesheet released with the last book`, stats.every((r) => r.styles === 0), `maxStyles=${Math.max(...stats.map((r) => r.styles))}`);
  const heaps = stats.map((r) => r.heap).filter(Boolean);
  const growth = heaps.length > 1 ? ((heaps[heaps.length - 1] - heaps[0]) / heaps[0]) * 100 : 0;
  console.log(`CYCLE-HEAP first=${heaps[0]} last=${heaps[heaps.length - 1]} growth=${growth.toFixed(1)}%`);
  ok(`cycles/${label} heap stable across create/destroy cycles`, growth < 40, `growth ${growth.toFixed(1)}%`);
  if (errors.length) ok(`cycles/${label} no page errors`, false, errors.join(" | "));
  await page.close();
}

await mappingTable("covers=inside&sheets=12", "inside");
await mappingTable("covers=hard&sheets=8&lastBack=1", "hard");
await mappingTable("covers=none&sheets=10&lastBack=1", "none-lastback");
await mappingTable("covers=none&sheets=10", "none");
await midFlightOutcome("covers=inside&sheets=12", "inside");
await midFlightOutcome("covers=hard&sheets=8&lastBack=1", "hard");
await chaos("covers=inside&sheets=12", "dom-inside");
await chaos("covers=hard&sheets=8&lastBack=1", "dom-hard");
await chaos("covers=none&sheets=10&lastBack=1", "dom-none");
await chaos("covers=inside&sheets=12&renderer=webgl", "webgl-inside");
await cycles("same-document");

await browser.close();
console.log(`\n==== CHAOS SUMMARY: ${violations.length} hard violation(s), ${findings.length} finding(s) ====`);
for (const v of violations) console.log("VIOLATION:", v);
for (const f of findings) console.log("FINDING:", f.name, "=>", f.detail);
process.exit(violations.length ? 1 : 0);
