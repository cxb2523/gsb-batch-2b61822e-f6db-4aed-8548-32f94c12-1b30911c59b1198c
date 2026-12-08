---
title: 'Controls: zoom, fit view and lock buttons'
sidebar:
  label: Controls
description: Zoom in, zoom out, fit view and lock buttons in a corner. Off by default.
---

The controls panel is the counterpart of XY Flow's `<Controls>`: a small column of buttons to zoom in, zoom out, fit the view, and lock the canvas. It is **off by default**. Turn it on with the `controls` option, the same way as the [minimap](/concepts/minimap/):

```tsx
<ThothFlow controls {...props} />              // React and Svelte
<ThothFlow controls v-bind="props" />          // Vue
flow.controls = true                           // <thoth-flow>
mount(container, { controls: true, ...rest })  // plain JavaScript
```

```ts
controls: {
  position: 'top-right',
  orientation: 'horizontal',
  showInteractive: false,
  fitViewOptions: { padding: 0.2 },
}
```

| Option | Default | |
| --- | --- | --- |
| `position` | `"bottom-left"` | `"top-left"`, `"top-right"`, `"bottom-left"` or `"bottom-right"` |
| `orientation` | `"vertical"` | or `"horizontal"` |
| `showZoom` | `true` | Zoom in and zoom out buttons |
| `showFitView` | `true` | Fit view button |
| `showInteractive` | `true` | Lock button |
| `fitViewOptions` | | Passed to `fitView` |
| `backgroundColor` / `color` | white / slate | Button background and icon colour |
| `ariaLabel` | `"Controls"` | Accessible name of the toolbar |

The lock button makes the whole canvas read-only: it switches off node dragging and resizing, edge control-point drags, connecting, box and click selection and the Delete key together, and reports the new state through `onInteractiveChange(interactive)`. Panning and zooming stay available. The lock is held inside the canvas, so forwarding the rest of your options on a host re-render never unlocks it; only the button (or another press of it) changes the state, and unlocking restores every interaction. The same lock state is carried through a GPU-to-Canvas-2D fallback.

The panel is plain HTML buttons above the canvas. It draws nothing on the canvas and does no work per frame.

For other buttons, put your own elements in the canvas's screen-space overlay (children of `<ThothFlow>`, or `handle.overlay`) and call the [instance](/reference/api/#instance) methods.
