import type { Component } from "../components/component";

/**
 * A full, self-contained snapshot of every piece of world state that can be
 * restored later:
 *
 * - entity lifecycle (`EntityManager`): the alive set, the free-id ring, and
 *   the next fresh id (so ids handed out after the checkpoint never alias);
 * - component membership and field data for every registered component;
 * - the per-component dirty bitmasks;
 * - the despawn log length (its content is append-only).
 *
 * Maintained query caches are not stored: `restoreCheckpoint` recomputes them
 * deterministically from the restored component masks.
 *
 * Every buffer is caller-owned and copied: holding a checkpoint never aliases
 * live storage, and restoring a checkpoint never mutates it, so the same
 * snapshot can be applied repeatedly. A caller that checkpoints repeatedly
 * can reuse one object across calls to keep steady-state allocations at zero.
 *
 * Checkpoints are only interchangeable within a single world: the component
 * world-index ordering and `maxEntities` are captured implicitly by buffer
 * layout and must match at restore time.
 */
export interface WorldCheckpoint {
    /** Capacity the world was created with; restore validates against it. */
    maxEntities: number;
    /** Next id the entity manager would hand out for a brand-new entity. */
    nextEntityId: number;

    // EntityManager
    /** Dense list of currently alive entity ids (valid in [0, aliveCount)). */
    aliveDense: Uint32Array;
    aliveCount: number;
    /** Compacted free-id ring contents in pop order (tail first). */
    freeIds: Uint32Array;
    freeCount: number;

    // ComponentManager, one entry per registered component (index-aligned).
    componentStates: ComponentCheckpoint[];

    // DirtyTracker: one bitmap per component, null for unsynced components.
    dirtyBits: (Uint32Array | null)[];

    // DespawnTracker
    despawnCount: number;
}

/** Component membership mask plus a private copy of every field array. */
export interface ComponentCheckpoint {
    /** Per-entity presence bit (1 = entity holds the component). */
    presence: Uint8Array;
    /** One copied field array per component field, in fieldNames order. */
    fields: (Float32Array | Int32Array | Uint32Array | Uint16Array | Uint8Array)[];
}

/**
 * Allocate a checkpoint object with correctly-typed buffers for `world`'s
 * current component set. Buffers are sized to `maxEntities`; callers reuse the
 * returned object with `World.captureCheckpoint(target)` and
 * `World.restoreCheckpoint(target)`. A component registered after allocation
 * makes the checkpoint stale: reallocate instead of reusing it.
 */
export function createCheckpoint(maxEntities: number, components: Component<any>[]): WorldCheckpoint {
    const componentStates: ComponentCheckpoint[] = [];
    const dirtyBits: (Uint32Array | null)[] = [];
    for (const c of components) {
        const fields: ComponentCheckpoint["fields"] = [];
        for (const fn of c.fieldNames as string[]) {
            const field = (c.schema as Record<string, any>)[fn];
            const size = field.size as number;
            if (size === 4) {
                // Same width heuristic as ComponentStore: the read function's
                // DataView getter decides the element type.
                fields.push(
                    field.read.toString().includes("getFloat32")
                        ? new Float32Array(maxEntities)
                        : field.read.toString().includes("getInt32")
                          ? new Int32Array(maxEntities)
                          : new Uint32Array(maxEntities),
                );
            } else if (size === 2) {
                fields.push(new Uint16Array(maxEntities));
            } else {
                fields.push(new Uint8Array(maxEntities * size));
            }
        }
        componentStates.push({ presence: new Uint8Array(maxEntities), fields });
        dirtyBits.push(c.__sync !== undefined ? new Uint32Array(Math.ceil(maxEntities / 32)) : null);
    }

    return {
        maxEntities,
        nextEntityId: 0,
        aliveDense: new Uint32Array(maxEntities),
        aliveCount: 0,
        freeIds: new Uint32Array(maxEntities),
        freeCount: 0,
        componentStates,
        dirtyBits,
        despawnCount: 0,
    };
}

/**
 * Duplicate every captured buffer from `src` into `dst`. Both checkpoints
 * must have been created for the same world (identical capacity and component
 * ordering). Allocation-free: only bulk typed-array copies run.
 */
export function copyCheckpoint(src: WorldCheckpoint, dst: WorldCheckpoint): WorldCheckpoint {
    if (src.maxEntities !== dst.maxEntities) {
        throw new Error(
            `copyCheckpoint: capacity mismatch (${src.maxEntities} vs ${dst.maxEntities}).`,
        );
    }
    if (src.componentStates.length !== dst.componentStates.length) {
        throw new Error('copyCheckpoint: checkpoints were allocated for different component sets.');
    }

    dst.maxEntities = src.maxEntities;
    dst.nextEntityId = src.nextEntityId;
    dst.aliveCount = src.aliveCount;
    dst.aliveDense.set(src.aliveDense);
    dst.freeCount = src.freeCount;
    dst.freeIds.set(src.freeIds);

    for (let i = 0; i < src.componentStates.length; i++) {
        const s = src.componentStates[i]!;
        const d = dst.componentStates[i]!;
        d.presence.set(s.presence);
        for (let fi = 0; fi < s.fields.length; fi++) d.fields[fi]!.set(s.fields[fi]!);
    }

    for (let i = 0; i < src.dirtyBits.length; i++) {
        const bits = src.dirtyBits[i];
        if (bits !== null) dst.dirtyBits[i]!.set(bits);
    }
    dst.despawnCount = src.despawnCount;
    return dst;
}
