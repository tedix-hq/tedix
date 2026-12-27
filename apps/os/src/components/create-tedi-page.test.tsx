import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { tediDuplicateDefaults } from "@/components/create-tedi-form";
import { CreateTediPage } from "@/components/create-tedi-page";
import {
	modelCatalogQueryOptions,
	tediDetailQueryOptions,
} from "@/lib/query-options/tedis";

const { createTedi } = vi.hoisted(() => ({
	createTedi: vi.fn((_input: unknown) => new Promise<never>(() => {})),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: { create: createTedi, get: vi.fn() },
		modelCatalog: { list: vi.fn() },
	},
}));
vi.mock("@/lib/tedi-permissions", () => ({
	TEDIS_CREATE_DENIED_REASON: "",
	useCanCreateTedis: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useNavigate: () => vi.fn(),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("creates the copy on the source's model when the tedi and catalog are already loaded", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity, retry: false } },
	});
	client.setQueryData(tediDetailQueryOptions("t1").queryKey, {
		id: "t1",
		name: "Scout",
		runtimeOverrides: {
			agents: { defaults: { model: { primary: "m/source" } } },
		},
	} as never);
	client.setQueryData(modelCatalogQueryOptions().queryKey, {
		models: ["m/default", "m/source"].map((ref) => ({
			ref,
			label: ref,
			allowed: true,
			selectable: true,
			deniedBy: null,
		})),
		routing: { modelRef: "m/default" },
	} as never);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<CreateTediPage
					duplicateFrom="t1"
					channel="none"
					advanced={false}
					onChannelChange={() => {}}
					onAdvancedChange={() => {}}
				/>
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		container
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		await vi.waitFor(() => expect(createTedi).toHaveBeenCalledOnce());
	});
	expect(createTedi.mock.calls[0]![0]).toMatchObject({
		name: "Scout copy",
		runtimeOverrides: {
			agents: { defaults: { model: { primary: "m/source" } } },
		},
	});
	await act(async () => root.unmount());
	container.remove();
});

it("duplicates role, model and tool policy but nothing sensitive", () => {
	const toolPolicy = { mode: "allowlist" } as never;
	const defaults = tediDuplicateDefaults({
		id: "t1",
		name: "Scout",
		displayName: null,
		personality: "Role: Researcher",
		language: "de",
		timezone: "UTC",
		toolPolicy,
		runtimeOverrides: { agents: { defaults: { model: { primary: "m/x" } } } },
		channels: { telegram: { enabled: true, botId: "1" } },
	} as never);
	expect(defaults).toEqual({
		name: "Scout copy",
		displayName: "",
		personality: "Role: Researcher",
		language: "de",
		timezone: "UTC",
		model: "m/x",
		toolPolicy,
	});
});
