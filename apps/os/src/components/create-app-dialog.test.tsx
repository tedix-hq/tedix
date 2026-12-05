import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const api = vi.hoisted(() => ({
	blueprintsList: vi.fn(),
	blueprintsGet: vi.fn(),
	blueprintsGallery: vi.fn(),
	blueprintsGalleryStarter: vi.fn(),
	outputsList: vi.fn(),
	outputsGet: vi.fn(),
	resourcesList: vi.fn(),
	resourcesCreate: vi.fn(),
	resourcesRename: vi.fn(),
	gadgetsCreate: vi.fn(),
	gadgetsRevise: vi.fn(),
	gadgetsList: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			blueprints: {
				list: api.blueprintsList,
				get: api.blueprintsGet,
				gallery: api.blueprintsGallery,
				galleryStarter: api.blueprintsGalleryStarter,
			},
			outputs: { list: api.outputsList, get: api.outputsGet },
			resources: {
				list: api.resourcesList,
				create: api.resourcesCreate,
				rename: api.resourcesRename,
			},
			gadgets: {
				create: api.gadgetsCreate,
				revise: api.gadgetsRevise,
				list: api.gadgetsList,
			},
		},
	},
}));
import {
	appStarterFrom,
	CreateAppDialog,
	suggestedSheets,
} from "./create-app-dialog";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DASHBOARD_ID = "11111111-1111-4111-8111-111111111111";
const DIRECTORY_ID = "22222222-2222-4222-8222-222222222222";
const CONNECTED_ID = "33333333-3333-4333-8333-333333333333";
const SHEET_WITH_SLOT = "44444444-4444-4444-8444-444444444444";
const SHEET_WITHOUT_SLOT = "55555555-5555-4555-8555-555555555555";
const SHARED_ID = "88888888-8888-4888-8888-888888888888";
const FORK_SOURCE_ID = "99999999-9999-4999-8999-999999999999";
const WORKSPACE_TEMPLATE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const sheetRequirement = (slot: string, label: string) => ({
	slot,
	providerId: "tedix",
	tokenScope: "tenant",
	scopes: [],
	resourceType: "output",
	label,
});
const requirements = (resources: unknown[], connections: unknown[] = []) => ({
	version: 1,
	skills: [],
	connections,
	resources,
	policies: [],
	runtime: null,
	layout: null,
	outputs: [],
});
const blueprint = (id: string, name: string) => ({
	id,
	organizationId: "org",
	name,
	description: null,
	status: "published",
	currentRevisionId: `${id.slice(0, 8)}-0000-4000-8000-000000000000`,
	lineage: null,
	visibility: "org",
	createdByKind: "user",
	createdById: "user",
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-01T00:00:00.000Z",
});
const definitions: Record<string, unknown> = {
	[DIRECTORY_ID]: {
		gadgets: [
			{
				name: "Operations Directory",
				manifest: {
					capabilities: [],
					entry: "tedix:runtime/v1",
					description: "Shared status queue",
					resourceGrants: [{ slot: "items", operations: ["outputs.read"] }],
					config: { version: 1, settings: { slot: "items", title: "items" } },
				},
				files: { "client.tsx": "export {};" },
			},
		],
		requirements: requirements([sheetRequirement("items", "Queue sheet")]),
	},
	[DASHBOARD_ID]: {
		gadgets: [
			{
				name: "Declarative Dashboard",
				manifest: {
					capabilities: [],
					entry: "tedix:app/catalog",
					description: "Native metrics over workspace sheets",
					resourceGrants: [
						{ slot: "activity_sheet", operations: ["outputs.read"] },
						{ slot: "snapshots_sheet", operations: ["outputs.read"] },
					],
					config: {
						version: 1,
						dataSources: {
							activity: { slot: "activity_sheet" },
							snapshots: { slot: "snapshots_sheet" },
						},
					},
				},
			},
		],
		requirements: requirements([
			sheetRequirement("activity_sheet", "Activity sheet"),
			sheetRequirement("snapshots_sheet", "Daily totals sheet"),
		]),
	},
	// Needs a connected account, so it belongs to Templates, not this menu.
	[CONNECTED_ID]: {
		gadgets: [
			{ name: "Inbox", manifest: { capabilities: [], entry: "inbox" } },
		],
		requirements: requirements(
			[],
			[{ providerId: "gmail", tokenScope: "user", scopes: [] }],
		),
	},
};
const sheet = (id: string, title: string) => ({
	id,
	organizationId: "org",
	workspaceId: WORKSPACE_ID,
	kind: "sheet",
	title,
	status: "active",
});
const resource = (overrides: Record<string, unknown>) => ({
	id: crypto.randomUUID(),
	organizationId: "org",
	workspaceId: WORKSPACE_ID,
	providerId: "tedix",
	connectionScope: "tenant",
	personalOwnerUserId: null,
	connectionInstanceId: null,
	resourceType: "output",
	status: "active",
	updatedAt: "2026-12-01T00:00:00.000Z",
	...overrides,
});

