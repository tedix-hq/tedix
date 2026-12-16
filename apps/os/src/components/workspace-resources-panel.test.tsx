import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { listResources, removeResource } = vi.hoisted(() => ({
	listResources: vi.fn(),
	removeResource: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			resources: { list: listResources, remove: removeResource },
			work: { listProjects: async () => ({ items: [] }) },
		},
		connections: {
			getUserConnections: async () => ({ data: [] }),
			getConnectionsOverview: async () => ({ rows: [] }),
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

import { WorkspaceResourcesPanel } from "./workspace-resources-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function button(container: ParentNode, label: string) {
	return [...container.querySelectorAll("button")].find(
		(button) => button.textContent === label,
	);
}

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
		expect(dialog()?.textContent).toContain("Remove “Quarterly notes”?");
		expect(removeResource).not.toHaveBeenCalled();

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
			expect(dialog()?.querySelector("[data-confirm-error]")?.textContent).toBe(
				conflict,
			);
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
