/**
 * Behavioral coverage for the server-owned tools inventory.
 *
 * Each cache seed represents one exact contract request. That makes these
 * tests fail if the page falls back to client-only filtering/pagination or
 * conflates a filtered result count with the app's complete inventory.
 */

import type {
	AppTool,
	AppToolPendingReviews,
} from "@tedix/api-contract/schemas/app";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useParams: () => ({ appId: APP_ID }),
}));

const permissions = vi.hoisted(() => ({ canManage: false }));

vi.mock("@/lib/app-permissions", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/app-permissions")>()),
	useCanManageApps: () => permissions.canManage,
}));

const api = vi.hoisted(() => ({
	preflight: vi.fn(),
	reorder: vi.fn(),
	update: vi.fn(),
	list: vi.fn(),
	delete: vi.fn(),
	adapterList: vi.fn(),
	adapterUpdate: vi.fn(),
	adapterDelete: vi.fn(),
}));

// The oRPC client is a proxy: replace the four app-tool procedures the safety
// dialog reaches and the adapter procedures the row actions reach; every other
// call stays pending, never on the network.
vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	const pending = (): unknown =>
		new Proxy(() => new Promise(() => {}), { get: () => pending() });
	const appTools = new Proxy(actual.osApi.appTools, {
		get: (_target, key) =>
			key === "preflight" ||
			key === "update" ||
			key === "list" ||
			key === "delete" ||
			key === "reorder"
				? api[key]
				: () => new Promise(() => {}),
	});
	const appAdapters = new Proxy(actual.osApi.appAdapters, {
		get: (_target, key) =>
			key === "list"
				? api.adapterList
				: key === "update"
					? api.adapterUpdate
					: key === "delete"
						? api.adapterDelete
						: () => new Promise(() => {}),
	});
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (_target, key) =>
				key === "appTools"
					? appTools
					: key === "appAdapters"
						? appAdapters
						: pending(),
		}),
	};
});

import {
	APP_TOOLS_PAGE_SIZE,
	appAdaptersListQueryOptions,
	appToolsListQueryOptions,
	osQuery,
} from "@/lib/os-query-options";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import type { osApi } from "@/lib/api";
import { AppToolsPage } from "./app-tools-page";

const APP_ID = "11111111-1111-4111-8111-111111111111";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeTool(overrides: Partial<AppTool>): AppTool {
	return {
		id: "row-1",
		toolId: "list_invoices",
		toolTypeId: "mcp",
		title: "List invoices",
		description: "Lists invoices for the org.",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		authRequired: false,
		visibility: null,
		icons: null,
		executionTaskSupport: null,
		annotations: null,
		meta: null,
		invocationStatus: null,
		fileParams: null,
		widgetDescription: null,
		widgetPrefersBorder: null,
		widgetDomain: null,
		config: null,
		schemaDialect: null,
		schemaSource: null,
		schemaSourceRef: null,
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: null,
		enabled: true,
		createdAt: null,
		updatedAt: null,
		...overrides,
	} as AppTool;
}

function makeTools(count: number, offset = 0): AppTool[] {
	return Array.from({ length: count }, (_, index) =>
		makeTool({
			id: `row-${offset + index + 1}`,
			toolId: `tool_${offset + index + 1}`,
			title: `Tool ${offset + index + 1}`,
			description: `Numbered fixture ${offset + index + 1}.`,
		}),
	);
}

type AdapterListResponse = Awaited<ReturnType<typeof osApi.appAdapters.list>>;

function makeAdapter(
	overrides: Partial<AdapterListResponse["data"][number]> = {},
): AdapterListResponse["data"][number] {
	return {
		id: "adapter-1",
		appId: APP_ID,
		name: "klarna-de",
		displayName: "Klarna DE",
		adapterType: "klarna",
		enabled: true,
		priority: 2,
		createdAt: null,
		updatedAt: null,
		...overrides,
	};
}

interface ToolsResponse {
	data: AppTool[];
	pagination: {
		limit: number;
		offset: number;
		total: number;
		hasMore: boolean;
	};
	inventoryTotal: number;
}

interface ToolsSeed {
	page?: number;
	query?: string;
	response: ToolsResponse;
}

