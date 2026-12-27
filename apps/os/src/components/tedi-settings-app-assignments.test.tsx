import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const queryFns = vi.hoisted(() => ({
	assignments: (() => new Promise<never>(() => {})) as () => Promise<unknown>,
}));

vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { tediAppAssignments: () => ["test-assignments"] },
}));
vi.mock("@/lib/query-options/apps", () => ({
	installedAppsQueryOptions: () => ({
		queryKey: ["test-apps"],
		queryFn: async () => ({ data: [] }),
		initialPageParam: 0,
		getNextPageParam: () => undefined,
	}),
	tediAppAssignmentsQueryOptions: () => ({
		queryKey: ["test-tedi-assignments"],
		queryFn: () => queryFns.assignments(),
	}),
}));
vi.mock("./tedi-app-assignment-form", () => ({
	AppAssignmentForm: () => null,
}));

import { TediAppAssignmentSettings } from "./tedi-settings-app-assignments";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	queryFns.assignments = () => new Promise<never>(() => {});
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function renderSection() {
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
				<TediAppAssignmentSettings tediId="tedi-1" canManage />
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	return container;
}

it("shows a load error with Retry, not an empty state, when assignments fail to load", async () => {
	queryFns.assignments = async () => {
		throw new Error("assignments unavailable");
	};
	const container = await renderSection();
	expect(container.textContent).toContain("Try again");
	expect(container.textContent).not.toContain("No apps assigned");
	expect(container.querySelector('[aria-label="App assignments"]')).toBeNull();
});

it("shows an empty state when the tedi has no assignments", async () => {
	queryFns.assignments = async () => ({ data: [] });
	const container = await renderSection();
	expect(container.textContent).toContain("No apps assigned");
	expect(container.textContent).not.toContain("Try again");
});
