import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import {
	beforeEach,
	afterEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { apiKeys } from "@tedix/db/schema/api-keys";
import * as agentTables from "@tedix/db/schema/external-agent-identity";
import {
	disableExternalAgentPrincipal,
	setExternalAgentPrincipalStatus,
} from "@tedix/db/queries/external-agent-identity/principals";
import {
	acquireExternalAgentMcpIssuanceLease,
	recordExternalAgentMcpCredentialUnderLease,
} from "@tedix/db/queries/external-agent-identity/mcp-credential-leases";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { listReapableExternalAgentMcpCredentials } from "@tedix/db/queries/external-agent-identity/mcp-credential-reaping";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({ remove: vi.fn() }));
vi.mock("@tedix/auth/aih-client", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-client")>()),
	deleteDescopeMcpServerClients: mocks.remove,
}));
import { externalAgentIdentityContractRouter } from "./external-agent-identity";
const ORG = "00000000-0000-4000-8000-000000000001";
const PRINCIPAL = "00000000-0000-4000-8000-000000000002";
const SESSION = "00000000-0000-4000-8000-000000000003";
const OTHER_ORG = "00000000-0000-4000-8000-000000000099";
const NOW = "2030-01-01T00:00:00.000Z";
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let db: ReturnType<typeof createDbClient>;
const params = { organizationId: ORG, principalId: PRINCIPAL };
const disableInput = { ...params, reason: "Fixture switch off" };
const credential = {
	...params,
	id: "fixture-credential",
	sessionId: SESSION,
	clientRecordId: "fixture-client",
	mcpServerId: "fixture-server",
	mcpServerUrl: "https://example.mcp.tedix.dev/mcp",
	issuedAt: NOW,
	expiresAt: "2030-01-01T00:10:00.000Z",
};
const resolveSession = () =>
	resolveAuthorizedExternalAgentMcpSession(db, {
		...params,
		sessionId: SESSION,
		clientRecordId: credential.clientRecordId,
		now: NOW,
	});
