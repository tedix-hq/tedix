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
		},
	},
}));

import { WorkspaceRunners } from "./workspace-runners";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function button(container: ParentNode, label: string) {
	return [...container.querySelectorAll("button")].find(
		(button) => button.textContent === label,
	);
}

it("shows a resources load error and retries the read", async () => {
	listResources
		.mockRejectedValueOnce(new Error("Resources unavailable"))
		.mockResolvedValueOnce({ items: [] });
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const section = () =>
		host.querySelector('section[aria-label="Tedis and connections"]');

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceRunners workspaceId="workspace-1" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(section()?.querySelector('[role="alert"]')?.textContent).toContain(
				"Tedis and connections could not be loaded",
			),
		);

		await act(async () => button(section()!, "Try again")!.click());
		expect(listResources).toHaveBeenCalledTimes(2);
		await vi.waitFor(() => expect(section()).toBeNull());
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		listResources.mockClear();
	}
});

it("asks before unlinking a runner, and removes the row only on confirm", async () => {
	const resource = {
		id: "resource-1",
		workspaceId: "workspace-1",
		name: "Ops tedi",
		providerId: "tedix",
		resourceType: "tedi",
		providerResourceId: "tedi-1",
		connectionScope: "tenant",
		metadata: {},
		status: "active",
		updatedAt: "2026-12-01T10:00:00.000Z",
	};
	listResources.mockResolvedValueOnce({ items: [resource] });
	listResources.mockResolvedValue({ items: [] });
	removeResource.mockResolvedValue({});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	const dialog = () => document.querySelector('[role="alertdialog"]');

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceRunners workspaceId={resource.workspaceId} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button(host, "Unlink")).toBeDefined());

		await act(async () => button(host, "Unlink")!.click());
		expect(dialog()?.textContent).toContain("Unlink “Ops tedi”?");
		expect(removeResource).not.toHaveBeenCalled();

		await act(async () => button(dialog()!, "Cancel")!.click());
		expect(removeResource).not.toHaveBeenCalled();
		expect(host.textContent).toContain(resource.name);

		await act(async () => button(host, "Unlink")!.click());
		await act(async () => button(dialog()!, "Unlink")!.click());
		expect(removeResource).toHaveBeenCalledExactlyOnceWith({
			workspaceId: resource.workspaceId,
			resourceId: resource.id,
			expectedUpdatedAt: resource.updatedAt,
		});
		await vi.waitFor(() =>
			expect(host.textContent).not.toContain(resource.name),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
