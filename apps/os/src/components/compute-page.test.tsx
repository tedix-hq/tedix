import type {
	BillingDailyUsage,
	BillingOverview,
} from "@tedix/api-contract/schemas/billing";
import type {
	AgentUsage,
	CloudflareUsage,
} from "@tedix/api-contract/schemas/billing-agent-usage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	billingOverviewQueryOptions,
	myCreditsQueryOptions,
	cloudflareUsageQueryOptions,
} from "@/lib/query-options/billing";
import { osQuery } from "@/lib/os-query-options";
import { OsIdentityContext, type OsIdentity } from "@/lib/os-identity-context";
import * as billingQueries from "@/lib/query-options/billing";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import {
	workCaseListQueryOptions,
	workItemListQueryOptions,
} from "@/lib/query-options/work";
import * as workQueries from "@/lib/query-options/work-operations";
import { handleLocalRpc } from "../../dev/local-fixtures";
import { AdminBillingPage } from "./admin-billing-page";
import { ComputePage, UsageDetails } from "./compute-page";
import { sidebarPageAt } from "@/lib/sidebar-pages";

const authority = vi.hoisted(() => ({
	permissions: [] as string[],
	role: "member",
}));
const authorityRead = vi.hoisted(() => ({
	isPending: false,
	isFetching: false,
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		...authorityRead,
		data: {
			authority,
			panelAccess: { myCredits: true },
			organization: { id: "org_test" },
		},
	}),
}));

const usage: AgentUsage = {
	from: "2026-10-01T12:00:00.000Z",
	to: "2026-10-08T12:00:00.000Z",
	groups: [
		{
			bucket: "2026-10-01",
			harness: "codex",
			model: "test-model",
			basis: "metered_rate",
			runs: 1,
			costUsd: 2,
			input: 20,
			output: 5,
			cached: 10,
			cacheEligibleInput: 20,
		},
		{
			bucket: "2026-10-01",
			harness: "codex",
			model: "test-model",
			basis: null,
			runs: 1,
			costUsd: null,
			input: 30,
			output: 5,
			cached: null,
			cacheEligibleInput: null,
		},
	],
	unpriced: [],
	projects: [
		{
			projectId: "project-1",
			name: "Platform",
			runs: 1,
			unpricedRuns: 0,
			costUsd: 2,
			costPerCompletedItemUsd: 1.25,
		},
		{
			projectId: null,
			name: null,
			runs: 1,
			unpricedRuns: 1,
			costUsd: null,
			costPerCompletedItemUsd: null,
		},
	],
	credits: [{ bucket: "2026-10-01", credits: 100 }],
	creditFx: {
		microUsdPerEur: 1_200_000,
		source: "https://example.test",
		asOf: "2026-10-01",
	},
	limits: {},
	overEstimate: [],
	modelOutcomes: [
		{
			model: "test-model",
			attempts: 4,
			succeeded: 3,
			successRate: 0.75,
			costPerSuccessUsd: 1.5,
		},
		{
			model: null,
			attempts: 1,
			succeeded: 0,
			successRate: 0,
			costPerSuccessUsd: null,
		},
	],
};

function renderUsage(
	providers: Partial<AgentUsage> = {},
	cloudflare: CloudflareUsage | null = null,
) {
	const client = new QueryClient();
	authority.permissions = ["billing:read"];
	client.setQueryData(
		osQuery.billing.getAgentUsage.queryOptions({ input: { period: "7d" } })
			.queryKey,
		{ ...usage, ...providers },
	);
	client.setQueryData(cloudflareUsageQueryOptions("7d").queryKey, {
		cloudflare,
	});
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<UsageDetails />
		</QueryClientProvider>,
	);
	client.clear();
	return new DOMParser().parseFromString(html, "text/html").body;
}

function renderBilling(
	permissions: string[],
	identity: OsIdentity | null,
	noneIncludedDays?: BillingDailyUsage,
) {
	const client = new QueryClient();
	authority.permissions = permissions;
	const billing = handleLocalRpc("/api/rpc/billing/getOverview", "POST", {
		json: {},
	})!.body as { json: BillingOverview };
	if (noneIncludedDays) {
		client.setQueryData(
			billingQueries.billingDailyUsageQueryOptions("month").queryKey,
			noneIncludedDays,
		);
	}
	client.setQueryData(billingOverviewQueryOptions().queryKey, {
		...billing.json,
		credits: {
			...billing.json.credits,
			...(noneIncludedDays && { includedCredits: 0 }),
		},
	});
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<OsIdentityContext.Provider value={identity}>
				<AdminBillingPage
					section="overview"
					onSectionChange={() => {}}
					onClearCheckout={() => {}}
				/>
			</OsIdentityContext.Provider>
		</QueryClientProvider>,
	);
	client.clear();
	return new DOMParser().parseFromString(html, "text/html").body;
}

