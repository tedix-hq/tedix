import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { getFile, removeResource } = vi.hoisted(() => ({
	getFile: vi.fn(),
	removeResource: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { resources: { getFile, remove: removeResource } },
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

async function renderSourceCards(check: (host: HTMLElement) => Promise<void>) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();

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
		await check(host);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
}

it("announces an open failure after the list and keeps only list items inside it", async () => {
	getFile.mockRejectedValueOnce(new Error("File unavailable"));
	await renderSourceCards(async (host) => {
		await act(async () => button(host, "Open")!.click());
		const list = host.querySelector('ul[aria-label="Connected sources"]')!;
		expect(Array.from(list.children, (child) => child.tagName)).toEqual(["LI"]);
		const alert = list.nextElementSibling;
		expect(alert?.getAttribute("role")).toBe("alert");
		expect(alert?.textContent).toBe("Could not open plan.pdf.");
	});
});

it("confirms before removing a file; Cancel calls nothing and Remove calls once", async () => {
	removeResource.mockResolvedValue({});
	const dialog = () => document.querySelector('[role="alertdialog"]');
	await renderSourceCards(async (host) => {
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
	});
});
