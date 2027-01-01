import assert from "node:assert/strict";
import { chromium } from "playwright";
import { uid } from "../dev/demo-pack";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import { workItem } from "../dev/local-fixtures/work";
import { startFixtureServer } from "./fixture-server";

const title = "Review the weekly budget";
const oldDue = "2026-12-28";
const old = {
	...workItem(99, title, "accepted", null, "normal", `${oldDue}T00:00:00Z`),
	disposition: "accepted",
	executorType: "human",
	executorId: "human",
	description: "Read https://example.test/2026-source.",
	acceptanceContract: { version: 1, doneLooksLike: "Update the 2026 budget." },
	dueDate: oldDue,
	metadata: { repeats: { cron: "0 0 * * 1", timeZone: "Europe/Berlin" } },
};

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const context = await browser.newContext({
				viewport: { width, height: 900 },
				reducedMotion: "reduce",
			});
			const page = await context.newPage();
			await page.clock.setFixedTime(new Date("2027-01-01T10:00:00Z"));
			let confirmed: object | undefined;
			let requests = 0;
			await context.route(
				"**/api/rpc/osWorkspaces/schedules/listAll",
				(route) =>
					route.fulfill({
						json: {
							json: {
								items: [
									{
										kind: "task",
										id: old.id,
										name: title,
										source: "A person",
										enabled: true,
										cron: "0 0 * * 1",
										nextRunAt: oldDue,
										...(confirmed ? { handoffFirstDue: "2027-01-05" } : {}),
										canManage: true,
									},
								],
								nextPage: null,
								warnings: [],
							},
						},
					}),
			);
			await context.route("**/api/rpc/workItems/getById", (route) =>
				route.fulfill({ json: { json: { workItem: old, comments: [] } } }),
			);
			await context.route("**/api/rpc/workItems/handOffRepeat", (route) => {
				const request = route.request().postDataJSON().json;
				requests++;
				if (confirmed) {
					assert.deepEqual(request, confirmed);
					return route.fulfill({ json: { json: old } });
				}
				assert.equal(request.firstDue, "2027-01-05");
				assert.equal(request.periodStart, "2027-01-01");
				assert.deepEqual(request.repeats, {
					cron: "0 0 * * 2",
					timeZone: "Europe/Berlin",
				});
				assert.equal(request.confirmedTargets, true);
				confirmed = request;
				return route.abort("failed");
			});
			const path = `/workspace/${WORKSPACE_REVENUE}?pane=workpiece&workpiece=gadget%3A${uid(49, 30)}`;
			await page.goto(`${server.origin}${path}`);
			await page.getByRole("button", { name: `Actions for ${title}` }).click();
			await page
				.getByRole("menuitem", { name: "Carry into a new period" })
				.click();
			const dialog = page.getByRole("dialog", {
				name: "Carry a task into a new period",
			});
			const submit = dialog.getByRole("button", { name: "Confirm handoff" });
			await dialog.getByLabel("New period starts").fill("2027-01-01");
			await dialog.getByLabel("First new due date").fill("2027-01-05");
			await dialog
				.getByLabel("New instructions and source links")
				.fill("Read https://example.test/2027-source.");
			await dialog
				.getByLabel("New done-when and output destinations")
				.fill("Update https://example.test/2027-budget.");
			await dialog.getByText(/Every Monday · Europe\/Berlin/).waitFor();
			await dialog.getByText(/Every Tuesday · Europe\/Berlin/).waitFor();
			assert(await submit.isDisabled());
			const proof = process.env.TEDIX_REPEAT_HANDOFF_PROOF_DIR;
			if (proof) {
				await dialog.getByRole("heading").scrollIntoViewIfNeeded();
				await page.screenshot({ path: `${proof}/repeat-dates-${width}.png` });
			}
			await dialog
				.getByRole("checkbox", { name: /I checked the dates/ })
				.click();
			assert(await submit.isEnabled());
			if (proof) {
				await submit.scrollIntoViewIfNeeded();
				await page.screenshot({ path: `${proof}/repeat-targets-${width}.png` });
			}
			await submit.click();
			await dialog.getByRole("alert").waitFor();
			await submit.click();
			await dialog.waitFor({ state: "hidden" });
			await page.getByText(/Handoff confirmed · first new task/).waitFor();
			assert.equal(requests, 2);
			await context.close();
			console.log(`Repeat handoff review and retry passed at ${width}px`);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
