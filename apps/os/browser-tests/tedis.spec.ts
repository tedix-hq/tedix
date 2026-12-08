import { startFixtureServer } from "./fixture-server";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { webkit, type Browser } from "playwright";

// Journey: a person opens Team's tedi list and opens a tedi. The whole list
// renders from one read with no per-row loading text, search and filter share
// a row, long names and roles stay readable, keyboard focus is visible, the
// detail header and tabs use plain names, and technical details stay folded
// until asked for. Runs in WebKit (Safari is the phone target) at 375px and
// 1280px, whose layouts differ.

const server = await startFixtureServer("/team");
const { origin } = server;
const evidenceDir = process.env.TEDIS_EVIDENCE_DIR;
let browser: Browser | undefined;
try {
	if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
	browser = await webkit.launch();
	for (const [width, height, theme] of [
		[375, 667, "dark"],
		[1280, 900, "light"],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height },
			colorScheme: theme,
			hasTouch: width < 640,
		});
		page.setDefaultTimeout(60_000);
		await page.addInitScript(
			(mode) => localStorage.setItem("tedix-os-theme", mode),
			theme,
		);
		await page.goto(`${origin}/team`);
		const list = page.locator('[data-slot="collection"][aria-label="Tedis"]');
		const row = list.locator("li").first();
		await row.waitFor();
		assert.doesNotMatch(
			await list.innerText(),
			/loading/i,
			"rows never show per-row loading text",
		);
		const search = page.getByRole("searchbox", { name: "Search tedis" });
		const filter = page.getByRole("combobox", { name: "Filter by status" });
		assert.equal(await filter.innerText(), "All statuses");
		assert(await search.isVisible());
		const searchBox = (await page
			.locator('[data-kumo-component="SearchInput"]')
			.boundingBox())!;
		const filterBox = (await filter.boundingBox())!;
		assert(
			Math.abs(searchBox.y - filterBox.y) < 3,
			"search and status share one row",
		);
		assert(
			Math.abs(searchBox.height - filterBox.height) < 3,
			"filter controls have consistent heights",
		);
		const link = row.getByRole("link");
		assert.equal(await row.getByRole("button").count(), 0, "a row is one link");
		await link.getByText("Active", { exact: true }).waitFor();
		await link.getByText(/GPT-6\.1 Terra/).waitFor();
		assert(
			!(await link.innerText()).includes("reddit-scout"),
			"slug does not repeat the name",
		);
		const clipped = await list
			.locator(".break-words")
			.evaluateAll((items) =>
				items.some((el) => el.scrollWidth > el.clientWidth + 1),
			);
		assert.equal(clipped, false, "long roles stay readable");
		const overflow = () =>
			page
				.locator("[data-slot=page]")
				.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
		assert.equal(await overflow(), false, "list has no horizontal overflow");
		await link.focus();
		assert.equal(
			await link.evaluate((el) => el.matches(":focus-visible, :focus")),
			true,
			"the row takes keyboard focus",
		);
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/after-roster-${width}-${theme}.png`,
				animations: "disabled",
				timeout: 120_000,
			});
		await link.click();
		await page
			.getByRole("heading", { name: "Configuration", exact: true })
			.waitFor();
		const tabs = await page
			.getByRole("tablist")
			.getByRole("tab")
			.allInnerTexts();
		assert.deepEqual(tabs, [
			"Overview",
			"Permissions",
			"Tool use",
			"Learning",
			"Memory",
			"Email",
			"Settings",
		]);
		const meta = page.locator(
			'[data-slot="page-header"] [data-slot="page-meta"]',
		);
		await meta.getByText("Active", { exact: true }).waitFor();
		const technical = page.getByRole("button", {
			name: "Technical details",
			exact: true,
		});
		assert.equal(await technical.getAttribute("aria-expanded"), "false");
		assert.equal(await overflow(), false, "detail has no horizontal overflow");
		if (evidenceDir)
			await page.screenshot({
				path: `${evidenceDir}/after-detail-${width}-${theme}.png`,
				animations: "disabled",
				timeout: 120_000,
			});
		await technical.click();
		await page.getByText(/^Tedi ID:/).waitFor();
		await page.getByRole("tab", { name: "Permissions", exact: true }).click();
		await page
			.getByRole("heading", { name: "Permissions", exact: true })
			.waitFor();
		await page
			.getByRole("heading", { name: "Track record", exact: true })
			.waitFor();
		await page.getByRole("tab", { name: "Settings", exact: true }).click();
		await page
			.locator('[data-slot="settings-section"]')
			.filter({
				has: page.getByRole("heading", { name: "Identity & personality" }),
			})
			.getByText(/^Role: /)
			.waitFor();
		await page.close();
		console.log(`PASS WebKit tedis ${width}×${height} ${theme}`);
	}
} finally {
	await browser?.close();
	await server.stop();
}
