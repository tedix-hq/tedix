import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { removeResource } = vi.hoisted(() => ({ removeResource: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { resources: { remove: removeResource } },
		connections: { getConnectionsOverview: async () => ({ rows: [] }) },
	},
}));
vi.mock("@/lib/query-options/connections", () => ({
	connectionProvidersQueryOptions: () => ({
		queryKey: ["providers"],
		queryFn: async () => ({ data: [] }),
	}),
}));

import { WorkspaceSourceCards } from "./workspace-source-cards";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function button(container: ParentNode, label: string) {
	return [...container.querySelectorAll("button")].find(
		(button) => button.textContent === label,
	);
}

it("confirms before removing a file; Cancel calls nothing and Remove calls once", async () => {
	const source = {
		id: "resource-1",
		name: "plan.pdf",
		providerId: "tedix",
		resourceType: "file",
		providerResourceId: "file-1",
		connectionScope: "tenant",
		metadata: {},
		updatedAt: "2026-12-01T10:00:00.000Z",
	} as const;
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
					<WorkspaceSourceCards
						sources={[source]}
						onOpenOutput={() => {}}
						workspaceId="workspace-1"
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => button(host, "Remove")!.click());
		expect(dialog()?.textContent).toContain("Remove “plan.pdf”?");
		expect(removeResource).not.toHaveBeenCalled();

		await act(async () => button(dialog()!, "Cancel")!.click());
		expect(removeResource).not.toHaveBeenCalled();

		await act(async () => button(host, "Remove")!.click());
		await act(async () => button(dialog()!, "Remove")!.click());
		expect(removeResource).toHaveBeenCalledExactlyOnceWith({
			workspaceId: "workspace-1",
			resourceId: source.id,
			expectedUpdatedAt: source.updatedAt,
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
