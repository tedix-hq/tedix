import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { OUTPUT_SHEET } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

const oldTitle = "Weekly Revenue Summary";
const currentTitle = "Quarterly figures";
process.env.TEDIX_OS_FIXTURE_PACK = "classic";
const server = await startFixtureServer("/", { shared: false });
try {
	const renamed = await fetch(
		`${server.origin}/api/rpc/osWorkspaces/outputs/rename`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				json: { outputId: OUTPUT_SHEET, title: currentTitle },
			}),
		},
	);
	assert(renamed.ok, await renamed.text());
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: width === 375,
				reducedMotion: "reduce",
			});
			await page.goto(server.origin);
			await page
				.getByRole("button", { name: "Search", exact: true })
				.filter({ visible: true })
				.first()
				.click();
			const dialog = page.getByRole("dialog", { name: "Quick search" });
			const search = dialog.getByRole("combobox", {
				name: "Search OS pages and resources",
			});
			const result = dialog
				.getByRole("option")
				.filter({ has: page.getByText(currentTitle, { exact: true }) });
			await search.fill(currentTitle);
			await result.waitFor();
			assert.doesNotMatch(await result.innerText(), /Former title:/);

			await search.fill(oldTitle);
			const formerMatch = result.filter({
				hasText: `Former title: ${oldTitle}`,
			});
			await formerMatch.waitFor();
			assert.equal(await result.count(), 1);
			const bounds = await formerMatch.boundingBox();
			assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
			if (process.env.TEDIX_PROOF_DIR)
				await dialog.screenshot({
					path: join(
						process.env.TEDIX_PROOF_DIR,
						`former-sheet-title-${width}.png`,
					),
				});
			await formerMatch.click();
			await page.waitForURL(
				(url) => url.searchParams.get("workpiece") === `output:${OUTPUT_SHEET}`,
			);
			await page.close();
			console.log(
				`PASS at ${width} px: recorded former title is explained and opens the same sheet`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
