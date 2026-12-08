import { RingStore } from 'murow/core/ring';
import { copyCheckpoint, type Component, type Entity, type World, type WorldCheckpoint } from 'murow/ecs';
import type { ServerPlugin } from './plugin';

export interface LagCompensationOptions {
    /** Plugin identifier. Default `'lag-compensation'`. */
    name?: string;
    /** How far back to keep state history (ms). Default 500. */
    historyMs?: number;
    /** Tick rate of the simulation; used to size the ring buffer. */
    tickRate: number;
    /** Components whose history is recorded for rewind. */
    components: Component<any>[];
}

/**
 * How a rewind query resolved against the retained history.
 *
 * - `exact`         — a record for the requested tick was found and applied.
 * - `interpolated`  — the tick falls between two retained ticks; the newest
 *                     record at or before it was applied (component values are
 *                     carried forward, not interpolated).
 * - `clamped-past`  — the tick is older than the retention window; the oldest
 *                     retained record was applied instead.
 * - `clamped-future` — the tick lies ahead of the newest record; the newest
 *                     retained record was applied.
 * - `no-history`    — no record exists yet (or the plugin is unmounted); the
 *                     callback ran against the live world, unchanged.
 */
export type RewindStatus =
    | 'exact'
    | 'interpolated'
    | 'clamped-past'
    | 'clamped-future'
    | 'no-history';

export interface RewindResolution {
    /** Which record was actually applied, and why. */
    status: RewindStatus;
    /** Tick the callback was rewound to; equals the client tick when `exact`. */
    resolvedTick: number;
    /** Tick requested by the caller. */
    requestedTick: number;
    /** Oldest tick still retained (undefined when no history exists). */
    oldestTick?: number;
    /** Newest tick retained (undefined when no history exists). */
    newestTick?: number;
}

/** Record header layout (all u32, little-endian). */
const TICK = 0;
const ENTRY_COUNT = 1;
const ALIVE_COUNT = 2;
const ALIVE_OFFSET = 3;
const NEXT_ID = 4;
const HEADER_U32 = 5;
const HEADER_BYTES = HEADER_U32 * 4;

/** Entities a freshly-allocated record can hold before it has to grow. */
const INITIAL_ENTITIES = 64;

/**
 * One recorded tick, held as a flat binary buffer:
 *
 *   [ tick u32 ][ entryCount u32 ][ aliveCount u32 ][ aliveOffset u32 ][ nextId u32 ]
 *   entries: for each changed entity
 *     [ entityId u32 ][ presence mask + packed component fields ]
 *   alive list: every entity alive at that tick (dense u32 ids)
 *
 * The entry body is exactly `world.writeEntity`'s layout. `nextId` is the
 * entity manager's fresh-id frontier, needed to reconstruct lifecycle without
 * aliasing recycled ids. Every record carries the full alive-id list, so an
 * arbitrary historical tick can always be materialized even when most
 * entities did not change on that tick: unchanged values are carried forward
 * from earlier records instead of being missing.
 *
 * Records grow on demand and are then reused across the ring forever, so
 * steady-state ticks allocate nothing; the ring capacity bounds total memory
 * regardless of match length.
 */
interface HistoryRecord {
    tick: number;
    bytes: Uint8Array;
    dv: DataView;
}

/**
 * Full-state lag compensation.
 *
 * Each tick records (a) every entity that changed since the previous tick —
 * dirty entities plus entities whose tracked-component membership changed —
 * and (b) the complete alive-id list. `rewind(tick, fn)` walks the retained
 * records forward from the oldest, materializing the full world state at the
 * requested tick into reusable buffers, then applies that state to the live
 * world through `World`'s transactional checkpoint API:
 *
 * - every registered component reads its historical value, including
 *   components of entities that never moved on the target tick;
 * - entities despawned inside the callback are revived afterwards and
 *   entities spawned inside it are removed (id frontier included), so
 *   rewind-time lifecycle changes cannot pollute the live scene;
 * - a throwing callback still restores the world (the error propagates);
 * - queries outside the retention window degrade predictably — the caller
 *   can inspect `lastRewind` instead of silently receiving wrong data.
 */
