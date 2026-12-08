/**
 * The Canvas 2D fallback must be a seamless backend swap: the viewport,
 * selection and lock state carry over, only one drawing layer stays in the
 * DOM, `onFallback` fires exactly once and never after destroy, and repeated
 * context-loss / mount churn must not accumulate listeners, timers or canvases.
 *
 * jsdom has no WebGL2, so mounting without forcing a renderer already exercises
 * the automatic start-up fallback. Context loss at runtime is simulated by
 * dispatching the native event the engine listens for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type FlowHandle } from "thoth-flow";
import {
  click,
  drag,
  edgeRenderers,
  getContainer,
  HostState,
  installTimerSpy,
  loseWebGLContext,
  makeNodes,
  nodeRenderers,
  pendingTimerCount,
  realDelay,
  restoreWebGLContext,
  settle,
  uninstallTimerSpy,
} from "./helpers/harness";

const GRACE_MS = 4000;

function mountFlow(extra: Record<string, unknown> = {}): { handle: FlowHandle; state: HostState } {
  const state = new HostState(makeNodes(8));
  const handle = mount(getContainer(), {
    nodes: state.nodes,
    edges: [],
    nodeTypes: nodeRenderers,
    edgeTypes: edgeRenderers,
    // Default renderer: jsdom lacks WebGL2, so mount() falls back by itself.
    fitView: false,
    controls: true,
    selectionMode: "internal",
    ...state.callbacks(),
    ...extra,
  });
  state.handle = handle;
  return { handle, state };
}

beforeEach(() => {
  installTimerSpy();
});

afterEach(() => {
  uninstallTimerSpy();
});

describe("startup fallback", () => {
  it("falls back to canvas2d automatically when WebGL2 is unavailable", async () => {
    const onFallback = vi.fn();
    const { handle } = mountFlow({ onFallback });
    await settle();
    expect(handle.ready).toBe(true);
    expect(handle.renderer).toBe("canvas2d");
    await Promise.resolve();
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0]![0]).toBeInstanceOf(Error);
    handle.destroy();
  });

  it("keeps a single visible drawing layer after the fallback", async () => {
    const { handle } = mountFlow();
    await settle();
    const canvases = getContainer().querySelectorAll("canvas");
    expect(canvases.length).toBe(1);
    // The old WebGL canvas was replaced, not left behind beside the new one.
    expect(getContainer().querySelectorAll(".thoth-flow canvas").length).toBe(1);
    expect(canvases[0]!.isConnected).toBe(true);
    handle.destroy();
    expect(getContainer().querySelectorAll("canvas").length).toBe(0);
  });

  it("reports onError when neither backend can start", async () => {
    const onError = vi.fn();
    const onFallback = vi.fn();
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
    try {
      const handle = mount(getContainer(), {
        nodes: makeNodes(2),
        edges: [],
        nodeTypes: nodeRenderers,
        edgeTypes: edgeRenderers,
        onError,
        onFallback,
      });
      await settle();
      expect(handle.ready).toBe(false);
      expect(handle.renderer).toBeNull();
      await Promise.resolve();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onFallback).not.toHaveBeenCalled();
      handle.destroy();
    } finally {
      HTMLCanvasElement.prototype.getContext = original;
    }
  });
});

describe("state continuity through the fallback", () => {
  it("preserves the viewport, selection and lock state", async () => {
    const { handle } = mountFlow();
    await settle();
    const canvas = getContainer().querySelector("canvas")!;

    // Arrange a selection, a distinctive viewport and a lock.
    click(canvas, { x: 30, y: 20 });
    expect(handle.getSelection().nodes).toEqual(["n0"]);
    handle.setViewport({ x: 137, y: -84, zoom: 1.25 });
    const lockButton = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;
    lockButton.click();
    await settle(1);
    expect(getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed='true']")).toBeTruthy();

    const beforeViewport = handle.getViewport();
    const beforeSelection = handle.getSelection();

    // A runtime context loss on the (2D-stand-in) canvas; the grace timer expires
    // because jsdom never delivers webglcontextrestored.
    loseWebGLContext(canvas);
    await realDelay(GRACE_MS + 50);
    await settle();

    expect(handle.renderer).toBe("canvas2d");
    expect(handle.getViewport()).toEqual(beforeViewport);
    expect(handle.getSelection()).toEqual(beforeSelection);
    // The lock survived and is still enforced.
    const pressed = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed='true']");
    expect(pressed).toBeTruthy();
    const nodeBefore = handle.getNode("n1")!.position;
    drag(canvas, { x: 210, y: 20 }, { x: 300, y: 80 });
    expect(handle.getNode("n1")!.position).toEqual(nodeBefore);

    handle.destroy();
  });

  it("re-applies the whole option set (including lock) to the replacement engine", async () => {
    const { handle } = mountFlow({ nodesDraggable: false });
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    const lockButton = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;
    lockButton.click();
    await settle(1);

    loseWebGLContext(canvas);
    await realDelay(GRACE_MS + 50);
    await settle();

    // Still locked after the swap: clicking does not select.
    click(canvas, { x: 210, y: 20 });
    expect(handle.getSelection().nodes).toEqual([]);
    handle.destroy();
  });
});

describe("fallback notification discipline", () => {
  it("fires onFallback only once even with repeated context losses", async () => {
    const onFallback = vi.fn();
    const { handle } = mountFlow({ onFallback });
    await settle();
    await Promise.resolve();
    expect(onFallback).toHaveBeenCalledTimes(1); // startup fallback

    const canvas = getContainer().querySelector("canvas")!;
    // First loss: schedule, then "restore" before the grace window, cancelling it.
    loseWebGLContext(canvas);
    restoreWebGLContext(canvas);
    await realDelay(50);
    expect(onFallback).toHaveBeenCalledTimes(1);

    // Second loss runs the full grace window and would try to fall back again.
    loseWebGLContext(canvas);
    await realDelay(GRACE_MS + 50);
    await settle();
    expect(onFallback).toHaveBeenCalledTimes(1);
    handle.destroy();
  });

  it("never fires onFallback after destroy, even if the grace timer was pending", async () => {
    const onFallback = vi.fn();
    const { handle } = mountFlow({ onFallback });
    await settle();
    await Promise.resolve();
    expect(onFallback).toHaveBeenCalledTimes(1);

    const canvas = getContainer().querySelector("canvas")!;
    loseWebGLContext(canvas);
    handle.destroy();
    // Wait well past the grace period; the pending timer must be a no-op.
    await realDelay(GRACE_MS + 100);
    await settle();
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(getContainer().querySelectorAll("canvas").length).toBe(0);
  });

  it("cancels a pending fallback when the context is restored in time", async () => {
    const onFallback = vi.fn();
    const { handle } = mountFlow({ onFallback });
    await settle();
    await Promise.resolve();

    const canvas = getContainer().querySelector("canvas")!;
    loseWebGLContext(canvas);
    // Restore half a second later, inside the 4s grace window.
    await realDelay(500);
    restoreWebGLContext(canvas);
    await realDelay(GRACE_MS + 50);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(handle.renderer).toBe("canvas2d");
    handle.destroy();
  });
});

describe("resource stability", () => {
  it("leaves no canvas elements, timers or orphaned layers after rapid lock + fallback churn", async () => {
    const { handle } = mountFlow();
    await settle();
    const lockButton = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;

    for (let i = 0; i < 5; i++) {
      lockButton.click();
      lockButton.click();
      const canvas = getContainer().querySelector("canvas")!;
      loseWebGLContext(canvas);
      restoreWebGLContext(canvas);
      handle.update({ background: { color: "#ccc", gap: 20, size: 1 } });
      await realDelay(20);
    }
    await settle();

    // Exactly one flow root, one canvas, one controls panel, no stacking.
    expect(getContainer().querySelectorAll(".thoth-flow").length).toBe(1);
    expect(getContainer().querySelectorAll("canvas").length).toBe(1);
    expect(getContainer().querySelectorAll(".thoth-flow__controls").length).toBe(1);
    expect(getContainer().querySelectorAll(".thoth-flow__minimap").length).toBe(0);

    // Every context-loss timer that did not fire was cleared on restore/destroy.
    handle.destroy();
    expect(getContainer().querySelectorAll("canvas").length).toBe(0);
    expect(getContainer().querySelectorAll(".thoth-flow").length).toBe(0);
    expect(pendingTimerCount).toBe(0);
  });

  it("does not grow DOM nodes or listeners across repeated mount/destroy cycles", async () => {
    const onFallback = vi.fn();
    const measure = () => ({
      canvases: document.querySelectorAll("canvas").length,
      flows: document.querySelectorAll(".thoth-flow").length,
      controls: document.querySelectorAll(".thoth-flow__controls").length,
      bodyChildren: document.body.childElementCount,
    });

    const snapshots: ReturnType<typeof measure>[] = [];
    for (let cycle = 0; cycle < 6; cycle++) {
      const { handle } = mountFlow({ onFallback, minimap: true });
      await settle(2);
      // Exercise the minimap and controls while mounted.
      handle.update({ minimap: false });
      handle.update({ minimap: true, controls: true });
      await settle(1);
      handle.destroy();
      snapshots.push(measure());
    }

    const first = snapshots[0]!;
    for (const snapshot of snapshots.slice(1)) expect(snapshot).toEqual(first);
    expect(first.canvases).toBe(0);
    expect(first.flows).toBe(0);
    expect(first.controls).toBe(0);
  });

  it("removes minimap listeners when the minimap is toggled off or destroyed", async () => {
    const { handle } = mountFlow({ minimap: true });
    await settle();
    const minimapElement = getContainer().querySelector(".thoth-flow__minimap")!;
    expect(minimapElement).toBeTruthy();
    const addSpy = vi.spyOn(minimapElement, "removeEventListener");

    handle.update({ minimap: false });
    await settle();
    expect(getContainer().querySelector(".thoth-flow__minimap")).toBeNull();
    // pointerdown/move/up/cancel + wheel must all be detached.
    const detached = addSpy.mock.calls.map((call) => call[0]);
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "wheel"]) {
      expect(detached).toContain(type);
    }
    handle.destroy();
  });
});
