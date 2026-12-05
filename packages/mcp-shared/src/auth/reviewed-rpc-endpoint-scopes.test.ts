/**
 * Reviewed RPC endpoints resolve inside aggregate namespaces (`tedix_unified`)
 * instead of failing closed, while unreviewed endpoints still fail closed.
 */

import { describe, expect, it } from "vite-plus/test";
import { REVIEWED_RPC_ENDPOINT_SCOPES } from "./reviewed-rpc-endpoint-scopes";
import {
	isMcpToolVisibleToCaller,
	resolveMcpToolRequiredScopes,
} from "./tool-scopes";

const VALID =
	/^(platform:admin|connections\.(read|execute)|mcp:billing\.read|mcp:(tedis|apps|memory|skills|content|catalog|observe|messaging|settings|work)\.(read|write|admin))$/;

function resolve(
	endpoint: string,
	annotations: Record<string, boolean> = { readOnlyHint: true },
): string[] {
	return resolveMcpToolRequiredScopes(
		{
			toolId: "tedix_unified__reviewed_tool",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint },
			annotations,
		},
		"tedix_unified",
		{ enforcePolicies: false, authMode: "authenticated" },
		{ fallbackOnAuthenticatedAuthMode: true },
	);
}

describe("reviewed RPC endpoint scopes", () => {
	it("requires app write access for all output editor installation and upgrade", () => {
		expect(
			resolve("osWorkspaces/gadgets/installOutputEditor", {
				readOnlyHint: false,
			}),
		).toEqual(["mcp:apps.write"]);
		const tool = {
			toolId: "os__install_output_editor",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint: "osWorkspaces/gadgets/installOutputEditor" },
			annotations: { readOnlyHint: false },
		};
		expect(
			isMcpToolVisibleToCaller(tool, "os", undefined, {
				authType: "oauth",
				scopes: ["mcp:apps.read"],
			}),
		).toBe(false);
		expect(
			isMcpToolVisibleToCaller(tool, "os", undefined, {
				authType: "oauth",
				scopes: ["mcp:apps.write"],
			}),
		).toBe(true);
	});

	it("keeps runtime app discovery readable and invocation behind app write access", () => {
		expect(resolve("osAppRuntime/listOperations")).toEqual(["mcp:apps.read"]);
		expect(
			resolve("osAppRuntime/invokeOperation", {
				readOnlyHint: false,
				destructiveHint: true,
			}),
		).toEqual(["mcp:apps.admin"]);
		const tool = {
			toolId: "os__invoke_os_app_operation",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint: "osAppRuntime/invokeOperation" },
			annotations: { readOnlyHint: false, destructiveHint: true },
		};
		for (const [scope, visible] of [
			["mcp:apps.read", false],
			["mcp:apps.write", true],
		] as const)
			expect(
				isMcpToolVisibleToCaller(tool, "os", undefined, {
					authType: "oauth",
					scopes: [scope],
				}),
			).toBe(visible);
	});
	it("requires Work write scope only for candidate mutations", () => {
		expect(
			REVIEWED_RPC_ENDPOINT_SCOPES["workItems/readRepositoryCandidate"],
		).toBe("mcp:work.read");
		for (const operation of [
			"initializeRepositoryCandidate",
			"submitRepositoryCandidate",
			"sealRepositoryCandidate",
			"applyRepositoryCandidate",
			"reconcileRepositoryCandidate",
		])
			expect(REVIEWED_RPC_ENDPOINT_SCOPES[`workItems/${operation}`]).toBe(
				"mcp:work.write",
			);
	});
	it("keeps managed ledger qualification on the work-write capability", () => {
		const endpoint = "workAgentSessions/evaluateLedgerModel";
		expect(resolve(endpoint, { readOnlyHint: false })).toEqual([
			"mcp:work.write",
		]);
		const tool = {
			toolId: "tedix_unified__evaluate_ledger_model",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint },
			annotations: { readOnlyHint: false },
		};
		for (const [scope, visible] of [
			["mcp:work.read", false],
			["mcp:work.write", true],
		] as const)
			expect(
				isMcpToolVisibleToCaller(tool, "tedix_unified", undefined, {
					authType: "oauth",
					scopes: [scope],
				}),
			).toBe(visible);
	});
	it("requires connected execution authority for a machine identity probe", () => {
		expect(
			resolve("mcpGovernance/prepareMachineIdentityProbe", {
				readOnlyHint: false,
			}),
		).toEqual(["connections.execute"]);
	});
	it("exposes image writes to app writers while the API checks each target", () => {
		for (const action of [
			"upload",
			"requestUpload",
			"confirmUpload",
			"delete",
		]) {
			const endpoint = `images/${action}`;
			expect(resolve(endpoint, { readOnlyHint: false })).toEqual([
				"mcp:apps.write",
			]);
			const tool = {
				toolId: `images__${action}`,
				toolTypeId: "rpc",
				authRequired: true,
				config: { endpoint },
			};
			for (const [scope, visible] of [
				["mcp:apps.write", true],
				["mcp:apps.read", false],
			] as const) {
				expect(
					isMcpToolVisibleToCaller(tool, "images", undefined, {
						authType: "oauth",
						scopes: [scope],
					}),
				).toBe(visible);
			}
		}
		expect(resolve("images/backfill")).toEqual(["platform:admin"]);
	});
	it("exposes OS onboarding to app writers while the API enforces ownership", () => {
		const endpoint = "organizations/completeOsOnboarding";
		expect(resolve(endpoint)).toEqual(["mcp:apps.write"]);
		const tool = {
			toolId: "org__complete_os_onboarding",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint },
		};
		for (const [scope, visible] of [
			["mcp:apps.write", true],
			["mcp:apps.read", false],
		] as const) {
			expect(
				isMcpToolVisibleToCaller(tool, "org", undefined, {
					authType: "oauth",
					scopes: [scope],
				}),
			).toBe(visible);
		}
	});
	it("requires writer scope for steering controls regardless of read-only hints", () => {
		for (const readOnlyHint of [true, false])
			expect(
				resolve("kernelRuntime/controlRunSteering", { readOnlyHint }),
			).toEqual(["mcp:tedis.write"]);
	});

	it("requires approval authority independently of worker operations", () => {
		expect(
			resolve("kernelRuntime/respondApproval", { readOnlyHint: false }),
		).toEqual(["mcp:memory.admin"]);
	});

	it("holds valid tiered scopes with identity limited to the caller's directory", () => {
		for (const [endpoint, scope] of Object.entries(
			REVIEWED_RPC_ENDPOINT_SCOPES,
		)) {
			if (endpoint === "directory/listMyWorkspaces")
				expect(scope).toBe("profile");
			else expect(scope).toMatch(VALID);
		}
	});

	it("resolves every reviewed endpoint in the aggregate namespace", () => {
		for (const [endpoint, scope] of Object.entries(
			REVIEWED_RPC_ENDPOINT_SCOPES,
		)) {
			expect(resolve(endpoint)).toEqual([scope]);
		}
	});

	it("keeps service-only and platform endpoints on platform authority", () => {
		for (const endpoint of [
			"tediApprovals/create",
			"kernelRuntime/proposeRepoCommit",
			"tedis/authorizeOsPortableCall",
			"tediEmail/provisionAddress",
			"organizations/cancel",
			"organizations/listWidgetQuotaStatus",
			"organizations/listAutomationInventory",
			"organizations/getMcpConsentOptions",
			"tediEmail/listAddressRequests",
			"billing/grantTopUpCredits",
			"billing/assignInternalPlan",
			// Decrypted secret reads.
			"secrets/get",
			"appSecrets/get",
			// Fleet master-key agreement: operator information only.
			"secrets/masterKeyFingerprints",
		]) {
			expect(resolve(endpoint, {})).toEqual(["platform:admin"]);
		}
	});

	it("requires an organization read scope for retention archive verification", () => {
		const tool = {
			toolId: "organizations__verify_retention_archive",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint: "organizations/verifyRetentionArchive" },
			annotations: { readOnlyHint: true },
		};
		expect(
			resolveMcpToolRequiredScopes(tool, "organizations", undefined),
		).toEqual(["mcp:apps.read"]);
	});

	it.each([
		[
			"read_organization_log_retention",
			"connections/readOrganizationLogRetention",
		],
		[
			"read_provider_model_rate_receipt",
			"connections/readProviderModelRateReceipt",
		],
	])("keeps %s on the exact Connect read scope", (toolId, endpoint) => {
		const tool = {
			toolId,
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint },
			annotations: { readOnlyHint: true },
		};
		expect(resolveMcpToolRequiredScopes(tool, "audit", undefined)).toEqual([
			"connections.read",
		]);
	});

	it("keeps tenant mailbox self-serve on the messaging family", () => {
		expect(resolve("tediEmail/listAddresses")).toEqual(["mcp:messaging.read"]);
		for (const endpoint of [
			"tediEmail/createAddress",
			"tediEmail/updateAddress",
		]) {
			expect(resolve(endpoint, { readOnlyHint: false })).toEqual([
				"mcp:messaging.write",
			]);
		}
	});

	it("aligns mailbox read endpoints with the API's messaging read guard", () => {
		for (const endpoint of [
			"tediEmail/listInbox",
			"tediEmail/readThread",
			"tediEmail/search",
			"tediEmail/getAttachment",
			"tediEmail/getMessageSource",
		]) {
			expect(resolve(endpoint)).toEqual(["mcp:messaging.read"]);
		}
	});

	it("locks decrypted secret reads to platform admins in every namespace", () => {
		for (const [toolId, endpoint, namespace] of [
			["get_secrets", "secrets/get", "secrets"],
			["get_app_secrets", "appSecrets/get", "app"],
			["tedix_unified__get_secrets", "secrets/get", "tedix_unified"],
		] as const) {
			expect(
				resolveMcpToolRequiredScopes(
					{
						toolId,
						toolTypeId: "rpc",
						authRequired: true,
						config: { endpoint },
						annotations: { readOnlyHint: true },
					},
					namespace,
					{ enforcePolicies: false, authMode: "authenticated" },
					{ fallbackOnAuthenticatedAuthMode: true },
				),
			).toEqual(["platform:admin"]);
		}
	});

	it("raises destructive calls to the admin tier", () => {
		expect(resolve("tedis/list")).toEqual(["mcp:tedis.read"]);
		expect(resolve("tedis/delete", { destructiveHint: true })).toEqual([
			"mcp:tedis.admin",
		]);
	});

	it("shows a reviewed read only to callers holding its family", () => {
		const tool = {
			toolId: "tedix_unified__list_tedis",
			toolTypeId: "rpc",
			authRequired: true,
			config: { endpoint: "tedis/list" },
			annotations: { readOnlyHint: true },
		};
		for (const [scope, allowed] of [
			["mcp:tedis.read", true],
			["mcp:apps.read", false],
		] as const) {
			expect(
				isMcpToolVisibleToCaller(
					tool,
					"tedix_unified",
					{},
					{
						authType: "oauth",
						scopes: [scope],
					},
				),
			).toBe(allowed);
		}
	});

	it("opens the organization's gateway change record reads and keeps the gateway's own ledger closed", () => {
		for (const endpoint of [
			"audit/listGatewayChangeRecords",
			"audit/listGatewayChangeRecordCheckpoints",
		])
			expect(resolve(endpoint)).toEqual(["mcp:observe.read"]);
		for (const endpoint of [
			"audit/appendChangeRecord",
			"audit/listChangeRecords",
			"audit/getChangeRecord",
		])
			expect(resolve(endpoint)).toEqual(["platform:admin"]);
	});

	it("still fails closed for unreviewed endpoints", () => {
		expect(() => resolve("tedis/unreviewedOperation")).toThrow(
			/Missing MCP capability mapping/,
		);
	});
});
