import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DirectoryWorkspaceRecord } from "@tedix/api-contract/contracts/directory";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	OsOrganizationIdentity,
	useOsWorkspaceDirectory,
} from "./os-organization-identity";

const listMyWorkspaces = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { directory: { listMyWorkspaces } },
}));

function SwitcherDirectoryProbe() {
	const { workspaces } = useOsWorkspaceDirectory();
	return <output>{workspaces.length} organizations</output>;
}

it("shows the current organization's name and logo at position 120 of 150", async () => {
	const logoUrl = "/test-organization-logo.png";
	const workspaces = Array.from(
		{ length: 150 },
		(_, index): DirectoryWorkspaceRecord => {
			const position = index + 1;
			return {
				org: {
					organizationId: `organization-${position}`,
					slug: `organization-${position}`,
					name: `Organization ${position}`,
					logoUrl: position === 120 ? logoUrl : null,
					descopeTenantId: `tenant-${position}`,
					provisionComplete: true,
				},
				surfaces: [],
			};
		},
	);
	listMyWorkspaces.mockImplementation(
		async ({ limit, offset }: { limit: number; offset: number }) => {
			const data = workspaces.slice(offset, offset + limit);
			return {
				data,
				pagination: {
					limit,
					offset,
					total: workspaces.length,
					hasMore: offset + data.length < workspaces.length,
				},
			};
		},
	);
	const tenantHint = document.createElement("meta");
	tenantHint.name = "tedix-custom-host-tenant";
	tenantHint.content = "organization-120";
	document.head.append(tenantHint);
	const container = document.createElement("div");
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<OsOrganizationIdentity fallbackLabel="Tedix" />
					<SwitcherDirectoryProbe />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(container.querySelector("strong")?.textContent).toBe(
				"Organization 120",
			);
			expect(container.querySelector("img")?.getAttribute("src")).toBe(logoUrl);
			expect(container.querySelector("output")?.textContent).toBe(
				"150 organizations",
			);
		});
		expect(listMyWorkspaces.mock.calls.map(([input]) => input)).toEqual([
			{ limit: 100, offset: 0 },
			{ limit: 100, offset: 100 },
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		tenantHint.remove();
	}
});
