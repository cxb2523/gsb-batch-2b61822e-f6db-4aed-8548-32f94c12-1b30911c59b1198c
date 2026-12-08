'use strict';
// Probe 4: long-run stability - memory and collection sizes must
// not grow without bound under churn. Run with: node --expose-gc
const h = require('./harness');
const { GameObject } = h;

console.log('== Probe 4: long-run stability ==');

if (typeof global.gc !== 'function') {
  console.error('requires --expose-gc');
  process.exit(1);
}

const game = h.makeGame();
let updates = 0;
class Churn extends GameObject {
  Update() {
    updates += 1;
  }
}

game.StartGameLoop();

// Phase 1: 2000 frames of add/destroy churn.
for (let frame = 0; frame < 2000; frame++) {
  for (let i = 0; i < 3; i++) {
    const o = new Churn();
    game.AddGameObject(o);
  }
  // destroy all but one to keep a small live set
  while (game.gameObjects.length > 1) {
    game.DestroyGameObjectByIndex(game.gameObjects.length - 1);
  }
  h.pumpFrame();
}
game.StopGameLoop();
h.check('frames ran', updates > 0);
h.check('collection bounded', game.gameObjects.length === 1);
h.check(
  'no destroyed leftovers',
  game.gameObjects.every(o => !o.destroyed)
);

// Phase 2: 500 resource load cycles (register -> complete -> re-register).
h.resetImages();
let loadSignals = 0;
game.on('loadAllResources', () => (loadSignals += 1));
for (let i = 0; i < 500; i++) {
  game.LoadResource('image', 'cyclic', 'cyclic.png');
  const reqs = h.imageRequests.filter(im => im.src === 'cyclic.png');
  reqs[reqs.length - 1].fire('load');
  // force re-registration next cycle by replacing the entry
  game.resources.delete('cyclic');
}
h.check('one signal per cycle', loadSignals === 500);
h.check('resource map bounded', game.resources.size <= 1);

// Phase 3: heap must not grow unboundedly.
global.gc();
const heapBefore = process.memoryUsage().heapUsed;
for (let frame = 0; frame < 2000; frame++) {
  for (let i = 0; i < 3; i++) game.AddGameObject(new Churn());
  while (game.gameObjects.length > 1) {
    game.DestroyGameObjectByIndex(game.gameObjects.length - 1);
  }
  game.LoadResource('image', 'm', 'm.png');
  const reqs = h.imageRequests.filter(im => im.src === 'm.png');
  reqs[reqs.length - 1].fire('load');
  game.resources.delete('m');
  h.pumpFrame();
}
global.gc();
const heapAfter = process.memoryUsage().heapUsed;
const growth = heapAfter - heapBefore;
console.log(
  `  heap: ${(heapBefore / 1e6).toFixed(1)}MB -> ${(heapAfter / 1e6).toFixed(1)}MB (growth ${(growth / 1e6).toFixed(2)}MB)`
);
h.check('heap growth < 8MB', growth < 8 * 1024 * 1024);
h.check('collection still bounded', game.gameObjects.length === 1);
h.check(
  'listeners bounded',
  game['_signals'].listeners.length <= 2
);

h.summary('probe-stability');
