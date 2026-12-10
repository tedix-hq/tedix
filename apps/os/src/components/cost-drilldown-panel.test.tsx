import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const calls = vi.hoisted(() => ({ getCostDrilldown: vi.fn() }));
vi.mock("@/lib/os-query-options", () => ({
	costDrilldownQueryOptions: (organizationId: string, period: string) => ({
		queryKey: ["cost-drilldown", organizationId, period],
		queryFn: () => calls.getCostDrilldown({ organizationId, period }),
	}),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { organization: { id: "org-fictional" } },
	}),
}));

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

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
	act(() => root?.unmount());
	root = null;
	document.body.replaceChildren();
	calls.getCostDrilldown.mockReset();
});

describe("CostDrilldownPanel", () => {
	it("ranks rows by cost and refetches when the period changes", async () => {
		calls.getCostDrilldown.mockImplementation(
			async (input: { period: string }) => response(input.period),
		);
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
		await vi.waitFor(() => expect(container.textContent).toContain("Pricey"));
		const names = [
			...container.querySelectorAll("tbody tr td:first-child"),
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
	});
});
