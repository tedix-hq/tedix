import { describe, expect, it } from "vite-plus/test";
import type { DirectoryWorkspaceRecord } from "@tedix/api-contract/contracts/directory";
import { buildSurfaceSwitchUrl } from "./workspace-switcher";

function workspace(
	id: string,
	slug: string,
	tenantId: string | null,
): DirectoryWorkspaceRecord {
	return {
		org: {
			descopeTenantId: tenantId,
			name: slug,
			organizationId: id,
			provisionComplete: tenantId !== null,
			slug,
		},
		surfaces: [
			{
				canonicalUrl: `https://${slug}.os.tedix.dev/`,
				handoffUrl: tenantId
					? `https://${slug}.os.tedix.dev/auth/session-broker/start?tenant_id=${tenantId}&redirect_to=%2F`
					: null,
				provisioned: tenantId !== null,
				surface: "os",
			},
		],
	};
}

describe("workspace switcher", () => {
	it("brokers the OS destination so stale product cookies cannot change identity", () => {
		expect(
			buildSurfaceSwitchUrl({
				surface: "os",
				workspace: workspace("1", "acme", "T-acme"),
			}),
		).toBe(
			"https://acme.os.tedix.dev/auth/session-broker/start?tenant_id=T-acme&redirect_to=%2F",
		);
	});
});
