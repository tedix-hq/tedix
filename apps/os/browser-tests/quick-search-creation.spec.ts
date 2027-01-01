import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

process.env.TEDIX_OS_FIXTURE_PACK = "classic";
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		const title = "New revenue handoff";
		const created = await fetch(
			`${server.origin}/api/rpc/osWorkspaces/outputs/create`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					json: {
						title,
						kind: "document",
						content: {
							kind: "document",
							blocks: [{ type: "paragraph", text: "Revenue handoff notes." }],
						},
					},
				}),
			},
		);
		assert(created.ok, await created.text());
		const now = new Date();
		const olderDate =
			(now.getFullYear() - 2026) * 12 + now.getMonth() - 7 > 12
				? "Earlier"
				: /August 2026/;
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
			await dialog
				.getByRole("button", { name: "Filters", exact: true })
				.click();
			await dialog
				.getByText(/Created uses the file or task creation date/)
				.waitFor();
			const search = dialog.getByRole("combobox", {
				name: "Search OS pages and resources",
			});
			const pick = async (filter: string, option: string | RegExp) => {
				await dialog.getByLabel(filter, { exact: true }).click();
				await page.getByRole("option", { name: option }).click();
			};
			await search.fill("revenue");
			await pick("Created", olderDate);
			await pick("Made by", /^Miles\b/);
			const older = dialog.getByText("Weekly Revenue Summary", { exact: true });
			await older.waitFor();
			assert.match(
				await dialog.getByLabel("Made by", { exact: true }).innerText(),
				/Miles/,
			);
			assert.match(
				await dialog.getByLabel("Created", { exact: true }).innerText(),
				/August 2026|Earlier/,
			);
			assert.equal(await dialog.getByText(title, { exact: true }).count(), 0);
			const proof = process.env.TEDIX_PROOF_DIR;
			if (proof)
				await dialog.screenshot({
					path: `${proof}/quick-search-${width}-older.png`,
				});
			await pick("Made by", "Local operator");
			await pick("Created", "This month");
			await dialog.getByText(title, { exact: true }).waitFor();
			assert.equal(await older.count(), 0);
			const bounds = await dialog.boundingBox();
			assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
			if (proof)
				await dialog.screenshot({
					path: `${proof}/quick-search-${width}-newer.png`,
				});
			await dialog.getByRole("button", { name: "Clear filters" }).click();
			await search.fill("zzq873");
			await dialog.getByText("No matches for “zzq873”").waitFor();
			await dialog.getByText(/For a scan, try its file name/).waitFor();
			assert.equal(
				await dialog.getByText("No matching pages or resources").count(),
				0,
			);
			await pick("Created", olderDate);
			await search.fill("churn cohort");
			await dialog
				.getByText("Rebuild the churn cohort query with paging", {
					exact: true,
				})
				.waitFor();
			await search.fill("miles published");
			await dialog.getByText(/Chat answer · .*Miles published/).waitFor();
			await page.close();
			console.log(
				`PASS at ${width} px: old and new files by different makers, plus an older task`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
