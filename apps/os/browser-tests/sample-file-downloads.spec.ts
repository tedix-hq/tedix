import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const sheet = "Weekly Revenue Summary";
const document = "Maya’s Reddit review";
const original = "Cypress price audit.txt";
const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const phone = width === 375;
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				isMobile: phone,
				hasTouch: phone,
			});
			try {
				await page.route("**/*", (route) =>
					new URL(route.request().url()).origin === server.origin
						? route.continue()
						: route.abort(),
				);
				await page.goto(`${server.origin}/outputs`);
				await page
					.getByRole("link", {
						name: `Open ${sheet} in Reddit opportunities`,
						exact: true,
					})
					.click();
				const editor = page
					.frameLocator('iframe[title]:not([title=""])')
					.first()
					.frameLocator("iframe");
				await editor
					.getByRole("button", { name: "Download", exact: true })
					.click();
				const single = page.waitForEvent("download");
				await editor
					.getByRole("menuitem", { name: "Excel file", exact: true })
					.click();
				const workbook = await single;
				assert.equal(workbook.suggestedFilename(), `${sheet}.xlsx`);
				const workbookPath = await workbook.path();
				assert.match(
					execFileSync(
						"unzip",
						["-p", workbookPath, "xl/worksheets/sheet1.xml"],
						{ encoding: "utf8" },
					),
					/<v>412000<\/v>/,
				);

				await page.goto(`${server.origin}/outputs`);
				await page
					.getByRole("link", {
						name: `Open ${document} in Reddit opportunities`,
						exact: true,
					})
					.click();
				await editor.getByRole("button", { name: "More", exact: true }).click();
				const [word] = await Promise.all([
					page.waitForEvent("download"),
					editor.getByRole("menuitem", { name: "Word", exact: true }).click(),
				]);
				assert.match(
					execFileSync(
						"unzip",
						["-p", await word.path(), "word/document.xml"],
						{
							encoding: "utf8",
						},
					),
					/20 opportunities a day/,
				);

				await page.goto(`${server.origin}/outputs`);
				await page
					.getByRole("button", {
						name: `More actions for ${sheet}`,
						exact: true,
					})
					.click();
				await page
					.getByRole("menuitem", { name: "Select", exact: true })
					.click();
				await page
					.getByRole("button", { name: `Select ${original}`, exact: true })
					.click();
				await page
					.getByRole("toolbar", { name: "Selected files" })
					.getByRole("button", { name: "Download ZIP", exact: true })
					.click();
				const [archive] = await Promise.all([
					page.waitForEvent("download"),
					page
						.getByRole("alertdialog", { name: "Download selected files" })
						.getByRole("button", { name: "Download ZIP", exact: true })
						.click(),
				]);
				assert.equal(archive.suggestedFilename(), "Files.zip");
				const archivePath = await archive.path();
				assert.deepEqual(
					execFileSync("unzip", ["-p", archivePath, `${sheet}.xlsx`]),
					await readFile(workbookPath),
				);
				assert.match(
					execFileSync(
						"unzip",
						["-p", archivePath, `Cypress/Receipts/${original}`],
						{ encoding: "utf8" },
					),
					/Sample checkout total: €49 including delivery/,
				);
				console.log(
					`Files: downloaded and read the sample Excel file and ZIP at ${width}px`,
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
