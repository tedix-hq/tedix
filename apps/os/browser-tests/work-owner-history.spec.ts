import assert from "node:assert/strict";
import { chromium } from "playwright";
import { TEAM_MEMBERS } from "../dev/local-fixtures/apps";
import { WORK_ITEMS } from "../dev/local-fixtures/work";
import { startFixtureServer } from "./fixture-server";

const item = WORK_ITEMS[0]!;
const people = ["Imani Cole", "Morgan Reed", "Robin Shaw"].map(
	(name, index) => {
		const userId = `fictional-handoff-${index}`;
		return {
			...TEAM_MEMBERS[0]!,
			id: `10000000-0000-4000-8000-00000000000${index}`,
			userId,
			descopeUserId: userId,
			name,
			email: `${userId}@example.test`,
		};
	},
);
const [previousOwner, newOwner, editor] = [people[0]!, people[1]!, people[2]!];
const occurredAt = "2026-12-01T09:30:00.000Z";
const path = `/work/items/${item.id}?tab=activity`;
const server = await startFixtureServer(path);
try {
	const browser = await chromium.launch({ headless: true });
	try {
		for (const width of [1440, 375]) {
			const page = await browser.newPage({ viewport: { width, height: 900 } });
			const members = Promise.withResolvers<void>();
			try {
				await page.route("**/api/rpc/members/listMembers", async (route) => {
					await members.promise;
					await route.fulfill({
						json: {
							json: {
								data: people,
								pagination: {
									total: people.length,
									limit: 100,
									offset: 0,
									hasMore: false,
								},
							},
						},
					});
				});
				await page.route("**/api/rpc/workItems/listEvents", (route) =>
					route.fulfill({
						json: {
							json: {
								events: [
									{
										sequence: 1,
										id: "fictional-owner-handoff",
										orgId: item.orgId,
										workItemId: item.id,
										attemptId: null,
										eventType: "work.specification_updated",
										actorType: "user",
										actorId: editor.userId,
										actorSessionId: null,
										payload: {
											ownerChange: {
												from: { type: "user", id: previousOwner.userId },
												to: { type: "user", id: newOwner.userId },
											},
										},
										occurredAt,
									},
								],
								nextSequence: null,
							},
						},
					}),
				);
				await page.goto(`${server.origin}${path}`);
				const history = page.getByRole("list", {
					name: "History",
					exact: true,
				});
				const row = history.getByRole("listitem");
				const time = row.locator("time");
				await row
					.getByText("Accountable owner changed", { exact: true })
					.waitFor();
				await time.waitFor();
				assert.equal(await time.getAttribute("datetime"), occurredAt);
				assert.match(await row.innerText(), /Editor ·/);
				assert.doesNotMatch(
					await row.innerText(),
					/Owner name unavailable|User ·/i,
				);

				members.resolve();
				await row
					.getByText(
						`Accountable owner changed from ${previousOwner.name} to ${newOwner.name}`,
						{ exact: true },
					)
					.waitFor();
				await row.getByText(`${editor.name} ·`, { exact: false }).waitFor();
				assert.equal(await time.getAttribute("datetime"), occurredAt);
				assert.doesNotMatch(await row.innerText(), /Owner name unavailable/i);
				assert.ok(
					await row.evaluate(
						(element) => element.scrollWidth <= element.clientWidth,
					),
				);
				console.log(
					`PASS ${width}px: History shows the handoff and time during lookup, then both owners, the editor and time in the same row.`,
				);
			} finally {
				members.resolve();
				await page.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