describe("Billing access", () => {
	it("shows managers billing tabs with usage in the active overview", () => {
		const body = renderBilling(["billing:manage"], null);
		expect(body.querySelector('[role="tablist"]')).not.toBeNull();
		const overview = body.querySelector('[role="tabpanel"]:not([hidden])');
		expect(overview?.querySelector('[role="meter"]')).toBeTruthy();
		expect(overview?.textContent).toContain("Cost details");
		expect(overview?.textContent).not.toMatch(
			/Recorded model costs|Recent calls|Tokens/,
		);
	});

	it("shows credits used each day when the plan includes none", () => {
		const day = {
			aiPercent: 0,
			toolRunPercent: 0,
			toolPercent: 0,
			toolRunCredits: 0,
		};
		const body = renderBilling(["billing:manage"], null, [
			{ ...day, day: "2026-12-26", aiCredits: 0, toolCredits: 0 },
			{ ...day, day: "2026-12-27", aiCredits: 84, toolCredits: 4 },
		]);
		const chart = body.querySelector(
			'figure[aria-label^="Credits used each day"]',
		);
		expect(
			chart
				?.querySelector('[role="listitem"]:last-child')
				?.getAttribute("aria-label"),
		).toContain("88 credits (AI 84 credits");
		expect(body.textContent).not.toContain("No credits were used");
		expect(chart?.getAttribute("aria-label")).toContain(
			"code runs and service actions",
		);
	});

	it("shows the agent view without tabs", () => {
		const body = renderBilling([], {
			name: "Agent",
			email: "agent@example.test",
			agentSession: true,
		});
		expect(body.querySelector('[role="tablist"]')).toBeNull();
		expect(body.querySelector('[role="meter"]')).not.toBeNull();
	});
});