export class LagCompensation implements ServerPlugin {
    readonly name: string;
    readonly historyMs: number;
    readonly tickRate: number;
    private components: Component<any>[];
    private ringSize: number;
    private currentTick = 0;
    private world: World | null = null;

    /** Preallocated record ring; `push()` recycles the oldest on wrap. */
    private ring!: RingStore<HistoryRecord>;
    /** Bytes per entity entry, worst case (eid + full presence mask + all fields). */
    private entryStride = 4;
    private words = 1;

    // Per-component field access, hoisted at mount.
    private cNames: string[][] = [];
    private cSchemas: Record<string, any>[] = [];
    /**
     * For each tracked component (in `components` order), the global field
     * index of each of its fields across ALL registered world components. The
     * materialized field arrays are laid out in that global order.
     */
    private fieldGlobalIndex: number[][] = [];

    // Reused scratch for the changed-entity union.
    private seen = new Uint8Array(0);
    private changeEids = new Uint32Array(0);
    private changeCount = 0;

    // Per-entity tracked-component presence signature from the previous tick,
    // used to detect component add/remove even when nothing is marked dirty.
    // One u32 word per 32 tracked components so shifts never wrap.
    private prevSig: Uint32Array[] = [];

    private maxEntities = 0;

    // Materialized full state at the currently resolved tick. Reused across
    // rewinds; the backing buffers never grow past world capacity.
    private matAlive: Uint32Array = new Uint32Array(0);
    private matAliveCount = 0;
    private matPresence: Uint8Array = new Uint8Array(0);
    private matArrays: (Float32Array | Int32Array | Uint32Array | Uint16Array | Uint8Array)[] = [];
    /** Record tick the materialized buffers currently represent (-1 = none). */
    private matTick = -1;
    /** Entity-id frontier at the materialized tick. */
    private matNextId = 0;
    /** Stamp array for alive-list reconciliation; values are generation tags. */
    private stamp = new Uint32Array(0);
    private stampGen = 1;

    // Checkpoint of the live world captured on every rewind, and the separate
    // historical overlay applied while the callback runs. Keeping them apart
    // is what makes the `finally` restore genuinely live state. Both are
    // allocated once and reused forever.
    private liveCheckpoint: WorldCheckpoint | null = null;
    private overlayCheckpoint: WorldCheckpoint | null = null;

    /** Resolution details of the most recent `rewind` call. */
    lastRewind: RewindResolution | null = null;
    /** Guards against nested rewinds, which would corrupt the restore chain. */
    private rewinding = false;

    /** Number of tick records currently retained (capped at `historyCapacity`). */
    get historySize(): number {
        return this.ring?.size ?? 0;
    }

    /** Maximum records the ring can hold; memory never grows past it. */
    get historyCapacity(): number {
        return this.ringSize;
    }

    /** The tick the newest retained record belongs to. */
    get recordedTick(): number {
        return this.currentTick;
    }

    constructor(opts: LagCompensationOptions) {
        this.name = opts.name ?? 'lag-compensation';
        this.historyMs = opts.historyMs ?? 500;
        this.tickRate = opts.tickRate;
        this.components = opts.components;
        this.ringSize = Math.ceil((this.historyMs / 1000) * this.tickRate) + 1;
    }

