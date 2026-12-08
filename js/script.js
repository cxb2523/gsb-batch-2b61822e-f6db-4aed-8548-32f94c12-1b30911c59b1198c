/*
 * Drive Mad — page glue with a single, deterministic lifecycle coordinator.
 *
 * This file is the canonical source for the inline glue inside index.html
 * (the two are kept logically identical). It owns every browser-level
 * transition that can desynchronise the simulation from the screen:
 *
 *   - tab/window backgrounding (visibilitychange)  -> app_pause / app_resume
 *   - window focus / blur                          -> set_game_focus + key cleanup
 *   - viewport resize / DPR / orientation         -> canvas + update_screen_size
 *   - fullscreen change                            -> same size pipeline (no fixed
 *                                                    500 ms race, no forced dpr=1)
 *   - switches that happen while the game is still loading -> desired state is
 *     remembered and replayed exactly once when the runtime/startup completes
 *   - held keys are tracked and released (synthetic keyup + focus reset) when
 *     the page loses focus or goes hidden, so input can never stay "stuck"
 *
 * The coordinator is edge-triggered with deduplication, coalesces size work to
 * one pass per frame plus a trailing reconcile, and never adds listeners or
 * timers per transition, so 30+ rapid cycles cannot leak listeners/heap or
 * degrade frame pacing.
 */

"use strict";

/* ------------------------------------------------------------------ */
/* Original feature flags / loading state                             */
/* ------------------------------------------------------------------ */
var pokiDebug = false;
var postRunDone = false;
var theDomLoaded = false;
var pokiInited = false;
var gameReadyToStart = false;
var requestedCanvas = false;
var adblocker = false;
var gameStarted = false;
var updatedScreenSize = false;
var startupTimeStr = "";
var loadProgressFrac = 0;
var fakeProgressPercentStart = 80 + Math.random() * 15;

window.addEventListener("DOMContentLoaded", domContentLoaded);
window.addEventListener("load", function () {
  console.log("Load event received");
  if (inIframe()) {
    document.addEventListener("click", function (ev) {
      var canvas = document.getElementById("canvas");
      if (canvas) {
        canvas.focus();
      }
    });
  }
});

