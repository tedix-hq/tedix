import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { allMyOrganizationsQueryOptions } from "@/account/query-options";
import { organizationSignInsQueryOptions } from "@/lib/query-options/admin";
import { OrganizationSignInsSection } from "./organization-sign-ins-section";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@/lib/api", () => {
	const client = (path: string[]): unknown =>
		new Proxy(
			() => {
				h.calls.push(path.join("."));
				return Promise.resolve({ items: [], hasMore: false, data: [] });
			},
			{
				get: (_target, name) =>
					typeof name === "string" ? client([...path, name]) : undefined,
			},
		);
	return { osApi: client([]) };
});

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

it("ends a member sign-in only after confirmation", async () => {
	const client = new QueryClient();
	client.setQueryData<unknown>(
		organizationSignInsQueryOptions("org-1").queryKey,
		{ items: [signIn(["T-current"])], hasMore: false },
	);
	client.setQueryData<unknown>(allMyOrganizationsQueryOptions().queryKey, {
		data: [],
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<OrganizationSignInsSection organizationId="org-1" />
			</QueryClientProvider>,
		);
	});
	const revoked = () =>
		h.calls.filter((key) => key.endsWith("revokeOrganizationMcpSignIn"));
	await act(async () =>
		document
			.querySelector<HTMLButtonElement>(
				'button[aria-label="End Member\'s sign-in"]',
			)
			?.click(),
	);
	expect(revoked()).toEqual([]);
	const dialog = await vi.waitFor(() => {
		const found = document.querySelector('[role="alertdialog"]');
		if (!found) throw new Error("dialog not open");
		return found;
	});
	expect(dialog.textContent).toContain("End Member's sign-in?");
	expect(dialog.textContent).toContain("Agent installation");
	await act(async () =>
		[...dialog.querySelectorAll("button")]
			.find((button) => button.textContent === "End sign-in")
			?.click(),
	);
	await vi.waitFor(() => expect(revoked()).toHaveLength(1));
	act(() => root.unmount());
	document.body.innerHTML = "";
});
