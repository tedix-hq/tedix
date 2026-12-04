import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person opens an app's Settings on a phone and a desktop; a long
// unbroken MCP server name wraps inside its row instead of widening the page,
// the section links sit above the forms on a phone and beside them on a
// desktop, where jumping to a section keeps the resource tabs in view, and
// typed tedi tags become chips. The fixture app carries no mcpConfig, so the
// spec injects one through the same response envelope the page already reads.
const APP_SETTINGS = "/apps/00000080-0000-4000-8000-000000000001/settings";
const SERVER_NAME =
	"samplewarehousetelemetrymcpserverwithanunreasonablylongunbrokenname0123456789abcdef";
const server = await startFixtureServer("/");
const shots = process.env.TEDIX_SCREENSHOT_DIR;
if (shots) await mkdir(shots, { recursive: true });

let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	for (const [width, theme] of [
		[390, "dark"],
		[1280, "light"],
	] as const) {
		const label = `${width}/${theme}`;
		const page = await browser.newPage({
			viewport: { width, height: 844 },
			isMobile: width === 390,
			hasTouch: width === 390,
			colorScheme: theme,
		});
		page.setDefaultTimeout(20_000);
		await page.route("**/*", async (route) => {
			const url = new URL(route.request().url());
			if (url.origin !== server.origin) return route.abort("blockedbyclient");
			if (url.pathname.endsWith("/apps/getByIdWithTools")) {
				const response = await route.fetch();
				const body = await response.json();
				body.json.app.metadata = {
					mcpConfig: {
						serverName: SERVER_NAME,
						authMode: "authenticated",
						toolTimeout: 30000,
						assignmentConfig: { mode: "profile-default" },
					},
				};
				return route.fulfill({ response, json: body });
			}
			if (url.pathname.endsWith("/userSettings/getPreferences")) {
				const response = await route.fetch();
				const body = await response.json();
				body.json.preferences.theme = theme;
				return route.fulfill({ response, json: body });
			}
			return route.continue();
		});
		await page.goto(`${server.origin}${APP_SETTINGS}`);
		const name = page.getByText(SERVER_NAME, { exact: true });
		await name.waitFor();
		await page.evaluate(() => document.fonts.ready);
		const geometry = await page.evaluate(() => {
			const root = document.querySelector<HTMLElement>(
				'.route-content [data-slot="page"]',
			);
			return {
				theme: document.documentElement.dataset.mode,
				viewport: innerWidth,
				clientWidth: document.documentElement.clientWidth,
				scrollWidth: document.documentElement.scrollWidth,
				root: root && {
					clientWidth: root.clientWidth,
					scrollWidth: root.scrollWidth,
				},
			};
		});
		assert.equal(geometry.theme, theme, `${label}: theme applied`);
		assert(
			geometry.scrollWidth <= geometry.clientWidth + 1,
			`${label}: no horizontal page overflow ${JSON.stringify(geometry)}`,
		);
		assert(geometry.root, `${label}: page scroll root missing`);
		assert(
			geometry.root.scrollWidth <= geometry.root.clientWidth + 1,
			`${label}: no horizontal content scroll ${JSON.stringify(geometry)}`,
		);
		const box = await name.boundingBox();
		assert(box, `${label}: server name not rendered`);
		assert(
			box.x >= -1 && box.x + box.width <= geometry.clientWidth + 1,
			`${label}: server name stays inside the viewport ${JSON.stringify(box)}`,
		);
		for (const title of [
			"Eligible capability profiles",
			"Registration Status",
		]) {
			const heading = page.getByText(title, { exact: true });
			await heading.waitFor();
			const gap = await heading.evaluate(
				(node) =>
					node.nextElementSibling!.getBoundingClientRect().top -
					node.getBoundingClientRect().bottom,
			);
			assert(
				gap >= 3,
				`${label}: ${title} description has a visible gap (${gap})`,
			);
		}
		const profiles = page.getByRole("switch", {
			name: /capability profile$/,
		});
		assert(
			(await profiles.count()) > 0,
			`${label}: capability profiles rendered`,
		);
		for (const profile of await profiles.all()) {
			const gap = await profile.evaluate((node) => {
				const text = node.previousElementSibling!;
				return (
					text.children[1].getBoundingClientRect().top -
					text.children[0].getBoundingClientRect().bottom
				);
			});
			assert(
				gap >= 3,
				`${label}: capability name and permissions have a visible gap (${gap})`,
			);
		}
		const sections = page.getByRole("navigation", {
			name: "App settings sections",
		});
		const firstSection = page.locator("#app-settings-gateway");
		const railBox = await sections.boundingBox();
		const formBox = await firstSection.boundingBox();
		assert(railBox && formBox);
		if (width > 1000) {
			// Desktop: the rail sits beside the forms and jumps keep tabs in view.
			assert(
				railBox.x >= formBox.x + formBox.width,
				"The section rail sits beside the forms",
			);
			const mcpLink = sections.getByRole("link", { name: "MCP & access" });
			await mcpLink.click();
			await page.waitForURL((url) => url.hash === "#app-settings-mcp");
			await mcpLink.and(page.locator('[aria-current="true"]')).waitFor();
			assert.equal(await page.evaluate(() => window.scrollY), 0);
			await page.mouse.move(0, 0);
			const selectedTab = page.getByRole("tab", {
				name: "Settings",
				selected: true,
			});
			const tabBox = await selectedTab.boundingBox();
			assert(
				tabBox && tabBox.y >= 0 && tabBox.y < 125,
				"The resource tabs stay visible when navigating sections",
			);
			const sectionBox = await page.locator("#app-settings-mcp").boundingBox();
			assert(
				tabBox && sectionBox && sectionBox.y >= tabBox.y + tabBox.height + 12,
				"The destination stays clear of the pinned resource tabs",
			);
		} else {
			assert(
				railBox.y < formBox.y,
				"The section links stay above the forms on phones",
			);
		}
		if (shots)
			await page.screenshot({
				path: `${shots}/resource-settings-${width}-${theme}.png`,
			});
		// Typing tags is the same at every width; check it once, on the phone.
		if (width < 1000) {
			const tags = page.getByRole("textbox", { name: "Required tedi tags" });
			await tags.pressSequentially("platform,remote");
			await tags.press("Enter");
			await page.getByRole("button", { name: "Remove platform" }).waitFor();
			await page.getByRole("button", { name: "Remove remote" }).waitFor();
			assert.equal(
				await tags.inputValue(),
				"",
				`${label}: both tags were added`,
			);
		}
		// Drop route handlers first: a request still in flight must not
		// reach route.fetch() after the context is gone.
		await page.unrouteAll({ behavior: "ignoreErrors" });
		await page.close();
		console.log(`app settings mcp ${label}: ok`);
	}
} finally {
	await browser?.close();
	await server.stop();
}
