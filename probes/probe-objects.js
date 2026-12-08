'use strict';
// Probe 1: game object add/destroy vs per-frame update/draw consistency.
const h = require('./harness');
const { GameObject, DrawableGameObject } = h;

console.log('== Probe 1: object add/destroy vs frame consistency ==');

// --- 1a. Object added during Update must NOT be updated in the same frame,
//         and must be updated from the next frame on.
{
  const game = h.makeGame();
  const updates = { a: 0, b: 0 };
  const a = new GameObject();
  a.Update = () => {
    updates.a += 1;
    if (updates.a === 1) game.AddGameObject(b);
  };
  const b = new GameObject();
  b.Update = () => {
    updates.b += 1;
  };
  game.AddGameObject(a);
  game.StartGameLoop();
  h.pumpFrame(); // frame 1: a spawns b during its update
  h.check('added-during-frame not updated same frame', updates.b === 0);
  h.pumpFrame(); // frame 2
  h.check('added object updated next frame', updates.b === 1);
  h.pumpFrame();
  h.check('exactly one update per frame', updates.a === 3 && updates.b === 2);
  game.StopGameLoop();
}

// --- 1b. Object destroyed during Update must not be updated/drawn again,
//         and its FixedUpdate must not run later in the same frame.
{
  const game = h.makeGame();
  const counts = { aUpd: 0, bUpd: 0, bFixed: 0, bDraw: 0, bDestroy: 0 };
  const a = new GameObject();
  a.sortingOrder = 0;
  const b = new (class extends DrawableGameObject {})();
  b.sortingOrder = 1;
  a.Update = () => {
    counts.aUpd += 1;
    if (counts.aUpd === 1) game.DestroyGameObjectByRef(b); // destroy b mid-frame
  };
  b.Update = () => {
    counts.bUpd += 1;
  };
  b.FixedUpdate = () => {
    counts.bFixed += 1;
  };
  b.OnDraw = () => {
    counts.bDraw += 1;
  };
  b.Destroy = () => {
    counts.bDestroy += 1;
  };
  game.AddGameObject(a);
  game.AddGameObject(b);
  game.StartGameLoop();
  h.pumpFrame(); // frame 1: b updated (runs before a? no - sorted: a first), destroyed by a
  h.pumpFrame();
  h.pumpFrame();
  game.StopGameLoop();
  h.check('destroyed object not updated after destroy', counts.bUpd === 0);
  h.check(
    'destroyed object FixedUpdate skipped in same frame',
    counts.bFixed === 0
  );
  h.check('destroyed object never drawn', counts.bDraw === 0);
  h.check('destroy callback fired exactly once', counts.bDestroy === 1);
}

// --- 1c. Destroying the same object repeatedly triggers Destroy only once.
{
  const game = h.makeGame();
  let destroyCount = 0;
  const obj = new GameObject();
  obj.Destroy = () => {
    destroyCount += 1;
  };
  game.AddGameObject(obj);
  game.DestroyGameObjectByRef(obj);
  game.DestroyGameObjectByRef(obj);
  game.DestroyGameObjectById(obj.id);
  h.check('triple destroy -> single callback', destroyCount === 1);
  h.check('object removed from collection', game.gameObjects.length === 0);
}

// --- 1d. Re-entrant destroy from inside Destroy callback fires once.
{
  const game = h.makeGame();
  let destroyCount = 0;
  const obj = new GameObject();
  obj.Destroy = () => {
    destroyCount += 1;
    game.DestroyGameObjectByRef(obj); // re-entrant
  };
  game.AddGameObject(obj);
  game.DestroyGameObjectByRef(obj);
  h.check('re-entrant destroy -> single callback', destroyCount === 1);
}

// --- 1e. Destroy during 'draw' listener: object must not be drawn after.
{
  const game = h.makeGame();
  const drawn = [];
  const a = new (class extends DrawableGameObject {})();
  a.sortingOrder = 0;
  const b = new (class extends DrawableGameObject {})();
  b.sortingOrder = 1;
  a.OnDraw = () => drawn.push('a');
  b.OnDraw = () => drawn.push('b');
  game.AddGameObject(a);
  game.AddGameObject(b);
  game.on('draw', () => {
    if (game.gameObjects.includes(b)) game.DestroyGameObjectByRef(b);
  });
  game.StartGameLoop();
  h.pumpFrame();
  game.StopGameLoop();
  h.check(
    'object destroyed in draw listener not drawn',
    drawn.join(',') === 'a'
  );
}

// --- 1f. Stress: 300 frames of random add/destroy; collection stays
//         consistent (no duplicates, no destroyed leftovers, sorted).
{
  const game = h.makeGame();
  const live = new Set();
  let updatesThisFrame = 0;
  class Random extends GameObject {
    Update() {
      updatesThisFrame += 1;
      if (this.destroyed) throw new Error('updated after destroy!');
    }
  }
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  game.StartGameLoop();
  for (let frame = 0; frame < 300; frame++) {
    updatesThisFrame = 0;
    // random mutations before the frame
    for (let i = 0; i < 5; i++) {
      if (rand() < 0.5 || live.size === 0) {
        const o = new Random();
        o.sortingOrder = Math.floor(rand() * 5);
        game.AddGameObject(o);
        live.add(o);
      } else {
        const arr = [...live];
        const victim = arr[Math.floor(rand() * arr.length)];
        game.DestroyGameObjectByRef(victim);
        live.delete(victim);
      }
    }
    h.pumpFrame();
    h.check(
      `frame ${frame}: updates match live enabled count`,
      updatesThisFrame === live.size
    );
  }
  game.StopGameLoop();
  const ids = new Set(game.gameObjects.map(o => o.id));
  h.check('no duplicate entries', ids.size === game.gameObjects.length);
  h.check(
    'collection matches live set',
    game.gameObjects.length === live.size &&
      game.gameObjects.every(o => live.has(o))
  );
  h.check(
    'no destroyed leftovers',
    game.gameObjects.every(o => !o.destroyed)
  );
  const orders = game.gameObjects.map(o => o.sortingOrder);
  h.check(
    'draw order stays sorted',
    orders.every((v, i) => i === 0 || orders[i - 1] <= v)
  );
}

h.summary('probe-objects');
