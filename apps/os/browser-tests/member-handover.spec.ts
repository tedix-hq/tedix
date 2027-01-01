import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const teamPath = "/team?tab=members";
const reviewTitle = "Review the supplier report";

for (const width of [1440, 375]) {
	const server = await startFixtureServer(teamPath, { shared: false });
	try {
		const browser = await chromium.launch({ headless: true });
		try {
			const page = await browser.newPage({ viewport: { width, height: 900 } });
			await page.goto(`${server.origin}${teamPath}`);
			await page
				.getByRole("button", { name: "Actions for alex@pricepilot.example" })
				.click();
			await page.getByRole("menuitem", { name: "Remove member" }).click();
			const removal = page.getByRole("alertdialog", {
				name: "Remove from the organization?",
			});
			await removal.getByLabel("New owner", { exact: true }).click();
			await page.getByRole("option", { name: /Maya Lindqvist/ }).click();
			await removal
				.getByRole("button", { name: "Hand over and remove" })
				.click();
			await page.getByRole("button", { name: "Find removal record" }).click();
			await page.getByRole("button", { name: "View handover" }).click();
			const receipt = page.getByRole("dialog", { name: "Handover for Alex" });
			const tasks = receipt.getByRole("list", { name: "Affected tasks" });
			const review = tasks
				.getByRole("listitem")
				.filter({ hasText: reviewTitle });
			await review
				.getByText("Current steward: Alex", { exact: true })
				.waitFor();
			await review
				.getByText("Follow-up needed. The removed member is still the steward.")
				.waitFor();
			const notes = tasks
				.getByRole("listitem")
				.filter({ hasText: "Update the handover notes" });
			await notes
				.getByText("Current steward: Unassigned", { exact: true })
				.waitFor();
			const historical = receipt.getByRole("list", { name: "Handed over" });
			await historical
				.getByRole("listitem")
				.filter({ hasText: reviewTitle })
				.getByText("Maya Lindqvist", { exact: true })
				.waitFor();
			const link = review.getByRole("link", { name: reviewTitle });
			const taskPath = await link.getAttribute("href");
			assert.match(taskPath ?? "", /^\/work\/items\/[\da-f-]+$/);
			await link.click();
			await page
				.getByRole("heading", { name: reviewTitle, exact: true })
				.waitFor();

			await page.goto(`${server.origin}/work?tab=needs-you`);
			await page
				.getByText("Review what Alex left behind", { exact: true })
				.first()
				.click();
			const recovery = page
				.getByRole("link", { name: reviewTitle, exact: true })
				.first();
			assert.equal(await recovery.getAttribute("href"), taskPath);
			await recovery.click();
			await page
				.getByRole("heading", { name: reviewTitle, exact: true })
				.waitFor();
			console.log(`Member handover at ${width} px: PASS`);
		} finally {
			await browser.close();
		}
	} finally {
		await server.stop();
	}
}
