import type {
	BillingDailyUsage as DailyUsage,
	BillingUsageWindow,
} from "@tedix/api-contract/schemas/billing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const dailyUsage = vi.hoisted(() =>
	vi.fn<(window: BillingUsageWindow) => Promise<unknown>>(),
);
const overview = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("@/lib/os-query-options", async (original) => ({
	...(await original<typeof import("@/lib/os-query-options")>()),
	billingDailyUsageQueryOptions: (window: BillingUsageWindow) => ({
		queryKey: ["billing", "getDailyUsage", window],
		queryFn: () => dailyUsage(window),
	}),
	billingOverviewQueryOptions: () => ({
		queryKey: ["billing", "getOverview"],
		queryFn: () => overview(),
	}),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { permissions: ["billing:manage"] } },
	}),
}));

import { AdminBillingPage } from "./admin-billing-page";
import { BillingDailyUsage } from "./billing-daily-usage";

function days(count: number): DailyUsage {
	return Array.from({ length: count }, (_, index) => ({
		day: `2026-12-${String(index + 1).padStart(2, "0")}`,
		aiPercent: index === 0 ? 1.5 : 0.5,
		toolRunPercent: 0.25,
		toolPercent: index === 0 ? 0 : 0.1,
	}));
}

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
	act(() => root?.unmount());
	root = null;
	document.body.replaceChildren();
	dailyUsage.mockReset();
	overview.mockReset();
});

async function mount(node: ReactNode = <BillingDailyUsage />) {
	const container = document.createElement("div");
	document.body.append(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	root = createRoot(container);
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>{node}</QueryClientProvider>,
		),
	);
	await settle();
	return container;
}

/** Let the mocked query resolve and React commit its result. */
const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

const bars = (container: HTMLElement) =>
	[...container.querySelectorAll('[role="listitem"]')] as HTMLElement[];

describe("daily credit use", () => {
	it("stacks each day by credit kind and redraws for the chosen window", async () => {
		dailyUsage.mockImplementation(async (window) =>
			days(window === "7d" ? 7 : 10),
		);
		const container = await mount();
		expect(dailyUsage).toHaveBeenLastCalledWith("month");
		expect(bars(container)).toHaveLength(10);
		const first = bars(container)[0]!;
		expect(first.getAttribute("aria-label")).toBe(
			"Dec 1: 1.75% of allowance (AI 1.5%, Tool runs 0.25%, Tools 0%)",
		);
		// A kind with no use that day draws no segment.
		expect(
			[...first.querySelectorAll("[data-series]")].map(
				(segment) => (segment as HTMLElement).dataset.series,
			),
		).toEqual(["aiPercent", "toolRunPercent"]);

		await act(async () =>
			container
				.querySelector<HTMLButtonElement>('button[aria-label="Last 7 days"]')!
				.click(),
		);
		await settle();
		expect(dailyUsage).toHaveBeenLastCalledWith("7d");
		expect(bars(container)).toHaveLength(7);
		expect(container.textContent).toContain("Peak day 1.75%");
	});

	it("says when the window has no days or no use", async () => {
		dailyUsage.mockResolvedValueOnce([]);
		let container = await mount();
		expect(container.textContent).toContain("there are no days to show yet");
		act(() => root?.unmount());
		document.body.replaceChildren();

		dailyUsage.mockResolvedValueOnce(
			days(3).map((day) => ({
				...day,
				aiPercent: 0,
				toolRunPercent: 0,
				toolPercent: 0,
			})),
		);
		container = await mount();
		expect(container.textContent).toContain(
			"No credits were used in this window.",
		);
		expect(bars(container)).toHaveLength(0);
	});

	it("tells a missing billing account apart from a failed read", async () => {
		// Without a credit pool the overview and daily reads both answer
		// NOT_FOUND; the Billing page must still reach the card's no-account state.
		const noAccount = () =>
			Object.assign(new Error("Billing account is not configured"), {
				code: "NOT_FOUND",
			});
		overview.mockRejectedValueOnce(noAccount());
		dailyUsage.mockRejectedValueOnce(noAccount());
		let container = await mount(
			<AdminBillingPage
				section="overview"
				onSectionChange={() => {}}
				onClearCheckout={() => {}}
			/>,
		);
		await settle();
		expect(dailyUsage).toHaveBeenCalledWith("month");
		expect(container.textContent).toContain("No billing account yet.");
		expect(container.textContent).not.toContain("could not be loaded");
		act(() => root?.unmount());
		document.body.replaceChildren();

		dailyUsage.mockRejectedValueOnce(
			Object.assign(new Error("Upstream failed"), {
				code: "INTERNAL_SERVER_ERROR",
			}),
		);
		container = await mount();
		expect(container.textContent).toContain(
			"Daily credit use could not be loaded",
		);
		expect(container.textContent).not.toContain("No billing account yet.");
	});
});
