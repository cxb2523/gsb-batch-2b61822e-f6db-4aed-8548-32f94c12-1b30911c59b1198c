/**
 * The lock button must make the whole canvas read-only: while locked, dragging,
 * connecting, box selection, click-selection, resize and Delete must not change
 * the graph data, while panning and zooming keep working. Unlocking restores
 * every interaction, and option updates from the host must not clear the lock.
 */
import { describe, expect, it, vi } from "vitest";
import { mount, type FlowHandle, type FlowNode } from "thoth-flow";
import {
  click,
  controllableEdgeRenderers,
  drag,
  edgeRenderers,
  getContainer,
  HostState,
  keyPress,
  makeNodes,
  nodeRenderers,
  resizableNodeRenderers,
  settle,
  WIDTH,
} from "./helpers/harness";

/** Presses the controls panel's lock button and returns the new interactive flag. */
async function toggleLock(handle: FlowHandle): Promise<boolean> {
  let interactive = true;
  handle.update({ onInteractiveChange: (value) => (interactive = value) });
  const button = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;
  expect(button).toBeTruthy();
  button.click();
  await settle(1);
  return interactive;
}

function mountFlow(extra: Record<string, unknown> = {}): { handle: FlowHandle; state: HostState } {
  const state = new HostState(makeNodes(5));
  const handle = mount(getContainer(), {
    nodes: state.nodes,
    edges: [],
    nodeTypes: nodeRenderers,
    edgeTypes: edgeRenderers,
    renderer: "canvas2d",
    fitView: false,
    controls: true,
    selectionMode: "internal",
    ...state.callbacks(),
    ...extra,
  });
  state.handle = handle;
  return { handle, state };
}

