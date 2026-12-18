import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { act, useState, type ReactNode } from "react";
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
	workspaces: {
		list: vi.fn(),
		restore: vi.fn(),
		delete: vi.fn(),
		update: vi.fn(),
		archive: vi.fn(),
		activity: vi.fn(),
		personal: vi.fn(async () => ({
			workspace: null,
			created: false,
			choices: [],
		})),
	},
	outputs: { list: vi.fn() },
	gadgets: { list: vi.fn(), restore: vi.fn(), delete: vi.fn() },
	collaboration: { list: vi.fn() },
	workspacePreferences: {
		list: vi.fn(),
		setFavorite: vi.fn(),
	},
	blueprints: {
		list: vi.fn(),
		gallery: vi.fn(),
		instantiateFromGallery: vi.fn(),
	},
}));
const navigate = vi.hoisted(() => vi.fn());

const shares = vi.hoisted(() => ({ list: vi.fn(), revoke: vi.fn() }));
const unread = vi.hoisted(() => ({ summary: vi.fn(), markRead: vi.fn() }));
const webPush = vi.hoisted(() => ({
	getStatus: vi.fn(),
	setPreferences: vi.fn(),
}));
const collaborators = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: api,
		osShares: { shares },
		osCollaborators: collaborators,
		// The settings dialog's default-tedi picker reads the tedi roster.
		tedis: { list: vi.fn(async () => ({ data: [], total: 0 })) },
		webPush,
		workspaceUnread: {
			summary: unread.summary,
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
			markRead: unread.markRead,
			markAllRead: vi.fn(async () => ({ ok: true })),
		},
	},
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
}));
vi.mock("@/components/workspace-share-dialog", () => ({
	WorkspaceShareDialog: () => null,
}));
vi.mock("@/components/shared-workspaces-list", () => ({
	SharedWorkspacesList: () => null,
}));
vi.mock("@/components/canvas-workspace-controls", () => ({
	CanvasWorkspaceControls: ({
		onSelected,
	}: {
		onSelected: (id: string) => void;
	}) => (
		<button type="button" onClick={() => onSelected(WORKSPACE_ID)}>
			New workspace
		</button>
	),
}));

