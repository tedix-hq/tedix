import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a desktop, someone moves between the Agents tabs (Needs you,
// Sessions, Runners, Capacity, Budgets) by arrow keys, Enter and clicks, opens the More
// views menu, and Back returns them to the exact Sessions view. On a phone, an
// organization without the Office, Agents and Outbound apps sees only Runners
// Capacity and Budgets as 44px tabs, More views offers only what it can open and closes
// after a choice, and the Agents app explains it is unavailable.
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/agent-navigation/", import.meta.url).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
try {
	const width = 1280;
	const page = await browser.newPage({ viewport: { width, height: 900 } });
	await page.goto(`${server.origin}/work?app=office`);
	const nav = page.getByRole("navigation", { name: "Agents", exact: true });
	await page.locator('[data-workspace-app-entry="office"]').waitFor();
	assert.deepEqual(await nav.getByRole("tab").allTextContents(), [
		"Needs you",
		"Sessions",
		"Runners",
		"Capacity",
		"Budgets",
	]);
	assert.equal(
		await nav.locator('[aria-current="page"]').innerText(),
		"Needs you",
	);
	for (const link of await nav.getByRole("tab").all()) {
		const bounds = await link.boundingBox();
		assert.ok(
			bounds && bounds.height >= 36,
			"Tabs need the shared desktop height",
		);
	}
	await page.screenshot({
		path: `${evidence}/agents-tabs-for-you-${width}.png`,
	});
	await page.emulateMedia({ reducedMotion: "reduce" });
	assert.equal(
		await nav
			.getByRole("tablist")
			.evaluate((list) => getComputedStyle(list).scrollBehavior),
		"auto",
	);
	const firstTab = nav.getByRole("tab", { name: "Needs you", exact: true });
	await firstTab.focus();
	await page.keyboard.press("ArrowRight");
	assert.equal(
		await nav
			.getByRole("tab", { name: "Sessions", exact: true })
			.evaluate((tab) => tab === document.activeElement),
		true,
	);
	assert.equal(
		await nav
			.getByRole("tab", { name: "Sessions", exact: true })
			.evaluate((tab) => tab.tagName),
		"A",
	);
	await page.keyboard.press("Enter");
	await page.locator('[data-workspace-app-entry="agents"]').waitFor();
	assert.equal(
		await page.locator('[data-workspace-app-entry="office"]').count(),
		0,
	);
	assert.equal(
		await nav.locator('[aria-current="page"]').innerText(),
		"Sessions",
	);
	assert.match(new URL(page.url()).searchParams.get("app")!, /^[a-f0-9-]{36}$/);
	const sessionsUrl = page.url();
	await page.screenshot({
		path: `${evidence}/agents-tabs-sessions-${width}.png`,
	});
	await nav.getByRole("tab", { name: "Runners", exact: true }).click();
	await page
		.getByRole("heading", { level: 1, name: "Runners", exact: true })
		.waitFor();
	assert.equal(await page.locator("[data-workspace-app-entry]").count(), 0);
	assert.equal(
		await nav.locator('[aria-current="page"]').innerText(),
		"Runners",
	);
	assert.ok(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	);
	await page.screenshot({
		path: `${evidence}/agents-tabs-runners-${width}.png`,
	});
	await nav.getByRole("tab", { name: "Capacity", exact: true }).click();
	await page
		.getByRole("heading", { level: 1, name: "Capacity", exact: true })
		.waitFor();
	assert.equal(await page.locator("[data-workspace-app-entry]").count(), 0);
	assert.equal(
		await nav.locator('[aria-current="page"]').innerText(),
		"Capacity",
		"Budgets",
	);
	assert.ok(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	);
	await page.screenshot({
		path: `${evidence}/agents-tabs-capacity-${width}.png`,
	});
	await page
		.getByRole("button", { name: "More views: Capacity", exact: true })
		.click();
	const menu = page.getByRole("menu");
	const capacity = menu.getByRole("menuitem", {
		name: "Capacity",
		exact: true,
	});
	assert.equal(await capacity.getAttribute("aria-current"), "page");
	assert.equal(await page.title(), "Capacity · Work · Tedix OS");
	assert.equal(new URL(page.url()).searchParams.has("view"), false);
	assert.equal(await menu.locator('[data-work-view="agents"]').count(), 1);
	// Every entry is named by its view; the sentence under it is its description.
	const items = menu.getByRole("menuitem");
	assert.equal(
		await menu.getByRole("menuitem", { name: /\S/ }).count(),
		await items.count(),
	);
	const outbound = menu.getByRole("menuitem", {
		name: "Outbound review",
		exact: true,
	});
	assert.equal(await outbound.count(), 1);
	assert.equal(
		await outbound.evaluate(
			(item) =>
				document.getElementById(item.getAttribute("aria-describedby")!)
					?.textContent,
		),
		"Messages and documents to check before they go out.",
	);
	await page.keyboard.press("Escape");
	await page.goBack();
	await page
		.getByRole("heading", { level: 1, name: "Runners", exact: true })
		.waitFor();
	await page.goBack();
	await page.locator('[data-workspace-app-entry="agents"]').waitFor();
	assert.equal(page.url(), sessionsUrl);
	assert.equal(
		await nav.locator('[aria-current="page"]').innerText(),
		"Sessions",
	);
	await page.goto(`${server.origin}/work/capacity?view=resources`);
	await page.getByRole("heading", { name: "Capacity", exact: true }).waitFor();
	assert.equal(new URL(page.url()).searchParams.has("view"), false);
	await page.getByRole("link", { name: "Brain", exact: true }).click();
	await page.getByRole("heading", { name: "Brain", exact: true }).waitFor();
	await page.waitForFunction(() => document.title === "Brain · Tedix OS");
	await page.getByRole("link", { name: "Workspaces", exact: true }).click();
	await page
		.locator('a[href="/workspace/00000030-0000-4000-8000-000000000001"]')
		.first()
		.click();
	await page
		.getByRole("heading", { name: "Reddit opportunities", exact: true })
		.waitFor();
	await page.waitForFunction(
		() => document.title === "Reddit opportunities · Tedix OS",
	);
	await page.close();

	// A phone in an organization without the Office, Agents and Outbound apps.
	const unavailable = await browser.newPage({
		viewport: { width: 375, height: 900 },
	});
	await unavailable.route(
		"**/osWorkspaces/gadgets/workApps**",
		async (route) => {
			const response = await route.fetch();
			const body = await response.json();
			body.json.items = body.json.items.filter(
				(item: { currentRevision: { manifest: { entry: string } } }) =>
					![
						"tedix:app/office",
						"tedix:app/agents",
						"tedix:app/outbound-review",
					].includes(item.currentRevision.manifest.entry),
			);
			await route.fulfill({ response, json: body });
		},
	);
	await unavailable.goto(`${server.origin}/work/capacity`);
	const restrictedNav = unavailable.getByRole("navigation", {
		name: "Agents",
		exact: true,
	});
	await restrictedNav.waitFor();
	assert.deepEqual(await restrictedNav.getByRole("tab").allTextContents(), [
		"Runners",
		"Capacity",
		"Budgets",
	]);
	for (const tab of await restrictedNav.getByRole("tab").all()) {
		const bounds = await tab.boundingBox();
		assert.ok(
			bounds && bounds.height >= 44,
			"Agents tabs are 44px targets on a phone",
		);
	}
	// The menu offers only what this organization can open.
	await unavailable
		.getByRole("button", { name: "More views: Capacity", exact: true })
		.click();
	const restrictedMenu = unavailable.getByRole("menu");
	await restrictedMenu
		.getByRole("menuitem", { name: "Capacity", exact: true })
		.waitFor();
	assert.equal(
		await restrictedMenu
			.locator('[data-work-view="agents"], [data-work-view="outbound"]')
			.count(),
		0,
	);
	for (const name of ["Projects", "Goals"]) {
		await restrictedMenu.getByRole("menuitem", { name, exact: true }).click();
		await unavailable
			.getByRole("heading", { level: 1, name, exact: true })
			.waitFor();
		assert.equal(
			await unavailable
				.getByText("This app is not available in your workspaces.")
				.count(),
			0,
		);
		// Choosing a view closes the menu instead of covering the page.
		await restrictedMenu.waitFor({ state: "detached" });
		await unavailable
			.getByRole("button", { name: `More views: ${name}`, exact: true })
			.click();
		await restrictedMenu
			.getByRole("menuitem", { name: "Capacity", exact: true })
			.waitFor();
	}
	await unavailable.keyboard.press("Escape");
	await unavailable.goto(`${server.origin}/work?view=deck`);
	const deckViews = unavailable.getByRole("group", {
		name: "Decisions view",
		exact: true,
	});
	await deckViews.waitFor();
	for (const name of ["For you", "Everything waiting", "Decision history"])
		assert.equal(
			await deckViews.getByRole("button", { name, exact: true }).count(),
			1,
			`${name} needs an accessible name`,
		);
	await unavailable.goto(`${server.origin}/work?app=agents`);
	await unavailable
		.getByText("This app is not available in your workspaces.", {
			exact: true,
		})
		.waitFor();
	assert.equal(
		await unavailable.locator("[data-workspace-app-entry]").count(),
		0,
	);
	assert.equal(
		await unavailable
			.getByRole("navigation", { name: "Agents", exact: true })
			.count(),
		0,
	);
	await unavailable.close();
	console.log(
		"PASS: unified Agents navigation on a desktop, and unavailable apps on a phone",
	);
} finally {
	await browser.close();
	await server.stop();
}
