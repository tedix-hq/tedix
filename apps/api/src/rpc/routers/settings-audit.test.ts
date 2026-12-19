import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { apps } from "@tedix/db/schema/apps";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { apiKeys } from "@tedix/db/schema/api-keys";
import { organizationPurposeCharters } from "@tedix/db/schema/organization-purpose";
import { organizationSecrets } from "@tedix/db/schema/organization-secrets";
import { organizations } from "@tedix/db/schema/organizations";
import { tediObjectives } from "@tedix/db/schema/tedi-objectives";
import {
	appSecrets,
	mcpToolApprovalGrants,
	roleTemplates,
} from "@tedix/db/schema";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../test-context";
import { appSecretsContractRouter } from "./app-secrets";
import {
	setActionTypeOptIn,
	setOrganizationAutoApproval,
} from "./mcp-governance-opt-ins";
import { organizationPurposeContractRouter } from "./organization-purpose";
import { organizationSecretsContractRouter } from "./organization-secrets";
import {
	createApiKeyContract,
	revokeApiKeyContract,
	deleteApiKeyContract,
	rotateApiKeyContract,
} from "./organizations-api-keys";
import { roleTemplatesContractRouter } from "./role-templates";
import { webPushRouter } from "./web-push";
import {
	disableMcpAuthorizationContract,
	stageHumanMcpConsentContract,
	revokeHumanMcpConsentContract,
} from "./organizations-mcp-authorizations";
import {
	configureSsoContract,
	generateSsoSetupLinkContract,
} from "./organizations-sso";

const setupUrl = "https://sso.example.test/setup?token=private";
vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			tenant: {
				getSettings: async () => ({ ok: true, data: {} }),
				configureSettings: async () => ({ ok: true }),
				generateSSOConfigurationLink: async () => ({
					ok: true,
					data: { adminSSOConfigurationLink: setupUrl },
				}),
			},
		},
	}),
}));

const revision = "00000000-0000-4000-8000-000000000099";
vi.mock("../../lib/human-mcp-sign-ins", () => ({
	disableHumanMcpAuthorization: vi.fn(
		async () => "00000000-0000-4000-8000-000000000099",
	),
}));
vi.mock("../../lib/human-mcp-consent", () => ({
	stageHumanMcpConsent: vi.fn(
		async () => "00000000-0000-4000-8000-000000000099",
	),
	revokeHumanMcpConsent: vi.fn(
		async () => "00000000-0000-4000-8000-000000000099",
	),
}));
const org = "00000000-0000-4000-8000-000000000001";