function inIframe() {
  try {
    return window.self !== window.top;
  } catch (e) {
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* Lifecycle coordinator                                               */
/* ------------------------------------------------------------------ */
var DriveMadLifecycle = (function () {
  var LOG_LIMIT = 240;
  var TRAILING_SIZE_MS = 220;
  var FULLSCREEN_SETTLE_MS = 380;

  // Authoritative desired/applied state. `pauseApplied`/`focusApplied` are
  // null until the game runtime is ready and the first reconcile runs.
  var state = {
    installedAt: 0,
    runtimeReady: false,
    started: false,
    visible:
      typeof document !== "undefined" && document.visibilityState
        ? document.visibilityState !== "hidden"
        : true,
    focused: true, // the page boots as the active document; events correct this
    pauseApplied: null, // true = game told to freeze (background), false = running
    focusApplied: null, // true/false last value sent via set_game_focus
    sizeAppliedKey: "", // canvas backing/CSS signature currently on the element
    sizeSentKey: "", // signature last sent to update_screen_size
  };

  var totals = {
    hidden: 0,
    visible: 0,
    blur: 0,
    focus: 0,
    resize: 0,
    fullscreen: 0,
    orientation: 0,
    dprChange: 0,
    pauseCalls: 0,
    resumeCalls: 0,
    focusCalls: 0,
    sizeCalls: 0,
    keyDown: 0,
    keyUp: 0,
    keysCleared: 0,
    gameCallErrors: 0,
    listeners: 0,
  };

  var recentLog = [];
  var heldKeys = new Map(); // code -> { key, code, keyCode, location }
  var rafQueued = false;
  var trailingTimer = null;
  var fullscreenTimer = null;
  var watchdogTimer = null;
  var dprMql = null;
  var installed = false;

  function record(ev, detail) {
    try {
      recentLog.push({ t: Math.round(performance.now()), ev: ev, d: detail === undefined ? null : detail });
      if (recentLog.length > LOG_LIMIT) recentLog.splice(0, recentLog.length - LOG_LIMIT);
    } catch (e) {}
  }

  function on(target, type, fn, options) {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, fn, options || false);
    totals.listeners++;
  }

  /* ---- safe calls into the WASM game -------------------------------- */
  function gameCall(name, returnType, argTypes, args) {
    try {
      if (!state.runtimeReady || !state.started) return false;
      if (typeof Module === "undefined" || !Module || !Module.asm) return false;
      if (typeof Module.ccall !== "function") return false;
      Module.ccall(name, returnType || "v", argTypes || [], args || []);
      return true;
    } catch (err) {
      totals.gameCallErrors++;
      record("game-call-error", { name: name, error: String(err && err.message || err) });
      console.warn("[DriveMad] game call failed:", name, err);
      return false;
    }
  }

  /* ---- viewport / canvas sizing ------------------------------------- */
  function readViewport() {
    var iw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    var ih = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    var dpr = Math.max(1, window.devicePixelRatio || 1);
    return { iw: iw, ih: ih, dpr: dpr, dw: Math.round(iw * dpr), dh: Math.round(ih * dpr) };
  }

  // Synchronously make the canvas element (backing store + CSS box) match the
  // current window exactly. Same width/height ratio on both axes => no stretch.
  var lastCssSignature = "";
  function applyViewport(reason) {
    var v = readViewport();
    var canvas = document.getElementById("canvas");
    var border = document.getElementById("canvas_border");
    var gradient = document.getElementById("gradient");
    var webViewContent = document.getElementById("webview_content");
    var cssSig = v.iw + "x" + v.ih;

    if (canvas) {
      if (canvas.width !== v.dw) canvas.width = v.dw;
      if (canvas.height !== v.dh) canvas.height = v.dh;
      if (lastCssSignature !== cssSig || canvas.style.width !== v.iw + "px") {
        canvas.style.width = v.iw + "px";
        canvas.style.height = v.ih + "px";
        canvas.style.borderRadius = "0px";
        lastCssSignature = cssSig;
      }
    }
    if (border) border.style.marginTop = "0px";
    [gradient, webViewContent].forEach(function (el) {
      if (el) {
        el.style.left = "0px";
        el.style.width = v.iw + "px";
        el.style.height = v.ih + "px";
        el.style.borderRadius = "0px";
      }
    });

    state.sizeAppliedKey = v.dw + "x" + v.dh + "@" + v.dpr;
    record("viewport-apply", { reason: reason || "?", w: v.iw, h: v.ih, dpr: v.dpr });
    return v;
  }

  // Tell the C++ side the authoritative device-pixel size + DPR. Edge-deduped;
  // pass force=true for the startup / trailing reconciliation.
  function syncSize(force) {
    var v = readViewport();
    var key = v.dw + "x" + v.dh + "@" + v.dpr;
    if (!force && key === state.sizeSentKey) return true;
    var ok = gameCall(
      "update_screen_size",
      "v",
      ["number", "number", "number"],
      [v.dw, v.dh, v.dpr]
    );
    if (ok) {
      state.sizeSentKey = key;
      totals.sizeCalls++;
      updatedScreenSize = true;
    }
    return ok;
  }

  function scheduleSizeReconcile() {
    // One rAF-coalesced pass so a resize storm costs at most one extra sync/frame.
    if (!rafQueued) {
      rafQueued = true;
      var raf = window.requestAnimationFrame || function (cb) {
        return setTimeout(function () { cb(performance.now()); }, 16);
      };
      raf(function () {
        rafQueued = false;
        applyViewport("raf-reconcile");
        syncSize(false);
      });
    }
    // Trailing pass guarantees the final settled size is delivered even if the
    // last resize event raced a fullscreen/DPR transition. Timer is reused.
    if (trailingTimer !== null) clearTimeout(trailingTimer);
    trailingTimer = setTimeout(function () {
      trailingTimer = null;
      applyViewport("trailing-reconcile");
      syncSize(true);
    }, TRAILING_SIZE_MS);
  }

  function handleViewportChange(reason) {
    totals.resize++;
    // Apply + notify synchronously: the very next painted frame already uses
    // the new window dimensions and the engine has the new size.
    applyViewport(reason);
    syncSize(false);
    scheduleSizeReconcile();
  }

  function watchDpr() {
    try {
      var dpr = Math.max(1, window.devicePixelRatio || 1);
      var mql = window.matchMedia("(resolution: " + dpr + "dppx)");
      if (!mql || typeof mql.addListener !== "function") return;
      dprMql = mql;
      mql.addListener(function onDpr() {
        try { mql.removeListener(onDpr); } catch (e) {}
        totals.dprChange++;
        record("dpr-change", { dpr: window.devicePixelRatio });
        handleViewportChange("dpr");
        watchDpr();
      });
    } catch (e) {}
  }

  // Self-healing backstop. Some transitions deliver no DOM event at all (e.g.
  // a DPR-only change with an unchanged CSS viewport under emulation, or a
  // swallowed event during a rapid storm). A single long-lived interval compares
  // the authoritative document/window state with the applied state and repairs
  // any drift. Steady-state work is a handful of reads and edge-deduped calls.
  function startWatchdog() {
    if (watchdogTimer !== null) return;
    watchdogTimer = setInterval(function () {
      try {
        var v = readViewport();
        var key = v.dw + "x" + v.dh + "@" + v.dpr;
        if (key !== state.sizeAppliedKey) {
          record("watchdog-size-fix", { from: state.sizeAppliedKey, to: key });
          applyViewport("watchdog");
          syncSize(false);
        }
        var docVisible = document.visibilityState !== "hidden";
        if (docVisible !== state.visible) {
          record("watchdog-visibility-fix", { docVisible: docVisible });
          onVisibilityChange();
        }
        if (state.runtimeReady && state.started) {
          applyBackgroundPause(!state.visible, "watchdog");
          applyFocus(state.focused, "watchdog");
        }
      } catch (e) {
        totals.gameCallErrors++;
      }
    }, 300);
  }

  /* ---- pause / focus state machine ---------------------------------- */
  function applyBackgroundPause(background, reason) {
    if (!state.runtimeReady || !state.started) return false;
    if (state.pauseApplied === background) return false; // edge trigger only
    var name = background ? "app_pause" : "app_resume";
    var ok = gameCall(name);
    if (!ok) return false;
    state.pauseApplied = background;
    if (background) totals.pauseCalls++;
    else totals.resumeCalls++;
    record("pause-state", { background: background, reason: reason || "?" });
    return true;
  }

  function applyFocus(focused, reason) {
    if (!state.runtimeReady || !state.started) return false;
    if (state.focusApplied === focused) return false;
    var ok = gameCall("set_game_focus", "v", ["number"], [focused ? 1 : 0]);
    if (!ok) return false;
    state.focusApplied = focused;
    totals.focusCalls++;
    record("focus-state", { focused: focused, reason: reason || "?" });
    return true;
  }

  // Push the current desired state to the game. Called once at startup and as
  // a safety reconciliation after storms; all applies are edge-deduped.
  function reconcile(reason) {
    applyBackgroundPause(!state.visible, reason || "reconcile");
    applyFocus(state.focused, reason || "reconcile");
    applyViewport("reconcile");
    syncSize(true);
  }

  function scheduleReconcileTrailing() {
    if (fullscreenTimer !== null) clearTimeout(fullscreenTimer);
    fullscreenTimer = setTimeout(function () {
      fullscreenTimer = null;
      reconcile("trailing-reconcile");
    }, FULLSCREEN_SETTLE_MS);
  }

  /* ---- input safety -------------------------------------------------- */
  function keyCodeForCode(code) {
    var map = {
      KeyA: 65, KeyB: 66, KeyC: 67, KeyD: 68, KeyE: 69, KeyF: 70, KeyG: 71,
      KeyH: 72, KeyI: 73, KeyJ: 74, KeyK: 75, KeyL: 76, KeyM: 77, KeyN: 78,
      KeyO: 79, KeyP: 80, KeyQ: 81, KeyR: 82, KeyS: 83, KeyT: 84, KeyU: 85,
      KeyV: 86, KeyW: 87, KeyX: 88, KeyY: 89, KeyZ: 90,
      ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
      Space: 32, ShiftLeft: 16, ShiftRight: 16, ControlLeft: 17, ControlRight: 17,
      AltLeft: 18, AltRight: 18, Escape: 27, Enter: 13,
    };
    return map[code] || 0;
  }

  // A real keyup can be lost when focus/visibility changes mid-press. Re-dispatch
  // keyup on document so the emscripten SDL/GLFW key tables clear the key.
  function dispatchSyntheticKeyUp(k) {
    var ev;
    try {
      ev = new KeyboardEvent("keyup", {
        key: k.key || "",
        code: k.code || "",
        bubbles: true,
        cancelable: true,
        composed: true,
        location: k.location || 0,
      });
    } catch (e) {
      return;
    }
    var kc = k.keyCode || keyCodeForCode(k.code);
    try { Object.defineProperty(ev, "keyCode", { configurable: true, get: function () { return kc; } }); } catch (e) {}
    try { Object.defineProperty(ev, "which", { configurable: true, get: function () { return kc; } }); } catch (e) {}
    try {
      // Target document so both SDL (document bubble listener) and GLFW
      // (window capture listener) receive it.
      document.dispatchEvent(ev);
    } catch (e) {}
    var canvas = document.getElementById("canvas");
    if (canvas) {
      try { canvas.dispatchEvent(ev); } catch (e) {}
    }
  }

  function clearHeldKeys(reason) {
    if (heldKeys.size === 0) return;
    var keys = [];
    heldKeys.forEach(function (k) { keys.push(k); });
    heldKeys.clear();
    totals.keysCleared += keys.length;
    for (var i = 0; i < keys.length; i++) dispatchSyntheticKeyUp(keys[i]);
    record("keys-cleared", { reason: reason || "?", keys: keys.map(function (k) { return k.code; }) });
  }

  function trackKeyDown(e) {
    totals.keyDown++;
    if (e && e.code) {
      heldKeys.set(e.code, { key: e.key, code: e.code, keyCode: e.keyCode, location: e.location });
    }
  }
  function trackKeyUp(e) {
    totals.keyUp++;
    if (e && e.code) heldKeys.delete(e.code);
  }

  /* ---- DOM event handlers ------------------------------------------- */
  function onVisibilityChange() {
    var v = document.visibilityState || (document.hidden ? "hidden" : "visible");
    state.visible = v !== "hidden";
    if (state.visible) {
      totals.visible++;
      // Returning to the foreground: trust the focus API when the browser knows.
      if (typeof document.hasFocus === "function") {
        try { state.focused = !!document.hasFocus(); } catch (e) {}
      } else {
        state.focused = true;
      }
      applyFocus(state.focused, "visibility-visible");
      applyBackgroundPause(false, "visibility-visible");
      handleViewportChange("visibility-visible");
      scheduleReconcileTrailing();
    } else {
      totals.hidden++;
      state.focused = false;
      // Freeze the simulation synchronously in this event, before rAF stops.
      applyFocus(false, "visibility-hidden");
      applyBackgroundPause(true, "visibility-hidden");
      clearHeldKeys("visibility-hidden");
      scheduleReconcileTrailing();
    }
    record("visibilitychange", { state: v });
  }

  function onWindowBlur() {
    totals.blur++;
    state.focused = false;
    applyFocus(false, "window-blur");
    clearHeldKeys("window-blur");
    if (document.visibilityState === "hidden") {
      applyBackgroundPause(true, "blur-while-hidden");
    }
    record("window-blur", {});
  }

  function onWindowFocus() {
    totals.focus++;
    state.focused = true;
    applyFocus(true, "window-focus");
    if (document.visibilityState !== "hidden") {
      state.visible = true;
      applyBackgroundPause(false, "window-focus");
    }
    handleViewportChange("window-focus");
    record("window-focus", {});
  }

  function onFullscreenChange() {
    totals.fullscreen++;
    // The browser may still be animating the fullscreen transition; the size
    // pipeline is synchronous now and reconciles again on rAF + trailing timer.
    handleViewportChange("fullscreenchange");
    scheduleReconcileTrailing();
    record("fullscreenchange", {
      fs: !!(document.fullscreenElement || document.webkitFullscreenElement ||
        document.mozFullScreenElement || document.msFullscreenElement),
    });
  }

  function onOrientationChange() {
    totals.orientation++;
    handleViewportChange("orientationchange");
    setTimeout(function () { applyViewport("orientation-settled"); syncSize(true); }, 250);
  }

  /* ---- install / startup hooks -------------------------------------- */
  function install() {
    if (installed) return;
    installed = true;
    state.installedAt = Math.round(performance.now());

    // Capture-phase key tracking sees every key regardless of other listeners.
    on(window, "keydown", trackKeyDown, true);
    on(window, "keyup", trackKeyUp, true);

    on(document, "visibilitychange", onVisibilityChange, false);
    on(window, "blur", onWindowBlur, false);
    on(window, "focus", onWindowFocus, false);
    on(window, "resize", function () { handleViewportChange("resize"); }, false);
    on(window, "orientationchange", onOrientationChange, false);
    on(document, "fullscreenchange", onFullscreenChange, false);
    on(document, "webkitfullscreenchange", onFullscreenChange, false);
    on(document, "mozfullscreenchange", onFullscreenChange, false);
    on(document, "MSFullscreenChange", onFullscreenChange, false);

    if (window.visualViewport) {
      on(window.visualViewport, "resize", function () { handleViewportChange("visual-viewport"); }, false);
      on(window.visualViewport, "scroll", function () { /* scroll can change layout; re-check size */ handleViewportChange("visual-scroll"); }, false);
    }

    watchDpr();
    startWatchdog();

    // Size the canvas immediately at script execution (the element is already
    // parsed because this script sits after it in the document).
    applyViewport("install");
    record("coordinator-installed", {
      visible: state.visible,
      focused: state.focused,
      inner: window.innerWidth + "x" + window.innerHeight,
      dpr: window.devicePixelRatio,
    });
  }

  function onRuntimeReady() {
    state.runtimeReady = true;
    record("runtime-ready", {});
    // Runtime appeared before startGame in some boot paths; let startup reconcile.
    if (state.started) reconcile("runtime-ready");
  }

  function onGameStarted() {
    state.started = true;
    // Replay whatever the world looked like during loading (switches before
    // startup are remembered in `state`), then push the authoritative size.
    reconcile("game-started");
  }

  function setFocusExternal(f) {
    state.focused = !!f;
    applyFocus(!!f, "external-setGameFocus");
  }

  function snapshot() {
    return {
      version: 2,
      state: {
        installedAt: state.installedAt,
        runtimeReady: state.runtimeReady,
        started: state.started,
        visible: state.visible,
        focused: state.focused,
        pauseApplied: state.pauseApplied,
        focusApplied: state.focusApplied,
        sizeAppliedKey: state.sizeAppliedKey,
        sizeSentKey: state.sizeSentKey,
      },
      totals: Object.assign({}, totals, {
        heldKeys: heldKeys.size,
        rafQueued: rafQueued ? 1 : 0,
        trailingPending: trailingTimer !== null ? 1 : 0,
      }),
      log: recentLog.slice(-60),
    };
  }

  return {
    install: install,
    onRuntimeReady: onRuntimeReady,
    onGameStarted: onGameStarted,
    setFocusExternal: setFocusExternal,
    reconcile: function () { reconcile("manual"); },
    applyViewport: applyViewport,
    syncSize: syncSize,
    clearHeldKeys: clearHeldKeys,
    snapshot: snapshot,
    record: record,
  };
})();

// Stable observability hook used by the local QA suite (and available to any
// automation that wants to assert lifecycle convergence).
try {
  window.__driveMad = {
    snapshot: DriveMadLifecycle.snapshot,
    reconcile: DriveMadLifecycle.reconcile,
    clearHeldKeys: DriveMadLifecycle.clearHeldKeys,
  };
} catch (e) {}

/* ------------------------------------------------------------------ */
/* Loading / startup flow                                              */
/* ------------------------------------------------------------------ */
function updateLoadProgress() {
  var progressElement = document.getElementById("progress");
  if (progressElement) {
    progressElement.value = Math.round(loadProgressFrac * fakeProgressPercentStart);
    progressElement.max = 100;
  }
  if (loadProgressFrac >= 1) {
    console.log("Loading done");
    tryStartGame();
  }
}

function domContentLoaded() {
  initPokiSdk();
  console.log("DOM content loaded event received");
  var canvas = document.getElementById("canvas");
  if (canvas) canvas.addEventListener("contextmenu", stopContextMenu);
  // The coordinator already sized the canvas at eval; keep the legacy call.
  if (!postRunDone) {
    resizeCanvas(false);
  }
  theDomLoaded = true;
  tryStartGame();
}

function beginPointerDrag(e) {
  var canvas = document.getElementById("canvas");
  if (canvas && canvas.setPointerCapture) {
    try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
  }
}

function endPointerDrag(e) {
  var canvas = document.getElementById("canvas");
  if (canvas && canvas.releasePointerCapture) {
    try { canvas.releasePointerCapture(e.pointerId); } catch (err) {}
  }
}

// Legacy entry point retained for compatibility; focus is owned by the
// coordinator's event handlers and state machine.
function setGameFocus(f) {
  DriveMadLifecycle.setFocusExternal(f);
}

function canBeGameGuid(str) {
  return str && str.match("([A-F]|[0-9]){16}");
}

function getMeta(metaName) {
  var metas = document.getElementsByTagName("meta");
  for (var i = 0; i < metas.length; i++) {
    if (metas[i].getAttribute("name") === metaName) {
      return metas[i].getAttribute("content");
    }
  }
  return "";
}

function getCSSRgb(color) {
  return `rgb(${Math.round(color[0])}, ${Math.round(color[1])}, ${Math.round(color[2])})`;
}
var lastGradientStyleStr = "";
var lastDeepLinkLoadFraction = 0;

function getGradientStr(frac) {
  var fromColor = [frac * 0x70, frac * 0xe1, frac * 0xfd];
  var toColor = [frac * 0x00, frac * 0xa2, frac * 0xff];
  return `linear-gradient(135deg, ${getCSSRgb(fromColor)}, ${getCSSRgb(toColor)})`;
}

function hideOverlayGradient() {
  var gradient = document.getElementById("gradient");
  if (gradient) gradient.style.display = "none";
}
var showedStartGameError = false;

function setPokiInited() {
  pokiInited = true;
}

function initPokiSdk() {
  setPokiInited();
}

function hideOverlay() {
  var playContent = document.getElementById("play_content");
  if (playContent) playContent.style.display = "none";
  hideOverlayGradient();
}

var lifecycleListenersBound = false;

function startGame() {
  try {
    console.log("Registering lifecycle listeners");
    if (!lifecycleListenersBound) {
      lifecycleListenersBound = true;
      window.addEventListener("beforeunload", function () {
        try { Module.ccall("app_terminate_if_necessary", "v"); } catch (e) {}
      });
      window.addEventListener("unload", function () {
        try { Module.ccall("app_terminate_if_necessary", "v"); } catch (e) {}
      });
      // visibilitychange / focus / blur / resize / fullscreen are all owned by
      // DriveMadLifecycle, which was installed at script evaluation.
    }
    console.log("Confirming accept in app");
    try {
      Module.ccall("user_accepted_and_clicked", "v");
      Module.ccall(
        "set_is_mobile",
        "v",
        ["number"],
        [matchMedia("(pointer:coarse)").matches ? 1 : 0]
      );
    } catch (err4) {}
    gameStarted = true;
    DriveMadLifecycle.onGameStarted();
    if (!updatedScreenSize) {
      resizeCanvas(true);
    }
  } catch (err) {
    if (!showedStartGameError) {
      var foundModuleAsm = false;
      var additionalInfo = "";
      try {
        if (Module["asm"]) foundModuleAsm = true;
      } catch (err2) {}
      if (!foundModuleAsm) additionalInfo += "Could not find Module.asm";
      console.log(
        `Error when starting game. Try to reload the page. Error message: ${err}. ${additionalInfo}`
      );
      showedStartGameError = true;
    }
  }
}
var pokiStopped = true;

function pokiEnsureStop() {
  if (!pokiStopped) {
    pokiStopped = true;
  }
}

function pokiEnsureStart() {
  if (pokiStopped) {
    pokiStopped = false;
  }
}
var startGameAttempts = 0;
var tryStartGameTimeout = null;

function tryStartGame() {
  console.log("tryStartGame()", gameReadyToStart);
  if (gameReadyToStart) {
    return;
  }
  if (!postRunDone || !theDomLoaded || !pokiInited) {
    startGameAttempts++;
    if (tryStartGameTimeout != null) {
      clearTimeout(tryStartGameTimeout);
    }
    // Keep retrying for the whole page lifetime with a capped backoff. The old
    // hard stop after 20 attempts could leave the game stuck on the loader when
    // the machine is slow or assets are still decoding.
    var delay = Math.min(1000, startGameAttempts * 100);
    tryStartGameTimeout = setTimeout(tryStartGame, delay);
    console.log("Not ready to start game yet... attempt", startGameAttempts);
    return;
  }
  gameReadyToStart = true;
  if (tryStartGameTimeout != null) {
    clearTimeout(tryStartGameTimeout);
    tryStartGameTimeout = null;
  }
  console.log("Starting game");
  startGame();
}

function simpleLogC(str) {
  if (postRunDone) {
    Module.ccall("log_simple", "v", ["string"], [str]);
  } else {
    console.log(str);
  }
}

function appErrorC(code, str) {
  if (postRunDone) {
    Module.ccall("app_error", "v", ["number", "string"], [code, str]);
  } else {
    console.error(str, code);
  }
}

function simpleAppErrorC(str) {
  appErrorC(1, str);
}

function parseUrlArgument(name) {
  var result = "";
  var str = window.location.search;
  if (str.length > 0 && str[0] == "?") {
    var arr = str.substr(1).split("&");
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].startsWith(name + "=")) {
        result = arr[i].substr(name.length + 1);
        break;
      }
    }
  }
  return result;
}

