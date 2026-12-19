// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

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

it("sorts nested numbers before paginating and formats the visible cell", async () => {
	const node = document.createElement("div");
	const root = createRoot(node);
	const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
	const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
	actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
	const visibleCell = () => node.querySelector("tbody td")?.textContent;

	try {
		await act(async () =>
			root.render(
				<TedixRenderer
					spec={{
						root: "table",
						elements: {
							table: {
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
							},
						},
					}}
				/>,
			),
		);
		const header = node.querySelector("th")!;
		expect(header.textContent).toBe("Total");
		expect(visibleCell()).toBe("$10.00");
		await act(async () => header.click());
		expect(visibleCell()).toBe("$2.00");
		await act(async () => header.click());
		expect(visibleCell()).toBe("$10.00");
	} finally {
		await act(async () => root.unmount());
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	}
});

it("omits an invalid ContentCard date and formats a valid one", () => {
	const renderCard = (date: string) => {
		const node = document.createElement("div");
		node.innerHTML = renderToStaticMarkup(
			<TedixRenderer
				spec={{
					root: "card",
					elements: {
						card: {
							type: "ContentCard",
							props: { title: "Article", date },
						},
					},
				}}
			/>,
		);
		return node.textContent;
	};

	const validDate = "2026-12-18";
	expect(renderCard("not-a-date")).toBe("Article");
	expect(renderCard(validDate)).toBe(
		`Article${new Date(validDate).toLocaleDateString()}`,
	);
});

it.each([
	["-5%", "down", "-5%"],
	["+3", "up", "+3"],
	["−5%", "down", "−5%"],
	["5%", "down", "-5%"],
])(
	"renders MetricTrend %s with direction %s as %s",
	(trend, direction, expected) => {
		const node = document.createElement("div");
		node.innerHTML = renderToStaticMarkup(
			<TedixRenderer
				spec={{
					root: "metric",
					elements: {
						metric: {
							type: "MetricTrend",
							props: { label: "Sales", value: 100, trend, direction },
						},
					},
				}}
			/>,
		);
		expect(
			node.querySelector("span.font-medium.tabular-nums")?.textContent,
		).toBe(expected);
	},
);

it("shows a rejected action, skips persistence, then clears the error after a successful retry", async () => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	host.call
		.mockRejectedValueOnce(new Error("Not authorized"))
		.mockResolvedValueOnce({ content: [] });
	try {
		await act(async () =>
			root.render(
				<TedixRenderer
					spec={{
						root: "action",
						state: {},
						elements: {
							action: {
								type: "ActionButton",
								props: { label: "Save" },
								on: {
									press: {
										action: "call_tool",
										params: { tool: "record_skill" },
									},
								},
							},
						},
					}}
				/>,
			),
		);
		await act(async () => node.querySelector("button")!.click());
		expect(host.call).toHaveBeenCalledWith("record_skill", {});
		expect(node.querySelector('[role="alert"]')?.textContent).toContain(
			"Not authorized",
		);
		expect(host.persist).not.toHaveBeenCalled();
		await act(async () => node.querySelector("button")!.click());
		// First button is the alert dismiss control; dismissing does not retry a write.
		expect(node.querySelector('[role="alert"]')).toBeNull();
		expect(host.call).toHaveBeenCalledTimes(1);
		await act(async () => node.querySelector("button")!.click());
		expect(host.call).toHaveBeenCalledTimes(2);
		expect(host.persist).toHaveBeenCalledOnce();
		expect(node.querySelector('[role="alert"]')).toBeNull();
	} finally {
		await act(async () => root.unmount());
		node.remove();
		log.mockRestore();
	}
});

it.each([
	["dollars", "12 dollars"],
	["", "12"],
	["$", "12 $"],
	["USD", "$12.00"],
])("renders a MetricTrend with currency %j", async (currency, expected) => {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const node = document.createElement("div");
	const root = createRoot(node);
	try {
		await act(async () =>
			root.render(
				<TedixRenderer
					spec={{
						root: "metric",
						elements: {
							metric: {
								type: "MetricTrend",
								props: {
									label: "Revenue",
									value: 12,
									format: "currency",
									currency,
								},
							},
						},
					}}
				/>,
			),
		);
		expect(node.textContent).toBe(`Revenue${expected}`);
	} finally {
		await act(async () => root.unmount());
	}
});

for (const action of ["open_external", "open_url"]) {
	it(`${action} waits for host acknowledgement and shows rejection without persisting success`, async () => {
		vi.clearAllMocks();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const node = document.createElement("div");
		document.body.appendChild(node);
		const root = createRoot(node);
		let reject!: (error: Error) => void;
		host.open.mockReturnValueOnce(
			new Promise((_, fail) => {
				reject = fail;
			}),
		);
		try {
			await act(async () =>
				root.render(
					<TedixRenderer
						spec={{
							root: "link",
							state: { _utmParams: { source: "tedix" } },
							elements: {
								link: {
									type: "ActionButton",
									props: { label: "Open" },
									on: {
										press: { action, params: { url: "https://example.com" } },
									},
								},
							},
						}}
					/>,
				),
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
		} finally {
			await act(async () => root.unmount());
			node.remove();
			log.mockRestore();
		}
	});
}
for (const bound of [true, false]) {
	it(`comparison callbacks dispatch once with ${bound ? "bound actions" : "direct fallbacks"}`, async () => {
		vi.clearAllMocks();
		host.open.mockResolvedValue(undefined);
		host.followUp.mockResolvedValue(undefined);
		host.displayMode.mockResolvedValue(undefined);
		host.modal.mockResolvedValue(undefined);
		const node = document.createElement("div");
		document.body.appendChild(node);
		const root = createRoot(node);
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
		try {
			await act(async () =>
				root.render(
					<TedixRenderer
						spec={{
							root: "comparison",
							state: { _detailTemplate: "detail" },
							elements: {
								comparison: {
									type: "ComparisonLayout",
									props: { results: [item] },
									...(bound ? { on: bindings } : {}),
								},
							},
						}}
					/>,
				),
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
		} finally {
			await act(async () => root.unmount());
			node.remove();
		}
	});
}

it("renders complete Code Mode widget data rather than its model envelope", async () => {
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const draft = "Complete draft that survives model truncation";
	host.toolInfo = {
		isSuccess: true,
		output: { result: { __tedix_truncated: true } },
		responseMetadata: { "tedix/widgetData": { draft } },
	};
	try {
		await act(async () =>
			root.render(
				<TedixRenderer
					spec={{
						root: "draft",
						elements: {
							draft: {
								type: "DraftPreview",
								props: { body: { $state: "/draft" } },
							},
						},
					}}
				/>,
			),
		);
		expect(node.textContent).toContain(draft);
	} finally {
		host.toolInfo = { isSuccess: true };
		await act(async () => root.unmount());
		node.remove();
	}
});
