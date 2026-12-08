// Browser verification for the merge-sync work (acceptance A1/A2/A3 + a long run).
// Uses playwright-core with the system Google Chrome (the repo's e2e launcher does
// the same when the bundled Chromium is absent). Starts the repo's own static server
// with cross-origin isolation, so the real Worker path is exercised.
//
// Run:  node verify/merge-browser.js
// Artifacts: verify/shots/*.png and verify/merge-browser-report.json
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startServer } from "../scripts/serve.js";

const here = dirname(fileURLToPath(import.meta.url));
const shotDir = join(here, "shots");
mkdirSync(shotDir, { recursive: true });

/**
 * This sandbox's redirected profile home makes the system Chrome 158 reject/hang
 * Playwright's debugging pipe; a preinstalled Playwright Chromium in the real
 * Administrator profile works (WebGL 2 included). Prefer an explicit executable,
 * then the default bundled build, then system Chrome/Edge channels.
 */
function findChromiumExecutable() {
	const envExe = process.env.PLAYWRIGHT_CHROMIUM_EXE;
	if (envExe && existsSync(envExe)) return envExe;
	const candidates = [
		"C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe",
		"C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1255/chrome-win64/chrome.exe",
	];
	for (const exe of candidates) if (existsSync(exe)) return exe;
	return null;
}