const cleanups: Array<() => void> = [];
function renderDialog() {
	const onCreated = vi.fn();
	const onClose = vi.fn();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<CreateAppDialog
					workspaceId={WORKSPACE_ID}
					onCreated={onCreated}
					onClose={onClose}
				/>
			</QueryClientProvider>,
		),
	);
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
		client.clear();
	});
	return { onCreated, onClose };
}
async function flush() {
	await act(async () => {
		for (let i = 0; i < 8; i++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
const cardNames = () =>
	[...document.querySelectorAll('[role="dialog"] li[aria-label]')].map((node) =>
		node.getAttribute("aria-label"),
	);
async function choose(templateId: string, slot: string, option: string) {
	const trigger = document.getElementById(`new-app-${templateId}-${slot}`);
	if (!trigger) throw new Error(`Missing ${slot}`);
	await act(async () => trigger.click());
	await flush();
	const item = [
		...document.querySelectorAll<HTMLElement>('[role="option"]'),
	].find((node) => node.textContent === option);
	if (!item) throw new Error(`Missing option ${option}`);
	await act(async () => item.click());
	await flush();
}
async function add(name: string) {
	const button = document.querySelector<HTMLElement>(
		`[role="dialog"] button[aria-label="Add ${name}"]`,
	);
	if (!button) throw new Error(`Missing Add ${name}`);
	await act(async () => button.click());
	await flush();
}

beforeEach(() => {
	for (const mock of Object.values(api)) mock.mockReset();
	api.blueprintsList.mockResolvedValue({
		items: [
			blueprint(DIRECTORY_ID, "Operations Directory"),
			blueprint(DASHBOARD_ID, "Declarative Dashboard"),
			blueprint(CONNECTED_ID, "Inbox triage"),
		],
		truncated: false,
	});
	api.blueprintsGallery.mockResolvedValue({ items: [] });
	api.blueprintsGet.mockImplementation(
		async ({ blueprintId }: { blueprintId: string }) => ({
			blueprint: blueprint(
				blueprintId,
				blueprintId === DIRECTORY_ID
					? "Operations Directory"
					: blueprintId === DASHBOARD_ID
						? "Declarative Dashboard"
						: "Inbox triage",
			),
			currentRevision: { definition: definitions[blueprintId] },
		}),
	);
	api.outputsList.mockResolvedValue({
		items: [
			sheet(SHEET_WITH_SLOT, "Activity log"),
			sheet(SHEET_WITHOUT_SLOT, "Queue"),
		],
		truncated: false,
	});
	// Neither sheet has a starter's columns, so nothing is chosen beforehand.
	api.outputsGet.mockImplementation(
		async ({ outputId }: { outputId: string }) => ({
			output: { id: outputId },
			currentRevision: {
				content: { kind: "sheet", columns: ["Notes"], rows: [], workbook: {} },
			},
		}),
	);
	api.resourcesList.mockResolvedValue({
		items: [
			resource({
				slot: "sheet_44444444",
				providerResourceId: SHEET_WITH_SLOT,
				name: "Activity log",
			}),
			// A disconnected sheet still holds its slot name.
			resource({
				slot: "snapshots_sheet",
				providerResourceId: "66666666-6666-4666-8666-666666666666",
				name: "Old totals",
				status: "removed",
			}),
		],
		truncated: false,
	});
	const gadget = { id: "app-1", workspaceId: WORKSPACE_ID, name: "Metrics" };
	api.gadgetsCreate.mockResolvedValue({ gadget });
	api.gadgetsRevise.mockResolvedValue({
		gadget: { ...gadget, currentRevisionId: "revision-1" },
		revision: {},
	});
	api.resourcesCreate.mockImplementation(
		async ({ slot }: { slot: string }) => ({ resource: { slot } }),
	);
});
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

describe("appStarterFrom", () => {
	const single = (manifest: Record<string, unknown>) =>
		({
			gadgets: [{ name: "App", manifest: { capabilities: [], ...manifest } }],
			requirements: null,
		}) as never;

	it("keeps ordinary sheet apps and drops output editors and Work views", () => {
		for (const id of [DASHBOARD_ID, DIRECTORY_ID])
			expect(
				appStarterFrom(
					blueprint(id, "Template") as never,
					definitions[id] as never,
				),
			).not.toBeNull();
		expect(
			appStarterFrom(
				blueprint(SHARED_ID, "Sheet Analytics Dashboard") as never,
				single({
					entry: "tedix:runtime/v1",
					config: { settings: { slot: "rows" } },
				}),
			),
		).not.toBeNull();
		for (const manifest of [
			{
				entry: "tedix:runtime/v1",
				config: { settings: { editor: "document-v4" } },
			},
			{
				entry: "tedix:runtime/v1",
				config: { settings: { slot: "sheet", blueprintVersion: 35 } },
			},
			{
				entry: "tedix:runtime/v1",
				config: { settings: { slot: "presentation", blueprintVersion: 32 } },
			},
			{ entry: "tedix:app/sheet" },
			{ entry: "tedix:app/activity-feed", navigation: { board: true } },
			{ entry: "tedix:app/work", navigation: { work: "feed" } },
			{
				entry: "tedix:runtime/v1",
				config: { settings: { workView: "dashboard" } },
			},
		])
			expect(
				appStarterFrom(
					blueprint(SHARED_ID, "Built-in") as never,
					single(manifest),
				),
			).toBeNull();
	});
});

describe("CreateAppDialog", () => {
	it("offers only single-app sheet templates and binds each slot without taking another sheet's slot", async () => {
		const { onCreated, onClose } = renderDialog();
		await flush();
		expect(cardNames()).toEqual([
			"Declarative Dashboard",
			"Operations Directory",
		]);
		expect(document.body.textContent).not.toContain("Inbox triage");

		await choose(DASHBOARD_ID, "activity_sheet", "Activity log");
		await add("Declarative Dashboard");

		// The sheet already has a slot, so nothing new is connected for it.
		expect(api.resourcesCreate).not.toHaveBeenCalled();
		expect(api.gadgetsCreate.mock.calls[0]![0]).toMatchObject({
			workspaceId: WORKSPACE_ID,
			name: "Declarative Dashboard",
		});
		const revision = api.gadgetsRevise.mock.calls[0]![0];
		expect(revision).toMatchObject({ gadgetId: "app-1", expectedRevision: 0 });
		expect(revision.manifest.resourceGrants).toEqual([
			{ slot: "sheet_44444444", operations: ["outputs.read"] },
			{ slot: "snapshots_sheet_2", operations: ["outputs.read"] },
		]);
		expect(revision.manifest.config.dataSources).toEqual({
			activity: { slot: "sheet_44444444" },
			snapshots: { slot: "snapshots_sheet_2" },
		});
		expect(onCreated).toHaveBeenCalledWith(
			expect.objectContaining({ id: "app-1" }),
		);
		expect(onClose).toHaveBeenCalled();
	});

	it("connects a sheet under a free slot and keeps the runtime source", async () => {
		api.resourcesList.mockResolvedValue({
			items: [
				resource({
					slot: "items",
					providerResourceId: "77777777-7777-4777-8777-777777777777",
					name: "Another app's queue",
				}),
			],
			truncated: false,
		});
		renderDialog();
		await flush();
		await choose(DIRECTORY_ID, "items", "Queue");
		await add("Operations Directory");

		expect(api.resourcesCreate.mock.calls[0]![0]).toMatchObject({
			workspaceId: WORKSPACE_ID,
			slot: "items_2",
			selection: {
				providerId: "tedix",
				connectionScope: "tenant",
				resourceType: "output",
				providerResourceId: SHEET_WITHOUT_SLOT,
				name: "Queue",
			},
		});
		const revision = api.gadgetsRevise.mock.calls[0]![0];
		expect(revision.files).toEqual({ "client.tsx": "export {};" });
		// Only slot-named settings move; an ordinary value equal to a slot stays.
		expect(revision.manifest.config.settings).toEqual({
			slot: "items_2",
			title: "items",
		});
		expect(revision.manifest.resourceGrants).toEqual([
			{ slot: "items_2", operations: ["outputs.read"] },
		]);
		expect(api.gadgetsCreate.mock.calls[0]![0].name).toBe(
			"Operations Directory",
		);
	});
	it("adds shared gallery starters once, skipping templates this organization already has", async () => {
		api.blueprintsList.mockResolvedValue({
			items: [
				blueprint(DIRECTORY_ID, "Operations Directory"),
				{
					...blueprint(DASHBOARD_ID, "Declarative Dashboard"),
					lineage: {
						version: 1,
						truncated: false,
						chain: [{ blueprintId: FORK_SOURCE_ID }],
					},
				},
			],
			truncated: false,
		});
		const galleryItem = (id: string, name: string, gadgetCount = 1) => ({
			id,
			name,
			description: null,
			gadgetCount,
			previewApps: [],
			organizationName: "Tedix",
			publishedAt: "2026-12-01T00:00:00.000Z",
			featured: true,
		});
		api.blueprintsGallery.mockResolvedValue({
			items: [
				galleryItem(DIRECTORY_ID, "Operations Directory"),
				galleryItem(FORK_SOURCE_ID, "Declarative Dashboard"),
				galleryItem(WORKSPACE_TEMPLATE_ID, "Sales pod", 3),
				galleryItem(SHARED_ID, "Sheet Analytics Dashboard"),
			],
		});
		const sharedApp = {
			name: "Sheet Analytics",
			manifest: {
				capabilities: [],
				entry: "tedix:runtime/v1",
				description: "Charts over one sheet",
				resourceGrants: [{ slot: "rows", operations: ["outputs.read"] }],
				config: { version: 1, settings: { slot: "rows" } },
			},
			files: { "client.js": "export {};" },
		};
		api.blueprintsGalleryStarter.mockResolvedValue({
			starter: {
				...galleryItem(SHARED_ID, "Sheet Analytics Dashboard"),
				app: sharedApp,
				resources: [{ slot: "rows", label: "Data sheet" }],
			},
		});
		renderDialog();
		await flush();

		expect(api.blueprintsGalleryStarter).toHaveBeenCalledTimes(1);
		expect(api.blueprintsGalleryStarter.mock.calls[0]![0]).toEqual({
			blueprintId: SHARED_ID,
		});
		expect(cardNames()).toEqual([
			"Declarative Dashboard",
			"Operations Directory",
			"Sheet Analytics Dashboard",
		]);

		await choose(SHARED_ID, "rows", "Queue");
		await add("Sheet Analytics Dashboard");

		expect(api.resourcesCreate.mock.calls[0]![0]).toMatchObject({
			slot: "rows",
			selection: { providerResourceId: SHEET_WITHOUT_SLOT },
		});
		const revision = api.gadgetsRevise.mock.calls[0]![0];
		expect(revision.files).toEqual(sharedApp.files);
		expect(revision.manifest.entry).toBe("tedix:runtime/v1");
		expect(api.gadgetsCreate.mock.calls[0]![0].name).toBe("Sheet Analytics");
	});

	it("adds in one click, reading the sheet that has the starter's columns", async () => {
		api.blueprintsGet.mockImplementation(
			async ({ blueprintId }: { blueprintId: string }) => {
				const definition = structuredClone(definitions[blueprintId]) as {
					gadgets: Array<{ manifest: { config?: { settings?: object } } }>;
				};
				if (blueprintId === DIRECTORY_ID)
					definition.gadgets[0]!.manifest.config!.settings = {
						slot: "items",
						columns: { id: "ID", title: "Title", owner: "Owner" },
					};
				return {
					blueprint: blueprint(
						blueprintId,
						blueprintId === DIRECTORY_ID
							? "Operations Directory"
							: "Declarative Dashboard",
					),
					currentRevision: { definition },
				};
			},
		);
		api.blueprintsList.mockResolvedValue({
			items: [
				blueprint(DIRECTORY_ID, "Operations Directory"),
				blueprint(DASHBOARD_ID, "Declarative Dashboard"),
			],
			truncated: false,
		});
		api.outputsGet.mockImplementation(
			async ({ outputId }: { outputId: string }) => ({
				output: { id: outputId },
				currentRevision: {
					content: {
						kind: "sheet",
						columns:
							outputId === SHEET_WITHOUT_SLOT
								? ["ID", "Title", "Owner", "Priority"]
								: ["Notes"],
						rows: [],
						workbook: {},
					},
				},
			}),
		);
		renderDialog();
		await flush();
		await add("Operations Directory");

		expect(api.resourcesCreate.mock.calls[0]![0]).toMatchObject({
			slot: "items",
			selection: { providerResourceId: SHEET_WITHOUT_SLOT },
		});
	});
});

describe("suggestedSheets", () => {
	const column = (name: string) => ({ name, kind: "text" as const });
	it("gives each slot its best sheet once and skips a sheet with too few of the columns", () => {
		const columns = new Map([
			["activity", ["Date", "Channel", "Title", "Upvotes"].map(column)],
			["totals", ["Date", "Total score"].map(column)],
			["other", ["Region", "Owner", "Stage"].map(column)],
		]);
		const sheets = new Map([
			["a", new Set(["Date", "Channel", "Title", "Upvotes"])],
			["b", new Set(["Date", "Total score"])],
			["c", new Set(["Owner"])],
		]);
		expect([
			...suggestedSheets(
				[
					{ slot: "activity", label: "Activity" },
					{ slot: "totals", label: "Totals" },
					{ slot: "other", label: "Other" },
					{ slot: "unknown", label: "No known columns" },
				],
				columns,
				sheets,
			),
		]).toEqual([
			["activity", "a"],
			["totals", "b"],
		]);
	});
});
