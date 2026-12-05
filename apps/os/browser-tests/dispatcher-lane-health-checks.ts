import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

/*
 * Runners view on /work/capacity?view=runners. The checks run as two specs so CI
 * can shard them: `runLaneStates` (the problems region, runner details and
 * historical runners on a phone, then empty and error reports) and
 * `runLaneActivity` (busy/idle/stopped rows and long titles at phone and
 * narrow desktop widths). Row text, grouping and filler-free copy belong to
 * src/components/work-runners-page.test.tsx.
 */

async function withBrowser(
	run: (browser: Browser, origin: string, evidence: string) => Promise<void>,
) {
	const evidence =
		process.env.TEDIX_SCREENSHOT_DIR ??
		new URL("../node_modules/.cache/dispatcher-health/", import.meta.url)
			.pathname;
	await mkdir(evidence, { recursive: true });
	const server = await startFixtureServer();
	const browser = await chromium.launch({ headless: true });
	try {
		await run(browser, server.origin, evidence);
	} finally {
		await browser.close();
		await server.stop();
	}
}

export async function runLaneStates() {
	await withBrowser(async (browser, origin, evidence) => {
		{
			const width = 375;
			const page = await browser.newPage({ viewport: { width, height: 900 } });
			const at = new Date().toISOString();
			const stepAt = new Date(Date.now() - 45_000).toISOString();
			const pickedAt = new Date(Date.now() - 5 * 60_000).toISOString();
			const finishedAt = new Date(Date.now() - 12 * 60_000).toISOString();
			const staleAt = new Date(Date.now() - 3600_000).toISOString();
			const busyItemId = "11111111-1111-4111-8111-111111111111";
			const heldItemId = "22222222-2222-4222-8222-222222222222";
			const doneItemId = "33333333-3333-4333-8333-333333333333";

			await page.route("**/dispatcherHealth/list**", (route) =>
				route.fulfill({
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						json: {
							reportedAt: at,
							data: [
								{
									reporterId: "host-studio",
									machineName: "Studio Mac",
									cliVersion: "0.38.3",
									executor: "opencode",
									lane: "lane-opencode",
									running: true,
									observedAt: at,
									reportedAt: at,
									lastAdmissionAt: pickedAt,
									topReason: null,
									ageSeconds: 5,
									staleAfterSeconds: 300,
									stale: false,
									duty: {
										id: "lane-opencode",
										kind: "service",
										state: "running",
										observedAt: at,
										lastRunAt: pickedAt,
										lastExitAt: null,
										lastExitCode: null,
										lastExecutor: "opencode",
										restartsLastHour: 0,
										retryAt: null,
										lastProblem: null,
										problemSince: null,
										activity: {
											current: [
												{
													id: busyItemId,
													title: "Deliver Runners view",
													phase: "working",
													nativeActivity: {
														state: "tool_running",
														tool: "edit",
														observedAt: stepAt,
													},
												},
											],
											currentCount: 2,
											waiting: [],
											nextCheckAt: null,
											lastCompleted: {
												id: doneItemId,
												title: "Add Kumo adapters",
												completedAt: finishedAt,
											},
										},
										idle: {
											observedAt: at,
											held: 1,
											waitingOnPerson: 3,
											noCoordinator: 0,
											other: 0,
											complete: true,
										},
										skips: {
											observedAt: at,
											entries: [
												{
													workItemId: heldItemId,
													reason:
														"Coordinator hold: Waiting for verified parity",
													since: pickedAt,
												},
											],
										},
									},
								},
								{
									reporterId: "host-studio",
									machineName: "Studio Mac",
									cliVersion: "0.38.3",
									executor: "tedi",
									lane: "lane-tedi",
									running: true,
									observedAt: at,
									reportedAt: at,
									lastAdmissionAt: null,
									topReason: null,
									ageSeconds: 5,
									staleAfterSeconds: 300,
									stale: false,
									duty: {
										id: "lane-tedi",
										kind: "service",
										state: "running",
										observedAt: at,
										lastRunAt: pickedAt,
										lastExitAt: null,
										lastExitCode: null,
										lastExecutor: "tedi",
										restartsLastHour: 0,
										retryAt: null,
										lastProblem: null,
										problemSince: null,
										activity: {
											current: [],
											currentCount: 0,
											waiting: [],
											nextCheckAt: null,
											lastCompleted: null,
										},
										idle: {
											observedAt: at,
											held: 0,
											waitingOnPerson: 0,
											noCoordinator: 0,
											other: 0,
											complete: true,
										},
										skips: {
											observedAt: at,
											entries: [],
										},
									},
								},
								{
									reporterId: "host-old",
									machineName: "Retired Mac",
									cliVersion: null,
									executor: "codex",
									lane: "lane-old",
									running: true,
									observedAt: staleAt,
									reportedAt: staleAt,
									lastAdmissionAt: null,
									topReason: null,
									ageSeconds: 3600,
									staleAfterSeconds: 300,
									stale: true,
								},
							],
						},
					}),
				}),
			);

			await page.goto(`${origin}/work/capacity?view=runners`);
			await page
				.getByRole("heading", { level: 1, name: "Runners", exact: true })
				.waitFor();

			// The page opens with whether runners are taking Work and the next
			// action; the remaining problems follow with their clearing links.
			const status = page.getByRole("region", {
				name: "Runner status",
				exact: true,
			});
			await status
				.getByText("Runners are taking Work", { exact: true })
				.waitFor();
			await status
				.getByRole("link", { name: "Answer 3 open questions", exact: true })
				.waitFor();
			const problems = page.getByRole("region", {
				name: "Runner problems",
				exact: true,
			});
			await problems.waitFor();
			assert.ok(
				await page.evaluate(() => {
					const [first, second] = [
						document.querySelector('[data-runners-now="taking"]'),
						document.querySelector('[aria-label="Runner problems"]'),
					];
					return Boolean(
						first &&
						second &&
						first.compareDocumentPosition(second) &
							Node.DOCUMENT_POSITION_FOLLOWING,
					);
				}),
				"runner status comes before the remaining problems",
			);
			await problems
				.getByText("Waiting for verified parity", { exact: false })
				.waitFor();
			await problems
				.getByRole("link", { name: "Review held work", exact: true })
				.waitFor();

			// Opening a runner shows its skipped tasks with explicit hold reasons.
			const busyRow = page.locator('[data-runner-row="lane-opencode"]');
			await busyRow.waitFor();
			const toggle = busyRow.getByRole("button", {
				name: "Show details for OpenCode",
				exact: true,
			});
			await toggle.click();
			const details = page.locator('[data-runner-details="lane-opencode"]');
			await details.waitFor();
			assert.match(await details.innerText(), /Coordinator hold/);
			assert.match(await details.innerText(), /Waiting for verified parity/);

			// Historical runners stay collapsed until asked for.
			assert.equal(
				await page.locator('[data-runner-row="lane-old"]').isVisible(),
				false,
			);
			await page
				.getByRole("button", { name: "Historical runners (1)", exact: true })
				.click();
			await page.locator('[data-runner-row="lane-old"]').waitFor();

			assert.ok(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
				`${width}px: no horizontal overflow on Runners page`,
			);
			await page.screenshot({
				path: `${evidence}/runners-states-${width}.png`,
			});
			await page.close();
		}

		// Empty and error states
		for (const mode of ["empty", "error"] as const) {
			const page = await browser.newPage({
				viewport: { width: 1280, height: 900 },
			});
			await page.route("**/dispatcherHealth/list**", (route) =>
				route.fulfill({
					status: mode === "error" ? 503 : 200,
					contentType: "application/json",
					body: JSON.stringify({
						json:
							mode === "error"
								? { message: "Unavailable" }
								: { reportedAt: new Date().toISOString(), data: [] },
					}),
				}),
			);
			await page.goto(`${origin}/work/capacity?view=runners`);
			await page
				.getByText(
					mode === "empty"
						? "No runners are set up"
						: "Runner status is unavailable",
					{ exact: true },
				)
				.waitFor();
			assert.equal(await page.locator("[data-runner-row]").count(), 0);
			await page.close();
		}
		console.log(
			"PASS: Runners view problems, runner details, historical runners on a phone; empty and error reports",
		);
	});
}

