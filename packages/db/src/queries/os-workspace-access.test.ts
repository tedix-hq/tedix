import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbQueryClient } from "../query-client";
import { createMigratedPostgres } from "../test/test-postgres";
import { searchOrganizationPeople } from "./os-collaborators/people";
import {
	grantOsWorkspaceAccess,
	severOsWorkspaceUserAccess,
} from "./os-collaborators/access-grants";
import {
	readWorkspaceUserAccessMany,
	listWorkspaceTediBuildIds,
} from "./os-workspace-access/batch-reads";
import {
	readWorkspaceRuntimeRole,
	readWorkspaceSessionRole,
} from "./os-workspace-access/roles";

const seed = (visibility: "private" | "org") => `
  INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at) VALUES ('workspace', 'org', 'Planning', '${visibility}', 'owner', 'user', 'owner', '2026-01-01', '2026-01-01');
  INSERT INTO organization_members (id, organization_id, descope_user_id, email, name, role, status) VALUES ('member', 'org', 'owner', 'owner@example.test', 'Robin', 'owner', 'active');
  INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id) VALUES
   ('team', 'org', 'Research helper', 'research', 'active', 'organization', NULL),
   ('personal', 'org', 'Personal helper', 'personal', 'active', 'personal', 'owner'),
   ('foreign', 'other', 'Research helper', 'research-foreign', 'active', 'organization', NULL);
 `;

function helpers(db: DbQueryClient) {
	const scope = { organizationId: "org", workspaceId: "workspace" };
	const role = (actorId: string, actorKind = "tedi") =>
		readWorkspaceRuntimeRole(db, scope, { actorId, actorKind });
	const grant = (targetUserId: string, role: "use" | "build") =>
		grantOsWorkspaceAccess(db, {
			...scope,
			now: "2026-01-01",
			edges: [
				{
					kind: "tedi",
					targetUserId,
					targetEmail: null,
					targetName: "Helper",
					sharerUserId: "owner",
					role,
				},
			],
		});
	return { db, scope, role, grant };
}

async function fixture(visibility: "private" | "org" = "private") {
	const queries: string[] = [];
	const { db, engine, close } = await createMigratedPostgres((sql) =>
		queries.push(sql),
	);
	onTestFinished(close);
	await engine.exec(
		`INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other');${seed(visibility)}`,
	);
	return { ...helpers(db), exec: engine.exec, queries };
}

