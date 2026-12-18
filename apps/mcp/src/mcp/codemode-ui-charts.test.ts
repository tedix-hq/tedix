import { expect, it } from "vite-plus/test";
import { findChartCandidate } from "./codemode-ui-charts";
import { createCodeModeUiView } from "./codemode-ui-layout-inference";
import type { ServerContext } from "./server-context";

const serverCtx = { appSlug: "example", appId: "example" } as ServerContext;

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

it("charts the most recent 120 of 200 daily rows in chronological order", () => {
	const rows = Array.from({ length: 200 }, (_, index) => ({
		date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
		calls: index,
	}));
	const view = createCodeModeUiView(serverCtx, { data: rows.toReversed() });

	expect(view._view).toMatchObject({ chartData: rows.slice(-120) });
});

it("sorts unparseable dates after chronological points", () => {
	const older = { date: "2026-01-01", calls: 1 };
	const newer = { date: "2026-01-02", calls: 2 };
	const invalid = { date: "unknown", calls: 3 };
	const view = createCodeModeUiView(serverCtx, {
		data: [newer, invalid, older],
	});

	expect(view._view).toMatchObject({ chartData: [older, newer, invalid] });
});
