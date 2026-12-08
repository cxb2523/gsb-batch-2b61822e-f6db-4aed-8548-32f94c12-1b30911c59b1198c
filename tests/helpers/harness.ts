/**
 * Test harness for the framework-free `mount()` API under jsdom.
 *
 * jsdom ships without a canvas implementation, a ResizeObserver or pointer
 * capture. These shims give the engine enough of a real browser to run its
 * Canvas 2D path end to end: drawing goes through `@napi-rs/canvas`, the
 * ResizeObserver reports one fixed measurement, and pointer capture becomes a
 * tracked no-op the engine already tolerates. WebGL2 is intentionally absent,
 * which also lets us exercise the automatic CPU fallback.
 */
import { createCanvas } from "@napi-rs/canvas";
import { afterEach, beforeEach } from "vitest";
import { applyNodeChanges, applyEdgeChanges, type FlowNode, type FlowEdge, type NodeRenderer, type EdgeRenderer, type NodeChange, type EdgeChange } from "thoth-flow";

export const WIDTH = 800;
export const HEIGHT = 600;

const origGetContext = HTMLCanvasElement.prototype.getContext;

/** A trivial node renderer: a measured box with no drawing commands. */
export const nodeRenderers: Record<string, NodeRenderer> = {
  default: {
    measure: (node) => ({ width: node.width ?? 120, height: node.height ?? 48 }),
    draw: () => {},
    connectionHandles: (node) => [
      { id: "in", type: "target", x: 0, y: (node.height ?? 48) / 2, side: "left" },
      { id: "out", type: "source", x: node.width ?? 120, y: (node.height ?? 48) / 2, side: "right" },
    ],
  },
};

export const edgeRenderers: Record<string, EdgeRenderer> = {
  default: { style: () => ({ color: [0.4, 0.4, 0.45, 1], width: 1 }) },
};

/** Node renderer that exposes resize grips on a selected node. */
export const resizableNodeRenderers: Record<string, NodeRenderer> = {
  default: {
    measure: (node) => ({ width: node.width ?? 120, height: node.height ?? 48 }),
    draw: () => {},
    connectionHandles: (node) => [
      { id: "in", type: "target", x: 0, y: (node.height ?? 48) / 2, side: "left" },
      { id: "out", type: "source", x: node.width ?? 120, y: (node.height ?? 48) / 2, side: "right" },
    ],
    resize: () => ({ minWidth: 40, minHeight: 30, color: [0.2, 0.2, 0.2, 1], handleFill: [1, 1, 1, 1] }),
  },
};

/** Edge renderer that exposes one draggable control point at its label position. */
export const controllableEdgeRenderers: Record<string, EdgeRenderer> = {
  default: {
    style: () => ({ color: [0.4, 0.4, 0.45, 1], width: 1 }),
    controls: (_edge, geometry) => [{ id: "c1", x: geometry.labelX, y: geometry.labelY, radius: 6 }],
  },
};

export function makeNodes(count: number): FlowNode[] {
  const nodes: FlowNode[] = [];
  for (let i = 0; i < count; i++) {
    nodes.push({ id: `n${i}`, position: { x: (i % 10) * 180, y: Math.floor(i / 10) * 110 }, data: { i } });
  }
  return nodes;
}

export function chainEdges(count: number): FlowEdge[] {
  const edges: FlowEdge[] = [];
  for (let i = 1; i < count; i++) edges.push({ id: `e${i}`, source: `n${i - 1}`, target: `n${i}` });
  return edges;
}

/** Flushes microtasks and the rAF/timer work queued inside the engine. */
export async function settle(frames = 3): Promise<void> {
  for (let i = 0; i < frames; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  await Promise.resolve();
}

class ResizeObserverShim {
  private callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
  }
  observe(target: Element): void {
    const entry = {
      target,
      contentRect: new DOMRectReadOnly(0, 0, WIDTH, HEIGHT),
      devicePixelContentBoxSize: [{ inlineSize: WIDTH, blockSize: HEIGHT }],
      borderBoxSize: [{ inlineSize: WIDTH, blockSize: HEIGHT }],
      contentBoxSize: [{ inlineSize: WIDTH, blockSize: HEIGHT }],
    } as unknown as ResizeObserverEntry;
    queueMicrotask(() => this.callback([entry], this as unknown as ResizeObserver));
  }
  unobserve(): void {}
  disconnect(): void {}
}

