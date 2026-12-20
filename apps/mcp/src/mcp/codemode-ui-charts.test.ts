import { expect, it } from "vite-plus/test";
import { buildUiProvider } from "./codemode-ui";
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

it("validates generated layouts with runtime state and falls back for unknown actions", async () => {
	const layoutSpec = {
		root: "list",
		elements: {
			list: {
				type: "Stack",
				props: {},
				children: ["row"],
				repeat: { statePath: "/items" },
			},
			row: {
				type: "Button",
				props: { label: { $item: "label" } },
				on: {
					press: {
						action: "setState",
						params: { statePath: "/seen", value: true },
					},
				},
			},
		},
	};
	const data = { items: [{ label: "Synthetic item" }] };
	const tools = buildUiProvider(serverCtx).tools;
	expect(
		await tools.validate_layout!.execute({ layoutSpec, data }),
	).toMatchObject({
		valid: true,
		layoutSpec,
	});
	const invalid = {
		...layoutSpec,
		elements: {
			...layoutSpec.elements,
			row: {
				type: "Button",
				props: { label: "Try" },
				on: { press: { action: "unknown" } },
			},
		},
	};
	expect(
		await tools.validate_layout!.execute({ layoutSpec: invalid, data }),
	).toMatchObject({
		valid: false,
	});
	const fallback = createCodeModeUiView(serverCtx, {
		layoutSpec: invalid,
		data,
	});
	expect(fallback.layoutSpec).not.toMatchObject({ root: "list" });
});

it("keeps HTML previews opt-in and preserves old Code Mode results", async () => {
	const { create_mcp_app } = buildUiProvider(serverCtx).tools;
	const input = {
		title: "Packing",
		summary: "12 items",
		html: "<p>12 items</p>",
	};
	const historical = await create_mcp_app!.execute(input);
	const interactive = await create_mcp_app!.execute({
		...input,
		interactive: true,
	});
	expect(historical).toMatchObject({
		generatedMcpApp: { html: input.html, renderMode: "sandboxed-html-css" },
		_meta: {
			ui: { resourceUri: expect.stringContaining("/r/generated-app.html") },
		},
	});
	expect(interactive).toMatchObject({
		generatedInteractivePreview: { html: input.html },
		_meta: {
			ui: {
				resourceUri: expect.stringContaining("/r/interactive--preview.html"),
			},
		},
	});
	expect(interactive).not.toHaveProperty("generatedMcpApp");
});
