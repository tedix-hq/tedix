import assert from "node:assert/strict";
import { chromium } from "playwright";
import { WORK_INSIGHT_METRICS } from "@tedix/api-contract/schemas/work-activity";
import { WORKSPACE_REVENUE, fid } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

const server = await startFixtureServer();
const browser = await chromium.launch();
try {
	const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
	const at = "2026-01-01T12:00:00.000Z";
	const conversationId = "recap";
	const project = fid("42", 1);
	const report = `${server.origin}/work?tab=insights&period=custom&from=2026-01-01&until=2026-01-02&project=${project}&actor=%22123%22`;
	const chat = `${server.origin}/chat?conversation=ws:${WORKSPACE_REVENUE}:${conversationId}`;
	let reply = `[Read report](${report.slice(server.origin.length)})`;
	let available = true;
	let named = false;
	const countsScope =
		"These counts cover recorded activity on Work you can open, within the selected filters.";
	let viewerScoped = true;
	let reads = 0;
	const tasks = [
		"Check deployment",
		"Update guide",
		"Fix sign-in",
		"Review plan",
	];
	await page.route("**/api/rpc/workItems/listActivity", (route) => {
		const input = route.request().postDataJSON().json;
		if (input.limit >= 20) {
			reads++;
			assert.equal(input.projectId, project);
			assert.deepEqual(input.insights, {
				from: "2026-01-01T00:00:00.000Z",
				until: "2026-01-03T00:00:00.000Z",
				actorId: named ? "cto" : "123",
			});
		}
		return route.fulfill({
			json: {
				json: {
					// One busy task fills the first page; the others are further back.
					events: (input.cursor ? [1, 2, 2, 3, 4] : [1, 1, 1]).map(
						(task, index) => ({
							id: `${input.cursor ? "older" : "newer"}-${index}`,
							workItemId: fid("42", task),
							workItemTitle: tasks[task - 1],
							workItemUrl: `${server.origin}/work/items/${fid("42", task)}`,
						}),
					),
					nextCursor: { at, id: "more" },
					insights: [],
					insightTotals: [{ eventType: "work.completed", count: 7 }],
					insightReportUrl: report,
					insightCountsScope: viewerScoped ? countsScope : undefined,
					insightCards: available
						? Object.entries(WORK_INSIGHT_METRICS).map(
								([eventType, label]) => ({
									eventType,
									label,
									count: eventType === "work.completed" ? 7 : 0,
								}),
							)
						: undefined,
				},
			},
		});
	});
	await page.routeWebSocket(/\/workspace\/[^/]+\/chat(?:\?|$)/, (socket) => {
		socket.onMessage((data) => {
			const request = JSON.parse(String(data));
			const send = (event: unknown) => socket.send(JSON.stringify(event));
			if (request.type === "ping") return send({ type: "pong" });
			if (request.type !== "subscribe") return;
			send({
				type: "hello",
				cursor: 0,
				serverTime: at,
				conversations: [
					{
						id: conversationId,
						title: "Project recap",
						updatedAt: at,
						lastTurnAt: at,
					},
				],
				waiting: [],
				viewerId: "reader",
			});
			if (request.conversationId === conversationId) {
				for (let index = 0; index < 2; index++) {
					const stamp = { turnId: `report-${index}`, conversationId, at };
					send({
						...stamp,
						seq: index * 3 + 1,
						type: "turn.started",
						text: "Show project activity",
						authorKind: "person",
						authorId: "reader",
					});
					send({
						...stamp,
						seq: index * 3 + 2,
						type: "assistant.done",
						messageId: stamp.turnId,
						text: reply,
					});
					send({
						...stamp,
						seq: index * 3 + 3,
						type: "turn.finished",
						status: "done",
						durationMs: 10,
					});
				}
			}
			send({ type: "caught_up", conversationId: request.conversationId });
		});
	});
	await page.goto(chat);
	const chart = page.getByRole("figure", { name: "Work Insights" });
	await chart
		.getByRole("listitem")
		.filter({ hasText: "Tasks closed" })
		.getByText("7")
		.waitFor();
	assert.equal(await chart.count(), 1);
	assert.equal(await chart.getByRole("listitem").count(), 6);
	await chart.getByRole("link", { name: "Fix sign-in" }).waitFor();
	assert.deepEqual(await chart.getByRole("link").allTextContents(), [
		"Open Work Insights",
		...tasks.slice(0, 3),
	]);
	assert.equal(reads, 2);
	await chart.locator("figcaption").getByText(countsScope).waitFor();
	assert.equal(
		await chart.evaluate(
			(el) =>
				el.scrollWidth <= el.clientWidth &&
				el.getBoundingClientRect().right <= innerWidth,
		),
		true,
	);
	const open = chart.getByRole("link", { name: "Open Work Insights" });
	await open.focus();
	await page.keyboard.press("Tab");
	assert.equal(
		await chart
			.getByRole("link", { name: "Check deployment" })
			.evaluate((el) => document.activeElement === el),
		true,
	);
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Enter");
	await page.waitForURL(report);
	await page.getByText("7 tasks closed.", { exact: true }).waitFor();
	reply = `[Read report](${report.slice(server.origin.length).replace("%22123%22", "cto")})`;
	named = true;
	viewerScoped = false;
	await page.goto(chat);
	await chart.getByRole("listitem").getByText("7").waitFor();
	assert.equal(await chart.getByText(countsScope).count(), 0);
	named = false;
	reply = `[Read report](${report.slice(server.origin.length)})`;
	available = false;
	await page.goto(chat);
	await chart.getByText("Insights unavailable.").waitFor();
	assert.equal(await chart.getByRole("listitem").count(), 0);
	const before = reads;
	reply = `[Other organization](https://other.example${new URL(report).pathname}${new URL(report).search}) and code: \`${report}\``;
	await page.reload();
	await page.getByRole("link", { name: "Other organization" }).last().waitFor();
	assert.equal(await chart.count(), 0);
	assert.equal(reads, before);
	console.log(
		"PASS: scoped chat counts, evidence focus, report navigation, 360px layout, unavailable data and foreign links",
	);
} finally {
	await browser.close();
	await server.stop();
}
