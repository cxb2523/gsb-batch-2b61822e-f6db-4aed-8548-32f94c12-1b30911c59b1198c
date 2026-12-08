// Long-horizon resource convergence soak: many create/destroy cycles and a
// long toggle+flip soak on a big book. Asserts DOM/resource counts return to
// baseline and heap plateaus rather than growing linearly.
// Run: PLAYWRIGHT_BROWSERS_PATH=... node .probe2/soak.mjs [baseUrl]
import { chromium } from "playwright";

const BASE = process.argv[2] ?? "http://localhost:5199";
const WIDE = 1100;
const NARROW = 420;
const failures = [];
const check = (name, cond, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` :: ${detail}` : ""}`);
  if (!cond) failures.push(name);
};

const browser = await chromium.launch({
  headless: true,
  args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"],
});

/* ------------------------------------------- 60 create/destroy cycles */
{
  const page = await browser.newPage({ viewport: { width: WIDE, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${BASE}/.probe2/blank.html`);
  const rows = await page.evaluate(async () => {
    const { Grabfold } = await import("/dist/index.js");
    const out = [];
    for (let i = 0; i < 60; i++) {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const book = new Grabfold(host, {
        sheets: 24, covers: i % 3 === 0 ? "hard" : i % 3 === 1 ? "inside" : "none",
        lastBack: i % 3 === 2, duration: 60, peek: false,
        render(slot, page) { slot.textContent = `${page.kind}:${page.sheet ?? page.side}`; },
      });
      await book.turnTo(6);
      const turn = book.next();
      book.setOptions({ layout: i % 2 ? "single" : "spread" });
      await turn;
      if (i % 5 === 4) {
        // Extra churn: toggle a couple more times with fresh turns.
        book.setOptions({ layout: i % 2 ? "spread" : "single" });
        await book.next().catch(() => false);
      }
      book.destroy();
      host.remove();
      if (typeof gc === "function") gc();
      out.push({
        i,
        heap: performance.memory?.usedJSHeapSize ?? 0,
        grab: document.querySelectorAll("[class*='grabfold']").length,
        styles: document.querySelectorAll("#grabfold-styles").length,
        canvas: document.querySelectorAll("canvas").length,
      });
    }
    return out;
  });
  const last = rows[rows.length - 1];
  check("soak-cycles all DOM/resource counts zero after every destroy",
    rows.every((r) => r.grab === 0 && r.styles === 0 && r.canvas === 0),
    `last=${JSON.stringify(last)}`);
  const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const early = med(rows.slice(5, 15).map((r) => r.heap));
  const late = med(rows.slice(45, 55).map((r) => r.heap));
  const drift = early ? ((late - early) / early) * 100 : 0;
  console.log(`SOAK-CYCLE heap median early=${early} late=${late} drift=${drift.toFixed(1)}%`);
  check("soak-cycles heap plateaus across 60 cycles (drift < 25%)", drift < 25, `drift=${drift.toFixed(1)}%`);
  // Linear-growth probe: slope of heap vs cycle index over the last 40 rows
  // should be tiny relative to the heap (a real leak adds MB per cycle).
  const tail = rows.slice(20).map((r) => r.heap);
  const xs = tail.map((_, i) => i);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = tail.reduce((a, b) => a + b, 0) / tail.length;
  let num = 0; let den = 0;
  for (let i = 0; i < tail.length; i++) { num += (xs[i] - mx) * (tail[i] - my); den += (xs[i] - mx) ** 2; }
  const slopePerCycle = den ? num / den : 0;
  console.log(`SOAK-CYCLE heap slope over cycles 20-59: ${slopePerCycle.toFixed(0)} bytes/cycle`);
  check("soak-cycles no linear heap growth (slope < 40KB/cycle)", slopePerCycle < 40_000, `slope=${slopePerCycle.toFixed(0)}`);
  if (errors.length) check("soak-cycles no page errors", false, errors.join(" | "));
  await page.close();
}

