import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CatalogSurfaceConfigSchema } from "@tedix/api-contract/schemas/os-catalog-surface";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { CatalogSurfaceApp } from "./catalog-surface-app";

afterEach(() => {
	document.body.replaceChildren();
});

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
});
