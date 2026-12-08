'use strict';
// Probe 3: game loop start/stop stability - no stacked loops,
// no time jumps, no listener accumulation.
const h = require('./harness');
const { GameObject } = h;

console.log('== Probe 3: game loop start/stop ==');

// --- 3a. Double StartGameLoop must not stack loops.
{
  const game = h.makeGame();
  let updates = 0;
  const o = new GameObject();
  o.Update = () => (updates += 1);
  game.AddGameObject(o);
  game.StartGameLoop();
  game.StartGameLoop();
  game.StartGameLoop();
  h.check('single pending frame', h.pendingRafCount() === 1);
  h.pumpFrame();
  h.pumpFrame();
  h.check('one update per frame', updates === 2);
  game.StopGameLoop();
  h.check('no frames after stop', h.pendingRafCount() === 0);
  const before = updates;
  h.pumpFrame();
  h.check('no updates after stop', updates === before);
}

// --- 3b. Immediate stop after start really stops.
{
  const game = h.makeGame();
  let updates = 0;
  const o = new GameObject();
  o.Update = () => (updates += 1);
  game.AddGameObject(o);
  game.StartGameLoop();
  game.StopGameLoop();
  h.pumpFrame();
  h.pumpFrame();
  h.check('immediate stop works', updates === 0);
}

// --- 3c. Restart must not cause a deltaTime time jump.
{
  const game = h.makeGame();
  const deltas = [];
  const o = new GameObject();
  o.Update = e => deltas.push(e.unscaledDeltaTime);
  game.AddGameObject(o);
  game.StartGameLoop();
  h.pumpFrame(16);
  h.pumpFrame(16);
  game.StopGameLoop();
  // simulate a long pause (5 seconds of wall time)
  h.pumpFrame(5000);
  game.StartGameLoop();
  h.pumpFrame(16); // first frame after restart
  h.pumpFrame(16);
  game.StopGameLoop();
  h.check(
    'no time jump after restart',
    deltas.every(d => d <= 0.05),
    deltas
  );
  h.check('frames ran', deltas.length === 4);
}

// --- 3d. Many start/stop cycles: still exactly one loop.
{
  const game = h.makeGame();
  let updates = 0;
  const o = new GameObject();
  o.Update = () => (updates += 1);
  game.AddGameObject(o);
  for (let i = 0; i < 100; i++) {
    game.StartGameLoop();
    h.pumpFrame();
    game.StopGameLoop();
  }
  h.check('100 cycles -> 100 updates', updates === 100);
  game.StartGameLoop();
  h.check('still single loop', h.pendingRafCount() === 1);
  h.pumpFrame();
  h.check('still one update per frame', updates === 101);
  game.StopGameLoop();
}

// --- 3e. Stop when already stopped is a no-op.
{
  const game = h.makeGame();
  game.StopGameLoop();
  game.StopGameLoop();
  h.check('stop-when-stopped ok', h.pendingRafCount() === 0);
}

// --- 3e2. Stop+start from inside a frame must not stack loops.
{
  const game = h.makeGame();
  let updates = 0;
  const o = new GameObject();
  o.Update = () => {
    updates += 1;
    if (updates === 1) {
      game.StopGameLoop();
      game.StartGameLoop();
    }
  };
  game.AddGameObject(o);
  game.StartGameLoop();
  for (let i = 0; i < 5; i++) h.pumpFrame();
  h.check('restart-in-frame single loop', h.pendingRafCount() === 1);
  h.check('restart-in-frame one update/frame', updates === 5);
  game.StopGameLoop();
}

// --- 3f/3g. Async checks.
async function main() {
  // --- 3f. Repeated LoadGameAndStart must not accumulate listeners.
  {
    const game = h.makeGame();
    h.resetImages();
    const listenersBefore = game['_signals'].listeners.length;
    for (let i = 0; i < 20; i++) {
      const p = game.LoadGameAndStart();
      // empty resource set resolves immediately; stop the loop after
      const done = p.then(() => game.StopGameLoop());
      // eslint-disable-next-line no-await-in-loop
      await new Promise(r => setTimeout(r, 2));
      // eslint-disable-next-line no-await-in-loop
      await done;
    }
    const listenersAfter = game['_signals'].listeners.length;
    h.check(
      'no listener accumulation',
      listenersAfter - listenersBefore <= 0
    );
  }

  // --- 3g. Signals: once listeners fire once; emit-during-emit safe.
  {
    const game = h.makeGame();
    let onceCount = 0;
    game.once('ping', () => (onceCount += 1));
    game.emit('ping', { game });
    game.emit('ping', { game });
    h.check('once fires once', onceCount === 1);
    let order = [];
    game.on('chain', () => {
      order.push('first');
      game.emit('chain2', { game });
    });
    game.on('chain2', () => order.push('second'));
    game.emit('chain', { game });
    h.check('nested emit order', order.join(',') === 'first,second');
    // listener added during emit must not fire in the same emit
    order = [];
    game.on('late', () => {
      order.push('a');
      game.on('late', () => order.push('b'));
    });
    game.emit('late', { game });
    h.check('late listener not fired same emit', order.join(',') === 'a');
  }

  h.summary('probe-loop');
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
