import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";
import { osQuery } from "@/lib/os-query-options";
import { OsIdentityContext, type OsIdentity } from "@/lib/os-identity-context";
import { handleLocalRpc } from "../../dev/local-fixtures";
import { AdminBillingPage } from "./admin-billing-page";
import { ComputePage } from "./compute-page";

const authority = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority, organization: { id: "org_test" } },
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

function render(
	permissions: string[],
	cloudflare?: AgentUsage["cloudflare"],
	bedrock?: AgentUsage["bedrock"],
	vertexImages?: AgentUsage["vertexImages"],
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
		{ ...usage, cloudflare, bedrock, vertexImages },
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

function renderBilling(permissions: string[], identity: OsIdentity | null) {
	const client = new QueryClient();
	authority.permissions = permissions;
	const billing = handleLocalRpc("/api/rpc/billing/getOverview", "POST", {
		json: {},
	})!.body as { json: BillingOverview };
	client.setQueryData(billingOverviewQueryOptions().queryKey, billing.json);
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

describe("Billing page layout", () => {
	it("puts the section tabs under the header and the usage card in Overview", () => {
		const body = renderBilling(["billing:manage"], null);
		const tabs = body.querySelector(
			'[data-slot="page-header"]',
		)?.nextElementSibling;
		expect(
			tabs?.matches('[aria-label="Billing sections"]') ||
				tabs?.querySelector('[aria-label="Billing sections"]'),
		).toBeTruthy();
		const overview = body.querySelector('[role="tabpanel"]:not([hidden])');
		expect(overview?.textContent).toContain("This month");
	});

	it("shows the agent view without tabs", () => {
		const body = renderBilling([], {
			name: "Agent",
			email: "agent@example.test",
			agentSession: true,
		});
		expect(body.querySelector('[role="tablist"]')).toBeNull();
		expect(body.textContent).toContain("This month");
	});
});

describe("Usage and Billing cost totals", () => {
	it("shows workspace and keyframe costs in Models separately from Work runs and credits", () => {
		const body = render(["billing:read"], undefined, undefined, [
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
		]);
		const rows = body.querySelectorAll(
			'[data-slot="list-layout"][aria-label="Google Vertex image generation"] tbody tr',
		);
		expect(Array.from(rows, (row) => row.textContent)).toEqual([
			"gemini-2.5-flash-imageWorkspace chat22$0.041",
			"gemini-2.5-flash-imageProduct-video keyframes11—1",
		]);
		expect(
			rows[0]?.closest('[role="tabpanel"]')?.getAttribute("hidden"),
		).not.toBeNull();
		expect(body.textContent).toContain("These calls do not use Tedix credits.");
		expect(body.textContent).toContain("$3.20");
	});

	it("shows the completed-item cost for each project when available", () => {
		const table = render(["billing:read"]).querySelector(
			'[aria-label="Cost by project"] table',
		);
		expect(table?.querySelector("thead th:nth-child(5)")?.textContent).toBe(
			"Cost per completed item",
		);
		expect(
			Array.from(
				table?.querySelectorAll("tbody td:nth-child(5)") ?? [],
				(cell) => cell.textContent,
			),
		).toEqual(["$1.25", "—"]);
	});

	it("shows the seven-day credit and agent total and excludes unpriced runs from the per-run cost", () => {
		const body = render(["billing:read"]);
		expect(body.textContent).toContain("$3.20");
		expect(body.textContent).toContain("50% of runs unpriced");
		expect(
			Array.from(
				body.querySelectorAll(
					'[data-slot="list-layout"][aria-label="Usage by model"] tbody tr:first-child td:not(:first-child):not(:last-child)',
				),
				(cell) => cell.textContent,
			),
		).toEqual(["2", "60", "50%", "$2.00", "$2.00", "$80,000.00", "50%"]);
		const models = body.querySelector(
			'[data-slot="list-layout"][aria-label="Usage by model"]',
		);
		const phoneRow = models?.querySelector('[data-slot="collection"] li');
		expect(phoneRow?.textContent).toContain("Cost per run$2.00");
		expect(
			phoneRow?.querySelector('button[aria-label="Actions for test-model"]'),
		).toBeTruthy();
	});

	it("lists runs without a model once as 'Model not reported' with their count", () => {
		const body = render(["billing:read"]);
		expect(body.textContent).not.toContain("Unknown model");
		const rows = Array.from(
			body.querySelectorAll('[aria-label="Success by model"] tbody tr'),
			(row) => row.textContent,
		).filter((text) => text?.startsWith("Model not reported"));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("1");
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
});
