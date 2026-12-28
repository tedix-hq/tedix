import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CostDrilldownOutput } from "@tedix/api-contract/contracts/org-usage";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import {
	costDrilldownQueryOptions,
	costLedgerQueryOptions,
} from "@/lib/query-options/billing";
import { CostDrilldownPanel, RankedTable } from "./cost-drilldown-panel";
import { CostLedgerTable } from "./cost-ledger-table";

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { organization: { id: "org_example" } },
	}),
}));

function renderDrilldown(
	totals: Pick<
		CostDrilldownOutput["totals"],
		"costCompleteness" | "estimatedCostUsd" | "knownSubtotalUsd"
	>,
	level: CostDrilldownOutput["dataQuality"]["level"],
	rowCount: number,
	codes: CostDrilldownOutput["dataQuality"]["issues"][number]["code"][],
) {
	const client = new QueryClient();
	client.setQueryData<unknown>(
		costDrilldownQueryOptions("org_example", "7d").queryKey,
		{
			totals,
			dataQuality: { level, rowCount, issues: codes.map((code) => ({ code })) },
			byTedi: [],
			bySource: [],
			byModel: [],
		},
	);
	client.setQueryData<unknown>(
		costLedgerQueryOptions("org_example", "7d").queryKey,
		{
			rows: [],
		},
	);
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<CostDrilldownPanel />
		</QueryClientProvider>,
	);
	client.clear();
	return container.textContent;
}

it("shows one full-width empty row when there are no recorded model calls", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<RankedTable title="Cost by model" nameHeader="Model" rows={[]} />,
	);

	const rows = container.querySelectorAll("table tbody > tr");
	expect(rows).toHaveLength(1);
	const cells = rows[0]?.querySelectorAll("td");
	expect(cells).toHaveLength(1);
	const cell = cells?.[0];
	expect(cell?.textContent).toBe("No recorded calls in this period");
	expect(cell?.getAttribute("colspan")).toBe("3");
});

it("distinguishes an empty ledger, known zero, incomplete prices and flagged calls", () => {
	const unknown = {
		costCompleteness: "unknown",
		estimatedCostUsd: null,
		knownSubtotalUsd: 0,
	} as const;
	const empty = renderDrilldown(unknown, "warning", 0, ["empty_ledger"]);
	expect(empty).toContain("There is no cost data to assess.");
	expect(empty).not.toMatch(/\$0\.00|No cost problems found|Needs attention/);

	const knownZero = renderDrilldown(
		{ ...unknown, estimatedCostUsd: 0, costCompleteness: "complete" },
		"ok",
		1,
		[],
	);
	expect(knownZero).toContain("Last 7 days · Provider cost total (USD): $0.00");
	expect(knownZero).toContain("No cost problems found in the recorded calls.");

	const unpriced = renderDrilldown(unknown, "warning", 1, ["unpriced_tokens"]);
	expect(unpriced).toContain("Provider cost total (USD): Unavailable");
	expect(unpriced).toContain(
		"Needs attention. Some calls have no verified price.",
	);

	const flagged = renderDrilldown(
		{ ...unknown, costCompleteness: "partial" },
		"critical",
		2,
		["unknown_model", "ingestion_quarantined"],
	);
	expect(flagged).toContain("Known provider subtotal (USD): $0.00");
	expect(flagged).toContain(
		"Some calls have no identified model. Some calls were flagged during ingestion.",
	);
	expect(flagged).not.toContain("No cost problems found");
});

it("shows a busy skeleton instead of text while recent calls load", () => {
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>
			<CostLedgerTable organizationId="org_example" period="7d" />
		</QueryClientProvider>,
	);

	const status = container.querySelector('[role="status"]');
	expect(status?.getAttribute("aria-busy")).toBe("true");
	expect(status?.getAttribute("aria-label")).toBe("Loading recent calls");
	expect(container.textContent).not.toContain("Loading recent calls…");
});

it("keeps Retry busy until the failed calls load resolves to an empty period", async () => {
	const retry = Promise.withResolvers<{ rows: [] }>();
	const load = vi
		.fn()
		.mockRejectedValueOnce(new Error("Unavailable"))
		.mockReturnValueOnce(retry.promise);
	const billing = await import("@/lib/query-options/billing");
	const options = billing.costLedgerQueryOptions("org_example", "7d");
	const ledger = vi.spyOn(billing, "costLedgerQueryOptions").mockReturnValue({
		...options,
		queryFn: load,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	const root = createRoot(container);
	try {
		root.render(
			<QueryClientProvider client={client}>
				<CostLedgerTable organizationId="org_example" period="7d" />
			</QueryClientProvider>,
		);
		const button = await vi.waitFor(() => {
			const retryButton = Array.from(container.querySelectorAll("button")).find(
				(button) => button.textContent === "Try again",
			);
			expect(retryButton).toBeDefined();
			return retryButton!;
		});
		button.click();
		await vi.waitFor(() => {
			expect(container.contains(button)).toBe(true);
			expect(button.disabled).toBe(true);
			expect(button.textContent).toBe("Trying again…");
		});
		retry.resolve({ rows: [] });
		await vi.waitFor(() => {
			expect(
				container.querySelector('[data-slot="empty"][data-appearance="inline"]')
					?.textContent,
			).toBe("No calls in this period.");
		});
	} finally {
		root.unmount();
		client.clear();
		ledger.mockRestore();
	}
});
