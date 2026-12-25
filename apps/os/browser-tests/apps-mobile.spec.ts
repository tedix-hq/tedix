import assert from "node:assert/strict";
import { chromium, type Locator } from "playwright";
import { startFixtureServer } from "./fixture-server";

const provider = "ExampleEnterpriseDocumentManagementProvider";
const server = await startFixtureServer("/explore/apps");
const browser = await chromium.launch();
try {
	const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
	await page.route("**/api/rpc/{catalog,apps}/list", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		const catalog = body.json.apps;
		const app = (catalog ?? body.json.data)[0];
		app.name = provider;
		if (catalog) {
			app.developer = provider;
			app.healthStatus = "healthy";
		}
		await route.fulfill({ response, json: body });
	});

	for (const [path, selector] of [
		["/explore/apps", '[data-slot="card"]'],
		["/apps", "[data-app-row]"],
	] as const) {
		await page.goto(server.origin + path);
		const item = page.locator(selector).filter({ hasText: provider }).first();
		await item.waitFor();
		await page.evaluate(() => document.fonts.ready);
		const badges = item.locator('[data-slot="badge"] > *');
		assert.ok(await badges.count());
		assert.ok(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		async function assertFits(element: Locator) {
			const fits = await element.evaluate((node) => {
				const box = node.getBoundingClientRect();
				const parent = node
					.parentElement!.closest('a, [data-slot="banner"], [role="dialog"]')!
					.getBoundingClientRect();
				return (
					box.width > 0 &&
					box.left >= 0 &&
					box.left >= parent.left &&
					box.right <= parent.right &&
					box.right <= innerWidth &&
					node.scrollWidth <= node.clientWidth &&
					node.scrollHeight <= node.clientHeight
				);
			});
			assert.ok(fits, `${path}: clipped ${await element.textContent()}`);
		}
		for (const element of [
			item.getByText(provider, { exact: true }),
			path === "/explore/apps"
				? item.getByText(`by ${provider}`)
				: page.getByText(`${provider} needs setup`, { exact: true }),
			...(await badges.all()),
		]) {
			await assertFits(element);
		}
		if (path === "/apps") {
			await item.getByLabel(`Actions for ${provider}`).click();
			await page.getByText("Technical details", { exact: true }).click();
			await assertFits(page.getByText(`Technical details · ${provider}`));
		}
	}
} finally {
	await browser.close();
	await server.stop();
}
