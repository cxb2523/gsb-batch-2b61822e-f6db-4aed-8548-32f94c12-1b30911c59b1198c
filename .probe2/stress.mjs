// Acceptance probe for the grabfold responsive-layout fix (checks A1-A5).
// Run: node .probe2/stress.mjs [baseUrl]
import { chromium } from "playwright";

const BASE = process.argv[2] ?? "http://localhost:5199";
const WIDE = 1100;
const NARROW = 420;
const ROUNDS = 30;

const failures = [];
const notes = [];
const check = (name, cond, detail) => {
  const tag = cond ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? ` :: ${detail}` : ""}`);
  if (!cond) failures.push(`${name}${detail ? ` :: ${detail}` : ""}`);
};

const browser = await chromium.launch({
  headless: true,
  args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"],
});

async function newPage(config = "") {
  const page = await browser.newPage({ viewport: { width: WIDE, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console.error: ${m.text()}`);
  });
  await page.goto(`${BASE}/.probe2/harness.html${config ? `?${config}` : ""}`);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 15000 });
  await page.waitForTimeout(200);
  return { page, errors };
}

const snap = (page) =>
  page.evaluate(() => {
    const book = window.book;
    const q = (sel) => [...document.querySelectorAll(sel)];
    const sides = q(".grabfold-page").map((el) => ({
      side: el.dataset.side,
      display: getComputedStyle(el).display,
      keys: [...el.querySelectorAll(".grabfold-content")].map((c) => c.dataset.page),
    }));
    const sheets = q(".grabfold-sheet").map((el) => ({
      cls: el.className,
      display: getComputedStyle(el).display,
      attached: el.isConnected,
      visible: getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0,
    }));
    const contents = q(".grabfold-content").map((c) => ({
      key: c.dataset.page,
      connected: c.isConnected,
      parent: c.parentElement?.className ?? null,
      inCell: !!c.closest(".grabfold-page"),
      inSheet: !!c.closest(".grabfold-sheet"),
    }));
    const visibleKeys = sides.filter((s) => s.display !== "none").flatMap((s) => s.keys);
    if (typeof gc === "function") gc();
    return {
      layout: book.layout,
      position: book.position,
      raw: book.raw,
      isTurning: book.isTurning,
      turningAttr: document.querySelector(".grabfold")?.dataset.turning ?? null,
      view: [book.view.left && window.canonical(book.view.left), book.view.right && window.canonical(book.view.right)],
      bounds: book.bounds,
      sides,
      visibleKeys,
      contentDomCount: contents.length,
      attachedContentKeys: contents.filter((c) => c.connected).map((c) => c.key),
      paintedSize: book.painted ? book.painted.size : -1,
      paintedKeys: book.painted ? [...book.painted.keys()] : [],
      sheets,
      sheetRootCount: q(".grabfold-sheet").length,
      frameCount: q(".grabfold-frame").length,
      rootCount: q(".grabfold").length,
      styleCount: q("#grabfold-styles").length,
      domNodes: document.querySelectorAll("#book *").length,
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
      canvasCount: q("canvas").length,
      errors: window.__probeErrors ?? [],
    };
  });

const resize = async (page, w) => {
  await page.setViewportSize({ width: w, height: 800 });
  await page.waitForFunction(
    (want) => window.book.layout === want,
    w < 640 ? "single" : "spread",
    { timeout: 5000 },
  );
  await page.waitForTimeout(120);
};

