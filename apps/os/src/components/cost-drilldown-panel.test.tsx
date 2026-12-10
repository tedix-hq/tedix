import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const calls = vi.hoisted(() => ({
	getCostDrilldown: vi.fn(),
	getBillingLedger: vi.fn(),
}));
vi.mock("@/lib/os-query-options", () => ({
	costDrilldownQueryOptions: (organizationId: string, period: string) => ({
		queryKey: ["cost-drilldown", organizationId, period],
		queryFn: () => calls.getCostDrilldown({ organizationId, period }),
	}),
	costLedgerQueryOptions: (organizationId: string, period: string) => ({
		queryKey: ["cost-ledger", organizationId, period],
		queryFn: () => calls.getBillingLedger({ organizationId, period }),
	}),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { organization: { id: "org-fictional" } },
	}),
}));

import { absoluteTime } from "@/lib/time";
import { CostDrilldownPanel } from "./cost-drilldown-panel";

const aggregate = (label: string, usd: number) => ({
	key: label,
	label,
	knownSubtotalUsd: usd,
	totalCostUsd: usd,
	totalTokens: 1000,
});
function response(period: string) {
	return {
		period,
		totals: { estimatedCostUsd: 6, knownSubtotalUsd: 6 },
		dataQuality: { level: "ok", issueRowCount: 0, rowCount: 10 },
		byTedi: [
			{ ...aggregate("Cheap", 1), tediId: "a", tediName: "Cheap" },
			{ ...aggregate("Pricey", 5), tediId: "b", tediName: "Pricey" },
		],
		bySource: [],
		byModel: [],
	};
}

const ledgerRow = (id: string, overrides: Record<string, unknown> = {}) => ({
	id,
	tediId: "b",
	tediName: "Pricey",
	sessionType: "tedi",
	source: "chat",
	model: "model-a",
	createdAt: "2026-12-09T10:00:00.000Z",
	snapshotAt: "2026-12-09T10:00:00.000Z",
	estimatedCostUsd: 0.25,
	...overrides,
});
function ledger(rows: ReturnType<typeof ledgerRow>[], totalRows = rows.length) {
	return {
		rows,
		pagination: {
			limit: 50,
			returnedRows: rows.length,
			totalRows,
			hasMore: totalRows > rows.length,
		},
	};
}

let root: ReturnType<typeof createRoot> | null = null;
async function renderPanel() {
	const container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<CostDrilldownPanel />
			</QueryClientProvider>,
		),
	);
	return container;
}
const ledgerSection = (container: HTMLElement) =>
	container.querySelector<HTMLElement>('section[aria-label="Recent calls"]')!;
afterEach(() => {
	act(() => root?.unmount());
	root = null;
	document.body.replaceChildren();
	calls.getCostDrilldown.mockReset();
	calls.getBillingLedger.mockReset();
});

describe("CostDrilldownPanel", () => {
	it("ranks rows by cost and refetches when the period changes", async () => {
		calls.getCostDrilldown.mockImplementation(
			async (input: { period: string }) => response(input.period),
		);
		calls.getBillingLedger.mockResolvedValue(ledger([]));
		const container = await renderPanel();
		await vi.waitFor(() => expect(container.textContent).toContain("Pricey"));
		const names = [
			...container
				.querySelector("table")!
				.querySelectorAll("tbody tr td:first-child"),
		].map((cell) => cell.textContent);
		expect(names).toEqual(["Pricey", "Cheap"]);
		expect(calls.getCostDrilldown).toHaveBeenCalledTimes(1);
		expect(calls.getCostDrilldown.mock.calls[0]![0]).toMatchObject({
			organizationId: "org-fictional",
			period: "7d",
		});

		await act(async () => {
			container
				.querySelector<HTMLElement>('[aria-label="Cost period"]')!
				.click();
		});
		const option = [...document.querySelectorAll('[role="option"]')].find((o) =>
			o.textContent?.includes("Last 30 days"),
		) as HTMLElement;
		await act(async () => option.click());
		await vi.waitFor(() =>
			expect(calls.getCostDrilldown).toHaveBeenCalledTimes(2),
		);
		expect(calls.getCostDrilldown.mock.calls[1]![0]).toMatchObject({
			period: "30d",
		});
		await vi.waitFor(() =>
			expect(calls.getBillingLedger).toHaveBeenLastCalledWith({
				organizationId: "org-fictional",
				period: "30d",
			}),
		);
	});

	it("lists recent calls with their columns and flags unattributed ones", async () => {
		calls.getCostDrilldown.mockResolvedValue(response("7d"));
		calls.getBillingLedger.mockResolvedValue(
			ledger(
				[
					// Stored an hour after the call, in SQLite's zoneless format.
					ledgerRow("r1", { createdAt: "2026-12-09 11:00:00" }),
					ledgerRow("r2", {
						sessionType: "unattributed",
						tediName: "",
						source: "gateway",
						model: "model-b",
						estimatedCostUsd: null,
					}),
				],
				120,
			),
		);
		const container = await renderPanel();
		await vi.waitFor(() =>
			expect(
				ledgerSection(container).querySelectorAll("tbody tr"),
			).toHaveLength(2),
		);
		const cells = [
			...ledgerSection(container).querySelectorAll("tbody tr"),
		].map((row) =>
			[...row.querySelectorAll("td")].slice(1).map((td) => td.textContent),
		);
		expect(cells[0]).toEqual(["Pricey", "chat", "model-a", "$0.25"]);
		expect(
			ledgerSection(container).querySelector("tbody td")!.getAttribute("title"),
		).toBe(absoluteTime("2026-12-09T10:00:00.000Z"));
		expect(cells[1]).toEqual([
			"Unattributed",
			"gateway",
			"model-b",
			"No price yet",
		]);
		expect(ledgerSection(container).textContent).toContain(
			"Showing the newest 2 of 120 calls.",
		);
	});

	it("says so when the period has no calls or the list times out", async () => {
		calls.getCostDrilldown.mockResolvedValue(response("7d"));
		calls.getBillingLedger.mockResolvedValueOnce(ledger([]));
		let container = await renderPanel();
		await vi.waitFor(() =>
			expect(ledgerSection(container).textContent).toContain(
				"No calls in this period.",
			),
		);
		act(() => root?.unmount());
		document.body.replaceChildren();

		calls.getBillingLedger.mockRejectedValueOnce(
			new Error("API request timed out after 15000ms"),
		);
		container = await renderPanel();
		await vi.waitFor(() =>
			expect(ledgerSection(container).textContent).toContain(
				"Listing calls took too long. Try a shorter period.",
			),
		);
		expect(container.textContent).toContain("Pricey");
	});
});
