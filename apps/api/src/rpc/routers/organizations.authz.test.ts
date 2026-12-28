import { auditEvents, organizations } from "@tedix/db/schema-pg/core";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { TENANT_DELEGABLE_API_KEY_SCOPES } from "@tedix/api-contract/schemas/organization-api-keys";
import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import { bindTestContexts } from "../test-context";
import {
	__organizationsTest,
	organizationsContractRouter,
} from "./organizations";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const organization = { organizationId: ORGANIZATION_ID };
const archiveInput = { scheduledTime: 0, table: "audit_events" };
const archivePrefix = `d1-archive-receipts/v1/audit_events/${ORGANIZATION_ID}/cron-0/`;
const forbidden = { code: "FORBIDDEN" };

const { userContext, apiKeyContext } = bindTestContexts({
	organizationId: ORGANIZATION_ID,
	url: "https://api.tedix.test/rpc/organizations",
});

function clientFor(context: BaseContext) {
	return createRouterClient(organizationsContractRouter, { context });
}

function archiveEnv(
	bucket: Pick<R2Bucket, "list"> & Partial<Pick<R2Bucket, "get">>,
) {
	return {
		ENVIRONMENT: "test",
		TEDI_R2_BUCKET: bucket,
	} as unknown as CloudflareEnv;
}

