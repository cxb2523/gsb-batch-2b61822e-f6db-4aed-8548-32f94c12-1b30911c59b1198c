import { expect, test, type Page } from "@playwright/test";

/**
 * Acceptance coverage for responsive layout switching (the A1–A5 checks from
 * the task): the reader's page is preserved across spread/single switches, no
 * page is duplicated or shown twice, a turn in flight lands cleanly at its
 * mapped destination, repeated switching and flipping stays bounded, and
 * destroy releases every book-owned node and the shared stylesheet.
 *
 * The fixture is a real page served from the repository with the built
 * `/dist/index.js` and `layout: "auto"` following `(min-width: 640px)`.
 */
const WIDE = 1100;
const NARROW = 420;

interface BookHandle {
  layout: "spread" | "single";
  position: number;
  isTurning: boolean;
  view: { left: unknown; right: unknown };
  painted: Map<string, unknown>;
  next(): Promise<boolean>;
  jumpTo(position: number): void;
  destroy(): void;
}

interface WindowWithBook extends Window {
  book: BookHandle;
  canonical(page: unknown): string | null;
  __ready?: boolean;
  __outcome?: string;
}

async function openFixture(page: Page, query = ""): Promise<void> {
  await page.goto(`/e2e/fixtures/layout-switch.html${query ? `?${query}` : ""}`);
  await page.waitForFunction(() => (window as unknown as WindowWithBook).__ready === true);
  await page.setViewportSize({ width: WIDE, height: 800 });
  await page.waitForFunction(() => (window as unknown as WindowWithBook).book.layout === "spread");
  await page.waitForTimeout(150);
}

async function resizeTo(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  const wanted = width < 640 ? "single" : "spread";
  await page.waitForFunction((wantedLayout) => (window as unknown as WindowWithBook).book.layout === wantedLayout, wanted, {
    timeout: 5000,
  });
  await page.waitForTimeout(100);
}

async function settle(page: Page): Promise<void> {
  await page
    .waitForFunction(() => !(window as unknown as WindowWithBook).book.isTurning, null, { timeout: 8000 })
    .catch(() => {});
  await page.waitForTimeout(200);
}

async function readState(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as WindowWithBook;
    const book = w.book;
    const sides = [...document.querySelectorAll(".grabfold-page")].map((el) => ({
      display: getComputedStyle(el).display,
      keys: [...el.querySelectorAll<HTMLElement>(".grabfold-content")].map((c) => c.dataset.page ?? ""),
    }));
    const visible = sides.filter((s) => s.display !== "none").flatMap((s) => s.keys);
    const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    return {
      layout: book.layout,
      position: book.position,
      turning: book.isTurning,
      view: [w.canonical(book.view.left), w.canonical(book.view.right)] as (string | null)[],
      visible,
      contentCount: document.querySelectorAll(".grabfold-content").length,
      painted: book.painted.size,
      sheetRoots: document.querySelectorAll(".grabfold-sheet").length,
      styles: document.querySelectorAll("#grabfold-styles").length,
      heap: memory ? memory.usedJSHeapSize : null,
    };
  });
}

