import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { allMyOrganizationsQueryOptions } from "@/account/query-options";
import { organizationSignInsQueryOptions } from "@/lib/query-options/admin";
import { OrganizationSignInsSection } from "./organization-sign-ins-section";

const signIn = (selectedTenantIds: string[]) => ({
	descopeUserId: "U-member",
	memberEmail: "member@example.com",
	memberName: "Member",
	mcpServerId: "server-1",
	serverSlug: "tedix",
	clientId: "client-1",
	appId: "app-1",
	revision: "1",
	clientName: "Agent",
	device: "app",
	selectedTenantIds,
	approvedScopes: [],
	createdAt: "2026-12-01T00:00:00Z",
	lastUsedAt: null,
});

it("shows organization names, and never an organization ID", () => {
	const client = new QueryClient();
	client.setQueryData<unknown>(
		organizationSignInsQueryOptions("org-1").queryKey,
		{
			items: [signIn(["T-current", "T-other", "T-hidden-1", "T-hidden-2"])],
			hasMore: false,
		},
	);
	client.setQueryData<unknown>(allMyOrganizationsQueryOptions().queryKey, {
		data: [{ descopeTenantId: "T-other", organizationName: "Other Co" }],
	});
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<OrganizationSignInsSection
				organizationId="org-1"
				organizationName="Current Co"
				descopeTenantId="T-current"
			/>
		</QueryClientProvider>,
	);
	expect(html).toContain("Current Co, Other Co, 2 other organizations");
	expect(html).not.toMatch(/T-(current|other|hidden)/);
});

it("says '1 other organization' for one that cannot be named", () => {
	const client = new QueryClient();
	client.setQueryData<unknown>(
		organizationSignInsQueryOptions("org-1").queryKey,
		{
			items: [signIn(["T-hidden"])],
			hasMore: false,
		},
	);
	client.setQueryData<unknown>(allMyOrganizationsQueryOptions().queryKey, {
		data: [],
	});
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<OrganizationSignInsSection organizationId="org-1" />
		</QueryClientProvider>,
	);
	expect(html).toContain("1 other organization");
	expect(html).not.toContain("T-hidden");
});
