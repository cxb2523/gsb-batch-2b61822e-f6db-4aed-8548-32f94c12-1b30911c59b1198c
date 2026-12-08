---
"thoth-flow": patch
---

Make the controls-panel lock a single canvas-wide state. Locking now blocks every graph-changing gesture — node drags and resizes, edge control drags, connections, box and click selection and the Delete key — while panning and zooming keep working, and option updates from the host no longer clear the lock. The Canvas 2D fallback now preserves the viewport, selection and lock state, keeps exactly one visible drawing layer, and reports `onFallback` at most once and never after destroy. The MiniMap removes its event listeners on teardown so rapid lock/fallback toggling and repeated mount/destroy cycles no longer accumulate listeners, timers, canvases or retained heap.
