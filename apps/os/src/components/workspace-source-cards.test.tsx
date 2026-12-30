import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const { getFile, removeResource } = vi.hoisted(() => ({
	getFile: vi.fn(),
	removeResource: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { resources: { getFile, remove: removeResource } },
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

afterEach(() => {
	vi.restoreAllMocks();
	getFile.mockReset();
});

it("opens a tab during the click and navigates it once the file URL arrives", async () => {
	const tab = { opener: window, closed: false, location: { replace: vi.fn() } };
	const open = vi
		.spyOn(window, "open")
		.mockReturnValue(tab as unknown as Window);
	const file = Promise.withResolvers<{ url: string }>();
	getFile.mockReturnValueOnce(file.promise);

	await renderSourceCards(async (host) => {
		await act(async () => {
			button(host, "Open")!.click();
			expect(open).toHaveBeenCalledExactlyOnceWith("about:blank", "_blank");
		});
		expect(tab.opener).toBeNull();
		expect(button(host, "Open")?.disabled).toBe(true);
		expect(tab.location.replace).not.toHaveBeenCalled();

		const url = "/api/workspace-files/test/plan.pdf";
		await act(async () => file.resolve({ url }));
		expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(url);
		expect(button(host, "Open")?.disabled).toBe(false);
	});
});

it("closes the blank tab and announces a lookup failure after the list", async () => {
	const tab = { opener: window, close: vi.fn() };
	vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
	getFile.mockRejectedValueOnce(new Error("File unavailable"));
	await renderSourceCards(async (host) => {
		await act(async () => button(host, "Open")!.click());
		expect(tab.close).toHaveBeenCalledTimes(1);
		expect(host.querySelector('ul ~ [role="alert"]')?.textContent).toContain(
			source.name,
		);
	});
});

it("opens the authorized file in place when a new tab is unavailable", async () => {
	vi.spyOn(window, "open").mockReturnValue(null);
	const url = "/api/workspace-files/test/plan.pdf";
	getFile.mockResolvedValueOnce({ url });
	const assign = vi
		.spyOn(window.location, "assign")
		.mockImplementation(() => {});
	await renderSourceCards(async (host) => {
		await act(async () => button(host, "Open")!.click());
		expect(assign).toHaveBeenCalledExactlyOnceWith(url);
	});
});

it("confirms before removing a file; Cancel calls nothing and Remove calls once", async () => {
	removeResource.mockResolvedValue({});
	const dialog = () => document.querySelector('[role="alertdialog"]');
	await renderSourceCards(async (host) => {
		await act(async () => button(host, "Remove")!.click());
		expect(dialog()?.textContent).toContain(source.name);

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
