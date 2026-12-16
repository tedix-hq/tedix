import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { OsOperationalContextSchema } from "@tedix/api-contract/schemas/user-settings";
import { OsWorkspaceSchema } from "@tedix/api-contract/schemas/os-workspaces";

const mocks = vi.hoisted(() => ({
	getGrant: vi.fn(),
	workspaces: vi.fn(),
	setGrant: vi.fn(),
	context: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tediConsole: { getGrant: mocks.getGrant, setGrant: mocks.setGrant },
		osWorkspaces: { workspaces: { list: mocks.workspaces } },
		userSettings: { getContext: mocks.context },
	},
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));
import { TediConsoleAccess } from "./tedi-console-access";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const tediA = "10000000-0000-4000-8000-000000000001";
const tediB = "10000000-0000-4000-8000-000000000002";
const workspaceA = "20000000-0000-4000-8000-000000000001";
const workspaceB = "20000000-0000-4000-8000-000000000002";
const initialGrant = { enabled: true, workspaceIds: [workspaceA] };
const inventory = {
	items: [
		{ id: workspaceA, name: "Research" },
		{ id: workspaceB, name: "Operations" },
	].map((workspace) =>
		OsWorkspaceSchema.parse({
			...workspace,
			organizationId: "fictional-org",
			description: null,
			status: "active",
			sourceBlueprintId: null,
			sourceBlueprintRevisionId: null,
			sourceBlueprintRevisionNumber: null,
			instantiationPreflight: null,
			rollbackReference: null,
			blueprintDecision: null,
			createdByKind: "user",
			createdById: "fictional-admin",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			visibility: "org",
			ownerUserId: null,
		}),
	),
	truncated: false,
};
const authority = () =>
	OsOperationalContextSchema.parse({
		organization: {
			id: "30000000-0000-4000-8000-000000000001",
			name: "Fictional company",
			slug: "fictional-company",
			type: "organization",
			descopeTenantId: null,
			logoUrl: null,
			appearance: null,
		},
		authority: {
			role: "admin",
			authType: "user",
			permissions: [],
			machineScopes: [],
			crossTenantOverrideActive: false,
		},
		purpose: { access: "restricted", charter: null },
	});
const grantOptions = (tediId = tediA) =>
	osQuery.tediConsole.getGrant.queryOptions({ input: { tediId } });
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
	vi.clearAllMocks();
	mocks.getGrant.mockReset().mockResolvedValue(initialGrant);
	mocks.workspaces.mockReset().mockResolvedValue(inventory);
	mocks.context.mockReset().mockResolvedValue(authority());
	mocks.setGrant.mockReset().mockResolvedValue(initialGrant);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function flush() {
	await act(async () => {
		await new Promise((done) => setTimeout(done, 20));
	});
}
async function mount() {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, staleTime: Infinity },
			mutations: { retry: false },
		},
	});
	client.setQueryData(operationalContextQueryOptions().queryKey, authority());
	client.setQueryData(activeWorkspacesQueryOptions().queryKey, inventory);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const render = async (tediId = tediA) => {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<TediConsoleAccess tediId={tediId} />
				</QueryClientProvider>,
			);
		});
		await flush();
	};
	cleanups.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	await render();
	const button = (name: string) =>
		[...host.querySelectorAll<HTMLButtonElement>("button")].find(
			(el) => el.textContent?.trim() === name,
		)!;
	const save = () => button("Save console access");
	const box = (index = 0) =>
		host.querySelectorAll<HTMLElement>('[role="checkbox"]')[index]!;
	const click = async (el: HTMLElement) => {
		await act(async () => el.click());
		await flush();
	};
	return { client, render, save, box, click };
}

it("ignores a late previous-target read when editing the next target", async () => {
	const pending = deferred<typeof initialGrant>();
	mocks.getGrant.mockReturnValue(pending.promise);
	const view = await mount();
	view.client.setQueryData(grantOptions(tediB).queryKey, {
		enabled: true,
		workspaceIds: [workspaceB],
	});
	await view.render(tediB);
	await act(async () => pending.resolve(initialGrant));
	await flush();
	expect(view.box().getAttribute("aria-checked")).toBe("false");
	expect(view.box(1).getAttribute("aria-checked")).toBe("true");
	await view.click(view.save());
	expect(mocks.setGrant.mock.calls[0]?.[0]).toEqual({
		tediId: tediB,
		enabled: true,
		workspaceIds: [workspaceB],
	});
});

it("shows skeletons on first load and no loading text while refetching", async () => {
	const pending = deferred<typeof initialGrant>();
	mocks.getGrant.mockReturnValue(pending.promise);
	const view = await mount();
	const text = () => document.body.textContent ?? "";
	expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
	expect(text()).not.toContain("Loading");
	await act(async () => pending.resolve(initialGrant));
	await flush();
	expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
	mocks.getGrant.mockReturnValue(deferred<typeof initialGrant>().promise);
	await act(async () => {
		void view.client.invalidateQueries({ queryKey: grantOptions().queryKey });
	});
	expect(text()).not.toContain("Loading");
	expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
});