type TimeoutId = ReturnType<typeof setTimeout>;
let realSetTimeout: (handler: TimerHandler, timeout?: number, ...args: unknown[]) => TimeoutId;
let realClearTimeout: (id: TimeoutId) => void;
/** Outstanding timers the library created and has not cleared or seen fire. */
export let pendingTimerCount = 0;

export function installTimerSpy(): void {
  pendingTimerCount = 0;
  realSetTimeout = globalThis.setTimeout;
  realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    pendingTimerCount++;
    const id = realSetTimeout(
      () => {
        pendingTimerCount = Math.max(0, pendingTimerCount - 1);
        if (typeof handler === "function") (handler as () => void)();
      },
      timeout,
      ...args,
    );
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: TimeoutId) => {
    if (id !== undefined && id !== null) pendingTimerCount = Math.max(0, pendingTimerCount - 1);
    realClearTimeout(id);
  }) as typeof clearTimeout;
}

export function uninstallTimerSpy(): void {
  globalThis.setTimeout = realSetTimeout as typeof setTimeout;
  globalThis.clearTimeout = realClearTimeout as typeof clearTimeout;
}

/** Waits on the real timer queue, bypassing the spy's bookkeeping. */
export function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    (realSetTimeout ?? globalThis.setTimeout)(resolve, ms);
  });
}

let container: HTMLDivElement | null = null;

/** Minimal structural view of the napi backing canvas the shim needs. */
interface BackingCanvas {
  width: number;
  height: number;
  getContext(type: "2d", ...args: unknown[]): unknown;
}

const backingRegistry = new WeakMap<HTMLCanvasElement, BackingCanvas>();

beforeEach(() => {
  globalThis.ResizeObserver = ResizeObserverShim as unknown as typeof ResizeObserver;

  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
    if (type === "2d") {
      // One persistent napi canvas per jsdom canvas: the minimap draws one canvas
      // onto another with drawImage, which needs both contexts' backing stores to
      // be real, connected napi canvases rather than fresh objects per call.
      let backing = backingRegistry.get(this);
      if (!backing || backing.width !== this.width || backing.height !== this.height) {
        const created = createCanvas(this.width || WIDTH, this.height || HEIGHT) as unknown as BackingCanvas;
        backing = created;
        backingRegistry.set(this, created);
        const napiContext = created.getContext("2d", ...(args as [])) as CanvasRenderingContext2D & {
          drawImage: CanvasRenderingContext2D["drawImage"];
        };
        // Rewrite jsdom source canvases to their napi backing store before drawing.
        const nativeDrawImage = napiContext.drawImage.bind(napiContext);
        napiContext.drawImage = ((source: CanvasImageSource, ...rest: unknown[]) => {
          const resolved = source instanceof HTMLCanvasElement ? (backingRegistry.get(source) ?? source) : source;
          return (nativeDrawImage as (...a: unknown[]) => unknown)(resolved, ...rest);
        }) as typeof napiContext.drawImage;
      }
      const liveBacking: BackingCanvas = backing;
      return liveBacking.getContext("2d", ...(args as [])) as CanvasRenderingContext2D;
    }
    // No WebGL2 in jsdom: mount() must fall back to Canvas 2D by itself.
    return null;
  } as typeof HTMLCanvasElement.prototype.getContext;

  // jsdom has no pointer capture; the engine wraps these in try/catch anyway.
  if (!HTMLCanvasElement.prototype.setPointerCapture) {
    HTMLCanvasElement.prototype.setPointerCapture = function capture(this: HTMLCanvasElement) {
      const set = (this as unknown as { __captured?: Set<number> }).__captured ?? new Set<number>();
      set.add(0);
      (this as unknown as { __captured?: Set<number> }).__captured = set;
    };
    HTMLCanvasElement.prototype.releasePointerCapture = function release(this: HTMLCanvasElement) {
      (this as unknown as { __captured?: Set<number> }).__captured?.clear();
    };
    HTMLCanvasElement.prototype.hasPointerCapture = function has(this: HTMLCanvasElement, pointerId: number): boolean {
      return (this as unknown as { __captured?: Set<number> }).__captured?.has(pointerId) ?? false;
    };
  }

  container = document.createElement("div");
  container.style.width = `${WIDTH}px`;
  container.style.height = `${HEIGHT}px`;
  document.body.append(container);
});

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
  container?.remove();
  container = null;
});