function parseUrlArgumentInt(name) {
  var str = parseUrlArgument(name);
  var parsed = parseInt(str);
  if (isNaN(parsed)) {
    return 0;
  } else {
    return parsed;
  }
}

/*
 * Canvas sizing entry point. The coordinator performs the real work
 * synchronously; `informC` additionally pushes the size into the WASM side.
 */
function resizeCanvas(informC) {
  var v = DriveMadLifecycle.applyViewport(informC ? "resizeCanvas-inform" : "resizeCanvas");
  if (informC) {
    DriveMadLifecycle.syncSize(true);
  }
  return v;
}

function stopContextMenu(event) {
  event.preventDefault();
  return false;
}

/* ------------------------------------------------------------------ */
/* Emscripten Module configuration                                     */
/* ------------------------------------------------------------------ */
var Module = {
  locateFile: function (path, prefix) {
    if (prefix == "") {
      return "" + path;
    }
    return prefix + path;
  },
  preRun: [
    function () {
      console.log("preRun() called");
    },
  ],
  postRun: [
    function () {
      console.log("postRun() called");

      // The coordinator already registered resize / fullscreen / visibility /
      // focus listeners at script evaluation; here we only wire the game's
      // custom key bridge and mark the runtime ready.
      console.log("Registering keydown listener");
      window.addEventListener("keydown", function (e) {
        try {
          ccall("keydown_browser", "v", ["string"], [e.key]);
        } catch (err) {
          console.warn("[DriveMad] keydown_browser failed:", err);
        }
      });

      postRunDone = true;
      DriveMadLifecycle.onRuntimeReady();
      if (theDomLoaded) {
        resizeCanvas(true);
      }
      // Startup may now proceed immediately instead of waiting for a retry.
      tryStartGame();
    },
  ],
  print: (function () {
    return function (text) {
      if (arguments.length > 1)
        text = Array.prototype.slice.call(arguments).join(" ");
      console.log(text);
    };
  })(),
  printErr: function (text) {
    if (arguments.length > 1)
      text = Array.prototype.slice.call(arguments).join(" ");
    console.error(text);
  },
  canvas: (function () {
    var canvas = document.getElementById("canvas");
    canvas.addEventListener(
      "webglcontextlost",
      function (e) {
        DriveMadLifecycle.record("webgl-context-lost", {});
        console.error("WebGL context lost. You will need to reload the page.");
        try { alert("WebGL context lost. You will need to reload the page."); } catch (err) {}
        e.preventDefault();
      },
      false
    );
    requestedCanvas = true;
    return canvas;
  })(),
  setStatus: function (text) {
    if (!Module.setStatus.last)
      Module.setStatus.last = {
        time: Date.now(),
        text: "",
      };
    if (text === Module.setStatus.last.text) return;
    var m = text.match(/([^(]+)\((\d+(\.\d+)?)\/(\d+)\)/);
    var now = Date.now();
    if (m && now - Module.setStatus.last.time < 30) return;
    Module.setStatus.last.time = now;
    Module.setStatus.last.text = text;
    if (m) {
      loadProgressFrac = parseInt(m[2]) / parseInt(m[4]);
    } else {
      loadProgressFrac = 1;
    }
    updateLoadProgress();
  },
  totalDependencies: 0,
  monitorRunDependencies: function (left) {
    this.totalDependencies = Math.max(this.totalDependencies, left);
  },
};

/* ------------------------------------------------------------------ */
/* Web view / modal / ad / platform bridges used by the WASM build     */
/* (kept identical in behaviour to the original glue)                  */
/* ------------------------------------------------------------------ */
var notifications = [];
var webViewIframe = null;
var storedScripts = [];
var webviewDomLoaded = false;
async function isUrlFound(url) {
  try {
    var response = await fetch(url, {
      method: "HEAD",
      cache: "no-cache",
    });
    return response.status === 200;
  } catch (error) {
    return false;
  }
}

function checkHintFileExist(src, li) {
  isUrlFound(src).then(function (found) {
    if (found) {
      Module.ccall("hint_file_exists", "v", ["number"], [li]);
    }
  });
}

function postStored() {
  for (var i = 0; i < storedScripts.length; i++) {
    webViewIframe.contentWindow.postMessage("eval:" + storedScripts[i], "*");
  }
  storedScripts = [];
}

function onWebviewDomContentLoaded() {
  webviewDomLoaded = true;
  postStored();
}

function webViewPostMessage(message) {
  Module.ccall("app_webview_message", "v", ["string"], [message]);
}

function webViewError(type, message) {
  webViewPostMessage(`error|${type}|${message}`);
}

function webViewClose() {
  try {
    var content = document.getElementById("webview_content");
    content.style.display = "none";
    if (content.contains(webViewIframe)) {
      webviewDomLoaded = false;
      webViewIframe.contentWindow.removeEventListener(
        "DOMContentLoaded",
        onWebviewDomContentLoaded
      );
      content.removeChild(webViewIframe);
    }
    setTimeout(function () {
      DriveMadLifecycle.setFocusExternal(true);
    }, 100);
  } catch (err) {
    webViewError("unknown", err);
  }
}

function webViewOpen(path) {
  try {
    var arr = readLocalFile(path);
    var html = new TextDecoder("utf-8").decode(arr);
    if (webViewIframe == null) {
      window.onmessage = function (e) {
        webViewPostMessage(e.data);
      };
    }
    html = html.replace("common.js", `webapp/view_common.js`);
    html = html.replace("common.css", `webapp/view_common.css`);
    var content = document.getElementById("webview_content");
    content.style.display = "block";
    webViewIframe = document.createElement("iframe");
    webViewIframe.classList.add("webview");
    webViewIframe.allowtransparency = true;
    content.appendChild(webViewIframe);
    webViewIframe.contentWindow.document.open();
    webviewDomLoaded = false;
    webViewIframe.contentWindow.addEventListener(
      "DOMContentLoaded",
      onWebviewDomContentLoaded
    );
    webViewIframe.contentWindow.document.write(html);
    webViewIframe.contentWindow.document.close();
  } catch (err) {
    webViewError("unknown", err);
  }
}

function webViewExecuteJS(jsString) {
  try {
    if (!webviewDomLoaded) {
      storedScripts.push(jsString);
    } else {
      webViewIframe.contentWindow.postMessage("eval:" + jsString, "*");
    }
  } catch (err) {
    webViewError("unknown", err);
  }
}

function getHostname() {
  var hostname = window.location.hostname.split(":")[0];
  var lengthBytes = lengthBytesUTF8(hostname) + 1;
  var stringOnWasmHeap = _malloc(lengthBytes);
  stringToUTF8(hostname, stringOnWasmHeap, lengthBytes);
  return stringOnWasmHeap;
}

function parseUrlArgumentString(name) {
  var str = parseUrlArgument(name);
  var lengthBytes = lengthBytesUTF8(str) + 1;
  var stringOnWasmHeap = _malloc(lengthBytes);
  stringToUTF8(str, stringOnWasmHeap, lengthBytes);
  return stringOnWasmHeap;
}

function writeLocalFile(buffer, pathDevice) {
  var arr = new Uint8Array(buffer);
  var stream = FS.open(pathDevice, "w");
  FS.write(stream, arr, 0, arr.length, 0);
  FS.close(stream);
}

function readLocalFile(path) {
  var stream = FS.open(path, "r");
  FS.llseek(stream, 0, 2);
  var fileSize = stream.position;
  FS.llseek(stream, 0, 0);
  var buf = new Uint8Array(fileSize);
  FS.read(stream, buf, 0, fileSize, 0);
  FS.close(stream);
  return buf;
}

function resizeModal(modal, modalContent, maxWidth) {
  var iw = window.innerWidth;
  var ih = window.innerHeight;
  var top = Math.min(0.15 * ih, 100);
  var w = Math.min(iw, maxWidth);
  modal.style.display = "block";
  modalContent.style.width = w + "px";
  modal.style.paddingTop = top + "px";
  return w;
}

function fetchUrl(url, id, useToken) {}

function adInit() {
  setTimeout(function () {
    try { Module.ccall("ad_on_inited", "v"); } catch (e) {}
  }, 100);
}

function firebasePause() {}

function firebaseResume() {}

function adInterstitialLoad() {
  setTimeout(
    function () {
      try { Module.ccall("ad_interstitial_on_loaded", "v", ["number"], [1]); } catch (e) {}
    },
    100
  );
}

function adInterstitialShow() {
  try { Module.ccall("ad_interstitial_on_showed", "v", ["number"], [1]); } catch (e) {}
}

function adRewardedLoad() {
  setTimeout(
    function () {
      try { Module.ccall("ad_rewarded_on_loaded", "v", ["number"], [1]); } catch (e) {}
    },
    100
  );
}

function adRewardedShow() {
  pokiEnsureStop();
  try {
    Module.ccall("ad_rewarded_on_reward", "v");
    Module.ccall("ad_rewarded_on_showed", "v", ["number"], [true]);
  } catch (e) {}
}

function firebaseDeinit() {}

function currentTimeSecondsRound() {
  return Math.round(Date.now() / 1000);
}

/*
 * Defensive no-op bridges for platform hooks referenced by the WASM runtime's
 * ASM_CONSTS table but absent from this trimmed snapshot. They prevent a
 * ReferenceError from propagating into WASM if a store/share/deep-link feature
 * is exercised.
 */
function downloadFileInBrowser() {
  DriveMadLifecycle.record("bridge-missing", { fn: "downloadFileInBrowser" });
}
function showShareFileModal() {
  DriveMadLifecycle.record("bridge-missing", { fn: "showShareFileModal" });
}
function showStoreLinkModal() {
  DriveMadLifecycle.record("bridge-missing", { fn: "showStoreLinkModal" });
}
function setDeepLinkLoadingFraction() {}
function firebaseSignout() {}

/* Install the coordinator as early as the script allows. */
DriveMadLifecycle.install();
