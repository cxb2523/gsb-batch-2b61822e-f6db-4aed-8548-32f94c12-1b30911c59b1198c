import { describe, test, expect } from 'bun:test';
import { f32 } from 'murow/core/binary-codec';
import { defineComponent, World, type Entity } from 'murow/ecs';
import { networked } from '../../components/sync-spec';
import { LagCompensation } from './lag-compensation';

const Position = defineComponent('Position', {
    schema: { x: f32, y: f32 },
    sync: networked({ rate: 'every-tick', interest: 'global', interp: 'lerp' }),
});

const Velocity = defineComponent('Velocity', {
    schema: { vx: f32, vy: f32 },
    sync: networked({ rate: 'every-tick', interest: 'global', interp: 'lerp' }),
});

function makeWorld(maxEntities = 64): World {
    return new World({ maxEntities, components: [Position, Velocity] });
}

/** Write a component field directly and mark it dirty, like a real system would. */
function setPos(world: World, e: Entity, x: number, y: number): void {
    const p = world.fields(Position);
    p.x[e] = x;
    p.y[e] = y;
    world.markDirty(e, Position.__worldIndex!);
}

function pos(world: World, e: Entity): { x: number; y: number } {
    return { ...world.get(e, Position) };
}

describe('LagCompensation', () => {
    test('rewinds to the requested tick and restores afterwards', () => {
        const world = makeWorld();
        const e = world.spawn();
        world.add(e, Position, { x: 0, y: 0 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);

        const T = 8;
        for (let t = 1; t <= T; t++) {
            setPos(world, e, t, t * 10);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        // Inside the rewind, the entity reads the historical state...
        const seen = plugin.rewind(3, () => ({ ...world.get(e, Position) }));
        expect(seen.x).toBe(3);
        expect(seen.y).toBe(30);

        // ...and the live state is restored once the callback returns.
        const live = world.get(e, Position);
        expect(live.x).toBe(T);
        expect(live.y).toBe(T * 10);
    });

    test('restores every tweaked component', () => {
        const world = makeWorld();
        const e = world.spawn();
        world.add(e, Position, { x: 0, y: 0 });
        world.add(e, Velocity, { vx: 1, vy: 1 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position, Velocity] });
        plugin.onMount({ world } as any);

        for (let t = 1; t <= 6; t++) {
            setPos(world, e, t, t);
            const v = world.fields(Velocity);
            v.vx[e] = t * 2;
            v.vy[e] = t * 3;
            world.markDirty(e, Velocity.__worldIndex!);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        const inside = plugin.rewind(4, () => ({
            p: { ...world.get(e, Position) },
            v: { ...world.get(e, Velocity) },
        }));
        expect(inside.p.x).toBe(4);
        expect(inside.v.vx).toBe(8);
        expect(inside.v.vy).toBe(12);

        const p = world.get(e, Position);
        const v = world.get(e, Velocity);
        expect(p.x).toBe(6);
        expect(v.vx).toBe(12);
    });

    test('picks the nearest record when the exact tick is unavailable', () => {
        const world = makeWorld();
        const e = world.spawn();
        world.add(e, Position, { x: 0, y: 0 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);

        for (let t = 1; t <= 5; t++) {
            setPos(world, e, t * 100, 0);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        // Tick 2 is behind the history window only if it was pruned; with a
        // 500ms window nothing is pruned here, so query a tick that exists.
        const exact = plugin.rewind(2, () => world.get(e, Position).x);
        expect(exact).toBe(200);
        expect(plugin.lastRewind!.status).toBe('exact');

        // Out-of-range tick clamps to the nearest retained record rather than
        // throwing, and still restores afterwards.
        const nearest = plugin.rewind(999, () => world.get(e, Position).x);
        expect(nearest).toBe(500);
        expect(plugin.lastRewind!.status).toBe('clamped-future');
        expect(world.get(e, Position).x).toBe(500);
    });

    test('falls back to recording all entities when nothing is dirty', () => {
        const world = makeWorld();
        const e = world.spawn();
        world.add(e, Position, { x: 0, y: 0 });
        world.clearAllDirty();

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);

        for (let t = 1; t <= 4; t++) {
            const p = world.fields(Position);
            p.x[e] = t * 7; // direct write, deliberately no markDirty
            p.y[e] = 0;
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        const v = plugin.rewind(2, () => world.get(e, Position).x);
        expect(v).toBe(14);
        expect(world.get(e, Position).x).toBe(28);
    });

    test('is a pass-through when nothing has been recorded', () => {
        const world = makeWorld();
        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);

        let ran = false;
        const out = plugin.rewind(3, () => {
            ran = true;
            return 42;
        });
        expect(ran).toBe(true);
        expect(out).toBe(42);
        expect(plugin.lastRewind!.status).toBe('no-history');
    });
});

// ——— Full-state history: every retained tick answers for every entity. ———
describe('LagCompensation full-state rewinds', () => {
    test('a stationary entity reads its unchanged state at any historical tick', () => {
        const world = makeWorld();
        const moving = world.spawn();
        world.add(moving, Position, { x: 0, y: 0 });
        const still = world.spawn();
        world.add(still, Position, { x: 100, y: 200 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 1000, components: [Position] });
        plugin.onMount({ world } as any);

        for (let t = 1; t <= 10; t++) {
            setPos(world, moving, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        for (const target of [1, 4, 7, 10]) {
            plugin.rewind(target, () => {
                expect(pos(world, moving).x).toBe(target);
                // The key H17 guarantee: never marked dirty, never omitted.
                expect(pos(world, still)).toEqual({ x: 100, y: 200 });
            });
            expect(pos(world, still)).toEqual({ x: 100, y: 200 });
            expect(pos(world, moving).x).toBe(10);
        }
    });

    test('multi-round simulated match: interleaved rewinds match recorded coordinates', () => {
        const world = makeWorld(128);
        const plugin = new LagCompensation({ tickRate: 20, historyMs: 1000, components: [Position] });
        plugin.onMount({ world } as any);

        const ROUNDS = 3;
        const TICKS = 40;
        // Independent oracle: the exact position of every entity every tick,
        // plus the first tick each entity was alive on.
        const oracle: ({ x: number; y: number } | null)[][] = [];
        const bornAt = new Map<Entity, number>();
        const live = new Map<Entity, { x: number; y: number }>();

        for (let round = 0; round < ROUNDS; round++) {
            for (let t = 1; t <= TICKS; t++) {
                const tickNo = round * TICKS + t;
                // Move only a rotating subset, leaving the rest stationary.
                for (const [e, p] of live) {
                    if ((e + tickNo) % 3 !== 0) {
                        p.x += 1;
                        p.y += 2;
                        setPos(world, e, p.x, p.y);
                    }
                }
                // Periodic lifecycle churn with fresh ids (no despawn, so no
                // id reuse can alias an oracle slot).
                if (tickNo % 13 === 0 && live.size < 20) {
                    const e = world.spawn();
                    world.add(e, Position, { x: tickNo, y: -tickNo });
                    live.set(e, { x: tickNo, y: -tickNo });
                    bornAt.set(e, tickNo);
                }
                plugin.onTick(world, 1 / 20);
                world.clearAllDirty();

                const snapshot = new Array(128).fill(null) as ({ x: number; y: number } | null)[];
                for (const [e, p] of live) snapshot[e] = { ...p };
                oracle[tickNo] = snapshot;
            }

            // Rewind to several retained ticks, interleaved, and cross-check
            // both the historical view and the post-restore live scene.
            const newestTick = (round + 1) * TICKS;
            for (const target of [newestTick - 2, newestTick - 15, newestTick - 8, newestTick - 1]) {
                plugin.rewind(target, () => {
                    for (const e of bornAt.keys()) {
                        if ((bornAt.get(e)!) > target) {
                            expect(world.isAlive(e)).toBe(false);
                        } else {
                            expect(world.isAlive(e)).toBe(true);
                            expect(pos(world, e)).toEqual(oracle[target]![e]);
                        }
                    }
                });
                // Live scene fully restored after each rewind.
                for (const [e, p] of live) {
                    expect(world.isAlive(e)).toBe(true);
                    expect(pos(world, e)).toEqual(p);
                }
            }
        }
        expect(plugin.lastRewind).not.toBeNull();
    });

    test('despawns performed inside a rewind cannot pollute the restored scene', () => {
        const world = makeWorld();
        const a = world.spawn();
        world.add(a, Position, { x: 1, y: 1 });
        const b = world.spawn();
        world.add(b, Position, { x: 2, y: 2 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 5; t++) {
            setPos(world, a, t, t);
            setPos(world, b, t * 10, t * 10);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        plugin.rewind(2, () => {
            world.despawn(a);
            world.despawn(b);
            expect(world.isAlive(a)).toBe(false);
        });

        expect(world.isAlive(a)).toBe(true);
        expect(world.isAlive(b)).toBe(true);
        expect(pos(world, a).x).toBe(5);
        expect(pos(world, b).x).toBe(50);
        // The despawn log is transactional too: nothing leaks to the snapshot
        // pipeline after the callback.
        expect(world.getDespawned().length).toBe(0);
    });

    test('entities spawned inside a rewind are removed and ids do not alias', () => {
        const world = makeWorld();
        const a = world.spawn();
        world.add(a, Position, { x: 0, y: 0 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 4; t++) {
            setPos(world, a, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        const before = world.getEntityCount();
        plugin.rewind(2, () => {
            const ghost = world.spawn();
            world.add(ghost, Position, { x: 999, y: 999 });
            expect(world.getEntityCount()).toBe(before + 1);
        });

        expect(world.getEntityCount()).toBe(before);
        const after = world.spawn();
        // The in-rewind allocation was wound back, so the live frontier simply
        // continues rather than minting an id that was briefly used.
        expect(after).toBe(1);
    });

    test('an entity despawned before the target tick is revived in the rewind', () => {
        const world = makeWorld();
        const old = world.spawn();
        world.add(old, Position, { x: 7, y: 7 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 1000, components: [Position] });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 3; t++) {
            setPos(world, old, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }
        world.despawn(old);
        world.flushDespawned();
        plugin.onTick(world, 1 / 20); // tick 4: old gone
        world.clearAllDirty();
        for (let t = 5; t <= 7; t++) {
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        plugin.rewind(2, () => {
            expect(world.isAlive(old)).toBe(true);
            expect(pos(world, old).x).toBe(2);
            expect(world.getEntityCount()).toBe(1);
        });

        expect(world.isAlive(old)).toBe(false);
    });

    test('an entity born after the target tick is absent in the rewind', () => {
        const world = makeWorld();
        const keeper = world.spawn(); // holds id 0, so the later spawn gets a fresh id
        world.add(keeper, Position, { x: 0, y: 0 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 1000, components: [Position] });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 4; t++) {
            setPos(world, keeper, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }
        const young = world.spawn(); // fresh id, no reuse
        world.add(young, Position, { x: 50, y: 50 });
        plugin.onTick(world, 1 / 20); // tick 5: young born
        world.clearAllDirty();
        for (let t = 6; t <= 7; t++) {
            setPos(world, keeper, t, t);
            setPos(world, young, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        plugin.rewind(2, () => {
            expect(world.isAlive(keeper)).toBe(true);
            expect(world.isAlive(young)).toBe(false);
            expect(world.getEntityCount()).toBe(1);
        });

        expect(world.isAlive(young)).toBe(true);
        expect(world.getEntityCount()).toBe(2);
    });

    test('a throwing callback still restores the scene and rethrows', () => {
        const world = makeWorld();
        const a = world.spawn();
        world.add(a, Position, { x: 0, y: 0 });

        const plugin = new LagCompensation({ tickRate: 20, historyMs: 500, components: [Position] });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 4; t++) {
            setPos(world, a, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        expect(() =>
            plugin.rewind(2, () => {
                setPos(world, a, 999, 999);
                const ghost = world.spawn();
                world.add(ghost, Position, { x: 1, y: 1 });
                throw new Error('boom');
            }),
        ).toThrow('boom');

        expect(pos(world, a).x).toBe(4);
        expect(world.getEntityCount()).toBe(1);
    });

    test('out-of-window and future ticks degrade predictably via lastRewind', () => {
        const world = makeWorld();
        const e = world.spawn();
        world.add(e, Position, { x: 0, y: 0 });
        // historyMs 200 at 20 Hz -> ring capacity 5.
        const plugin = new LagCompensation({ tickRate: 20, historyMs: 200, components: [Position] });
        plugin.onMount({ world } as any);
        expect(plugin.historyCapacity).toBe(5);

        for (let t = 1; t <= 20; t++) {
            setPos(world, e, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }
        expect(plugin.historySize).toBe(5);

        const ancient = plugin.rewind(1, () => pos(world, e).x);
        expect(plugin.lastRewind!.status).toBe('clamped-past');
        expect(ancient).toBe(plugin.lastRewind!.oldestTick);
        expect(ancient).toBe(16);

        const future = plugin.rewind(999, () => pos(world, e).x);
        expect(plugin.lastRewind!.status).toBe('clamped-future');
        expect(future).toBe(20);

        const exact = plugin.rewind(18, () => pos(world, e).x);
        expect(plugin.lastRewind!.status).toBe('exact');
        expect(exact).toBe(18);

        // Restoration still happens on the degraded paths.
        expect(pos(world, e).x).toBe(20);
    });

    test('component add/remove is replayed as part of history', () => {
        const world = makeWorld();
        const e = world.spawn();
        world.add(e, Position, { x: 1, y: 1 });

        const plugin = new LagCompensation({
            tickRate: 20,
            historyMs: 1000,
            components: [Position, Velocity],
        });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 3; t++) {
            setPos(world, e, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }
        world.add(e, Velocity, { vx: 42, vy: 7 });
        plugin.onTick(world, 1 / 20); // tick 4: velocity gained
        world.clearAllDirty();
        for (let t = 5; t <= 6; t++) {
            setPos(world, e, t, t);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        plugin.rewind(2, () => {
            expect(world.has(e, Velocity)).toBe(false);
        });
        plugin.rewind(5, () => {
            expect(world.has(e, Velocity)).toBe(true);
            expect(world.get(e, Velocity).vx).toBe(42);
        });
        expect(world.has(e, Velocity)).toBe(true);
    });

    test('field offsets stay correct when an entity holds only some tracked components', () => {
        // Regression: the materializer used to advance the read offset for
        // absent components, but the serializer writes no bytes for them, so
        // every field after a gap was decoded from the wrong offset.
        const world = makeWorld();
        const sparse = world.spawn();
        world.add(sparse, Position, { x: 11, y: 22 }); // no Velocity
        const full = world.spawn();
        world.add(full, Position, { x: 33, y: 44 });
        world.add(full, Velocity, { vx: 55, vy: 66 });

        const plugin = new LagCompensation({
            tickRate: 20,
            historyMs: 500,
            components: [Position, Velocity],
        });
        plugin.onMount({ world } as any);
        for (let t = 1; t <= 4; t++) {
            setPos(world, sparse, 11 + t, 22 + t);
            setPos(world, full, 33 + t, 44 + t);
            const v = world.fields(Velocity);
            v.vx[full] = 55 + t;
            v.vy[full] = 66 + t;
            world.markDirty(full, Velocity.__worldIndex!);
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        plugin.rewind(2, () => {
            expect(world.has(sparse, Velocity)).toBe(false);
            expect(pos(world, sparse)).toEqual({ x: 13, y: 24 });
            // The gap at sparse must not corrupt the following component.
            expect(world.get(full, Velocity).vx).toBe(57);
            expect(world.get(full, Velocity).vy).toBe(68);
            expect(pos(world, full)).toEqual({ x: 35, y: 46 });
        });
    });

    test('handles more than 32 tracked components (multi-word presence masks)', () => {
        const wide = Array.from({ length: 40 }, (_, i) =>
            defineComponent(`Wide${i}`, {
                schema: { v: f32 },
                sync: networked({ rate: 'every-tick', interest: 'global', interp: 'step' }),
            }),
        );
        const world = new World({ maxEntities: 16, components: wide });
        const plugin = new LagCompensation({
            tickRate: 20,
            historyMs: 1000,
            components: wide,
        });
        plugin.onMount({ world } as any);

        const e = world.spawn();
        world.add(e, wide[0]!, { v: 1 });
        world.add(e, wide[39]!, { v: 39 });
        for (let t = 1; t <= 4; t++) {
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }
        world.add(e, wide[35]!, { v: 35 }); // lives in the second mask word
        plugin.onTick(world, 1 / 20);
        world.clearAllDirty();
        for (let t = 6; t <= 7; t++) {
            plugin.onTick(world, 1 / 20);
            world.clearAllDirty();
        }

        plugin.rewind(3, () => {
            expect(world.has(e, wide[35]!)).toBe(false);
            expect(world.has(e, wide[39]!)).toBe(true);
        });
        plugin.rewind(6, () => {
            expect(world.has(e, wide[35]!)).toBe(true);
            expect(world.get(e, wide[35]!).v).toBe(35);
            expect(world.get(e, wide[39]!).v).toBe(39);
        });
        expect(world.has(e, wide[35]!)).toBe(true);
    });
});

// ——— Long-running stability: bounded memory and per-round timing. ———
describe('LagCompensation long-match stability', () => {
    test('retained memory stays flat across many long rounds', () => {
        const world = new World({ maxEntities: 256, components: [Position, Velocity] });
        const plugin = new LagCompensation({
            tickRate: 20,
            historyMs: 500, // capacity 11 regardless of match length
            components: [Position, Velocity],
        });
        plugin.onMount({ world } as any);

        const ids: Entity[] = [];
        for (let i = 0; i < 128; i++) {
            const e = world.spawn();
            world.add(e, Position, { x: i, y: -i });
            world.add(e, Velocity, { vx: 1, vy: 1 });
            ids.push(e);
        }

        const ROUNDS = 4;
        const TICKS = 2000;
        const samples: number[] = [];
        const timings: number[] = [];

        for (let round = 0; round < ROUNDS; round++) {
            const t0 = performance.now();
            for (let t = 1; t <= TICKS; t++) {
                const tickNo = round * TICKS + t;
                for (let i = 0; i < ids.length; i++) {
                    if ((i + tickNo) % 4 === 0) {
                        const p = world.fields(Position);
                        p.x[ids[i]!] = tickNo;
                        p.y[ids[i]!] = i;
                        world.markDirty(ids[i]!, Position.__worldIndex!);
                    }
                }
                plugin.onTick(world, 1 / 20);
                world.clearAllDirty();
                if (t % 50 === 0) {
                    plugin.rewind(tickNo - 3, () => world.fields(Position).x[ids[0]!]);
                }
            }
            timings.push(performance.now() - t0);

            // The hard bound: history never exceeds ring capacity.
            expect(plugin.historySize).toBeLessThanOrEqual(plugin.historyCapacity);

            Bun.gc(true);
            samples.push(process.memoryUsage().heapUsed);
        }

        // Timing per round is recorded for the acceptance trail.
        for (let i = 0; i < timings.length; i++) {
            console.log(
                `round ${i + 1}: ${timings[i]!.toFixed(1)} ms ` +
                    `(${(TICKS / (timings[i]! / 1000)).toFixed(0)} ticks/s), ` +
                    `heap after GC: ${(samples[i]! / 1024).toFixed(0)} KB`,
            );
        }

        // Retained heap in the steady-state rounds must not climb: compare the
        // last two post-GC samples with a generous tolerance for allocator noise.
        const last = samples[ROUNDS - 1]!;
        const prev = samples[ROUNDS - 2]!;
        const growthMB = (last - prev) / (1024 * 1024);
        expect(growthMB).toBeLessThan(2);
        expect(plugin.historySize).toBe(plugin.historyCapacity);
    }, 120_000);
});
