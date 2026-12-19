import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { apiKeys } from "@tedix/db/schema/api-keys";
import {
	appSecrets,
	mcpToolApprovalGrants,
	roleTemplates,
} from "@tedix/db/schema";
import { apps } from "@tedix/db/schema/apps";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { organizationPurposeCharters } from "@tedix/db/schema/organization-purpose";
import { organizationSecrets } from "@tedix/db/schema/organization-secrets";
import { organizations } from "@tedix/db/schema/organizations";
import { tediObjectives } from "@tedix/db/schema/tedi-objectives";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { appSecretsContractRouter } from "./app-secrets";
import {
	setActionTypeOptIn,
	setOrganizationAutoApproval,
} from "./mcp-governance-opt-ins";
import { organizationPurposeContractRouter } from "./organization-purpose";
import { organizationSecretsContractRouter } from "./organization-secrets";
import {
	createApiKeyContract,
	deleteApiKeyContract,
	revokeApiKeyContract,
	rotateApiKeyContract,
} from "./organizations-api-keys";
import {
	getExpiringKeysContract,
	listApiKeysContract,
} from "./organizations-api-keys-reads";
import {
	disableMcpAuthorizationContract,
	revokeHumanMcpConsentContract,
	stageHumanMcpConsentContract,
} from "./organizations-mcp-authorizations";
import {
	configureSsoContract,
	generateSsoSetupLinkContract,
} from "./organizations-sso";
import { roleTemplatesContractRouter } from "./role-templates";
import { webPushRouter } from "./web-push";

const setupToken = "private-sso-setup-token";
const revision = "00000000-0000-4000-8000-000000000099";
const org = "00000000-0000-4000-8000-000000000001";
const actor = { organizationId: org, actorId: "person-a", actorType: "user" };
const organizationAudit = {
	...actor,
	resourceType: "organization",
	resourceId: org,
};
const { userContext } = bindTestContexts({
	organizationId: org,
	userId: actor.actorId,
	user: { sub: actor.actorId },
});
const secretEnv = {
	ENVIRONMENT: "test",
	SECRETS_MASTER_KEY: "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE=",
} as CloudflareEnv;

vi.mock("../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			tenant: {
				getSettings: async () => ({ ok: true, data: {} }),
				configureSettings: async () => ({ ok: true }),
				generateSSOConfigurationLink: async () => ({
					ok: true,
					data: {
						adminSSOConfigurationLink: `https://sso.example.test/setup?token=${setupToken}`,
					},
				}),
			},
		},
	}),
}));
vi.mock("../../lib/human-mcp-sign-ins", () => ({
	disableHumanMcpAuthorization: async () => revision,
}));
vi.mock("../../lib/human-mcp-consent", () => ({
	stageHumanMcpConsent: async () => revision,
	revokeHumanMcpConsent: async () => revision,
}));
vi.mock("@tedix/db/queries/mcp-consent/verification", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/mcp-consent/verification")
	>()),
	getMcpConsentResource: async () => ({ organizationId: org }),
}));

function auditDb(
	sqlite: DatabaseSync,
	...tables: Parameters<typeof schemaDdl>
) {
	sqlite.exec(schemaDdl(auditEvents, ...tables));
	return createDbClient(createD1Facade(sqlite));
}

function seedOrganization(db: ReturnType<typeof auditDb>) {
	return db.insert(organizations).values({
		id: org,
		name: "Example",
		slug: "example",
		descopeTenantId: "example-tenant",
	});
}

it("audits the actor and new Purpose Charter revision", async () => {
	using sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	const db = auditDb(sqlite, organizationPurposeCharters, tediObjectives);
	const client = createRouterClient(organizationPurposeContractRouter, {
		context: userContext({ db, permissions: ["settings:manage"] }),
	});
	const charter = await client.createRevision({
		purpose: "Help teams coordinate their work.",
		revisionReason: "Initial charter",
	});

	expect(await db.select().from(auditEvents)).toMatchObject([
		{
			...actor,
			action: "organization.purpose_charter.revised",
			resourceType: "purpose_charter",
			resourceId: charter.id,
		},
	]);
});

