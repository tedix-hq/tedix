import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

delete process.env.TEDIX_OS_FIXTURE_PACK;
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: width === 375,
				reducedMotion: "reduce",
				timezoneId: "UTC",
			});
			const openSearch = async (query: string) => {
				await page
					.getByRole("button", { name: "Search", exact: true })
					.filter({ visible: true })
					.first()
					.click();
				const dialog = page.getByRole("dialog", { name: "Quick search" });
				await dialog
					.getByRole("combobox", { name: "Search OS pages and resources" })
					.fill(query);
				return dialog;
			};
			await page.goto(server.origin);
			const dialog = await openSearch("Cypress");
			const audit = dialog.getByText("Cypress price audit.txt", {
				exact: true,
			});
			await audit.waitFor();
			await dialog.getByText("Checkout comparison", { exact: true }).waitFor();
			await dialog
				.getByText("Check the checkout total", { exact: true })
				.waitFor();
			const receipts = dialog.getByText("Receipts", { exact: true });
			await receipts.waitFor();
			await dialog
				.getByRole("status", { name: "Loading resources" })
				.waitFor({ state: "hidden" });
			assert.equal(
				await dialog
					.getByRole("status", { name: "Resource availability" })
					.count(),
				0,
			);
			await receipts.click();
			await page.waitForURL(
				(url) => url.searchParams.get("folder") === "Cypress/Receipts",
			);
			await page
				.getByText("Cypress price audit.txt", { exact: true })
				.first()
				.waitFor();

			await page.goto(server.origin);
			const recovered = await openSearch("Cyprses");
			const field = recovered.getByRole("combobox", {
				name: "Search OS pages and resources",
			});
			const shown = async (...titles: string[]) => {
				for (const title of titles)
					await recovered.getByText(title, { exact: true }).waitFor();
			};
			await shown(
				"Cypress price audit.txt",
				"Checkout comparison",
				"Check the checkout total",
			);
			await field.fill("Lieferkostenabrechnung");
			await shown("Cypress price audit.txt", "Checkout comparison");
			const results = await recovered.getByRole("option").allTextContents();
			assert(
				results.findIndex((text) => text.includes("Cypress price audit.txt")) <
					results.findIndex((text) => text.includes("Checkout comparison")),
				"The literal German match should precede the spacing variant",
			);
			if (process.env.SEARCH_PROOF_DIR)
				await page.screenshot({
					path: join(process.env.SEARCH_PROOF_DIR, `search-${width}.png`),
				});
			await field.fill("Lieferkosten Abrechnung");
			await shown("Cypress price audit.txt", "Checkout comparison");

			await page.goto(server.origin);
			await openSearch("Cypress");
			await dialog
				.getByRole("button", { name: "Filters", exact: true })
				.click();
			await dialog.getByLabel("Made by", { exact: true }).click();
			await page.getByRole("option", { name: "Alex", exact: true }).click();
			await dialog.getByLabel("Created", { exact: true }).click();
			const olderMonth = new Date();
			olderMonth.setUTCDate(1);
			olderMonth.setUTCMonth(olderMonth.getUTCMonth() - 3);
			const month = new Intl.DateTimeFormat("en", {
				month: "long",
				year: "numeric",
				timeZone: "UTC",
			}).format(olderMonth);
			await page.getByRole("option", { name: month, exact: true }).click();
			await audit.click();
			await page
				.getByText(/Sample checkout total: €49 including delivery/)
				.waitFor();

			await page.goto(server.origin);
			const oldQuote = await openSearch("Cypress basket");
			const original = oldQuote.getByRole("option", {
				name: /Checkout comparison.*Sent.*€49/,
			});
			const newer = oldQuote.getByRole("option", { name: /Newer messages/ });
			await original.waitFor();
			await newer.waitFor();
			assert.doesNotMatch(await oldQuote.innerText(), /replaced|superseded/i);
			if (process.env.SEARCH_PROOF_DIR)
				await page.screenshot({
					path: join(process.env.SEARCH_PROOF_DIR, `chat-hit-${width}.png`),
				});
			await original.click();
			await page
				.locator("[data-chat-search-match]")
				.getByText("The Cypress basket total was €49 including delivery.")
				.waitFor();
			const originalId = new URL(page.url()).searchParams.get("message");
			assert(originalId);

			await page.goto(server.origin);
			await (
				await openSearch("Cypress basket")
			)
				.getByRole("option", { name: /Newer messages/ })
				.click();
			await page
				.locator("[data-chat-search-match]")
				.getByText(/The old quote expired/)
				.waitFor();
			const newerId = new URL(page.url()).searchParams.get("message");
			assert(newerId && newerId !== originalId);
			if (process.env.SEARCH_PROOF_DIR)
				await page.screenshot({
					path: join(process.env.SEARCH_PROOF_DIR, `chat-newer-${width}.png`),
				});

			await page.goto(server.origin);
			const latest = await openSearch("old quote expired");
			await latest
				.getByRole("option", { name: /Checkout comparison/ })
				.waitFor();
			assert.equal(
				await latest.getByText("Newer messages", { exact: true }).count(),
				0,
			);

			await page.goto(server.origin);
			await (
				await openSearch("Cypress delivery fee")
			)
				.getByText("Check the checkout total", { exact: true })
				.click();
			await page
				.getByText(
					"The Cypress delivery fee is already included in the €49 checkout total.",
					{ exact: true },
				)
				.waitFor();
			assert(new URL(page.url()).searchParams.has("comment"));

			const sharesRead = page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname ===
					"/api/rpc/osShares/shares/received",
			);
			await page.goto(`${server.origin}/outputs`);
			assert(
				(await sharesRead).ok(),
				"Files should load its shared-with-you list",
			);
			await page
				.getByText("Cypress price audit.txt", { exact: true })
				.first()
				.waitFor();
			assert.equal(
				await page
					.getByText("Files shared with you could not be loaded", {
						exact: true,
					})
					.count(),
				0,
			);
			const filename =
				width === 1280 ? "Cypress receipt.txt" : "Cypress mobile receipt.txt";
			await page.getByLabel("Choose files to upload").setInputFiles({
				name: filename,
				mimeType: "text/plain",
				buffer: Buffer.from("Cypress register confirmation"),
			});
			const upload = page.getByRole("dialog", { name: "Upload file" });
			await upload.getByLabel("Workspace", { exact: true }).click();
			await page
				.getByRole("option", { name: "Reddit opportunities", exact: true })
				.click();
			await upload.getByRole("button", { name: "Upload and open" }).click();
			await page
				.getByText("Cypress register confirmation", { exact: true })
				.waitFor();
			await page.goto(server.origin);
			await (
				await openSearch("register confirmation")
			)
				.getByText(filename, { exact: true })
				.waitFor();

			await page.route(
				"**/api/rpc/osWorkspaces/outputs/listFolders**",
				(route) =>
					route.fulfill({
						status: 503,
						json: {
							json: {
								code: "SERVICE_UNAVAILABLE",
								message: "Fixture test failure",
							},
						},
					}),
			);
			await page.goto(server.origin);
			const degraded = await openSearch("Cypress");
			const availability = degraded.getByRole("status", {
				name: "Resource availability",
			});
			await availability.waitFor();
			assert.match(await availability.innerText(), /Folders in /);
			await degraded
				.getByText("Cypress price audit.txt", { exact: true })
				.waitFor();
			await page.unroute("**/api/rpc/osWorkspaces/outputs/listFolders**");
			await availability
				.getByRole("button", { name: "Retry unavailable resources" })
				.click();
			await availability.waitFor({ state: "hidden" });
			await page.close();
			console.log(
				`PASS at ${width} px: original and newer chat anchors, no newer action for the latest message, search recovery, destinations, upload, and retry`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