describe("tedi workspace principals", () => {
	it.each(["private", "org"] as const)(
		"filters %s lists using the runtime role, including a personal override",
		async (visibility) => {
			const f = await fixture(visibility);
			expect(await listWorkspaceTediBuildIds(f.db, "org", "team")).toEqual([]);
			await f.grant("team", "build");
			expect(await listWorkspaceTediBuildIds(f.db, "org", "team")).toEqual([
				"workspace",
			]);
			expect(await listWorkspaceTediBuildIds(f.db, "org", "personal")).toEqual([
				"workspace",
			]);
			await f.grant("personal", "use");
			expect(await listWorkspaceTediBuildIds(f.db, "org", "personal")).toEqual(
				[],
			);
			await f.exec("UPDATE tedis SET status = 'paused' WHERE id = 'team'");
			expect(await listWorkspaceTediBuildIds(f.db, "org", "team")).toEqual([]);
		},
	);
	it("revokes a cached tedi role even in an organization-visible workspace", async () => {
		const f = await fixture("org");
		expect(await f.role("team")).toBeNull();
		await f.grant("team", "use");
		expect(await f.role("team")).toBe("use");
		await severOsWorkspaceUserAccess(f.db, {
			...f.scope,
			targetUserId: "team",
			sharerUserId: "owner",
			keepEdges: [],
			now: "2026-01-02",
		});
		expect(await f.role("team")).toBeNull();
	});
	it("uses a personal tedi's own edge before its owner's role", async () => {
		const f = await fixture();
		expect(await f.role("personal")).toBe("build");
		await f.grant("personal", "use");
		expect(await f.role("personal")).toBe("use");
		await f.exec(
			"UPDATE os_workspace_access_edges SET sharer_user_id = 'gone' WHERE target_user_id = 'personal'",
		);
		expect(await f.role("personal")).toBeNull();
	});
	it("does not lend a suspended owner's role, but honors the tedi's independent grant", async () => {
		const f = await fixture();
		await f.exec("UPDATE organization_members SET status = 'deactivated'");
		expect(await f.role("personal")).toBeNull();
		await f.grant("personal", "use");
		expect(await f.role("personal")).toBe("use");
	});
	it("refuses inactive and foreign tedis even with stored edges", async () => {
		const f = await fixture();
		await f.grant("team", "build");
		await f.grant("foreign", "build");
		expect(await f.role("foreign")).toBeNull();
		await f.exec("UPDATE tedis SET status = 'paused' WHERE id = 'team'");
		expect(await f.role("team")).toBeNull();
		expect(await f.role("owner", "service")).toBeNull();
	});
	it("reuses a role only until a workspace, link or member change", async () => {
		const f = await fixture("org");
		await f.exec(
			"INSERT INTO organization_members (id, organization_id, descope_user_id, email, name, role, status) VALUES ('m2', 'org', 'guest', 'guest@example.test', 'Sam', 'member', 'active')",
		);
		const session = () => readWorkspaceSessionRole(f.db, "workspace", "guest");
		const listedRole = async () =>
			(
				await readWorkspaceUserAccessMany(f.db, "org", "guest", ["workspace"])
			).get("workspace")?.role ?? null;
		expect(await listedRole()).toBe("build");
		expect(await session()).toBe("build");
		const fenceOnly = [expect.stringContaining("auth_context_cache_state")];
		let seen = f.queries.length;
		expect(await session()).toBe("build");
		expect(f.queries.slice(seen)).toEqual(fenceOnly);
		expect(await f.role("guest", "user")).toBe("build");
		seen = f.queries.length;
		expect(await f.role("guest", "user")).toBe("build");
		expect(f.queries.slice(seen)).toEqual(fenceOnly);
		expect(
			f.queries.some((sql) => sql.includes("os_workspace_collaborators")),
		).toBe(false);

		await f.exec("UPDATE os_workspaces SET visibility = 'private'");
		expect(await listedRole()).toBeNull();
		expect(await session()).toBeNull();
		expect(await f.role("guest", "user")).toBeNull();

		await f.exec(`
   INSERT INTO os_workspace_share_links (id, organization_id, workspace_id, creator_user_id, role, created_at) VALUES ('link', 'org', 'workspace', 'owner', 'use', '2026-01-01');
   INSERT INTO os_workspace_access_edges (id, organization_id, workspace_id, target_user_id, kind, edge_key, link_id, created_at) VALUES ('edge', 'org', 'workspace', 'guest', 'link', 'link:link', 'link', '2026-01-01');
  `);
		expect(await session()).toBe("use");
		expect(await listedRole()).toBe("use");
		await f.exec(
			"UPDATE os_workspace_share_links SET revoked_at = '2026-01-02' WHERE id = 'link'",
		);
		expect(await listedRole()).toBeNull();
		expect(await session()).toBeNull();

		await f.exec(
			"UPDATE os_workspace_share_links SET revoked_at = NULL WHERE id = 'link'",
		);
		expect(await listedRole()).toBe("use");
		expect(await session()).toBe("use");
		await f.exec(
			"UPDATE organization_members SET status = 'deactivated' WHERE descope_user_id = 'guest'",
		);
		expect(await listedRole()).toBeNull();
		expect(await session()).toBeNull();
	});
	it("suggests active tedis only in the selected organization", async () => {
		const f = await fixture();
		expect(
			await searchOrganizationPeople(f.db, {
				organizationId: "org",
				query: "Research",
				limit: 8,
			}),
		).toMatchObject([{ userId: "team", principalKind: "tedi" }]);
	});
});
