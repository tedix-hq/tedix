import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { webkit } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a WebKit phone, someone opens the organization list; a saved
// logo loads, a missing or broken logo falls back to initials at the same
// size, and an organization still setting up keeps its name readable beside
// "Provisioning". Links and search are owned by
// src/account/organization-launcher-page.test.tsx.
const fixture = "/browser-tests/organization-launcher.html";
const server = await startFixtureServer(fixture);
const evidence = process.env.TEDIX_SCREENSHOT_DIR;
if (evidence) await mkdir(evidence, { recursive: true });

try {
	const width = 375;
	const theme = "dark";
	const browser = await webkit.launch();
	try {
		const page = await browser.newPage({
			viewport: { width, height: 900 },
			colorScheme: theme,
			reducedMotion: "reduce",
		});
		const label = `${webkit.name()} ${width} ${theme}`;
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await page.route("**/fixture-logo.svg", (route) =>
			route.fulfill({
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#2563eb"/><path d="M8 16h16M16 8v16" stroke="white" stroke-width="4"/></svg>',
			}),
		);
		await page.route("**/fixture-broken-logo.png", (route) =>
			route.fulfill({ status: 404, body: "Missing" }),
		);
		await page.goto(`${server.origin}${fixture}?theme=${theme}`);
		await page.getByRole("heading", { name: "Organizations" }).waitFor();
		const row = (name: string) => page.locator("li").filter({ hasText: name });
		const saved = row("Saved Logo").locator("img");
		await saved.waitFor();
		await page.waitForFunction(() => {
			const image = document.querySelector<HTMLImageElement>(
				'img[src="/fixture-logo.svg"]',
			);
			return image?.complete && image.naturalWidth > 0;
		});
		await row("Broken Logo").locator("img").waitFor({ state: "detached" });
		for (const name of ["Missing Logo", "Broken Logo", "Setting Up"]) {
			assert.equal(
				await row(name).locator("img").count(),
				0,
				`${label}: ${name} no failed image`,
			);
			assert.equal(
				await row(name).locator('[data-entity-kind="workspace"]').innerText(),
				name
					.split(" ")
					.map((word) => word[0])
					.join(""),
				`${label}: ${name} fallback`,
			);
		}
		for (const avatar of await page
			.locator('[data-entity-kind="workspace"]')
			.all()) {
			const bounds = await avatar.boundingBox();
			assert(
				bounds && bounds.width === 32 && bounds.height === 32,
				`${label}: stable logo dimensions`,
			);
			assert.equal(await avatar.getAttribute("aria-hidden"), "true");
		}
		assert.equal(
			await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			),
			0,
			`${label}: no horizontal overflow`,
		);
		await page.evaluate(() => document.fonts.ready);
		const settingUpName = await row("Setting Up")
			.getByText("Setting Up", { exact: true })
			.boundingBox();
		const provisioning = await row("Setting Up")
			.getByText("Provisioning", { exact: true })
			.boundingBox();
		assert(
			settingUpName && settingUpName.width > 50,
			`${label}: disabled name remains readable`,
		);
		assert(
			provisioning &&
				(provisioning.y >= settingUpName.y + settingUpName.height ||
					provisioning.x >= settingUpName.x + settingUpName.width),
			`${label}: provisioning does not cover the name`,
		);
		if (evidence)
			await page.screenshot({
				path: `${evidence}/chooser-${webkit.name()}-${width}-${theme}.png`,
				fullPage: true,
			});
		assert.deepEqual(errors, [], `${label}: no page errors`);
		await page.close();
	} finally {
		await browser.close();
	}
	console.log(
		"PASS: organization list logos, missing/broken fallback, provisioning and fit; WebKit phone",
	);
} finally {
	await server.stop();
}
