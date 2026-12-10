import type {
	AgentUsage,
	BillingOverview,
} from "@tedix/api-contract/schemas/billing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { billingOverviewQueryOptions, osQuery } from "@/lib/os-query-options";
import { handleLocalRpc } from "../../dev/local-fixtures";
import { AdminBillingPage } from "./admin-billing-page";
import { ComputePage } from "./compute-page";

const authority = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority } }),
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
		},
		{
			projectId: null,
			name: null,
			runs: 1,
			unpricedRuns: 1,
			costUsd: null,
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

function render(
	permissions: string[],
	cloudflare?: AgentUsage["cloudflare"],
	bedrock?: AgentUsage["bedrock"],
) {
	const client = new QueryClient();
	authority.permissions = permissions;
	const billing = handleLocalRpc("/api/rpc/billing/getOverview", "POST", {
		json: {},
	})!.body as { json: BillingOverview };
	client.setQueryData(billingOverviewQueryOptions().queryKey, billing.json);
	client.setQueryData(
		osQuery.billing.getAgentUsage.queryOptions({ input: { period: "7d" } })
			.queryKey,
		{ ...usage, cloudflare, bedrock },
	);
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<ComputePage />
			<AdminBillingPage
				section="overview"
				onSectionChange={() => {}}
				onClearCheckout={() => {}}
			/>
		</QueryClientProvider>,
	);
	client.clear();
	return new DOMParser().parseFromString(html, "text/html").body;
}

