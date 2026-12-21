import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { McpRevocationProofError } from "@tedix/auth/mcp-installation-revocation";
import { createDbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { apps } from "@tedix/db/schema/apps";
import { appCatalog } from "@tedix/db/schema/catalog";
import { organizations } from "@tedix/db/schema/organizations";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { auditDeliveryOutbox } from "@tedix/db/schema/audit-events";
import { getMcpConsentGrant } from "@tedix/db/queries/mcp-consent/grants";
import { replaceMcpConsentSelection } from "@tedix/db/queries/mcp-consent/selections";
import {
	getMcpConsentPending,
	stageMcpConsentPending,
} from "@tedix/db/queries/mcp-consent-pending";
import {
	mcpConsentGrants,
	mcpConsentSelections,
	mcpConsentPending,
} from "@tedix/db/schema/mcp-consent";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import mcpGrantApp from "../../http/mcp-grant-app";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { forgetHumanMcpProviderFacts } from "../../lib/mcp-grant";
import { createContext } from "../context";
import { revokeMcpInstallationContract } from "./organizations-mcp-authorizations";
import { verifyHumanMcpGrantContract } from "./verify-human-mcp-grant";

const mocks = vi.hoisted(() => ({
	loadServer: vi.fn(),
	searchClients: vi.fn(),
	loadUser: vi.fn(),
	searchConsents: vi.fn(),
	deleteConsents: vi.fn(),
	revocationProof: vi.fn(),
}));

vi.mock("@tedix/auth/mcp-installation-revocation", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/auth/mcp-installation-revocation")
	>()),
	verifyMcpRevocationProof: mocks.revocationProof,
}));

vi.mock("@tedix/auth/aih-client", () => ({
	searchDescopeMcpServerClients: mocks.searchClients,
}));
vi.mock("@tedix/auth/aih-mcp-server", () => ({
	loadDescopeMcpServer: mocks.loadServer,
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: {
			user: { loadByUserId: mocks.loadUser },
			inboundApplication: {
				searchConsents: mocks.searchConsents,
				deleteConsents: mocks.deleteConsents,
			},
		},
	}),
}));

const input = {
	descopeUserId: "user-example",
	mcpServerId: "server-example",
	clientId: "client-example",
	consentId: "consent-example",
	consentRevision: "00000000-0000-4000-8000-000000000002",
	selectedTenantIds: ["tenant-example"],
	tokenScopes: ["mcp:apps.read"],
};
const selection = {
	descopeUserId: input.descopeUserId,
	mcpServerId: input.mcpServerId,
	clientId: input.clientId,
	appId: "app-example",
	revision: input.consentRevision,
	status: "active" as const,
	selectedTenantIds: input.selectedTenantIds,
	approvedScopes: input.tokenScopes,
};

/** The provider approves these scopes for the resource and the consent. */
function providerScopes(scopes: string[]) {
	mocks.loadServer.mockResolvedValue({
		id: input.mcpServerId,
		type: "mcp",
		audienceWhitelist: ["https://example.test/mcp"],
		approvedScopes: { connectionsScopes: scopes.map((name) => ({ name })) },
	});
	mocks.searchConsents.mockResolvedValue({
		ok: true,
		data: [
			{
				id: input.consentId,
				appId: selection.appId,
				userId: input.descopeUserId,
				scopes,
			},
		],
	});
}

const revokeRequest = {
	resourceUrl: "https://example.test/mcp",
	accessToken: "signed-install-proof",
	refreshToken: "removed-install-refresh",
};

beforeEach(() => {
	vi.resetAllMocks();
	forgetHumanMcpProviderFacts();
	providerScopes(input.tokenScopes);
	mocks.searchClients.mockResolvedValue([
		{
			id: selection.appId,
			mcpServerId: input.mcpServerId,
			clientId: input.clientId,
			status: "verified",
		},
	]);
	mocks.loadUser.mockResolvedValue({
		ok: true,
		data: { userTenants: [{ tenantId: "tenant-example" }] },
	});
});

