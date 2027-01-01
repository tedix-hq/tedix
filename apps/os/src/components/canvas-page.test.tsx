import { workspacePreferencesQueryOptions } from "@/lib/query-options/workspaces";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { APP_RUNTIME_ENTRY } from "@tedix/api-contract/schemas/os-app-runtime";
import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutput,
	OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { act, useContext, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const osWorkspacesApi = vi.hoisted(() => ({
	workspaces: {
		list: vi.fn(),
		get: vi.fn(),
		create: vi.fn(),
		update: vi.fn(),
		archive: vi.fn(),
		personal: vi.fn(),
		previewBlueprintUpgrade: vi.fn(),
		decideBlueprintUpgrade: vi.fn(),
	},
	blueprints: { get: vi.fn() },
	workspacePreferences: {
		list: vi.fn(),
		setFavorite: vi.fn(),
		touch: vi.fn(),
	},
	gadgets: {
		list: vi.fn(),
		get: vi.fn(),
		revise: vi.fn(),
		getCode: vi.fn(),
		installOutputEditor: vi.fn(),
	},
	outputs: {
		list: vi.fn(),
		library: vi.fn(),
		get: vi.fn(),
		history: vi.fn(),
		revise: vi.fn(),
		rename: vi.fn(),
		archive: vi.fn(),
		restore: vi.fn(),
	},
	resources: {
		list: vi.fn(),
		create: vi.fn(),
		remove: vi.fn(),
		getFile: vi.fn(),
	},
	schedules: { list: vi.fn() },
	collaboration: {
		previewBlueprintAppUpdate: vi.fn(),
		createBlueprintAppUpdate: vi.fn(),
		list: vi.fn(),
		accept: vi.fn(),
		reject: vi.fn(),
		merge: vi.fn(),
	},
}));

const osComputeApi = vi.hoisted(() => ({
	posture: vi.fn(),
}));

const appRevisions = vi.hoisted(() => vi.fn());
const getContext = vi.hoisted(() =>
	vi.fn(async () => ({
		authority: { role: "member", permissions: ["os:read", "os:author"] },
	})),
);

const osSharesApi = vi.hoisted(() => ({
	shares: {
		list: vi.fn(),
		create: vi.fn(),
		previewRevoke: vi.fn(),
		revoke: vi.fn(),
	},
}));

const kernelRuntimeApi = vi.hoisted(() => ({
	listConversations: vi.fn(),
}));

const webPushApi = vi.hoisted(() => ({
	getStatus: vi.fn(),
	setPreferences: vi.fn(),
}));

const routing = vi.hoisted(() => ({
	navigate: vi.fn(),
	search: {} as {
		conversation?: string;
		workpiece?: string;
		workpieces?: string;
		view?: CanvasWorkpieceMode;
		pane?: CanvasMobilePane;
		focus?: true;
		page?: number;
	},
}));

vi.mock("@/router", () => ({
	osRouter: { matchRoute: () => ({}), navigate: routing.navigate },
}));

const collab = vi.hoisted(() => ({
	useCollabDoc: vi.fn(),
}));

const replaceWithCanonical = vi.hoisted(() => vi.fn());

const organization = vi.hoisted(() => ({
	logoUrl: "https://images.example.test/org.png" as string | null,
	name: "Example",
}));
vi.mock("@/components/os-organization-identity", () => ({
	useOsWorkspaceDirectory: () => ({ current: { org: organization } }),
}));

vi.mock("@/lib/api", () => ({
	osAppRuntimeCall: vi.fn(),
	osApi: {
		osAppRuntime: {
			revisions: appRevisions,
			listTriggers: vi.fn(async () => ({ items: [] })),
			// App cards ask whether the app's browser code has failed.
			clientErrorStatus: vi.fn(async () => ({
				revision: null,
				failingSinceRevision: null,
			})),
			// The Data tab of a runtime app lists its server storage.
			listStorage: vi.fn(async () => ({ items: [], nextAfter: null })),
		},
		osWorkspaces: osWorkspacesApi,
		osCompute: osComputeApi,
		osShares: osSharesApi,
		kernelRuntime: kernelRuntimeApi,
		webPush: webPushApi,
		workspaceUnread: {
			summary: vi.fn(async () => ({ total: 0, workspaces: [] })),
			list: vi.fn(async () => ({ total: 0, groups: [] })),
			workspace: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
				workspaceId,
				chat: 0,
				files: 0,
				total: 0,
				fileIds: [],
				notifyingConversationIds: [],
				conversations: [],
			})),
			markRead: vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
				workspaceId,
				chat: 0,
				files: 0,
				total: 0,
				fileIds: [],
				notifyingConversationIds: [],
				conversations: [],
			})),
			markAllRead: vi.fn(async () => ({ ok: true })),
		},
		// The chat asks for the person's role, to disable itself for view-only access.
		osCollaborators: {
			access: vi.fn(async () => ({ role: "build" })),
			open: vi.fn(async () => ({ role: "build", isOwner: false })),
		},
		// The Data tab lists what an app saved.
		osGadgetState: {
			list: vi.fn(async () => ({ items: [], nextAfter: null })),
		},
		// Connected source cards read app logos from the provider catalog.
		connections: { listProviders: vi.fn(async () => ({ data: [] })) },
		userSettings: { getContext },
	},
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => routing.navigate,
	useSearch: () => routing.search,
}));

vi.mock("@/components/app-runtime-panel", () => ({
	AppRuntimePreview: ({ gadget }: { gadget: OsGadget }) => {
		const { openEditor } = useContext(ChatOutputLinkContext);
		return (
			<div data-app-runtime-preview>
				{gadget.name === "Uploaded file preview" && (
					<button type="button" onClick={() => openEditor?.(COPY_EDITOR_ID)}>
						Open editable copy
					</button>
				)}
			</div>
		);
	},
}));
vi.mock("@/lib/use-collab-doc", () => ({
	useCollabDoc: collab.useCollabDoc,
}));

// The chat beside a file loads once the file has arrived; these files have none.
vi.mock("@/lib/after-file-arrived", () => ({
	afterFileArrived: () => Promise.resolve(),
	reportFileArrived: () => undefined,
}));
vi.mock("@/components/canvas-editor", () => ({
	CanvasCodeEditor: () => null,
}));

