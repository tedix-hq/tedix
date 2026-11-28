import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

/**
 * The connections area is three tabs (Apps, Accounts, Skills). Apps holds the
 * apps in use and the catalog; Accounts holds the organization's and your own
 * accounts. The gateway is a line on Apps.
 */
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/connections-area/", import.meta.url).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
let checks = 0;
try {
	for (const [width, theme] of [
		[375, "dark"],
		[1280, "light"],
	] as const) {
		const page = await browser.newPage({
			viewport: { width, height: 900 },
			colorScheme: theme,
			reducedMotion: "reduce",
		});
		for (const [path, tab, view] of [
			["/apps", "Apps", "In use"],
			["/explore/apps", "Apps", "Browse and add"],
			["/admin/connections", "Accounts", "Organization"],
			["/account/connections", "Accounts", "Only you"],
		] as const) {
			const label = `${path} ${width}/${theme}`;
			await page.goto(`${server.origin}${path}`);
			const subnav = page.locator("[data-capability-subnav]");
			await subnav.waitFor();
			assert.equal(
				(await subnav.locator('[aria-current="page"]').innerText()).trim(),
				view,
				`${label}: current view`,
			);
			const rail = page.locator("[data-capability-nav]");
			await rail.waitFor();
			assert.deepEqual(
				(await rail.locator("a").allInnerTexts()).map((text) => text.trim()),
				["Apps", "Accounts", "Skills"],
				`${label}: three tabs`,
			);
			assert.equal(
				(await rail.locator('[aria-current="page"]').innerText()).trim(),
				tab,
				`${label}: current tab`,
			);
			const text = await page.locator("body").innerText();
			for (const old of [
				"Installed apps",
				"Connected accounts",
				"Shared connection",
			])
				assert.ok(
					!text.includes(old) ||
						path.startsWith("/admin") ||
						path.startsWith("/account"),
					`${label}: old tab "${old}" is gone`,
				);
			if (path === "/apps")
				assert.ok(
					!(await page.locator("[data-gateway-line]").count()) ||
						(await page.locator("[data-gateway-line]").innerText()).includes(
							"Gateway details",
						),
					`${label}: gateway is a quiet line`,
				);
			assert.equal(
				await page.evaluate(
					() => document.documentElement.scrollWidth - innerWidth,
				),
				0,
				`${label}: horizontal overflow`,
			);
			await page.screenshot({
				path: `${evidence}${path.replaceAll("/", "_")}-${width}-${theme}.png`,
			});
			checks += 1;
		}
		await page.close();
	}

	async function tabToHref(page: import("playwright").Page, href: string) {
		for (let step = 0; step < 60; step += 1) {
			await page.keyboard.press("Tab");
			const matched = await page.evaluate((target) => {
				const active = document.activeElement;
				return (
					active instanceof HTMLAnchorElement &&
					active.closest("[data-capability-nav]") !== null &&
					active.getAttribute("href") === target
				);
			}, href);
			if (matched) return;
		}
		throw new Error(`Keyboard Tab did not reach ${href} in capability nav`);
	}

	for (const width of [390, 767, 768]) {
		const page = await browser.newPage({
			viewport: { width, height: 844 },
			reducedMotion: "reduce",
		});
		await page.goto(`${server.origin}/admin/connections`);
		const rail = page.locator("[data-capability-nav]");
		const subnav = page.locator("[data-capability-subnav]");
		await rail.waitFor();
		await subnav.waitFor();
		assert.deepEqual(
			(await rail.locator("a").allInnerTexts()).map((text) => text.trim()),
			["Apps", "Accounts", "Skills"],
			`/admin/connections ${width}: capability nav links`,
		);
		assert.equal(
			(await subnav.locator('[aria-current="page"]').innerText()).trim(),
			"Organization",
			`/admin/connections ${width}: account owner indication`,
		);
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
			0,
			`/admin/connections ${width}: horizontal overflow`,
		);
		await page.screenshot({
			path: `${evidence}_admin_connections-${width}.png`,
		});

		// Apps and Skills are keyboard reachable via Tab + Enter and Back returns.
		await tabToHref(page, "/apps");
		await page.keyboard.press("Enter");
		await page.waitForURL((url) => url.pathname === "/apps");
		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/admin/connections");
		await subnav.waitFor();
		assert.equal(
			(await subnav.locator('[aria-current="page"]').innerText()).trim(),
			"Organization",
			`/admin/connections ${width}: owner indication after Back from Apps`,
		);

		await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
		await tabToHref(page, "/skills");
		await page.keyboard.press("Enter");
		await page.waitForURL((url) => url.pathname === "/skills");
		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/admin/connections");
		await subnav.waitFor();
		assert.equal(
			(await subnav.locator('[aria-current="page"]').innerText()).trim(),
			"Organization",
			`/admin/connections ${width}: owner indication after Back from Skills`,
		);

		// Personal route keeps capability nav, owner indication, no overflow, and Back.
		await subnav.locator('a[href="/account/connections"]').click();
		await page.waitForURL((url) => url.pathname === "/account/connections");
		await rail.waitFor();
		await subnav.waitFor();
		assert.deepEqual(
			(await rail.locator("a").allInnerTexts()).map((text) => text.trim()),
			["Apps", "Accounts", "Skills"],
			`/account/connections ${width}: capability nav links`,
		);
		assert.equal(
			(await subnav.locator('[aria-current="page"]').innerText()).trim(),
			"Only you",
			`/account/connections ${width}: account owner indication`,
		);
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
			0,
			`/account/connections ${width}: horizontal overflow`,
		);
		await page.screenshot({
			path: `${evidence}_account_connections-${width}.png`,
		});

		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/admin/connections");
		await subnav.waitFor();
		assert.equal(
			(await subnav.locator('[aria-current="page"]').innerText()).trim(),
			"Organization",
			`/admin/connections ${width}: owner indication after Back from personal`,
		);
		checks += 2;
		await page.close();
	}
	console.log(
		`PASS: connections area ${checks} views; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
