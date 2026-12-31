import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { detailFn, resourcesFn } = vi.hoisted(() => ({
	detailFn: vi.fn(),
	resourcesFn: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { osAppRuntime: {}, osWorkspaces: { resources: {} } },
	osChatMutationApi: {},
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osAppRuntime: {
			listTriggers: {
				queryOptions: () => ({
					queryKey: ["listTriggers"],
					queryFn: async () => ({ items: [] }),
				}),
				key: () => ["listTriggers"],
			},
		},
	},
}));
vi.mock("@/lib/query-options/workspace-apps", () => ({
	canvasGadgetDetailQueryOptions: () => ({
		queryKey: ["gadgetDetail"],
		queryFn: detailFn,
	}),
}));
vi.mock("@/lib/query-options/workspaces", () => ({
	workspaceResourcesQueryOptions: () => ({
		queryKey: ["workspaceResources"],
		queryFn: resourcesFn,
	}),
}));

import { WorkspaceAppConnections } from "./workspace-app-connections";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceAppConnections
					workspaceId="w"
					gadgetId="g"
					onConnect={() => {}}
				/>
			</QueryClientProvider>,
		);
	});
	return { host, root };
}

async function settle() {
	for (let i = 0; i < 3; i++)
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
}

afterEach(() => {
	document.body.innerHTML = "";
	vi.clearAllMocks();
});

describe("Used by this app loading and error states", () => {
	it("shows a loading indicator while the requests are pending", async () => {
		detailFn.mockReturnValue(new Promise(() => {}));
		resourcesFn.mockReturnValue(new Promise(() => {}));
		const { host, root } = await mount();
		expect(
			host.querySelector(
				'[role="status"][aria-label="Loading what this app uses"]',
			),
		).not.toBeNull();
		expect(host.textContent).not.toContain("No files or accounts");
		act(() => root.unmount());
	});

	it("shows a retryable error that refetches both requests", async () => {
		detailFn.mockRejectedValueOnce(new Error("boom"));
		resourcesFn.mockResolvedValue({ items: [] });
		const { host, root } = await mount();
		await settle();
		expect(host.textContent).toContain("could not be loaded");
		expect(host.querySelector('[role="status"]')).toBeNull();
		expect(host.textContent).not.toContain("No files or accounts");

		detailFn.mockResolvedValue({
			currentRevision: { manifest: { entry: "main.ts" } },
		});
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		await act(async () => retry?.click());
		await settle();
		expect(detailFn).toHaveBeenCalledTimes(2);
		expect(resourcesFn).toHaveBeenCalledTimes(2);
		expect(host.textContent).not.toContain("could not be loaded");
		expect(host.textContent).toContain(
			"No files or accounts are connected to this app",
		);
		act(() => root.unmount());
	});
});
