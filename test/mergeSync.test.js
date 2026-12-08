import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { radiusForMass } from "../src/physics/body.js";
import { mergeOverlapping } from "../src/physics/collisions.js";
import { Simulation } from "../src/physics/simulation.js";
import { Engine } from "../src/engine/engine.js";
import { SimulationClient } from "../src/engine/client.js";
import { assertClose } from "./helpers.js";

/** @typedef {import("../src/physics/body.js").Body} Body */

/** One physics step in the browser's default-ish fixed setup. */
const DT = 1 / 300;
/** Merges always, gravity negligible so the collision story is deterministic. */
const MERGE_CONFIG = Object.freeze({
	mergeChance: 1,
	bounceChance: 0,
	G: 1e-12,
	adaptive: false,
});
/** Numbers per impact record: kind, x, y, mass, speed. */
const STRIDE = 5;
const IMPACT_MERGE = 0;

/**
 * Two equal bodies 20 units apart, closing at 1200 units/s, that meet after a few
 * steps. Returns the specs and the ids the simulation assigned (ids start at 1).
 */
function headOnPair() {
	return [
		{ m: 5000, x: -10, y: 0, vx: 600, color: "#ff5555" },
		{ m: 5000, x: 10, y: 0, vx: -600, color: "#5599ff" },
	];
}

/** @param {number[]} values */
function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

describe("merge lineage", () => {
	it("reports the new id and every absorbed parent for a pair and a chain", () => {
		const pair = [
			{ id: 1, m: 1000, r: radiusForMass(1000), x: 0, y: 0, vx: 10, vy: 0, color: "#f00" },
			{ id: 2, m: 3000, r: radiusForMass(3000), x: 2, y: 0, vx: -5, vy: 0, color: "#00f" },
		];
		let nextId = 100;
		const pairResult = mergeOverlapping(pair, [0, 1], () => nextId++);
		assert.equal(pairResult.merged, 1);
		assert.equal(pairResult.merges.length, 1);
		assert.deepEqual(pairResult.merges[0], { id: 100, parents: [1, 2] });
		assert.equal(pairResult.bodies[pairResult.bodies.length - 1].id, 100);

		const chain = [
			{ id: 1, m: 1000, r: 1, x: 0, y: 0, vx: 0, vy: 0, color: "#f00" },
			{ id: 2, m: 1000, r: 1, x: 1.5, y: 0, vx: 0, vy: 0, color: "#0f0" },
			{ id: 3, m: 1000, r: 1, x: 3, y: 0, vx: 0, vy: 0, color: "#00f" },
		];
		const chainResult = mergeOverlapping(chain, [0, 1, 1, 2], () => 200);
		assert.equal(chainResult.merged, 2);
		assert.deepEqual(chainResult.merges, [{ id: 200, parents: [1, 2, 3] }]);

		const empty = mergeOverlapping(pair, [], () => 1);
		assert.deepEqual(empty.merges, []);
	});

	it("flows through Simulation.step and the Engine frame with exactly one merge impact", () => {
		const engine = new Engine(MERGE_CONFIG);
		const [a, b] = headOnPair();
		const bodyA = engine.sim.addBody(a);
		const bodyB = engine.sim.addBody(b);

		/** @type {import("../src/engine/engine.js").Frame | null} */
		let mergeFrame = null;
		let mergeRecords = 0;
		for (let i = 0; i < 30 && !mergeFrame; i++) {
			const frame = engine.handle({
				type: "advance",
				steps: 1,
				dt: DT,
				budgetMs: 1e6,
				diagnostics: false,
			});
			assert.ok(frame);
			for (let o = 0; o < frame.impacts.length; o += STRIDE) {
				if (frame.impacts[o] === IMPACT_MERGE) mergeRecords++;
			}
			if (frame.merges.length > 0) mergeFrame = frame;
		}

		assert.ok(mergeFrame, "the pair should merge within 30 steps");
		assert.equal(mergeFrame.n, 1);
		assert.equal(mergeFrame.merges.length, 1);
		const [event] = mergeFrame.merges;
		assert.equal(event.id, mergeFrame.data[0], "lineage id is the frame's only body id");
		assert.deepEqual(
			[...event.parents].sort((x, y) => x - y),
			[bodyA.id, bodyB.id].sort(),
		);
		assert.equal(mergeRecords, 1, "one pair merge yields exactly one MERGE impact record");
		// frame() already drained the simulation log.
		assert.deepEqual(engine.sim.takeImpacts(), []);
	});

	it("hands the merged mirror body an inherited centre-of-mass trail anchor", () => {
		const client = new SimulationClient({ useWorker: false, config: MERGE_CONFIG });
		client.loadBodies(headOnPair(), 0);

		/** @type {{ lx: number, ly: number } | null} */
		let inherited = null;
		/** @type {Body[]} */
		let previous = [];
		let merged = false;
		for (let i = 0; i < 30 && !merged; i++) {
			previous = client.bodies;
			client.advance({ steps: 1, dt: DT, budgetMs: 1e6 });
			if (client.bodies.length === 1) {
				const heir = client.bodies[0];
				inherited = { lx: heir.lx ?? NaN, ly: heir.ly ?? NaN };
				merged = true;
			}
			// Emulate the App's end-of-frame anchor sync (after trails were drawn).
			for (const body of client.bodies) {
				body.lx = body.x;
				body.ly = body.y;
			}
		}

		assert.ok(merged, "the client mirror reaches one merged body");
		assert.ok(inherited);
		assert.equal(previous.length, 2, "the frame before the merge still had both parents");
		const [p, q] = previous;
		const px = p.lx ?? p.x;
		const py = p.ly ?? p.y;
		const qx = q.lx ?? q.x;
		const qy = q.ly ?? q.y;
		const expectedX = (p.m * px + q.m * qx) / (p.m + q.m);
		const expectedY = (p.m * py + q.m * qy) / (p.m + q.m);
		assertClose(
			inherited.lx,
			expectedX,
			1e-9,
			"heir trail anchor = mass-weighted parent anchors",
		);
		assertClose(inherited.ly, expectedY, 1e-9, "heir trail anchor y");
		// The lineage queue is drained exactly once.
		assert.equal(client.takeMerges().length, 1);
		assert.deepEqual(client.takeMerges(), []);
		client.dispose();
	});

	it("bounds the queued lineage even when one frame contains a huge merge batch", () => {
		const client = new SimulationClient({ useWorker: false, config: MERGE_CONFIG });
		/** @type {Parameters<SimulationClient["loadBodies"]>[0]} */
		const bodies = [];
		const PAIRS = 1500;
		for (let k = 0; k < PAIRS; k++) {
			const y = k * 12; // rows far enough apart that only each pair meets
			bodies.push({ m: 1000, x: -0.5, y, vx: 0, vy: 0, color: "#ffffff" });
			bodies.push({ m: 1000, x: 0.5, y, vx: 0, vy: 0, color: "#ffffff" });
		}
		client.loadBodies(bodies, 0);
		assert.ok(client.advance({ steps: 1, dt: DT, budgetMs: 1e6 }));
		assert.equal(client.bodies.length, PAIRS, "every pair became one body");
		const queued = client.takeMerges();
		assert.equal(queued.length, 512, "the lineage queue has a fixed cap");
		client.dispose();
	});
});