    onMount(server: any): void {
        const world: World = server.world;
        this.world = world;

        for (const c of this.components) {
            if (c.__worldIndex === undefined) {
                throw new Error(
                    `LagCompensation: component "${c.name}" is not registered in the world.`,
                );
            }
        }

        this.maxEntities = world.getMaxEntities();
        this.words = (this.components.length + 31) >>> 5;
        let fieldBytes = 0;
        for (const c of this.components) {
            fieldBytes += c.size;
            this.cNames.push(c.fieldNames as string[]);
            this.cSchemas.push(c.schema as Record<string, any>);
        }
        this.entryStride = 4 + this.words * 4 + fieldBytes;

        this.seen = new Uint8Array(this.maxEntities);
        this.changeEids = new Uint32Array(this.maxEntities);
        this.prevSig = Array.from({ length: this.words }, () => new Uint32Array(this.maxEntities));

        this.matAlive = new Uint32Array(this.maxEntities);
        this.matPresence = new Uint8Array(this.maxEntities * this.components.length);
        this.stamp = new Uint32Array(this.maxEntities);

        // One materialized field array per flattened field of EVERY registered
        // world component (not just tracked ones): the live checkpoint API
        // indexes fields by global component/field order, and a rewind target
        // must be representable as a full world checkpoint.
        const allComponents = world.getComponents();
        for (const c of allComponents) {
            const schema = c.schema as Record<string, any>;
            for (const fn of c.fieldNames as string[]) {
                const field = schema[fn];
                const size = field.size as number;
                if (size === 4) {
                    this.matArrays.push(
                        field.read.toString().includes('getFloat32')
                            ? new Float32Array(this.maxEntities)
                            : field.read.toString().includes('getInt32')
                              ? new Int32Array(this.maxEntities)
                              : new Uint32Array(this.maxEntities),
                    );
                } else if (size === 2) {
                    this.matArrays.push(new Uint16Array(this.maxEntities));
                } else {
                    this.matArrays.push(new Uint8Array(this.maxEntities * size));
                }
            }
        }

        // Map each tracked component's fields to their global field indices.
        let globalField = 0;
        for (const c of allComponents) {
            const trackedAt = this.components.indexOf(c);
            if (trackedAt !== -1) {
                const indices: number[] = [];
                for (let fi = 0; fi < (c.fieldNames as string[]).length; fi++) {
                    indices.push(globalField + fi);
                }
                this.fieldGlobalIndex[trackedAt] = indices;
            }
            globalField += (c.fieldNames as string[]).length;
        }

        const initial = this.recordCapacity(INITIAL_ENTITIES, INITIAL_ENTITIES);
        this.ring = new RingStore<HistoryRecord>({
            capacity: this.ringSize,
            create: () => makeRecord(initial),
        });
    }

    onUnmount(): void {
        this.world = null;
        this.liveCheckpoint = null;
        this.overlayCheckpoint = null;
        this.matTick = -1;
        this.rewinding = false;
    }

    onTick(_world: World, _dt: number): void {
        const world = this.world;
        if (world === null || this.rewinding) return;
        this.currentTick++;

        const alive = world.getEntities();
        const aliveCount = alive.length;
        this.changeCount = 0;

        // Structural changes (a tracked component gained or lost) are recorded
        // even when no field write happened on this tick.
        for (let i = 0; i < aliveCount; i++) {
            const e = alive[i]!;
            let changed = false;
            for (let w = 0; w < this.words; w++) {
                let sig = 0;
                const base = w * 32;
                const end = Math.min(base + 32, this.components.length);
                for (let ci = base; ci < end; ci++) {
                    if (world.has(e, this.components[ci]!)) sig |= 1 << (ci - base);
                }
                if (sig !== this.prevSig[w]![e]) changed = true;
                this.prevSig[w]![e] = sig;
            }
            if (changed) this.addChange(e);
        }

        // Union of entities dirty for any configured component.
        this.collectDirty(world);

        // When neither dirty tracking nor signature diffs saw anything, a
        // component is being written outside the tracked paths: record every
        // tracked entity rather than silently losing the update.
        if (this.changeCount === 0) this.collectAll(world);

        const record = this.ring.get(this.ring.push());
        const required = this.recordCapacity(aliveCount, this.changeCount);
        this.ensureRecord(record, required);
        record.tick = this.currentTick;
        const dv = record.dv;
        dv.setUint32(TICK * 4, this.currentTick, true);
        dv.setUint32(ENTRY_COUNT * 4, this.changeCount, true);
        dv.setUint32(ALIVE_COUNT * 4, aliveCount, true);
        dv.setUint32(
            ALIVE_OFFSET * 4,
            HEADER_BYTES + this.changeCount * this.entryStride,
            true,
        );
        dv.setUint32(NEXT_ID * 4, world.entityIdFrontier, true);

        let off = HEADER_BYTES;
        for (let i = 0; i < this.changeCount; i++) {
            const e = this.changeEids[i]!;
            dv.setUint32(off, e, true);
            off += 4;
            off = world.writeEntity(e, this.components, dv, off);
        }
        const aliveOff = dv.getUint32(ALIVE_OFFSET * 4, true);
        for (let i = 0; i < aliveCount; i++) dv.setUint32(aliveOff + i * 4, alive[i]!, true);

        // Reset per-tick scratch. Signatures of despawned ids are cleared via
        // the alive stamp below so a recycled id starts with a clean history.
        for (let i = 0; i < this.changeCount; i++) this.seen[this.changeEids[i]!] = 0;
        for (let i = 0; i < aliveCount; i++) this.stamp[alive[i]!] = this.stampGen;
        for (let e = 0; e < this.maxEntities; e++) {
            if (this.stamp[e] !== this.stampGen) {
                for (let w = 0; w < this.words; w++) this.prevSig[w]![e] = 0;
            }
        }
        this.nextStampGen();
    }

