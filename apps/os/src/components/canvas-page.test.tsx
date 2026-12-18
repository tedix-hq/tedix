import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutput,
	OsOutputContent,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { act, useContext } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

vi.mock("@/components/canvas-repository-workpiece", () => ({
	CanvasRepositoryWorkpiece: ({
		workItemId,
		attemptId,
	}: {
		workItemId: string;
		attemptId: string;
	}) => (
		<div data-repository-work={workItemId} data-repository-attempt={attemptId}>
			Repository snapshot
		</div>
	),
}));

const signedIn = vi.hoisted(() => ({ permissions: [] as string[] }));
const osWorkspacesApi = vi.hoisted(() => ({
	workspaces: {
		list: vi.fn(),
		create: vi.fn(),
		update: vi.fn(),
		archive: vi.fn(),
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
		pane?: "files" | "resources" | "work" | "agents" | "chat" | "workpiece";
		focus?: true;
	},
}));

const archiveToasts = vi.hoisted(() => ({
	message: vi.fn<
		(title: string, options?: { actions?: { onClick: () => void }[] }) => string
	>(() => "archive-toast"),
	info: vi.fn<
		(title: string, options?: { actions?: { onClick: () => void }[] }) => string
	>(() => "archive-toast"),
}));
vi.mock("@/components/kumo/toast", async (original) => {
	const real = await original<typeof import("@/components/kumo/toast")>();
	return { ...real, toast: { ...real.toast, ...archiveToasts } };
});
vi.mock("@/router", () => ({
	osRouter: { matchRoute: () => ({}), navigate: routing.navigate },
}));

const collab = vi.hoisted(() => ({
	useCollabDoc: vi.fn(),
}));

/** The user's explicit, warned replacement. Stable identity, like the session. */
const replaceWithCanonical = vi.hoisted(() => vi.fn());

/**
 * The commit-grounding pair, with STABLE identities for the same reason the session has one.
 * `commitBasis` is what the panel takes BEFORE a commit; `groundCommit` is what it hands back
 * afterwards so the room is re-grounded on the revision the commit produced.
 */
const collabCommit = vi.hoisted(() => ({
	basis: null as CollabCommitBasis | null,
	commitBasis: vi.fn(),
	groundCommit: vi.fn(),
	/**
	 * Whether the OT client still holds edits the server has not agreed to.
	 *
	 * MUTABLE AND READ AT RENDER TIME, so a test can land the acknowledgement mid-test without
	 * swapping the session identity (which would remount the editor). It is deliberately tied to
	 * `commitBasis` below, because the real hook ties them: while this is true no stream position
	 * describes the displayed text, so there is no basis to take.
	 */
	unacknowledged: false,
}));

const chatHarness = vi.hoisted(() => ({
	onSelect: null as ((conversationId: string | null) => void) | null,
	onConversationCreated: null as ((conversationId: string) => void) | null,
	onSendMessageReady: null as
		| ((send: (content: string) => void) => void)
		| null,
}));

const collaboratorsOpen = vi.hoisted(() =>
	vi.fn(async () => ({ role: "build", isOwner: false })),
);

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
			open: collaboratorsOpen,
		},
		// The Data tab lists what an app saved.
		osGadgetState: {
			list: vi.fn(async () => ({ items: [], nextAfter: null })),
		},
		// Connected source cards read app logos from the provider catalog.
		connections: { listProviders: vi.fn(async () => ({ data: [] })) },
		// The Review tab asks who is signed in before offering review rounds.
		userSettings: {
			getContext: vi.fn(async () => ({
				authority: { role: "member", permissions: signedIn.permissions },
			})),
		},
	},
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => routing.navigate,
	useSearch: () => routing.search,
}));

vi.mock("@/components/app-runtime-panel", () => ({
	AppRuntimePreview: () => <div data-app-runtime-preview />,
}));
vi.mock("@/lib/use-collab-doc", () => ({
	useCollabDoc: collab.useCollabDoc,
}));

vi.mock("@/components/canvas-editor", () => ({
	CanvasCodeEditor: (props: {
		session: OtEditSession;
		path: string;
		readOnly?: boolean;
	}) => (
		<div data-collab-editor data-read-only={String(props.readOnly === true)}>
			{props.session.text(props.path)}
		</div>
	),
}));

