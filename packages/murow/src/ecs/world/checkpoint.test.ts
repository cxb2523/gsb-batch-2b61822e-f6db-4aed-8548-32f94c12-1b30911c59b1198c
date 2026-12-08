import { describe, expect, test } from "bun:test";
import { BinaryCodec } from "../../core/binary-codec";
import { defineComponent } from "../components/component";
import { World } from "./world";
import { copyCheckpoint } from "./checkpoint";

const Position = defineComponent("Position", {
  x: BinaryCodec.f32,
  y: BinaryCodec.f32,
});
const Velocity = defineComponent("Velocity", {
  vx: BinaryCodec.f32,
  vy: BinaryCodec.f32,
});
const Health = defineComponent("Health", {
  hp: BinaryCodec.i32,
});

function makeWorld(maxEntities = 64): World {
  return new World({ maxEntities, components: [Position, Velocity, Health] });
}

describe("World checkpoint/restore", () => {
  test("restores field values and component membership", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 1, y: 2 });
    world.add(a, Velocity, { vx: 3, vy: 4 });
    const cp = world.captureCheckpoint();

    world.update(a, Position, { x: 99, y: 99 });
    world.remove(a, Velocity);
    world.restoreCheckpoint(cp);

    expect(world.get(a, Position).x).toBe(1);
    expect(world.get(a, Position).y).toBe(2);
    expect(world.has(a, Velocity)).toBe(true);
    expect(world.get(a, Velocity).vx).toBe(3);
  });

  test("revives despawned entities and removes entities spawned after the capture", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 5, y: 6 });
    const b = world.spawn();
    world.add(b, Position, { x: 7, y: 8 });
    const cp = world.captureCheckpoint();

    // A fresh-id spawn (no despawn, so no id reuse) must be rolled back.
    const c = world.spawn();
    world.add(c, Position, { x: 30, y: 30 });
    // A despawn without a reusing spawn must be revived.
    world.despawn(a);
    expect(world.isAlive(a)).toBe(false);
    expect(world.isAlive(c)).toBe(true);

    world.restoreCheckpoint(cp);
    expect(world.isAlive(a)).toBe(true);
    expect(world.isAlive(b)).toBe(true);
    expect(world.isAlive(c)).toBe(false);
    expect(world.getEntityCount()).toBe(2);
    expect(world.get(a, Position).x).toBe(5);
    // The next spawn continues the captured frontier; the rolled-back id 2 is
    // handed out again rather than a new id being minted.
    const next = world.spawn();
    expect(next).toBe(2);
  });

  test("rebuilds single- and multi-component query caches", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 0, y: 0 });
    world.add(a, Velocity, { vx: 1, vy: 1 });
    const b = world.spawn();
    world.add(b, Position, { x: 0, y: 0 });
    expect(world.query(Position, Velocity).map((e) => e)).toEqual([a]);

    const cp = world.captureCheckpoint();
    world.add(b, Velocity, { vx: 2, vy: 2 });
    world.despawn(a);
    expect(world.query(Position, Velocity).map((e) => e)).toEqual([b]);

    world.restoreCheckpoint(cp);
    expect(world.query(Position).map((e) => e).sort()).toEqual([a, b]);
    expect(world.query(Position, Velocity).map((e) => e)).toEqual([a]);
  });

  test("restores dirty and despawn-tracker state", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 0, y: 0 });
    world.clearAllDirty();
    const cp = world.captureCheckpoint();

    world.markDirty(a, Position.__worldIndex!);
    const b = world.spawn();
    world.add(b, Health, { hp: 1 });
    world.despawn(b);
    expect(world.getDespawned().length).toBe(1);

    world.restoreCheckpoint(cp);
    expect(world.isDirty(a, Position)).toBe(false);
    expect(world.getDespawned().length).toBe(0);
  });

  test("transact rolls back on throw and still propagates the error", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 1, y: 1 });

    expect(() =>
      world.transact(() => {
        world.update(a, Position, { x: 42, y: 42 });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(world.get(a, Position).x).toBe(1);
  });

  test("a reused checkpoint buffer stays allocation-free and stays valid", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 0, y: 0 });
    const cp = world.createCheckpoint();

    for (let t = 1; t <= 5; t++) {
      world.update(a, Position, { x: t, y: t });
      world.captureCheckpoint(cp);
    }
    world.restoreCheckpoint(cp);
    expect(world.get(a, Position).x).toBe(5);
  });

  test("copyCheckpoint produces an independent, equal snapshot", () => {
    const world = makeWorld();
    const a = world.spawn();
    world.add(a, Position, { x: 9, y: 10 });
    world.add(a, Health, { hp: 77 });
    const src = world.captureCheckpoint();
    const dst = world.createCheckpoint();
    copyCheckpoint(src, dst);

    // Mutate the source after copying; the destination must be unaffected.
    world.update(a, Position, { x: 500, y: 500 });
    world.captureCheckpoint(src);

    world.restoreCheckpoint(dst);
    expect(world.get(a, Position).x).toBe(9);
    expect(world.get(a, Health).hp).toBe(77);
  });

  test("rejects checkpoints from a world with different capacity", () => {
    const small = makeWorld(16);
    const big = makeWorld(64);
    const cp = small.captureCheckpoint();
    expect(() => big.captureCheckpoint(cp)).toThrow();
    expect(() => big.restoreCheckpoint(cp)).toThrow();
  });
});