const checks = [];
/** Hard backstop so a wedged browser can never hang the verification run. */
setTimeout(() => {
	console.error("PROBE_WATCHDOG_TIMEOUT");
	process.exit(3);
}, 240000).unref();
/** @param {string} name @param {boolean} ok @param {unknown} [detail] */
function check(name, ok, detail) {
	checks.push({ name, ok: !!ok, detail: detail ?? null });
	console.log(
		`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ::  ${JSON.stringify(detail)}` : ""}`,
	);
}

async function launchBrowser() {
	const executablePath = findChromiumExecutable();
	if (executablePath) {
		console.log(`browser: bundled chromium ${executablePath}`);
		return chromium.launch({ headless: true, timeout: 30000, executablePath });
	}
	try {
		return await chromium.launch({ headless: true, timeout: 30000 });
	} catch {
		return chromium.launch({ headless: true, timeout: 30000, channel: "chrome" });
	}
}

/** @param {import("playwright-core").Browser} browser */
async function newPage(browser) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	/** @type {string[]} */
	const errors = [];
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`console.error: ${m.text().slice(0, 300)}`);
	});
	await page.goto(server.url);
	await page.waitForFunction(
		() => /** @type {any} */ (window).nbody?.client?.bodies?.length > 0,
		null,
		{
			timeout: 15000,
		},
	);
	return { page, context, errors };
}

const server = await startServer({ port: 0 });
console.log(`server: ${server.url}`);
const browser = await launchBrowser();
const report = { checks, phases: {} };

try {
	// ------------------------------------------------------------- phase 1: retarget
	{
		const { page, context, errors } = await newPage(browser);
		await page.waitForTimeout(800); // let the worker mirror and HUD settle
		await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			if (!app.paused) app.togglePause();
			app.clear();
			app.setSettings({
				sound: false,
				showHud: true,
				showPreview: false,
				trailLength: 1,
				mergeChance: 1,
				bounceChance: 0,
				adaptive: false,
				speed: 1,
			});
		});
		await page.waitForFunction(
			() => /** @type {any} */ (window).nbody.client.bodies.length === 0,
			null,
			{
				timeout: 5000,
			},
		);
		// Let the previous scenario's collision flashes (700 ms wall lifetime) expire
		// before instrumenting flash identities, so the pair's own flash is counted alone.
		await page.waitForTimeout(900);

		await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			/** @type {any[]} */
			window.__mergeImpactKinds = [];
			const origTake = app.client.takeImpacts.bind(app.client);
			app.client.takeImpacts = () => {
				const records = origTake();
				for (let o = 0; o < records.length; o += 5) {
					window.__mergeImpactKinds.push({
						kind: records[o],
						mass: records[o + 3],
						x: records[o + 1],
						y: records[o + 2],
					});
				}
				return records;
			};
			/** @type {Map<string, any>} */
			window.__flashes = new Map();
			const origDraw = app.overlay.draw.bind(app.overlay);
			app.overlay.draw = (/** @type {any} */ camera, /** @type {any} */ scene) => {
				for (const f of scene.flashes ?? []) {
					window.__flashes.set(`${f.start}|${f.x.toFixed(2)}|${f.y.toFixed(2)}`, {
						bounce: f.bounce,
						size: f.size,
					});
				}
				return origDraw(camera, scene);
			};
			// Unequal masses: net momentum carries the 16,000-mass heir to the right.
			app.client.loadBodies(
				[
					{ m: 12000, x: -25, y: 0, vx: 120, vy: 0, color: "#ff9a3c" },
					{ m: 4000, x: 25, y: 0, vx: -60, vy: 0, color: "#4db2ff" },
				],
				0,
			);
		});
		await page.waitForFunction(
			() => /** @type {any} */ (window).nbody.client.bodies.length === 2,
			null,
			{
				timeout: 5000,
			},
		);
		const leftId = await page.evaluate(
			() => /** @type {any} */ (window).nbody.client.bodies[0].id,
		);
		await page.evaluate((id) => {
			const app = /** @type {any} */ (window).nbody;
			app.select(id); // inspect the left (heavy) body
			app.setSettings({ follow: "selected" }); // and follow it
			app.togglePause(); // resume the run
		}, leftId);

		await page.waitForFunction(
			() => /** @type {any} */ (window).nbody.client.bodies.length === 1,
			null,
			{
				timeout: 15000,
			},
		);
		await page.waitForTimeout(400); // let a few frames + HUD tick-less immediate updates land
		const s1 = await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			const b = app.client.bodies[0];
			return {
				selectedId: app.selectedId,
				mergedId: b?.id,
				mergedMass: b?.m,
				mergedVx: b?.vx,
				cameraX: app.camera.x,
				cameraY: app.camera.y,
				title: document.getElementById("inspector-title")?.textContent ?? null,
				fields: document.getElementById("inspector-fields")?.textContent ?? "",
				bodiesHud: document.getElementById("stat-bodies")?.textContent ?? null,
				followLabel: document.getElementById("inspector-follow")?.textContent ?? null,
				inspectorVisible: !document.getElementById("inspector").hidden,
				impactKinds: window.__mergeImpactKinds,
				flashes: [...window.__flashes.values()],
				mode: app.client.mode,
			};
		});
		report.phases.phase1 = s1;
		await page.screenshot({ path: join(shotDir, "01-selection-retarget.png") });

		check("runs physics in the real worker", s1.mode === "worker", s1.mode);
		check("selection retargets to the merged id", s1.selectedId === s1.mergedId, {
			selected: s1.selectedId,
			merged: s1.mergedId,
		});
		check(
			"inspector title shows the merged body",
			s1.title === `Body #${s1.mergedId}`,
			s1.title,
		);
		check(
			"inspector shows the combined mass 16,000",
			s1.fields.includes("16,000"),
			s1.fields.replace(/\s+/g, " "),
		);
		check(
			"inspector stays visible with Follow state",
			s1.inspectorVisible && s1.followLabel === "Following",
			s1.followLabel,
		);
		check("HUD body count is immediately 1", (s1.bodiesHud ?? "").trim() === "1", s1.bodiesHud);
		// The camera exactly tracks the heir (hard centerOn each frame).
		const camOnHeir = await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			const b = app.client.bodies[0];
			return { dx: Math.abs(app.camera.x - b.x), dy: Math.abs(app.camera.y - b.y) };
		});
		check(
			"camera tracks the heir within one frame",
			camOnHeir.dx < 1 && camOnHeir.dy < 1,
			camOnHeir,
		);
		const mergeImpacts = s1.impactKinds.filter((r) => r.kind === 0);
		check(
			"exactly one MERGE impact record delivered (no dup/miss)",
			mergeImpacts.length === 1 && mergeImpacts[0].mass === 16000,
			s1.impactKinds,
		);
		check(
			"exactly one merge flash identity rendered",
			s1.flashes.length === 1 && s1.flashes[0].bounce === false,
			s1.flashes,
		);
		check("no browser errors in phase 1", errors.length === 0, errors.slice(0, 5));
		await context.close();
	}

	// --------------------------------------------- phase 2: trail continuity + freeze
	{
		const { page, context, errors } = await newPage(browser);
		await page.waitForTimeout(800);
		await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			if (!app.paused) app.togglePause();
			app.clear();
			app.setSettings({
				sound: false,
				showHud: true,
				showPreview: false,
				trailLength: 1, // permanent trails: history would otherwise linger forever
				mergeChance: 1,
				bounceChance: 0,
				adaptive: false,
				speed: 2,
				follow: "off",
			});
			// Fixed view of the collision corridor: 1280x800, zoom 3, origin at centre.
			app.camera.x = 0;
			app.camera.y = 0;
			app.camera.zoom = 3;
			app.client.loadBodies(
				[
					{ m: 12000, x: -25, y: 0, vx: 120, vy: 0, color: "#ff9a3c" },
					{ m: 4000, x: 25, y: 0, vx: -60, vy: 0, color: "#4db2ff" },
				],
				0,
			);
			app.togglePause(); // run
		});
		await page.waitForFunction(
			() => /** @type {any} */ (window).nbody.client.bodies.length === 1,
			null,
			{
				timeout: 15000,
			},
		);
		// Let the heir lay a post-merge streak along the continued path.
		await page.waitForTimeout(1700);

		const corridor = await page.evaluate(() => {
			const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById("trails"));
			const probe = document.createElement("canvas");
			probe.width = canvas.width;
			probe.height = canvas.height;
			const ctx = probe.getContext("2d") ?? /** @type {CanvasRenderingContext2D} */ (null);
			ctx.drawImage(canvas, 0, 0);
			const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
			const dpr = canvas.width / window.innerWidth;
			const Z = 3;
			const cx = window.innerWidth / 2;
			const cy = window.innerHeight / 2;
			const band = Math.max(4, Math.round(7 * dpr));
			const yCenter = Math.round(cy * dpr);
			const colLit = new Array(canvas.width).fill(0);
			for (let sx = 0; sx < canvas.width; sx++) {
				let lit = 0;
				for (let sy = yCenter - band; sy <= yCenter + band; sy++) {
					const i = (sy * canvas.width + sx) * 4;
					if (Math.max(data[i], data[i + 1], data[i + 2]) > 70) lit++;
				}
				colLit[sx] = lit;
			}
			const sxOf = (/** @type {number} */ wx) => Math.round((cx + wx * Z) * dpr);
			const zone = (/** @type {number} */ w0, /** @type {number} */ w1) => {
				let covered = 0;
				let total = 0;
				for (let sx = sxOf(w0); sx <= sxOf(w1); sx++) {
					total++;
					if (colLit[sx] >= 2) covered++;
				}
				return covered / total;
			};
			const heir = /** @type {any} */ (window).nbody.client.bodies[0];
			return {
				dpr,
				canvas: [canvas.width, canvas.height],
				heir: { x: heir.x, y: heir.y, id: heir.id },
				approach: zone(-30, 4),
				junction: zone(4, 15),
				post: zone(15, 60),
				overall: zone(-30, 60),
			};
		});
		report.phases.phase2Corridor = corridor;
		await page.screenshot({ path: join(shotDir, "02-trail-continuity.png") });
		console.log("  corridor coverage:", JSON.stringify(corridor));
		check(
			"trail exists on the pre-merge approach path",
			corridor.approach > 0.55,
			corridor.approach.toFixed(2),
		);
		check(
			"trail covers the merge junction",
			corridor.junction > 0.5,
			corridor.junction.toFixed(2),
		);
		check(
			"heir leaves a trail along the continued post-merge path",
			corridor.post > 0.35,
			corridor.post.toFixed(2),
		);
		check(
			"the whole corridor reads as one continuous track",
			corridor.overall > 0.55,
			corridor.overall.toFixed(2),
		);

		// Pause: the WebGL trail canvas must stop changing (trails tied to sim time).
		const freeze = await page.evaluate(async () => {
			const app = /** @type {any} */ (window).nbody;
			app.togglePause();
			await new Promise((r) => setTimeout(r, 500));
			const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById("trails"));
			const grab = () => {
				const c = document.createElement("canvas");
				c.width = canvas.width;
				c.height = canvas.height;
				const x = c.getContext("2d");
				x?.drawImage(canvas, 0, 0);
				return x?.getImageData(0, 0, c.width, c.height).data;
			};
			const t0 = app.client.time;
			const hudTime = document.getElementById("stat-time")?.textContent;
			const a = grab();
			await new Promise((r) => setTimeout(r, 600));
			const b = grab();
			let diffPixels = 0;
			for (let i = 0; i < a.length; i += 4) {
				if (
					Math.abs(a[i] - b[i]) +
						Math.abs(a[i + 1] - b[i + 1]) +
						Math.abs(a[i + 2] - b[i + 2]) >
					24
				) {
					diffPixels++;
				}
			}
			return {
				diffRatio: diffPixels / (a.length / 4),
				timeBefore: t0,
				timeAfter: app.client.time,
				hudTime,
				paused: app.paused,
			};
		});
		report.phases.phase2Freeze = freeze;
		check("pause flag is set", freeze.paused === true, freeze.paused);
		check("simulated time freezes while paused", freeze.timeBefore === freeze.timeAfter, {
			before: freeze.timeBefore,
			after: freeze.timeAfter,
		});
		check(
			"trail canvas is frozen (no meaningful pixel change)",
			freeze.diffRatio < 0.002,
			freeze.diffRatio,
		);

		// Resume: consistency continues and time advances again.
		const resume = await page.evaluate(async () => {
			const app = /** @type {any} */ (window).nbody;
			app.togglePause();
			const t0 = app.client.time;
			await new Promise((r) => setTimeout(r, 900));
			return {
				timeBefore: t0,
				timeAfter: app.client.time,
				bodies: app.client.bodies.length,
				paused: app.paused,
			};
		});
		report.phases.phase2Resume = resume;
		await page.screenshot({ path: join(shotDir, "03-after-resume.png") });
		check("resume advances simulated time", resume.timeAfter > resume.timeBefore, resume);
		check(
			"the merged body remains the single consistent body",
			resume.bodies === 1,
			resume.bodies,
		);
		check("no browser errors in phase 2", errors.length === 0, errors.slice(0, 5));
		await context.close();
	}

	// --------------------------------------------- phase 3: long fast run in browser
	{
		const { page, context, errors } = await newPage(browser);
		await page.waitForTimeout(500);
		await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			app.loadPreset("disk", { quiet: true });
			app.setSettings({ speed: 8, trailLength: 1, showHud: true, sound: false });
			// Independent rAF frame-time recorder (does not touch the app).
			/** @type {number[]} */
			window.__frameDeltas = [];
			let last = performance.now();
			const tick = (/** @type {number} */ now) => {
				window.__frameDeltas.push(now - last);
				last = now;
				requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		});
		await page.waitForFunction(
			() => /** @type {any} */ (window).nbody.client.bodies.length >= 250,
			null,
			{ timeout: 15000 },
		);
		await page.waitForTimeout(12000); // ~19 simulated seconds at 8x: heavy accretion
		const long = await page.evaluate(() => {
			const app = /** @type {any} */ (window).nbody;
			const deltas = /** @type {number[]} */ (window.__frameDeltas).slice(-600);
			const sorted = [...deltas].sort((a, b) => a - b);
			const p95 = sorted[Math.floor(sorted.length * 0.95)];
			return {
				bodies: app.client.bodies.length,
				mergeCount: app.client.mergeCount,
				revision: app.client.revision,
				frameP95Ms: p95,
				frameMaxMs: sorted.at(-1),
				rendererKind: app.renderer.kind,
				hudBodies: document.getElementById("stat-bodies")?.textContent,
			};
		});
		report.phases.phase3LongRun = long;
		await page.screenshot({ path: join(shotDir, "04-disk-fast-longrun.png") });
		console.log("  long run:", JSON.stringify(long));
		check(
			"WebGL renderer still alive after a long run",
			long.rendererKind === "webgl",
			long.rendererKind,
		);
		check("the disk produced many merges", long.mergeCount >= 100, long.mergeCount);
		check(
			"live body count stays bounded by the initial population",
			long.bodies <= 301,
			long.bodies,
		);
		check(
			"frames stay responsive (p95 < 120 ms)",
			Number(long.frameP95Ms) < 120,
			long.frameP95Ms,
		);
		check(
			"HUD body count matches the mirror after the long run",
			Number((long.hudBodies ?? "").replace(/\D/g, "")) === long.bodies,
			{
				hud: long.hudBodies,
				bodies: long.bodies,
			},
		);
		check("no browser errors in the long run", errors.length === 0, errors.slice(0, 8));
		await context.close();
	}
} finally {
	await browser.close();
	await server.close();
}

const failed = checks.filter((c) => !c.ok);
writeFileSync(
	join(here, "merge-browser-report.json"),
	`${JSON.stringify({ at: new Date().toISOString(), checks, phases: report.phases }, null, 2)}\n`,
);
console.log(`\n${checks.length - failed.length}/${checks.length} browser checks passed`);
if (failed.length) {
	console.error(
		"FAILED checks:",
		failed.map((c) => c.name),
	);
	process.exit(1);
}
console.log("Browser verification OK. Screenshots in", shotDir);
