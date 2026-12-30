import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	CatalogInstallButton,
	catalogSetupHint,
} from "./catalog-install-button";
import { AppStorePage } from "./app-store-page";

const catalog = vi.hoisted(() => ({
	list: vi.fn(),
	getCategories: vi.fn(),
	getStats: vi.fn(),
	getHealthSummary: vi.fn(),
}));

const apps = vi.hoisted(() => ({ list: vi.fn() }));
const context = vi.hoisted(() => vi.fn());
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: context,
}));

vi.mock("@/lib/api", () => ({
	osApi: { catalog, apps, connections: { getConnectionsOverview: vi.fn() } },
}));
vi.mock("@/lib/local-inference", () => ({ isLocalSession: () => false }));
vi.mock("./catalog-admin-activity", () => ({
	CatalogAdminActivity: () => null,
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
	{ label: "categories", failed: [catalog.getCategories] },
	{ label: "stats", failed: [catalog.getStats] },
	{ label: "health summary", failed: [catalog.getHealthSummary] },
	{
		label: "both diagnostics reads",
		failed: [catalog.getStats, catalog.getHealthSummary],
	},
])("retries only the failed reads: $label", async ({ failed }) => {
	for (const read of Object.values(catalog)) read.mockReset();
	context.mockReturnValue({
		data: { authority: { permissions: ["catalog:manage"] } },
	});
	apps.list.mockResolvedValue({
		data: [],
		pagination: { hasMore: false },
	});
	catalog.list.mockResolvedValue({
		apps: [],
		total: 0,
		pagination: { hasMore: false },
	});
	catalog.getCategories.mockResolvedValue([]);
	catalog.getStats.mockResolvedValue({
		total: 0,
		mcp: 0,
		withInteractive: 0,
		withWrites: 0,
	});
	catalog.getHealthSummary.mockResolvedValue({});
	for (const read of failed)
		read.mockRejectedValueOnce(new Error("Network down"));

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const findButton = (label: string) =>
		Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === label,
		);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppStorePage search={{ offset: 0 }} updateSearch={vi.fn()} />
				</QueryClientProvider>,
			);
		});
		await act(async () => findButton("Catalog diagnostics")?.click());
		await vi.waitFor(() => expect(findButton("Try again")).toBeDefined());

		await act(async () => findButton("Try again")?.click());
		await vi.waitFor(() => {
			expect(host.querySelector('[data-slot="load-error"]')).toBeNull();
			expect(host.textContent).toContain("Catalog overview");
		});

		for (const read of Object.values(catalog)) {
			// The list is read twice anyway: the apps ready to add, then all apps.
			const twice = read === catalog.list || failed.includes(read);
			expect(read).toHaveBeenCalledTimes(twice ? 2 : 1);
		}
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("keeps catalog diagnostics from members who don't run the catalog", async () => {
	for (const read of Object.values(catalog)) read.mockReset();
	context.mockReturnValue({
		data: { authority: { permissions: ["apps:read", "apps:create"] } },
	});
	catalog.list.mockResolvedValue({
		apps: [],
		total: 0,
		pagination: { hasMore: false },
	});
	catalog.getCategories.mockResolvedValue([]);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppStorePage search={{ offset: 0 }} updateSearch={vi.fn()} />
				</QueryClientProvider>,
			);
		});
		expect(host.textContent).not.toContain("Catalog diagnostics");
		expect(catalog.getStats).not.toHaveBeenCalled();
		expect(catalog.getHealthSummary).not.toHaveBeenCalled();
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("offers a shareable listing until the member has create permission", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const writeText = vi.fn().mockResolvedValue(undefined);
	const render = (permissions: string[]) => {
		context.mockReturnValue({ data: { authority: { permissions } } });
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<CatalogInstallButton
						appId="notion"
						name="Notion"
						authTypes={null}
						added={{ byCatalogId: new Map(), isPending: false }}
					/>
				</QueryClientProvider>,
			),
		);
	};
	const previous = window.location.href;
	try {
		window.history.replaceState(null, "", "/explore/apps/notion");
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		render(["apps:update"]);
		expect(host.textContent).toContain("owner or admin");
		expect(host.textContent).not.toContain("Add app");
		await act(async () => host.querySelector("button")?.click());
		expect(writeText).toHaveBeenCalledWith(window.location.href);
		render(["apps:create"]);
		expect(host.textContent).toContain("Add app");
	} finally {
		vi.unstubAllGlobals();
		window.history.replaceState(null, "", previous);
		act(() => root.unmount());
		client.clear();
	}
});

it("shows short, platform-neutral descriptions for ready and listing-only apps", async () => {
	const longSentence = `Review records ${"across the projects you manage ".repeat(7).trim()}.`;
	const listings = [
		{
			name: "Workspace search",
			description:
				"Connects ChatGPT to your workspace. Search issues and pages. Manage your projects.",
			installable: true,
		},
		{
			name: "Traffic reports",
			description:
				"Access traffic reports through ChatGPT. More products are coming soon.",
			installable: false,
		},
		{
			name: "Sign-in tools",
			description:
				"Brings sign-in tools into ChatGPT. Available only in ChatGPT.",
			installable: true,
		},
		{ name: "Records", description: longSentence, installable: false },
	].map(({ name, description, installable }) => ({
		id: name,
		slug: name.toLowerCase().replaceAll(" ", "-"),
		name,
		description,
		installability: { installable },
	}));
	catalog.list.mockImplementation(async ({ installable }) => ({
		apps: installable
			? listings.filter((app) => app.installability.installable)
			: listings,
		total: listings.length,
		pagination: { hasMore: false },
	}));
	catalog.getCategories.mockResolvedValue([]);
	apps.list.mockResolvedValue({ data: [], pagination: { hasMore: false } });

	const client = new QueryClient();
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<AppStorePage search={{ offset: 0 }} updateSearch={vi.fn()} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => {
			const descriptions = (slug: string) =>
				[...host.querySelectorAll(`a[href="/explore/apps/${slug}"] p`)].map(
					(node) => node.textContent,
				);
			expect(descriptions("workspace-search")).toEqual([
				"Connects to your workspace. Search issues and pages.",
				"Connects to your workspace. Search issues and pages.",
			]);
			expect(descriptions("traffic-reports")).toEqual([
				"Access traffic reports.",
			]);
			expect(descriptions("sign-in-tools")).toEqual([
				"Provides sign-in tools.",
				"Provides sign-in tools.",
			]);
			expect(descriptions("records")).toEqual([
				expect.stringMatching(/^Review records .{1,104}…$/),
			]);
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("keeps declared account requirements visible before any tools are listed", () => {
	expect(catalogSetupHint(["OAUTH"])).toContain("sign in");
	expect(catalogSetupHint(["API_KEY"])).toContain("API key");
	expect(catalogSetupHint(["NONE"])).toContain("without signing in");
	expect(catalogSetupHint(null)).not.toBe(catalogSetupHint(["NONE"]));
});

it("offers controls only for distinct local catalog links and limits lookups", async () => {
	const { catalogSuggestions } = await import("./chat-catalog-apps");
	expect(
		catalogSuggestions(
			"[Docs](https://other.example/explore/apps/fake) [x](/explore/apps/../admin) [A](/explore/apps/docs-a) [again](/explore/apps/docs-a) [B](/explore/apps/b) [C](/explore/apps/c) [D](/explore/apps/d)",
		),
	).toEqual(["docs-a", "b", "c"]);
});