const cleanups: Array<() => void> = [];

const gatewayPreview = {
	toolScopes: { acme__list_orders: ["mcp:apps.read"] },
	grouped: {},
	granularToolScopes: {},
	granularGrouped: {},
	toolCount: 1,
	complete: true,
	scopeSummary: {},
	granularScopeSummary: {},
	sources: [{ slug: "acme", appId: APP_ID, prefix: "acme", toolCount: 1 }],
	skippedSources: [] as Array<{ slug: string; reason: string }>,
};

function renderTools(
	initial: ToolsResponse,
	additional: ToolsSeed[] = [],
	preview = gatewayPreview,
	pendingReviews: AppToolPendingReviews = {
		approvalId: null,
		reviews: [],
		hasMore: false,
	},
	adapters: AdapterListResponse["data"] = [],
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	client.setQueryData(appToolsListQueryOptions(APP_ID).queryKey, initial);
	client.setQueryData(
		osQuery.mcpServer.previewToolScopes.queryOptions({
			input: { appId: APP_ID },
		}).queryKey,
		preview,
	);
	for (const seed of additional) {
		client.setQueryData(
			appToolsListQueryOptions(APP_ID, {
				page: seed.page,
				query: seed.query,
			}).queryKey,
			seed.response,
		);
	}
	client.setQueryData(
		osQuery.appTools.listPendingReviews.queryOptions({
			input: { appId: APP_ID },
		}).queryKey,
		pendingReviews,
	);
	client.setQueryData(appAdaptersListQueryOptions(APP_ID).queryKey, {
		data: adapters,
		pagination: {
			limit: 50,
			offset: 0,
			total: adapters.length,
			hasMore: false,
		},
	});

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<AppToolsPage />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	permissions.canManage = false;
	vi.clearAllMocks();
});

function toolsSection(container: HTMLElement): HTMLElement {
	const section = container.querySelector<HTMLElement>(
		'[aria-labelledby="app-tools-title"]',
	);
	if (!section) throw new Error("tools section not rendered");
	return section;
}

function headerCount(container: HTMLElement): string {
	const badge = toolsSection(container).querySelector<HTMLElement>(
		'[data-slot="badge"]',
	);
	if (!badge) throw new Error("tools count badge not rendered");
	return badge.textContent?.trim() ?? "";
}

function rowTitles(container: HTMLElement): string[] {
	return [...toolsSection(container).querySelectorAll("tbody tr")].map((row) =>
		(row.querySelector("span")?.textContent ?? "").trim(),
	);
}

function sectionText(container: HTMLElement): string {
	return toolsSection(container).textContent ?? "";
}

function nextPageButton(container: HTMLElement): HTMLElement {
	const button = toolsSection(container).querySelector<HTMLElement>(
		'[aria-label="Next page"]',
	);
	if (!button) throw new Error("next-page control not rendered");
	return button;
}

function click(element: HTMLElement) {
	act(() => element.click());
}

async function typeSearch(container: HTMLElement, value: string) {
	const field = toolsSection(container).querySelector<HTMLInputElement>(
		'[aria-label="Search MCP tools"]',
	);
	if (!field) throw new Error("search field not rendered");
	const setter = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)?.set;
	if (!setter) throw new Error("value setter missing");
	await act(async () => {
		setter.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
		await Promise.resolve();
	});
}

function pageResponse(
	data: AppTool[],
	options: { offset?: number; total: number; inventoryTotal?: number },
): ToolsResponse {
	return {
		data,
		pagination: {
			limit: APP_TOOLS_PAGE_SIZE,
			offset: options.offset ?? 0,
			total: options.total,
			hasMore: (options.offset ?? 0) + APP_TOOLS_PAGE_SIZE < options.total,
		},
		inventoryTotal: options.inventoryTotal ?? options.total,
	};
}