describe("settings routers persist actor audit rows", () => {
	it("writes one audit row for the actor and new Purpose Charter revision", async () => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys = OFF");
			sqlite.exec(
				schemaDdl(auditEvents, organizationPurposeCharters, tediObjectives),
			);
			const db = createDbClient(createD1Facade(sqlite));
			const context = userContext({
				db,
				organizationId: org,
				userId: "person-a",
				permissions: ["settings:manage"],
			});
			const client = createRouterClient(organizationPurposeContractRouter, {
				context,
			});
			const charter = await client.createRevision({
				purpose: "Help teams coordinate their work.",
				revisionReason: "Initial charter",
			});

			expect(await db.select().from(auditEvents)).toMatchObject([
				{
					action: "organization.purpose_charter.revised",
					organizationId: org,
					actorId: "person-a",
					actorType: "user",
					resourceType: "purpose_charter",
					resourceId: charter.id,
				},
			]);
		} finally {
			sqlite.close();
		}
	});

	it("audits app secret changes and plaintext reveals using only resource IDs", async () => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys = OFF");
			sqlite.exec(schemaDdl(auditEvents, apps, appSecrets));
			const db = createDbClient(createD1Facade(sqlite));
			const appId = "00000000-0000-4000-8000-000000000002";
			await db.insert(apps).values({
				id: appId,
				organizationId: org,
				name: "Example",
				slug: "example",
			});
			const context = userContext({
				db,
				organizationId: org,
				userId: "person-a",
				userRole: "owner",
				roles: ["owner", "platform-admin"],
				permissions: ["secrets:manage"],
				env: {
					ENVIRONMENT: "test",
					SECRETS_MASTER_KEY: "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE=",
				} as unknown as CloudflareEnv,
			});
			const client = createRouterClient(appSecretsContractRouter, { context });
			const name = "EXAMPLE_KEY";
			const value = "synthetic-rotated-value";
			const { id: secretId } = await client.set({
				appId,
				name,
				value: "synthetic-initial-value",
			});
			await client.set({ appId, name, value });
			await client.list({ appId });
			expect((await client.get({ appId, secretId })).value).toBe(value);
			expect(await client.delete({ appId, secretId })).toEqual({
				success: true,
			});
			await expect(client.get({ appId, secretId })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});

			const rows = await db.select().from(auditEvents);
			expect(rows.map(({ action }) => action).sort()).toEqual([
				"os.app_secret.deleted",
				"os.app_secret.revealed",
				"os.app_secret.set",
				"os.app_secret.set",
			]);
			for (const { metadata, ...row } of rows) {
				expect(row).toMatchObject({
					resourceType: "app_secret",
					resourceId: secretId,
					organizationId: org,
					actorId: "person-a",
					actorType: "user",
				});
				expect(metadata).toEqual({ appId, platformAdmin: true });
			}
		} finally {
			sqlite.close();
		}
	});

	it("audits real secret, API key, role and push writes and human consent changes", async () => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys = OFF");
			sqlite.exec(
				schemaDdl(
					auditEvents,
					apiKeys,
					organizationSecrets,
					organizations,
					roleTemplates,
					userConfigs,
				),
			);
			const db = createDbClient(createD1Facade(sqlite));
			await db
				.insert(organizations)
				.values({ id: org, name: "Example", slug: "example" });
			const context = userContext({
				db,
				organizationId: org,
				userId: "person-a",
				userRole: "owner",
				roles: ["owner"],
				permissions: ["settings:manage", "secrets:manage", "os:read"],
				env: {
					ENVIRONMENT: "test",
					SECRETS_MASTER_KEY: "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE=",
				} as unknown as CloudflareEnv,
			});
			const secrets = createRouterClient(organizationSecretsContractRouter, {
				context,
			});
			const secret = await secrets.set({
				organizationId: org,
				name: "EXAMPLE_KEY",
				value: "PRIVATE-CREDENTIAL",
			});
			await secrets.delete({ organizationId: org, secretId: secret.id });
			const keyClient = createRouterClient(
				{
					createApiKey: createApiKeyContract,
					revokeApiKey: revokeApiKeyContract,
					deleteApiKey: deleteApiKeyContract,
				},
				{ context },
			);
			const key = await keyClient.createApiKey({
				organizationId: org,
				name: "Example",
				scopes: ["apps:read"],
			});
			await keyClient.revokeApiKey({
				organizationId: org,
				keyId: key.apiKey.id,
			});
			await keyClient.deleteApiKey({
				organizationId: org,
				keyId: key.apiKey.id,
			});
			await createRouterClient(roleTemplatesContractRouter, { context }).create(
				{
					organizationId: org,
					key: "example",
					name: "Example",
					persona: "PRIVATE-PERSONA",
				},
			);
			await createRouterClient(webPushRouter, { context }).setPreferences({
				mutedProjectIds: [],
			});
			const consent = createRouterClient(
				{
					disableMcpAuthorization: disableMcpAuthorizationContract,
					stageMultiOrgMcpConsent: stageHumanMcpConsentContract,
					revokeMultiOrgMcpConsent: revokeHumanMcpConsentContract,
				},
				{ context },
			);
			await consent.disableMcpAuthorization({
				mcpServerId: "server-a",
				clientId: "client-a",
				expectedRevision: revision,
			});
			await consent.stageMultiOrgMcpConsent({
				resourceUrl: "https://example.test/mcp",
				clientId: "client-a",
				selectedTenantIds: [org],
				approvedScopes: ["mcp:apps.read"],
			});
			await consent.revokeMultiOrgMcpConsent({
				resourceUrl: "https://example.test/mcp",
				clientId: "client-a",
			});
			const rows = await db.select().from(auditEvents);
			expect(rows.map((row) => row.action).sort()).toEqual(
				[
					"organization.secret.set",
					"organization.secret.deleted",
					"organization.api_key.created",
					"organization.api_key.revoked",
					"organization.api_key.deleted",
					"organization.role_template.created",
					"organization.web_push.preferences_set",
					"organization.mcp_authorization.disabled",
					"organization.mcp_consent.staged",
					"organization.mcp_consent.revoked",
				].sort(),
			);
			for (const row of rows)
				expect(row).toMatchObject({
					actorType: "user",
					actorId: "person-a",
					organizationId: org,
				});
			expect(JSON.stringify(rows)).not.toContain("PRIVATE-");
			expect(JSON.stringify(rows)).not.toContain(key.rawKey);
		} finally {
			sqlite.close();
		}
	});
});