/** A primary that answers every query with D1's overload error. */
const overloaded: D1Database = (() => {
	const statement: D1PreparedStatement = new Proxy({} as D1PreparedStatement, {
		get: (_, key) =>
			key === "bind"
				? () => statement
				: async () => {
						throw new Error("D1_ERROR: D1 DB is overloaded");
					},
	});
	return {
		prepare: () => statement,
		batch: async () => {
			throw new Error("D1_ERROR: D1 DB is overloaded");
		},
	} as unknown as D1Database;
})();

const seedResource = `INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('00000000-0000-4000-8000-000000000001', 'Example', 'example', 'tenant-example');
	INSERT INTO organization_members (id, organization_id, descope_user_id, email, status) VALUES ('member', '00000000-0000-4000-8000-000000000001', 'user-example', 'person@example.test', 'active');
	INSERT INTO apps (id, organization_id, name, slug, metadata) VALUES ('resource-example', '00000000-0000-4000-8000-000000000001', 'Example', 'example-unified', '{"mcpConfig":{"multiOrgConsent":true,"descopeResourceId":"server-example","expectedAudience":"https://example.test/mcp","authMode":"authenticated","codeMode":true}}');`;

function d1Fixture({ primaryDown = false } = {}) {
	const views = [new DatabaseSync(":memory:"), new DatabaseSync(":memory:")];
	onTestFinished(() => views.forEach((view) => view.close()));
	for (const view of views) {
		for (const table of [
			organizations,
			organizationMembers,
			appCatalog,
			apps,
			mcpConsentGrants,
			mcpConsentSelections,
			mcpConsentPending,
		])
			view.exec(schemaDdl(table));
		view.exec(seedResource);
	}
	const [replica, primary] = views.map((view) => createD1Facade(view));
	const writer = primaryDown ? overloaded : primary!;
	const withSession = vi.fn((constraint: string) => {
		let source = constraint === "first-primary" ? writer : replica!;
		return {
			prepare: (sql: string) => {
				if (!/^\s*select\b/i.test(sql)) source = writer;
				return source.prepare(sql);
			},
			batch: (statements: D1PreparedStatement[]) => {
				source = writer;
				return writer.batch(statements);
			},
			getBookmark: () => null,
		};
	});
	const binding = { ...primary!, withSession } as D1Database;
	return {
		client: grantClient({ ...providerEnv, DB: binding } as CloudflareEnv),
		withSession,
		primary: createDbClient(primary!),
		replica: createDbClient(replica!),
	};
}

const providerEnv = {
	DESCOPE_PROJECT_ID: "project-example",
	DESCOPE_MANAGEMENT_KEY: "key-example",
};

function grantClient(env: CloudflareEnv) {
	const context = createContext(
		new Request(
			"https://api.internal/rpc/organizations/verifyMultiOrgMcpGrant",
			{
				headers: { "X-Service-Binding": "true" },
			},
		),
		env,
	);
	return createRouterClient(
		{
			verify: verifyHumanMcpGrantContract,
			revokeMcpInstallation: revokeMcpInstallationContract,
		},
		{ context, interceptors: [({ next }) => withCoreStore(env, () => next())] },
	);
}

async function postgresFixture() {
	const { engine, db, url } = await migratedCoreFixture();
	await engine.exec(seedResource);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		API_URL: "https://api.example.test",
		...providerEnv,
	} as CloudflareEnv;
	return { db, env, client: grantClient(env) };
}