vi.mock("@/components/canvas-gadget-executions", () => ({
	CanvasGadgetExecutions: () => null,
}));
vi.mock("@/components/approval-notifications", () => ({
	ApprovalNotifications: () => null,
}));

vi.mock("@/components/widget-frame", () => ({
	WidgetFrame: () => null,
}));

const chatBrowser = vi.hoisted(() => ({ live: false }));

vi.mock("@/components/workspace-chat", () => ({
	WorkspaceChat: () => {
		const outputLinks = useContext(ChatOutputLinkContext);
		if (chatBrowser.live)
			return (
				<BrowserViewApp view={{ url: "about:blank", host: "example.test" }} />
			);
		return (
			<>
				<DesktopBrowserMini conversationId="chat-1" />
				<button
					type="button"
					onClick={() => outputLinks?.openOutput?.(OUTPUT_ID)}
				>
					Open report from chat
				</button>
			</>
		);
	},
}));

vi.mock("@/components/stored-accounts", () => ({
	StoredAccounts: () => null,
}));

vi.mock("@/components/workspace-resources-panel", () => ({
	WorkspaceResourcesPanel: () => null,
}));

vi.mock("@/components/workspace-work-panel", () => ({
	WorkspaceWorkPanel: () => null,
}));

vi.mock("@/components/output-export-buttons", () => ({
	OutputExportButtons: () => null,
}));

vi.mock("@/components/os-command-palette", () => ({
	OsCommandPalette: ({ open }: { open: boolean }) =>
		open ? (
			<div aria-label="Quick search" role="dialog">
				<input
					aria-label="Search OS pages and resources"
					ref={(node) => node?.focus()}
				/>
			</div>
		) : null,
}));

import "@/components/canvas-doc-panel";

