import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, a person opens Office while the activity read fails; the
// timeline says it is unavailable (not that nothing happened), Retry loads it,
// receipts use plain wording, the Sources filter narrows to the supervisor's
// entries, and nothing overflows.

const server = await startFixtureServer();
const browser = await chromium.launch({ headless: true });
try {
	const width = 375;
	const theme = "light";
	const page = await browser.newPage({
		viewport: { width, height: 900 },
		reducedMotion: "reduce",
	});
	const failures: string[] = [];
	page.on("pageerror", (error) => failures.push(error.message));
	page.on("requestfailed", (request) =>
		failures.push(
			`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`,
		),
	);
	try {
		let failRead = true;
		await page.route(
			"**/api/rpc/workAgentSessions/listOperations",
			async (route) => {
				if (failRead)
					await route.fulfill({
						status: 503,
						contentType: "application/json",
						body: JSON.stringify({ message: "Fixture unavailable" }),
					});
				else await route.continue();
			},
		);
		// Office left Work; it opens like any other app in a workspace.
		const rpc = async (procedure: string, json: unknown) => {
			const response = await page.request.post(
				`${server.origin}/api/rpc/${procedure}`,
				{ data: { json } },
			);
			assert(response.ok(), `${procedure}: ${await response.text()}`);
			return (await response.json()).json;
		};
		const { workspace } = await rpc("osWorkspaces/workspaces/create", {
			name: "Office check",
		});
		const { gadget } = await rpc("osWorkspaces/gadgets/create", {
			workspaceId: workspace.id,
			name: "Office",
		});
		await rpc("osWorkspaces/gadgets/revise", {
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: {
				entry: "tedix:app/office",
				capabilities: [],
				config: { version: 1 },
			},
		});
		await page.goto(
			`${server.origin}/workspace/${workspace.id}?workpiece=${encodeURIComponent(`gadget:${gadget.id}`)}&pane=workpiece`,
		);
		const timeline = page.locator("[aria-labelledby=office-timeline-title]");
		await timeline.getByRole("alert").waitFor();
		assert.equal(
			await timeline
				.getByText(
					"Activity is unavailable; this does not mean nothing happened.",
					{ exact: true },
				)
				.count(),
			1,
		);
		failRead = false;
		await timeline.getByRole("button", { name: "Retry activity" }).click();
		await timeline
			.getByText("Reply saved; delivery is unconfirmed", { exact: true })
			.waitFor();
		await page.evaluate((theme) => {
			document.documentElement.dataset.mode = theme;
			document.documentElement.style.colorScheme = theme;
		}, theme);
		await page.evaluate(() => document.fonts.ready);
		await timeline.scrollIntoViewIfNeeded();
		assert.equal(
			await timeline
				.getByText("4 matching reports combined", { exact: false })
				.count(),
			1,
		);
		assert.equal(
			await timeline
				.getByText("Work closed; successful Attempt and result note recorded", {
					exact: true,
				})
				.count(),
			1,
		);
		const sources = timeline.getByRole("combobox", {
			name: "Sources",
			exact: true,
		});
		assert.equal(await sources.innerText(), "Every source");
		await sources.click();
		await page.getByRole("option", { name: "Supervisor", exact: true }).click();
		await timeline
			.getByText("Reply fallback · Queued or unconfirmed; pickup is unknown", {
				exact: true,
			})
			.waitFor();
		assert.equal(
			await timeline
				.getByText("Reply saved; delivery is unconfirmed", { exact: true })
				.count(),
			0,
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`${width}/${theme}: no page overflow`,
		);
		assert.equal(
			await timeline.locator('a[href^="/work/interactions/"]').count(),
			1,
		);
		console.log(
			`Office timeline ${width}/${theme}: source filtering, receipt wording, links and width passed`,
		);
	} catch (error) {
		console.error("Office fixture diagnostics", {
			width,
			theme,
			url: page.url(),
			failures,
			text: (await page.locator("body").innerText()).slice(0, 4000),
		});
		throw error;
	} finally {
		await page.close();
	}
} finally {
	await browser.close();
	await server.stop();
}
