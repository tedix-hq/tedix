import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CatalogSurfaceConfigSchema } from "@tedix/api-contract/schemas/os-catalog-surface";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CatalogSurfaceApp } from "./catalog-surface-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

async function mount(raw: unknown) {
	const config = CatalogSurfaceConfigSchema.parse(raw);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<CatalogSurfaceApp config={config} />
			</QueryClientProvider>,
		);
	});
	return {
		host,
		unmount: async () => {
			await act(async () => root.unmount());
			client.clear();
		},
	};
}

async function click(node: Element | null | undefined) {
	if (!node) throw new Error("missing node");
	await act(async () => {
		node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

function buttonByText(text: string): HTMLButtonElement | undefined {
	return [...document.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === text,
	);
}

const shortDay = (iso: string) =>
	new Intl.DateTimeFormat("en-US", {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).format(new Date(`${iso}T00:00:00Z`));

describe("CatalogSurfaceApp", () => {
	it("renders Kumo MetricGrid, DateRangeFilter, Combo Chart, and sortable/searchable DataTable", async () => {
		const config = CatalogSurfaceConfigSchema.parse({
			version: 1,
			title: "Signals Overview",
			subtitle: "Declarative Kumo trust-catalog surface",
			state: {
				period: { preset: "30d" },
				rows: [
					{ topic: "Alpha guide", channel: "Forum", score: 19 },
					{ topic: "Beta launch", channel: "News", score: 42 },
				],
			},
			root: "layout",
			elements: {
				layout: {
					type: "Stack",
					children: ["dateBar", "metrics", "chartCard", "tableCard"],
				},
				dateBar: {
					type: "DateRangeFilter",
					label: "Period",
					statePath: "/period",
					presets: [
						{ value: "7d", label: "7 days" },
						{ value: "30d", label: "30 days" },
					],
				},
				metrics: {
					type: "MetricGrid",
					columns: 2,
					metrics: [
						{ label: "Account score", value: 131, badge: "+12%" },
						{ label: "Contributions", value: 89 },
					],
				},
				chartCard: {
					type: "Card",
					title: "Score Trajectory",
					children: ["combo"],
				},
				combo: {
					type: "Chart",
					label: "Daily score",
					chartType: "combo",
					categories: ["Mon", "Tue", "Wed"],
					series: [
						{ name: "Score", type: "line", values: [120, 126, 131] },
						{ name: "Posts", type: "bar", values: [2, 4, 3] },
					],
				},
				tableCard: {
					type: "Card",
					title: "Tracked Threads",
					children: ["threads"],
				},
				threads: {
					type: "DataTable",
					caption: "Threads",
					searchable: true,
					searchPlaceholder: "Filter threads",
					data: { $state: "/rows" },
					columns: [
						{ key: "topic", label: "Topic" },
						{ key: "channel", label: "Channel", format: "badge" },
						{ key: "score", label: "Upvotes", align: "end", format: "number" },
					],
				},
			},
		});

		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);

		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<CatalogSurfaceApp config={config} />
				</QueryClientProvider>,
			);
		});

		expect(host.textContent).toContain("Signals Overview");
		expect(host.textContent).toContain("131");
		expect(host.textContent).toContain("89");
		expect(host.querySelector("svg polyline")).not.toBeNull();

		// Click "Upvotes" column header to sort numeric descending (42 before 19).
		const sortButtons = [...host.querySelectorAll("thead button")];
		const scoreHeader = sortButtons.find((b) =>
			b.textContent?.includes("Upvotes"),
		);
		await act(async () => {
			scoreHeader?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		const firstRowText = host.querySelector("tbody tr")?.textContent ?? "";
		expect(firstRowText).toContain("Beta launch");

		await act(async () => root.unmount());
		client.clear();
	});

	it("draws whole-number ticks, short day labels, and capped bars for sparse daily counts", async () => {
		const { host, unmount } = await mount({
			version: 1,
			root: "layout",
			elements: {
				layout: { type: "Stack", children: ["daily", "weekly"] },
				daily: {
					type: "Chart",
					label: "Daily volume",
					chartType: "bar",
					categories: [
						"2026-11-28",
						"2026-11-29",
						"2026-11-30",
						"2026-12-01",
						"2026-12-02",
					],
					series: [{ name: "Items", values: [1, 1, 1, 1, 1] }],
				},
				weekly: {
					type: "Chart",
					label: "Weekly volume",
					categories: ["W1", "W2", "W3"],
					series: [{ name: "Items", values: [3, 7, 5] }],
				},
			},
		});
		const chartTexts = (label: string) =>
			[
				...(host
					.querySelector(`[aria-label="${label}"]`)
					?.querySelectorAll("svg text") ?? []),
			].map((node) => node.textContent ?? "");

		const daily = chartTexts("Daily volume");
		expect(daily.slice(0, 2)).toEqual(["0", "1"]);
		expect(daily.some((text) => text.includes("."))).toBe(false);
		expect(daily).toContain("Nov 28");
		expect(daily.some((text) => /^\d{4}-\d{2}-\d{2}$/.test(text))).toBe(false);
		const bars = [
			...(host
				.querySelector('[aria-label="Daily volume"]')
				?.querySelectorAll('rect[fill="var(--primary)"]') ?? []),
		];
		expect(bars).toHaveLength(5);
		for (const bar of bars)
			expect(Number(bar.getAttribute("width"))).toBeLessThanOrEqual(20);

		expect(chartTexts("Weekly volume").slice(0, 5)).toEqual([
			"0",
			"2",
			"4",
			"6",
			"8",
		]);

		await unmount();
	});

	it("picks, applies, and clears a custom date range from the Kumo popover", async () => {
		const { host, unmount } = await mount({
			version: 1,
			state: {
				period: { preset: "range", from: "2026-11-01", to: "2026-12-02" },
			},
			root: "filter",
			elements: {
				filter: {
					type: "DateRangeFilter",
					label: "Period",
					statePath: "/period",
					allowCustomRange: true,
				},
			},
		});
		const trigger = () =>
			host.querySelector<HTMLButtonElement>('[aria-label^="Custom range"]');
		expect(host.querySelector('input[type="date"]')).toBeNull();
		expect(trigger()?.textContent).toBe(
			`${shortDay("2026-11-01")} – ${shortDay("2026-12-02")}`,
		);

		await click(trigger());
		await click(buttonByText("Clear"));
		expect(trigger()?.textContent).toBe("Custom range");

		const month = new Date().toISOString().slice(0, 7);
		await click(trigger());
		await click(document.querySelector(`td[data-day="${month}-10"] button`));
		await click(document.querySelector(`td[data-day="${month}-12"] button`));
		await click(buttonByText("Apply"));
		expect(trigger()?.textContent).toBe(
			`${shortDay(`${month}-10`)} – ${shortDay(`${month}-12`)}`,
		);

		await unmount();
	});

	it("exports the surface as client.tsx and previews it in dark mode", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		const { host, unmount } = await mount({
			version: 1,
			title: "Signals",
			root: "note",
			elements: { note: { type: "Text", text: "Hello" } },
		});

		const surface = host.querySelector("[data-catalog-surface]");
		const shellMode = document.documentElement.dataset.mode ?? "light";
		const next = shellMode === "dark" ? "light" : "dark";
		await click(host.querySelector(`[aria-label="Switch to ${next} mode"]`));
		expect(surface?.getAttribute("data-mode")).toBe(next);

		await click(buttonByText("Export TSX"));
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain('from "@tedix/gadget-ui"');
		await click(buttonByText("Copy code"));
		expect(writeText).toHaveBeenCalledWith(
			expect.stringContaining('<Page title={"Signals"}>'),
		);
		expect(buttonByText("Copied")).toBeDefined();

		await unmount();
	});
});