const reapableCredentials = () =>
	listReapableExternalAgentMcpCredentials(db, {
		expiredBefore: NOW,
		limit: 500,
	});

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(NOW));
	mocks.remove.mockReset().mockResolvedValue(undefined);
	core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG, OTHER_ORG);

	db = core.db;
	await db.insert(apiKeys).values({
		id: "fixture-key",
		organizationId: ORG,
		name: "Fixture",
		keyHash: "fictional-hash",
		keyPreview: "fixture",
		status: "active",
		previousKeyHash: "old-fictional-hash",
		previousKeyExpiresAt: "2030-01-02T00:00:00.000Z",
	});
	await db.insert(agentTables.externalAgentPrincipals).values({
		id: PRINCIPAL,
		organizationId: ORG,
		key: "fixture",
		displayName: "Fixture",
		credentialBindingType: "api_key",
		credentialBindingId: "fixture-key",
		createdByType: "user",
		createdById: "fixture-owner",
		metadata: { platform: "codex-cloud", allowedScopes: ["mcp:work.read"] },
	});
	await db.insert(agentTables.externalAgentSessions).values({
		id: SESSION,
		...params,
		externalSessionKey: "codex:fixture",
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "fixture",
		modelId: "fixture",
		modelVersion: "1",
		identitySource: "native",
		startedAt: NOW,
		lastSeenAt: NOW,
	});
	await db.insert(agentTables.externalAgentMcpCredentials).values(credential);
});
afterEach(() => {
	vi.useRealTimers();
});
function client(role = "admin", organizationId = ORG) {
	const context = {
		authType: "user",
		user: { sub: "fixture-owner" },
		userRole: role,
		organizationId,
		db,
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "fixture",
			DESCOPE_MANAGEMENT_KEY: "fictional-management",
		},
		headers: new Headers(),
		rateLimiter: { limit: async () => ({ success: true }) },
		url: new URL("https://api.tedix.test/rpc"),
		waitUntil: () => {},
	} as unknown as BaseContext;
	return createRouterClient(externalAgentIdentityContractRouter, { context });
}
describe("external-agent switch off", () => {
	it.each([
		["revoked", "UPDATE api_keys SET status='revoked'"],
		["expired", `UPDATE api_keys SET expires_at='${NOW}'`],
		["wrong tenant", `UPDATE api_keys SET organization_id='${OTHER_ORG}'`],
		["missing", "DELETE FROM api_keys"],
	])("denies the next MCP call when the bound key is %s", async (_, sql) => {
		expect(await resolveSession()).not.toBeNull();
		await core.engine.exec(sql);
		expect(await resolveSession()).toBeNull();
	});
	it("leaves owner-host credentials independent of API keys", async () => {
		await core.engine.exec(
			"UPDATE external_agent_principals SET credential_binding_type='owner_user'; DELETE FROM api_keys",
		);
		expect(await resolveSession()).not.toBeNull();
	});
	it("revokes the bound key and fences in-flight issuance even after resume", async () => {
		const lease = {
			...params,
			id: "lease",
			sessionId: SESSION,
			mcpServerId: credential.mcpServerId,
			ownerToken: "lease-owner",
			now: NOW,
			expiresAt: "2030-01-01T00:01:00.000Z",
		};
		expect(await acquireExternalAgentMcpIssuanceLease(db, lease)).toBe(true);
		await disableExternalAgentPrincipal(db, { ...disableInput, now: NOW });
		expect(
			(
				await core.engine.query(
					"SELECT status, previous_key_hash FROM api_keys",
				)
			).rows[0],
		).toMatchObject({ status: "revoked", previous_key_hash: null });
		await setExternalAgentPrincipalStatus(db, {
			...params,
			status: "active",
			updatedAt: NOW,
		});
		expect(await resolveSession()).toBeNull();
		await expect(
			recordExternalAgentMcpCredentialUnderLease(db, {
				...credential,
				id: "racing-credential",
				clientRecordId: "racing-client",
				leaseOwnerToken: lease.ownerToken,
				leaseNow: NOW,
			}),
		).rejects.toThrow("no longer owns");
	});
	it("keeps MCP access if local disable rolls back", async () => {
		await core.engine.exec(`
		CREATE FUNCTION fail_key_revoke() RETURNS trigger LANGUAGE plpgsql
		AS $$ BEGIN RAISE EXCEPTION 'fixture failure'; END; $$;
		CREATE TRIGGER fail_key_revoke BEFORE UPDATE ON api_keys
		FOR EACH ROW EXECUTE FUNCTION fail_key_revoke();
	`);
		await expect(
			disableExternalAgentPrincipal(db, { ...disableInput, now: NOW }),
		).rejects.toThrow("fixture failure");
		expect(await resolveSession()).not.toBeNull();
	});
	it("cleans up a backlog larger than D1's bind parameter limit", async () => {
		const backlog = Array.from({ length: 120 }, (_, i) => ({
			...credential,
			id: `credential-${i}`,
			clientRecordId: `client-${i}`,
		}));
		for (const row of backlog) {
			await db.insert(agentTables.externalAgentMcpCredentials).values(row);
		}
		await client().disablePrincipal(disableInput);
		const deletedIds = mocks.remove.mock.calls.flatMap(
			([, request]) => request.ids,
		);
		expect(deletedIds.sort()).toEqual(
			[credential, ...backlog].map((row) => row.clientRecordId).sort(),
		);
		expect(await reapableCredentials()).toEqual([]);
	});
	it("keeps local denial and queues cleanup on provider failure", async () => {
		mocks.remove.mockRejectedValue(new Error("provider unavailable"));
		expect(await client().disablePrincipal(disableInput)).toMatchObject({
			metadata: { providerCleanup: "failed" },
		});
		expect(await resolveSession()).toBeNull();
		expect(await reapableCredentials()).toEqual([
			{
				clientRecordId: credential.clientRecordId,
				mcpServerId: credential.mcpServerId,
			},
		]);
	});
	it("denies MCP access before remote deletion and does not delete again on retry", async () => {
		mocks.remove.mockImplementation(resolveSession);
		const { disablePrincipal } = client();
		expect(await disablePrincipal(disableInput)).toMatchObject({
			status: "suspended",
			metadata: { providerCleanup: "done" },
		});
		await expect(mocks.remove.mock.results[0]?.value).resolves.toBeNull();
		await disablePrincipal(disableInput);
		expect(mocks.remove).toHaveBeenCalledTimes(1);
	});
	it.each([
		["member", "member", ORG],
		["admin from another tenant", "admin", OTHER_ORG],
	])(
		"rejects a %s without revoking access or deleting the client",
		async (_, role, organizationId) => {
			await expect(
				client(role, organizationId).disablePrincipal(disableInput),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await resolveSession()).not.toBeNull();
			expect(mocks.remove).not.toHaveBeenCalled();
		},
	);
});