vi.mock("@/components/canvas-gadget-executions", () => ({
	CanvasGadgetExecutions: ({
		workspaceId,
		gadgetId,
	}: {
		workspaceId: string;
		gadgetId: string;
	}) => (
		<div
			data-execution-gadget-id={gadgetId}
			data-execution-workspace-id={workspaceId}
			data-gadget-executions
		/>
	),
}));
vi.mock("@/components/approval-notifications", () => ({
	ApprovalNotifications: () => null,
}));

vi.mock("@/components/widget-frame", () => ({
	WidgetFrame: ({
		appSlug,
		resourceUri,
		title,
	}: {
		appSlug: string;
		resourceUri: string;
		title?: string;
	}) => (
		<div
			data-app-slug={appSlug}
			data-resource-uri={resourceUri}
			data-widget-frame
		>
			{title}
		</div>
	),
}));

vi.mock("@/components/workspace-chat", () => ({
	WorkspaceChat: ({
		conversationId,
		listOpen,
		onOpenList,
		onSelectConversation,
		onConversationCreated,
		onSendMessageReady,
	}: {
		conversationId: string | null;
		listOpen: boolean;
		onOpenList: () => void;
		onSelectConversation: (conversationId: string | null) => void;
		onConversationCreated?: (conversationId: string) => void;
		onSendMessageReady?: (send: (content: string) => void) => void;
	}) => {
		const outputLinks = useContext(ChatOutputLinkContext);
		chatHarness.onSendMessageReady = onSendMessageReady ?? null;
		chatHarness.onSelect = onSelectConversation;
		chatHarness.onConversationCreated = onConversationCreated ?? null;
		return (
			<div data-chat-thread={conversationId ?? "new"} data-list-open={listOpen}>
				Workspace chat
				<button
					type="button"
					onClick={() => outputLinks?.openOutput?.(OUTPUT_ID)}
				>
					Open report from chat
				</button>
				{listOpen ? (
					<nav
						aria-label="Conversations"
						data-active-conversation={conversationId ?? "new"}
					>
						<button
							type="button"
							onClick={() => onSelectConversation("conv-second")}
						>
							Second conversation
						</button>
						<button type="button" onClick={() => onSelectConversation(null)}>
							New
						</button>
					</nav>
				) : (
					<div
						data-testid="conversation-header"
						data-conversation={conversationId}
					>
						<button
							aria-label="Back to conversations"
							onClick={onOpenList}
							type="button"
						>
							All conversations
						</button>
					</div>
				)}
			</div>
		);
	},
}));

vi.mock("@/components/apps-connections-panel", () => ({
	ConnectionsPanel: ({ contextNote }: { contextNote?: string }) => (
		<div data-connections-panel>{contextNote}</div>
	),
}));

vi.mock("@/components/workspace-resources-panel", () => ({
	WorkspaceResourcesPanel: ({ workspaceId }: { workspaceId: string }) => (
		<div data-workspace-resources-panel={workspaceId}>Workspace resources</div>
	),
}));

vi.mock("@/components/workspace-resource-labels", () => ({
	availabilityLabel: () => "App connected",
}));

vi.mock("@/components/workspace-work-panel", () => ({
	WorkspaceWorkPanel: ({ workspaceId }: { workspaceId: string }) => (
		<div data-workspace-work-panel={workspaceId}>Workspace work items</div>
	),
}));

vi.mock("@/components/output-export-buttons", () => ({
	OutputExportButtons: ({
		outputId,
		compact,
	}: {
		outputId: string;
		compact?: boolean;
	}) => (
		<div data-compact={compact} data-export-buttons={outputId}>
			Export
		</div>
	),
}));

vi.mock("@/components/os-command-palette", () => ({
	OsCommandPalette: ({
		open,
		onOpenChange,
	}: {
		open: boolean;
		onOpenChange: (nextOpen: boolean) => void;
	}) =>
		open ? (
			<div
				aria-label="Quick search"
				data-mock-command-palette=""
				role="dialog"
				onKeyDown={(event) => {
					if (event.key === "Escape") onOpenChange(false);
				}}
			>
				<input
					aria-label="Search OS pages and resources"
					ref={(node) => node?.focus()}
				/>
			</div>
		) : null,
}));

import "@/components/canvas-doc-panel";