    rewind<T>(clientTick: number, fn: () => T): T {
        const world = this.world;
        if (world === null) return fn();
        if (this.rewinding) {
            throw new Error('LagCompensation.rewind: nested rewinds are not supported.');
        }

        const resolution = this.resolveTick(clientTick);
        this.lastRewind = resolution;
        if (resolution.status === 'no-history') {
            return fn();
        }

        this.materialize(resolution.resolvedTick);

        this.rewinding = true;
        this.liveCheckpoint = world.captureCheckpoint(this.liveCheckpoint ?? undefined);
        if (this.overlayCheckpoint === null) this.overlayCheckpoint = world.createCheckpoint();
        // Start the overlay from a full live-state copy, then patch the
        // historical parts onto it; the live checkpoint stays untouched.
        copyCheckpoint(this.liveCheckpoint, this.overlayCheckpoint);
        try {
            const overlay = this.buildOverlayCheckpoint(world);
            world.restoreCheckpoint(overlay);
            return fn();
        } finally {
            world.restoreCheckpoint(this.liveCheckpoint!);
            this.rewinding = false;
        }
    }

    // ——— tick resolution ———

    /**
     * Decide which retained tick answers a query. Never throws: out-of-window
     * and future ticks clamp to the nearest retained record and report the
     * degradation in the returned status.
     */
    private resolveTick(clientTick: number): RewindResolution {
        const size = this.ring.size;
        if (size === 0) {
            return { status: 'no-history', resolvedTick: clientTick, requestedTick: clientTick };
        }
        const oldest = this.ring.get(this.ring.slotAt(0));
        const newest = this.ring.get(this.ring.slotAt(size - 1));
        const oldestTick = oldest.tick;
        const newestTick = newest.tick;

        if (clientTick < oldestTick) {
            return {
                status: 'clamped-past',
                resolvedTick: oldestTick,
                requestedTick: clientTick,
                oldestTick,
                newestTick,
            };
        }
        if (clientTick > newestTick) {
            return {
                status: 'clamped-future',
                resolvedTick: newestTick,
                requestedTick: clientTick,
                oldestTick,
                newestTick,
            };
        }

        // Within the window. Records are contiguous per tick, so locate the
        // newest record at or before the requested tick.
        for (let i = size - 1; i >= 0; i--) {
            const slot = this.ring.slotAt(i);
            const t = this.ring.get(slot).tick;
            if (t <= clientTick) {
                return {
                    status: t === clientTick ? 'exact' : 'interpolated',
                    resolvedTick: t,
                    requestedTick: clientTick,
                    oldestTick,
                    newestTick,
                };
            }
        }
        return {
            status: 'clamped-past',
            resolvedTick: oldestTick,
            requestedTick: clientTick,
            oldestTick,
            newestTick,
        };
    }

    // ——— materialization ———

    /**
     * Rebuild the full tracked state at `targetTick` into the reusable
     * materialized buffers. Walks every retained record from the oldest up to
     * the target: alive lists define lifecycle, entries carry field and
     * membership changes forward.
     */
    private materialize(targetTick: number): void {
        const size = this.ring.size;
        let startIndex = 0;

        // Fast path: if the materialized buffers already hold an earlier tick
        // still inside the retained window, only replay newer records.
        if (this.matTick >= 0) {
            const oldestTick = this.ring.get(this.ring.slotAt(0)).tick;
            let found = -1;
            if (this.matTick >= oldestTick && this.matTick < targetTick) {
                for (let i = 0; i < size; i++) {
                    if (this.ring.get(this.ring.slotAt(i)).tick === this.matTick) {
                        found = i;
                        break;
                    }
                }
            }
            if (found >= 0) {
                startIndex = found + 1;
            } else {
                // Ring wrapped past the materialized tick or target moved
                // backwards: rebuild from scratch.
                this.resetMaterialization();
            }
        } else {
            this.resetMaterialization();
        }

        for (let i = startIndex; i < size; i++) {
            const slot = this.ring.slotAt(i);
            const record = this.ring.get(slot);
            if (record.tick > targetTick) break;
            this.applyRecord(record);
            this.matTick = record.tick;
        }
    }