describe("interactivity lock", () => {
  it("locks and unlocks through the controls button", async () => {
    const { handle } = mountFlow();
    await settle();
    expect(await toggleLock(handle)).toBe(false);
    expect(await toggleLock(handle)).toBe(true);
    handle.destroy();
  });

  it("keeps node drags from changing data while locked, then restores them", async () => {
    const { handle, state } = mountFlow();
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    const original = state.nodes.map((n) => ({ ...n.position }));

    expect(await toggleLock(handle)).toBe(false);
    drag(canvas, { x: 30, y: 20 }, { x: 120, y: 70 });
    expect(state.nodes.map((n) => n.position)).toEqual(original);
    expect(handle.getSelection().nodes).toEqual([]);

    expect(await toggleLock(handle)).toBe(true);
    drag(canvas, { x: 30, y: 20 }, { x: 120, y: 70 });
    expect(state.nodes[0]!.position.x).toBe(original[0]!.x + 90);
    handle.destroy();
  });

  it("refuses box selection while locked, including with the selection key held", async () => {
    const { handle } = mountFlow({ selectionOnDrag: true, boxSelectionMode: "partial" });
    await settle();
    const canvas = getContainer().querySelector("canvas")!;

    expect(await toggleLock(handle)).toBe(false);
    // Empty pane area, far from any node. Locked pane drags fall back to panning,
    // which does not touch the graph. Record the view so we can restore it.
    const lockedViewport = handle.getViewport();
    drag(canvas, { x: 300, y: 300 }, { x: 600, y: 500 });
    expect(handle.getSelection().nodes).toEqual([]);
    // Shift-drag is normally an unconditional selection box.
    drag(canvas, { x: 20, y: 200 }, { x: 250, y: 400 }, { shiftKey: true });
    expect(handle.getSelection().nodes).toEqual([]);
    // Put the viewport back where it was so the unlocked box uses known coordinates.
    handle.setViewport(lockedViewport);

    expect(await toggleLock(handle)).toBe(true);
    // Shift always forces a selection box, regardless of panOnDrag. Partial
    // mode selects any node the box touches, so this sweep across the top row hits.
    drag(canvas, { x: 130, y: 30 }, { x: WIDTH - 1, y: 10 }, { shiftKey: true });
    expect(handle.getSelection().nodes.length).toBeGreaterThan(0);
    handle.destroy();
  });

  it("does not change selection on click while locked", async () => {
    const { handle } = mountFlow();
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    // First select a node while unlocked.
    click(canvas, { x: 30, y: 20 });
    expect(handle.getSelection().nodes).toEqual(["n0"]);

    expect(await toggleLock(handle)).toBe(false);
    // Clicking another node must not move the selection.
    click(canvas, { x: 210, y: 20 });
    expect(handle.getSelection().nodes).toEqual(["n0"]);
    // Pane click must not clear it either.
    click(canvas, { x: 400, y: 400 });
    expect(handle.getSelection().nodes).toEqual(["n0"]);

    expect(await toggleLock(handle)).toBe(true);
    click(canvas, { x: 210, y: 20 });
    expect(handle.getSelection().nodes).toEqual(["n1"]);
    handle.destroy();
  });

  it("blocks the Delete key while locked and deletes again after unlock", async () => {
    const { handle, state } = mountFlow();
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    click(canvas, { x: 30, y: 20 });
    expect(handle.getSelection().nodes).toEqual(["n0"]);

    expect(await toggleLock(handle)).toBe(false);
    keyPress(canvas, "Delete");
    expect(state.nodes.some((n) => n.id === "n0")).toBe(true);
    expect(handle.getSelection().nodes).toEqual(["n0"]);

    expect(await toggleLock(handle)).toBe(true);
    keyPress(canvas, "Delete");
    expect(state.nodes.some((n) => n.id === "n0")).toBe(false);
    handle.destroy();
  });

  it("keeps panning and zooming available while locked", async () => {
    const { handle } = mountFlow();
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    const before = handle.getViewport();

    expect(await toggleLock(handle)).toBe(false);
    // Middle-button drag always pans.
    canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 3, button: 1, buttons: 2, clientX: 400, clientY: 300 }));
    canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 3, button: 1, buttons: 2, clientX: 460, clientY: 330 }));
    canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 3, button: 1, buttons: 0, clientX: 460, clientY: 330 }));
    const panned = handle.getViewport();
    expect(panned.x).toBe(before.x + 60);
    expect(panned.y).toBe(before.y + 30);

    const zoomBefore = handle.getZoom();
    // setViewport is synchronous (no animation), unlike the controls' animated zoomIn.
    handle.setViewport({ ...panned, zoom: zoomBefore * 1.5 });
    expect(handle.getZoom()).toBeCloseTo(zoomBefore * 1.5, 6);
    handle.destroy();
  });

  it("does not start a connection from a handle while locked", async () => {
    const { handle } = mountFlow();
    await settle();
    const onConnect = vi.fn();
    handle.update({ onConnect });
    const canvas = getContainer().querySelector("canvas")!;
    // n0's source handle is at its right edge (120,24); n1's target handle at its left (180,24).
    const from = { x: 120, y: 24 };
    const to = { x: 180, y: 24 };

    expect(await toggleLock(handle)).toBe(false);
    drag(canvas, from, to);
    expect(onConnect).not.toHaveBeenCalled();

    expect(await toggleLock(handle)).toBe(true);
    drag(canvas, from, to);
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect.mock.calls[0]![0]).toMatchObject({ source: "n0", target: "n1" });
    handle.destroy();
  });

  it("blocks node resize while locked and allows it after unlock", async () => {
    const state = new HostState(makeNodes(2));
    const handle = mount(getContainer(), {
      nodes: state.nodes,
      edges: [],
      nodeTypes: resizableNodeRenderers,
      edgeTypes: edgeRenderers,
      renderer: "canvas2d",
      fitView: false,
      controls: true,
      selectionMode: "internal",
      ...state.callbacks(),
    });
    state.handle = handle;
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    const changes: { type: string }[] = [];
    handle.update({ onNodesChange: (c) => changes.push(...(c as { type: string }[])) });
    click(canvas, { x: 30, y: 20 }); // select n0 so its resize grips appear

    expect(await toggleLock(handle)).toBe(false);
    // Drag n0's bottom-right grip outward.
    drag(canvas, { x: 119, y: 47 }, { x: 200, y: 120 });
    expect(changes).toEqual([]);

    expect(await toggleLock(handle)).toBe(true);
    drag(canvas, { x: 119, y: 47 }, { x: 200, y: 120 });
    expect(changes.some((c) => c.type === "dimensions")).toBe(true);
    handle.destroy();
  });

  it("blocks edge control-point drags while locked", async () => {
    const state = new HostState(makeNodes(3));
    const edges = [{ id: "edge0", source: "n0", target: "n1" }];
    const handle = mount(getContainer(), {
      nodes: state.nodes,
      edges,
      nodeTypes: nodeRenderers,
      edgeTypes: controllableEdgeRenderers,
      renderer: "canvas2d",
      fitView: false,
      controls: true,
      selectionMode: "internal",
    });
    state.handle = handle;
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    // Select the edge so its control point becomes interactive.
    click(canvas, { x: 160, y: 24 });
    expect(handle.getSelection().edges).toEqual(["edge0"]);
    const controlDrags: unknown[] = [];
    handle.update({ onEdgeControlDrag: (dragInfo) => controlDrags.push(dragInfo.phase) });
    const originalViewport = handle.getViewport();

    expect(await toggleLock(handle)).toBe(false);
    // The edge's control point sits at its label (the smoothstep midpoint), screen (150,24).
    drag(canvas, { x: 150, y: 24 }, { x: 160, y: 60 });
    expect(controlDrags).toEqual([]);
    // Locked drags fall back to panning; restore the view so coordinates match again.
    handle.setViewport(originalViewport);

    expect(await toggleLock(handle)).toBe(true);
    drag(canvas, { x: 150, y: 24 }, { x: 160, y: 60 });
    expect(controlDrags).toContain("start");
    expect(controlDrags).toContain("move");
    expect(controlDrags).toContain("end");
    handle.destroy();
  });

  it("survives unrelated option updates from the host without unlocking", async () => {
    const { handle } = mountFlow();
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    const original = getContainer().querySelectorAll(".thoth-flow__controls button").length;

    expect(await toggleLock(handle)).toBe(false);
    // Host re-renders and forwards the whole option bag, as every wrapper does.
    handle.update({
      nodes: handle.getNodes(),
      panOnDrag: true,
      nodesDraggable: true,
      nodesConnectable: true,
      elementsSelectable: true,
      background: { color: "#eee", gap: 20, size: 1 },
      minZoom: 0.001,
    });
    await settle();

    // The button still shows the pressed (locked) state.
    const pressed = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed='true']");
    expect(pressed).toBeTruthy();
    expect(getContainer().querySelectorAll(".thoth-flow__controls button").length).toBe(original);

    // And the lock is still enforced.
    const state = (handle as FlowHandle).getNodes();
    const before = state[0]!.position;
    drag(canvas, { x: 30, y: 20 }, { x: 120, y: 70 });
    expect((handle.getNode("n0") as FlowNode).position).toEqual(before);
    handle.destroy();
  });

  it("does not emit graph changes while locked across all gesture kinds", async () => {
    const changes: unknown[] = [];
    const state = new HostState(makeNodes(5));
    const handle = mount(getContainer(), {
      nodes: state.nodes,
      edges: [],
      nodeTypes: nodeRenderers,
      edgeTypes: edgeRenderers,
      renderer: "canvas2d",
      fitView: false,
      controls: true,
      selectionMode: "props",
      onNodesChange: (c) => changes.push(...c),
      onEdgesChange: (c) => changes.push(...c),
    });
    state.handle = handle;
    await settle();
    const canvas = getContainer().querySelector("canvas")!;
    expect(await toggleLock(handle)).toBe(false);

    drag(canvas, { x: 30, y: 20 }, { x: 120, y: 70 });
    drag(canvas, { x: 300, y: 300 }, { x: 600, y: 500 });
    drag(canvas, { x: 20, y: 200 }, { x: 250, y: 400 }, { shiftKey: true });
    click(canvas, { x: 210, y: 20 });
    keyPress(canvas, "Backspace");
    expect(changes).toEqual([]);
    handle.destroy();
  });

  it("is cheap to toggle with hundreds of nodes", async () => {
    const state = new HostState(makeNodes(500));
    const handle = mount(getContainer(), {
      nodes: state.nodes,
      edges: [],
      nodeTypes: nodeRenderers,
      edgeTypes: edgeRenderers,
      renderer: "canvas2d",
      fitView: false,
      controls: true,
      ...state.callbacks(),
    });
    state.handle = handle;
    await settle();
    const button = getContainer().querySelector<HTMLButtonElement>(".thoth-flow__controls button[aria-pressed]")!;

    const times: number[] = [];
    for (let i = 0; i < 6; i++) {
      const started = performance.now();
      button.click();
      times.push(performance.now() - started);
    }
    // Toggling only swaps option flags; it must not walk the whole graph.
    expect(Math.max(...times)).toBeLessThan(25);
    expect(WIDTH).toBeGreaterThan(0);
    handle.destroy();
  });
});