describe("long-run merge stability", () => {
	it("performs thousands of sequential merges with bounded records and flat cost", () => {
		const sim = new Simulation(MERGE_CONFIG);
		const CYCLES = 2000;
		let mergeRecords = 0;
		/** @type {number[]} */
		const cycleMs = [];

		for (let k = 0; k < CYCLES; k++) {
			if (k > 0) sim.removeWhere(() => true); // drop the previous heir: population stays at two
			sim.addBody(headOnPair()[0]);
			sim.addBody(headOnPair()[1]);

			const started = performance.now();
			let merged = false;
			for (let step = 0; step < 30 && !merged; step++) {
				sim.step(DT);
				const impacts = sim.takeImpacts();
				for (let o = 0; o < impacts.length; o += STRIDE) {
					if (impacts[o] === IMPACT_MERGE) mergeRecords++;
				}
				if (sim.bodies.length === 1) merged = true;
			}
			cycleMs.push(performance.now() - started);
			assert.ok(merged, `cycle ${k} merged`);
			assert.deepEqual(sim.takeImpacts(), [], "no impact history survives a drain");
		}

		assert.equal(sim.mergeCount, CYCLES, "merge counter totals every absorbed pair");
		assert.equal(mergeRecords, CYCLES, "one delivered merge event per cycle, no repeats");
		assert.equal(sim.bodies.length, 1, "only the current heir is live");

		const early = median(cycleMs.slice(0, 100));
		const late = median(cycleMs.slice(-100));
		// Constant population (two fighters): cost must not climb with merge history.
		assert.ok(
			late <= early * 6 + 2,
			`late cycles ${late.toFixed(3)}ms vs early ${early.toFixed(3)}ms`,
		);
	});

	it("keeps impact records sampled and bounded through a large collapse", () => {
		const sim = new Simulation({ ...MERGE_CONFIG, G: 1e-6 });
		const N = 1200;
		for (let i = 0; i < N; i++) {
			// Dense disk: many neighbours overlap immediately and accrete in chains.
			const angle = (i * 2.399963) % (Math.PI * 2);
			const radius = 4 + 0.9 * Math.sqrt(i);
			sim.addBody({
				m: 2000 + ((i * 7919) % 6000),
				x: Math.cos(angle) * radius,
				y: Math.sin(angle) * radius,
				vx: 0,
				vy: 0,
				color: "#ffffff",
			});
		}

		let maxRecordLength = 0;
		let steps = 0;
		while (sim.bodies.length > 64 && steps < 400) {
			sim.step(DT);
			steps++;
			const impacts = sim.takeImpacts();
			maxRecordLength = Math.max(maxRecordLength, impacts.length);
		}
		assert.ok(sim.mergeCount > N * 0.5, `expected a deep collapse, merged ${sim.mergeCount}`);
		assert.ok(
			maxRecordLength <= 32 * STRIDE,
			`impact log never exceeds MAX_IMPACTS records (got ${maxRecordLength} numbers)`,
		);
		assert.ok(sim.bodies.length < N, "the body count shrank as merges accumulated");
	});
});
