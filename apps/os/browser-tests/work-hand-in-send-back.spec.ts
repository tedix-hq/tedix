import assert from "node:assert/strict";
import type {
	GetWorkItemResult,
	WorkItem,
} from "@tedix/api-contract/schemas/work-items";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

const id = "00000070-0000-4000-8000-000000000004";
const itemPath = `/work/items/${id}`;
const approvalsPath = "/work?tab=needs-you&type=approvals";
const at = "2026-11-01T10:00:00Z";
const reason = "Attach the export receipt.";
const server = await startFixtureServer();
let browser: Browser | undefined;
try {
	browser = await chromium.launch({ headless: true });
	for (const entry of [itemPath, approvalsPath]) {
		const page = await browser.newPage();
		try {
			let submitted:
				| { id: string; expectedHandInVersion: number; reason: string }
				| undefined;
			const response = await page.request.get(
				`${server.origin}/api/rpc/workItems/getById?data=${encodeURIComponent(JSON.stringify({ json: { id } }))}`,
			);
			const fixture = ((await response.json()) as { json: GetWorkItemResult })
				.json;
			let item: WorkItem = {
				...fixture.workItem,
				disposition: "accepted",
				reviewPolicy: "approval",
				handedInAt: at,
				handedInAttemptId: "00000071-0000-4000-8000-000000000004",
				reviewDueAt: at,
				dispatchState: "held",
			};
			const version = item.version;
			await page.route("**/workItems/getById**", (route) =>
				route.fulfill({
					json: {
						json: {
							...fixture,
							workItem: item,
							canComplete: Boolean(item.handedInAt),
							comments: submitted
								? [
										{
											id: "00000072-0000-4000-8000-000000000004",
											workItemId: id,
											orgId: item.orgId,
											authorType: "user",
											authorId: "reviewer",
											body: `Sent back for changes: ${submitted.reason}`,
											metadata: null,
											createdAt: at,
										},
									]
								: [],
						},
					},
				}),
			);
			await page.route(/\/workItems\/list(?:\?|$)/, (route) => {
				const request = route.request();
				const input =
					request.method() === "GET"
						? new URL(request.url()).searchParams.get("data")
						: request.postData();
				if (!input?.includes("awaitingApprovalBy")) return route.fallback();
				const data = item.handedInAt ? [{ ...item, latestAttempt: null }] : [];
				return route.fulfill({
					json: {
						json: {
							data,
							pagination: {
								limit: 50,
								offset: 0,
								total: data.length,
								hasMore: false,
							},
						},
					},
				});
			});
			await page.route("**/workItems/sendBackHandIn", (route) => {
				submitted = route.request().postDataJSON().json;
				item = {
					...item,
					version: version + 1,
					handedInAt: null,
					handedInAttemptId: null,
					reviewDueAt: null,
					dispatchState: "ready",
				};
				return route.fulfill({ json: { json: item } });
			});

			await page.goto(`${server.origin}${entry}`);
			const actions =
				entry === itemPath
					? page.getByRole("region", { name: "Work item status" })
					: page.getByRole("region", {
							name: "Work handed in for your approval",
						});
			await actions
				.getByRole("button", {
					name: entry === itemPath ? "Approve hand-in" : "Approve",
					exact: true,
				})
				.waitFor();
			const open = actions.getByRole("button", {
				name: "Send back",
				exact: true,
			});
			await open.click();
			const dialog = page.getByRole("alertdialog");
			const submit = dialog.getByRole("button", {
				name: "Send back",
				exact: true,
			});
			assert.equal(await submit.isDisabled(), true);
			await dialog.getByLabel("Reason for sending back").fill(`  ${reason}  `);
			await submit.click();
			await open.waitFor({ state: "hidden" });
			assert.deepEqual(submitted, {
				id,
				expectedHandInVersion: version,
				reason,
			});
			if (entry === approvalsPath)
				await page.goto(`${server.origin}${itemPath}`);
			await page
				.getByText(`Sent back for changes: ${reason}`, { exact: true })
				.waitFor();
		} finally {
			await page.close();
		}
	}
	console.log(
		"Send back requires a reason from both entry points and shows the reason in Work activity.",
	);
} finally {
	await browser?.close();
	await server.stop();
}
