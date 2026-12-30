// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const host = vi.hoisted(() => ({
	call: vi.fn(),
	persist: vi.fn(),
	state: {},
	open: vi.fn(),
	followUp: vi.fn(),
	displayMode: vi.fn(),
	modal: vi.fn(),
	comparison: {} as any,
	toolInfo: { isSuccess: true } as Record<string, unknown>,
}));
vi.mock("@tedix/widget-ui/layouts", async (original) => ({
	...(await original<any>()),
	ComparisonLayout: (props: any) => {
		host.comparison = props;
		return null;
	},
}));
vi.mock("../components/WidgetWrapper", () => ({
	WidgetWrapper: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../lib/widget-host-hooks", () => ({
	WidgetModelContext: ({ children }: { children: ReactNode }) => children,
	callHostTool: host.call,
	useWidgetCallTool: () => ({ callTool: vi.fn(), isPending: false }),
	useWidgetDisplayMode: () => ["inline", host.displayMode],
	useWidgetOpenExternal: () => host.open,
	useWidgetModal: () => ({ open: host.modal }),
	useWidgetSendFollowUp: () => host.followUp,
	useWidgetSetOpenInAppUrl: () => vi.fn(),
	useWidgetToolInfo: () => host.toolInfo,
	useWidgetUser: () => ({
		locale: "en",
		userAgent: { device: { type: "desktop" } },
	}),
	useWidgetViewState: () => [host.state, host.persist],
}));
import { TedixRenderer } from "./TedixRenderer";

let node: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	host.toolInfo = { isSuccess: true };
	node = document.createElement("div");
	document.body.appendChild(node);
	root = createRoot(node);
});

afterEach(async () => {
	await act(async () => root.unmount());
	node.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function render(
	element: Record<string, unknown>,
	state?: Record<string, unknown>,
) {
	await act(async () =>
		root.render(
			<TedixRenderer
				spec={{ root: "widget", elements: { widget: element }, state }}
			/>,
		),
	);
}

it("sorts nested numbers before paginating and formats the visible cell", async () => {
	await render({
		type: "DataTable",
		props: {
			columns: [
				{
					accessorKey: "order.total",
					header: { label: "Total" },
					format: "currency",
				},
			],
			data: [{ order: { total: 10 } }, { order: { total: 2 } }],
			pageSize: 1,
		},
	});
	const header = node.querySelector("th")!;
	const visibleCell = () => node.querySelector("tbody td")?.textContent;

	await act(async () => header.click());
	expect(visibleCell()).toBe("$2.00");
	await act(async () => header.click());
	expect(visibleCell()).toBe("$10.00");
});

it("hides factory run fences in saved widget cells and their tooltips", async () => {
	await render(
		{
			type: "DataTable",
			props: {
				columns: [
					{ field: "status", header: "Status", format: "badge" },
					{ field: "failedStep", header: "Step", format: "text" },
					{ field: "error", header: "Error", format: "text" },
				],
				data: { $state: "/runs" },
			},
		},
		{
			runs: [
				{
					status: "failed",
					failedStep:
						"<<<external_factory_run_step>>>\ncapture\n<<<end_external_factory_run_step>>>",
					error: "<<<external_factory_run_error>>> Atlas capture is incom...",
				},
				{
					status: "failed",
					failedStep: null,
					error:
						"<<<external_factory_run_error>>>\nCapture is incomplete: 2 < 3\nRetry timed out.\n<<<end_external_factory_run_error>>>",
				},
			],
		},
	);

	const cells = [...node.querySelectorAll("tbody td")];
	expect(cells.map((cell) => cell.textContent)).toEqual([
		"Failed",
		"capture",
		"Atlas capture is incom...",
		"Failed",
		"—",
		"Capture is incomplete: 2 < 3\nRetry timed out.",
	]);
	expect(cells[2]?.querySelector("[title]")?.getAttribute("title")).toBe(
		"Atlas capture is incom...",
	);
	expect(cells[5]?.querySelector("[title]")?.getAttribute("title")).toBe(
		"Capture is incomplete: 2 < 3\nRetry timed out.",
	);
});

it("keeps a ContentCard readable when its date is invalid", async () => {
	await render({
		type: "ContentCard",
		props: { title: "Article", date: "not-a-date" },
	});
	expect(node.textContent).toBe("Article");
});

it.each([
	["−5%", "−5%"],
	["5%", "-5%"],
])("renders a downward trend of %s as %s", async (trend, expected) => {
	await render({
		type: "MetricTrend",
		props: { label: "Sales", value: 100, trend, direction: "down" },
	});
	expect(node.textContent).toBe(`Sales100${expected}`);
});

it.each([
	["$", "12 $"],
	["", "12"],
])(
	"keeps the metric readable with invalid currency %j",
	async (currency, expected) => {
		await render({
			type: "MetricTrend",
			props: { label: "Revenue", value: 12, format: "currency", currency },
		});
		expect(node.textContent).toBe(`Revenue${expected}`);
	},
);

it.each([
	["EUR", "South€1,250Westabout 600North€12.50"],
	["US$", "South1,250 US$Westabout 600North12.5 US$"],
	["", "South1,250Westabout 600North12.5"],
])(
	"keeps BarList values and bars visible with currency %j",
	async (currency, expected) => {
		await render({
			type: "BarList",
			props: {
				format: "currency",
				currency,
				sort: "desc",
				items: [
					{ label: "North", value: 12.5 },
					{ label: "South", value: 1250 },
					{ label: "West", value: 625, valueLabel: "about 600" },
				],
			},
		});
		expect(node.textContent).toBe(expected);
		expect(
			[...node.querySelectorAll<HTMLElement>('[style*="width"]')].map(
				(bar) => bar.style.width,
			),
		).toEqual(["100%", "50%", "1%"]);
	},
);

it("shows a rejected action, skips persistence, and allows a successful retry", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	host.call
		.mockRejectedValueOnce(new Error("Not authorized"))
		.mockResolvedValueOnce({ content: [] });
	await render({
		type: "ActionButton",
		props: { label: "Save" },
		on: { press: { action: "call_tool", params: { tool: "record_skill" } } },
	});
	const save = node.querySelector("button")!;
	await act(async () => save.click());
	expect(host.call).toHaveBeenCalledExactlyOnceWith("record_skill", {});
	const alert = node.querySelector('[role="alert"]');
	expect(alert?.textContent).toContain("Not authorized");
	expect(host.persist).not.toHaveBeenCalled();

	await act(async () => alert!.querySelector("button")!.click());
	expect(node.querySelector('[role="alert"]')).toBeNull();
	expect(host.call).toHaveBeenCalledTimes(1);
	await act(async () => save.click());
	expect(host.call).toHaveBeenCalledTimes(2);
	expect(host.persist).toHaveBeenCalledOnce();
	expect(node.querySelector('[role="alert"]')).toBeNull();
});

it.each(["open_external", "open_url"])(
	"%s waits for host acknowledgement and shows rejection without persisting success",
	async (action) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		let reject!: (error: Error) => void;
		host.open.mockReturnValueOnce(
			new Promise((_, fail) => {
				reject = fail;
			}),
		);
		await render(
			{
				type: "ActionButton",
				props: { label: "Open" },
				on: { press: { action, params: { url: "https://example.com" } } },
			},
			{ _utmParams: { source: "tedix" } },
		);
		await act(async () => node.querySelector("button")!.click());
		expect(host.open).toHaveBeenCalledExactlyOnceWith(
			"https://example.com/?utm_source=tedix",
		);
		expect(host.persist).not.toHaveBeenCalled();
		await act(async () => reject(new Error("Host denied link")));
		expect(node.querySelector('[role="alert"]')?.textContent).toContain(
			"Host denied link",
		);
		expect(host.persist).not.toHaveBeenCalled();
	},
);