const settle = async (page, ms = 900) => {
  await page.waitForFunction(() => !window.book.isTurning, null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(ms);
};

/* ---------------------------------------------------------------- A1 mapping */
async function checkMapping(config, label) {
  console.log(`\n===== A1 mapping [${label}] config=${config || "defaults"} =====`);
  const { page, errors } = await newPage(config);
  const mapLog = [];
  const positions = [1, 4, 7];
  for (const p of positions) {
    await page.evaluate((p) => window.book.jumpTo(p), p);
    await page.waitForTimeout(60);
    const wide = await snap(page);
    await resize(page, NARROW);
    const narrow = await snap(page);
    await resize(page, WIDE);
    await settle(page, 300);
    const wideAgain = await snap(page);
    mapLog.push({ p, wide: wide.view, narrow: narrow.view, wideAgain: wideAgain.view, rawNarrow: narrow.raw });
    // The single page after shrinking must be a page that was on the wide spread
    // (the reader never jumps to unrelated content).
    const anchor = wide.view[1] ?? wide.view[0]; // LTR: right page is the current one
    const narrowOk = narrow.view.filter(Boolean).every((k) => wide.view.includes(k));
    check(`A1/${label}/p${p} narrow content subset of wide`, narrowOk,
      `wide=${JSON.stringify(wide.view)} narrow=${JSON.stringify(narrow.view)}`);
    check(`A1/${label}/p${p} keeps anchor ${anchor}`, narrow.view.includes(anchor) || (narrow.view[0] && wide.view.includes(narrow.view[0])),
      `anchor=${anchor} narrow=${JSON.stringify(narrow.view)}`);
    check(`A1/${label}/p${p} wide restore consistent`, JSON.stringify(wideAgain.view) === JSON.stringify(wide.view),
      `before=${JSON.stringify(wide.view)} after=${JSON.stringify(wideAgain.view)}`);
    check(`A2/${label}/p${p} no duplicate visible keys`, new Set(narrow.visibleKeys).size === narrow.visibleKeys.length && new Set(wide.visibleKeys).size === wide.visibleKeys.length,
      `wideKeys=${JSON.stringify(wide.visibleKeys)} narrowKeys=${JSON.stringify(narrow.visibleKeys)}`);
  }
  console.log("MAP", JSON.stringify(mapLog));
  if (errors.length) check(`A0/${label} no page errors`, false, errors.join(" | "));
  await page.close();
  return mapLog;
}

/* ------------------------------------------------------- A2/A4 stress loop */
async function checkStress(config, label) {
  console.log(`\n===== A2/A4 stress [${label}] rounds=${ROUNDS} =====`);
  const { page, errors } = await newPage(config);
  await page.evaluate(() => window.book.jumpTo(2));
  const heap = [];
  const counts = [];
  let dupViolations = 0;
  let extraViolations = 0;
  let turningResidual = 0;
  let paintedMax = 0;
  let sheetMaxVisible = 0;

  for (let r = 0; r < ROUNDS; r++) {
    const wide = r % 2 === 0;
    const w = wide ? WIDE : NARROW;
    // Fire a turn and let the width switch hit it mid-flight on many rounds.
    if (r % 3 === 0) {
      await page.evaluate(() => { window.__turnResult = window.book.next(); });
      await page.waitForTimeout(40 + (r % 5) * 18);
      await resize(page, wide ? NARROW : WIDE); // switch during the flight
      await page.waitForTimeout(30);
      await resize(page, w); // and back, still possibly mid-flight
      await settle(page, 700);
      const result = await page.evaluate(() => window.__turnResult);
      if (result !== undefined && typeof result.then === "function") {
        // stored promise; read its resolved value via a race-free marker
      }
    } else {
      await resize(page, w);
      // Rapid consecutive turns: fire several without awaiting.
      await page.evaluate((n) => { for (let i = 0; i < n; i++) window.book.next(); }, 3);
      await page.waitForTimeout(120);
      await settle(page, 700);
    }
    const s = await snap(page);
    heap.push(s.heap);
    counts.push({ r, layout: s.layout, visible: s.visibleKeys.length, contentDom: s.contentDomCount, painted: s.paintedSize, sheets: s.sheetRootCount });
    paintedMax = Math.max(paintedMax, s.paintedSize);
    sheetMaxVisible = Math.max(sheetMaxVisible, s.sheets.filter((x) => x.visible).length);

    const expectedVisible = s.layout === "single" ? 1 : 2;
    if (s.visibleKeys.length > expectedVisible) {
      extraViolations++;
      console.log(`  r${r} EXTRA visible (${s.layout}):`, JSON.stringify(s.visibleKeys));
    }
    if (new Set(s.visibleKeys).size !== s.visibleKeys.length) {
      dupViolations++;
      console.log(`  r${r} DUP visible keys:`, JSON.stringify(s.visibleKeys));
    }
    // Every visible key must be exactly what book.view says.
    const viewKeys = s.view.filter(Boolean);
    if (s.visibleKeys.join("|") !== viewKeys.join("|")) {
      // Order may differ? sides are left then right; view is [left,right] so compare as sets.
      const a = [...s.visibleKeys].sort().join("|");
      const b = [...viewKeys].sort().join("|");
      if (a !== b) {
        extraViolations++;
        console.log(`  r${r} VIEW MISMATCH dom=${JSON.stringify(s.visibleKeys)} view=${JSON.stringify(s.view)}`);
      }
    }
    if (s.isTurning || s.turningAttr === "true" || s.sheets.some((x) => x.visible)) {
      // Right after settle this must be clean.
      turningResidual++;
      console.log(`  r${r} RESIDUAL turning=${s.isTurning} attr=${s.turningAttr} sheets=${JSON.stringify(s.sheets)}`);
    }
    if (s.sheetRootCount !== 2) {
      console.log(`  r${r} SHEET ROOT COUNT ${s.sheetRootCount}`);
    }
  }

  console.log("COUNTS", JSON.stringify(counts));
  console.log("HEAP", JSON.stringify(heap));
  check(`A2/A4/${label} no duplicate visible keys across ${ROUNDS} rounds`, dupViolations === 0, `violations=${dupViolations}`);
  check(`A2/A4/${label} visible count matches layout`, extraViolations === 0, `violations=${extraViolations}`);
  check(`A3/${label} no residual turning/sheet after settle`, turningResidual === 0, `residual rounds=${turningResidual}`);
  check(`A4/${label} sheet renderer roots stay at 2`, counts.every((c) => c.sheets === 2));
  check(`A4/${label} painted cache bounded (<= ${12 + 8})`, paintedMax <= 20, `paintedMax=${paintedMax}`);
  // Heap convergence: compare median of first 5 vs last 5 samples after GC.
  const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const hFirst = med(heap.slice(0, 5));
  const hLast = med(heap.slice(-5));
  const growthPct = hFirst ? ((hLast - hFirst) / hFirst) * 100 : 0;
  console.log(`HEAPMED first=${hFirst} last=${hLast} growth=${growthPct.toFixed(1)}%`);
  check(`A4/${label} heap does not grow monotonically/unbounded`, growthPct < 60, `median growth ${growthPct.toFixed(1)}% (with GC)`);
  if (errors.length) check(`A0/${label} no page errors`, false, errors.join(" | "));

  /* ---------------------------------------------------------------- A5 destroy */
  const destroyed = await page.evaluate(() => {
    const book = window.book;
    const paintedBefore = book.painted.size;
    book.destroy();
    return {
      paintedBefore,
      frameLeft: document.querySelectorAll(".grabfold-frame").length,
      rootLeft: document.querySelectorAll(".grabfold").length,
      contentLeft: document.querySelectorAll(".grabfold-content").length,
      sheetLeft: document.querySelectorAll(".grabfold-sheet").length,
      pageCellLeft: document.querySelectorAll(".grabfold-page").length,
      styleLeft: document.querySelectorAll("#grabfold-styles").length,
      bookGone: window.book === book, // reference still set; check destroyed flag
      destroyedFlag: book.destroyed,
      paintedAfter: book.painted.size,
      containerChildren: document.getElementById("book").children.length,
      bodyGrabfoldNodes: [...document.body.querySelectorAll("*")].filter((n) => n.className && typeof n.className === "string" && n.className.includes("grabfold")).length,
    };
  });
  console.log("DESTROY", JSON.stringify(destroyed));
  check(`A5/${label} frame removed`, destroyed.frameLeft === 0);
  check(`A5/${label} book root removed`, destroyed.rootLeft === 0);
  check(`A5/${label} content elements removed`, destroyed.contentLeft === 0);
  check(`A5/${label} sheet renderers removed`, destroyed.sheetLeft === 0);
  check(`A5/${label} page cells removed`, destroyed.pageCellLeft === 0);
  check(`A5/${label} painted map cleared`, destroyed.paintedAfter === 0);
  check(`A5/${label} container emptied`, destroyed.containerChildren === 0);
  check(`A5/${label} no grabfold-class nodes remain in body`, destroyed.bodyGrabfoldNodes === 0, `remaining=${destroyed.bodyGrabfoldNodes}`);
  check(`A5/${label} shared stylesheet released`, destroyed.styleLeft === 0, `styleLeft=${destroyed.styleLeft}`);
  await page.close();
  return { heap, counts, destroyed };
}

/* ------------------------------------------------- A3 precise mid-flight test */
async function checkMidFlight(config, label) {
  console.log(`\n===== A3 mid-flight switch [${label}] =====`);
  const { page, errors } = await newPage(config);
  await page.evaluate(() => window.book.jumpTo(2));
  const before = await snap(page);
  // Start a real animated turn and switch width ~25% through it.
  const startInfo = await page.evaluate(() => {
    window.__turnOutcome = "pending";
    window.book.next().then((ok) => { window.__turnOutcome = String(ok); });
    return { pos: window.book.position, layout: window.book.layout };
  });
  await page.waitForTimeout(170); // duration default 680 -> ~25%
  const mid = await snap(page);
  await resize(page, NARROW); // switch while the rAF loop is live
  await page.waitForTimeout(50);
  const justAfter = await snap(page);
  await settle(page, 1200);
  const after = await snap(page);
  const outcome = await page.evaluate(() => window.__turnOutcome);
  console.log("MIDFLIGHT", JSON.stringify({ startInfo, mid: { layout: mid.layout, turning: mid.isTurning, sheets: mid.sheets.map((s) => s.visible) }, justAfter: { layout: justAfter.layout, position: justAfter.position, turning: justAfter.isTurning, visible: justAfter.visibleKeys, sheets: justAfter.sheets }, after: { layout: after.layout, position: after.position, view: after.view, visible: after.visibleKeys, turning: after.isTurning }, outcome }));
  check(`A3/${label} sheet was actually mid-flight before switch`, mid.isTurning === true || mid.sheets.some((s) => s.visible), JSON.stringify({ turning: mid.isTurning, sheets: mid.sheets }));
  check(`A3/${label} clean immediately after switch`, !justAfter.isTurning && justAfter.turningAttr !== "true" && !justAfter.sheets.some((s) => s.visible),
    JSON.stringify({ turning: justAfter.isTurning, attr: justAfter.turningAttr, sheets: justAfter.sheets }));
  check(`A3/${label} clean after settle`, !after.isTurning && after.sheets.every((s) => !s.visible));
  check(`A2/${label} no dup after mid-flight switch`, new Set(after.visibleKeys).size === after.visibleKeys.length, JSON.stringify(after.visibleKeys));
  // The turn started at position 2 going next: its landing is spread position
  // 3, whose right page is front:4. The switch must carry that landing into the
  // narrow layout and the turn promise must resolve true.
  check(`A1/A3/${label} mid-flight turn lands at mapped page`,
    outcome === "true" && after.position === 3 && after.view[1] === "front:4",
    `outcome=${outcome} pos=${after.position} view=${JSON.stringify(after.view)}`);
  if (errors.length) check(`A0/${label} no page errors`, false, errors.join(" | "));
  await page.close();
  return { before, mid, justAfter, after, outcome };
}

const configs = [
  { q: "covers=inside&sheets=12", label: "inside-default" },
  { q: "covers=hard&sheets=8&lastBack=1", label: "hard-lastback" },
  { q: "covers=none&sheets=10&lastBack=1", label: "none-lastback" },
  { q: "covers=none&sheets=10", label: "none-no-lastback" },
];

for (const c of configs) {
  await checkMapping(c.q, c.label);
  await checkMidFlight(c.q, c.label);
  await checkStress(c.q, c.label);
}

/* ------------------------------------------------------------- vanilla demo */
console.log(`\n===== vanilla example (hard covers + plugins) =====`);
{
  const page = await browser.newPage({ viewport: { width: WIDE, height: 800 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${BASE}/examples/vanilla/`);
  await page.waitForFunction(() => "book" in window, null, { timeout: 15000 });
  await page.waitForTimeout(500);
  await page.evaluate(() => window.book.jumpTo(3));
  for (let r = 0; r < 20; r++) {
    await page.setViewportSize({ width: r % 2 ? NARROW : WIDE, height: 800 });
    await page.waitForTimeout(150);
    if (r % 2 === 0) {
      await page.evaluate(() => window.book.next());
      await page.waitForTimeout(60);
      await page.setViewportSize({ width: NARROW, height: 800 });
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(500);
    const s = await page.evaluate(() => {
      const b = window.book;
      const keys = [...document.querySelectorAll(".grabfold-page:not([style*='display: none']) .grabfold-content, .grabfold-page .grabfold-content")]
        .map((c) => c.dataset.page);
      const visibleSides = [...document.querySelectorAll(".grabfold-page")].filter((el) => getComputedStyle(el).display !== "none");
      return { layout: b.layout, pos: b.position, turning: b.isTurning, visible: visibleSides.flatMap((el) => [...el.querySelectorAll(".grabfold-content")].map((c) => c.dataset.page)), sheets: document.querySelectorAll(".grabfold-sheet").length, contents: document.querySelectorAll(".grabfold-content").length };
    });
    if (new Set(s.visible).size !== s.visible.length) {
      check(`vanilla/A2 round ${r} no dup`, false, JSON.stringify(s.visible));
    }
    if (s.turning) {
      await page.waitForFunction(() => !window.book.isTurning, null, { timeout: 8000 }).catch(() => {});
    }
  }
  const finalState = await page.evaluate(() => {
    const b = window.book;
    b.destroy();
    return { frames: document.querySelectorAll(".grabfold-frame").length, grab: document.querySelectorAll("[class*='grabfold']").length, contents: document.querySelectorAll(".grabfold-content").length };
  });
  check("vanilla/A5 destroyed", finalState.frames === 0 && finalState.contents === 0, JSON.stringify(finalState));
  if (errors.length) check("vanilla/A0 no page errors", false, errors.join(" | "));
  await page.close();
}

await browser.close();

console.log(`\n================ SUMMARY: ${failures.length} failure(s) ================`);
for (const f of failures) console.log("FAIL:", f);
process.exit(failures.length ? 1 : 0);
