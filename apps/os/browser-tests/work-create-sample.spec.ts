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
				locale: "en-US",
				timezoneId: "UTC",
			});
			try {
				await page.route(/^https?:\/\//, (route) =>
					new URL(route.request().url()).origin === server.origin
						? route.continue()
						: route.abort(),
				);
				await page.clock.setFixedTime(new Date("2027-01-01T12:00:00Z"));
				const board = `${server.origin}/work?tab=planned&status=proposed`;
				await page.goto(board);
				await page
					.getByRole("button", { name: "New task", exact: true })
					.click();
				const dialog = page.getByRole("dialog", { name: "New task" });
				await dialog.getByLabel("What needs doing?").fill(title);
				await dialog.getByLabel("Details (optional)").fill(details);
				await dialog.getByLabel("Choose a person or agent").click();
				await page.getByRole("option", { name: "Alex", exact: true }).click();
				await dialog.getByLabel("Project", { exact: true }).click();
				await page.getByRole("listbox").getByRole("option").first().click();
				await dialog
					.getByRole("button", { name: "Due date", exact: true })
					.click();
				await page
					.getByRole("gridcell")
					.getByRole("button", { name: /January 15/ })
					.click();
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
				assert.equal(task.startAt, null);
				assert.equal(task.dueDate, "2027-01-15");
				assert.equal(task.executorType, "human");
				assert(task.accountableOwnerId);
				assert(task.projectId);
				const createRequest = response.request().postDataJSON();
				const retry = await page.request.post(response.url(), {
					data: createRequest,
				});
				assert(retry.ok(), await retry.text());
				assert.equal((await retry.json()).json.id, task.id);
				const repeat = await page.request.post(response.url(), {
					data: {
						json: {
							...createRequest.json,
							idempotencyKey: crypto.randomUUID(),
							repeats: { afterDoneDays: 1, timeZone: "UTC" },
						},
					},
				});
				assert.equal(repeat.status(), 403, await repeat.text());
				await page.waitForURL(`**/work/items/${task.id}`);
				const heading = page.getByRole("heading", { name: title, exact: true });
				await heading.waitFor();

				const reopen = async () => {
					await page.goto(board);
					await page.getByRole("link").filter({ hasText: title }).click();
					await heading.waitFor();
				};
				await reopen();
				await page.getByText(details, { exact: true }).waitFor();
				await page.locator('time[datetime="2027-01-15"]').waitFor();

				await page.getByRole("button", { name: "Edit task details" }).click();
				await page
					.getByRole("button", { name: "Due date", exact: true })
					.click();
				await page
					.getByRole("gridcell")
					.getByRole("button", { name: /January 16/ })
					.click();
				const [editResponse] = await Promise.all([
					page.waitForResponse("**/api/rpc/workItems/updateSpecification"),
					page.getByRole("button", { name: "Save task details" }).click(),
				]);
				const editResult = await editResponse.json();
				assert(editResponse.ok(), JSON.stringify(editResult));
				const edited = WorkItemSchema.parse(editResult.json);
				assert.equal(edited.dueDate, "2027-01-16");
				assert.equal(edited.disposition, "proposed");
				assert.equal(edited.acceptedAt, null);
				assert.equal(edited.startAt, null);
				await page.getByText("Task details saved.", { exact: true }).waitFor();
				await reopen();
				await page.locator('time[datetime="2027-01-16"]').waitFor();
				console.log(
					`PASS at ${width}px: created, edited, and reopened a dated sample proposal`,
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
