import * as authClient from "@tedix/auth/client";
import * as connections from "@tedix/auth/connections";
import { createDbClient } from "@tedix/db/client";
import * as gatingQueries from "@tedix/db/queries/app-gating";
import * as entitlementQueries from "@tedix/db/queries/runtime-entitlements";
import { describe, expect, it, vi } from "vite-plus/test";
import type {
	AppGatingMetadata,
	OrgState,
} from "@tedix/api-contract/schemas/app-gating";
import { checkAppEligibility } from "./app-gating-evaluation";
import { checkInstalledAppsEligibility } from "./app-gating-installed-apps";

const metadata: AppGatingMetadata = {
	tedix: {
		requires: { entitlements: ["browser-runtime"] },
		provides: {
			tools: [{ name: "browse", description: "Browse", inputSchema: {} }],
		},
		gating: { mode: "strict" },
		display: { category: "browser", tags: [] },
	},
};

function org(entitlements: string[]): OrgState {
	return {
		orgId: "org-1",
		plan: "starter",
		entitlements,
		connectors: [],
		features: [],
		installedTools: [],
	};
}

describe("app gating runtime entitlements", () => {
	it("fails closed with an entitlement-specific requirement", () => {
		expect(checkAppEligibility(metadata, org([]))).toMatchObject({
			eligible: false,
			missing: [{ type: "entitlement", key: "browser-runtime" }],
		});
	});
});

it("fails closed on malformed metadata and still checks the other installed apps", async () => {
	const spies = [
		vi.spyOn(gatingQueries, "getOrgForGating").mockResolvedValue(null),
		vi
			.spyOn(entitlementQueries, "getRuntimeEntitlement")
			.mockResolvedValue(null),
		vi.spyOn(gatingQueries, "getInstalledToolIdsForOrg").mockResolvedValue([]),
		vi.spyOn(gatingQueries, "getOrgAppsWithGating").mockResolvedValue([
			{ id: "broken", name: "Broken metadata", gatingMetadata: "{" },
			{ id: "plain", name: "No requirements", gatingMetadata: null },
			{
				id: "browser",
				name: "Browser",
				gatingMetadata: JSON.stringify(metadata),
			},
		]),
		vi
			.spyOn(gatingQueries, "getEnabledToolIdsForApps")
			.mockResolvedValue([{ appId: "plain", toolId: "read" }]),
	];
	try {
		await expect(
			checkInstalledAppsEligibility(createDbClient({} as D1Database), "org-1"),
		).resolves.toMatchObject([
			{
				appId: "broken",
				result: {
					eligible: false,
					availableTools: [],
					missing: [{ key: "valid_gating_metadata" }],
				},
			},
			{ appId: "plain", result: { eligible: true, availableTools: ["read"] } },
			{
				appId: "browser",
				result: {
					eligible: false,
					missing: [{ type: "entitlement", key: "browser-runtime" }],
				},
			},
		]);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
});

it("reads only the connections the installed apps require", async () => {
	const app = (id: string, requires: object) => ({
		id,
		name: id,
		gatingMetadata: JSON.stringify({ tedix: { ...metadata.tedix, requires } }),
	});
	const tenantToken = vi
		.spyOn(connections, "fetchTenantConnectionToken")
		.mockImplementation(async (_client, provider) =>
			provider === "mail" ? { accessToken: "fixture", scopes: ["read"] } : null,
		);
	const spies = [
		tenantToken,
		vi.spyOn(authClient, "getManagementClient").mockReturnValue({} as never),
		vi
			.spyOn(gatingQueries, "getOrgForGating")
			.mockResolvedValue({
				features: null,
				descopeTenantId: "tenant",
			} as never),
		vi
			.spyOn(entitlementQueries, "getRuntimeEntitlement")
			.mockResolvedValue(null),
		vi.spyOn(gatingQueries, "getInstalledToolIdsForOrg").mockResolvedValue([]),
		vi.spyOn(gatingQueries, "getEnabledToolIdsForApps").mockResolvedValue([]),
		vi
			.spyOn(gatingQueries, "getOrgAppsWithGating")
			.mockResolvedValue([
				app("connected", { connectors: ["mail"], scopes: { mail: ["read"] } }),
				app("missing", { connectors: ["notes"] }),
			] as never),
	];
	try {
		const results = await checkInstalledAppsEligibility(
			createDbClient({} as D1Database),
			"org-1",
			{ DESCOPE_PROJECT_ID: "project", DESCOPE_MANAGEMENT_KEY: "fixture" },
		);
		expect(results.map(({ result }) => result.eligible)).toEqual([true, false]);
		expect(tenantToken.mock.calls.map(([, provider]) => provider)).toEqual([
			"mail",
			"notes",
		]);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
});