it.each(["revoked", "expired"] as const)(
	"rejects API key rotation with CONFLICT when status is %s",
	async (status) => {
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec(schemaDdl(organizations, apiKeys));
			const db = createDbClient(createD1Facade(sqlite));
			await db
				.insert(organizations)
				.values({ id: org, name: "Example", slug: "example" });
			const keyId = "00000000-0000-4000-8000-000000000002";
			await db.insert(apiKeys).values({
				id: keyId,
				organizationId: org,
				name: "Example",
				keyHash: "fixture-hash",
				keyPreview: "fixture",
				status,
			});
			const rotate = createRouterClient(rotateApiKeyContract, {
				context: userContext({
					db,
					organizationId: org,
					userRole: "owner",
					roles: ["owner"],
					permissions: ["api_keys:manage"],
					claims: { su: true },
				}),
			});

			await expect(
				rotate({ organizationId: org, keyId }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: `Cannot rotate a ${status} API key`,
			});
		} finally {
			sqlite.close();
		}
	},
);

it("audits SSO configuration and setup link creation without storing the URL", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec(schemaDdl(organizations, auditEvents));
		const db = createDbClient(createD1Facade(sqlite));
		await db.insert(organizations).values({
			id: org,
			name: "Example",
			slug: "example",
			descopeTenantId: "example-tenant",
		});
		const context = userContext({
			db,
			organizationId: org,
			userId: "person-a",
			userRole: "owner",
			permissions: ["settings:manage"],
		});
		const client = createRouterClient(
			{
				configureSso: configureSsoContract,
				generateSsoSetupLink: generateSsoSetupLinkContract,
			},
			{ context },
		);
		await client.configureSso({
			organizationId: org,
			settings: { enabled: true },
		});
		expect(await client.generateSsoSetupLink({ organizationId: org })).toEqual({
			url: setupUrl,
		});

		const rows = await db.select().from(auditEvents);
		expect(rows.map(({ action }) => action).sort()).toEqual([
			"organization.sso.configured",
			"organization.sso.setup_link_created",
		]);
		for (const row of rows) {
			expect(row).toMatchObject({
				organizationId: org,
				resourceType: "organization",
				resourceId: org,
				actorType: "user",
				actorId: "person-a",
			});
		}
		expect(JSON.stringify(rows)).not.toContain(setupUrl);
	} finally {
		sqlite.close();
	}
});

describe("approval settings audit", () => {
	const groupId = "workspace_management";

	it.each([
		{
			change: { kind: "group", groupId, enabled: false },
			action: "auto_approval_policy.changed",
			metadata: { groupId, enabled: false },
		},
		{
			change: { kind: "tool", toolName: "Start_Widget_Preview", mode: "auto" },
			action: "auto_approval_policy.changed",
			metadata: { toolName: "start_widget_preview", mode: "auto" },
		},
		{
			change: { kind: "agentDelegation", enabled: true },
			action: "agent_delegation_policy.changed",
			metadata: { enabled: true },
		},
		{
			change: { actionType: "comment_on_issue", enabled: true },
			action: "action_type_opt_in.changed",
			metadata: { actionType: "comment_on_issue", enabled: true },
		},
	] as const)(
		"persists one audit row for $change",
		async ({ change, action, metadata }) => {
			const sqlite = new DatabaseSync(":memory:");
			try {
				sqlite.exec(
					schemaDdl(organizations, auditEvents, mcpToolApprovalGrants),
				);
				const db = createDbClient(createD1Facade(sqlite));
				await db
					.insert(organizations)
					.values({ id: org, name: "Example", slug: "example" });
				const context = userContext({
					db,
					organizationId: org,
					userId: "person-a",
					sub: "person-a",
					permissions: ["settings:manage"],
				});
				context.organizationMembership = {
					organizationId: org,
					subject: "person-a",
					id: "member-a",
					userId: "person-a",
					descopeUserId: "person-a",
					kind: "human",
					role: "owner",
					status: "active",
					customPermissions: null,
				};
				const client = createRouterClient(
					{ setOrganizationAutoApproval, setActionTypeOptIn },
					{ context },
				);
				if ("kind" in change) await client.setOrganizationAutoApproval(change);
				else await client.setActionTypeOptIn(change);

				expect(await db.select().from(auditEvents)).toMatchObject([
					{
						organizationId: org,
						actorId: "person-a",
						actorType: "user",
						resourceType: "organization",
						resourceId: org,
						action,
						metadata,
					},
				]);
			} finally {
				sqlite.close();
			}
		},
	);
});

vi.mock("@tedix/db/queries/mcp-consent/verification", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/mcp-consent/verification")
	>()),
	getMcpConsentResource: vi.fn(async () => ({
		organizationId: "00000000-0000-4000-8000-000000000001",
	})),
}));
