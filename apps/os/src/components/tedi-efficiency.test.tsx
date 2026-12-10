import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const usageApi = vi.hoisted(() => ({ getTediUsage: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { tediUsage: usageApi } }));

import { costLabel, EfficiencyCard } from "./tedi-efficiency";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "11111111-1111-4111-8111-111111111111";

const summary = {
	knownSubtotalUsd: 0,
	pricedRowCount: 0,
	unpricedRowCount: 0,
	unpricedTokens: 0,
	costCompleteness: "unknown" as const,
	reviewedEstimateRowCount: 0,
	reviewedEstimateTokens: 0,
	reviewedEstimateMicros: 0,
	sourceRetiredRowCount: 0,
};

function usage(period: string, callCount: number) {
	const filled = callCount > 0;
	const cost = filled
		? {
				...summary,
				knownSubtotalUsd: 12,
				pricedRowCount: callCount,
				costCompleteness: "complete" as const,
			}
		: summary;
	return {
		tedi: { id: TEDI_ID, name: "Juno", slug: "juno" },
		period,
		totals: {
			...cost,
			inputTokens: 100,
			outputTokens: 50,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: filled ? 1500 : 0,
			estimatedCostUsd: filled ? 12 : null,
			callCount,
			toolCallsTotal: 0,
			toolCallsFailed: 0,
		},
		efficiency: {
			cacheHitRate: filled ? 0.25 : null,
			toolCallSuccessRate: null,
		},
		cost: {
			...cost,
			totalUsd: filled ? 12 : null,
			dailyAvgUsd: filled ? 1.5 : null,
			modelBreakdown: [],
			sourceBreakdown: [],
		},
		recommendations: filled ? [`Low cache hit rate (25%) for ${period}.`] : [],
		history: {
			daily: filled
				? [
						{
							...cost,
							date: "2026-12-09",
							inputTokens: 100,
							outputTokens: 50,
							totalTokens: 1500,
							estimatedCostUsd: 12,
							callCount,
						},
					]
				: [],
		},
	};
}

const cleanups: Array<() => void> = [];

function renderCard(): HTMLElement {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<EfficiencyCard tediId={TEDI_ID} />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

function pickPeriod(container: HTMLElement, label: string) {
	const tab = [...container.querySelectorAll('[role="tab"]')].find(
		(el) => el.textContent === label,
	) as HTMLElement;
	expect(tab).toBeTruthy();
	act(() => tab.click());
}

beforeEach(() => {
	usageApi.getTediUsage.mockReset();
	usageApi.getTediUsage.mockImplementation(async (input: { period: string }) =>
		usage(input.period, 3),
	);
});

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

describe("costLabel", () => {
	it("never shows an incomplete total as a precise or zero amount", () => {
		expect(costLabel(null, { knownSubtotalUsd: 4, pricedRowCount: 2 })).toMatch(
			/\+$/,
		);
		expect(costLabel(null, { knownSubtotalUsd: 0, pricedRowCount: 0 })).toBe(
			"—",
		);
	});
});

describe("EfficiencyCard", () => {
	it("renders totals, daily cost and recommendations, and re-reads per period", async () => {
		const container = renderCard();
		await flush();
		expect(usageApi.getTediUsage).toHaveBeenCalledWith(
			expect.objectContaining({ tediId: TEDI_ID, period: "7d" }),
			expect.anything(),
		);
		expect(container.textContent).toContain("Daily cost");
		expect(container.textContent).toContain("2026-12-09");
		expect(container.textContent).toContain("Low cache hit rate (25%) for 7d.");
		expect(container.textContent).toContain("25%");

		for (const period of ["live", "24h", "30d"]) {
			pickPeriod(container, period === "live" ? "Live" : period);
			await flush();
			expect(container.textContent).toContain(
				`Low cache hit rate (25%) for ${period}.`,
			);
		}
		const periods = usageApi.getTediUsage.mock.calls.map(
			(call) => call[0].period,
		);
		expect(periods).toEqual(
			expect.arrayContaining(["live", "24h", "7d", "30d"]),
		);
	});

	it("shows an empty state when the period has no calls", async () => {
		usageApi.getTediUsage.mockImplementation(
			async (input: { period: string }) => usage(input.period, 0),
		);
		const container = renderCard();
		await flush();
		expect(container.textContent).toContain("No usage in this period");
		expect(container.textContent).not.toContain("Recommendations");
	});

	it("shows an error state with retry instead of zeros", async () => {
		usageApi.getTediUsage.mockRejectedValue(new Error("boom"));
		const container = renderCard();
		await flush();
		expect(container.textContent).toContain("Efficiency could not be loaded");
		expect(container.textContent).not.toContain("No usage in this period");
	});
});
