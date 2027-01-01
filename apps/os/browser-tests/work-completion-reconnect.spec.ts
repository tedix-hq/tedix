import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { ORG_ID, T0 } from "../dev/local-fixtures/core";
import { workItem } from "../dev/local-fixtures/work";
import { startFixtureServer } from "./fixture-server";

const task = {
	...workItem(99, "Pack the sample boxes", "accepted", null, "normal", T0),
	reviewPolicy: "none",
};
const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const context = await browser.newContext({
				viewport: { width, height: 800 },
				reducedMotion: "reduce",
			});
			let accountId = "local-owner";
			let item = { ...task };
			let writes = 0;
			let dropReply = false;
			await context.route("**/api/rpc/userProfile/getMine", async (route) => {
				const response = await route.fetch();
				const payload = await response.json();
				await route.fulfill({
					response,
					json: { json: { ...payload.json, id: accountId } },
				});
			});
			await context.route("**/api/rpc/workItems/getById", (route) =>
				route.fulfill({
					json: {
						json: {
							workItem: item,
							comments: [],
							canComplete: item.disposition === "accepted",
						},
					},
				}),
			);
			await context.route("**/api/rpc/workItems/complete", async (route) => {
				assert.deepEqual(route.request().postDataJSON().json, {
					id: "plain-completion",
					plainCompletion: {
						workItemId: item.id,
						orgId: ORG_ID,
						accountId,
						expectedVersion: item.version,
					},
				});
				assert.equal(item.disposition, "accepted");
				writes++;
				item = { ...item, disposition: "completed", version: item.version + 1 };
				if (dropReply) await route.abort("failed");
				else await route.fulfill({ json: { json: item } });
			});
			const openTask = async () => {
				const page = await context.newPage();
				await page.goto(`${server.origin}/work/items/${item.id}`);
				await page.getByRole("heading", { name: task.title }).waitFor();
				return page;
			};
			const finish = (page: Page) =>
				page.getByRole("button", { name: "Mark complete", exact: true });
			const confirm = async (page: Page) => {
				await finish(page).click();
				return page
					.getByRole("alertdialog")
					.getByRole("button", { name: "Mark complete" });
			};
			const proof = process.env.TEDIX_WORK_COMPLETION_PROOF_DIR;
			const screenshot = async (page: Page, label: string) => {
				if (proof)
					await page.screenshot({ path: `${proof}/${label}-${width}.png` });
			};

			let page = await openTask();
			const confirmOffline = await confirm(page);
			await context.setOffline(true);
			await page.waitForFunction(() => !navigator.onLine);
			await confirmOffline.click();
			const waiting = page.getByText("Completion saved on this device.", {
				exact: false,
			});
			await page.getByRole("alertdialog").waitFor({ state: "hidden" });
			await waiting.waitFor();
			await screenshot(page, "waiting");
			await page.close();
			assert.equal(writes, 0);
			await context.setOffline(false);

			accountId = "another-local-owner";
			page = await openTask();
			await finish(page).waitFor();
			assert(await finish(page).isEnabled());
			assert.equal(
				await page
					.getByText("Completion saved on this device.", { exact: false })
					.count(),
				0,
			);
			assert.equal(writes, 0);
			await page.close();

			accountId = "local-owner";
			page = await openTask();
			await page.getByText("Completed", { exact: true }).first().waitFor();
			assert.equal(writes, 1);
			assert.equal(item.version, task.version + 1);
			await page.close();

			// Same browser and account; a new confirmation on a later revision.
			item = { ...task, version: task.version + 2 };
			dropReply = true;
			page = await openTask();
			const confirmLostReply = await confirm(page);
			const failed = page.waitForEvent("requestfailed", {
				predicate: (request) => request.url().endsWith("/workItems/complete"),
			});
			await confirmLostReply.click();
			await failed;
			await page.close();
			page = await openTask();
			await page.getByText("Completed", { exact: true }).first().waitFor();
			await page.waitForFunction(
				() =>
					!Object.keys(localStorage).some((key) =>
						key.startsWith("tedix:work-completion:"),
					),
			);
			assert.equal(writes, 2);
			assert.equal(item.version, task.version + 3);
			await screenshot(page, "completed-after-lost-reply");
			await context.close();
			console.log(
				`PASS ${width}px: queued offline, closed, ignored for another account, completed once on reopen, and recovered a committed write with a lost reply.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