/* ------------------------------------------- 60-round toggle+flip soak big book */
{
  const page = await browser.newPage({ viewport: { width: WIDE, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${BASE}/.probe2/harness.html?sheets=200&covers=inside&duration=120`);
  await page.waitForFunction(() => window.__ready === true);
  await page.waitForTimeout(300);
  await page.evaluate(() => window.book.jumpTo(120));
  const samples = [];
  let maxContent = 0;
  let maxPainted = 0;
  for (let r = 0; r < 60; r++) {
    const w = r % 2 === 0 ? NARROW : WIDE;
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForFunction((want) => window.book.layout === want, w < 640 ? "single" : "spread", { timeout: 5000 });
    // Rapid flips, sometimes smashing another width during the turn.
    await page.evaluate(() => { window.book.next(); window.book.next(); });
    if (r % 3 === 0) {
      await page.waitForTimeout(25);
      await page.setViewportSize({ width: w === WIDE ? NARROW : WIDE, height: 900 });
      await page.waitForFunction((want) => window.book.layout === want, (w === WIDE ? NARROW : WIDE) < 640 ? "single" : "spread", { timeout: 5000 });
    }
    await page.waitForFunction(() => !window.book.isTurning, null, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(60);
    const s = await page.evaluate(() => {
      if (typeof gc === "function") gc();
      return {
        layout: window.book.layout,
        visible: [...document.querySelectorAll(".grabfold-page")]
          .filter((el) => getComputedStyle(el).display !== "none")
          .flatMap((el) => [...el.querySelectorAll(".grabfold-content")].map((c) => c.dataset.page)),
        content: document.querySelectorAll(".grabfold-content").length,
        painted: window.book.painted.size,
        sheets: document.querySelectorAll(".grabfold-sheet").length,
        sheetVisible: [...document.querySelectorAll(".grabfold-sheet")].filter((el) => getComputedStyle(el).display !== "none").length,
        heap: performance.memory?.usedJSHeapSize ?? 0,
      };
    });
    samples.push(s);
    maxContent = Math.max(maxContent, s.content);
    maxPainted = Math.max(maxPainted, s.painted);
    const expected = s.layout === "single" ? 1 : 2;
    if (s.visible.length > expected || new Set(s.visible).size !== s.visible.length || s.sheetVisible > 0) {
      check(`soak-book round ${r} invariants`, false, JSON.stringify(s));
    }
  }
  check("soak-book invariants held all 60 rounds", samples.every((s) => s.visible.length <= (s.layout === "single" ? 1 : 2) && new Set(s.visible).size === s.visible.length && s.sheetVisible === 0));
  check("soak-book content elements bounded", maxContent <= 4, `maxContent=${maxContent}`);
  check("soak-book painted cache bounded by LRU (<= 14)", maxPainted <= 14, `maxPainted=${maxPainted}`);
  check("soak-book sheet roots stay 2", samples.every((s) => s.sheets === 2));
  const heaps = samples.map((s) => s.heap);
  const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const early = med(heaps.slice(5, 15));
  const late = med(heaps.slice(45, 55));
  const drift = early ? ((late - early) / early) * 100 : 0;
  console.log(`SOAK-BOOK heap median early=${early} late=${late} drift=${drift.toFixed(1)}% maxPainted=${maxPainted}`);
  check("soak-book heap converges (drift < 40%)", drift < 40, `drift=${drift.toFixed(1)}%`);
  if (errors.length) check("soak-book no page errors", false, errors.join(" | "));

  const destroyed = await page.evaluate(() => {
    window.book.destroy();
    return {
      frames: document.querySelectorAll(".grabfold-frame").length,
      contents: document.querySelectorAll(".grabfold-content").length,
      styles: document.querySelectorAll("#grabfold-styles").length,
      grab: [...document.querySelectorAll("*")].filter((n) => typeof n.className === "string" && n.className.includes("grabfold")).length,
    };
  });
  check("soak-book destroy releases everything", destroyed.frames === 0 && destroyed.contents === 0 && destroyed.styles === 0 && destroyed.grab === 0, JSON.stringify(destroyed));
  await page.close();
}

await browser.close();
console.log(`\n==== SOAK SUMMARY: ${failures.length} failure(s) ====`);
for (const f of failures) console.log("FAIL:", f);
process.exit(failures.length ? 1 : 0);
