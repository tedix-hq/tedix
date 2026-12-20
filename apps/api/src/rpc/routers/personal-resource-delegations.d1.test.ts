import { createRouterClient } from "@orpc/server";
import { createDbQueryClient } from "@tedix/db/query-client";
import * as accounts from "@tedix/db/queries/connection-instances";
import * as skills from "@tedix/db/queries/cognitive/skill-lookups";
import * as members from "@tedix/db/queries/member-reads";
import * as resources from "@tedix/db/queries/os-workspaces/resources";
import * as workspaces from "@tedix/db/queries/os-workspaces/workspaces";
import * as tedis from "@tedix/db/queries/tedi-reads";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import * as vault from "./connections/connection-candidates";
import { personalResourceDelegationsRouter } from "./personal-resource-delegations";

// D1 parity only. The owner and access cases run on migrated Postgres in
// personal-resource-delegations.test.ts.
const id = "10000000-0000-4000-8000-000000000001";

describe("personal delegation lifecycle on D1", () => {
	it("stores, lists and revokes a delegation on the migrated D1 schema", async () => {
		vi.spyOn(members, "getMemberByUserId").mockResolvedValue({
			status: "active",
		} as never);
		vi.spyOn(accounts, "getConnectionInstance").mockResolvedValue({
			id,
			tokenSub: "subject",
			tokenIds: ["grant"],
		} as never);
		vi.spyOn(resources, "getOsWorkspaceResource").mockResolvedValue({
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
		using sqlite = createMigratedSqlite({ foreignKeys: false });
		const client = createRouterClient(personalResourceDelegationsRouter, {
			context: {
				authType: "user",
				organizationId: id,
				db: createDbQueryClient(createD1Facade(sqlite)),
				env: { ENVIRONMENT: "production" },
				headers: new Headers(),
				url: new URL("https://api.example.test/rpc"),
				user: { sub: "alice", permissions: [], roles: [], exp: 9999999999 },
			} as unknown as BaseContext,
		});
		const row = await client.create({
			tediId: id,
			skillId: id,
			skillRevision: 1,
			workspaceId: id,
			resourceId: id,
			connectionInstanceId: id,
			operations: ["read"],
			toolIds: ["list_events"],
			expiresAt: "2099-01-01T00:00:00Z",
		});
		expect(row).toMatchObject({
			operations: ["read"],
			toolIds: ["list_events"],
		});
		expect(await client.list({})).toEqual([row]);
		const revoked = await client.revoke({ id: row.id });
		expect(revoked.revokedAt).toBeTruthy();
		expect(
			sqlite.prepare("SELECT action FROM audit_events ORDER BY rowid").all(),
		).toEqual([
			{ action: "organization.personal_resource_delegation.created" },
			{ action: "organization.personal_resource_delegation.revoked" },
		]);
		expect(await client.revoke({ id: row.id })).toEqual(revoked);
	});
});