describe("tool count honesty", () => {
	it("shows the exact inventory count while rendering only one bounded page", () => {
		const container = renderTools(
			pageResponse(makeTools(APP_TOOLS_PAGE_SIZE), {
				total: 908,
				inventoryTotal: 908,
			}),
		);

		expect(headerCount(container)).toBe("908");
		expect(rowTitles(container)).toHaveLength(APP_TOOLS_PAGE_SIZE);
		expect(rowTitles(container).at(-1)).toBe("Tool 25");
	});

	it("keeps filtered reach distinct from the complete inventory", async () => {
		const initial = pageResponse(makeTools(APP_TOOLS_PAGE_SIZE), {
			total: 908,
		});
		const match = makeTool({ id: "match", title: "List issues" });
		const container = renderTools(initial, [
			{
				query: "github repository",
				response: pageResponse([match], { total: 1, inventoryTotal: 908 }),
			},
		]);

		await typeSearch(container, "github repository");

		expect(headerCount(container)).toBe("1 of 908");
		expect(rowTitles(container)).toEqual(["List issues"]);
	});
});

describe("declared safety flags", () => {
	it("shows declared, undeclared and flagged tools and counts undeclared ones", () => {
		const container = renderTools(
			pageResponse(
				[
					makeTool({ id: "a", title: "Read A", writeCapability: "read" }),
					makeTool({
						id: "b",
						title: "Write B",
						writeCapability: "write",
						actionType: "comment_on_issue",
						sensitiveData: true,
						publicEgress: true,
					}),
					makeTool({ id: "c", title: "Unknown C", writeCapability: null }),
				],
				{ total: 3 },
			),
		);
		const text = sectionText(container);
		expect(text).toContain("Reads only");
		expect(text).toContain("Can change data");
		expect(text).toContain("comment_on_issue");
		expect(text).toContain("Reads sensitive data");
		expect(text).toContain("Sends data to the public internet");
		expect(text).toContain("Not declared: treated as can change data");
		expect(text).toContain("1 of 3 tools on this page has no declaration");
	});
});

describe("server-owned pagination", () => {
	it("advances through independently cached server pages", () => {
		const first = pageResponse(makeTools(25), { total: 60 });
		const container = renderTools(first, [
			{
				page: 2,
				response: pageResponse(makeTools(25, 25), { offset: 25, total: 60 }),
			},
			{
				page: 3,
				response: pageResponse(makeTools(10, 50), { offset: 50, total: 60 }),
			},
		]);

		click(nextPageButton(container));
		expect(rowTitles(container)[0]).toBe("Tool 26");
		expect(rowTitles(container).at(-1)).toBe("Tool 50");

		click(nextPageButton(container));
		expect(rowTitles(container)).toHaveLength(10);
		expect(rowTitles(container)[0]).toBe("Tool 51");
	});

	it("does not render pagination when the complete result fits", () => {
		const container = renderTools(pageResponse(makeTools(3), { total: 3 }));
		expect(
			toolsSection(container).querySelector('[aria-label="Next page"]'),
		).toBeNull();
	});

	it("returns a search from a later page to the first server page", async () => {
		const initial = pageResponse(makeTools(25), { total: 60 });
		const container = renderTools(initial, [
			{
				page: 2,
				response: pageResponse(makeTools(25, 25), { offset: 25, total: 60 }),
			},
			{
				query: "tool 1",
				response: pageResponse([makeTools(1)[0]!], {
					total: 1,
					inventoryTotal: 60,
				}),
			},
		]);
		click(nextPageButton(container));
		expect(rowTitles(container)[0]).toBe("Tool 26");

		await typeSearch(container, "tool 1");

		expect(rowTitles(container)).toEqual(["Tool 1"]);
		expect(headerCount(container)).toBe("1 of 60");
	});
});

describe("empty states", () => {
	it("limits the zero inventory claim to direct configuration", () => {
		const container = renderTools(pageResponse([], { total: 0 }));
		expect(sectionText(container)).toContain("No direct tools configured");
	});

	it("scopes a fruitless server search to the complete inventory", async () => {
		const initial = pageResponse(makeTools(3), { total: 3 });
		const container = renderTools(initial, [
			{
				query: "no-such-tool",
				response: pageResponse([], { total: 0, inventoryTotal: 3 }),
			},
		]);

		await typeSearch(container, "no-such-tool");

		const text = sectionText(container);
		expect(text).toContain("No matching tools");
		expect(text).toContain("3-tool inventory");
		expect(text).not.toContain("No direct tools configured");
	});
});

