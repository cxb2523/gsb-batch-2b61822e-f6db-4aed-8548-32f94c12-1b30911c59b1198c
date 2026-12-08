'use strict';
// Probe 2: resource loading - no duplicate requests, single completion
// signal, all resources ready when it fires, failures converge.
const h = require('./harness');

console.log('== Probe 2: resource loading ==');

function requestsFor(path) {
  return h.imageRequests.filter(img => img.src === path).length;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  // --- 2a. Registering the same resource repeatedly must not
  //         trigger duplicate requests.
  {
    const game = h.makeGame();
    h.resetImages();
    game.LoadResource('image', 'hero', 'hero.png');
    game.LoadResource('image', 'hero', 'hero.png');
    game.LoadResource('image', 'hero', 'hero.png');
    game.LoadAllResources();
    game.LoadAllResources();
    h.check('single request for uid', requestsFor('hero.png') === 1);
    h.imageRequests[0].fire('load');
    h.check('resource loaded', game.GetResource('hero').loaded === true);
    game.LoadResource('image', 'hero', 'hero.png');
    h.check('no re-request after load', requestsFor('hero.png') === 1);
  }

  // --- 2b. loadAllResources fires exactly once, and only after ALL
  //         registered resources are available.
  {
    const game = h.makeGame();
    h.resetImages();
    let signals = 0;
    let allReadyAtSignal = false;
    game.on('loadAllResources', () => {
      signals += 1;
      allReadyAtSignal =
        game.GetResource('A').loaded && game.GetResource('B').loaded;
    });
    game.LoadResource('image', 'A', 'a.png');
    game.LoadResource('image', 'B', 'b.png');
    game.LoadAllResources(); // re-entrant call while in flight
    h.check('no signal before ready', signals === 0);
    h.check('one request per resource', h.imageRequests.length === 2);
    h.imageRequests[0].fire('load'); // a done, b pending
    h.check('no premature signal', signals === 0);
    h.imageRequests[1].fire('load');
    h.check('signal fired once', signals === 1);
    h.check('all ready when signaled', allReadyAtSignal);
    h.check('GetImage returns image', game.GetImage('A') !== undefined);
    game.LoadAllResources();
    h.check('no duplicate signal', signals === 1);
  }

  // --- 2c. Empty resource set signals once.
  {
    const game = h.makeGame();
    let signals = 0;
    game.on('loadAllResources', () => (signals += 1));
    game.LoadAllResources();
    h.check('empty set signals once', signals === 1);
    game.LoadAllResources();
    h.check('empty set still once', signals === 1);
  }

  // --- 2d. Failure: retries are bounded, then `loadResourcesFailed`
  //         fires once and LoadGameAndStart rejects (no infinite hang).
  {
    const game = h.makeGame();
    h.resetImages();
    let failedSignals = 0;
    game.on('loadResourcesFailed', () => (failedSignals += 1));
    let rejected = false;
    let resolved = false;
    game.LoadResource('image', 'bad', 'missing.png');
    const p = game.LoadGameAndStart().then(
      () => (resolved = true),
      () => (rejected = true)
    );
    await sleep(5); // LoadGameAndStart defers via setTimeout(1)
    h.check('first attempt issued', requestsFor('missing.png') === 1);
    for (let i = 0; i < 10; i++) {
      const pending = h.imageRequests[h.imageRequests.length - 1];
      pending.fire('error');
    }
    h.check('bounded retries (default 3)', requestsFor('missing.png') === 3);
    h.check('failed signal once', failedSignals === 1);
    await p;
    h.check('promise rejected, not hung', rejected && !resolved);
    h.check('resource marked failed', game.GetResource('bad').failed === true);
    h.check('loop not started', h.pendingRafCount() === 0);
  }

  // --- 2e. Mixed: one ok, one failing -> failure converges too.
  {
    const game = h.makeGame();
    h.resetImages();
    let ok = 0;
    let fail = 0;
    game.on('loadAllResources', () => (ok += 1));
    game.on('loadResourcesFailed', () => (fail += 1));
    game.LoadResource('image', 'ok', 'ok.png');
    game.LoadResource('image', 'bad', 'bad.png');
    h.imageRequests.find(i => i.src === 'ok.png').fire('load');
    for (let i = 0; i < 10; i++) {
      const reqs = h.imageRequests.filter(im => im.src === 'bad.png');
      reqs[reqs.length - 1].fire('error');
    }
    h.check('mixed: no success signal', ok === 0);
    h.check('mixed: failure signal once', fail === 1);
    h.check('mixed: ok resource usable', game.GetImage('ok') !== undefined);
  }

  // --- 2f. New resource after completion re-arms the signal once.
  {
    const game = h.makeGame();
    h.resetImages();
    let sig = 0;
    game.on('loadAllResources', () => (sig += 1));
    game.LoadResource('image', 'x', 'x.png');
    h.imageRequests.find(i => i.src === 'x.png').fire('load');
    h.check('first batch signaled', sig === 1);
    game.LoadResource('image', 'y', 'y.png');
    h.check('no signal while y pending', sig === 1);
    h.imageRequests.find(i => i.src === 'y.png').fire('load');
    h.check('second batch signaled once', sig === 2);
  }

  // --- 2g. LoadGameAndStart happy path resolves and starts the loop.
  {
    const game = h.makeGame();
    h.resetImages();
    let started = false;
    const p = game.LoadGameAndStart().then(() => (started = true));
    game.LoadResource('image', 's', 's.png');
    await sleep(5);
    h.imageRequests.find(i => i.src === 's.png').fire('load');
    await p;
    h.check('LoadGameAndStart resolved', started);
    h.check('loop started', h.pendingRafCount() === 1);
    game.StopGameLoop();
    h.check('loop stopped', h.pendingRafCount() === 0);
  }

  // --- 2h. LoadGameAndStart while loop runs rejects immediately.
  {
    const game = h.makeGame();
    game.StartGameLoop();
    let rejected = false;
    await game.LoadGameAndStart().then(
      () => {},
      () => (rejected = true)
    );
    h.check('rejects when loop exists', rejected);
    game.StopGameLoop();
  }

  // --- 2i. Repeated LoadGameAndStart after failure: each cycle
  //         converges (rejects), never hangs.
  {
    const game = h.makeGame();
    h.resetImages();
    game.LoadResource('image', 'gone', 'gone.png');
    let rejects = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      const p = game.LoadGameAndStart().then(
        () => {},
        () => (rejects += 1)
      );
      // eslint-disable-next-line no-await-in-loop
      await sleep(5);
      // fail every pending request until none remain
      for (let i = 0; i < 10; i++) {
        const reqs = h.imageRequests.filter(im => im.src === 'gone.png');
        const last = reqs[reqs.length - 1];
        if (!last) break;
        last.fire('error');
        // eslint-disable-next-line no-await-in-loop
        await sleep(0);
      }
      // eslint-disable-next-line no-await-in-loop
      await p;
    }
    h.check('every cycle rejects', rejects === 3);
  }

  h.summary('probe-resources');
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