    private resetMaterialization(): void {
        this.matAliveCount = 0;
        this.matPresence.fill(0);
        this.matNextId = 0;
        this.matTick = -1;
    }

    /** Fold one record into the materialized buffers. */
    private applyRecord(record: HistoryRecord): void {
        const dv = record.dv;
        const entryCount = dv.getUint32(ENTRY_COUNT * 4, true);
        const aliveCount = dv.getUint32(ALIVE_COUNT * 4, true);
        const aliveOff = dv.getUint32(ALIVE_OFFSET * 4, true);
        this.matNextId = dv.getUint32(NEXT_ID * 4, true);

        // 1. Lifecycle: replace the materialized alive list with this record's.
        this.matAliveCount = aliveCount;
        for (let i = 0; i < aliveCount; i++) {
            const e = dv.getUint32(aliveOff + i * 4, true);
            this.matAlive[i] = e;
            this.stamp[e] = this.stampGen;
        }
        // Presence for ids that dropped out of the alive list is cleared.
        for (let i = 0; i < aliveCount; i++) this.stamp[this.matAlive[i]!] = this.stampGen;
        for (let e = 0; e < this.maxEntities; e++) {
            if (this.stamp[e] !== this.stampGen) {
                for (let ci = 0; ci < this.components.length; ci++) {
                    this.matPresence[e * this.components.length + ci] = 0;
                }
            }
        }
        this.nextStampGen();

        // 2. Changes: entries overlay fields and membership onto alive ids.
        let off = HEADER_BYTES;
        for (let i = 0; i < entryCount; i++) {
            const e = dv.getUint32(off, true);
            off += 4;
            off = this.applyMaterialEntry(e, dv, off);
        }
    }

    /** Apply one entity entry into the materialized buffers. */
    private applyMaterialEntry(eid: Entity, dv: DataView, off: number): number {
        const comps = this.components;
        const words = this.words;
        const base = eid * comps.length;
        // Field bytes follow the presence words in serialized order and are
        // only present for components the entity holds — absent components
        // consume no bytes, matching world.writeEntity's layout.
        let o = off + words * 4;
        for (let w = 0; w < words; w++) {
            const word = dv.getUint32(off + w * 4, true);
            const wordBase = w * 32;
            const end = Math.min(wordBase + 32, comps.length);
            for (let ci = wordBase; ci < end; ci++) {
                const present = (word & (1 << (ci - wordBase))) !== 0;
                this.matPresence[base + ci] = present ? 1 : 0;
                if (!present) continue;
                const schema = this.cSchemas[ci]!;
                const names = this.cNames[ci]!;
                const flat = this.fieldGlobalIndex[ci]!;
                for (let fi = 0; fi < names.length; fi++) {
                    const fn = names[fi]!;
                    const field = schema[fn];
                    this.matArrays[flat[fi]!]![eid] = field.read(dv, o);
                    o += field.size;
                }
            }
        }
        return o;
    }

