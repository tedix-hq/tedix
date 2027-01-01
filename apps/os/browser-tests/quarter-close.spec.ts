import assert from "node:assert/strict";
import { chromium } from "playwright";
import { App } from "../src/runtime-apps/quarter-close/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const quarter = "2026-Q3";
const scorecard = "Summer goals";
const source = "https://metrics.example.test/weekly";
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage({
			viewport: { width: 1280, height: 900 },
		});
		await routeSandboxProxy(page);
		const response = await page.request.post(
			`${server.origin}/api/rpc/osWorkspaces/workspaces/create`,
			{ data: { json: { name: "Example goals", visibility: "private" } } },
		);
		assert(response.ok(), await response.text());
		const { workspace } = (await response.json()).json;
		const metTitle = "More returning customers";
		const missedTitle = "Fewer hours to resolve a request";
		const goals = [
			{
				title: metTitle,
				target: 100,
				actual: 110,
				unit: "customers",
				result: "met",
			},
			{
				title: missedTitle,
				target: 5,
				actual: 7,
				unit: "hours",
				result: "missed",
			},
		].map(({ title, target, actual, unit, result }) => ({
			id: crypto.randomUUID(),
			title,
			revision: crypto.randomUUID(),
			target: { value: target, unit, date: "2026-09-30" },
			actual: { value: actual, date: "2026-09-29", source },
			result,
		}));
		const stored = new Map<string, unknown>();
		const kv = {
			get: (key: string) => stored.get(key),
			put: (key: string, value: unknown) =>
				stored.set(key, structuredClone(value)),
			// Like app storage: pairs to iterate, not a Map.
			list: () => stored.entries(),
		};
		const makeApp = (role: string) =>
			new App(
				{ storage: { kv } },
				{
					CONFIG: { settings: { slot: "organization_goals" } },
					CALLER: { role, principal: { kind: "user", id: "example" } },
					TEDIX: {
						goalsRead: async (
							_slot: string,
							args: { view: string; ids?: string[] },
						) =>
							args.view === "access"
								? { allowed: true }
								: {
										goals: args.ids
											? goals.filter((goal) => args.ids!.includes(goal.id))
											: goals,
										nextOffset: null,
									},
					},
				},
			);
		await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
			// Sample OS has no Dynamic Workers; run the actual app methods with
			// fixture goal data, sharing the store across fresh app instances.
			const { method, args } = route.request().postDataJSON().json;
			const app = makeApp("build");
			const result = await Reflect.apply(Reflect.get(app, method), app, args);
			await route.fulfill({ json: { json: { result } } });
		});
		await page.goto(`${server.origin}/workspace/${workspace.id}`);
		await page
			.getByRole("button", { name: "New", exact: true })
			.first()
			.click();
		await page.getByRole("menuitem", { name: "App", exact: true }).click();
		await page.getByRole("button", { name: "Add quarter close" }).click();
		const frame = page
			.frameLocator('iframe[title="Quarter close"]')
			.frameLocator("iframe");
		await frame.getByLabel("Calendar quarter", { exact: false }).fill(quarter);
		await frame.getByRole("button", { name: "Open quarter" }).click();
		await frame.getByLabel("Scorecard name").fill(scorecard);
		await frame
			.getByLabel(`${metTitle}: Carry-forward decision`)
			.selectOption("leaveBehind");
		await frame
			.getByLabel(`${missedTitle}: Carry-forward decision`)
			.selectOption("carryForward");
		const close = frame.getByRole("button", {
			name: "Close quarter",
			exact: true,
		});

		goals[0]!.revision = crypto.randomUUID();
		await close.click();
		await frame
			.getByRole("alert")
			.filter({ hasText: "A selected goal or reading changed" })
			.waitFor();
		assert.equal(stored.size, 0);
		await frame.getByRole("button", { name: "Open quarter" }).click();
		await frame.getByLabel("Scorecard name").fill(scorecard);
		await frame
			.getByLabel(`${metTitle}: Carry-forward decision`)
			.selectOption("leaveBehind");
		await frame
			.getByLabel(`${missedTitle}: Carry-forward decision`)
			.selectOption("carryForward");
		await close.click();
		await frame
			.getByRole("heading", { name: scorecard, exact: true })
			.waitFor();

		const decisions = goals.map(({ id, title, revision }) => ({
			id,
			title,
			revision,
			decision: "carryForward",
		}));
		await assert.rejects(
			makeApp("use").close({ quarter, name: "Changed", decisions }),
		);
		assert.deepEqual(
			await makeApp("build").close({ quarter, name: "Changed", decisions }),
			{
				error: "alreadyClosed",
			},
		);
		goals[0]!.actual.value = 1;
		goals[1]!.title = "Changed after close";
		await page
			.context()
			.route(source, (route) =>
				route.fulfill({ body: "Weekly reading source" }),
			);

		for (const width of [1280, 375]) {
			await page.setViewportSize({ width, height: 900 });
			await page.reload();
			await frame
				.getByRole("button", { name: `${quarter} · ${scorecard}` })
				.click();
			await frame
				.getByRole("heading", { name: scorecard, exact: true })
				.waitFor();
			const met = frame.getByRole("article").filter({ hasText: metTitle });
			const missed = frame
				.getByRole("article")
				.filter({ hasText: missedTitle });
			for (const [card, expected] of [
				[
					met,
					["100 customers", "110 customers", "Met", "Do not carry forward"],
				],
				[missed, ["5 hours", "7 hours", "Missed", "Carry forward"]],
			] as const)
				for (const text of expected)
					await card
						.getByText(text, {
							exact: !text.includes("customers") && !text.includes("hours"),
						})
						.waitFor();
			const opened = page.waitForEvent("popup");
			await missed.getByRole("link", { name: /Open reading source/ }).click();
			const popup = await opened;
			await popup.getByText("Weekly reading source").waitFor();
			assert.equal(popup.url(), source);
			await popup.close();
			assert(
				await frame
					.locator("main")
					.evaluate(
						(main) =>
							main.scrollWidth <= main.clientWidth &&
							document.documentElement.scrollWidth <= innerWidth,
					),
			);
			if (process.env.QUARTER_CLOSE_PROOF_DIR)
				await page.screenshot({
					path: `${process.env.QUARTER_CLOSE_PROOF_DIR}/quarter-close-${width}.png`,
				});
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
