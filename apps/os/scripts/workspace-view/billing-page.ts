import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BillingDailyUsageSchema } from "@tedix/api-contract/schemas/billing";
import type { Page, Response } from "playwright";
import * as z from "zod";
import { agentBillingLedgerPath } from "../../src/auth/agent-browser-read-paths";
import { fetchWithAgent } from "./agent-session";

const billingLedgerReceipt = z.object({
	json: z.object({
		period: z.enum(["24h", "7d", "30d"]),
		pagination: z.object({ totalRows: z.number() }),
		rows: z.array(
			z.object({
				tediName: z.string(),
				sessionType: z.string(),
				source: z.string(),
				model: z.string(),
			}),
		),
	}),
});

export async function checkBilling(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
) {
	const url = new URL("/admin/billing", osUrl);
	const statusPath = "/auth/session-broker/status";
	const readPaths = [
		"/api/rpc/billing/getOverview",
		"/api/rpc/billing/getDailyUsage",
		agentBillingLedgerPath,
	];
	const timeout = 50_000;
	const receipt = (response: Response) =>
		z.uuid().parse(response.headers()["x-tedix-gateway-execution-id"]);
	await page.route(
		(address) =>
			address.origin === url.origin &&
			!address.search &&
			[url.pathname, statusPath, ...readPaths].includes(address.pathname),
		(route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed =
				path === url.pathname
					? request.isNavigationRequest() &&
						request.frame() === page.mainFrame() &&
						request.method() === "GET"
					: !request.isNavigationRequest() &&
						request.method() === (path === statusPath ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	await mkdir(screenshotDir, { recursive: true });
	const overview = page
		.waitForResponse(
			(response) => response.url() === new URL(readPaths[0]!, url).href,
			{ timeout },
		)
		.catch(() => null);
	const ledgerUrl = new URL(agentBillingLedgerPath, url).href;
	const ledgerRead = (period: string) =>
		page
			.waitForResponse(
				(response) =>
					response.url() === ledgerUrl &&
					response.request().method() === "POST" &&
					response.request().postDataJSON()?.json?.period === period,
				{ timeout },
			)
			.catch(() => null);
	// Recent calls loads its default period with the page.
	const firstLedger = ledgerRead("7d");
	const chart = page.getByRole("figure", {
		name: /^(?:Daily share of the monthly credit allowance|Credits used each day) by AI, tool runs and tools \(UTC\)$/,
	});
	const controls = page.getByRole("group", { name: "Usage window" });
	const windows = [];
	let documentExecutionId: string | undefined;
	for (const [window, label] of [
		["month", "This month"],
		["30d", "Last 30 days"],
		["7d", "Last 7 days"],
	] as const) {
		const pending = page
			.waitForResponse(
				(response) =>
					response.url() === new URL(readPaths[1]!, url).href &&
					response.request().method() === "POST" &&
					response.request().postDataJSON()?.json?.window === window,
				{ timeout },
			)
			.catch(() => null);
		const button = controls.getByRole("button", { name: label, exact: true });
		if (window === "month") {
			const document = await page.goto(url.href, { timeout });
			if (!document?.ok())
				throw new Error(
					`Billing document refused (HTTP ${document?.status()}).`,
				);
			documentExecutionId = receipt(document);
		} else {
			await button.click({ timeout });
		}
		const response = await pending;
		if (!response?.ok())
			throw new Error(
				`Billing window ${window} refused (HTTP ${response?.status()}).`,
			);
		const days = BillingDailyUsageSchema.parse((await response.json()).json);
		await chart.waitFor({ timeout });
		if (
			(await button.getAttribute("aria-pressed")) !== "true" ||
			(await chart.getByRole("listitem").count()) !== days.length ||
			!(await chart.locator("[data-series]").first().isVisible())
		)
			throw new Error(`Billing did not render the chart for ${window}.`);
		const screenshot = join(screenshotDir, `billing-${window}.png`);
		await page.screenshot({ path: screenshot, fullPage: true });
		windows.push({
			window,
			screenshot,
			days: days.length,
			executionId: receipt(response),
		});
	}
	const overviewResponse = await overview;
	if (!overviewResponse?.ok())
		throw new Error("Billing Overview did not load.");
	const thisMonth = page.getByRole("region", {
		name: "This month",
		exact: true,
	});
	await thisMonth.waitFor({ timeout });
	const creditMetrics = {} as Record<string, string>;
	for (const label of [
		"Credits used",
		"Left from plan",
		"Credit pack balance",
		"Pay-as-you-go",
	]) {
		const item = thisMonth.locator('[data-slot="metric-item"]').filter({
			has: page.getByRole("term").getByText(label, { exact: true }),
		});
		const value = (
			await item.getByRole("definition").first().textContent({ timeout })
		)?.trim();
		if (!value) throw new Error(`Billing This month has no ${label} value.`);
		creditMetrics[label] = value;
	}
	const creditsScreenshot = join(screenshotDir, "billing-this-month.png");
	await thisMonth.screenshot({ path: creditsScreenshot });
	const calls = page.locator('section[aria-label="Recent calls"]');
	const periodPicker = page.getByRole("combobox", { name: "Cost period" });
	const periods = [];
	for (const [period, label] of [
		["7d", "Last 7 days"],
		["24h", "Last 24 hours"],
		["30d", "Last 30 days"],
	] as const) {
		let pending = firstLedger;
		if (period !== "7d") {
			pending = ledgerRead(period);
			await periodPicker.click({ timeout });
			await page
				.getByRole("option", { name: label, exact: true })
				.click({ timeout });
		}
		const response = await pending;
		if (!response?.ok())
			throw new Error(
				`Recent calls for ${period} refused (HTTP ${response?.status()}).`,
			);
		const { json } = billingLedgerReceipt.parse(await response.json());
		if (json.period !== period)
			throw new Error(`Recent calls returned ${json.period} for ${period}.`);
		const expected = json.rows.map((row) => [
			row.sessionType === "unattributed" ? "Unattributed" : row.tediName,
			row.source,
			row.model,
		]);
		if (expected.length === 0)
			await calls
				.getByText("No calls in this period.", { exact: true })
				.waitFor({ timeout });
		else
			await page.waitForFunction(
				(expected) => {
					const rows = document.querySelectorAll(
						'section[aria-label="Recent calls"] tbody tr',
					);
					return (
						rows.length === expected.length &&
						expected.every((cells, i) =>
							cells.every(
								(cell, j) =>
									rows[i]!.children[j + 1]?.textContent?.trim() === cell,
							),
						)
					);
				},
				expected,
				{ timeout },
			);
		const screenshot = join(screenshotDir, `billing-calls-${period}.png`);
		await calls.screenshot({ path: screenshot });
		periods.push({
			period,
			screenshot,
			renderedRows: expected.length,
			totalRows: json.pagination.totalRows,
			executionId: receipt(response),
		});
	}
	if (!periods.some(({ renderedRows }) => renderedRows > 0))
		throw new Error("No ledger rows were available to verify Recent calls.");
	const refused = await page.request.post(
		new URL("/api/rpc/billing/setCreditCaps", url).href,
		{
			headers: { Authorization: authorization },
			data: { json: { tediCaps: "invalid" } },
			maxRedirects: 0,
			timeout,
		},
	);
	if (refused.status() !== 403)
		throw new Error(
			`Billing write was not refused (HTTP ${refused.status()}).`,
		);
	return {
		url: url.href,
		agentSessionId,
		documentExecutionId,
		overviewExecutionId: receipt(overviewResponse),
		creditMetrics,
		creditsScreenshot,
		windows,
		periods,
		writeRefused: true,
	};
}
