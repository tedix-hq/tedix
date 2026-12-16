import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BillingDailyUsageSchema } from "@tedix/api-contract/schemas/billing";
import {
	McpPaymentListPoliciesOutputSchema,
	McpPaymentSetBudgetPolicyOutputSchema,
} from "@tedix/api-contract/schemas/mcp-payments";
import type { Page, Response } from "playwright";
import * as z from "zod";
import { agentBillingLedgerPath } from "../../src/auth/agent-browser-pages";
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

const sidebarPages = [
	{
		path: "/computers",
		heading: "Computers",
		reads: [
			"/api/rpc/osWorkspaces/gadgets/workApps",
			"/api/rpc/dispatcherHealth/list",
			"/api/rpc/workItems/listAttemptProjection",
		],
	},
	{
		path: "/computers/limits",
		heading: "Computers",
		reads: [
			"/api/rpc/osWorkspaces/gadgets/workApps",
			"/api/rpc/workItems/listResourcePools",
		],
	},
	{
		path: "/usage",
		heading: "Usage",
		reads: [
			"/api/rpc/osWorkspaces/gadgets/workApps",
			"/api/rpc/billing/getAgentUsage",
		],
	},
	{
		// The document load reads one budget policy instead of a sidebar app.
		path: "/admin/payments",
		heading: "Agent payments",
		reads: [
			"/api/rpc/mcpPayments/listEvents",
			"/api/rpc/mcpPayments/spendSummary",
			"/api/rpc/mcpPayments/listPolicies",
		],
	},
] as const;
const pageFailures = [
	"Computers unavailable",
	"Usage unavailable",
	"Shared limits unavailable",
	"Usage is unavailable",
	"Usage could not be loaded",
	"You don’t have access to usage",
	"Payments are unavailable",
	"The payment ledger could not be read",
];