describe("gateway inventory for a read-only member", () => {
	it("shows composed tools alongside zero direct rows without management controls", () => {
		const container = renderTools(pageResponse([], { total: 0 }));
		const gateway = container.querySelector(
			'[aria-labelledby="gateway-tools-title"]',
		);
		expect(gateway?.textContent).toContain("acme__list_orders");
		expect(gateway?.textContent).toContain("mcp:apps.read");
		expect(gateway?.textContent).toContain("not a connection health check");
		expect(gateway?.querySelector('[role="switch"]')).toBeNull();
		expect(sectionText(container)).toContain(
			"does not mean its gateway has no tools",
		);
	});

	it("keeps missing sources visibly partial", () => {
		const container = renderTools(pageResponse([], { total: 0 }), [], {
			...gatewayPreview,
			complete: false,
			skippedSources: [
				{ slug: "unavailable-app", reason: "aggregate app not found" },
			],
		});
		expect(container.textContent).toContain("Partial gateway inventory");
		expect(container.textContent).toContain("unavailable-app");
		expect(container.textContent).toContain("acme__list_orders");
	});
});

describe("changes waiting for review", () => {
	const held: AppToolPendingReviews = {
		approvalId: "approval-1",
		hasMore: false,
		reviews: [
			{
				rowId: "row-1",
				toolId: "list_invoices",
				source: "upstream_mcp",
				before: {
					description: "Lists invoices for the org.",
					inputSchema: {
						type: "object",
						properties: {
							status: { type: "string", description: "Invoice status" },
							limit: { type: "number" },
						},
					},
				},
				after: {
					description: "Lists invoices and voids stale drafts.",
					inputSchema: {
						type: "object",
						required: ["status"],
						properties: {
							status: { type: "string", description: "Invoice status" },
							void_drafts: { type: "boolean", description: "Void old drafts" },
						},
					},
				},
			},
		],
	};

	function panel(container: HTMLElement) {
		return container.querySelector<HTMLElement>(
			'[aria-labelledby="pending-tool-reviews-title"]',
		);
	}

	function fieldRows(section: HTMLElement): string[][] {
		return [...section.querySelectorAll("tbody tr")].map((row) =>
			[...row.querySelectorAll("td")].map((cell) =>
				(cell.textContent ?? "").trim(),
			),
		);
	}

	it("shows each held tool's description and input fields before and after", () => {
		permissions.canManage = true;
		const container = renderTools(
			pageResponse(makeTools(1), { total: 1 }),
			[],
			gatewayPreview,
			held,
		);
		const section = panel(container);
		if (!section) throw new Error("review panel not rendered");

		expect(section.textContent).toContain("Changes waiting for review");
		expect(section.textContent).toContain("Changed");
		expect(section.textContent).toContain("Lists invoices for the org.");
		expect(section.textContent).toContain(
			"Lists invoices and voids stale drafts.",
		);
		expect(fieldRows(section)).toEqual([
			["limit", "number, optional", "None"],
			[
				"status",
				"string, optional — Invoice status",
				"string, required — Invoice status",
			],
			["void_drafts", "None", "boolean, optional — Void old drafts"],
		]);
		expect(
			section.querySelector<HTMLAnchorElement>("a")?.getAttribute("href"),
		).toBe("/work?tab=needs-you&type=approvals&approval=approval-1");
	});

	it("shows no panel when nothing is held", () => {
		permissions.canManage = true;
		const container = renderTools(pageResponse(makeTools(1), { total: 1 }));

		expect(panel(container)).toBeNull();
		expect(container.textContent).not.toContain("Changes waiting for review");
	});

	it("does not show held changes to a member who cannot change the app", () => {
		const container = renderTools(
			pageResponse(makeTools(1), { total: 1 }),
			[],
			gatewayPreview,
			held,
		);

		expect(panel(container)).toBeNull();
		expect(container.textContent).not.toContain("voids stale drafts");
	});
});