it.each([
	{ mode: "bound actions", bound: true },
	{ mode: "direct fallbacks", bound: false },
])("comparison callbacks dispatch once with $mode", async ({ bound }) => {
	host.open.mockResolvedValue(undefined);
	host.followUp.mockResolvedValue(undefined);
	host.displayMode.mockResolvedValue(undefined);
	host.modal.mockResolvedValue(undefined);
	const item = { id: "one", title: "One", url: "https://example.com" };
	const bindings = {
		externalRedirect: {
			action: "open_external",
			params: { url: { $state: "/_event/externalRedirect/url" } },
		},
		requestComparison: {
			action: "follow_up",
			params: { query: { $state: "/_event/requestComparison/query" } },
		},
		requestDetail: {
			action: "request_modal",
			params: { item: { $state: "/_event/requestDetail/item" } },
		},
		displayModeChange: {
			action: "request_display_mode",
			params: { mode: { $state: "/_event/displayModeChange/mode" } },
		},
	};
	await render(
		{
			type: "ComparisonLayout",
			props: { results: [item] },
			...(bound ? { on: bindings } : {}),
		},
		{ _detailTemplate: "detail" },
	);
	await act(async () => host.comparison.onExternalRedirect(item));
	expect(host.open).toHaveBeenCalledExactlyOnceWith(item.url);
	await act(async () => host.comparison.onRequestAIComparison([item]));
	expect(host.followUp).toHaveBeenCalledExactlyOnceWith(
		"Compare these results: One",
	);
	await act(async () => host.comparison.onRequestDetail(item));
	expect(host.modal).toHaveBeenCalledExactlyOnceWith({
		template: "detail",
		params: { _detailItem: item },
		title: "One",
	});
	await act(async () => host.comparison.onDisplayModeChange("fullscreen"));
	expect(host.displayMode).toHaveBeenCalledExactlyOnceWith("fullscreen");
});

it("shows a failed direct comparison without its raw error and clears it on retry", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	let rejectStale!: (error: Error) => void;
	host.followUp
		.mockRejectedValueOnce(new Error("raw host detail"))
		.mockReturnValueOnce(
			new Promise((_, fail) => {
				rejectStale = fail;
			}),
		)
		.mockResolvedValueOnce(undefined);
	const item = { id: "one", title: "One", url: "https://example.com" };
	const alert = () => node.querySelector('[role="alert"]');
	const compare = () =>
		act(async () => host.comparison.onRequestAIComparison([item]));
	await render({ type: "ComparisonLayout", props: { results: [item] } });
	await act(async () =>
		host.comparison.onWidgetStateChange({ selectedIds: ["one"] }),
	);

	await compare();
	expect(alert()?.textContent).toContain("Comparison request failed");
	expect(node.textContent).not.toContain("raw host detail");
	expect(host.comparison.widgetState).toEqual({ selectedIds: ["one"] });
	expect(host.followUp).toHaveBeenCalledTimes(1);

	await compare();
	await compare();
	expect(host.followUp).toHaveBeenCalledTimes(3);
	expect(alert()).toBeNull();
	await act(async () => rejectStale(new Error("late failure")));
	expect(alert()).toBeNull();
});

it("renders complete Code Mode widget data rather than its model envelope", async () => {
	const draft = "Complete draft that survives model truncation";
	host.toolInfo = {
		isSuccess: true,
		output: { result: { __tedix_truncated: true } },
		responseMetadata: { "tedix/widgetData": { draft } },
	};
	await render({ type: "DraftPreview", props: { body: { $state: "/draft" } } });
	expect(node.textContent).toContain(draft);
});
