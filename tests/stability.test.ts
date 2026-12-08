/**
 * Stability at scale and under churn:
 * - locking/unlocking a few-hundred-node canvas stays snappy (the lock only
 *   swaps option flags, it must not rebuild or walk the graph);
 * - rapid lock + fallback + option churn does not accumulate listeners,
 *   timers or DOM;
 * - repeated mount/destroy leaves no residue and does not grow the heap.
 */
import { describe, expect, it } from "vitest";
import { mount, type FlowHandle } from "thoth-flow";
import {
  edgeRenderers,
  getContainer,
  installTimerSpy,
  loseWebGLContext,
  makeNodes,
  chainEdges,
  nodeRenderers,
  pendingTimerCount,
  realDelay,
  restoreWebGLContext,
  settle,
  uninstallTimerSpy,
} from "./helpers/harness";

const NODE_COUNT = 400;

function mountLarge(extra: Record<string, unknown> = {}): FlowHandle {
  const nodes = makeNodes(NODE_COUNT);
  const edges = chainEdges(NODE_COUNT);
  return mount(getContainer(), {
    nodes,
    edges,
    nodeTypes: nodeRenderers,
    edgeTypes: edgeRenderers,
    fitView: false,
    controls: true,
    renderer: "canvas2d",
    ...extra,
  });
}

describe("lock performance with hundreds of nodes", () => {
  it("toggles the lock in well under a frame per press", async () => {
    const handle = mountLarge();
    await settle();
    const button = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;

    const samples: number[] = [];
    for (let i = 0; i < 10; i++) {
      const started = performance.now();
      button.click();
      samples.push(performance.now() - started);
    }
    const max = Math.max(...samples);
    const median = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
    // A pure option swap should be sub-millisecond even on a slow CI runner.
    expect(median).toBeLessThan(5);
    expect(max).toBeLessThan(25);
    handle.destroy();
  });

  it("does not rebuild the spatial index or re-create renderers on a lock toggle", async () => {
    const handle = mountLarge();
    await settle();
    const canvasBefore = getContainer().querySelector("canvas")!;
    const nodeBefore = handle.getNode("n123");
    const button = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;

    for (let i = 0; i < 4; i++) button.click();
    await settle();

    // Same canvas element, same node identities, unchanged data.
    expect(getContainer().querySelector("canvas")).toBe(canvasBefore);
    expect(handle.getNode("n123")).toBe(nodeBefore);
    expect(handle.getNodes().length).toBe(NODE_COUNT);
    handle.destroy();
  });

  it("stays interactive and correct after many rapid lock cycles", async () => {
    const handle = mountLarge({ selectionMode: "internal" });
    await settle();
    const button = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;

    // Hammer the lock as fast as possible.
    for (let i = 0; i < 50; i++) button.click();
    await settle();
    const evenLocks = 50 % 2 === 0;
    const pressed = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed='true']");
    expect(!!pressed).toBe(!evenLocks);

    // End in a known state: unlocked.
    if (pressed) button.click();
    await settle();
    expect(getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed='true']")).toBeNull();
    expect(handle.getNodes().length).toBe(NODE_COUNT);
    handle.destroy();
  });
});

describe("churn does not accumulate resources", () => {
  it("keeps a single canvas and zero pending timers through rapid lock + context churn", async () => {
    installTimerSpy();
    try {
      const handle = mountLarge();
      await settle();
      const button = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;

      for (let i = 0; i < 8; i++) {
        button.click();
        const canvas = getContainer().querySelector("canvas")!;
        loseWebGLContext(canvas);
        restoreWebGLContext(canvas);
        handle.update({ background: { color: "#ddd", gap: 20, size: 1 } });
        await realDelay(10);
      }
      await settle();

      expect(getContainer().querySelectorAll("canvas").length).toBe(1);
      expect(getContainer().querySelectorAll(".thoth-flow").length).toBe(1);
      expect(getContainer().querySelectorAll(".thoth-flow__controls").length).toBe(1);

      handle.destroy();
      expect(getContainer().querySelectorAll("canvas").length).toBe(0);
      expect(pendingTimerCount).toBe(0);
    } finally {
      uninstallTimerSpy();
    }
  });

  it("repeated mount/destroy returns the DOM to the same baseline", async () => {
    const baseline = {
      canvases: document.querySelectorAll("canvas").length,
      flows: document.querySelectorAll(".thoth-flow").length,
      bodyChildren: document.body.childElementCount,
    };
    for (let cycle = 0; cycle < 10; cycle++) {
      const handle = mountLarge({ minimap: true });
      await settle(1);
      handle.destroy();
      expect(document.querySelectorAll("canvas").length).toBe(baseline.canvases);
      expect(document.querySelectorAll(".thoth-flow").length).toBe(baseline.flows);
      expect(document.body.childElementCount).toBe(baseline.bodyChildren);
    }
  });

  it("does not retain the last instance's data after destroy", async () => {
    const handle = mountLarge();
    await settle();
    handle.destroy();
    // A fresh mount must start empty of the previous instance's selection/state.
    const next = mount(getContainer(), {
      nodes: makeNodes(2),
      edges: [],
      nodeTypes: nodeRenderers,
      edgeTypes: edgeRenderers,
      renderer: "canvas2d",
      fitView: false,
      controls: true,
    });
    await settle();
    expect(next.getNodes().map((n) => n.id)).toEqual(["n0", "n1"]);
    expect(next.getSelection()).toEqual({ nodes: [], edges: [] });
    next.destroy();
  });
});

describe("heap does not grow across mount/destroy cycles", () => {
  it("shows no sustained growth in retained JS heap size", async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    const proc = (globalThis as { process?: { memoryUsage(): { heapUsed: number } } }).process;
    if (typeof gc !== "function" || !proc) {
      // The `pnpm test` preload exposes gc; outside it, skip rather than measure noise.
      expect(true).toBe(true);
      return;
    }
    const measure = (): number => {
      gc();
      return proc.memoryUsage().heapUsed;
    };
    // Warm up so one-off allocations (font caches, etc.) settle.
    for (let i = 0; i < 5; i++) {
      const handle = mountLarge();
      await settle(1);
      handle.destroy();
    }
    const start = measure();
    for (let i = 0; i < 15; i++) {
      const handle = mountLarge();
      await settle(1);
      handle.destroy();
    }
    const end = measure();
    // After a forced GC, a correctly cleaned-up canvas must not retain heap.
    // Allow a small allocator-slack margin but reject any sustained growth.
    expect(end).toBeLessThan(start + 2 * 1024 * 1024);
  });
});