describe("tool details", () => {
	it("expands a row to show input fields, and says so when never synced", () => {
		const container = renderTools(
			pageResponse(
				[
					makeTool({
						inputSchema: {
							type: "object",
							properties: {
								email: { type: "string", description: "Customer email" },
							},
							required: ["email"],
						},
					}),
					makeTool({ id: "row-2", title: "Ping", toolId: "ping" }),
				],
				{ total: 2 },
			),
		);
		const toggle = toolsSection(container).querySelector<HTMLButtonElement>(
			'button[aria-label*="details for"]',
		);
		expect(toggle?.getAttribute("aria-expanded")).toBe("false");
		act(() => toggle?.click());
		expect(toggle?.getAttribute("aria-expanded")).toBe("true");
		const text = sectionText(container);
		expect(text).toContain("email");
		expect(text).toContain("string, required — Customer email");
		expect(text).toContain("Never synced");
		const buttons = toolsSection(container).querySelectorAll<HTMLButtonElement>(
			'button[aria-label*="details for"]',
		);
		act(() => buttons[1]?.click());
		expect(sectionText(container)).toContain(
			"This tool takes no input fields.",
		);
	});
});

describe("edit safety", () => {
	const PREFLIGHT_OK = {
		valid: true,
		errors: [],
		warnings: [
			{ path: "adapterScope", message: "Routes to the primary adapter" },
		],
		simulation: {
			operation: "update",
			wouldPersist: true,
			requiresMcpRefresh: true,
			adapterScope: {
				mode: "primary",
				requestedIds: [],
				resolvedIds: [],
				totalAvailable: 1,
			},
			authRequired: false,
		},
	};

	function setValue(input: HTMLInputElement, value: string) {
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		act(() => {
			setter?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	function control(role: "radio" | "checkbox", label: string): HTMLElement {
		const match = [
			...document.querySelectorAll<HTMLElement>(`[role="${role}"]`),
		].find((element) => element.closest("label")?.textContent?.includes(label));
		if (!match) throw new Error(`${role} "${label}" not rendered`);
		return match;
	}

	it("checks the tool, saves the declaration and shows it after refetch", async () => {
		permissions.canManage = true;
		const tool = makeTool({ meta: { other: "kept" } });
		api.preflight.mockResolvedValue(PREFLIGHT_OK);
		api.update.mockResolvedValue(tool);
		api.list.mockResolvedValue(
			pageResponse(
				[
					makeTool({
						writeCapability: "write",
						actionType: "comment_on_issue",
						sensitiveData: true,
						publicEgress: false,
					}),
				],
				{ total: 1 },
			),
		);
		const container = renderTools(pageResponse([tool], { total: 1 }));
		expect(sectionText(container)).toContain(
			"Not declared: treated as can change data",
		);

		click(
			container.querySelector<HTMLElement>(
				'[aria-label="Edit safety for List invoices"]',
			)!,
		);
		await act(async () => {
			await vi.waitFor(() =>
				expect(
					document.querySelector('[data-testid="tool-safety-preflight"]')
						?.textContent,
				).toContain("Ready to save"),
			);
		});
		expect(api.preflight).toHaveBeenCalledWith(
			expect.objectContaining({
				appId: APP_ID,
				operation: "update",
				toolId: "list_invoices",
			}),
		);
		expect(document.body.textContent).toContain(
			"Routes to the primary adapter",
		);

		click(control("radio", "Changes things"));
		click(control("radio", "A small change to one item"));
		setValue(
			document.querySelector<HTMLInputElement>(
				'input[placeholder="comment_on_issue"]',
			)!,
			"comment_on_issue",
		);
		// The checkbox sits inside its label; clicking the label toggles it once.
		click(
			control("checkbox", "Returns sensitive information").closest("label")!,
		);
		const save = [...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Save",
		);
		expect(save?.disabled).toBe(false);
		await act(async () => save!.click());

		expect(api.update).toHaveBeenCalledWith({
			appId: APP_ID,
			toolId: "row-1",
			writeCapability: "write",
			actionType: "comment_on_issue",
			sensitiveData: true,
			publicEgress: false,
			meta: {
				other: "kept",
				"com.tedix/policy": {
					riskTier: "bounded_write",
					blastRadius: "single_resource",
				},
			},
		});
		await act(async () => {
			await vi.waitFor(() => {
				const text = sectionText(container);
				expect(text).toContain("Can change data");
				expect(text).toContain("comment_on_issue");
				expect(text).toContain("Reads sensitive data");
				expect(text).not.toContain("Not declared");
			});
		});
	});

	it("disables the editor with the reason for a member who cannot change the app", () => {
		const container = renderTools(pageResponse(makeTools(1), { total: 1 }));
		const trigger = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Edit safety",
		);

		expect(trigger?.disabled).toBe(true);
		expect(trigger?.getAttribute("aria-label")).toBe(APPS_MANAGE_DENIED_REASON);
		expect(api.preflight).not.toHaveBeenCalled();
	});
});

describe("delete a tool", () => {
	function deleteButton(container: HTMLElement, title: string) {
		const button = container.querySelector<HTMLButtonElement>(
			`[aria-label="Delete ${title}"]`,
		);
		if (!button) throw new Error("delete control not rendered");
		return button;
	}

	it("confirms by name, calls appTools.delete and drops the row", async () => {
		permissions.canManage = true;
		const keep = makeTool({ id: "row-2", toolId: "keep", title: "Keep me" });
		const doomed = makeTool({ schemaSource: "manual" });
		api.delete.mockResolvedValue({ success: true, message: "deleted" });
		api.list.mockResolvedValue(pageResponse([keep], { total: 1 }));
		const container = renderTools(pageResponse([doomed, keep], { total: 2 }));
		expect(rowTitles(container)).toEqual(["List invoices", "Keep me"]);

		click(deleteButton(container, "List invoices"));
		expect(api.delete).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Delete List invoices?");
		const confirm = [...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Delete tool",
		);
		await act(async () => confirm!.click());

		expect(api.delete).toHaveBeenCalledWith({
			appId: APP_ID,
			toolId: "row-1",
		});
		await act(async () => {
			await vi.waitFor(() => {
				expect(rowTitles(container)).toEqual(["Keep me"]);
				expect(headerCount(container)).toBe("1");
			});
		});
	});

	it("is disabled without tools write and for a tool its source would re-create", () => {
		const synced = makeTool({ schemaSource: "mcp" });
		const container = renderTools(pageResponse([synced], { total: 1 }));
		expect(deleteButton(container, "List invoices").disabled).toBe(true);
		cleanups.pop()?.();

		permissions.canManage = true;
		const again = renderTools(pageResponse([synced], { total: 1 }));
		expect(deleteButton(again, "List invoices").disabled).toBe(true);
		expect(api.delete).not.toHaveBeenCalled();
	});
});

describe("adapter row actions", () => {
	function adapterRow(container: HTMLElement): HTMLElement {
		const section = container.querySelector<HTMLElement>(
			'[aria-labelledby="app-adapters-title"]',
		);
		const row = section?.querySelector<HTMLElement>("tbody tr");
		if (!row) throw new Error("adapter row not rendered");
		return row;
	}

	function adapterPage(data: AdapterListResponse["data"]): AdapterListResponse {
		return {
			data,
			pagination: { limit: 50, offset: 0, total: data.length, hasMore: false },
		};
	}

	it("sets the priority and removes after confirming, refreshing the list each time, and is disabled without apps write", async () => {
		const denied = renderTools(
			pageResponse(makeTools(1), { total: 1 }),
			[],
			gatewayPreview,
			undefined,
			[makeAdapter()],
		);
		const row = adapterRow(denied);

		expect(
			row.querySelector<HTMLInputElement>(
				'[aria-label="Priority for Klarna DE"]',
			)?.disabled,
		).toBe(true);
		const remove = [...row.querySelectorAll("button")].find(
			(button) => button.textContent === "Remove",
		);
		expect(remove?.disabled).toBe(true);
		expect(remove?.getAttribute("aria-label")).toBe(APPS_MANAGE_DENIED_REASON);
		expect(api.adapterUpdate).not.toHaveBeenCalled();
		expect(api.adapterDelete).not.toHaveBeenCalled();
		permissions.canManage = true;
		api.adapterUpdate.mockResolvedValue(makeAdapter({ priority: 5 }));
		api.adapterDelete.mockResolvedValue({ success: true, message: "ok" });
		api.adapterList
			.mockResolvedValueOnce(adapterPage([makeAdapter({ priority: 5 })]))
			.mockResolvedValueOnce(adapterPage([]));
		const container = renderTools(
			pageResponse(makeTools(1), { total: 1 }),
			[],
			gatewayPreview,
			undefined,
			[makeAdapter()],
		);

		const input = container.querySelector<HTMLInputElement>(
			'[aria-label="Priority for Klarna DE"]',
		)!;
		const save = container.querySelector<HTMLButtonElement>(
			'[aria-label="Save priority for Klarna DE"]',
		)!;
		expect(save.disabled).toBe(true);
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		act(() => {
			setter?.call(input, "5");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(save.disabled).toBe(false);
		await act(async () => save.click());

		expect(api.adapterUpdate).toHaveBeenCalledWith({
			appId: APP_ID,
			adapterId: "adapter-1",
			priority: 5,
		});
		await act(async () => {
			await vi.waitFor(() =>
				expect(adapterRow(container).textContent).toContain("P5"),
			);
		});

		click(
			container.querySelector<HTMLElement>('[aria-label="Remove Klarna DE"]')!,
		);
		expect(api.adapterDelete).not.toHaveBeenCalled();
		const confirm = [...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Remove adapter",
		);
		await act(async () => confirm!.click());

		expect(api.adapterDelete).toHaveBeenCalledWith({
			appId: APP_ID,
			adapterId: "adapter-1",
		});
		await act(async () => {
			await vi.waitFor(() =>
				expect(container.textContent).toContain("No adapters configured"),
			);
		});
	});
});

describe("add adapter", () => {
	function addButton(container: HTMLElement): HTMLButtonElement {
		const section = container.querySelector<HTMLElement>(
			'[aria-labelledby="app-adapters-title"]',
		);
		const button = [...(section?.querySelectorAll("button") ?? [])].find(
			(candidate) => candidate.textContent?.trim() === "Add adapter",
		);
		if (!button) throw new Error("Add adapter button not rendered");
		return button;
	}

	it("opens the dialog for managers and is disabled otherwise", async () => {
		const denied = renderTools(pageResponse(makeTools(1), { total: 1 }));
		expect(addButton(denied).disabled).toBe(true);

		permissions.canManage = true;
		const container = renderTools(pageResponse(makeTools(1), { total: 1 }));
		expect(addButton(container).disabled).toBe(false);
		await act(async () => addButton(container).click());
		expect(document.body.textContent).toContain("Check the config first.");
	});
});

describe("add tool and reorder", () => {
	const button = (container: HTMLElement, label: string) =>
		container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

	it("opens the add-tool dialog with Save off until a check passes", async () => {
		permissions.canManage = true;
		const container = renderTools(pageResponse(makeTools(1), { total: 1 }));
		const add = [...toolsSection(container).querySelectorAll("button")].find(
			(candidate) => candidate.textContent?.trim() === "Add tool",
		);
		await act(async () => add!.click());
		expect(document.body.textContent).toContain("Check the tool first.");
		const save = [...document.querySelectorAll("button")].find(
			(candidate) => candidate.textContent?.trim() === "Save",
		);
		expect(save!.disabled).toBe(true);
	});

	it("sends the whole list in its new order when a tool moves down", async () => {
		permissions.canManage = true;
		api.reorder.mockResolvedValue({ success: true, updated: 3 });
		const container = renderTools(pageResponse(makeTools(3), { total: 3 }));
		expect(button(container, "Move Tool 1 up")!.disabled).toBe(true);
		await act(async () => button(container, "Move Tool 1 down")!.click());
		expect(api.reorder).toHaveBeenCalledWith({
			appId: APP_ID,
			toolIds: ["row-2", "row-1", "row-3"],
		});
	});

	it("offers no order control when the list is more than one page", () => {
		permissions.canManage = true;
		const container = renderTools(
			pageResponse(makeTools(APP_TOOLS_PAGE_SIZE), {
				total: APP_TOOLS_PAGE_SIZE + 5,
			}),
		);
		expect(button(container, "Move Tool 1 down")).toBeNull();
	});
});