test.describe("responsive layout switching", () => {
  test("A1/A2 keeps the reader's page and never shows a duplicate", async ({ page }) => {
    await openFixture(page, "sheets=12&covers=inside");
    await page.evaluate(() => (window as unknown as WindowWithBook).book.jumpTo(4));
    const wide = await readState(page);
    expect(wide.view).toEqual(["back:4", "front:5"]);

    await resizeTo(page, NARROW);
    const narrow = await readState(page);
    expect(narrow.layout).toBe("single");
    expect(narrow.position).toBe(4);
    expect(narrow.view).toEqual([null, "front:5"]);
    expect(narrow.visible).toEqual(["front:5"]);

    for (let i = 0; i < 8; i += 1) {
      await resizeTo(page, i % 2 === 0 ? WIDE : NARROW);
      const state = await readState(page);
      expect(state.visible.length).toBeLessThanOrEqual(state.layout === "single" ? 1 : 2);
      expect(new Set(state.visible).size).toBe(state.visible.length);
      expect(state.sheetRoots).toBe(2);
    }

    await resizeTo(page, WIDE);
    const wideAgain = await readState(page);
    expect(wideAgain.view).toEqual(wide.view);
  });

  test("A3 a turn mid-flight lands at its mapped page across the switch", async ({ page }) => {
    await openFixture(page, "sheets=12&covers=inside&duration=600");
    await page.evaluate(() => (window as unknown as WindowWithBook).book.jumpTo(2));
    await page.evaluate(() => {
      const w = window as unknown as WindowWithBook;
      w.__outcome = "pending";
      void w.book.next().then((ok) => {
        w.__outcome = String(ok);
      });
    });
    await page.waitForTimeout(150);
    const mid = await readState(page);
    // The resize below must hit a turn that is genuinely under way.
    expect(mid.turning).toBe(true);

    await resizeTo(page, NARROW);
    await settle(page);
    const after = await readState(page);

    expect(after.turning).toBe(false);
    expect(after.sheetRoots).toBe(2);
    expect(after.position).toBe(3);
    expect(after.view[1]).toBe("front:4");
    expect(after.visible).toEqual(["front:4"]);
    expect(new Set(after.visible).size).toBe(after.visible.length);
    expect(await page.evaluate(() => (window as unknown as WindowWithBook).__outcome)).toBe("true");
  });

  test("A4 thirty switch-and-turn rounds keep counts and memory converged", async ({ page }) => {
    await openFixture(page, "sheets=20&covers=inside");
    await page.evaluate(() => (window as unknown as WindowWithBook).book.jumpTo(5));

    const heaps: number[] = [];
    let maxContent = 0;
    let maxPainted = 0;
    for (let round = 0; round < 30; round += 1) {
      await resizeTo(page, round % 2 === 0 ? NARROW : WIDE);
      // Rapid flips in one tick: only the first starts; the rest are refused
      // while a turn owns the book, which is the intended serialization.
      await page.evaluate(() => {
        const book = (window as unknown as WindowWithBook).book;
        void book.next();
        void book.next();
      });
      await settle(page);
      const state = await readState(page);
      maxContent = Math.max(maxContent, state.contentCount);
      maxPainted = Math.max(maxPainted, state.painted);
      expect(state.turning).toBe(false);
      expect(state.visible.length).toBeLessThanOrEqual(state.layout === "single" ? 1 : 2);
      expect(new Set(state.visible).size).toBe(state.visible.length);
      if (state.heap !== null) heaps.push(state.heap);
    }

    // The book keeps at most the shown pages plus its small LRU hidden set.
    expect(maxContent).toBeLessThanOrEqual(4);
    expect(maxPainted).toBeLessThanOrEqual(28);

    if (heaps.length >= 10) {
      const median = (values: number[]): number => {
        const sorted = [...values].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)] ?? 0;
      };
      const first = median(heaps.slice(0, 5));
      const last = median(heaps.slice(-5));
      expect((last - first) / first).toBeLessThan(0.5);
    }
  });

  test("A5 destroy removes the book, pages, sheets and the stylesheet", async ({ page }) => {
    await openFixture(page, "sheets=8&covers=hard&lastBack=1");
    await page.evaluate(() => (window as unknown as WindowWithBook).book.jumpTo(3));
    await resizeTo(page, NARROW);
    await resizeTo(page, WIDE);
    await page.evaluate(() => (window as unknown as WindowWithBook).book.destroy());

    await expect(page.locator(".grabfold-frame")).toHaveCount(0);
    await expect(page.locator(".grabfold-content")).toHaveCount(0);
    await expect(page.locator(".grabfold-sheet")).toHaveCount(0);
    await expect(page.locator("#grabfold-styles")).toHaveCount(0);
    expect(await page.locator("#book").evaluate((el) => el.children.length)).toBe(0);
  });
});
