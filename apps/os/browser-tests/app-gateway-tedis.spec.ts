import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, a person adds a tedi under App Settings > Tedis on this
// gateway; the picker and Add button fit the screen as 44px targets, and the
// added tedi is saved and listed. One phone pass: the add row only risks
// overflowing on a narrow screen.
const GATEWAY_SETTINGS = "/apps/00000080-0000-4000-8000-000000000004/settings";
const server = await startFixtureServer("/");

let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	const width = 375;
	const label = `${width}`;
	const page = await browser.newPage({
		viewport: { width, height: 812 },
		isMobile: true,
		hasTouch: true,
	});
	page.setDefaultTimeout(20_000);
	await page.route("**/*", (route) =>
		new URL(route.request().url()).origin === server.origin
			? route.continue()
			: route.abort("blockedbyclient"),
	);
	await page.goto(`${server.origin}${GATEWAY_SETTINGS}`);
	const section = page
		.locator("section, [data-slot='page-section']")
		.filter({ hasText: "Tedis on this gateway" })
		.last();
	await page.getByText("Tedis on this gateway", { exact: true }).waitFor();
	await section.scrollIntoViewIfNeeded();
	await page.evaluate(() => document.fonts.ready);

	const picker = page.getByRole("combobox", { name: "Tedi to add" });
	const add = page.getByRole("button", { name: "Add tedi" });
	await picker.waitFor();
	const geometry = await page.evaluate(() => ({
		clientWidth: document.documentElement.clientWidth,
		scrollWidth: document.documentElement.scrollWidth,
	}));
	assert(
		geometry.scrollWidth <= geometry.clientWidth + 1,
		`${label}: no horizontal page overflow ${JSON.stringify(geometry)}`,
	);
	for (const [name, control] of [
		["picker", picker],
		["add", add],
	] as const) {
		const box = await control.boundingBox();
		assert(box, `${label}: ${name} not rendered`);
		assert(
			box.x >= -1 && box.x + box.width <= geometry.clientWidth + 1,
			`${label}: ${name} stays inside the viewport ${JSON.stringify(box)}`,
		);
		assert(box.height >= 43, `${label}: ${name} is a 44 px touch target`);
	}

	// The fixture server keeps saved state across pages: compare counts.
	const removeButtons = page.getByRole("button", {
		name: /from this gateway$/,
	});
	const before = await removeButtons.count();
	await picker.click();
	await page.getByRole("option").first().click();
	await add.click();
	await page.getByText("Gateway tedis saved").first().waitFor();
	await page.waitForFunction(
		(count) =>
			document.querySelectorAll('[aria-label$="from this gateway"]').length ===
			count,
		before + 1,
	);
	await page.unrouteAll({ behavior: "ignoreErrors" });
	await page.close();
	console.log(`app gateway tedis ${label}: ok`);
} finally {
	await browser?.close();
	await server.stop();
}
