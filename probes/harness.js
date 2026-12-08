'use strict';
// Minimal browser-environment stub so the compiled JSGL library can run
// under plain Node.js for behavioral probing.

const imageRequests = []; // every FakeImage ever created (in order)

class FakeImage {
  constructor() {
    this._listeners = {};
    this._src = undefined;
    imageRequests.push(this);
  }
  addEventListener(type, cb) {
    (this._listeners[type] = this._listeners[type] || []).push(cb);
  }
  removeEventListener(type, cb) {
    const arr = this._listeners[type] || [];
    const i = arr.indexOf(cb);
    if (i !== -1) arr.splice(i, 1);
  }
  set src(value) {
    this._src = value;
  }
  get src() {
    return this._src;
  }
  fire(type) {
    (this._listeners[type] || []).slice().forEach(cb => cb());
  }
}

function makeCtx() {
  const noop = () => {};
  return {
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    fillStyle: '#000',
    strokeStyle: '#000',
    font: '10px sans-serif',
    globalAlpha: 1,
    lineWidth: 1,
    shadowBlur: 0,
    shadowColor: '#000',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    drawImage: noop,
    save: noop,
    restore: noop,
    translate: noop,
    rotate: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    fill: noop,
    stroke: noop,
    fillText: noop,
    strokeText: noop,
    measureText: () => ({ width: 0 }),
  };
}

class FakeCanvas {
  constructor() {
    this.width = 300;
    this.height = 150;
    this.style = {};
    this.parentElement = { clientWidth: 800, clientHeight: 600 };
    this._ctx = makeCtx();
  }
  getContext() {
    return this._ctx;
  }
  addEventListener() {}
  removeEventListener() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this.width, height: this.height };
  }
}

// requestAnimationFrame queue fully controlled by the probe.
let rafQueue = [];
let rafNextId = 1;
let rafNow = 0;

const windowListeners = {};
const documentListeners = {};

global.window = {
  requestAnimationFrame(cb) {
    const id = rafNextId++;
    rafQueue.push({ id, cb });
    return id;
  },
  cancelAnimationFrame(id) {
    rafQueue = rafQueue.filter(entry => entry.id !== id);
  },
  addEventListener(type, cb) {
    (windowListeners[type] = windowListeners[type] || []).push(cb);
  },
  removeEventListener() {},
};

global.document = {
  hasFocus: () => true,
  addEventListener(type, cb) {
    (documentListeners[type] = documentListeners[type] || []).push(cb);
  },
  removeEventListener() {},
  createElement: () => ({ type: '', src: '' }),
};

global.Image = FakeImage;
global.HTMLCanvasElement = FakeCanvas;
global.Audio = class {
  constructor() {
    this.children = [];
  }
  appendChild(c) {
    this.children.push(c);
  }
  play() {
    return Promise.resolve();
  }
};
// Game.ts references bare requestAnimationFrame? It uses window.* — but be safe.
global.requestAnimationFrame = global.window.requestAnimationFrame;
global.cancelAnimationFrame = global.window.cancelAnimationFrame;

const { Game } = require('../.probe-build/Game.js');
const { GameObject } = require('../.probe-build/gameobjects/GameObject.js');
const {
  DrawableGameObject,
} = require('../.probe-build/gameobjects/DrawableGameObject.js');
const { Vector2 } = require('../.probe-build/structs/Vector2.js');

function makeGame(settings = {}) {
  return new Game({
    canvas: new FakeCanvas(),
    grid: new Vector2(4, 3),
    autoResize: false,
    ...settings,
  });
}

// Advance the simulated clock and run every queued animation frame once.
function pumpFrame(stepMs = 16) {
  rafNow += stepMs;
  const due = rafQueue;
  rafQueue = [];
  for (const entry of due) entry.cb(rafNow);
}

function pendingRafCount() {
  return rafQueue.length;
}

function resetImages() {
  imageRequests.length = 0;
}

let failures = 0;
function check(label, condition) {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}`);
  }
}

function summary(name) {
  if (failures === 0) {
    console.log(`[${name}] all checks passed`);
  } else {
    console.error(`[${name}] ${failures} check(s) FAILED`);
    process.exitCode = 1;
  }
}

module.exports = {
  Game,
  GameObject,
  DrawableGameObject,
  Vector2,
  FakeImage,
  makeGame,
  pumpFrame,
  pendingRafCount,
  imageRequests,
  resetImages,
  check,
  summary,
  getRafNow: () => rafNow,
};
