import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, an admin opens an organization account's details and
// cancels Disconnect with focus restored. A person can do the same for a
// personal account, cancel Connect, and switch to an account hidden by In use.
const evidence =
	process.env.TEDIX_SCREENSHOT_DIR ??
	new URL("../node_modules/.cache/account-list/", import.meta.url).pathname;
await mkdir(evidence, { recursive: true });
const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
const width = 375;
const theme = "dark";
try {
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
		const rows = page
			.getByRole("list", { name: "Connected accounts", exact: true })
			.getByRole("listitem");
		await rows.first().waitFor();
		await page.evaluate(() => document.fonts.ready);

		const target = owner === "organization" ? "Pricewise" : "Google Calendar";
		const summary = page.getByRole("button", {
			name:
				owner === "organization"
					? /^Pricewise details$/
					: /^Google Calendar(?: Default account)? details$/,
		});
		const targetRow = rows.filter({ has: summary });
		const statusPill = summary.locator("[data-account-status] > *");
		const usage = summary.getByText("Used by 1 app", { exact: true });
		const [statusBox, usageBox] = await Promise.all([
			statusPill.boundingBox(),
			usage.boundingBox(),
		]);
		assert.ok(statusBox && usageBox);
		assert.ok(
			Math.abs(
				statusBox.y + statusBox.height / 2 - (usageBox.y + usageBox.height / 2),
			) <= 2,
			`${label}: status and usage share one line`,
		);
		const actions = targetRow.getByRole("button", {
			name: new RegExp(`^Actions for ${target}`),
		});
		const hitArea = await actions.boundingBox();
		assert.ok(
			hitArea && hitArea.width >= 44 && hitArea.height >= 44,
			`${label}: actions button is a 44px target`,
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
			await page.getByRole("button", { name: /Available to connect/ }).click();
			const gmail = page.locator('[data-account-group="google-gmail"]');
			await gmail.getByRole("button", { name: "Connect" }).click();
			const dialog = page.getByRole("dialog");
			await dialog.getByText("What Tedix can do with it").waitFor();
			await dialog.getByText("Approval required:", { exact: true }).waitFor();
			await dialog.getByRole("button", { name: "Cancel" }).click();
			await dialog.waitFor({ state: "hidden" });

			const workAccount = page.getByRole("button", {
				name: "Google Calendar Work details",
				exact: true,
			});
			await workAccount.waitFor();
			await page.getByRole("tab", { name: "In use", exact: true }).click();
			await workAccount.waitFor({ state: "hidden" });
		}

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth - innerWidth,
		);
		assert.equal(overflow, 0, `${label}: horizontal overflow`);
		await page.screenshot({
			path: `${evidence}/${owner}-list-${width}-${theme}.png`,
		});
		await summary.click();
		const panel = page.getByRole("dialog", { name: target, exact: true });
		await panel
			.getByRole("heading", { name: "Approvals", exact: true })
			.waitFor();
		const access = panel.getByRole("region", { name: "Access", exact: true });
		await access.getByRole("switch").first().waitFor();
		assert.equal(
			await panel
				.getByRole("heading", { name: "Used by", exact: true })
				.count(),
			1,
		);
		assert.equal(await access.getByRole("button", { name: /Save/ }).count(), 0);
		const advanced = panel.getByRole("button", {
			name: "Advanced",
			exact: true,
		});
		assert.equal(await advanced.getAttribute("aria-expanded"), "false");
		assert.equal(
			await panel.getByRole("button", { name: "Check MCP services" }).count(),
			0,
		);
		await page.screenshot({
			path: `${evidence}/${owner}-detail-${width}-${theme}.png`,
		});
		await advanced.click();
		const mcp = panel.getByRole("button", {
			name: "Check MCP services",
			exact: true,
		});
		await mcp.waitFor();
		assert.equal(await mcp.count(), 1);
		assert.equal(
			await panel.evaluate(
				(element) => element.scrollWidth - element.clientWidth,
			),
			0,
		);
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "hidden" });
		assert.ok(
			await summary.evaluate((element) => element === document.activeElement),
		);
		if (owner === "personal") {
			await summary.click();
			const picker = panel.getByRole("combobox", { name: "Choose an account" });
			assert.ok(await picker.isVisible(), "In use keeps the account picker");
			await picker.click();
			const work = page.getByRole("option", { name: "Work", exact: true });
			await work.waitFor();
			await page.screenshot({
				path: `${evidence}/personal-picker-in-use-${width}-${theme}.png`,
			});
			await work.click();
			await picker.getByText("Work", { exact: true }).waitFor();
		}
		await page.close();
	}
	console.log(
		`PASS: organization and personal account details and actions on a phone; screenshots in ${evidence}`,
	);
} finally {
	await browser.close();
	await server.stop();
}
