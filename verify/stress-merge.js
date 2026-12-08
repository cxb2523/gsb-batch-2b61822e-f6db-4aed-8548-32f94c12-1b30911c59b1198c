// Standalone terminal probe for the merge-consistency work (acceptance A4/A5/A6):
//   round 1: 6,000 sequential pairwise merges with a constant two-body population —
//            merge accounting, exactly-once impact records, bounded drains and flat
//            per-cycle cost across early/mid/late phases.
//   round 2: a 5,000-body dense collapse — thousands of absorptions, sampled impact
//            logs never exceed MAX_IMPACTS, body count shrinks, per-step cost does
//            not grow with merge history, heap stays bounded.
// Run:  node verify/stress-merge.mjs [cycles] [collapseBodies]
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Simulation } from "../src/physics/simulation.js";
import { MAX_IMPACTS } from "../src/physics/simulation.js";
import { IMPACT_MERGE, IMPACT_STRIDE } from "../src/physics/collisions.js";

const DT = 1 / 300;
const config = { mergeChance: 1, bounceChance: 0, G: 1e-12, adaptive: false };

/** @param {number[]} xs */
const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)];
};

/** @param {number} value */
const fmtMs = (value) => `${value.toFixed(3)} ms`;

function roundSequential(cycles) {
	console.log(`\n[round 1] sequential pairwise furnace: ${cycles} merges, live population 2`);
	const sim = new Simulation(config);
	const heap0 = process.memoryUsage().heapUsed;
	let mergeRecords = 0;
	/** @type {number[]} per-cycle wall time */
	const cycleMs = [];
	/** @type {number[]} per-step wall time (all steps) */
	const stepMs = [];

	for (let k = 0; k < cycles; k++) {
		if (k > 0) sim.removeWhere(() => true); // drop the previous heir
		sim.addBody({ m: 5000, x: -10, y: 0, vx: 600 });
		sim.addBody({ m: 5000, x: 10, y: 0, vx: -600 });

		const cycleStart = performance.now();
		let merged = false;
		for (let s = 0; s < 30 && !merged; s++) {
			const t0 = performance.now();
			sim.step(DT);
			stepMs.push(performance.now() - t0);
			const impacts = sim.takeImpacts();
			assert.ok(impacts.length <= MAX_IMPACTS * IMPACT_STRIDE, "impact log cap");
			for (let o = 0; o < impacts.length; o += IMPACT_STRIDE) {
				if (impacts[o] === IMPACT_MERGE) mergeRecords++;
			}
			if (sim.bodies.length === 1) merged = true;
		}
		cycleMs.push(performance.now() - cycleStart);
		assert.ok(merged, `cycle ${k} did not merge`);
	}

	const heap1 = process.memoryUsage().heapUsed;
	const phases = {
		early: median(cycleMs.slice(0, 100)),
		mid: median(cycleMs.slice(Math.floor(cycles / 2), Math.floor(cycles / 2) + 100)),
		late: median(cycleMs.slice(-100)),
		stepEarly: median(stepMs.slice(0, 1000)),
		stepLate: median(stepMs.slice(-1000)),
	};
	console.log(
		`  mergeCount=${sim.mergeCount}  delivered MERGE records=${mergeRecords}  live bodies=${sim.bodies.length}`,
	);
	console.log(
		`  median cycle cost  early=${fmtMs(phases.early)}  mid=${fmtMs(phases.mid)}  late=${fmtMs(phases.late)}` +
			`  (late/early ${(phases.late / Math.max(phases.early, 1e-9)).toFixed(2)}x)`,
	);
	console.log(
		`  median step cost   early=${fmtMs(phases.stepEarly)}  late=${fmtMs(phases.stepLate)}` +
			`  (late/early ${(phases.stepLate / Math.max(phases.stepEarly, 1e-9)).toFixed(2)}x)`,
	);
	console.log(`  heap used delta=${((heap1 - heap0) / 1024 / 1024).toFixed(2)} MiB`);

	assert.equal(sim.mergeCount, cycles, "merge counter totals every merge");
	assert.equal(mergeRecords, cycles, "exactly one merge event delivered per cycle, no repeats");
	assert.equal(sim.bodies.length, 1, "only the current heir remains");
	assert.ok(
		phases.late <= phases.early * 6 + 2,
		"per-cycle cost must not grow with historical merge count",
	);
	assert.ok(heap1 - heap0 < 256 * 1024 * 1024, "heap must not grow linearly with merges");
	return phases;
}

function roundCollapse(n) {
	console.log(`\n[round 2] dense collapse: ${n} bodies, mergeChance=1`);
	const sim = new Simulation({ ...config, G: 1e-6 });
	for (let i = 0; i < n; i++) {
		const angle = (i * 2.399963229728653) % (Math.PI * 2);
		const radius = 3 + 0.85 * Math.sqrt(i);
		sim.addBody({
			m: 2000 + ((i * 7919) % 6000),
			x: Math.cos(angle) * radius,
			y: Math.sin(angle) * radius,
			vx: 0,
			vy: 0,
			color: "#ffffff",
		});
	}
	const heap0 = process.memoryUsage().heapUsed;
	/** @type {number[]} per-step wall times */
	const stepTimes = [];
	let maxImpactNumbers = 0;
	let steps = 0;
	while (sim.bodies.length > 32 && steps < 2000) {
		const t0 = performance.now();
		sim.step(DT);
		stepTimes.push(performance.now() - t0);
		const impacts = sim.takeImpacts();
		maxImpactNumbers = Math.max(maxImpactNumbers, impacts.length);
		steps++;
	}
	const heap1 = process.memoryUsage().heapUsed;
	const earlyStep = median(stepTimes.slice(0, 100));
	const lateStep = median(stepTimes.slice(-100));
	console.log(
		`  steps=${steps}  mergeCount=${sim.mergeCount}  bodies ${n} -> ${sim.bodies.length}`,
	);
	console.log(
		`  max impact batch=${maxImpactNumbers} numbers (cap ${MAX_IMPACTS * IMPACT_STRIDE})`,
	);
	console.log(
		`  per-step median early=${fmtMs(earlyStep)}  late=${fmtMs(lateStep)}` +
			`  (late/early ${(lateStep / Math.max(earlyStep, 1e-9)).toFixed(2)}x)`,
	);
	console.log(`  heap used delta=${((heap1 - heap0) / 1024 / 1024).toFixed(2)} MiB`);

	assert.ok(
		sim.mergeCount > n * 0.8,
		`expected most bodies to accrete (mergeCount ${sim.mergeCount})`,
	);
	assert.ok(
		maxImpactNumbers <= MAX_IMPACTS * IMPACT_STRIDE,
		"impact records stay sampled and bounded",
	);
	assert.ok(sim.bodies.length < n / 4, "the population shrank dramatically");
	// Fewer bodies late means no history-driven slowdown; allow generous machine slack.
	assert.ok(lateStep <= earlyStep * 3 + 5, "late steps are not slower per history");
	return { mergeCount: sim.mergeCount };
}

const cycles = Number(process.argv[2] ?? 6000);
const collapseBodies = Number(process.argv[3] ?? 5000);
const tStart = performance.now();
roundSequential(cycles);
roundCollapse(collapseBodies);
console.log(`\nOK — all merge stability probes passed in ${fmtMs(performance.now() - tStart)}.`);