export function getContainer(): HTMLDivElement {
  if (!container) throw new Error("harness container not initialised");
  return container;
}

/**
 * Holds graph data the way a host application would: change callbacks feed
 * `applyNodeChanges`/`applyEdgeChanges` and the new arrays go back through
 * `update()`, which also clears the engine's temporary drag overrides.
 */
export class HostState {
  nodes: FlowNode[];
  edges: FlowEdge[];
  constructor(nodes: FlowNode[], edges: FlowEdge[] = []) {
    this.nodes = [...nodes];
    this.edges = [...edges];
  }
  onNodesChange = (changes: NodeChange[]): void => {
    this.nodes = applyNodeChanges(changes, this.nodes);
    this.handle?.update({ nodes: this.nodes });
  };
  onEdgesChange = (changes: EdgeChange[]): void => {
    this.edges = applyEdgeChanges(changes, this.edges);
    this.handle?.update({ edges: this.edges });
  };
  handle: { update(options: Record<string, unknown>): void } | null = null;
  callbacks(): { onNodesChange: (changes: NodeChange[]) => void; onEdgesChange: (changes: EdgeChange[]) => void } {
    return { onNodesChange: this.onNodesChange, onEdgesChange: this.onEdgesChange };
  }
}

type PointerInit = { clientX: number; clientY: number; pointerId?: number; button?: number; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean };

function pointerEvent(type: string, init: PointerInit): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: init.pointerId ?? 1,
    pointerType: "mouse",
    button: init.button ?? 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX: init.clientX,
    clientY: init.clientY,
    shiftKey: init.shiftKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
  });
}

/** A full press → move → release gesture on the given canvas in CSS pixels. */
export function drag(
  canvas: HTMLCanvasElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
  modifiers: { shiftKey?: boolean } = {},
): void {
  canvas.dispatchEvent(pointerEvent("pointerdown", { clientX: from.x, clientY: from.y, ...modifiers }));
  const steps = 4;
  for (let i = 1; i <= steps; i++) {
    canvas.dispatchEvent(
      pointerEvent("pointermove", {
        clientX: from.x + ((to.x - from.x) * i) / steps,
        clientY: from.y + ((to.y - from.y) * i) / steps,
        ...modifiers,
      }),
    );
  }
  canvas.dispatchEvent(pointerEvent("pointerup", { clientX: to.x, clientY: to.y, ...modifiers }));
}

/** A simple press and release without movement (a click). */
export function click(canvas: HTMLCanvasElement, at: { x: number; y: number }, modifiers: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}): void {
  canvas.dispatchEvent(pointerEvent("pointerdown", { clientX: at.x, clientY: at.y, ...modifiers }));
  canvas.dispatchEvent(pointerEvent("pointerup", { clientX: at.x, clientY: at.y, ...modifiers }));
}

export function keyPress(canvas: HTMLCanvasElement, key: string, code = key): void {
  // Tests select first (a click or drag marks the canvas "active"), so a bare
  // key dispatch is enough; a synthetic press here would clear the selection.
  void canvas;
  window.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }));
}

/** Dispatches the synthetic WebGL context-loss event the engine listens for. */
export function loseWebGLContext(canvas: HTMLCanvasElement): void {
  canvas.dispatchEvent(new Event("webglcontextlost", { bubbles: false, cancelable: true }));
}

export function restoreWebGLContext(canvas: HTMLCanvasElement): void {
  canvas.dispatchEvent(new Event("webglcontextrestored", { bubbles: false }));
}
