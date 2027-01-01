import assert from "node:assert/strict";
import type { WorkspaceUnreadItem } from "@tedix/api-contract/schemas/workspace-unread";
import { chromium } from "playwright";
import { fid } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

const workspaceId = fid("30", 80);
const occurredAt = new Date().toISOString();
const notice = (
	id: string,
	kind: WorkspaceUnreadItem["kind"],
	title: string,
) => ({
	id,
	kind,
	title,
	occurredAt,
	byAgent: false,
	actorId: "fixture-colleague",
});

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({ viewport: { width, height: 820 } });
			const request = notice("1", "agent_stopped", "Check the failed run");
			const mention = notice(
				"mention-1",
				"file_mention",
				"Mention in launch plan",
			);
			const update = notice("2", "message", "Routine chat news");
			const late = notice("3", "message", "New chat news");
			let items = [request, mention, update];
			await page.route("**/api/rpc/workspaceUnread/list", (route) =>
				route.fulfill({
					json: {
						json: {
							total: items.length,
							groups: [
								{
									workspaceId,
									workspaceName: "Launch",
									latestAt: occurredAt,
									items,
								},
							],
						},
					},
				}),
			);
			const expected = ({ id, kind }: WorkspaceUnreadItem) => ({
				updates: [{ workspaceId, id, kind, occurredAt }],
			});
			await page.route(
				"**/api/rpc/workspaceUnread/markInboxUpdatesRead",
				async (route) => {
					const { updates } = route.request().postDataJSON().json;
					items = items.filter(
						({ id }) => !updates.some((item: { id: string }) => item.id === id),
					);
					if (updates.some(({ id }: { id: string }) => id === update.id))
						items.push(late);
					await route.fulfill({ json: { json: { ok: true } } });
				},
			);

			await page.goto(`${server.origin}/inbox`);
			const inbox = page.getByRole("region", { name: "Unread notices" });
			const visibleTitle = ({ title }: WorkspaceUnreadItem) =>
				inbox.getByText(title!, { exact: true }).filter({ visible: true });
			await inbox.getByRole("button", { name: "Updates 1" }).click();
			await inbox.getByText("1 unread", { exact: true }).first().waitFor();
			assert.equal(
				await inbox.getByText("3 unread", { exact: true }).count(),
				0,
			);
			await visibleTitle(update).waitFor();
			assert.equal(await visibleTitle(request).count(), 0);
			const [sent] = await Promise.all([
				page.waitForRequest("**/api/rpc/workspaceUnread/markInboxUpdatesRead"),
				inbox.getByRole("button", { name: "Mark updates as read" }).click(),
			]);
			assert.deepEqual(sent.postDataJSON().json, expected(update));
			await visibleTitle(late).waitFor();
			await inbox.getByRole("button", { name: "All", exact: true }).click();
			await visibleTitle(request).waitFor();
			await visibleTitle(mention).waitFor();
			assert.equal(await visibleTitle(update).count(), 0);

			await inbox.getByRole("button", { name: "Actions for Launch" }).click();
			const [groupSent] = await Promise.all([
				page.waitForRequest("**/api/rpc/workspaceUnread/markInboxUpdatesRead"),
				page
					.getByRole("menuitem", { name: "Mark updates in this group as read" })
					.click(),
			]);
			assert.deepEqual(groupSent.postDataJSON().json, expected(late));
			await visibleTitle(late).waitFor({ state: "hidden" });
			await visibleTitle(request).waitFor();
			await visibleTitle(mention).waitFor();
			assert.ok(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			await page.close();
			console.log(`Inbox updates passed at ${width}px`);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
