import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on desktop and phone, organization and personal account lists
// show state before details. The account menu and Connect/Disconnect dialogs
// remain reachable, and cancelling Disconnect restores focus.
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/account-list/", import.meta.url).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
try {
	for (const [width, theme] of [
		[375, "dark"],
		[1280, "light"],
	] as const)
		for (const [path, owner] of [
			["/admin/connections", "organization"],
			["/account/connections", "personal"],
		] as const) {
			const label = `${owner}/${width}/${theme}`;
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				colorScheme: theme,
				reducedMotion: "reduce",
			});
			await page.goto(`${server.origin}${path}`);
			const rows = page.locator(
				'[aria-label="Connected accounts"] > li[data-account-group]',
			);
			await rows.first().waitFor();
			await page.evaluate(() => document.fonts.ready);

			const target = owner === "organization" ? "Pricewise" : "Google Calendar";
			const targetRow = page.locator("li[data-account-group]", {
				has: page.getByRole("button", { name: `${target} details` }),
			});
			const summary = targetRow.locator('[data-slot="section-header"]').first();
			await summary.locator("[data-account-status]").waitFor();
			assert.equal(
				await summary.evaluate((node) =>
					Boolean(
						node
							.querySelector("[data-account-status]")!
							.compareDocumentPosition(node.querySelector("button")!) &
						Node.DOCUMENT_POSITION_FOLLOWING,
					),
				),
				true,
				`${label}: account state precedes details`,
			);
			await targetRow
				.getByRole("button", { name: `${target} details` })
				.click();
			const actions = targetRow
				.getByRole("button", { name: new RegExp(`^Actions for ${target}`) })
				.first();
			const hitArea = await actions.boundingBox();
			assert.ok(
				hitArea &&
					(width !== 375 || (hitArea.width >= 44 && hitArea.height >= 44)),
				`${label}: actions button is visible and has a 44px target on phones`,
			);
			// The menu opens from the keyboard and Escape returns focus to its button.
			await actions.focus();
			await actions.press("Enter");
			const disconnect = page.getByRole("menuitem", { name: "Disconnect" });
			await disconnect.waitFor();
			await page.keyboard.press("Escape");
			await disconnect.waitFor({ state: "hidden" });
			await page.waitForFunction(
				(name) => document.activeElement?.getAttribute("aria-label") === name,
				await actions.getAttribute("aria-label"),
			);
			// Cancelling the Disconnect confirmation also returns focus there.
			await actions.press("Enter");
			await disconnect.click();
			const confirmation = page.getByRole("alertdialog", {
				name: new RegExp(`^Disconnect ${target}`),
			});
			await confirmation.getByRole("button", { name: "Cancel" }).click();
			await confirmation.waitFor({ state: "hidden" });
			await page.waitForFunction(
				(name) => document.activeElement?.getAttribute("aria-label") === name,
				await actions.getAttribute("aria-label"),
			);
			if (owner === "personal") {
				// A never-connected app opens its Connect dialog from the collapsed list.
				await page
					.getByRole("button", { name: /Available to connect/ })
					.click();
				const gmail = page.locator('[data-account-group="google-gmail"]');
				await gmail.getByRole("button", { name: "Connect" }).click();
				const dialog = page.getByRole("dialog");
				await dialog.getByText("What Tedix can do with it").waitFor();
				await dialog.getByText("Approval required:", { exact: true }).waitFor();
				await dialog.getByRole("button", { name: "Cancel" }).click();
				await dialog.waitFor({ state: "hidden" });
			}

			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - innerWidth,
			);
			assert.equal(overflow, 0, `${label}: horizontal overflow`);
			await page.screenshot({
				path: `${evidence}${owner}-${width}-${theme}.png`,
				fullPage: true,
			});
			await page.close();
		}
	console.log(
		`PASS: organization and personal account lists on desktop and phone; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