describe("MCP authorization on Postgres", () => {
	it("accepts both the step-up union and the earlier revision of a shared client", async () => {
		const { client, env, db } = await postgresFixture();
		await replaceMcpConsentSelection(db, selection);
		const scopes = ["mcp:apps.read", "mcp:work.read"];
		providerScopes(scopes);
		const staged = await stageMcpConsentPending(db, {
			...selection,
			revision: "00000000-0000-4000-8000-000000000003",
			expectedActiveRevision: selection.revision,
			approvedScopes: ["mcp:work.read"],
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		const response = await withCoreStore(env, () =>
			mcpGrantApp.fetch(
				new Request(
					"https://api.internal/rpc/organizations/verifyMultiOrgMcpGrant",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
						},
						body: JSON.stringify({
							json: {
								...input,
								consentRevision: staged.revision,
								tokenScopes: scopes,
								supportsConsentScopeCeiling: true,
							},
						}),
					},
				),
				env,
				{ waitUntil() {}, passThroughOnException() {}, props: {} },
			),
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			json: { allowed: true, effectiveScopes: scopes },
		});
		await expect(
			client.verify({
				...input,
				tokenScopes: scopes,
				supportsConsentScopeCeiling: true,
			}),
		).resolves.toMatchObject({
			allowed: true,
			effectiveScopes: input.tokenScopes,
		});
	});

	it("revokes one install and its refresh token while another install sharing the same consent keeps working, then releases the consent with the last install", async () => {
		const { client, db } = await postgresFixture();
		await replaceMcpConsentSelection(db, selection);
		const second = {
			...input,
			consentRevision: "00000000-0000-4000-8000-000000000003",
		};
		await db.insert(coreTable(db, mcpConsentGrants)).values([
			{ ...selection, revision: second.consentRevision },
			{
				...selection,
				clientId: "cli-client",
				appId: "cli-app",
				revision: "cli-install",
			},
			{
				...selection,
				descopeUserId: "another-user",
				revision: "other-user-install",
			},
		]);
		await stageMcpConsentPending(db, {
			...selection,
			expectedActiveRevision: selection.revision,
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		mocks.revocationProof.mockResolvedValue({
			descopeUserId: input.descopeUserId,
			clientId: input.clientId,
			revision: input.consentRevision,
			revocationEndpoint: "https://auth.example.test/revoke",
		});
		const provider = vi.fn(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", provider);
		onTestFinished(() => vi.unstubAllGlobals());
		await expect(client.verify(input)).resolves.toMatchObject({
			allowed: true,
		});
		await expect(client.verify(second)).resolves.toMatchObject({
			allowed: true,
		});
		await expect(client.revokeMcpInstallation(revokeRequest)).resolves.toEqual({
			revoked: true,
			consentRevision: input.consentRevision,
		});
		const audit = await db.select().from(coreTable(db, auditDeliveryOutbox));
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({
			organizationId: "00000000-0000-4000-8000-000000000001",
			resourceType: "mcp_installation",
			resourceId: input.consentRevision,
		});
		expect(JSON.stringify(audit)).not.toMatch(
			/signed-install-proof|removed-install-refresh/,
		);
		expect(provider).toHaveBeenCalledOnce();
		const [url, init] = provider.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe("https://auth.example.test/revoke");
		expect(Object.fromEntries(init.body as URLSearchParams)).toMatchObject({
			token: revokeRequest.refreshToken,
			client_id: input.clientId,
		});
		await expect(client.verify(input)).resolves.toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
		await expect(client.verify(second)).resolves.toMatchObject({
			allowed: true,
		});
		expect(
			await getMcpConsentGrant(db, {
				...selection,
				revision: "cli-install",
				clientId: "cli-client",
			}),
		).not.toBeNull();
		expect(
			await getMcpConsentGrant(db, {
				...selection,
				revision: "other-user-install",
				descopeUserId: "another-user",
			}),
		).not.toBeNull();
		expect(await getMcpConsentPending(db, selection)).toBeNull();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();

		// Ending the last install of this app deletes the person's provider
		// consent, so signing the agent in again shows the consent screen.
		mocks.deleteConsents.mockResolvedValue({ ok: true });
		mocks.revocationProof.mockResolvedValue({
			descopeUserId: input.descopeUserId,
			clientId: input.clientId,
			revision: second.consentRevision,
			revocationEndpoint: "https://auth.example.test/revoke",
		});
		await client.revokeMcpInstallation(revokeRequest);
		expect(mocks.deleteConsents).toHaveBeenCalledExactlyOnceWith({
			appId: selection.appId,
			userIds: [input.descopeUserId],
		});

		// A sign-in that still skipped the screen is sent back to sign in again.
		const {
			consentRevision: _revision,
			selectedTenantIds: _selected,
			...token
		} = input;
		await expect(
			client.verify({
				...token,
				supportsConsentScopeCeiling: true,
				inheritExistingGrant: true,
			}),
		).resolves.toMatchObject({
			allowed: false,
			reason: "provider_consent_missing",
		});
	});

	it("answers 404 for an unknown resource, 401 for an unverifiable token and 503 for a metadata outage when ending an installation", async () => {
		const { client } = await postgresFixture();
		await expect(
			client.revokeMcpInstallation({
				...revokeRequest,
				resourceUrl: "https://unknown.test/mcp",
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		mocks.revocationProof.mockRejectedValueOnce(new McpRevocationProofError());
		await expect(
			client.revokeMcpInstallation(revokeRequest),
		).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		mocks.revocationProof.mockRejectedValueOnce(
			new Error("OAuth metadata unavailable"),
		);
		await expect(
			client.revokeMcpInstallation(revokeRequest),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	it.each([
		{ change: { status: "revoked" as const }, reason: "consent_obsolete" },
		{
			change: { selectedTenantIds: ["tenant-other"] },
			reason: "selection_mismatch",
		},
	])(
		"does not authorize an unusable grant: $change",
		async ({ change, reason }) => {
			const { client, db } = await postgresFixture();
			await replaceMcpConsentSelection(db, { ...selection, ...change });
			await expect(client.verify(input)).resolves.toMatchObject({
				allowed: false,
				reason,
			});
		},
	);

	it("keeps provider failure retryable instead of declaring consent invalid", async () => {
		const { client, db } = await postgresFixture();
		await replaceMcpConsentSelection(db, selection);
		mocks.loadUser.mockRejectedValue(new Error("Provider unavailable"));
		await expect(client.verify(input)).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
	});
});

describe("grant verification across D1 replica lag", () => {
	it.each(["missing", "expired pending"])(
		"verifies a fresh primary grant when the replica has %s consent",
		async (state) => {
			const { client, primary, replica, withSession } = d1Fixture();
			await replaceMcpConsentSelection(primary, selection);
			if (state === "expired pending") {
				await stageMcpConsentPending(replica, {
					...selection,
					expectedActiveRevision: null,
					expiresAt: "2000-01-01T00:00:00.000Z",
				});
			}
			await expect(client.verify(input)).resolves.toMatchObject({
				allowed: true,
				reason: "active",
			});
			expect(withSession.mock.calls.map(([constraint]) => constraint)).toEqual([
				"first-unconstrained",
				"first-primary",
			]);
		},
	);

	it("refuses a removed grant the replica still allows after only one primary retry", async () => {
		const { client, replica, withSession } = d1Fixture();
		await replaceMcpConsentSelection(replica, selection);
		await expect(client.verify(input)).resolves.toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
		expect(withSession.mock.calls.map(([constraint]) => constraint)).toEqual([
			"first-unconstrained",
			"first-primary",
		]);
	});

	it("keeps an existing installation working on the replica while the primary is overloaded, without writing", async () => {
		const { client, replica } = d1Fixture({ primaryDown: true });
		await replaceMcpConsentSelection(replica, selection);
		// The touch and any pending activation would write to the primary and fail.
		await expect(client.verify(input)).resolves.toMatchObject({
			allowed: true,
			reason: "active",
		});
	});

	it("answers retryable unavailable, never a refusal, when only the replica can answer", async () => {
		const { client } = d1Fixture({ primaryDown: true });
		await expect(client.verify(input)).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
	});
});