describe("Usage and Billing access", () => {
	it("hides cached usage and billing figures when the account has no billing permissions", () => {
		const body = render([]);
		expect(body.textContent).toContain("You don’t have access to usage");
		expect(body.textContent).toContain(
			"Only organization owners can manage billing",
		);
		expect(body.querySelector("[role=meter]")).toBeNull();
		expect(body.querySelector("table")).toBeNull();
	});

	it("shows the seven-day credit and agent total and excludes unpriced runs from the per-run cost", () => {
		const body = render(["billing:read"]);
		expect(body.textContent).toContain("$3.20");
		expect(body.textContent).toContain("50% of runs unpriced");
		expect(
			body.querySelector(
				'[aria-label="Usage period"] button[aria-pressed=true]',
			)?.textContent,
		).toBe("7d");
		expect(
			Array.from(
				body.querySelectorAll(
					'[aria-label="Usage by model"] tbody tr:first-child td',
				),
				(cell) => cell.textContent,
			),
		).toEqual(["2", "60", "50%", "$2.00", "$2.00", "$80,000.00", "50%"]);
		expect(body.querySelectorAll("figure")).toHaveLength(1);
		expect(body.querySelector('a[href="/admin/billing"]')).toBeNull();
	});

	it("shows cost by project with a No project bucket and links to each project", () => {
		const section = render(["billing:read"]).querySelector(
			'[aria-label="Cost by project"]',
		);
		const rows = Array.from(
			section?.querySelectorAll("tbody tr") ?? [],
			(row) => Array.from(row.children, (cell) => cell.textContent),
		);
		expect(rows).toEqual([
			["Platform", "1", "$2.00", "0"],
			["No project", "1", "—", "1"],
		]);
		expect(
			section?.querySelector('a[href="/work/projects/project-1"]'),
		).not.toBeNull();
	});

	it("shows runs, success rate and cost per success for each model", () => {
		const body = render(["billing:read"]);
		expect(
			body.querySelector(
				'[aria-label="Success by model"] thead th:nth-child(2)',
			)?.textContent,
		).toBe("Runs");
		const rows = Array.from(
			body.querySelectorAll('[aria-label="Success by model"] tbody tr'),
			(row) => Array.from(row.children, (cell) => cell.textContent),
		);
		expect(rows).toEqual([
			["test-model", "4", "75% (3)", "$1.50"],
			["Unknown model", "1", "0% (0)", "—"],
		]);
	});

	it("shows the billed Cloudflare day and products with the Workers AI credit variance", () => {
		const body = render(["billing:read"], {
			rows: [
				{
					day: "2026-10-02",
					service: "Dynamic Workers",
					costMicros: 30_000_000,
				},
				{ day: "2026-10-02", service: "Workers AI", costMicros: 12_500_000 },
			],
			balance: null,
			recentDailyCostMicros: null,
			workersAi: {
				neurons: 1_000_000,
				billedMicros: 12_500_000,
				chargedCredits: 1_450,
				expectedCredits: 1_250,
			},
		});
		const chart = body.querySelector(
			'[aria-label="Cost by provider and day (UTC)"]',
		);
		expect(chart?.querySelector('[title*="Cloudflare $42.50"]')).not.toBeNull();
		const cloudflare = body.querySelector(
			'[aria-label="Cloudflare billed usage"]',
		);
		expect(cloudflare?.querySelector("tbody tr")?.textContent).toContain(
			"Dynamic Workers$30.00",
		);
		expect(cloudflare?.querySelector("tfoot")?.textContent).toContain("$42.50");
		expect(cloudflare?.textContent).toContain("Difference exceeds 10% (16%)");
	});
	it("shows Bedrock ledger estimates without adding them to Cloudflare billed usage", () => {
		const body = render(
			["billing:read"],
			{
				rows: [
					{ day: "2026-10-02", service: "Workers AI", costMicros: 10_000_000 },
				],
				balance: null,
				recentDailyCostMicros: null,
				workersAi: null,
			},
			{ calls: 2, tokens: 800, estimatedCostUsd: 0.05, unpricedCalls: 1 },
		);
		const bedrock = body.querySelector('[aria-label="aws-bedrock usage"]');
		expect(bedrock?.textContent).toContain(
			"Calls: 2 · Tokens: 800 · $0.05 estimated AWS cost",
		);
		expect(bedrock?.textContent).toContain("Unpriced calls: 1");
		expect(
			body.querySelector('[aria-label="Cloudflare billed usage"] tfoot')
				?.textContent,
		).toBe("Cloudflare total$10.00");
	});
	it("shows provider windows, unexplained plan movement and startup-credit drawdown", () => {
		const client = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity } },
		});
		authority.permissions = ["billing:read"];
		const cloudflare: AgentUsage["cloudflare"] = {
			rows: [],
			incompleteDays: ["2026-10-07"],
			balance: {
				originalCents: 1_000_000,
				remainingCents: 1_000_000,
				estimatedRemainingCents: 840_369,
			},
			recentDailyCostMicros: null,
			workersAi: null,
		};
		client.setQueryData(
			osQuery.billing.getAgentUsage.queryOptions({ input: { period: "7d" } })
				.queryKey,
			{
				...usage,
				cloudflare,
				limits: {
					"host:test": {
						source: "fixture-host",
						label: "Example Provider",
						observedAt: Date.parse(usage.to),
						windows: [{ name: "Weekly · frontier", usedPercent: 12.5 }],
					},
				},
				planMovement: [
					{
						provider: "openai",
						window: "weekly",
						resetAt: Date.parse(usage.to),
						from: Date.parse(usage.from),
						to: Date.parse(usage.to),
						observedPercent: 15,
						observedUsd: 7,
						recordedAttemptCostUsd: 4,
						unpricedAttempts: 1,
						unexplainedUsd: 3,
					},
				],
			} satisfies AgentUsage,
		);
		const host = document.createElement("div");
		const root = createRoot(host);
		try {
			act(() =>
				root.render(
					<QueryClientProvider client={client}>
						<ComputePage />
					</QueryClientProvider>,
				),
			);
			expect(host.textContent).toContain(
				"Cloudflare billing pending for 2026-10-07 (UTC)",
			);
			const limits = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Limits",
			);
			act(() => limits!.click());
			expect(host.textContent).toContain("Example Provider");
			expect(host.textContent).toContain("Weekly · frontier · 12.5% used");
			expect(host.textContent).toContain(
				"$3.00 difference ($7.00 estimated plan use, $4.00 recorded on runs)",
			);
			expect(host.textContent).toContain(
				"Confirmed: $10,000.00 of $10,000.00 remaining · $0.00 used",
			);
			expect(host.textContent).toContain(
				"Estimated: $8,403.69 remaining · $1,596.31 used",
			);
			expect(host.textContent).toContain(
				"Seven-day billing average unavailable",
			);
		} finally {
			act(() => root.unmount());
			client.clear();
		}
	});
});
