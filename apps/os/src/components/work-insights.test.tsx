import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	workHomeSearch,
	workHref,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { insightWindow } from "@/lib/work-insight-window";
import { WorkInsights } from "./work-insights";

const { listActivity } = vi.hoisted(() => ({ listActivity: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const live = vi.hoisted(() => ({ notice: (_notice: string) => {} }));
vi.mock("@/lib/live-changes", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/live-changes")>()),
	subscribeLiveChanges: (listener: { onNotice: (notice: string) => void }) => {
		live.notice = listener.onNotice;
		return () => {};
	},
}));
vi.mock("@/lib/api", () => ({
	OS_USES_FIXTURES: false,
	osApi: {
		workItems: { listActivity },
		projects: { getPortfolio: async () => ({ data: [] }) },
		tediObjectives: {
			list: async () => ({ data: [], pagination: { hasMore: false } }),
		},
		userSettings: { getPreferences: async () => ({}) },
	},
}));
vi.mock("./work-view-controls", () => ({ WorkViewControls: () => null }));

async function withInsights(
	search: Record<string, unknown>,
	run: (
		container: HTMLElement,
		navigate: ReturnType<typeof vi.fn>,
	) => Promise<void>,
) {
	vi.useFakeTimers();
	const navigate = vi.fn();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={new QueryClient()}>
					<WorkInsights
						search={workHomeSearch({ tab: "insights", ...search })}
						navigate={navigate}
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => vi.advanceTimersByTimeAsync(100));
		await run(container, navigate);
	} finally {
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
	}
}

const report = (count: number) => ({
	events: [],
	insights: [{ eventType: "work.completed", bucket: 3, count }],
	insightTotals: [{ eventType: "work.completed", count }],
});

it("applies a typed date when the field is left, not at each partial value", async () => {
	listActivity.mockResolvedValue(report(1));
	await withInsights(
		{ period: "custom", from: "2026-12-20", until: "2026-12-24" },
		async (container, navigate) => {
			const input =
				container.querySelector<HTMLInputElement>('input[type="date"]')!;
			const setValue = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			for (const value of ["2026-12-02", "0002-12-22", "2026-12-22"])
				await act(async () => {
					input.dispatchEvent(
						new KeyboardEvent("keydown", { key: "2", bubbles: true }),
					);
					setValue.call(input, value);
					input.dispatchEvent(new Event("input", { bubbles: true }));
				});
			expect(input.value).toBe("2026-12-22");
			expect(navigate).not.toHaveBeenCalled();
			await act(async () =>
				input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
			);
			expect(navigate).toHaveBeenCalledTimes(1);
			expect(navigate.mock.calls[0]![0].from).toBe("2026-12-22");
		},
	);
});

it("reads only after Work changes and keeps the report and its opened evidence meanwhile", async () => {
	listActivity.mockReset().mockResolvedValue(report(1));
	await withInsights({ period: "24h" }, async (container) => {
		const details = container.querySelector("details")!;
		details.open = true;
		listActivity.mockImplementation(
			() =>
				new Promise((resolve) => setTimeout(() => resolve(report(2)), 5000)),
		);
		const reads = listActivity.mock.calls.length;
		await act(async () => vi.advanceTimersByTimeAsync(600_000));
		expect(listActivity).toHaveBeenCalledTimes(reads);
		live.notice("changed");
		await act(async () => vi.advanceTimersByTimeAsync(1_000));
		expect(container.textContent).toContain("One task closed.");
		await act(async () => vi.advanceTimersByTimeAsync(6000));
		expect(container.textContent).toContain("2 tasks closed.");
		expect(container.querySelector("details")).toBe(details);
		expect(details.open).toBe(true);
	});
});

it("reopens a saved Insights scope and includes the whole final UTC day", () => {
	const project = "fa774221-d865-430c-be98-969ec3d01ffe";
	const search = workHomeSearch({
		tab: "insights",
		period: "custom",
		from: "2026-12-24",
		until: "2026-12-25",
		metric: "work.completed",
		actor: "agent",
		project,
	});
	const restored = workHomeSearch(
		Object.fromEntries(
			new URL(workHref(search), "https://example.org").searchParams,
		),
	);
	expect(restored).toMatchObject({
		tab: "insights",
		metric: "work.completed",
		actor: "agent",
		project,
	});
	expect(insightWindow(restored, 0)).toEqual({
		from: "2026-12-24T00:00:00.000Z",
		until: "2026-12-26T00:00:00.000Z",
	});
	expect(insightWindow({ ...restored, from: "2026-10-01" }, 0)).toBeNull();
});

it("never silently substitutes a day for a missing or stale last visit", () => {
	const now = Date.parse("2026-12-25T05:30:00Z");
	const search = workHomeSearch({ tab: "insights", period: "visit" });
	expect(insightWindow(search, now)).toBeNull();
	expect(insightWindow(search, now, now - 33 * 86400000)).toBeNull();
	expect(insightWindow(search, now, now - 60000)?.from).toBe(
		"2026-12-25T05:29:00.000Z",
	);
});

it("keeps an unknown tab in a Work link from reaching the page", () => {
	const root = createRootRoute();
	const work = createRoute({
		getParentRoute: () => root,
		path: "/work",
		validateSearch: workHomeSearch,
	});
	const router = createRouter({
		routeTree: root.addChildren([work]),
		history: createMemoryHistory(),
	});
	const tab = (value: string) =>
		(
			router.matchRoutes("/work", { tab: value }).at(-1)
				?.search as WorkHomeSearch
		).tab;
	expect(tab("accepted")).toBeUndefined();
	expect(tab("in-progress")).toBe("in-progress");
});
