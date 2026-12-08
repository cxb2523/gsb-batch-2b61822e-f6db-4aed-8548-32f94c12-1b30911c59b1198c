// Focused A3 probe: trigger a merge WHILE PAUSED via the single-step action,
// verify selection/panel/HUD retarget in the next frame, prove the trail canvas
// and simulated clock stay frozen while paused, then resume and confirm progress.
//
// Run: node verify/paused-merge.js
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { startServer } from "../scripts/serve.js";

const exe =
	"C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe";
const checks = [];
/** @param {string} name @param {boolean} ok @param {unknown} [detail] */
const check = (name, ok, detail) => {
	checks.push({ name, ok });
	console.log(
		`${ok ? "PASS" : "FAIL"}  ${name}${detail !== undefined ? `  ::  ${JSON.stringify(detail)}` : ""}`,
	);
};

const server = await startServer({ port: 0 });
const browser = await chromium.launch({
	headless: true,
	executablePath: existsSync(exe) ? exe : undefined,
});
try {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const page = await context.newPage();
	/** @type {string[]} */
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(m.text().slice(0, 200));
	});
	await page.goto(server.url);
	await page.waitForFunction(() => window.nbody?.client?.bodies?.length > 0, null, {
		timeout: 15000,
	});
	await page.waitForTimeout(600);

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
			follow: "selected",
		});
	});
	await page.waitForFunction(() => window.nbody.client.bodies.length === 0, null, {
		timeout: 5000,
	});
	await page.waitForTimeout(800); // let any prior flashes expire and the clear frame settle

	await page.evaluate(() => {
		const app = /** @type {any} */ (window).nbody;
		// Already overlapping at t=0 and at rest: one physics step merges the pair.
		app.client.loadBodies(
			[
				{ m: 8000, x: -1.2, y: 0, vx: 0, vy: 0, color: "#ff9a3c" },
				{ m: 8000, x: 1.2, y: 0, vx: 0, vy: 0, color: "#4db2ff" },
			],
			0,
		);
	});
	await page.waitForFunction(() => window.nbody.client.bodies.length === 2, null, {
		timeout: 5000,
	});
	const leftId = await page.evaluate(() => /** @type {any} */ (window).nbody.client.bodies[0].id);
	await page.evaluate((id) => {
		const app = /** @type {any} */ (window).nbody;
		app.select(id); // inspect + follow the left body before the paused merge
		app.stepOnce(); // pauses (already paused) and requests exactly one step
	}, leftId);

	await page.waitForFunction(() => window.nbody.client.bodies.length === 1, null, {
		timeout: 10000,
	});
	await page.waitForTimeout(400); // let the next frames consume lineage and paint

	const afterPausedMerge = await page.evaluate(() => {
		const app = /** @type {any} */ (window).nbody;
		const b = app.client.bodies[0];
		return {
			paused: app.paused,
			selectedId: app.selectedId,
			mergedId: b?.id,
			mass: b?.m,
			time: app.client.time,
			title: document.getElementById("inspector-title")?.textContent,
			fields: document.getElementById("inspector-fields")?.textContent ?? "",
			hudBodies: document.getElementById("stat-bodies")?.textContent?.trim(),
			followLabel: document.getElementById("inspector-follow")?.textContent,
		};
	});
	check(
		"still paused after single-step merge",
		afterPausedMerge.paused === true,
		afterPausedMerge.paused,
	);
	check(
		"selection retargeted to the paused-merge result",
		afterPausedMerge.selectedId === afterPausedMerge.mergedId,
		{
			selected: afterPausedMerge.selectedId,
			merged: afterPausedMerge.mergedId,
			leftId,
		},
	);
	check(
		"inspector shows the merged body and mass 16,000",
		afterPausedMerge.title === `Body #${afterPausedMerge.mergedId}` &&
			afterPausedMerge.fields.includes("16,000"),
		{ title: afterPausedMerge.title, fields: afterPausedMerge.fields.replace(/\s+/g, " ") },
	);
	check("HUD shows one body", afterPausedMerge.hudBodies === "1", afterPausedMerge.hudBodies);
	check(
		"follow button still active",
		afterPausedMerge.followLabel === "Following",
		afterPausedMerge.followLabel,
	);

	// Frozen while paused: clock and trail canvas must not change over 700 ms.
	const freeze = await page.evaluate(async () => {
		const app = /** @type {any} */ (window).nbody;
		const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById("trails"));
		const grab = () => {
			const c = document.createElement("canvas");
			c.width = canvas.width;
			c.height = canvas.height;
			const ctx = c.getContext("2d");
			ctx?.drawImage(canvas, 0, 0);
			return ctx?.getImageData(0, 0, c.width, c.height).data;
		};
		const t0 = app.client.time;
		const a = grab();
		await new Promise((r) => setTimeout(r, 700));
		const b = grab();
		let diffPixels = 0;
		for (let i = 0; i < a.length; i += 4) {
			if (
				Math.abs(a[i] - b[i]) +
					Math.abs(a[i + 1] - b[i + 1]) +
					Math.abs(a[i + 2] - b[i + 2]) >
				24
			)
				diffPixels++;
		}
		return {
			timeBefore: t0,
			timeAfter: app.client.time,
			diffRatio: diffPixels / (a.length / 4),
		};
	});
	check("sim clock frozen during pause", freeze.timeBefore === freeze.timeAfter, freeze);
	check("trail canvas frozen after paused merge", freeze.diffRatio < 0.002, freeze.diffRatio);

	// Resume: the heir keeps moving/evolving and everything stays consistent.
	const resume = await page.evaluate(async () => {
		const app = /** @type {any} */ (window).nbody;
		app.togglePause();
		const t0 = app.client.time;
		await new Promise((r) => setTimeout(r, 900));
		return {
			paused: app.paused,
			timeBefore: t0,
			timeAfter: app.client.time,
			bodies: app.client.bodies.length,
			selected: app.selectedId,
		};
	});
	check("resume advances time", resume.timeAfter > resume.timeBefore, resume);
	check(
		"single merged body remains and selection persists",
		resume.bodies === 1 && resume.selected === afterPausedMerge.mergedId,
		resume,
	);
	check("no browser errors", errors.length === 0, errors.slice(0, 5));

	await page.screenshot({ path: "verify/shots/05-paused-merge.png" });
	await context.close();
} finally {
	await browser.close();
	await server.close();
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} paused-merge checks passed`);
process.exit(failed.length ? 1 : 0);