import { CanvasPage } from "./canvas-page";
import { CanvasResourceRail } from "./canvas-resource-rail";
import { ChatOutputLinkContext } from "./chat-markdown";
import {
	OsTopbarActionsTargetContext,
	OsTopbarBreadcrumbsTargetContext,
} from "./os-topbar-actions-context";
import { type CanvasWorkpieceMode } from "@/lib/canvas-search";
import { type CodeChange, diffFiles } from "@/collab/ot/code-change";
import type { OtBlockedState } from "@/collab/ot/client";
import type { OtEditSession } from "@/collab/ot/edit-session";
import { COLLAB_DOC_PATH } from "@/collab/protocol";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { CollabCommitBasis } from "@/lib/collab-doc-types";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GADGET_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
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

/**
 * A hand-written `OtEditSession`: the whole contract the panel talks to, with
 * no socket, no OT client, and no CRDT. `remote` is how a peer's change arrives.
 *
 * Its identity is STABLE for the life of a test — an unstable hook-mock
 * identity sends this app's effects into an infinite render loop.
 */
class FakeEditSession implements OtEditSession {
	local: CodeChange[] = [];
	#files = new Map<string, string>();
	#listeners = new Set<(change: CodeChange) => void>();
	#blocked: ReturnType<OtEditSession["blocked"]> = null;

	constructor(initial: string) {
		this.#files.set(COLLAB_DOC_PATH, initial);
	}

	text(path: string): string {
		return this.#files.get(path) ?? "";
	}

	applyLocal(change: CodeChange, path: string, newText: string): void {
		this.local.push(change);
		this.#files.set(path, newText);
	}

