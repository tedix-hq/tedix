import { createRouterClient } from "@orpc/server";
import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import { asc } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as members from "@tedix/db/queries/member-reads";
import * as accounts from "@tedix/db/queries/connection-instances";
import * as resources from "@tedix/db/queries/os-workspaces/resources";
import * as workspaces from "@tedix/db/queries/os-workspaces/workspaces";
import * as tedis from "@tedix/db/queries/tedi-reads";
import * as skills from "@tedix/db/queries/cognitive/skill-lookups";
import * as vault from "./connections/connection-candidates";
import type { BaseContext } from "../orpc";
import { createApiPostgresFixture } from "./__tests__/api-postgres";
import { personalResourceDelegationsRouter } from "./personal-resource-delegations";
const id = "10000000-0000-4000-8000-000000000001";
const input = {
	tediId: id,
	skillId: id,
	skillRevision: 1,
	workspaceId: id,
	resourceId: id,
	connectionInstanceId: id,
	operations: ["read"],
	toolIds: ["list_events"],
	expiresAt: "2099-01-01T00:00:00Z",
};
type Fixture = Awaited<ReturnType<typeof createApiPostgresFixture>>;
async function context(fixture?: Fixture, owner = "alice", authType = "user") {
	fixture ??= await createApiPostgresFixture();
	return {
		authType,
		organizationId: id,
		db: fixture.db,
		env: { ENVIRONMENT: "production" },
		headers: new Headers(),
		url: new URL("https://api.example.test/rpc"),
		user:
			authType === "user"
				? { sub: owner, permissions: [], roles: [], exp: 9999999999 }
				: undefined,
		apiKey: authType === "apikey" ? { scopes: ["*"] } : undefined,
	} as unknown as BaseContext;
}
beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(members, "getMemberByUserId").mockResolvedValue({
		status: "active",
	} as never);
	vi.spyOn(accounts, "getConnectionInstance").mockImplementation(
		async (_db, owner) =>
			owner.userId === "alice"
				? ({ id, tokenSub: "subject", tokenIds: ["grant"] } as never)
				: undefined,
	);
	vi.spyOn(resources, "getOsWorkspaceResourceCopy").mockResolvedValue({
		status: "active",
		connectionScope: "user",
		personalOwnerUserId: "alice",
		connectionInstanceId: id,
		providerAccess: { canRead: true, canWrite: false },
		providerId: "google",
		providerResourceId: "calendar-a",
		resourceType: "calendar",
		requiredScopes: '["read"]',
	} as never);
	vi.spyOn(workspaces, "getOsWorkspace").mockResolvedValue({
		status: "active",
	} as never);
	vi.spyOn(tedis, "getTediByIdForOrganization").mockResolvedValue({
		id,
		retiredAt: null,
	} as never);
	vi.spyOn(skills, "getSkillEntry").mockResolvedValue({
		revision: 1,
		lifecycleState: "active",
		content:
			"---\ncapabilities:\n  mcp:\n    google: [list_events]\n---\nCalendar skill",
	} as never);
	vi.spyOn(vault, "fetchNamedConnection").mockResolvedValue({
		id: "grant",
		tokenSub: "subject",
		scopes: ["read"],
		accessToken: "secret",
	} as never);
});
describe("personal delegation owner lifecycle through real oRPC router and Postgres", () => {
	it("audits creation and revocation without leaking token metadata", async () => {
		const store = await createApiPostgresFixture();
		const client = createRouterClient(personalResourceDelegationsRouter, {
			context: await context(store),
		});
		const row = await client.create(input);
		expect(row.providerResourceId).toBe("calendar-a");
		expect(row).not.toHaveProperty("grantFingerprint");
		expect(row).not.toHaveProperty("accountSubject");
		expect(await client.list({})).toEqual([{ ...row, lapsed: false }]);
		const revoked = await client.revoke({ id: row.id });
		expect(revoked.revokedAt).toBeTruthy();
		const auditRows = await store.read(auditEvents, {
			orderBy: [asc(auditEvents.timestamp), asc(auditEvents.action)],
		});
		expect(auditRows).toMatchObject([
			{ action: "organization.personal_resource_delegation.created" },
			{ action: "organization.personal_resource_delegation.revoked" },
		]);
		for (const auditRow of auditRows) {
			expect(auditRow).toMatchObject({
				organizationId: id,
				actorId: "alice",
				actorType: "user",
				resourceType: "personal_resource_delegation",
				resourceId: row.id,
				metadata: {},
			});
		}
		expect(await client.revoke({ id: row.id })).toEqual(revoked);
	});
	it("does not let another member read, revoke or grant the owner's account", async () => {
		const store = await createApiPostgresFixture();
		const alice = createRouterClient(personalResourceDelegationsRouter, {
			context: await context(store),
		});
		const row = await alice.create(input);
		const bob = createRouterClient(personalResourceDelegationsRouter, {
			context: await context(store, "bob"),
		});
		expect(await bob.list({})).toEqual([]);
		await expect(bob.revoke({ id: row.id })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(bob.create(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it.each(["apikey", "service-binding", "tedi"])(
		"rejects %s even when scopes are broad",
		async (authType) => {
			const client = createRouterClient(personalResourceDelegationsRouter, {
				context: await context(undefined, "alice", authType),
			});
			await expect(client.create(input)).rejects.toThrow();
			await expect(client.list({})).rejects.toThrow();
			await expect(client.revoke({ id })).rejects.toThrow();
		},
	);
	it("requires active owner membership", async () => {
		vi.mocked(members.getMemberByUserId).mockResolvedValue({
			status: "inactive",
		} as never);
		const client = createRouterClient(personalResourceDelegationsRouter, {
			context: await context(),
		});
		await expect(client.create(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("does not accept injected owner identity", async () => {
		const client = createRouterClient(personalResourceDelegationsRouter, {
			context: await context(),
		});
		await expect(
			client.create({ ...input, ownerUserId: "bob" } as never),
		).rejects.toThrow();
	});
});