import { BrowserViewApp } from "./browser-view-app";
import { CanvasPage } from "./canvas-page";
import { DesktopBrowserMini, personTabFloats } from "./desktop-browser-mini";
import { CanvasResourceSourcesSection } from "./canvas-resource-sources-section";
import { ChatOutputLinkContext } from "./chat-markdown-links";
import {
	OsTopbarActionsTargetContext,
	OsTopbarBreadcrumbsTargetContext,
} from "./os-topbar-actions-context";
import type {
	CanvasMobilePane,
	CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import { type CodeChange, diffFiles } from "@/collab/ot/code-change";
import type { OtEditSession } from "@/collab/ot/edit-session";
import { COLLAB_DOC_PATH } from "@/collab/protocol";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GADGET_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const COPY_EDITOR_ID = "b042c6cd-58dc-4b60-bcc5-04b28f1589da";
const GADGET_REVISION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OUTPUT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OUTPUT_REVISION_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function workspaceFixture(overrides: Partial<OsWorkspace> = {}): OsWorkspace {
	return {
		id: WORKSPACE_ID,
		organizationId: "org-1",
		name: "Ops room",
		description: null,
		status: "active",
		sourceBlueprintId: null,
		sourceBlueprintRevisionId: null,
		sourceBlueprintRevisionNumber: null,
		instantiationPreflight: null,
		rollbackReference: null,
		blueprintDecision: null,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-08-01T10:00:00.000Z",
		updatedAt: "2026-08-12T10:00:00.000Z",
		visibility: "org",
		ownerUserId: null,
		...overrides,
	};
}

function gadgetFixture(overrides: Partial<OsGadget> = {}): OsGadget {
	return {
		id: GADGET_ID,
		organizationId: "org-1",
		workspaceId: WORKSPACE_ID,
		name: "Report gadget",
		description: null,
		status: "active",
		currentRevisionId: GADGET_REVISION_ID,
		sourceBlueprintRevisionId: null,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-08-01T10:00:00.000Z",
		updatedAt: "2026-08-12T10:00:00.000Z",
		...overrides,
	};
}

function gadgetRevisionFixture(
	overrides: Partial<OsGadgetRevision> = {},
): OsGadgetRevision {
	return {
		id: GADGET_REVISION_ID,
		organizationId: "org-1",
		gadgetId: GADGET_ID,
		revision: 3,
		manifest: {
			capabilities: ["outputs.write"],
			entry: "gadgets/report.tsx",
		},
		sourceArtifactRef: null,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-08-10T10:00:00.000Z",
		...overrides,
	};
}

const baseContent: OsOutputContent = canonicalizeOutputContent({
	kind: "document",
	blocks: [{ type: "paragraph", text: "hello" }],
});

function outputFixture(overrides: Partial<OsOutput> = {}): OsOutput {
	return {
		id: OUTPUT_ID,
		organizationId: "org-1",
		workspaceId: WORKSPACE_ID,
		kind: "document",
		title: "Weekly report",
		status: "active",
		currentRevisionId: OUTPUT_REVISION_ID,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-08-01T10:00:00.000Z",
		updatedAt: "2026-08-12T10:00:00.000Z",
		pinnedAt: null,
		folderPath: null,
		...overrides,
	};
}

/** JSON exactly as the panel seeds and commits it. */
function docJson(value: unknown): string {
	return JSON.stringify(value, null, 2);
}

class FakeEditSession implements OtEditSession {
	#files = new Map<string, string>();
	#listeners = new Set<(change: CodeChange) => void>();

	constructor(initial: string) {
		this.#files.set(COLLAB_DOC_PATH, initial);
	}

	text(path: string): string {
		return this.#files.get(path) ?? "";
	}

	applyLocal(_change: CodeChange, path: string, newText: string): void {
		this.#files.set(path, newText);
	}

	onRemote(listener: (change: CodeChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	blocked() {
		return null;
	}

	/** A peer replaced the document; deliver it the way the sync layer would. */
	remote(text: string): void {
		const before = new Map(this.#files);
		this.#files.set(COLLAB_DOC_PATH, text);
		const change = diffFiles(before, this.#files);
		for (const listener of this.#listeners) listener(change);
	}
}

// Keep the session and callbacks stable across renders. The room's revision
// can lag behind the saved revision returned by the detail query.
function mockCollab({
	initial = docJson(baseContent),
	canonicalRevision,
	recoveryRequired = false,
	unacknowledged = false,
}: {
	initial?: string;
	canonicalRevision?: number;
	recoveryRequired?: boolean;
	unacknowledged?: boolean;
} = {}): FakeEditSession {
	const session = new FakeEditSession(initial);
	const commitBasis = () =>
		unacknowledged
			? null
			: {
					text: session.text(COLLAB_DOC_PATH),
					position: { generation: 0, revision: 0 },
				};
	const groundCommit = vi.fn();
	collab.useCollabDoc.mockImplementation(({ canonical }) => {
		const revision = canonicalRevision ?? canonical?.revision;
		return {
			session,
			status: "connected",
			tooLarge: false,
			peers: 1,
			participants: [],
			blocked: null,
			unsynced: false,
			unacknowledged,
			discarded: 0,
			canonical:
				revision == null ? null : { revision, revisionId: `rev-${revision}` },
			recoveryRequired,
			replaceWithCanonical,
			commitBasis,
			groundCommit,
		};
	});
	return session;
}

const emptyList = { items: [], truncated: false };

const cleanups: Array<() => void> = [];

function createPageHarness(
	content: ReactNode = <CanvasPage workspaceId={WORKSPACE_ID} />,
) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	const container = document.createElement("div");
	const topbar = document.createElement("header");
	const breadcrumbs = document.createElement("div");
	const actions = document.createElement("div");
	topbar.append(breadcrumbs, actions);
	document.body.append(topbar, container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<OsTopbarBreadcrumbsTargetContext.Provider value={breadcrumbs}>
					<OsTopbarActionsTargetContext.Provider value={actions}>
						{content}
					</OsTopbarActionsTargetContext.Provider>
				</OsTopbarBreadcrumbsTargetContext.Provider>
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		client.clear();
		container.remove();
		topbar.remove();
	});
	return {
		client,
		container,
		topbar,
		leave: () => act(() => root.render(null)),
	};
}

function renderPage(): HTMLElement {
	return createPageHarness().container;
}

/** One macrotask tick is occasionally not enough for a query to settle. */
async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

function findButton(container: Element, label: string): HTMLButtonElement {
	const match = [...container.querySelectorAll("button")].find(
		(button) =>
			(button.textContent ?? "").includes(label) ||
			button.getAttribute("aria-label") === `Open ${label}`,
	);
	if (!match) throw new Error(`button not found: ${label}`);
	return match;
}

function click(element: Element) {
	if (!(element instanceof HTMLElement))
		throw new Error("click target missing");
	act(() => {
		element.click();
	});
}

/** The Resources "Open app" control for a workspace app, by app name. */
function appOpenButton(container: Element, name: string): Element {
	const match = [...container.querySelectorAll("[data-workspace-app]")]
		.find((card) => card.querySelector("h3")?.textContent === name)
		?.querySelector(".workspace-app-footer button");
	if (!match) throw new Error(`app not found: ${name}`);
	return match;
}

async function openGadget(): Promise<HTMLElement> {
	routing.search = { pane: "resources" };
	const container = renderPage();
	await flush();
	click(appOpenButton(container, gadgetFixture().name));
	await flush();
	return container;
}

beforeEach(() => {
	for (const namespace of Object.values(osWorkspacesApi)) {
		for (const mock of Object.values(namespace)) {
			mock.mockReset();
		}
	}
	const {
		workspaces,
		workspacePreferences,
		gadgets,
		outputs,
		resources,
		schedules,
		collaboration,
	} = osWorkspacesApi;
	workspaces.list.mockResolvedValue({
		...emptyList,
		items: [workspaceFixture()],
	});
	workspaces.get.mockResolvedValue({ workspace: workspaceFixture() });
	workspacePreferences.list.mockResolvedValue(emptyList);
	workspacePreferences.touch.mockResolvedValue({
		preference: {
			workspaceId: WORKSPACE_ID,
			favorite: false,
			lastOpenedAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		},
	});
	gadgets.list.mockResolvedValue({ ...emptyList, items: [gadgetFixture()] });
	gadgets.get.mockResolvedValue({
		gadget: gadgetFixture(),
		currentRevision: gadgetRevisionFixture(),
	});
	gadgets.getCode.mockResolvedValue({ code: null });
	appRevisions.mockReset();
	outputs.list.mockResolvedValue({ ...emptyList, items: [outputFixture()] });
	outputs.library.mockResolvedValue(emptyList);
	resources.list.mockResolvedValue(emptyList);
	schedules.list.mockResolvedValue(emptyList);
	collaboration.list.mockResolvedValue(emptyList);
	osSharesApi.shares.list.mockResolvedValue(emptyList);
	// The header's compute chip reads the org posture through its generated
	// option. Nothing here asserts on it, so it stays pending forever.
	osComputeApi.posture.mockReturnValue(new Promise(() => {}));
	webPushApi.getStatus.mockResolvedValue({
		enabled: false,
		publicKey: null,
		preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
	});
	replaceWithCanonical.mockReset().mockResolvedValue({ ok: true });
	window.sessionStorage.clear();
	routing.navigate.mockReset();
	routing.search = {};
	mockCollab();
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

async function commit(container: HTMLElement) {
	click(findButton(container, "Save"));
	click(findButton(container, "Save now"));
	await flush();
}

it("toggles quick search across shortcuts without repeating or interrupting composition", async () => {
	renderPage();
	await flush();

	const palette = () =>
		document.querySelector('[role="dialog"][aria-label="Quick search"]');
	const press = (options: KeyboardEventInit) => {
		const event = new KeyboardEvent("keydown", {
			bubbles: true,
			cancelable: true,
			...options,
		});
		act(() => (document.activeElement ?? document.body).dispatchEvent(event));
		return event.defaultPrevented;
	};
	const open = { key: "k", metaKey: true };
	const close = { key: "p", ctrlKey: true };
	expect(press({ ...open, isComposing: true })).toBe(false);
	expect(press(open)).toBe(true);
	await flush();
	expect(palette()).not.toBeNull();
	expect(press({ ...close, repeat: true })).toBe(true);
	expect(palette()).not.toBeNull();
	expect(press(close)).toBe(true);
	expect(palette()).toBeNull();
});

it("updates the visit time without undoing a pending favorite", async () => {
	const { client } = createPageHarness();
	const { queryKey } = workspacePreferencesQueryOptions();
	client.setQueryData(queryKey, {
		items: [
			{
				workspaceId: WORKSPACE_ID,
				favorite: true,
				lastOpenedAt: null,
				updatedAt: "2025-12-31T00:00:00.000Z",
			},
		],
	});
	await flush();
	expect(client.getQueryData(queryKey)?.items).toMatchObject([
		{ favorite: true, lastOpenedAt: "2026-01-01T00:00:00.000Z" },
	]);
});

it("renders the workspace trail and working pane controls in the shell", async () => {
	const { topbar, leave } = createPageHarness();
	await flush();

	expect(topbar.querySelector('[aria-current="page"]')?.textContent).toBe(
		"Ops room",
	);
	const files = topbar.querySelector<HTMLButtonElement>(
		'button[aria-controls="workspace-outputs-panel"]',
	)!;
	const expanded = files.getAttribute("aria-expanded");
	click(files);
	expect(files.getAttribute("aria-expanded")).not.toBe(expanded);
	leave();
	expect(topbar.textContent).toBe("");
});

it("keeps a pending blueprint update open on Escape so a failure stays visible", async () => {
	getContext.mockResolvedValueOnce({
		authority: {
			role: "admin",
			permissions: ["os:read", "os:author", "os:admin", "os:publish"],
		},
	});
	const { workspaces, blueprints, gadgets } = osWorkspacesApi;
	gadgets.list.mockResolvedValue(emptyList);
	workspaces.get.mockResolvedValue({
		workspace: workspaceFixture({
			sourceBlueprintId: "reporting-blueprint",
			sourceBlueprintRevisionNumber: 1,
		}),
	});
	blueprints.get.mockResolvedValue({
		blueprint: { name: "Reporting" },
		currentRevision: {
			id: "reporting-v2",
			revision: 2,
			publishedAt: "2026-08-17T12:00:00.000Z",
		},
	});
	workspaces.previewBlueprintUpgrade.mockResolvedValue({
		report: {
			applyAllowed: true,
			gadgetChanges: [],
			requirementChanges: [],
			blockingReasons: [],
			consentReasons: [],
		},
	});
	const applyRequest = Promise.withResolvers<never>();
	workspaces.decideBlueprintUpgrade.mockReturnValueOnce(applyRequest.promise);

	const { topbar } = createPageHarness();
	await flush();
	click(findButton(topbar, "Update available"));
	await flush();
	click(findButton(document.body, "Apply update"));
	await flush();

	const pressEscape = () => {
		act(() => {
			document.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
	};
	pressEscape();
	expect(
		document.querySelector("[data-blueprint-update-preview]"),
	).not.toBeNull();

	applyRequest.reject(new Error("Update request failed"));
	await flush();
	expect(
		document.querySelector("[data-blueprint-update-preview]")?.textContent,
	).toContain("Update not applied");
	pressEscape();
	expect(document.querySelector("[data-blueprint-update-preview]")).toBeNull();
});

it("offers recovery when the workspace fails before the chat can open", async () => {
	osWorkspacesApi.workspaces.get.mockRejectedValueOnce(new Error("Offline"));
	const container = renderPage();
	await flush();
	click(findButton(container, "Try again"));
	await flush();
	expect(osWorkspacesApi.workspaces.get).toHaveBeenCalledTimes(2);
	expect(container.querySelector('[data-slot="load-error"]')).toBeNull();
	expect(container.querySelector(".canvas-workbench")).not.toBeNull();
});

it("says a linked file could not be opened and opens it after Try again", async () => {
	const loading = Promise.withResolvers<never>();
	osWorkspacesApi.outputs.list.mockReturnValueOnce(loading.promise);
	routing.search = { workpiece: `output:${OUTPUT_ID}` };
	const container = renderPage();
	await flush();
	const stage = container.querySelector("#workspace-stage-pane") ?? container;
	expect(stage.textContent).toContain("Opening the file or app");
	loading.reject(new Error("Offline"));
	await flush();
	expect(stage.textContent).not.toContain("Opening the file or app");
	expect(stage.textContent).toContain("This item couldn't be opened");
	click(findButton(stage, "Try again"));
	await flush();
	expect(container.textContent).not.toContain("This item couldn't be opened");
});

it("lets people retry a failed connected sources read", () => {
	const refetch = vi.fn();
	const { container } = createPageHarness(
		<CanvasResourceSourcesSection
			workspaceId={WORKSPACE_ID}
			shownResources={[]}
			hasSearch={false}
			onOpenOutput={vi.fn()}
			resources={{
				data: undefined,
				isError: true,
				isFetching: false,
				isPending: false,
				error: new Error("Sources read failed"),
				refetch,
			}}
		/>,
	);
	click(findButton(container, "Try again"));
	expect(refetch).toHaveBeenCalledOnce();
});

it("keeps the newer document selected when the chat output refetch resolves", async () => {
	const newerDoc = outputFixture({
		id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
		title: "Another document",
	});
	osWorkspacesApi.outputs.list.mockResolvedValue({
		items: [newerDoc],
		truncated: false,
	});
	osWorkspacesApi.outputs.get.mockResolvedValue({
		output: newerDoc,
		currentRevision: {
			outputId: newerDoc.id,
			revision: 2,
			content: baseContent,
		},
	});
	routing.search = { pane: "resources" };
	routing.navigate.mockImplementation(({ search }) => {
		if (search) routing.search = search;
	});
	const container = renderPage();
	await flush();

	const refresh = Promise.withResolvers<{
		items: OsOutput[];
		truncated: boolean;
	}>();
	osWorkspacesApi.outputs.list.mockClear().mockReturnValue(refresh.promise);
	click(findButton(container, "Open report from chat"));
	expect(osWorkspacesApi.outputs.list).toHaveBeenCalledTimes(1);
	click(findButton(container, newerDoc.title));

	const selectedTab = () =>
		container.querySelector('[role="tab"][aria-selected="true"]');
	expect(selectedTab()?.textContent).toContain(newerDoc.title);
	refresh.resolve({ items: [newerDoc, outputFixture()], truncated: false });
	await flush();
	expect(selectedTab()?.textContent).toContain(newerDoc.title);
});

it("opens the editable copy from a kept file preview in the workspace pane", async () => {
	Object.defineProperty(Element.prototype, "moveBefore", {
		configurable: true,
		value: Element.prototype.insertBefore,
	});
	cleanups.unshift(() =>
		Reflect.deleteProperty(Element.prototype, "moveBefore"),
	);
	const original = gadgetFixture({ name: "Uploaded file preview" });
	const copy = gadgetFixture({ id: COPY_EDITOR_ID, name: "Editable copy" });
	const { gadgets } = osWorkspacesApi;
	gadgets.list.mockResolvedValue({ ...emptyList, items: [original, copy] });
	gadgets.get.mockImplementation(async ({ gadgetId }) => ({
		gadget: gadgetId === copy.id ? copy : original,
		currentRevision: gadgetRevisionFixture({
			gadgetId,
			manifest: {
				...gadgetRevisionFixture().manifest,
				entry: APP_RUNTIME_ENTRY,
			},
		}),
	}));
	routing.search = { workpiece: `gadget:${original.id}`, pane: "workpiece" };
	routing.navigate.mockImplementation(({ search }) => {
		if (search) routing.search = search;
	});
	const container = renderPage();
	const preview = await vi.waitFor(() => {
		const kept = container.querySelector("[data-keep-alive]");
		expect(kept).not.toBeNull();
		return kept!;
	});
	click(findButton(preview, "Open editable copy"));
	await flush();
	expect(routing.search).toMatchObject({
		workpiece: `gadget:${copy.id}`,
		pane: "workpiece",
	});
});

it("keeps a docked live browser loaded behind a file and in a closed panel", async () => {
	window.localStorage.setItem("tedix-chat-browser-docked", "docked");
	chatBrowser.live = true;
	cleanups.push(() => {
		window.localStorage.removeItem("tedix-chat-browser-docked");
		chatBrowser.live = false;
	});
	routing.search = { workpiece: `gadget:${GADGET_ID}` };
	routing.navigate.mockImplementation(({ search }) => {
		if (search) routing.search = search;
	});
	const container = renderPage();
	await flush();
	const page = () =>
		container.querySelector(
			'iframe[title="Live browser view of example.test"]',
		);
	const loaded = page();
	const tabPanel = loaded?.closest('[role="tabpanel"]');
	// The open file stays in front of a browser that starts.
	expect(tabPanel?.hasAttribute("hidden")).toBe(true);

	click(container.querySelector('[role="tab"][aria-label="Browser"]')!);
	await flush();
	expect(tabPanel?.hasAttribute("hidden")).toBe(false);
	click(container.querySelector('button[aria-label="Close"]')!);
	await flush();
	click(findButton(container, "Show browser"));
	await flush();
	expect(tabPanel?.hasAttribute("hidden")).toBe(false);
	click(container.querySelector(".canvas-workpiece-tab [role=tab]")!);
	await flush();
	expect(tabPanel?.hasAttribute("hidden")).toBe(true);
	// Moving or replacing the frame would load its page again.
	expect(loaded).not.toBeNull();
	expect(page()).toBe(loaded);
});

it("keeps a closed item closed on reload and opens it from a link", async () => {
	routing.search = { workpiece: `gadget:${GADGET_ID}`, pane: "workpiece" };
	routing.navigate.mockImplementation(({ search }) => {
		if (search) routing.search = search;
	});
	const container = renderPage();
	await flush();
	const closed = (page: ParentNode) =>
		page.querySelector(".canvas-stage")?.hasAttribute("inert");
	expect(closed(container)).toBe(false);
	click(container.querySelector('.canvas-stage [aria-label="Close"]')!);
	await flush();
	expect(closed(container)).toBe(true);

	const reloaded = renderPage();
	await flush();
	expect(closed(reloaded)).toBe(true);

	// Home, Search and chat cards link to the item with its pane.
	routing.search = { workpiece: `gadget:${GADGET_ID}`, pane: "workpiece" };
	const linked = renderPage();
	await flush();
	expect(closed(linked)).toBe(false);
});

it("docks the selected personal browser beside an open workspace file", async () => {
	const attribute = "data-tedix-person-browser";
	const root = document.documentElement;
	cleanups.push(() => root.removeAttribute(attribute));
	routing.search = { workpiece: `gadget:${GADGET_ID}` };
	routing.navigate.mockImplementation(({ search }) => {
		if (search) routing.search = search;
	});
	const container = renderPage();
	await flush();

	const tabs = [
		{
			key: 1,
			title: "First site",
			origin: "https://example.com",
			loading: false,
		},
		{
			key: 2,
			title: "Second site",
			origin: "https://example.org",
			loading: false,
			recording: true,
		},
	];
	const announce = async (selected: number | null) => {
		await act(async () => {
			root.setAttribute(
				attribute,
				JSON.stringify({ selected, tabs: selected === null ? [] : tabs }),
			);
		});
	};
	const slot = () =>
		container.querySelector("[data-tedix-person-browser-slot]");
	await announce(2);
	expect(slot()?.getAttribute("data-tedix-person-browser-slot")).toBe("2");
	expect(
		container.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
	).toContain("Second site");
	expect(
		container.querySelector('[aria-label="Recording"]')?.closest('[role="tab"]')
			?.textContent,
	).toContain("Second site");

	click(container.querySelector(".canvas-workpiece-tab [role=tab]")!);
	await flush();
	expect(slot()).toBeNull();
	await announce(1);
	expect(slot()?.getAttribute("data-tedix-person-browser-slot")).toBe("1");
	// Closing the pane leaves the tab floating, and coming back keeps it so.
	click(container.querySelector('.canvas-stage [aria-label="Close"]')!);
	await flush();
	expect(slot()).toBeNull();
	expect(personTabFloats(1)).toBe(true);
	expect(personTabFloats(2)).toBe(false);
	await announce(2);
	expect(slot()?.getAttribute("data-tedix-person-browser-slot")).toBe("2");
	expect(personTabFloats(1)).toBe(false);
	await announce(null);
	expect(slot()).toBeNull();
	expect(routing.search.pane).toBe("workpiece");
});

it("names open document and sheet editors by their file type alongside an app", async () => {
	const documentEditorId = "11111111-1111-4111-8111-111111111111";
	const sheetEditorId = "22222222-2222-4222-8222-222222222222";
	const document = outputFixture({ title: "Budget" });
	const sheet = outputFixture({
		id: "33333333-3333-4333-8333-333333333333",
		title: document.title,
		kind: "sheet",
	});
	osWorkspacesApi.outputs.list.mockResolvedValue({
		...emptyList,
		items: [document, sheet],
	});
	osWorkspacesApi.gadgets.list.mockResolvedValue({
		...emptyList,
		items: [
			gadgetFixture(),
			gadgetFixture({ id: documentEditorId }),
			gadgetFixture({ id: sheetEditorId }),
		],
	});
	osWorkspacesApi.resources.list.mockResolvedValue({
		...emptyList,
		items: [
			{ outputId: document.id, gadgetId: documentEditorId },
			{ outputId: sheet.id, gadgetId: sheetEditorId },
		].map(({ outputId, gadgetId }) => ({
			providerId: "tedix",
			resourceType: "output",
			providerResourceId: outputId,
			status: "active",
			metadata: { gadgetId },
		})),
	});
	routing.search = {
		pane: "workpiece",
		workpiece: `gadget:${GADGET_ID}`,
		workpieces: [documentEditorId, sheetEditorId, GADGET_ID]
			.map((id) => `gadget:${id}`)
			.join(","),
	};

	const container = renderPage();
	const names = [
		"Budget (Doc, tab 1)",
		"Budget (Sheet, tab 2)",
		"Report gadget (App, tab 3)",
	];
	await vi.waitFor(() => {
		for (const name of names) {
			expect(
				container.querySelector(`[role="tab"][aria-label="${name}"]`),
			).not.toBeNull();
			expect(
				container.querySelector(`button[aria-label="Close ${name}"]`),
			).not.toBeNull();
		}
	});
});

it.each(["document", "sheet", "presentation", "app"] as const)(
	"opens the saved %s versions from the workspace toolbar",
	async (kind) => {
		const { gadgets, outputs, resources } = osWorkspacesApi;
		const gadget = gadgetFixture();
		const currentRevision = gadgetRevisionFixture({
			revision: 1,
			manifest: {
				...gadgetRevisionFixture().manifest,
				entry: APP_RUNTIME_ENTRY,
			},
		});
		gadgets.get.mockResolvedValue({ gadget, currentRevision });
		appRevisions.mockResolvedValue({ revisions: [currentRevision] });

		if (kind !== "app") {
			const file = outputFixture({ kind });
			outputs.list.mockResolvedValue({ ...emptyList, items: [file] });
			resources.list.mockResolvedValue({
				...emptyList,
				items: [
					{
						providerId: "tedix",
						resourceType: "output",
						providerResourceId: file.id,
						status: "active",
						metadata: { gadgetId: gadget.id },
					},
				],
			});
			outputs.history.mockResolvedValue({
				revisions: [5, 4, 3, 2, 1].map((revision) => ({
					...currentRevision,
					id: `file-revision-${revision}`,
					createdById: revision <= 2 ? "user-2" : "user-1",
					createdAt:
						revision === 1
							? "2026-08-10T09:30:00.000Z"
							: `2026-08-10T10:0${revision}:00.000Z`,
					outputId: file.id,
					revision,
				})),
				nextBeforeRevision: null,
				pending: [],
			});
		}

		routing.search = { pane: "workpiece", workpiece: `gadget:${gadget.id}` };
		const container = renderPage();
		const clock = await vi.waitFor(() => {
			const button = container.querySelector(
				'button[aria-label="Version history"]',
			);
			expect(button).not.toBeNull();
			return button!;
		});
		click(clock);
		if (kind !== "app") {
			const sitting = await vi.waitFor(() => {
				const button = document.querySelector(
					'ol[aria-label="Versions"] button[aria-expanded="false"]',
				);
				expect(button).not.toBeNull();
				return button!;
			});
			click(sitting);
		}
		await vi.waitFor(() => {
			const versions = [...document.querySelectorAll("[data-version]")].map(
				(row) => row.getAttribute("data-version"),
			);
			expect(versions).toEqual(
				kind === "app" ? ["1"] : ["5", "4", "3", "2", "1"],
			);
		});
		if (kind === "app") {
			expect(appRevisions).toHaveBeenCalledWith(
				{ workspaceId: WORKSPACE_ID, gadgetId: gadget.id, limit: 20 },
				expect.anything(),
			);
			expect(outputs.history).not.toHaveBeenCalled();
		} else {
			expect(outputs.history).toHaveBeenCalledWith(
				expect.objectContaining({ outputId: OUTPUT_ID }),
				expect.anything(),
			);
			expect(appRevisions).not.toHaveBeenCalled();
		}
	},
);

it("opens an older output from a shared link after its first detail read fails", async () => {
	const archivedGadgetId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
	osWorkspacesApi.outputs.list.mockResolvedValue({
		items: [],
		truncated: true,
	});
	osWorkspacesApi.gadgets.list.mockResolvedValue({
		items: [gadgetFixture({ id: archivedGadgetId, status: "archived" })],
		truncated: true,
	});
	osWorkspacesApi.gadgets.get.mockRejectedValue(
		new Error("Gadget read failed"),
	);
	osWorkspacesApi.outputs.get
		.mockRejectedValueOnce(new Error("Output read failed"))
		.mockResolvedValue({
			output: outputFixture(),
			currentRevision: {
				outputId: OUTPUT_ID,
				revision: 2,
				content: baseContent,
			},
		});
	routing.search = {
		workpiece: `output:${OUTPUT_ID}`,
		workpieces: `output:${OUTPUT_ID},gadget:${GADGET_ID},gadget:${archivedGadgetId}`,
	};

	const container = renderPage();
	await vi.waitFor(() => {
		expect(
			container.querySelector('[aria-label="Saved version (read-only)"]')
				?.textContent,
		).toContain("hello");
	});
	const tabs = [...container.querySelectorAll('[role="tab"]')];
	expect(tabs).toHaveLength(2);
	expect(tabs.some((tab) => tab.id.includes(GADGET_ID))).toBe(true);
});

it("stops polling a missing output linked to an open gadget", async () => {
	vi.useFakeTimers();
	try {
		const { outputs, resources } = osWorkspacesApi;
		outputs.list.mockResolvedValue({ items: [], truncated: true });
		outputs.get.mockRejectedValue({ code: "NOT_FOUND" });
		resources.list.mockResolvedValue({
			...emptyList,
			items: [
				{
					providerId: "tedix",
					resourceType: "output",
					providerResourceId: OUTPUT_ID,
					status: "active",
					metadata: { gadgetId: GADGET_ID },
				},
			],
		});
		routing.search = { workpiece: `gadget:${GADGET_ID}` };
		renderPage();
		await act(async () => vi.advanceTimersByTimeAsync(100));
		expect(outputs.get).toHaveBeenCalledWith(
			{ outputId: OUTPUT_ID },
			expect.anything(),
		);
		const initialReads = outputs.get.mock.calls.length;

		await act(async () => vi.advanceTimersByTimeAsync(65_000));
		expect(outputs.list.mock.calls.length).toBeGreaterThan(1);
		expect(outputs.get).toHaveBeenCalledTimes(initialReads);
	} finally {
		vi.useRealTimers();
	}
});

it.each([true, false])(
	"hands off an archived file to its read-only view (listed: %s)",
	async (listed) => {
		const output = outputFixture({ status: "archived" });
		osWorkspacesApi.outputs.list.mockResolvedValue({
			items: listed ? [output] : [],
			truncated: false,
		});
		osWorkspacesApi.outputs.get.mockResolvedValue({
			output,
			currentRevision: {
				outputId: OUTPUT_ID,
				revision: 2,
				content: baseContent,
			},
		});
		routing.search = { workpiece: `output:${OUTPUT_ID}`, page: 4 };

		renderPage();
		await flush();
		expect(routing.navigate).toHaveBeenCalledWith({
			to: "/outputs/$outputId",
			params: { outputId: OUTPUT_ID },
			search: { view: "read", passage: undefined, page: 4 },
			replace: true,
		});
		expect(osWorkspacesApi.gadgets.installOutputEditor).not.toHaveBeenCalled();
	},
);

it.each([
	["moved", "This file has moved"],
	["NOT_FOUND", "File not found"],
	["FORBIDDEN", "You don’t have access to this file"],
])(
	"explains a %s file link without showing private details",
	async (status, title) => {
		osWorkspacesApi.outputs.list.mockResolvedValue({
			items: [],
			truncated: true,
		});
		if (status === "moved")
			osWorkspacesApi.outputs.get.mockResolvedValue({
				output: outputFixture({
					title: "Private file",
					workspaceId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
					status: "archived",
				}),
				currentRevision: {
					outputId: OUTPUT_ID,
					revision: 2,
					content: baseContent,
				},
			});
		else
			osWorkspacesApi.outputs.get.mockRejectedValue({
				code: status,
				message: "Private file",
			});
		routing.search = { workpiece: `output:${OUTPUT_ID}` };

		const container = renderPage();
		await flush();
		expect(container.textContent).toContain(title);
		expect(container.textContent).not.toContain("Private file");
		expect(routing.navigate).not.toHaveBeenCalledWith(
			expect.objectContaining({ to: "/outputs/$outputId" }),
		);
		expect(osWorkspacesApi.gadgets.installOutputEditor).not.toHaveBeenCalled();
		expect(
			container.querySelector('[aria-label="Saved version (read-only)"]'),
		).toBeNull();
	},
);

it("replaces the document loader with restricted-source help and retries the read", async () => {
	const room = collab.useCollabDoc.getMockImplementation()!;
	collab.useCollabDoc.mockImplementation((input) => ({
		...room(input),
		session: null,
		status: "connecting",
	}));
	const load = Promise.withResolvers<never>();
	const readable = osWorkspacesApi.gadgets.get.getMockImplementation()!;
	osWorkspacesApi.gadgets.get.mockReturnValue(load.promise);

	const container = await openGadget();
	const loaders = () =>
		container.querySelectorAll('[aria-label="Loading document"]');
	expect(loaders()).toHaveLength(1);
	// The listed revision can download while details are pending, but it
	// must never replace a failed access check.
	expect(osWorkspacesApi.gadgets.getCode.mock.calls[0]?.[0]).toMatchObject({
		workspaceId: WORKSPACE_ID,
		gadgetId: GADGET_ID,
		revisionId: GADGET_REVISION_ID,
	});

	load.reject({
		code: "FORBIDDEN",
		message: "Ask the workspace owner for access.",
		data: { reason: "output_source_access" },
	});
	await flush();
	expect(loaders()).toHaveLength(0);
	const error = container.querySelector('[data-slot="load-error"]')!;
	expect(error.textContent).toContain("restricted sources");
	osWorkspacesApi.gadgets.get.mockReset().mockImplementation(readable);
	click(findButton(error, "Check access"));
	await flush();
	expect(osWorkspacesApi.gadgets.get).toHaveBeenCalledTimes(1);
	expect(container.querySelector('[data-slot="load-error"]')).toBeNull();
});

describe("gadget suggestions", () => {
	const revision = gadgetRevisionFixture();
	const proposal = {
		baseRevisionId: revision.id,
		baseRevision: revision.revision,
		sourceKind: "agent_session",
		sourceId: "codex:editor",
		content: revision.manifest,
		sequence: 0,
		createdAt: "2026-08-10T10:00:00.000Z",
		createdByKind: "external_agent",
		createdByName: "Editorial Assistant",
		resultRevision: null,
	};
	const { list, merge, reject } = osWorkspacesApi.collaboration;
	const pending = {
		...proposal,
		id: "8eb7995a-af92-4a56-8020-802af988d20b",
		status: "open",
	};

	it("identifies a pending suggestion and copies its ID", async () => {
		list.mockResolvedValue({ ...emptyList, items: [pending] });
		const container = await openGadget();
		const time = container.querySelector(
			`time[datetime="${pending.createdAt}"]`,
		);
		expect(time?.parentElement?.textContent).toContain(pending.createdByName);

		click(findButton(container, "Technical details"));
		const writeText = vi
			.spyOn(navigator.clipboard, "writeText")
			.mockResolvedValue();
		try {
			click(findButton(container, "Copy suggestion ID"));
			await flush();
			expect(writeText).toHaveBeenCalledWith(pending.id);
		} finally {
			writeText.mockRestore();
		}
	});

	it("blocks conflicting suggestion actions and only shows the latest error", async () => {
		mockCollab({ initial: docJson(revision.manifest) });
		list.mockResolvedValue({
			items: [
				{
					...proposal,
					id: "8eb7995a-af92-4a56-8020-802af988d20a",
					status: "accepted",
				},
				pending,
			],
			truncated: false,
		});
		reject.mockRejectedValueOnce(new Error("Rejection failed"));
		const applyRequest = Promise.withResolvers<never>();
		merge.mockReturnValueOnce(applyRequest.promise);
		const container = await openGadget();
		const setValue = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		for (const input of container.querySelectorAll(
			'input[aria-label^="Reason for change"]',
		)) {
			act(() => {
				setValue?.call(input, "Reviewed");
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}
		const apply = findButton(container, "Apply change");
		const approve = findButton(container, "Approve change");
		const rejectChange = findButton(container, "Reject");
		click(rejectChange);
		await flush();
		expect(container.textContent).toContain("Rejection failed");

		act(() => {
			apply.click();
			rejectChange.click();
		});
		await flush();
		expect(approve.disabled).toBe(true);
		expect(rejectChange.disabled).toBe(true);
		expect(reject).toHaveBeenCalledTimes(1);
		expect(container.textContent).not.toContain("Rejection failed");

		applyRequest.reject(new Error("Apply failed"));
		await flush();
		expect(container.textContent).toContain("Apply failed");
		expect(approve.disabled).toBe(false);
		expect(rejectChange.disabled).toBe(false);

		merge.mockResolvedValueOnce({ revision });
		click(apply);
		await flush();
		expect(container.textContent).not.toContain("Apply failed");
	});
});

describe("gadget commit", () => {
	it("pins a gadget commit to the room's revision when a newer one landed out of band", async () => {
		osWorkspacesApi.gadgets.get.mockResolvedValue({
			gadget: gadgetFixture(),
			currentRevision: gadgetRevisionFixture({ revision: 6 }),
		});
		osWorkspacesApi.gadgets.revise.mockRejectedValue({
			code: "CONFLICT",
			data: { expectedRevision: 5, currentRevision: 6 },
		});
		const session = mockCollab({
			initial: docJson(gadgetRevisionFixture({ revision: 5 }).manifest),
			canonicalRevision: 5,
		});
		session.remote(
			docJson({ capabilities: ["kernel.read"], entry: "main.tsx" }),
		);

		const container = await openGadget();
		await commit(container);

		// Using revision 6 here would let the save overwrite newer content.
		expect(osWorkspacesApi.gadgets.revise).toHaveBeenCalledWith(
			expect.objectContaining({ expectedRevision: 5 }),
		);
		expect(container.textContent).toContain(
			"Your changes were not saved and are still here",
		);
	});

	it("saves local edits that have not been published through the room", async () => {
		osWorkspacesApi.gadgets.revise.mockResolvedValue({
			gadget: gadgetFixture(),
			revision: gadgetRevisionFixture({ revision: 4 }),
		});
		const session = mockCollab({
			initial: docJson(gadgetRevisionFixture().manifest),
		});
		const container = await openGadget();

		// A local edit updates the live buffer without notifying remote listeners.
		const typed = { capabilities: ["kernel.read"], entry: "typed.tsx" };
		act(() => {
			session.applyLocal(
				[[COLLAB_DOC_PATH, { set: docJson(typed) }]],
				COLLAB_DOC_PATH,
				docJson(typed),
			);
		});
		await commit(container);

		expect(osWorkspacesApi.gadgets.revise).toHaveBeenCalledWith(
			expect.objectContaining({ manifest: typed }),
		);
	});

	it("disables Save while the room still has unacknowledged edits", async () => {
		mockCollab({
			initial: docJson({
				...gadgetRevisionFixture().manifest,
				entry: "pending.tsx",
			}),
			unacknowledged: true,
		});

		const container = await openGadget();
		expect(findButton(container, "Save").disabled).toBe(true);
		expect(container.textContent).toContain("Sending your latest edits…");
		expect(container.querySelector("[data-canonical-recovery]")).toBeNull();
	});
});

describe("adopting a newer canonical revision", () => {
	it("never silently replaces an edited room: it blocks Commit and requires two steps", async () => {
		osWorkspacesApi.gadgets.get.mockResolvedValue({
			gadget: gadgetFixture(),
			currentRevision: gadgetRevisionFixture({ revision: 6 }),
		});
		mockCollab({
			initial: docJson(gadgetRevisionFixture({ revision: 5 }).manifest),
			canonicalRevision: 5,
			recoveryRequired: true,
		});

		const container = await openGadget();

		expect(container.textContent).toContain(
			"A newer version (v6) was saved while you were editing",
		);
		// The room's text is preserved and NOT committable on top of revision 6.
		expect(findButton(container, "Save").disabled).toBe(true);

		// Two steps, and the destructive one is never the first thing on screen.
		expect(() =>
			findButton(container, "Discard my changes and load v6"),
		).toThrow();
		click(findButton(container, "Load v6"));
		expect(replaceWithCanonical).not.toHaveBeenCalled();
		click(findButton(container, "Discard my changes and load v6"));

		// One user-driven replacement, which lands as an ordinary server-authored
		// change so peers see the document converge rather than being reset.
		expect(replaceWithCanonical).toHaveBeenCalledTimes(1);
	});
});
