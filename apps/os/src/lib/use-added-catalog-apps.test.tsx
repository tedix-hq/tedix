import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useAddedCatalogApps } from "./use-added-catalog-apps";

const apps = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { apps } }));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
	const added = useAddedCatalogApps();
	return added.isPending ? "loading" : added.byCatalogId.get("catalog-late");
}

// An app past the first page would otherwise be offered to add a second time.
it("finds an added app on a later page of the installed apps", async () => {
	apps.list.mockImplementation(async ({ offset }: { offset: number }) => ({
		data:
			offset === 0
				? [{ id: "app-custom", catalogAppId: null }]
				: [{ id: "app-late", catalogAppId: "catalog-late" }],
		pagination: { limit: 100, offset, hasMore: offset === 0 },
	}));
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<Probe />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => expect(host.textContent).toBe("app-late"));
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
