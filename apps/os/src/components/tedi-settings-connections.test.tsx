import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const queryFns = vi.hoisted(() => ({
	providers: (() => new Promise<never>(() => {})) as () => Promise<unknown>,
	connections: (() => new Promise<never>(() => {})) as () => Promise<unknown>,
}));

vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/query-options/connections", () => ({
	connectionProvidersQueryOptions: () => ({
		queryKey: ["test-providers"],
		queryFn: () => queryFns.providers(),
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		connections: {
			getTediConnections: {
				queryOptions: () => ({
					queryKey: ["test-tedi-connections"],
					queryFn: () => queryFns.connections(),
				}),
			},
		},
	},
	osQueryKeys: { connections: () => ["test-connections"] },
}));

import { TediConnectionsSection } from "./tedi-settings-connections";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	queryFns.providers = () => new Promise<never>(() => {});
	queryFns.connections = () => new Promise<never>(() => {});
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

it("shows only the load error, with no provider badges, when connections fail to load", async () => {
	queryFns.providers = async () => ({
		data: [
			{
				appId: "acme",
				name: "Acme",
				connectionType: "api_key",
				description: null,
			},
		],
	});
	queryFns.connections = async () => {
		throw new Error("connections unavailable");
	};
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	cleanups.push(async () => {
		await act(async () => root.unmount());
		container.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<TediConnectionsSection tediId="tedi-1" canManage />
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(container.textContent).toContain("Try again");
	expect(container.textContent).not.toContain("Not connected");
	expect(container.textContent).not.toContain("Add API key");
	expect(container.textContent).not.toContain("No providers");
	expect(
		container.querySelector('[aria-label="API key providers"]'),
	).toBeNull();
	expect(container.querySelector('[role="status"]')).toBeNull();
});