export async function checkSidebarPages(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
	verifyPayments = false,
) {
	const statusPath = "/auth/session-broker/status";
	const origin = new URL(osUrl).origin;
	const checks = verifyPayments
		? sidebarPages.filter(({ path }) => path === "/admin/payments")
		: sidebarPages;
	const documents = new Set(checks.map(({ path }) => path));
	const reads = new Set<string>(checks.flatMap(({ reads }) => reads));
	if (verifyPayments) {
		reads.add("/api/rpc/mcpPayments/setVerificationBudget");
		reads.add("/api/rpc/mcpPayments/disableVerificationBudget");
	}
	const timeout = 50_000;
	await page.route(
		(url) =>
			url.origin === origin &&
			((documents.has(url.pathname) && url.search === "") ||
				url.pathname === statusPath ||
				reads.has(url.pathname)),
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed = documents.has(path)
				? request.method() === "GET" &&
					request.isNavigationRequest() &&
					request.frame() === page.mainFrame()
				: !request.isNavigationRequest() &&
					request.method() === (path === statusPath ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	await mkdir(screenshotDir, { recursive: true });
	const pages = [];
	let paymentAmount = "0.37";
	for (const { path, heading, reads: expected } of checks) {
		const url = new URL(path, osUrl);
		const responses = new Map<string, Promise<Response | null>>(
			expected.map((read) => [
				read,
				page
					.waitForResponse(
						(response) => response.url() === new URL(read, osUrl).href,
						{ timeout },
					)
					.catch(() => null),
			]),
		);
		const document = await page.goto(url.href, { timeout });
		if (!document?.ok())
			throw new Error(
				`OS ${path} document refused (HTTP ${document?.status()}).`,
			);
		const executionIds: Record<string, string> = {
			document: z
				.uuid()
				.parse(document.headers()["x-tedix-gateway-execution-id"]),
		};
		for (const [read, pending] of responses) {
			const response = await pending;
			if (!response?.ok())
				throw new Error(
					`OS ${path} read ${read} did not succeed (HTTP ${response?.status() ?? "unknown"}): ${(await response?.text().catch(() => "")) ?? ""}`,
				);
			executionIds[read] = z
				.uuid()
				.parse(response.headers()["x-tedix-gateway-execution-id"]);
			if (verifyPayments && read.endsWith("/listPolicies")) {
				const result = McpPaymentListPoliciesOutputSchema.parse(
					(await response.json()).json,
				);
				if (!result.verificationBudget)
					throw new Error(
						"This session has no access to the isolated Payments test budget.",
					);
				if (
					result.policies.some((policy) => policy.maxAmount === paymentAmount)
				)
					paymentAmount = "0.38";
			}
		}
		await page
			.getByRole("heading", { name: heading, exact: true })
			.first()
			.waitFor({ timeout });
		await page
			.waitForLoadState("networkidle", { timeout: 10_000 })
			.catch(() => {});
		for (const failure of pageFailures)
			if (await page.getByText(failure, { exact: true }).count())
				throw new Error(`OS ${path} shows "${failure}".`);
		const screenshot = join(
			screenshotDir,
			`${path.slice(1).replaceAll("/", "-")}.png`,
		);
		await page.screenshot({ path: screenshot, fullPage: true });
		pages.push({
			url: url.href,
			screenshot,
			gatewayExecutionIds: executionIds,
		});
	}
	for (const write of [
		"/api/rpc/workItems/putResourcePool",
		"/api/rpc/mcpPayments/setBudgetPolicy",
		"/api/rpc/mcpPayments/disablePolicy",
	]) {
		const refusal = await page.request.post(new URL(write, osUrl).href, {
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		});
		if (refusal.status() !== 403)
			throw new Error(
				`OS agent write ${write} was not refused (HTTP ${refusal.status()}).`,
			);
	}
	if (!verifyPayments)
		return { agentSessionId, pages, readOnly: true, writeRefused: true };
	const verification = await checkPaymentBudget(
		page,
		origin,
		screenshotDir,
		timeout,
		paymentAmount,
	);
	return { agentSessionId, pages, ordinaryWritesRefused: true, verification };
}

async function checkPaymentBudget(
	page: Page,
	origin: string,
	dir: string,
	timeout: number,
	amount: string,
) {
	const listUrl = new URL("/api/rpc/mcpPayments/listPolicies", origin).href;
	const receipt = (response: Response) =>
		z.uuid().parse(response.headers()["x-tedix-gateway-execution-id"]);
	const write = async (operation: string, submit: () => Promise<void>) => {
		const url = new URL(`/api/rpc/mcpPayments/${operation}`, origin).href;
		const [response] = await Promise.all([
			page.waitForResponse((response) => response.url() === url, { timeout }),
			submit(),
		]);
		if (!response.ok())
			throw new Error(
				`The Payments test budget change was refused (HTTP ${response.status()}).`,
			);
		const { policy } = McpPaymentSetBudgetPolicyOutputSchema.parse(
			(await response.json()).json,
		);
		return { policy, executionId: receipt(response) };
	};
	const change = async (
		enabled: boolean,
		mutate: () => ReturnType<typeof write>,
		id?: string,
	) => {
		const [refreshed, result] = await Promise.all([
			page.waitForResponse(
				async (response) => {
					if (response.url() !== listUrl || !response.ok()) return false;
					const result = McpPaymentListPoliciesOutputSchema.safeParse(
						(await response.json()).json,
					);
					return (
						result.success &&
						result.data.verificationBudget === true &&
						result.data.policies.some(
							(policy) =>
								(!id || policy.id === id) &&
								policy.enabled === enabled &&
								policy.maxAmount === amount,
						)
					);
				},
				{ timeout },
			),
			mutate(),
		]);
		const resultList = McpPaymentListPoliciesOutputSchema.parse(
			(await refreshed.json()).json,
		);
		if (
			result.policy.enabled !== enabled ||
			result.policy.maxAmount !== amount ||
			!resultList.policies.some((policy) => policy.id === result.policy.id)
		)
			throw new Error(
				"The changed Payments test budget did not appear in the refreshed list.",
			);
		const row = page.getByTestId("payment-budget-policy").filter({
			hasText: "verify-budget",
		});
		await row
			.getByText(enabled ? "Active" : "Disabled", { exact: true })
			.waitFor({ timeout });
		await row.getByText(`${amount} USDC`, { exact: true }).waitFor({ timeout });
		const screenshot = join(
			dir,
			`payment-budget-${enabled ? "active" : "disabled"}.png`,
		);
		await page.screenshot({ path: screenshot, fullPage: true });
		return { ...result, refreshedExecutionId: receipt(refreshed), screenshot };
	};
	await page
		.getByRole("button", { name: "Set budget", exact: true })
		.click({ timeout });
	await page
		.getByRole("textbox", { name: "Budget (USDC)", exact: true })
		.fill(amount, { timeout });
	const set = await change(true, () =>
		write("setVerificationBudget", () =>
			page
				.getByRole("button", { name: "Save budget", exact: true })
				.click({ timeout }),
		),
	);
	const disabled = await change(
		false,
		() =>
			write("disableVerificationBudget", () =>
				page
					.getByRole("button", {
						name: "Disable budget for verify-budget",
						exact: true,
					})
					.click({ timeout }),
			),
		set.policy.id,
	);
	return { set, disabled };
}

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
		name: "Daily share of the monthly credit allowance by AI, tool runs and tools (UTC)",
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