    /**
     * Build the full world checkpoint represented by the materialized tick.
     * The live checkpoint captured before the rewind is the template: its
     * buffers already cover every registered component, so the overlay is a
     * pure copy-patch — no allocation on the rewind path.
     *
     * Patching rules:
     * - lifecycle comes from the historical alive list and id frontier, so
     *   entities born after the target tick vanish and entities despawned
     *   before it are revived (id reuse included);
     * - tracked components take the materialized presence and field values;
     * - every other component keeps its live data for entities still alive at
     *   the target tick; components of revived-but-untracked entities stay
     *   empty (they were never recorded, so claiming a value would be silent
     *   fabrication — callers register every component a hit test reads);
     * - dirty and despawn trackers are taken from the live checkpoint so
     *   restoring it afterwards fully rolls back whatever the callback did.
     */
    private buildOverlayCheckpoint(world: World): WorldCheckpoint {
        const cp = this.overlayCheckpoint!;
        const comps = this.components;
        const allComponents = world.getComponents();

        // Stamp the materialized alive set once for O(1) membership tests.
        for (let i = 0; i < this.matAliveCount; i++) this.stamp[this.matAlive[i]!] = this.stampGen;
        const aliveGen = this.stampGen;
        this.nextStampGen();

        // Lifecycle: historical alive set + free ring reconstructed from the
        // ids absent from it, plus the historical fresh-id frontier.
        cp.aliveCount = this.matAliveCount;
        for (let i = 0; i < this.matAliveCount; i++) cp.aliveDense[i] = this.matAlive[i]!;

        let free = 0;
        for (let e = 0; e < this.matNextId; e++) {
            if (this.stamp[e] !== aliveGen) cp.freeIds[free++] = e;
        }
        cp.freeCount = free;
        cp.nextEntityId = this.matNextId;

        for (let gi = 0; gi < allComponents.length; gi++) {
            const state = cp.componentStates[gi]!;
            const trackedIndex = comps.indexOf(allComponents[gi]!);
            if (trackedIndex === -1) {
                // Untracked component: keep live field data; presence is
                // limited to entities still alive at the historical tick.
                // Values for revived ids were never recorded, so they keep the
                // live buffers' nil values rather than fabricated history.
                for (let e = 0; e < this.maxEntities; e++) {
                    state.presence[e] = state.presence[e] === 1 && this.stamp[e] === aliveGen ? 1 : 0;
                }
                continue;
            }

            // Tracked component: historical presence and field values.
            const flat = this.fieldGlobalIndex[trackedIndex]!;
            const names = this.cNames[trackedIndex]!;
            for (let e = 0; e < this.maxEntities; e++) {
                state.presence[e] = this.matPresence[e * comps.length + trackedIndex]!;
            }
            for (let fi = 0; fi < names.length; fi++) {
                state.fields[fi]!.set(this.matArrays[flat[fi]!]!);
            }
        }

        // Query and tracker buffers stay as captured from the live world:
        // restoreCheckpoint rebuilds multi-component query caches from the
        // patched component state, and single-component queries alias the
        // member lists restored above.
        return cp;
    }

    // ——— internals ———

    /**
     * Advance the stamp generation, rewinding before the u32 boundary. A
     * rollover resets every stamp so a stale value can never match a fresh
     * generation; the reset costs one world-sized pass and is extraordinarily
     * rare (a generation is consumed per tick and per materialized record).
     */
    private nextStampGen(): void {
        if (this.stampGen >= 0xffff_fff0) {
            this.stamp.fill(0);
            this.stampGen = 1;
        } else {
            this.stampGen++;
        }
    }

    private recordCapacity(aliveCount: number, changeCount: number): number {
        return HEADER_BYTES + changeCount * this.entryStride + aliveCount * 4;
    }

    private ensureRecord(record: HistoryRecord, required: number): void {
        if (record.bytes.length >= required) return;
        record.bytes = new Uint8Array(required);
        record.dv = new DataView(record.bytes.buffer);
    }

    private collectDirty(world: World): void {
        for (let i = 0; i < this.components.length; i++) {
            world.forEachDirty(this.components[i]!, this.addDirty);
        }
    }

    private collectAll(world: World): void {
        for (let i = 0; i < this.components.length; i++) {
            const ids = world.query(this.components[i]!);
            for (let j = 0; j < ids.length; j++) this.addChange(ids[j]!);
        }
    }

    private readonly addDirty = (eid: Entity): void => {
        this.addChange(eid);
    };

    private addChange(eid: Entity): void {
        if (this.seen[eid]) return;
        this.seen[eid] = 1;
        this.changeEids[this.changeCount++] = eid;
    }
}

function makeRecord(size: number): HistoryRecord {
    const bytes = new Uint8Array(size);
    return { tick: -1, bytes, dv: new DataView(bytes.buffer) };
}