describe("organizations authorization-plane composition", () => {
	it("reserves agent-request approval policy to the human owner", async () => {
		const metadata = {
			agentRequestApprovals: { approver: "org_admin" as const },
		};
		const admin = clientFor(userContext({ userRole: "admin" }));
		await expect(
			admin.update({ ...organization, metadata }),
		).rejects.toMatchObject(forbidden);
		const machine = clientFor(apiKeyContext({ scopes: ["platform:admin"] }));
		await expect(
			machine.create({ name: "Example", metadata }),
		).rejects.toMatchObject(forbidden);

		const ownerAgent = clientFor({
			...userContext({ userRole: "owner" }),
			ownerHostSessionId: "owner-agent-session",
		});
		const ownerDecisionRequired = {
			...forbidden,
			message: expect.stringContaining("human organization owner's decision"),
		};
		await expect(
			ownerAgent.create({ name: "Example", metadata }),
		).rejects.toMatchObject(ownerDecisionRequired);
		await expect(
			ownerAgent.update({ ...organization, metadata }),
		).rejects.toMatchObject(ownerDecisionRequired);
		await expect(
			ownerAgent.update({
				...organization,
				metadata: { agentRequestApprovals: null },
			}),
		).rejects.toMatchObject(ownerDecisionRequired);
	});

	it("reserves workstation GitHub App authority to the platform", async () => {
		const metadata = {
			githubWorkstationCredentials: {
				enabled: true,
				allowedInstallationIds: [987],
			},
		};
		for (const context of [
			userContext({ userRole: "owner" }),
			apiKeyContext({ scopes: ["settings:write", "apps:write"] }),
		]) {
			await expect(
				clientFor(context).update({ ...organization, metadata }),
			).rejects.toMatchObject({
				...forbidden,
				message: expect.stringContaining("workstation GitHub App authority"),
			});
		}
	});

	it("records the platform actor and both cloud push lists once per change", async () => {
		const { db } = await migratedCoreFixture();
		const previousValue = {
			enabled: true,
			allowedInstallationIds: [987],
			disabledInstallationIds: [],
			disabledRepositoryIds: [],
			directPushRepositoryIds: [123],
		};
		await db.insert(organizations).values({
			id: ORGANIZATION_ID,
			name: "Acme",
			slug: "acme",
			metadata: { githubWorkstationCredentials: previousValue },
		});
		const client = clientFor({
			...userContext({
				userRole: "admin",
				roles: ["platform-admin"],
				sub: "operator",
			}),
			db,
		});
		const value = { ...previousValue, directPushRepositoryIds: [] };
		const update = {
			...organization,
			metadata: { githubWorkstationCredentials: value },
		};
		await client.update(update);
		await client.update(update);
		expect(await db.select().from(auditEvents)).toMatchObject([
			{
				organizationId: ORGANIZATION_ID,
				actorType: "user",
				actorId: "operator",
				action: "organization.github_workstation_credentials_changed",
				metadata: { previousValue, value },
			},
		]);
	});

	it("rejects ordinary users from the cross-organization inventory", async () => {
		const client = clientFor(userContext({ permissions: ["apps:read"] }));
		await expect(client.list({})).rejects.toMatchObject(forbidden);
	});

	it("limits archive receipt reads to authorized callers and their active organization", async () => {
		const list = vi.fn<R2Bucket["list"]>(async () => ({
			objects: [],
			truncated: false,
			delimitedPrefixes: [],
		}));
		const env = archiveEnv({ list });

		for (const context of [
			userContext({ env, userRole: "owner" }),
			userContext({ env, userRole: "admin" }),
			apiKeyContext({ env, scopes: ["apps:read"] }),
		]) {
			await expect(
				clientFor(context).verifyRetentionArchive(archiveInput),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(list).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ prefix: archivePrefix }),
			);
			list.mockClear();
		}

		for (const context of [
			userContext({ env, userRole: "member" }),
			apiKeyContext({ env, scopes: ["analytics:read"] }),
			apiKeyContext({ env, scopes: ["apps:read"], organizationId: null }),
		]) {
			await expect(
				clientFor(context).verifyRetentionArchive(archiveInput),
			).rejects.toMatchObject(forbidden);
		}
		expect(list).not.toHaveBeenCalled();
	});

	it("returns SERVICE_UNAVAILABLE when R2 fails to read a listed retention receipt", async () => {
		const key = `${archivePrefix}${"a".repeat(64)}.json`;
		const env = archiveEnv({
			list: async () => ({
				objects: [{ key }] as R2Object[],
				truncated: false,
				delimitedPrefixes: [],
			}),
			get: async () => {
				throw new Error("R2 unavailable");
			},
		});
		const client = clientFor(userContext({ env, userRole: "owner" }));
		await expect(
			client.verifyRetentionArchive(archiveInput),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	it("requires apps:read machine scope for organization-bound reads", async () => {
		const client = clientFor(apiKeyContext());
		await expect(client.get(organization)).rejects.toMatchObject(forbidden);
		await expect(client.getFeatures(organization)).rejects.toMatchObject(
			forbidden,
		);
	});

	it("does not let ordinary application scopes administer organizations", async () => {
		const client = clientFor(
			apiKeyContext({ scopes: ["apps:read", "apps:write"] }),
		);
		await expect(client.create({ name: "Example" })).rejects.toMatchObject(
			forbidden,
		);
		await expect(client.listApiKeys(organization)).rejects.toMatchObject(
			forbidden,
		);
		await expect(
			client.configureSso({
				...organization,
				settings: { enabled: true },
			}),
		).rejects.toMatchObject(forbidden);
	});
});

describe("organizations privilege invariants", () => {
	it("reports the actual local gateway without replacing Cloud or custom endpoints", () => {
		const gateway = { slug: "acme-unified", customMcpDomain: null };
		expect(
			__organizationsTest.gatewayUrl(
				gateway,
				"development",
				"http://localhost:3000",
			),
		).toBe("http://acme-unified.localhost:3000/mcp");
		expect(
			__organizationsTest.gatewayUrl(
				gateway,
				"production",
				"http://localhost:3000",
			),
		).toBe("https://acme-unified.mcp.tedix.dev/mcp");
		for (const origin of [
			"invalid",
			"http://localhost.attacker.example:3000",
			"https://mcp.tedix.tech",
		]) {
			expect(
				__organizationsTest.gatewayUrl(gateway, "development", origin),
			).toBe("https://acme-unified.mcp.tedix.tech/mcp");
		}
		expect(
			__organizationsTest.gatewayUrl(
				{ ...gateway, customMcpDomain: "agents.example.com" },
				"development",
				"http://localhost:3000",
			),
		).toBe("https://agents.example.com/mcp");
	});

	const ordinaryOwner = userContext({ userRole: "owner" });
	const platformAdmin = userContext({ roles: ["platform-admin"] });
	const platformScopes = ["*", "platform:admin", "os:fleet-run"];

	it("reserves force-delete for platform authority", () => {
		expect(() =>
			__organizationsTest.requireForceDeleteAuthority(ordinaryOwner, true),
		).toThrowError(/platform-admin authority/);
		expect(() =>
			__organizationsTest.requireForceDeleteAuthority(ordinaryOwner, false),
		).not.toThrow();
		expect(() =>
			__organizationsTest.requireForceDeleteAuthority(platformAdmin, true),
		).not.toThrow();
	});

	it("lets a tenant owner delegate the picker's full selection", () => {
		expect(() =>
			__organizationsTest.assertDelegatableApiKeyScopes(
				ordinaryOwner,
				TENANT_DELEGABLE_API_KEY_SCOPES,
			),
		).not.toThrow();
	});

	it.each(platformScopes)(
		"refuses and names %s when a tenant owner tries to delegate it",
		(scope) => {
			expect(() =>
				__organizationsTest.assertDelegatableApiKeyScopes(ordinaryOwner, [
					"apps:read",
					scope,
				]),
			).toThrowError(
				expect.objectContaining({
					code: "FORBIDDEN",
					message: expect.stringContaining(scope),
				}),
			);
		},
	);

	it("lets platform authority delegate restricted scopes", () => {
		expect(() =>
			__organizationsTest.assertDelegatableApiKeyScopes(
				platformAdmin,
				platformScopes,
			),
		).not.toThrow();
	});
});

describe("member permission overrides", () => {
	it("grants an overridden permission the role does not carry", () => {
		const viewer = {
			...userContext({ userRole: "viewer" }),
			userPermissionOverrides: ["team:manage"],
		};
		expect(userHoldsPermission(viewer, "team:manage")).toBe(true);
		expect(userHoldsPermission(viewer, "billing:manage")).toBe(false);
	});

	it.each(["platform:admin", "catalog:manage"] as const)(
		"refuses %s in tenant grants and ignores it in persisted overrides",
		(permission) => {
			const viewer = {
				...userContext({ userRole: "viewer" }),
				userPermissionOverrides: [permission],
			};
			expect(isTenantGrantablePermission(permission)).toBe(false);
			expect(userHoldsPermission(viewer, permission)).toBe(false);
		},
	);

	it("is additive only — an override cannot remove role authority", () => {
		const owner = {
			...userContext({ userRole: "owner" }),
			userPermissionOverrides: ["team:manage"],
		};
		expect(userHoldsPermission(owner, "billing:manage")).toBe(true);
	});

	it("keeps an override's authority, not a stale token's, after a demotion", () => {
		const demoted = {
			...userContext({
				userRole: "member",
				roles: ["admin"],
				permissions: ["settings:manage"],
			}),
			userPermissionOverrides: ["team:manage"],
		};
		expect(userHoldsPermission(demoted, "team:manage")).toBe(true);
		expect(userHoldsPermission(demoted, "settings:manage")).toBe(false);
	});

	it("bounds custom token roles to member-tier permissions", () => {
		const demoted = userContext({
			userRole: "viewer",
			roles: ["operations"],
			permissions: ["settings:manage", "os:author"],
		});
		expect(userHoldsPermission(demoted, "settings:manage")).toBe(false);
		expect(userHoldsPermission(demoted, "os:author")).toBe(true);
	});

	it("still requires an authenticated user", () => {
		expect(
			userHoldsPermission(
				{ userRole: "viewer", userPermissionOverrides: ["team:manage"] },
				"team:manage",
			),
		).toBe(false);
	});
});
