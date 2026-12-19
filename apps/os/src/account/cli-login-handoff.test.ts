import type { DirectoryWorkspaceRecord } from "@tedix/api-contract/contracts/directory";
import { describe, expect, it } from "vite-plus/test";
import {
	readCliLoginRequest,
	resolveRequestedCliLoginHandoff,
} from "./cli-login-handoff";

const member = (slug: string, tenant: string): DirectoryWorkspaceRecord => ({
	org: {
		organizationId: `id-${slug}`,
		slug,
		name: slug,
		descopeTenantId: tenant,
		provisionComplete: true,
	},
	surfaces: [],
});

describe("resolveRequestedCliLoginHandoff", () => {
	it("refuses to hand back a batch that includes a non-member organization", () => {
		const request = readCliLoginRequest(
			"?port=8976&state=s&organization=acme&selected_organization=acme&selected_tenant=t1&batch_org=acme&batch_tenant=t1&batch_org=other&batch_tenant=t2",
		);
		expect(
			resolveRequestedCliLoginHandoff(
				{ ...request, requestedOrganization: "acme" },
				[member("acme", "t1")],
			),
		).toEqual({
			error:
				"The selected organization is no longer available to this account.",
		});
	});

	it("returns every validated selection to the loopback callback", () => {
		const request = readCliLoginRequest(
			"?port=8976&state=s&organization=acme&selected_organization=acme&selected_tenant=t1&batch_org=acme&batch_tenant=t1&batch_org=other&batch_tenant=t2",
		);
		const handoff = resolveRequestedCliLoginHandoff(
			{ ...request, requestedOrganization: "acme" },
			[member("acme", "t1"), member("other", "t2")],
		);
		expect(handoff).toMatchObject({ organization: "acme" });
		const target = new URL("target" in handoff ? handoff.target : "");
		expect(target.origin).toBe("http://127.0.0.1:8976");
		expect(target.searchParams.get("tenant")).toBe("t1");
	});
});
