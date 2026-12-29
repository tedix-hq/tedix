import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { installedAppConnectionsQueryOptions } from "@/lib/query-options/connections";

const {
	createResource,
	listResources,
	removeResource,
	getConnectionsOverview,
	getUserConnections,
} = vi.hoisted(() => ({
	createResource: vi.fn(),
	listResources: vi.fn(),
	removeResource: vi.fn(),
	getConnectionsOverview: vi.fn().mockResolvedValue({ rows: [], total: 0 }),
	getUserConnections: vi.fn(async () => ({ data: [] })),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			resources: {
				create: createResource,
				list: listResources,
				remove: removeResource,
			},
			work: { listProjects: async () => ({ items: [] }) },
		},
		connections: {
			getUserConnections,
			getConnectionsOverview,
		},
		projects: { list: async () => ({ data: [] }) },
		tedis: { list: async () => ({ data: [] }) },
		userSettings: {
			getContext: async () => ({ authority: { permissions: [] } }),
		},
		skills: { listByOrg: async () => ({ entries: [] }) },
	},
	osChatMutationApi: {},
}));

vi.mock(import("./calendar-resource-picker"), async (importOriginal) => ({
	...(await importOriginal()),
	CalendarResourcePicker: ({ onSelect }) => (
		<button
			type="button"
			onClick={() =>
				onSelect({
					account: {
						adapter: "google",
						providerId: "google_calendar",
						connectionScope: "user",
						connectionInstanceId: "00000000-0000-4000-8000-000000000001",
						instanceLabel: "Test account",
						accountSubject: null,
					},
					calendar: {
						id: "calendar-1",
						name: "Test calendar",
						timeZone: null,
						canRead: true,
						canWrite: false,
						ownerEmail: null,
						conditionalWrites: false,
					},
				})
			}
		>
			Attach test calendar
		</button>
	),
}));

import { AddResourceDialog } from "./add-resource-dialog";
import { WorkspaceConnectionsBody } from "./canvas-connections";
import { WorkspaceResourcesPanel } from "./workspace-resources-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function button(container: ParentNode, label: string) {
	return [...container.querySelectorAll("button")].find(
		(button) => button.textContent === label,
	);
}