	onRemote(listener: (change: CodeChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	blocked() {
		return this.#blocked;
	}

	/** A peer replaced the document; deliver it the way the sync layer would. */
	remote(text: string): void {
		const before = new Map(this.#files);
		this.#files.set(COLLAB_DOC_PATH, text);
		const change = diffFiles(before, this.#files);
		for (const listener of this.#listeners) listener(change);
	}
}

/**
 * The hook's result, with a STABLE session identity for the life of a test.
 *
 * `canonical` is the ROOM's grounding stamp — WHICH canonical revision the
 * shared text is — and is deliberately separate from the revision the document
 * query reports. A commit pinned to the query instead of to this is the silent
 * overwrite `canvas-doc-panel.tsx`'s header describes.
 */
function mockCollab({
	status = "connected",
	peers = 1,
	initial = "",
	canonicalRevision,
	recoveryRequired = false,
	unsynced = false,
	unacknowledged = false,
	discarded = 0,
	blocked = null,
	tooLarge = false,
}: {
	status?: string;
	/** The saved version is too long for a room, so none is opened. */
	tooLarge?: boolean;
	peers?: number;
	initial?: string;
	/** `undefined` means "whatever the loaded document says"; set it to diverge. */
	canonicalRevision?: number | null;
	recoveryRequired?: boolean;
	/** Unacknowledged local edits are stuck behind a failing submission. */
	unsynced?: boolean;
	/**
	 * This client still holds edits the server has not agreed to, so `commitBasis()` is null and
	 * the panel must not commit at all — a commit with no basis cannot re-ground the room on the
	 * revision it produces, which is the wedge.
	 */
	unacknowledged?: boolean;
	/** How many times local edits were discarded and the draft rebuilt. */
	discarded?: number;
	/** Editing is blocked in a way the user must act on; `capacity` is the only one today. */
	blocked?: OtBlockedState | null;
} = {}): FakeEditSession {
	collabCommit.unacknowledged = unacknowledged;
	const session = new FakeEditSession(initial);
	collab.useCollabDoc.mockImplementation(
		(hookInput: { canonical: { revision: number } | null }) => ({
			// NOT gated on `status`: a transient disconnect must not unmount the
			// editor and destroy its view.
			session,
			status,
			tooLarge,
			peers,
			participants: [],
			blocked,
			unsynced,
			unacknowledged: collabCommit.unacknowledged,
			discarded,
			canonical:
				canonicalRevision === undefined
					? hookInput.canonical === null
						? null
						: {
								revision: hookInput.canonical.revision,
								revisionId: `rev-${hookInput.canonical.revision}`,
							}
					: canonicalRevision === null
						? null
						: {
								revision: canonicalRevision,
								revisionId: `rev-${canonicalRevision}`,
							},
			recoveryRequired,
			replaceWithCanonical,
			commitBasis: collabCommit.commitBasis,
			groundCommit: collabCommit.groundCommit,
		}),
	);
	return session;
}

function mockLists() {
	osWorkspacesApi.workspaces.list.mockResolvedValue({
		items: [workspaceFixture()],
		truncated: false,
	});
	osWorkspacesApi.workspacePreferences.list.mockResolvedValue({
		items: [
			{
				workspaceId: WORKSPACE_ID,
				favorite: true,
				lastOpenedAt: "2026-08-17T12:00:00.000Z",
				updatedAt: "2026-08-17T12:00:00.000Z",
			},
		],
	});
	osWorkspacesApi.workspacePreferences.setFavorite.mockResolvedValue({
		preference: {
			workspaceId: WORKSPACE_ID,
			favorite: false,
			lastOpenedAt: "2026-08-17T12:00:00.000Z",
			updatedAt: "2026-08-17T12:01:00.000Z",
		},
	});
	osWorkspacesApi.workspacePreferences.touch.mockResolvedValue({
		preference: {
			workspaceId: WORKSPACE_ID,
			favorite: true,
			lastOpenedAt: "2026-08-17T12:02:00.000Z",
			updatedAt: "2026-08-17T12:02:00.000Z",
		},
	});
	osWorkspacesApi.gadgets.list.mockResolvedValue({
		items: [gadgetFixture()],
		truncated: false,
	});
	osWorkspacesApi.gadgets.getCode.mockResolvedValue({ code: null });
	osWorkspacesApi.outputs.list.mockResolvedValue({
		items: [outputFixture()],
		truncated: false,
	});
	osWorkspacesApi.outputs.library.mockResolvedValue({
		items: [
			{
				output: outputFixture(),
				workspace: {
					id: WORKSPACE_ID,
					name: "Acme Video Production",
					status: "active",
				},
				currentRevision: {
					id: OUTPUT_REVISION_ID,
					revision: 2,
					createdAt: "2026-08-10T10:00:00.000Z",
				},
				scope: "mine",
				preview: { kind: "document", lines: ["hello"], blockCount: 1 },
			},
		],
		truncated: false,
	});
	osWorkspacesApi.resources.list.mockResolvedValue({
		items: [
			{
				id: "12121212-1212-4121-8121-121212121212",
				organizationId: "org-1",
				workspaceId: WORKSPACE_ID,
				slot: null,
				providerId: "acme",
				connectionScope: "tenant",
				requiredScopes: [],
				resourceType: "product_listing",
				providerResourceId: "cube-reaction-hybrid",
				name: "Cube Reaction Hybrid Pro 800",
				metadata: {},
				status: "active",
				createdByKind: "user",
				createdById: "user-1",
				createdAt: "2026-08-01T10:00:00.000Z",
				updatedAt: "2026-08-12T10:00:00.000Z",
				removedAt: null,
			},
		],
		truncated: false,
	});
	osWorkspacesApi.schedules.list.mockResolvedValue({ items: [] });
	osWorkspacesApi.collaboration.list.mockResolvedValue({
		items: [],
		truncated: false,
	});
}

// ---------------------------------------------------------------------------
// Interactive harness
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];

function createPageHarness(workspaceId = WORKSPACE_ID): {
	client: QueryClient;
	container: HTMLElement;
	topbar: HTMLElement;
	rerender: () => void;
	leave: () => void;
} {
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
	const rerender = () =>
		act(() => {
			root.render(
				<QueryClientProvider client={client}>
					<OsTopbarBreadcrumbsTargetContext.Provider value={breadcrumbs}>
						<OsTopbarActionsTargetContext.Provider value={actions}>
							<CanvasPage workspaceId={workspaceId} />
						</OsTopbarActionsTargetContext.Provider>
					</OsTopbarBreadcrumbsTargetContext.Provider>
				</QueryClientProvider>,
			);
		});
	rerender();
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
		rerender,
		leave: () => act(() => root.render(null)),
	};
}

function renderPage(workspaceId = WORKSPACE_ID): HTMLElement {
	return createPageHarness(workspaceId).container;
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

/**
 * Opens a workpiece from the Resources pane. A bare URL opens the
 * workspace's app on its own, so these start from Resources.
 */
async function openDoc(label: string): Promise<HTMLElement> {
	routing.search = { pane: "resources" };
	const container = renderPage();
	await flush();
	const isApp = [...container.querySelectorAll("[data-workspace-app] h3")].some(
		(title) => title.textContent === label,
	);
	click(isApp ? appOpenButton(container, label) : findButton(container, label));
	await flush();
	return container;
}

beforeEach(() => {
	signedIn.permissions = [];
	collaboratorsOpen.mockResolvedValue({ role: "build", isOwner: false });
	for (const namespace of Object.values(osWorkspacesApi)) {
		for (const mock of Object.values(namespace)) {
			mock.mockReset();
		}
	}
	for (const mock of Object.values(osSharesApi.shares)) mock.mockReset();
	osSharesApi.shares.list.mockResolvedValue({ items: [], truncated: false });
	// The header's compute chip reads the org posture through its generated
	// option. Nothing here asserts on it, so it stays pending forever.
	osComputeApi.posture.mockReset();
	osComputeApi.posture.mockReturnValue(new Promise(() => {}));
	for (const mock of Object.values(webPushApi)) mock.mockReset();
	webPushApi.getStatus.mockResolvedValue({
		enabled: false,
		publicKey: null,
		preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
	});
	collab.useCollabDoc.mockReset();
	replaceWithCanonical.mockReset().mockResolvedValue({ ok: true });
	// THE DEFAULT ROOM HAS NOTHING UNACKNOWLEDGED, which is what makes Commit live: a client
	// holding unsent keystrokes has no stream position to commit from, and the panel refuses.
	collabCommit.unacknowledged = false;
	collabCommit.basis = { text: "", position: { generation: 0, revision: 0 } };
	collabCommit.commitBasis.mockReset();
	collabCommit.commitBasis.mockImplementation(() =>
		collabCommit.unacknowledged ? null : collabCommit.basis,
	);
	collabCommit.groundCommit.mockReset();
	chatHarness.onSelect = null;
	chatHarness.onConversationCreated = null;
	chatHarness.onSendMessageReady = null;
	window.sessionStorage.clear();
	routing.navigate.mockReset();
	routing.search = {};
	archiveToasts.message.mockClear();
	archiveToasts.info.mockClear();
	mockCollab({ initial: docJson(baseContent) });
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

async function commit(container: HTMLElement) {
	click(findButton(container, "Save"));
	click(findButton(container, "Save now"));
	await flush();
}

it.each([
	{ key: "k", metaKey: true },
	{ key: "p", ctrlKey: true },
])(
	"toggles quick search once per press of $key and ignores composition",
	async (shortcut) => {
		mockLists();
		renderPage();
		await flush();

		const palette = () => document.querySelector("[data-mock-command-palette]");
		const press = (options?: KeyboardEventInit) => {
			const event = new KeyboardEvent("keydown", {
				...shortcut,
				bubbles: true,
				cancelable: true,
				...options,
			});
			act(() => {
				(document.activeElement ?? document.body).dispatchEvent(event);
			});
			return event.defaultPrevented;
		};

		expect(press({ isComposing: true })).toBe(false);
		expect(palette()).toBeNull();
		expect(press()).toBe(true);
		await flush();
		expect(palette()).not.toBeNull();
		expect(press({ repeat: true })).toBe(true);
		expect(palette()).not.toBeNull();
		expect(press()).toBe(true);
		expect(palette()).toBeNull();
	},
);

it("renders the workspace trail and working pane controls in the shell", async () => {
	mockLists();
	const { container, topbar, leave } = createPageHarness();
	await flush();

	expect(topbar.querySelector('[aria-current="page"]')?.textContent).toBe(
		"Ops room",
	);
	const files = topbar.querySelector(
		'button[aria-controls="workspace-outputs-panel"]',
	);
	expect(files).not.toBeNull();
	const expanded = files?.getAttribute("aria-expanded");
	click(files!);
	expect(files?.getAttribute("aria-expanded")).not.toBe(expanded);
	expect(
		container
			.querySelector(".canvas-surface")
			?.classList.contains("max-w-none"),
	).toBe(true);
	leave();
	expect(topbar.textContent).toBe("");
});

it("keeps a pending blueprint update open on Escape so a failure stays visible", async () => {
	mockLists();
	const { workspaces, blueprints, gadgets } = osWorkspacesApi;
	gadgets.list.mockResolvedValue({ items: [], truncated: false });
	workspaces.list.mockResolvedValue({
		items: [
			workspaceFixture({
				sourceBlueprintId: "reporting-blueprint",
				sourceBlueprintRevisionNumber: 1,
			}),
		],
		truncated: false,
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

it("retries the connected sources read when Retry is clicked", () => {
	mockLists();
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(() => {
		act(() => root.unmount());
		client.clear();
		container.remove();
	});
	const refetch = vi.fn().mockResolvedValue(undefined);
	const emptyList = {
		data: { items: [] },
		isError: false,
		isFetching: false,
		isPending: false,
		error: null,
		refetch: vi.fn(),
	};
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<CanvasResourceRail
					workspaceId={WORKSPACE_ID}
					workspaces={{ ...emptyList, data: { items: [{ id: WORKSPACE_ID }] } }}
					gadgets={emptyList}
					outputs={emptyList}
					resources={{
						...emptyList,
						data: undefined,
						isError: true,
						error: new Error("Sources read failed"),
						refetch,
					}}
					selectedDoc={null}
					onSelectGadget={vi.fn()}
					onSelectOutput={vi.fn()}
				/>
			</QueryClientProvider>,
		);
	});
	const sources = container.querySelector('[aria-label="Connected sources"]')!;
	click(findButton(sources, "Retry"));
	expect(refetch).toHaveBeenCalledOnce();
});

it("keeps the newer document selected when the chat output refetch resolves", async () => {
	mockLists();
	const newerDoc = outputFixture({
		id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
		title: "Another document",
	});
	osWorkspacesApi.outputs.list.mockResolvedValue({
		items: [newerDoc],
		truncated: false,
	});
	osWorkspacesApi.gadgets.get.mockResolvedValue({
		gadget: gadgetFixture(),
		currentRevision: gadgetRevisionFixture(),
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
		container.querySelector('[role="tab"][aria-selected="true"]')?.id;
	const newerTabId = `canvas-workpiece-tab-output%3A${newerDoc.id}`;
	expect(selectedTab()).toBe(newerTabId);
	refresh.resolve({ items: [newerDoc, outputFixture()], truncated: false });
	await flush();
	expect(selectedTab()).toBe(newerTabId);
});

it("opens an older output from a shared link after its first detail read fails", async () => {
	mockLists();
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
	const tabs = [...container.querySelectorAll('[role="tab"]')].map(
		(tab) => tab.id,
	);
	expect(tabs).toContain(`canvas-workpiece-tab-gadget%3A${GADGET_ID}`);
	expect(tabs).not.toContain(
		`canvas-workpiece-tab-gadget%3A${archivedGadgetId}`,
	);
});

it.each([
	{ status: "archived" },
	{ workspaceId: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
] satisfies Partial<OsOutput>[])(
	"refuses a deep-linked output outside the truncated list when detail returns %j",
	async (output) => {
		mockLists();
		osWorkspacesApi.outputs.list.mockResolvedValue({
			items: [],
			truncated: true,
		});
		osWorkspacesApi.outputs.get.mockResolvedValue({
			output: outputFixture(output),
		});
		routing.search = { workpiece: `output:${OUTPUT_ID}` };

		const container = renderPage();
		await flush();
		expect(container.textContent).toContain(
			"This output is not in this workspace",
		);
		expect(container.querySelector("[data-canvas-output-view]")).toBeNull();
	},
);

it("shows one document loader, then only the load error with Retry", async () => {
	mockLists();
	const room = collab.useCollabDoc.getMockImplementation()!;
	collab.useCollabDoc.mockImplementation((input) => ({
		...room(input),
		session: null,
		status: "connecting",
	}));
	const load = Promise.withResolvers<never>();
	osWorkspacesApi.gadgets.get
		.mockReturnValueOnce(load.promise)
		.mockRejectedValue(new Error("Document read failed"));

	const container = await openDoc("Report gadget");
	const loaders = () =>
		container.querySelectorAll('[aria-label="Loading document"]');
	expect(loaders()).toHaveLength(1);

	load.reject(new Error("Document read failed"));
	await flush();
	expect(loaders()).toHaveLength(0);
	const error = container.querySelector('[data-slot="load-error"]')!;
	expect(error.textContent).toContain("The document is unavailable");
	click(findButton(error, "Retry"));
	await flush();
	expect(osWorkspacesApi.gadgets.get).toHaveBeenCalledTimes(2);
	expect(loaders()).toHaveLength(0);
});

it("shows restricted source help with an overridden document error message", async () => {
	mockLists();
	osWorkspacesApi.gadgets.get.mockRejectedValue({
		code: "FORBIDDEN",
		message: "Ask the workspace owner for access.",
		data: { reason: "output_source_access" },
	});

	const container = await openDoc("Report gadget");
	await vi.waitFor(() => {
		expect(container.textContent).toContain(
			"This document uses restricted sources.",
		);
	});
});

it("shows the author and time of a pending suggestion and copies its ID", async () => {
	mockLists();
	const revision = gadgetRevisionFixture();
	osWorkspacesApi.gadgets.get.mockResolvedValue({
		gadget: gadgetFixture(),
		currentRevision: revision,
	});
	const id = "8eb7995a-af92-4a56-8020-802af988d20a";
	const createdAt = new Date(Date.now() - 5 * 60_000).toISOString();
	osWorkspacesApi.collaboration.list.mockResolvedValue({
		items: [
			{
				id,
				baseRevisionId: revision.id,
				baseRevision: revision.revision,
				status: "open",
				sourceKind: "agent_session",
				sourceId: "codex:editor",
				content: revision.manifest,
				sequence: 0,
				createdAt,
				createdByKind: "external_agent",
				createdByName: "Editorial Assistant",
				resultRevision: null,
			},
		],
		truncated: false,
	});

	const container = await openDoc("Report gadget");
	const time = container.querySelector(`time[datetime="${createdAt}"]`);
	expect(time?.parentElement?.textContent).toContain(
		"Proposed by Editorial Assistant",
	);
	expect(time?.textContent).toBe("5m ago");
	expect(time?.getAttribute("title")).toBeTruthy();

	click(findButton(container, "Technical details"));
	expect(container.textContent).not.toContain(id);
	const writeText = vi
		.spyOn(navigator.clipboard, "writeText")
		.mockResolvedValue();
	try {
		click(findButton(container, "Copy suggestion ID"));
		await flush();
		expect(writeText).toHaveBeenCalledWith(id);
	} finally {
		writeText.mockRestore();
	}
});

it("blocks conflicting suggestion actions and only shows the latest error", async () => {
	mockLists();
	const revision = gadgetRevisionFixture();
	mockCollab({
		initial: docJson(revision.manifest),
		canonicalRevision: revision.revision,
	});
	osWorkspacesApi.gadgets.get.mockResolvedValue({
		gadget: gadgetFixture(),
		currentRevision: revision,
	});
	const proposal = {
		baseRevisionId: revision.id,
		baseRevision: revision.revision,
		sourceKind: "agent_session",
		sourceId: "codex:editor",
		content: revision.manifest,
		sequence: 0,
		createdAt: new Date().toISOString(),
		createdByKind: "external_agent",
		createdByName: "Editorial Assistant",
		resultRevision: null,
	};
	const { list, merge, reject } = osWorkspacesApi.collaboration;
	list.mockResolvedValue({
		items: [
			{
				...proposal,
				id: "8eb7995a-af92-4a56-8020-802af988d20a",
				status: "accepted",
			},
			{
				...proposal,
				id: "8eb7995a-af92-4a56-8020-802af988d20b",
				status: "open",
			},
		],
		truncated: false,
	});
	reject.mockRejectedValueOnce(new Error("Rejection failed"));
	const applyRequest = Promise.withResolvers<never>();
	merge.mockReturnValueOnce(applyRequest.promise);
	const container = await openDoc("Report gadget");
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
	expect(apply.getAttribute("aria-busy")).toBe("true");
	expect(approve.disabled).toBe(true);
	expect(rejectChange.disabled).toBe(true);
	expect(rejectChange.hasAttribute("aria-busy")).toBe(false);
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
	expect(container.textContent).not.toContain(
		"Could not complete your decision",
	);
});

describe("gadget commit", () => {
	it("pins a gadget commit to the room's revision when a newer one landed out of band", async () => {
		mockLists();
		// THE FOUR STEPS. (1) The room seeded at revision 5 and is grounded there.
		// (2) Revision 6 landed out of band -- a CanvasProposals merge, a tedi tool
		// edit, the API. (3) The document query refetched and now reports 6.
		// (4) The user commits.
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

		const container = await openDoc("Report gadget");
		await commit(container);

		// Pinned to the QUERY, this commit would carry `expectedRevision: 6`, the
		// compare-and-swap would PASS, and revision 7 would be written from
		// revision-5 text with revision 6 destroyed -- silently and permanently.
		// The `unchanged` content hash does not catch it: the text genuinely
		// differs. Pinned to the ROOM, it carries 5 and the store refuses.
		expect(osWorkspacesApi.gadgets.revise).toHaveBeenCalledWith(
			expect.objectContaining({ expectedRevision: 5 }),
		);
		expect(container.textContent).toContain("Someone saved a newer version");
		expect(container.textContent).toContain(
			"Your changes were not saved and are still here",
		);
	});

	it("commits the SESSION's text, not a copy the panel happens to be holding", async () => {
		mockLists();
		osWorkspacesApi.gadgets.get.mockResolvedValue({
			gadget: gadgetFixture(),
			currentRevision: gadgetRevisionFixture({ revision: 3 }),
		});
		osWorkspacesApi.gadgets.revise.mockResolvedValue({
			gadget: gadgetFixture(),
			revision: gadgetRevisionFixture({ revision: 4 }),
		});
		const session = mockCollab({
			initial: docJson(gadgetRevisionFixture().manifest),
		});
		const container = await openDoc("Report gadget");

		// A LOCAL keystroke: the editor writes straight through the session and
		// nothing republishes, so the panel's own `docText` mirror still holds the
		// text from before. A commit path that reads that mirror instead of the
		// session commits STALE TEXT for every gadget edit -- and every existing
		// test passes, because they all drive changes through `remote`, which does
		// republish.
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

	it("never commits without a basis: Commit waits while the room is still saving", async () => {
		mockLists();
		osWorkspacesApi.gadgets.get.mockResolvedValue({
			gadget: gadgetFixture(),
			currentRevision: gadgetRevisionFixture({ revision: 3 }),
		});
		osWorkspacesApi.gadgets.revise.mockResolvedValue({
			gadget: gadgetFixture(),
			revision: gadgetRevisionFixture({ revision: 4 }),
		});
		// The client holds unacknowledged edits, so no stream position describes the text on
		// screen. COMMITTING ANYWAY IS THE WEDGE: the revision lands, the room stays grounded on
		// the one it superseded, the refetch is refused as `edited`, and the only action left is
		// the destructive Replace -- which a reload does not clear, because a fresh session
		// re-observes the same stamp.
		mockCollab({
			initial: docJson(gadgetRevisionFixture({ revision: 3 }).manifest),
			unacknowledged: true,
		});

		const container = await openDoc("Report gadget");

		expect(findButton(container, "Save").disabled).toBe(true);
		// Transient and self-clearing, and it READS that way: not a refusal, not a dead button.
		expect(container.textContent).toContain("Sending your latest edits…");
		expect(
			container.querySelector("[data-canvas-commit-waiting]"),
		).not.toBeNull();
		// Nothing was written, so there is nothing to be wedged on...
		expect(osWorkspacesApi.gadgets.revise).not.toHaveBeenCalled();
		expect(collabCommit.groundCommit).not.toHaveBeenCalled();
		// ...and the user is NOT looking at a destructive escape.
		expect(container.querySelector("[data-canonical-recovery]")).toBeNull();
		expect(container.textContent).not.toContain("is behind revision");
	});
});

describe("adopting a newer canonical revision", () => {
	it("never silently replaces an edited room: it blocks Commit and requires two steps", async () => {
		mockLists();
		osWorkspacesApi.gadgets.get.mockResolvedValue({
			gadget: gadgetFixture(),
			currentRevision: gadgetRevisionFixture({ revision: 6 }),
		});
		mockCollab({
			initial: docJson(gadgetRevisionFixture({ revision: 5 }).manifest),
			canonicalRevision: 5,
			recoveryRequired: true,
		});

		const container = await openDoc("Report gadget");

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
