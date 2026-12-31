import assert from "node:assert/strict";
import { chromium } from "playwright";
import { OUTPUT_DOCUMENT } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/brain");
try {
	const health = await fetch(`${server.origin}/health`);
	assert.equal((await health.json()).runtime, "fixtures");
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 812 },
				hasTouch: width === 375,
			});
			try {
				await page.route("**/*", (route) =>
					new URL(route.request().url()).origin === server.origin
						? route.continue()
						: route.abort(),
				);
				await page.goto(`${server.origin}/brain`);
				const dialog = page.getByRole("dialog", { name: "Memory details" });
				const origin = dialog.locator("dd").filter({ hasText: "A document" });
				const title = "Maya’s Reddit review";
				const current = origin.getByRole("link", {
					name: `Open current version of ${title}`,
				});
				const openMemory = (text: string) =>
					page
						.getByRole("button", { name: `Open details: ${text}`, exact: true })
						.click();
				const closeMemory = async () => {
					await dialog
						.getByRole("button", { name: "Close", exact: true })
						.click();
					await dialog.waitFor({ state: "hidden" });
				};

				const reviewedDrafts =
					"Maya reviews the usefulness and tone of Reddit reply drafts.";
				await openMemory(reviewedDrafts);
				await current.waitFor();
				assert.match(await origin.innerText(), /Recorded revision: 1\./);
				await current.click();
				await page.waitForURL(`**/outputs/${OUTPUT_DOCUMENT}?view=read`);
				await page
					.getByRole("article")
					.getByRole("heading", { name: title })
					.waitFor();
				await page.goBack();
				await closeMemory();

				await openMemory("The Reddit review includes six subreddits.");
				await current.waitFor();
				assert.match(await origin.innerText(), /Revision not recorded\./);
				await closeMemory();

				await openMemory("Refunds above 500 EUR need a second approver.");
				await origin
					.getByText(/No accessible source file was recorded/)
					.waitFor();
				assert.equal(await origin.getByRole("link").count(), 0);
				await closeMemory();

				// The same file is already in the client cache. Hold the fresh read
				// open, then revoke access, to catch even a brief stale link or title.
				const denied = Promise.withResolvers<void>();
				await page.route(
					"**/api/rpc/osWorkspaces/outputs/get",
					async (route) => {
						await denied.promise;
						await route.fulfill({
							status: 403,
							json: {
								json: {
									defined: true,
									code: "FORBIDDEN",
									message: "Forbidden",
								},
							},
						});
					},
				);
				try {
					await openMemory(reviewedDrafts);
					await origin
						.getByText(/Checking access to the source file/)
						.waitFor();
					assert(!(await origin.innerText()).includes(title));
					assert.equal(await origin.getByRole("link").count(), 0);
				} finally {
					denied.resolve();
				}
				await origin
					.getByText(/The recorded source file is unavailable to you/)
					.waitFor();
				assert(!(await origin.innerText()).includes(title));
				assert.equal(await origin.getByRole("link").count(), 0);
				assert.match(await origin.innerText(), /Recorded revision: 1\./);
				console.log(
					`PASS at ${width}px: recorded, unrecorded and refused document sources`,
				);
			} finally {
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
