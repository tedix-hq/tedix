import { expect, it } from "vite-plus/test";
import { findChartCandidate } from "./codemode-ui-charts";

it("sums explicit counts for repeated categorical chart labels", () => {
	const chart = findChartCandidate(
		{
			path: "/rows",
			rows: [
				{ status: "ok", count: 2 },
				{ status: "ok", count: 3 },
				{ status: "failed", count: 1 },
			],
		},
		"categoricalCounts",
	);

	expect(chart?.variant).toBe("bar");
	expect(chart?.data).toEqual([
		{ label: "ok", value: 5 },
		{ label: "failed", value: 1 },
	]);
});