it("audits app secret writes and authorized reveals without storing plaintext", async () => {
	using sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	const db = auditDb(sqlite, apps, appSecrets);
	const appId = "00000000-0000-4000-8000-000000000002";
	await db.insert(apps).values({
		id: appId,
		organizationId: org,
		name: "Example",
		slug: "example",
	});
	const options = {
		db,
		env: secretEnv,
		userRole: "owner",
		permissions: ["secrets:manage"],
	};
	const owner = createRouterClient(appSecretsContractRouter, {
		context: userContext({ ...options, roles: ["owner"] }),
	});
	const platformAdmin = createRouterClient(appSecretsContractRouter, {
		context: userContext({ ...options, roles: ["owner", "platform-admin"] }),
	});
	const value = "synthetic-app-secret";
	const { id: secretId } = await platformAdmin.set({
		appId,
		name: "EXAMPLE_KEY",
		value,
	});

	await owner.list({ appId });
	await expect(owner.get({ appId, secretId })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await platformAdmin.get({ appId, secretId });
	await platformAdmin.delete({ appId, secretId });

	const rows = await db.select().from(auditEvents);
	expect(rows.map(({ action }) => action).sort()).toEqual([
		"os.app_secret.deleted",
		"os.app_secret.revealed",
		"os.app_secret.set",
	]);
	for (const row of rows) {
		expect(row).toMatchObject({
			...actor,
			resourceType: "app_secret",
			resourceId: secretId,
		});
		expect(row.metadata).toEqual({ appId, platformAdmin: true });
	}
	expect(JSON.stringify(rows)).not.toContain(value);
});

it("audits organization settings writes without storing credentials or persona text", async () => {
	using sqlite = new DatabaseSync(":memory:", {
		enableForeignKeyConstraints: false,
	});
	const db = auditDb(
		sqlite,
		apiKeys,
		organizationSecrets,
		organizations,
		roleTemplates,
		userConfigs,
	);
	await seedOrganization(db);
	const context = userContext({
		db,
		userRole: "owner",
		roles: ["owner"],
		permissions: ["settings:manage", "secrets:manage", "os:read"],
		env: secretEnv,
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

	const keys = createRouterClient(
		{
			createApiKey: createApiKeyContract,
			revokeApiKey: revokeApiKeyContract,
			deleteApiKey: deleteApiKeyContract,
			listApiKeys: listApiKeysContract,
			getExpiringKeys: getExpiringKeysContract,
		},
		{ context },
	);
	const key = await keys.createApiKey({
		organizationId: org,
		name: "Example",
		scopes: ["apps:read", "work:read"],
		expiresAt: "2020-01-01T00:00:00Z",
	});
	const listed = await keys.listApiKeys({ organizationId: org });
	expect(listed.data).toEqual([{ ...key.apiKey, scopes: ["apps:read"] }]);
	const expiring = await keys.getExpiringKeys({ organizationId: org });
	expect(expiring.data).toEqual([{ ...key.apiKey, warningType: "expiring" }]);

	const keyInput = { organizationId: org, keyId: key.apiKey.id };
	await keys.revokeApiKey(keyInput);
	await keys.deleteApiKey(keyInput);

	await createRouterClient(roleTemplatesContractRouter, { context }).create({
		organizationId: org,
		key: "example",
		name: "Example",
		persona: "PRIVATE-PERSONA",
	});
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
	const consentInput = {
		resourceUrl: "https://example.test/mcp",
		clientId: "client-a",
	};
	await consent.disableMcpAuthorization({
		mcpServerId: "server-a",
		clientId: consentInput.clientId,
		expectedRevision: revision,
	});
	await consent.stageMultiOrgMcpConsent({
		...consentInput,
		selectedTenantIds: [org],
		approvedScopes: ["mcp:apps.read"],
	});
	await consent.revokeMultiOrgMcpConsent(consentInput);

	const rows = await db.select().from(auditEvents);
	expect(rows.map(({ action }) => action).sort()).toEqual([
		"organization.api_key.created",
		"organization.api_key.deleted",
		"organization.api_key.revoked",
		"organization.mcp_authorization.disabled",
		"organization.mcp_consent.revoked",
		"organization.mcp_consent.staged",
		"organization.role_template.created",
		"organization.secret.deleted",
		"organization.secret.set",
		"organization.web_push.preferences_set",
	]);
	for (const row of rows) expect(row).toMatchObject(actor);
	const logged = JSON.stringify(rows);
	expect(logged).not.toContain("PRIVATE-");
	expect(logged).not.toContain(key.rawKey);
});

it.each(["revoked", "expired"] as const)(
	"rejects rotation of a %s API key",
	async (status) => {
		using sqlite = new DatabaseSync(":memory:");
		const db = auditDb(sqlite, organizations, apiKeys);
		await seedOrganization(db);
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
				userRole: "owner",
				roles: ["owner"],
				permissions: ["api_keys:manage"],
				claims: { su: true },
			}),
		});

		await expect(rotate({ organizationId: org, keyId })).rejects.toMatchObject({
			code: "CONFLICT",
		});
	},
);

it("audits SSO configuration and setup link creation without storing the setup token", async () => {
	using sqlite = new DatabaseSync(":memory:");
	const db = auditDb(sqlite, organizations);
	await seedOrganization(db);
	const client = createRouterClient(
		{
			configureSso: configureSsoContract,
			generateSsoSetupLink: generateSsoSetupLinkContract,
		},
		{
			context: userContext({
				db,
				userRole: "owner",
				permissions: ["settings:manage"],
			}),
		},
	);
	await client.configureSso({
		organizationId: org,
		settings: { enabled: true },
	});
	await client.generateSsoSetupLink({ organizationId: org });

	const rows = await db.select().from(auditEvents);
	expect(rows.map(({ action }) => action).sort()).toEqual([
		"organization.sso.configured",
		"organization.sso.setup_link_created",
	]);
	for (const row of rows) expect(row).toMatchObject(organizationAudit);
	expect(JSON.stringify(rows)).not.toContain(setupToken);
});

it.each([
	{
		change: { kind: "group", groupId: "workspace_management", enabled: false },
		action: "auto_approval_policy.changed",
		metadata: { groupId: "workspace_management", enabled: false },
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
	"audits approval settings change $change",
	async ({ change, action, metadata }) => {
		using sqlite = new DatabaseSync(":memory:");
		const db = auditDb(sqlite, organizations, mcpToolApprovalGrants);
		await seedOrganization(db);
		const context = userContext({ db, permissions: ["settings:manage"] });
		context.organizationMembership = {
			organizationId: org,
			subject: actor.actorId,
			id: "member-a",
			userId: actor.actorId,
			descopeUserId: actor.actorId,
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
			{ ...organizationAudit, action, metadata },
		]);
	},
);