export async function runLaneActivity(theme: "light" | "dark") {
	await withBrowser(async (browser, origin, evidence) => {
		// Below 640px the table drops columns; 1048px is the narrowest two-column
		// desktop, so a wider desktop adds no new overflow risk.
		for (const width of [375, 1048]) {
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				colorScheme: theme,
			});
			await page.addInitScript(
				(value) => localStorage.setItem("tedix-os-theme", value),
				theme,
			);
			const at = new Date().toISOString();
			const silentSince = new Date(Date.now() - 5 * 60_000).toISOString();
			const currentId = "11111111-1111-4111-8111-111111111111";
			const completedId = "33333333-3333-4333-8333-333333333333";
			const workTitle =
				"Build the guide with a detailed tenant-configured task title that stays readable without causing horizontal overflow";

			await page.route("**/dispatcherHealth/list**", (route) =>
				route.fulfill({
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						json: {
							reportedAt: at,
							data: [
								{
									reporterId: "host-activity",
									machineName: "Activity Mac",
									cliVersion: "0.38.3",
									executor: "codex",
									lane: "service-busy",
									running: true,
									observedAt: at,
									reportedAt: at,
									lastAdmissionAt: at,
									topReason: null,
									stale: false,
									ageSeconds: 0,
									staleAfterSeconds: 300,
									duty: {
										id: "service-busy",
										kind: "service",
										state: "running",
										observedAt: at,
										lastRunAt: at,
										lastExitAt: null,
										lastExitCode: null,
										lastExecutor: "codex",
										restartsLastHour: 0,
										retryAt: null,
										lastProblem: null,
										activity: {
											current: [
												{
													id: currentId,
													title: workTitle,
													phase: "working",
													nativeActivity: {
														state: "provider_waiting",
														observedAt: silentSince,
													},
												},
											],
											currentCount: 4,
											waiting: [],
											nextCheckAt: null,
											lastCompleted: {
												id: completedId,
												title: "Publish the guide",
												completedAt: at,
											},
										},
									},
								},
								{
									reporterId: "host-activity",
									machineName: "Activity Mac",
									cliVersion: "0.38.3",
									executor: "claude-code",
									lane: "service-idle",
									running: true,
									observedAt: at,
									reportedAt: at,
									lastAdmissionAt: null,
									topReason: null,
									stale: false,
									ageSeconds: 0,
									staleAfterSeconds: 300,
									duty: {
										id: "service-idle",
										kind: "service",
										state: "running",
										observedAt: at,
										lastRunAt: at,
										lastExitAt: null,
										lastExitCode: null,
										lastExecutor: "claude-code",
										restartsLastHour: 0,
										retryAt: null,
										lastProblem: null,
										activity: {
											current: [],
											currentCount: 0,
											waiting: [],
											nextCheckAt: null,
											lastCompleted: null,
										},
									},
								},
								{
									reporterId: "host-activity",
									machineName: "Activity Mac",
									cliVersion: "0.38.3",
									executor: "devin",
									lane: "service-stopped",
									running: false,
									observedAt: at,
									reportedAt: at,
									lastAdmissionAt: null,
									topReason: null,
									stale: false,
									ageSeconds: 0,
									staleAfterSeconds: 300,
									duty: {
										id: "service-stopped",
										kind: "service",
										state: "stopped",
										observedAt: at,
										lastRunAt: at,
										lastExitAt: at,
										lastExitCode: 1,
										lastExecutor: "devin",
										restartsLastHour: 2,
										retryAt: null,
										lastProblem: "Runner stopped unexpectedly",
									},
								},
							],
						},
					}),
				}),
			);

			await page.goto(`${origin}/work/capacity?view=runners`);
			await page.locator('[data-runner-row="service-busy"]').waitFor();
			await page.locator('[data-runner-row="service-idle"]').waitFor();
			await page.locator('[data-runner-row="service-stopped"]').waitFor();
			assert.equal(await page.locator("html").getAttribute("data-mode"), theme);
			assert.ok(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
				`${width}/${theme}: no horizontal overflow`,
			);
			await page.screenshot({
				path: `${evidence}/runners-activity-${width}-${theme}.png`,
			});
			await page.close();
		}
		console.log(`PASS: Runners activity states in ${theme} theme`);
	});
}
