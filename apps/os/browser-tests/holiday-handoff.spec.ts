import assert from "node:assert/strict";
import { chromium } from "playwright";
import { demoHolidayHandoffId, uid } from "../dev/demo-pack";
import { fid, WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

delete process.env.TEDIX_OS_FIXTURE_PACK;
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		const workspace = `/workspace/${WORKSPACE_REVENUE}`;
		const compose = `${workspace}?pane=workpiece&workpiece=gadget%3A${demoHolidayHandoffId}`;
		const inbox = "/work?tab=needs-you&type=questions";
		const sources = [
			{
				kind: "task",
				title: "Check the checkout total",
				path: `/work/items/${fid("70", 0xc1)}`,
				state: "ready",
				badges: ["Ready"],
			},
			{
				kind: "schedule",
				title: "Review the latest workspace schedule",
				path: workspace,
				state: "needs_access",
				badges: ["Needs access"],
			},
			{
				kind: "draft",
				title: "Review the opportunity cards draft",
				path: `${workspace}?pane=workpiece&workpiece=gadget%3A${uid(49, 14)}`,
				state: "needs_access_and_decision",
				badges: ["Needs access", "Needs a decision"],
			},
			{
				kind: "chat",
				title: "Checkout comparison",
				path: `/chat?conversation=${encodeURIComponent(`ws:${WORKSPACE_REVENUE}:${fid("96", 0xc1)}`)}`,
				state: "ready",
				badges: ["Ready"],
			},
		];
		for (const width of [1280, 375]) {
			const options = {
				viewport: { width, height: 850 },
				hasTouch: width === 375,
			};
			const maya = await browser.newPage(options);
			const alex = await browser.newPage({
				...options,
				extraHTTPHeaders: { "x-tedix-sample-person": "demo-alex" },
			});
			const title = `January coverage ${width}`;
			await maya.goto(server.origin + compose);
			const app = maya
				.frameLocator('iframe[title="Holiday handoff"]')
				.frameLocator("iframe");
			await app.getByRole("heading", { name: "Holiday handoff" }).waitFor();
			assert(
				await app
					.locator("body")
					.evaluate(
						() => document.documentElement.scrollWidth <= window.innerWidth,
					),
			);
			await app.getByLabel("Teammate").selectOption({ label: "Alex" });
			await app
				.getByLabel("File the handoff under")
				.selectOption({ label: "Reddit opportunities" });
			await app.getByLabel("Handoff title").fill(title);
			await app.getByLabel("First coverage day").fill("2027-01-02");
			await app.getByLabel("Last coverage day").fill("2027-01-01");
			for (const [index, source] of sources.entries()) {
				if (index)
					await app.getByRole("button", { name: "Add another link" }).click();
				const row = app.getByRole("group", { name: `Item ${index + 1}` });
				await row.getByLabel("Type").selectOption(source.kind);
				await row.getByLabel("Link title").fill(source.title);
				await row.getByLabel("Source link").fill(server.origin + source.path);
				await row.getByLabel("Readiness").selectOption(source.state);
			}
			const send = app.getByRole("button", { name: "Send to Work Inbox" });
			await send.click();
			await app
				.getByRole("status")
				.getByText(/last coverage day/)
				.waitFor();
			await app.getByLabel("Last coverage day").fill("2027-01-08");
			const receipt = maya.waitForResponse(
				(response) =>
					response.url().endsWith("/workInteractions/create") && response.ok(),
			);
			await send.click();
			await app
				.getByText("Handoff sent to your teammate’s Work Inbox.")
				.waitFor();
			const { json: request } = await (await receipt).json();
			assert.equal(request.creatorId, "dev-operator");
			assert.equal(request.requestedFromId, "demo-alex");
			assert.equal(request.kind, "coordination");

			await maya.goto(server.origin + inbox);
			await maya.getByRole("tab", { name: "Assigned to me" }).waitFor();
			assert.equal(await maya.getByText(title, { exact: true }).count(), 0);
			await alex.goto(server.origin + inbox);
			await alex.getByRole("link", { name: title, exact: true }).click();
			await alex.waitForURL(`**/work/interactions/${request.id}`);
			await alex.getByText(/Coverage: 2027-01-02 through 2027-01-08/).waitFor();
			for (const source of sources) {
				const link = alex.getByRole("link", { name: source.title });
				assert.equal(await link.getAttribute("href"), source.path);
				for (const badge of source.badges)
					await link.locator("..").getByText(badge, { exact: true }).waitFor();
			}
			await alex
				.getByText(/Only the authorized person can make a pending decision/)
				.waitFor();
			assert(
				await alex.evaluate(
					() => document.documentElement.scrollWidth <= window.innerWidth,
				),
			);
			await alex.getByRole("button", { name: "Acknowledge receipt" }).click();
			await alex.getByText("Receipt acknowledged", { exact: true }).waitFor();
			await alex.reload();
			await alex.getByText("Receipt acknowledged", { exact: true }).waitFor();
			await maya.close();
			await alex.close();
			console.log(
				`PASS at ${width} px: Maya sent four dated links, and Alex found and acknowledged the same handoff in Work.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
