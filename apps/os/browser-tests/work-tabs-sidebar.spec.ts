import assert from "node:assert/strict";
import type { Locator } from "playwright";
import { runShellSpec } from "./shell-harness";

// Journey: a person heads from the collapsed sidebar rail to the Work tabs and
// clicks In progress; the hover flyout must not open over the tab and swallow the
// click. Runs at 800px and 900px (either side of the 820px topbar breakpoint)
// with the rail collapsed and at 1280px expanded, then picks Work in the open
// flyout and crosses to both tabs, which keep their row as each view loads.

/** The Work header shifts while a view loads; measure once it holds still. */
async function settledBox(locator: Locator) {
	let box = await locator.boundingBox();
	for (let tries = 0; tries < 20; tries++) {
		await locator.page().waitForTimeout(250);
		const next = await locator.boundingBox();
		if (box && next && box.x === next.x && box.y === next.y) return box;
		box = next;
	}
	return box;
}

await runShellSpec(async ({ origin, newPage, rail, capture, pageErrors }) => {
	for (const [width, collapsed] of [
		[800, "1"],
		[900, "1"],
		[1280, "0"],
	] as const) {
		const page = await newPage({ viewport: { width, height: 800 } });
		await page.addInitScript(
			(value) => localStorage.setItem("tedix-os-sidebar-collapsed", value),
			collapsed,
		);
		await page.goto(`${origin}/work?tab=needs-you&type=decisions`);
		const activity = page.locator(
			'a[role="tab"][href="/work?tab=in-progress"]',
		);
		await activity.waitFor();
		await page.waitForLoadState("networkidle");
		const box = await settledBox(activity);
		assert(box, `In progress tab has no box at ${width}px`);
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		const target = await page.evaluate(
			([px, py]) =>
				document.elementFromPoint(px, py)?.closest("a")?.getAttribute("href"),
			[x, y],
		);
		assert.equal(
			target,
			"/work?tab=in-progress",
			`In progress is covered at ${width}px`,
		);
		// About 25px per 40ms: a normal, unhurried move from the rail to the tab.
		await page.mouse.move(12, y);
		for (let step = 1; step <= Math.ceil((x - 12) / 25); step++) {
			await page.mouse.move(Math.min(x, 12 + step * 25), y);
			await page.waitForTimeout(40);
		}
		await page.mouse.down();
		await page.mouse.up();
		await page.waitForURL(
			(url) => url.searchParams.get("tab") === "in-progress",
		);
		assert.notEqual(
			await rail(page).first().getAttribute("data-state"),
			"peeking",
			`Sidebar flyout opened on the way to In progress at ${width}px`,
		);
		await capture(page, `work-activity-${width}-${collapsed}`);
		await page.close();
	}
	// The everyday path: rest on the collapsed rail until the flyout opens, pick
	// Work in it, then head right for the Work tabs. Both tabs sit inside the
	// flyout's 260px, so a flyout left open under the pointer swallowed them.
	{
		const width = 900;
		const page = await newPage({ viewport: { width, height: 800 } });
		await page.addInitScript(() =>
			localStorage.setItem("tedix-os-sidebar-collapsed", "1"),
		);
		await page.goto(`${origin}/team`);
		const workLink = page.locator('[data-sidebar="menu-button"][href="/work"]');
		await workLink.waitFor();
		await page.waitForLoadState("networkidle");
		const link = await workLink.boundingBox();
		assert(link, `Work rail link has no box at ${width}px`);
		await page.mouse.move(28, link.y + link.height / 2);
		await page.waitForFunction(
			() =>
				document
					.querySelector('[data-sidebar="sidebar"]')
					?.getAttribute("data-state") === "peeking",
		);
		// The open flyout adds the search chip, which moves the Work row down.
		await page.waitForTimeout(400);
		const opened = await workLink.boundingBox();
		assert(opened, `Work flyout link has no box at ${width}px`);
		await page.mouse.move(60, opened.y + opened.height / 2, { steps: 4 });
		await page.mouse.down();
		await page.mouse.up();
		await page.waitForURL((url) => url.pathname === "/work");
		let from = 60;
		// The tabs hold their row whichever view's toolbar has loaded beside them.
		let row: number | undefined;
		for (const [name, view] of [
			["Needs you", "needs-you"],
			["In progress", "in-progress"],
		] as const) {
			const tab = page.locator(`a[role="tab"][href="/work?tab=${view}"]`);
			await tab.waitFor();
			const box = await settledBox(tab);
			assert(box, `${name} tab has no box at ${width}px`);
			const x = box.x + box.width / 2;
			const y = box.y + box.height / 2;
			assert.equal(
				y,
				(row ??= y),
				`Work tabs moved when the view changed at ${width}px`,
			);
			for (let step = 1; step <= 8; step++) {
				await page.mouse.move(from + ((x - from) * step) / 8, y);
				await page.waitForTimeout(40);
			}
			await page.mouse.down();
			await page.mouse.up();
			await page.waitForURL((url) => url.searchParams.get("tab") === view, {
				timeout: 5000,
			});
			from = x;
		}
		assert.notEqual(
			await rail(page).first().getAttribute("data-state"),
			"peeking",
			`Sidebar flyout stayed open over the Work tabs at ${width}px`,
		);
		await page.close();
	}
	assert.deepEqual(pageErrors, [], "Work pages must not raise browser errors");
	console.log(
		"PASS: Work tabs reachable at 800, 900 and 1280px, including after picking Work in the collapsed sidebar flyout",
	);
});