describe("Usage costs", () => {
	it("shows the trial balance before any run, model or token details", () => {
		authority.permissions = ["billing:read", "billing:manage"];
		const client = new QueryClient();
		const { json: billing } = handleLocalRpc(
			"/api/rpc/billing/getOverview",
			"POST",
			{
				json: {},
			},
		)!.body as { json: BillingOverview };
		client.setQueryData(billingOverviewQueryOptions().queryKey, {
			...billing,
			account: {
				...billing.account,
				status: "trial",
				periodEnd: "2099-02-01T00:00:00Z",
			},
			credits: {
				...billing.credits,
				includedCredits: 100,
				usedCredits: 17,
				remainingIncludedCredits: 83,
				setAsideCredits: 0,
				topUpCredits: 0,
			},
		});
		client.setQueryData(
			billingQueries.agentUsageQueryOptions("7d").queryKey,
			usage,
		);
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<ComputePage />
			</QueryClientProvider>,
		);
		client.clear();
		const body = new DOMParser().parseFromString(html, "text/html").body;
		expect(
			body.querySelector("meter,[role=meter]")?.getAttribute("aria-label"),
		).toBe("17 of 100 credits used (17%)");
		expect(body.textContent).toContain("83 credits");
		expect(body.textContent).toContain("Trial ends February 1");
		expect(body.textContent).toContain("€0.17 (EUR)");
		expect(
			body.querySelector('a[href="/admin/billing?tab=credit-packs"]'),
		).not.toBeNull();
		expect(body.textContent).not.toMatch(/test-model|Tokens|Estimated cost/);
	});

	it("shows the estimate age, missing Work evidence, and cleared state only to owners", () => {
		const client = new QueryClient();
		const { json: billing } = handleLocalRpc(
			"/api/rpc/billing/getOverview",
			"POST",
			{ json: {} },
		)!.body as { json: BillingOverview };
		const reportedAt = new Date(Date.now() - 4 * 60_000).toISOString();
		const pending = {
			items: [
				{ credits: 1, reportedAt, workItemId: "work-1234" },
				{ credits: 2, reportedAt, workItemId: null },
			],
			hasMore: false,
		};
		const render = (
			details: BillingOverview["credits"]["pendingAiEstimates"],
		) => {
			client.setQueryData(billingOverviewQueryOptions().queryKey, {
				...billing,
				credits: { ...billing.credits, pendingAiEstimates: details },
			});
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<ComputePage />
				</QueryClientProvider>,
			);
			return new DOMParser().parseFromString(html, "text/html").body;
		};
		const previous = { ...authority };
		try {
			authority.permissions = ["billing:read", "billing:manage"];
			authority.role = "owner";
			const body = render(pending);
			const estimates = body.querySelector(
				'[aria-label="Pending AI estimates"]',
			);
			expect(estimates?.textContent).toContain(
				"1 credit estimated · Reported 4m ago",
			);
			expect(estimates?.textContent).toContain("No verified Work reference");
			expect(estimates?.querySelector("a")?.getAttribute("href")).toBe(
				"/work/items/work-1234",
			);
			expect(estimates?.textContent).toContain("An unpriced entry");
			expect(render(null).textContent).toContain(
				"Pending estimate details are unavailable",
			);
			expect(render({ items: [], hasMore: false }).textContent).toContain(
				"No pending AI estimates for this billing period.",
			);
			authority.role = "admin";
			expect(render(pending).textContent).not.toContain("Pending AI estimates");
		} finally {
			Object.assign(authority, previous);
			client.clear();
		}
	});

	it.each([
		["trial", "Trial ends February 1"],
		["active", "Renews February 1, 2099"],
		["cancelled", "Period ends February 1, 2099"],
	] as const)(
		"shows a member of a %s organization only their own credits",
		(accountStatus, periodLabel) => {
			const client = new QueryClient();
			authority.permissions = [];
			client.setQueryData(
				osQuery.billing.getAgentUsage.queryOptions({ input: { period: "7d" } })
					.queryKey,
				usage,
			);
			client.setQueryData(myCreditsQueryOptions().queryKey, {
				accountStatus,
				periodStart: "2099-01-01T00:00:00Z",
				periodEnd: "2099-02-01T00:00:00Z",
				usedCredits: 30,
				remainingCredits: 70,
				capCredits: 100,
			});
			const html = renderToStaticMarkup(
				<QueryClientProvider client={client}>
					<ComputePage />
				</QueryClientProvider>,
			);
			client.clear();
			const body = new DOMParser().parseFromString(html, "text/html").body;
			expect(body.textContent).toContain("30 credits used");
			expect(body.textContent).toContain("70 credits left");
			expect(body.textContent).toContain(periodLabel);
			if (accountStatus !== "active")
				expect(body.textContent).not.toMatch(/renew/i);
			expect(body.textContent).not.toMatch(
				/Budgets|Providers|Models|Billing and invoices|Usage metric/,
			);
		},
	);

	it("guards the Budgets deep link and clears it when billing access is revoked", async () => {
		expect(sidebarPageAt("usage", "budgets")).toBe("usage");
		const client = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity, retry: false } },
		});
		const budgetOptions = workQueries.workBudgetEnvelopesQueryOptions();
		const readBudgets = vi.fn(async () => ({
			data: [],
			nextCursor: null,
			observedAt: usage.to,
		}));
		const budgetQuery = vi
			.spyOn(workQueries, "workBudgetEnvelopesQueryOptions")
			.mockReturnValue({ ...budgetOptions, queryFn: readBudgets });
		const usageOptions = billingQueries.agentUsageQueryOptions("7d");
		const readUsage = vi.fn(async () => usage);
		const usageQuery = vi
			.spyOn(billingQueries, "agentUsageQueryOptions")
			.mockReturnValue({ ...usageOptions, queryFn: readUsage });
		for (const { queryKey } of [
			projectPortfolioQueryOptions(),
			workCaseListQueryOptions(),
			workItemListQueryOptions({ limit: 20 }),
		])
			client.setQueryData(queryKey, { data: [] });
		client.setQueryData(usageOptions.queryKey, usage);
		client.setQueryData(myCreditsQueryOptions().queryKey, {
			accountStatus: "active",
			periodStart: "2099-01-01T00:00:00Z",
			periodEnd: "2099-02-01T00:00:00Z",
			usedCredits: 0,
			remainingCredits: 100,
			capCredits: 100,
		});
		const onSelect = vi.fn();
		const container = document.createElement("div");
		const root = createRoot(container);
		const render = (selected: boolean) =>
			act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<ComputePage
							navigation={{
								panel: selected ? "Budgets" : "Overview",
								onSelect,
							}}
						/>
					</QueryClientProvider>,
				),
			);
		const tab = (name: string) =>
			[...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
				(button) => button.textContent === name,
			);
		try {
			authority.permissions = ["billing:read"];
			authorityRead.isFetching = true;
			await render(true);
			expect(
				container.querySelector('[aria-label="Loading usage"]'),
			).toBeTruthy();
			expect(tab("Budgets")).toBeUndefined();
			expect(onSelect).not.toHaveBeenCalled();

			authorityRead.isFetching = false;
			authority.permissions = [];
			for (const role of ["member", "viewer"]) {
				authority.role = role;
				await render(true);
				expect(tab("Budgets")).toBeUndefined();
				expect(tab("Overview")?.getAttribute("aria-selected")).toBe("true");
				expect(onSelect).toHaveBeenLastCalledWith("Overview", true);
			}
			expect(readBudgets).not.toHaveBeenCalled();
			expect(readUsage).not.toHaveBeenCalled();

			authority.role = "member";
			authority.permissions = ["billing:read"];
			await render(false);
			await act(async () => tab("Budgets")!.click());
			expect(onSelect).toHaveBeenLastCalledWith("Budgets");
			await render(true);
			await vi.waitFor(() =>
				expect(container.textContent).toContain("No budgets"),
			);
			expect(tab("Budgets")?.getAttribute("aria-selected")).toBe("true");
			expect(readBudgets).toHaveBeenCalledTimes(1);

			authority.permissions = [];
			await render(true);
			expect(tab("Budgets")).toBeUndefined();
			expect(container.textContent).not.toContain("No budgets");
			expect(tab("Overview")?.getAttribute("aria-selected")).toBe("true");
			expect(onSelect).toHaveBeenLastCalledWith("Overview", true);
			await client.invalidateQueries({ queryKey: budgetOptions.queryKey });
			expect(readBudgets).toHaveBeenCalledTimes(1);
			expect(readUsage).not.toHaveBeenCalled();
			await render(false);
			authority.permissions = ["billing:read"];
			await render(false);
			expect(tab("Overview")?.getAttribute("aria-selected")).toBe("true");
		} finally {
			await act(async () => root.unmount());
			authorityRead.isFetching = false;
			authority.role = "member";
			client.clear();
			budgetQuery.mockRestore();
			usageQuery.mockRestore();
		}
	});

	it("explains an empty finished-run report while a managed Attempt can still be running", () => {
		const body = renderUsage({
			groups: [],
			projects: [],
			credits: [],
			modelOutcomes: [],
		});
		const overview = body.querySelector('[role="tabpanel"]:not([hidden])');
		expect(overview?.textContent).toContain(
			"No finished managed runs were recorded",
		);
		expect(overview?.textContent).toContain(
			"Running attempts can appear after they finish",
		);
		expect(overview?.textContent).toContain("No cost estimate available");
		expect(overview?.textContent).not.toContain("$0.00");
	});

	it("opens account limits without inferring a dollar difference from missing plan prices", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity } },
		});
		authority.permissions = ["billing:read"];
		client.setQueryData(
			osQuery.billing.getAgentUsage.queryOptions({ input: { period: "7d" } })
				.queryKey,
			{
				...usage,
				planMovement: [
					{
						provider: "codex",
						window: "weekly",
						resetAt: Date.parse(usage.to),
						from: Date.parse(usage.from),
						to: Date.parse(usage.to),
						observedPercent: 15,
						observedUsd: null,
						recordedAttemptCostUsd: 2,
						unpricedAttempts: 1,
						unexplainedUsd: null,
					},
				],
			},
		);
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<ComputePage />
					</QueryClientProvider>,
				),
			);
			const details = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Details",
			);
			await act(async () => details!.click());
			const limits = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "Balances and plan limits",
			);
			await act(async () => limits!.click());
			const panel = container.querySelector('[aria-label="Plan limits"]');
			expect(panel?.textContent).toContain("Difference unavailable");
			expect(panel?.textContent).toContain("$2.00 on priced Tedix runs");
		} finally {
			await act(async () => root.unmount());
			client.clear();
		}
	});

	it("keeps cache segments inside the estimate and replaces credit-backed costs only with a rate", () => {
		const report = {
			groups: [
				{ ...usage.groups[0]!, creditBackedCostUsd: 1 },
				usage.groups[1]!,
			],
			cacheBreakdown: [
				{
					model: "test-model",
					runs: 1,
					cacheReadUsd: 0.15,
					cacheWriteUsd: 0.25,
				},
			],
			coverage: [{ reason: "missing_rate", runs: 1 }],
		};
		const body = renderUsage(report);
		const overview = body.querySelector('[role="tabpanel"]:not([hidden])');
		expect(overview?.textContent).toContain("$2.20");
		expect(overview?.textContent).toContain(
			"Last 7 days: 100 credits at €0.01 per credit = €1 (EUR)",
		);
		expect(overview?.textContent).toContain(
			"No governed rate matches the recorded usage: 1",
		);
		const cache = body.querySelector(
			'[aria-label="Cache costs by model"] tbody',
		);
		expect(cache?.textContent).toContain("$0.15");
		expect(cache?.textContent).toContain("$0.25");
		const noRate = renderUsage({ ...report, creditFx: null });
		expect(noRate.textContent).toContain("USD estimate unavailable");
		expect(
			noRate
				.querySelector("figure [role=listitem]")
				?.getAttribute("aria-label"),
		).toContain("$2.00");
		expect(renderUsage().textContent).toContain(
			"Cache cost breakdown unavailable",
		);
	});

	it("keeps image estimates separate from the seven-day run and credit total", () => {
		const body = renderUsage({
			vertexImages: [
				{
					model: "gemini-2.5-flash-image",
					source: "vertex-direct:workspace-image",
					calls: 2,
					images: 2,
					estimatedCostUsd: 0.038737,
					unpricedCalls: 1,
				},
				{
					model: "gemini-2.5-flash-image",
					source: "vertex-direct:skill-media-bridge",
					calls: 1,
					images: 1,
					estimatedCostUsd: null,
					unpricedCalls: 1,
				},
			],
		});
		const rows = body.querySelectorAll<HTMLTableRowElement>(
			'[aria-label="Google Vertex image generation"] tbody tr',
		);
		expect(
			Array.from(rows, (row) => [
				row.cells[0]?.textContent,
				row.cells[3]?.textContent,
				row.cells[4]?.textContent,
			]),
		).toEqual([
			[expect.stringContaining("Workspace chat"), "$0.04", "1"],
			[expect.stringContaining("keyframes"), "—", "1"],
		]);
		expect(
			body.querySelector('[role="tabpanel"]:not([hidden])')?.textContent,
		).toContain("$3.20");
	});

	it("shows the completed-item cost for each project when available", () => {
		expect(
			Array.from(
				renderUsage().querySelectorAll(
					'[aria-label="Cost by project"] tbody td:nth-child(5)',
				),
				(cell) => cell.textContent,
			),
		).toEqual(["$1.25", "—"]);
	});

	it("excludes unpriced runs from model costs on desktop and mobile", () => {
		const body = renderUsage();
		expect(body.textContent).toContain("50% of runs unpriced");
		const models = body.querySelector('[aria-label="Usage by model"]');
		expect(
			Array.from(
				models?.querySelectorAll(
					"tbody tr:first-child td:not(:first-child):not(:last-child)",
				) ?? [],
				(cell) => cell.textContent,
			),
		).toEqual(["2", "60", "50%", "$2.00", "$2.00", "$80,000.00", "50%"]);
		const phoneRow = models?.querySelector('[data-slot="collection"] li');
		expect(phoneRow?.textContent).toContain("Cost per run$2.00");
		expect(
			phoneRow?.querySelector('button[aria-label="Actions for test-model"]'),
		).toBeTruthy();
	});

	it("lists runs without a model once as 'Model not reported' with their count", () => {
		const rows = renderUsage().querySelectorAll<HTMLTableRowElement>(
			'[aria-label="Success by model"] tbody tr',
		);
		expect(
			Array.from(rows)
				.filter((row) => row.cells[0]?.textContent === "Model not reported")
				.map((row) => row.cells[1]?.textContent),
		).toEqual(["1"]);
	});

	it("shows Bedrock ledger estimates without adding them to Cloudflare billed usage", () => {
		const body = renderUsage(
			{
				bedrock: {
					calls: 2,
					tokens: 800,
					estimatedCostUsd: 0.05,
					unpricedCalls: 1,
				},
			},
			{
				rows: [
					{ day: "2026-10-02", service: "Workers AI", costMicros: 10_000_000 },
				],
				balance: null,
				recentDailyCostMicros: null,
				workersAi: null,
			},
		);
		const bedrock = body.querySelector('[aria-label="aws-bedrock usage"]');
		expect(body.querySelector('figure [aria-label*="Cloudflare"]')).toBeNull();
		expect(
			body.querySelector('figure [aria-label*="Tedix credits"]'),
		).toBeTruthy();
		expect(bedrock?.textContent).toContain("$0.05");
		expect(bedrock?.textContent).toContain("Unpriced calls: 1");
		expect(
			body.querySelector('[aria-label="Cloudflare billed usage"] tfoot')
				?.textContent,
		).toContain("$10.00");
	});
});
