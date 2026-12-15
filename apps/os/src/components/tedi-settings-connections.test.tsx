import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const pending = () => new Promise<never>(() => {});

vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/query-options/connections", () => ({
	connectionProvidersQueryOptions: () => ({
		queryKey: ["test-providers"],
		queryFn: pending,
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		connections: {
			getTediConnections: {
				queryOptions: () => ({
					queryKey: ["test-tedi-connections"],
					queryFn: pending,
				}),
			},
		},
	},
	osQueryKeys: { connections: () => ["test-connections"] },
}));

import { TediConnectionsSection } from "./tedi-settings-connections";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

it("shows a labelled loading indicator while providers and connections are pending", async () => {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<TediConnectionsSection tediId="tedi-1" canManage />
			</QueryClientProvider>,
		),
	);
	expect(
		container.querySelector(
			'[role="status"][aria-label="Loading connections"]',
		),
	).not.toBeNull();
	expect(
		container.querySelector('[aria-label="API key providers"]'),
	).toBeNull();
});