import { SidebarProvider } from "./kumo/sidebar";
import { OsSidebarWorkspaces } from "./os-sidebar-workspaces";
import { WorkspaceLibraryPage } from "./workspace-library-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WORKSPACE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND_WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function workspace(overrides: Partial<OsWorkspace> = {}): OsWorkspace {
	return {
		id: WORKSPACE_ID,
		organizationId: "org-1",
		name: "Revenue Ops",
		description: "Weekly revenue reporting",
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

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

function click(element: Element) {
	act(() => {
		element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

function setFieldValue(field: HTMLInputElement, value: string) {
	act(() => {
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		setter?.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function WorkspaceLibraryTestPage() {
	const [view, setView] = useState<"active" | "archived">("active");
	return <WorkspaceLibraryPage view={view} onViewChange={setView} />;
}

async function renderPage(page: ReactNode = <WorkspaceLibraryTestPage />) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={queryClient}>{page}</QueryClientProvider>,
		);
	});
	await flush();
	return { container, root };
}

beforeEach(() => {
	vi.clearAllMocks();
	api.gadgets.list.mockResolvedValue({ items: [], truncated: false });
	api.blueprints.gallery.mockResolvedValue({ items: [] });
	unread.summary.mockResolvedValue({ total: 0, workspaces: [] });
	unread.markRead.mockImplementation(
		async ({ workspaceId }: { workspaceId: string }) => ({
			workspaceId,
			chat: 0,
			files: 0,
			total: 0,
			fileIds: [],
			notifyingConversationIds: [],
			conversations: [],
		}),
	);
	webPush.getStatus.mockResolvedValue({
		enabled: true,
		publicKey: "B".repeat(87),
		preferences: { mutedProjectIds: [], mutedWorkspaceIds: [] },
	});
	webPush.setPreferences.mockResolvedValue({
		mutedProjectIds: [],
		mutedWorkspaceIds: [],
	});
	api.workspaces.list.mockResolvedValue({
		items: [
			workspace(),
			workspace({
				id: SECOND_WORKSPACE_ID,
				name: "Support Desk",
				description: "Customer triage",
			}),
		],
		truncated: false,
	});
	api.workspacePreferences.list.mockResolvedValue({
		items: [
			{
				workspaceId: WORKSPACE_ID,
				favorite: true,
				lastOpenedAt: "2026-08-17T12:00:00.000Z",
				updatedAt: "2026-08-17T12:00:00.000Z",
			},
		],
	});
	api.workspacePreferences.setFavorite.mockImplementation(
		async (input: { workspaceId: string; favorite: boolean }) => ({
			preference: {
				...input,
				lastOpenedAt: null,
				updatedAt: "2026-10-21T12:00:00.000Z",
			},
		}),
	);
	api.blueprints.list.mockResolvedValue({
		items: [
			{
				id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				name: "Revenue Ops Starter",
				description: "A governed reporting workspace",
				status: "published",
			},
		],
		truncated: false,
	});
});

afterEach(() => {
	document.body.innerHTML = "";
});

describe("OsSidebarWorkspaces", () => {
	it.each([
		{ failedWorkspaces: true, failedPreferences: false },
		{ failedWorkspaces: false, failedPreferences: true },
		{ failedWorkspaces: true, failedPreferences: true },
	])(
		"retries only failed queries ($failedWorkspaces, $failedPreferences)",
		async ({ failedWorkspaces, failedPreferences }) => {
			const failure = new Error("Workspace request failed");
			if (failedWorkspaces) api.workspaces.list.mockRejectedValueOnce(failure);
			if (failedPreferences)
				api.workspacePreferences.list.mockRejectedValueOnce(failure);

			const { container, root } = await renderPage(
				<SidebarProvider>
					<OsSidebarWorkspaces />
				</SidebarProvider>,
			);
			try {
				const retry = container.querySelector(
					'button[aria-label="Retry workspace shortcuts"]',
				);
				if (!retry) throw new Error("Workspace shortcuts Retry missing");
				expect(container.textContent).toContain(
					"Workspace shortcuts unavailable.",
				);

				click(retry);
				await flush();

				expect(api.workspaces.list).toHaveBeenCalledTimes(
					failedWorkspaces ? 2 : 1,
				);
				expect(api.workspacePreferences.list).toHaveBeenCalledTimes(
					failedPreferences ? 2 : 1,
				);
				expect(container.textContent).toContain("Revenue Ops");
				expect(container.textContent).not.toContain(
					"Workspace shortcuts unavailable.",
				);
			} finally {
				act(() => root.unmount());
			}
		},
	);
});

describe("WorkspaceLibraryPage", () => {
	it("shows more loaded workspaces and waits for server search before declaring no match", async () => {
		const loaded = Array.from({ length: 16 }, (_, index) =>
			workspace({
				id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
				name: `Loaded workspace ${index + 1}`,
			}),
		);
		const searchResult = Promise.withResolvers<{
			items: OsWorkspace[];
			truncated: boolean;
		}>();
		api.workspaces.list.mockImplementation(
			async ({ search }: { search?: string }) =>
				search ? searchResult.promise : { items: loaded, truncated: true },
		);
		const { container, root } = await renderPage();
		try {
			expect(container.textContent).toContain("Showing 15 of 16 workspaces");
			const showMore = Array.from(container.querySelectorAll("button")).find(
				(button) => button.textContent === "Show more",
			);
			if (!showMore) throw new Error("Show more button missing");
			click(showMore);
			expect(container.textContent).toContain("Showing 16 of 16 workspaces");

			const search = container.querySelector<HTMLInputElement>(
				'input[aria-label="Search workspaces"]',
			);
			if (!search) throw new Error("Workspace search missing");
			vi.useFakeTimers();
			try {
				setFieldValue(search, "Remote team");
				await act(() => vi.advanceTimersByTimeAsync(250));
			} finally {
				vi.useRealTimers();
			}
			expect(api.workspaces.list.mock.lastCall?.[0]).toMatchObject({
				search: "Remote team",
			});
			expect(container.textContent).not.toContain("No matching workspaces");

			searchResult.resolve({
				items: [workspace({ id: SECOND_WORKSPACE_ID, name: "Remote team" })],
				truncated: false,
			});
			await flush();
			expect(
				container.querySelector(`a[href="/workspace/${SECOND_WORKSPACE_ID}"]`)
					?.textContent,
			).toContain("Remote team");
		} finally {
			act(() => root.unmount());
		}
	});

	async function openDelete(archivedWorkspace: OsWorkspace) {
		api.workspaces.list.mockImplementation(async (input: { status?: string }) =>
			input.status === "archived"
				? { items: [archivedWorkspace], truncated: false }
				: { items: [workspace()], truncated: false },
		);
		const rendered = await renderPage();
		const archivedTab = Array.from(
			rendered.container.querySelectorAll("button"),
		).find((button) => button.textContent?.trim() === "Archived");
		if (!archivedTab) throw new Error("Archived view missing");
		click(archivedTab);
		await flush();
		const menu = rendered.container.querySelector(
			`button[aria-label="Actions for ${archivedWorkspace.name}"]`,
		);
		if (!menu) throw new Error("Workspace actions missing");
		click(menu);
		await flush();
		const remove = Array.from(
			document.querySelectorAll('[role="menuitem"]'),
		).find((item) => item.textContent?.trim() === "Delete permanently");
		if (!remove) throw new Error("Delete action missing");
		click(remove);
		await flush();
		const dialog = document.querySelector('[role="alertdialog"]');
		if (!dialog) throw new Error("Delete dialog missing");
		const action = (label: string) => {
			const match = Array.from(dialog.querySelectorAll("button")).find(
				(button) => button.textContent?.trim() === label,
			);
			if (!match) throw new Error(`button not found: ${label}`);
			return match;
		};
		return { ...rendered, dialog, action };
	}

	it("deletes an archived workspace after its name is typed, turning links off first", async () => {
		const archivedWorkspace = workspace({
			id: SECOND_WORKSPACE_ID,
			name: "Work",
			status: "archived",
		});
		api.collaboration.list.mockResolvedValue({ items: [], truncated: false });
		shares.list.mockResolvedValue({
			items: [
				{
					id: "share-live",
					revokedAt: null,
					disabledAt: null,
					expiresAt: null,
				},
				{
					id: "share-gone",
					revokedAt: "2026-10-01T00:00:00.000Z",
					disabledAt: null,
					expiresAt: null,
				},
			],
		});
		shares.revoke.mockResolvedValue({});
		api.workspaces.delete.mockResolvedValue({ deleted: true });
		const { container, dialog, action, root } =
			await openDelete(archivedWorkspace);

		const text = dialog.textContent ?? "";
		expect(text).toContain("Deleted for good");
		expect(text).toContain("Its apps, with every saved version");
		expect(text).toContain(
			"Its documents, sheets and slides, with every saved version",
		);
		expect(text).toContain("Kept");
		expect(text).toContain("1 share link is still on");
		const confirm = action("Turn off links and delete");
		expect(confirm.disabled).toBe(true);

		const field = dialog.querySelector("input");
		if (!(field instanceof HTMLInputElement)) throw new Error("name field");
		setFieldValue(field, "Wor");
		expect(confirm.disabled).toBe(true);
		setFieldValue(field, "Work");
		expect(confirm.disabled).toBe(false);
		// A real click is cancelable, so the button does not also submit the form.
		act(() => confirm.click());
		await flush();

		expect(shares.revoke).toHaveBeenCalledTimes(1);
		expect(shares.revoke).toHaveBeenCalledWith({ shareId: "share-live" });
		expect(api.workspaces.delete).toHaveBeenCalledWith({
			workspaceId: SECOND_WORKSPACE_ID,
		});
		expect(shares.revoke.mock.invocationCallOrder[0]).toBeLessThan(
			api.workspaces.delete.mock.invocationCallOrder[0] ?? 0,
		);
		expect(container.textContent).toContain("Work was deleted permanently.");
		act(() => root.unmount());
	});
});
