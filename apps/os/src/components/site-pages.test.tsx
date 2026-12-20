import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { sitesQueryOptions } from "@/lib/query-options/sites";
import { SitePage } from "./site-page";
import { SitesPage } from "./sites-page";

vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { permissions: ["settings:manage"] } },
	}),
}));

it("keeps the site list and detail tabs usable when a site address has no scheme", async () => {
	const siteId = "fec2e2ed-7f1c-4e02-9733-06c3879bfba8";
	const appId = "890e2930-f6f5-4b15-bba4-86aa9bfab18c";
	const client = new QueryClient({
		defaultOptions: { queries: { staleTime: Infinity } },
	});
	client.setQueryData(sitesQueryOptions().queryKey, {
		sites: [
			{
				id: siteId,
				type: "cms",
				slug: "example",
				name: "Example site",
				description: null,
				status: "active",
				url: "example.com",
				editorUrl: null,
				accessMode: null,
				customDomain: null,
				activeRevisionId: null,
				mcpAppId: null,
				authoringAppId: appId,
			},
		],
		versionAlerts: [],
		cmsCustomDomainsEnabled: true,
		cmsSiteQuota: { used: 1, limit: 5 },
	});
	client.setQueryData(
		osQuery.sites.getCmsDomain.queryOptions({ input: { siteId } }).queryKey,
		null,
	);

	const rootRoute = createRootRoute();
	const router = createRouter({
		routeTree: rootRoute.addChildren([
			createRoute({
				getParentRoute: () => rootRoute,
				path: "/sites",
				component: SitesPage,
			}),
			createRoute({
				getParentRoute: () => rootRoute,
				path: "/sites/$siteId",
				component: () => <SitePage siteId={siteId} />,
			}),
		]),
		history: createMemoryHistory({ initialEntries: ["/sites"] }),
	});
	await router.load();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const selectTab = async (label: string) => {
		const tab = [
			...host.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
		].find((button) => button.textContent === label);
		expect(tab).toBeDefined();
		await act(async () => tab!.click());
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<RouterProvider router={router} />
				</QueryClientProvider>,
			),
		);
		expect(host.textContent).toContain("Example site");
		expect(host.textContent).toContain("example.com");
		expect(host.querySelector('a[href="example.com"]')).toBeNull();

		await act(async () =>
			router.navigate({ to: "/sites/$siteId", params: { siteId } }),
		);
		expect(host.textContent).toContain("Address");
		expect(host.textContent).toContain("example.com");
		await selectTab("Domain");
		expect(host.textContent).toContain("Working at example.com");
		await selectTab("Agent readiness");
		expect(host.textContent).toContain("Scanning example.com requires");
		await selectTab("Search");
		expect(host.textContent).toContain("Sitemaps and indexing for example.com");
		expect(
			client
				.getQueryCache()
				.findAll({ queryKey: osQuery.seo.listSitemaps.key() }),
		).toHaveLength(0);

		const domainOptions = osQuery.sites.getCmsDomain.queryOptions({
			input: { siteId },
		});
		await act(async () => {
			client.setQueryData(domainOptions.queryKey, {
				claimId: "5baee71e-992c-4d3b-a1f4-231add5d257e",
				hostname: "www.example.com",
				status: "pending",
				isZoneApex: false,
				txtName: "_verify.www.example.com",
				txtValue: "example-token",
				cnameTarget: "sites.example.net",
				providerStatus: null,
				sslStatus: null,
				validationRecords: [],
			});
		});
		await selectTab("Domain");
		expect(host.textContent).toContain("_verify.www.example.com");
		expect(host.textContent).toContain("example-token");
		expect(host.textContent).toContain("sites.example.net");
		expect(host.textContent).toContain("Verify domain");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
