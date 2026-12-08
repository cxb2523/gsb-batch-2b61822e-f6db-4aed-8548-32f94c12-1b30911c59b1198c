import { describe, test, expect } from 'bun:test';
import { f32 } from 'murow/core/binary-codec';
import { defineComponent, World } from 'murow/ecs';
import { GameLoop } from 'murow/game';
import { defineIntents } from '../intents/define-intents';
import { defineRpcs } from '../rpcs/define-rpcs';
import { defineHandlers } from '../handlers/define-handlers';
import { GameServer } from './game-server';
import { MemoryServerTransport } from 'murow/net';
import { networked } from '../components/sync-spec';
import { LagCompensation } from './plugins/lag-compensation';

const Position = defineComponent('Position', {
    schema: { x: f32, y: f32 },
    sync: networked({ rate: 'every-tick', interest: 'global' }),
});

function setup() {
    const intents = defineIntents({
        probe: {},
        boom: {},
    });
    const rpcs = defineRpcs({});
    const world = new World({ maxEntities: 64, components: [Position] });
    const loop = new GameLoop({ tickRate: 60, type: 'manual-server' });
    const transport = new MemoryServerTransport();
    const server = new GameServer({
        world,
        loop,
        transport,
        protocol: { intents, rpcs },
        snapshot: { rate: 60 },
    });
    return { intents, rpcs, world, loop, transport, server };
}

async function flush(): Promise<void> {
    for (let i = 0; i < 2; i++) await Promise.resolve();
}

const STEP = 1 / 60 + 0.001;

describe('lag compensation through the real server intent path', () => {
    test('ctx.lagCompensated sees the historical tick and restores afterwards', async () => {
        const ctx = setup();
        const lag = new LagCompensation({ tickRate: 60, historyMs: 1000, components: [Position] });
        ctx.server.use(lag);

        // Record the position observed inside the handler, and the live value
        // visible immediately after it returns.
        const observed: { inside: number; after: number }[] = [];
        ctx.server.use(
            defineHandlers(ctx.intents, {
                probe: (_p, c) => {
                    c.lagCompensated(() => {
                        observed.push({
                            inside: c.world.get(target, Position).x,
                            after: -1,
                        });
                    });
                    observed[observed.length - 1]!.after = c.world.get(target, Position).x;
                },
            }),
        );

        const target = ctx.world.spawn();
        ctx.world.add(target, Position, { x: 0, y: 0 });

        // Drive 10 server ticks of movement so history exists.
        for (let t = 1; t <= 10; t++) {
            const p = ctx.world.fields(Position);
            p.x[target] = t * 10;
            ctx.world.markDirty(target, Position.__worldIndex!);
            ctx.loop.step(STEP);
        }
        expect(lag.historySize).toBe(10);

        // Connect and assign a peer so the intent path accepts a message.
        const { client: clientTransport } = ctx.transport.connectClient();
        await flush();
        const peerId = ctx.transport.getPeerIds()[0]!;
        const shooter = ctx.world.spawn();
        ctx.world.add(shooter, Position, { x: 0, y: 0 });
        ctx.server.assignEntity({ peerId, entity: shooter } as any, shooter);
        ctx.loop.step(STEP);
        await flush();

        // Client intent tick 3: the handler must observe tick-3 coordinates.
        // Encode directly so the claimed client tick is independent of the
        // client's local tick counter.
        const encoded = ctx.intents.registry.encode({
            kind: ctx.intents.kindByName.probe,
            tick: 3,
        });
        const packet = new Uint8Array(encoded.length + 5);
        packet[0] = 0x01; // CMSG_INTENT
        new DataView(packet.buffer).setUint32(1, 1, true);
        packet.set(encoded, 5);
        clientTransport.send(packet);
        await flush();
        ctx.loop.step(STEP);
        await flush();

        expect(observed.length).toBe(1);
        expect(observed[0]!.inside).toBe(30);
        expect(observed[0]!.after).toBe(100);
        expect(lag.lastRewind!.status).toBe('exact');
        expect(lag.lastRewind!.resolvedTick).toBe(3);
        // The live scene was never altered by the rewind.
        expect(ctx.world.get(target, Position).x).toBe(100);
    });

    test('a throwing handler leaves the world restored as the error unwinds', async () => {
        // Engine note (tracked as H19): a throwing intent handler is not caught
        // by the server, so it propagates out of the tick. This test pins what
        // lag compensation itself guarantees: the rewind `finally` restores the
        // scene while that error is unwinding, before it reaches the caller.
        const ctx = setup();
        const lag = new LagCompensation({ tickRate: 60, historyMs: 1000, components: [Position] });
        ctx.server.use(lag);

        ctx.server.use(
            defineHandlers(ctx.intents, {
                boom: (_p, c) => {
                    c.lagCompensated(() => {
                        // Mutate the world inside the rewound view, then throw.
                        c.world.update(target, Position, { x: 999, y: 999 });
                        const ghost = c.world.spawn();
                        c.world.add(ghost, Position, { x: 1, y: 1 });
                        throw new Error('handler boom');
                    });
                },
            }),
        );

        const target = ctx.world.spawn();
        ctx.world.add(target, Position, { x: 7, y: 7 });
        for (let t = 0; t < 5; t++) ctx.loop.step(STEP);

        const { client: clientTransport } = ctx.transport.connectClient();
        await flush();
        const peerId = ctx.transport.getPeerIds()[0]!;
        const shooter = ctx.world.spawn();
        ctx.world.add(shooter, Position, { x: 0, y: 0 });
        ctx.server.assignEntity({ peerId, entity: shooter } as any, shooter);
        ctx.loop.step(STEP);
        await flush();
        // Baseline taken after every legitimate spawn; the handler adds one
        // more (ghost) that must not survive.
        const liveCount = ctx.world.getEntityCount();

        const encoded = ctx.intents.registry.encode({
            kind: ctx.intents.kindByName.boom,
            tick: 2,
        });
        const packet = new Uint8Array(encoded.length + 5);
        packet[0] = 0x01;
        new DataView(packet.buffer).setUint32(1, 1, true);
        packet.set(encoded, 5);
        clientTransport.send(packet);
        await flush();

        // H19: the handler error propagates out of the server tick...
        expect(() => ctx.loop.step(STEP)).toThrow('handler boom');

        // ...but the rewind's transactional restore ran first, so neither the
        // field mutation nor the in-callback spawn survived.
        expect(ctx.world.get(target, Position).x).toBe(7);
        expect(ctx.world.getEntityCount()).toBe(liveCount);
    });
});
