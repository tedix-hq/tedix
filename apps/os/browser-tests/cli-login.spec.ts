import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: a person approves a CLI sign-in on a narrow phone and a desktop;
// the tall permissions form scrolls so every control is reachable, choosing
// organizations keeps the Edit and Review footer inside the screen (stacked on
// the phone, side by side on the desktop), and long organization names show in
// full in both pickers.
const server = await startFixtureServer("/browser-tests/cli-login.html");
const browser = await chromium.launch();
const started = performance.now();
try {
	for (const [width, theme] of [
		[320, "dark"],
		[1280, "light"],
	] as const) {
		const page = await browser.newPage({
			// A 900px-tall window cannot fit the default permissions form; the
			// page must scroll so every control stays reachable.
			viewport: { width, height: 900 },
			colorScheme: theme,
		});
		await page.addInitScript((mode) => {
			document.addEventListener("DOMContentLoaded", () => {
				document.documentElement.dataset.mode = mode;
			});
		}, theme);
		await page.goto(
			`${server.origin}/browser-tests/cli-login.html?port=42123&state=fixture`,
		);
		const choose = page.getByRole("button", {
			name: "Choose organizations",
			exact: true,
		});
		assert(
			await page.evaluate(() => {
				const main = document.querySelector("main.cli-authorize")!;
				return main.scrollHeight > main.clientHeight;
			}),
			`${width}px permissions form overflows a 900px window`,
		);
		await choose.scrollIntoViewIfNeeded();
		const chooseBox = await choose.boundingBox();
		assert(
			chooseBox && chooseBox.y >= 0 && chooseBox.y + chooseBox.height <= 900,
			"Choose organizations scrolls into view",
		);
		await page.evaluate(() =>
			document.querySelector("main.cli-authorize")!.scrollTo(0, 0),
		);
		assert(
			(await page.getByRole("heading", { level: 1 }).boundingBox())!.y >= 0,
			"tall content starts inside the window instead of above it",
		);
		const platform = page.getByRole("checkbox", {
			name: "Platform administration",
		});
		assert.equal(await platform.isChecked(), false);
		await page.getByRole("button", { name: "All", exact: true }).click();
		assert.equal(await platform.isChecked(), false);
		await page.getByRole("button", { name: "Custom", exact: true }).click();
		const selection = page.getByText(/^\d+ of \d+ selected$/);
		await selection.waitFor();
		const [selected, offered] = (await selection.textContent())!.match(/\d+/g)!;
		assert.equal(selected, offered);
		await page.getByRole("button", { name: "Read only", exact: true }).click();
		await choose.click();
		const edit = page.getByRole("button", {
			name: "Edit permissions",
			exact: true,
		});
		const review = page.getByRole("button", { name: /^Review access for/ });
		for (const count of [0, 1, 2]) {
			if (count > 0)
				await page
					.getByRole("checkbox")
					.nth(count - 1)
					.check();
			assert.equal(await review.isEnabled(), count > 0);
			assert.equal(
				await review.textContent(),
				`Review access for ${count} ${count === 1 ? "organization" : "organizations"}`,
			);
			const boxes = await Promise.all([
				edit.boundingBox(),
				review.boundingBox(),
			]);
			const [editBox, reviewBox] = boxes;
			assert(editBox && reviewBox);
			for (const box of [editBox, reviewBox]) {
				assert(
					box.x >= 0 && box.x + box.width <= width,
					`footer action fits ${width}px`,
				);
				if (width < 640) assert(box.height >= 44);
			}
			for (const action of [edit, review]) {
				assert(
					await action.evaluate(
						(node) =>
							node.scrollWidth <= node.clientWidth &&
							node.scrollHeight <= node.clientHeight,
					),
				);
			}
			if (width < 640) {
				assert(
					reviewBox.y >= editBox.y + editBox.height,
					"phone actions stack",
				);
			} else {
				assert.equal(editBox.y, reviewBox.y);
			}
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
		}
		await edit.click();
		await choose.click();
		assert.equal(
			await review.textContent(),
			"Review access for 2 organizations",
		);
		const organizationSearch = page.getByRole("searchbox", {
			name: "Search organizations",
		});
		await organizationSearch.fill("not a match");
		await page.getByText("No organizations match your search.").waitFor();
		assert.equal(await page.getByRole("checkbox").count(), 0);
		const selectionChips = page.getByRole("list", {
			name: "Selected organizations",
		});
		assert.deepEqual(
			await selectionChips.getByRole("listitem").allTextContents(),
			["Acme", "Globex"],
		);
		await review.click();
		await page.getByRole("heading", { name: "Review CLI access" }).waitFor();
		assert.deepEqual(
			await selectionChips.getByRole("listitem").allTextContents(),
			["Acme", "Globex"],
		);
		assert(
			await page.getByRole("button", { name: "Continue sign-in" }).isEnabled(),
		);
		assert.match(page.url(), /\/browser-tests\/cli-login.html/);
		await page.getByRole("button", { name: "Edit organizations" }).click();
		assert.equal(await organizationSearch.inputValue(), "not a match");
		await organizationSearch.clear();
		assert.equal(
			await page
				.getByRole("checkbox", { name: "Acme", exact: true })
				.isChecked(),
			true,
		);
		if (process.env.TEDIX_SCREENSHOT_DIR)
			await page.screenshot({
				path: `${process.env.TEDIX_SCREENSHOT_DIR}/cli-login-${width}-${theme}.png`,
				fullPage: true,
			});
		console.log(`PASS CLI footer ${width}px ${theme}`);
		await page.close();
	}

	// Full names, phone only: every organization row shows its complete name: long names wrap inside
	// the row instead of being cut off, in both the multi-select picker and the
	// single-organization picker shown when the requested one is unavailable.
	const longNames = [
		"Northwind Regional Logistics Cooperative of the Upper Valley — Field Operations",
		"ContosoInternationalHoldingsEuropeanOperationsDivisionShared",
	];
	for (const query of ["", "&organization=unknown-org"]) {
		const width = 320;
		const page = await browser.newPage({ viewport: { width, height: 900 } });
		await page.goto(
			`${server.origin}/browser-tests/cli-login.html?port=42123&state=fixture${query}`,
		);
		if (!query)
			await page
				.getByRole("button", { name: "Choose organizations", exact: true })
				.click();
		await page
			.getByRole("heading", { name: "Choose an organization", exact: true })
			.waitFor();
		for (const name of longNames) {
			const label = page.getByText(name, { exact: true });
			await label.waitFor();
			const fits = await label.evaluate((node) => {
				const rect = node.getBoundingClientRect();
				return (
					node.scrollWidth <= node.clientWidth + 1 &&
					getComputedStyle(node).textOverflow !== "ellipsis" &&
					rect.left >= 0 &&
					rect.right <= innerWidth
				);
			});
			assert(
				fits,
				`${name} is shown in full at ${width}px (${query || "multi"})`,
			);
		}
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`no horizontal scroll at ${width}px`,
		);
		console.log(
			`PASS CLI full organization names ${width}px ${query ? "single" : "multi"}`,
		);
		await page.close();
	}
} finally {
	await browser.close();
	await server.stop();
}
console.log(
	`CLI authorization layout in ${((performance.now() - started) / 1000).toFixed(1)}s`,
);