it("shows why a personal connection without an account ID cannot attach a resource", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AddResourceDialog
						workspaceId="workspace-1"
						open
						setOpen={vi.fn()}
						connections={[
							{ appId: "notion", providerName: "Notion", tokenScope: "user" },
						]}
						connectionsLoaded
						refresh={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		const dialog = document.querySelector('[role="dialog"]')!;
		for (const [placeholder, label] of [
			["Choose a connected app", "Notion · Your account"],
			["Choose a resource type", "Document"],
		] as const) {
			await act(async () => button(dialog, placeholder)!.click());
			const option = [
				...document.querySelectorAll<HTMLElement>('[role="option"]'),
			].find((option) => option.textContent === label)!;
			await act(async () => option.click());
		}
		expect(dialog.textContent).toContain("This account stays private");
		await act(async () => {
			for (const [placeholder, value] of [
				["ID from the app", "document-1"],
				["e.g. Research account", "Quarterly notes"],
			] as const) {
				const input = dialog.querySelector(
					`input[placeholder="${placeholder}"]`,
				)!;
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		await act(async () => button(dialog, "Attach resource")!.click());
		await vi.waitFor(() =>
			expect(dialog.querySelector('[role="alert"]')?.textContent).toMatch(
				/personal account/i,
			),
		);
		expect(createResource).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("asks before removing and shows a stale-resource error without removing the row", async () => {
	const resource = {
		id: "resource-1",
		workspaceId: "workspace-1",
		name: "Quarterly notes",
		providerId: "notion",
		resourceType: "document",
		providerResourceId: "document-1",
		connectionScope: "tenant",
		metadata: {},
		status: "active",
		updatedAt: "2026-12-01T10:00:00.000Z",
	};
	const conflict = "Workspace resource changed; reload before removing";
	listResources.mockResolvedValue({ items: [resource] });
	removeResource.mockRejectedValueOnce(
		Object.assign(new Error(conflict), { code: "CONFLICT" }),
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	const dialog = () => document.querySelector('[role="alertdialog"]');

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceResourcesPanel workspaceId={resource.workspaceId} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button(host, "Remove")).toBeDefined());
		await act(async () => button(host, "Remove")!.click());
		expect(dialog()?.textContent).toContain(resource.name);

		await act(async () => button(dialog()!, "Cancel")!.click());
		expect(removeResource).not.toHaveBeenCalled();

		await act(async () => button(host, "Remove")!.click());
		await act(async () => button(dialog()!, "Remove resource")!.click());
		expect(removeResource).toHaveBeenCalledExactlyOnceWith({
			workspaceId: resource.workspaceId,
			resourceId: resource.id,
			expectedUpdatedAt: resource.updatedAt,
		});
		await vi.waitFor(() => {
			expect(dialog()?.textContent).toContain(conflict);
		});
		await act(async () => button(dialog()!, "Cancel")!.click());
		expect(host.textContent).toContain(resource.name);
		expect(button(host, "Remove")).toBeDefined();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("clears a failed calendar attach when the dialog is dismissed and reopened", async () => {
	listResources.mockResolvedValue({ items: [] });
	createResource.mockRejectedValueOnce(new Error("Calendar attach failed"));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	const dialog = () => document.querySelector('[role="dialog"]');

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceResourcesPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await act(async () => button(host, "Choose calendar")!.click());
		await act(async () => button(dialog()!, "Attach test calendar")!.click());
		await vi.waitFor(() =>
			expect(dialog()?.textContent).toContain("Calendar attach failed"),
		);

		await act(async () => {
			dialog()!.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		await vi.waitFor(() => expect(dialog()).toBeNull());

		await act(async () => button(host, "Choose calendar")!.click());
		expect(dialog()!.textContent).not.toContain("Calendar attach failed");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("retries a failed personal account lookup and flags a partial result", async () => {
	listResources.mockResolvedValue({ items: [] });
	getConnectionsOverview.mockClear();
	getUserConnections.mockClear();
	let personalReads = 0;
	getConnectionsOverview.mockImplementation(async ({ scope }) => {
		if (scope === "organization") return { rows: [], total: 0 };
		if (++personalReads === 1) throw new Error("Forced account lookup failure");
		return {
			rows: [
				{
					connectionInstanceId: "drive-1",
					provider: { appId: "google-drive", name: "Google Drive" },
					scope: "user",
					hasStoredGrant: true,
				},
			],
			total: 2,
		};
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceResourcesPanel workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button(host, "Try again")).toBeDefined());
		await act(async () => button(host, "Try again")!.click());
		await vi.waitFor(() => {
			expect(button(host, "Try again")).toBeUndefined();
			expect(host.textContent).toContain("1 of 2 personal accounts");
		});
		expect(getUserConnections).not.toHaveBeenCalled();
		expect(
			getConnectionsOverview.mock.calls.map(([input]) => input.accountChecks),
		).toEqual(["later", "later", "later"]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		getConnectionsOverview.mockResolvedValue({ rows: [], total: 0 });
	}
});

it("lists recorded shared accounts and never checks accounts, even in the opened section", async () => {
	listResources.mockResolvedValue({ items: [] });
	getConnectionsOverview.mockClear();
	getUserConnections.mockClear();
	const shared = (name: string, extra: Record<string, unknown>) => ({
		provider: { appId: name.toLowerCase(), name },
		scope: "tenant",
		references: [],
		...extra,
	});
	const reference = { appId: "app-1", appSlug: "example", source: "app" };
	getConnectionsOverview.mockImplementation(async ({ scope }) => ({
		rows:
			scope === "organization"
				? [
						shared("Notion", { hasStoredGrant: true }),
						shared("Slack", {
							hasStoredGrant: false,
							references: [reference],
						}),
					]
				: [],
		total: 0,
	}));
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: 30_000 } },
	});

	try {
		// Apps has just loaded the same recorded accounts for its setup badges.
		await Promise.all(
			(["personal", "organization"] as const).map((scope) =>
				client.fetchInfiniteQuery(installedAppConnectionsQueryOptions(scope)),
			),
		);
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceConnectionsBody
						workspaceId="workspace-1"
						documentType={null}
					/>
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(button(host, "Manage connected apps")).toBeDefined(),
		);
		await act(async () => button(host, "Manage connected apps")!.click());
		await vi.waitFor(() => {
			const list = host.querySelector("[data-stored-accounts]");
			expect(list?.textContent).toContain("Notion");
			expect(list?.textContent).not.toContain("Slack");
		});
		expect(getUserConnections).not.toHaveBeenCalled();
		expect(
			getConnectionsOverview.mock.calls.map(([input]) => input.accountChecks),
		).toEqual(["later", "later"]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		getConnectionsOverview.mockResolvedValue({ rows: [], total: 0 });
	}
});
