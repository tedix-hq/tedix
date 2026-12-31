import assert from "node:assert/strict";
import { WorkItemSchema } from "@tedix/api-contract/schemas/work-item-record";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer("/", { shared: false });
try {
	const health = await fetch(`${server.origin}/health`);
	assert.equal((await health.json()).runtime, "fixtures");
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const title = `Review the sample brief at ${width}px`;
			const details = "Read the brief and write down any open questions.";
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: width === 375,
			});
			try {
				await page.goto(`${server.origin}/work?tab=planned&status=proposed`);
				await page
					.getByRole("button", { name: "New task", exact: true })
					.click();
				const dialog = page.getByRole("dialog", { name: "New task" });
				await dialog.getByLabel("What needs doing?").fill(title);
				await dialog.getByLabel("Details (optional)").fill(details);
				const [response] = await Promise.all([
					page.waitForResponse("**/api/rpc/workItems/create"),
					dialog
						.getByRole("button", { name: "Create task", exact: true })
						.click(),
				]);
				const result = await response.json();
				assert(response.ok(), JSON.stringify(result));
				const task = WorkItemSchema.parse(result.json);
				assert.equal(task.disposition, "proposed");
				assert.equal(task.acceptedAt, null);
				const retry = await page.request.post(response.url(), {
					data: response.request().postDataJSON(),
				});
				assert(retry.ok(), await retry.text());
				assert.equal((await retry.json()).json.id, task.id);
				await page.waitForURL(`**/work/items/${task.id}`);
				const heading = page.getByRole("heading", { name: title, exact: true });
				await heading.waitFor();

				await page.goto(`${server.origin}/work?tab=planned&status=proposed`);
				await page.getByRole("link").filter({ hasText: title }).click();
				await heading.waitFor();
				await page.getByText(details, { exact: true }).waitFor();
				console.log(
					`PASS at ${width}px: created and reopened a proposed sample task`,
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
