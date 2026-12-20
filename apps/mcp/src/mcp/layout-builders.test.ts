import { expect, it } from "vite-plus/test";
import {
	buildComparisonLayout,
	buildStatsLayout,
	buildSummaryLayoutSpec,
	buildTableLayoutSpec,
	buildTimelineLayout,
} from "./layout-builders";

it("binds table rows and optional stats to their state paths", () => {
	const table = { path: "/results", rows: [{ name: "Example" }] };

	expect(buildTableLayoutSpec("Results", undefined, table, true)).toMatchObject(
		{
			elements: {
				shell: { children: ["title", "stats", "table"] },
				stats: { props: { stats: { $state: "/_view/tableStats" } } },
				table: { props: { data: { $state: "/results" } } },
			},
		},
	);
	expect(buildTableLayoutSpec("Results", undefined, table)).not.toHaveProperty(
		"elements.stats",
	);
});

it("uses the summary spec when there are no stats to show", () => {
	const data = { state: "Ready" };
	const summary = buildSummaryLayoutSpec("Results", undefined, data);

	expect(summary).toMatchObject({
		elements: {
			facts: { props: { items: [{ label: "State", value: "Ready" }] } },
		},
	});
	expect(buildStatsLayout("Results", undefined, data)).toEqual({
		layoutSpec: summary,
	});
});

it("binds comparison results to the normalized rows", () => {
	const result = buildComparisonLayout("Products", undefined, {
		path: "/products",
		rows: [{ name: "Desk", price: 50 }],
	});

	expect(result).toMatchObject({
		viewData: { comparisonItems: [{ title: "Desk" }] },
		layoutSpec: {
			elements: {
				comparison: {
					props: { results: { $state: "/_view/comparisonItems" } },
				},
			},
		},
	});
});

it("binds timeline events to the normalized rows", () => {
	const result = buildTimelineLayout("Activity", undefined, {
		path: "/events",
		rows: [{ name: "Queued", timestamp: "2026-01-01T00:00:00Z" }],
	});

	expect(result).toMatchObject({
		viewData: {
			timelineItems: [{ title: "Queued", timestamp: "2026-01-01T00:00:00Z" }],
		},
		layoutSpec: {
			elements: {
				timeline: { props: { items: { $state: "/_view/timelineItems" } } },
			},
		},
	});
});
