import { withCoreStore } from "@tedix/db/core-store/scope";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { describe, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { assertOsWorkspaceVisible } from "./os-workspace-visibility";
import type { BaseContext } from "../rpc/orpc";
import {
	ensureWorkspaceTediRole,
	transferWorkspaceSkillTediRoles,
} from "./os-workspace-tedi-role";

async function fixture() {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1");
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, descope_user_id, email, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','member','active'),
		       ('m-kim','org-1','member-kim','kim@example.test','owner','active');
		INSERT INTO tedis (id, organization_id, name, slug, display_name, status, scope)
		VALUES ('tedi-research', 'org-1', 'research', 'research', 'Research Tedi', 'active', 'organization');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws-private', 'org-1', 'Private', 'private', 'member-robin', 'user', 'member-robin', '2026-11-01', '2026-11-01'),
		       ('ws-org', 'org-1', 'Shared', 'org', NULL, 'user', 'member-robin', '2026-11-01', '2026-11-01');
	`);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	const base = { db, env, headers: new Headers(), organizationId: "org-1" };
	const edge = async (workspaceId: string) =>
		(
			await engine.query(
				"SELECT kind, sharer_user_id AS sharer, role FROM os_workspace_access_edges WHERE workspace_id = $1 AND target_user_id = 'tedi-research'",
				[workspaceId],
			)
		).rows;
	const role = (workspaceId: string) =>
		readWorkspaceRuntimeRole(
			db,
			{ organizationId: "org-1", workspaceId },
			{ actorKind: "tedi", actorId: "tedi-research" },
		);
	const ensure = (
		context: BaseContext,
		params: Parameters<typeof ensureWorkspaceTediRole>[1],
	) => withCoreStore(env, () => ensureWorkspaceTediRole(context, params));
	return { base, edge, role, engine, env, ensure };
}

describe("ensureWorkspaceTediRole", () => {
	it("keeps a verified bound Home caller's own access without granting the organization tedi implicit access", async () => {
		const { base, engine, role, ensure } = await fixture();
		await engine.exec(
			`INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id) VALUES ('home','org-1','Home','home','active','organization','member-robin');`,
		);
		const workspace = {
			id: "ws-private",
			organizationId: "org-1",
			visibility: "private",
			ownerUserId: "member-robin",
		} as const;
		const context = {
			...base,
			authType: "service-binding",
			tediId: "home",
			descopeUserId: "member-robin",
		} as BaseContext;
		await expect(
			assertOsWorkspaceVisible(context, workspace),
		).resolves.toBeUndefined();
		await expect(
			assertOsWorkspaceVisible(
				{ ...context, descopeUserId: undefined },
				workspace,
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await ensure(context, {
			organizationId: "org-1",
			workspaceId: "ws-private",
			tediId: "tedi-research",
			note: "Home executor",
		});
		expect(await role("ws-private")).toBe("build");
	});

	it("carries a linked skill's build access through an authorized ownership transfer", async () => {
		const { base, engine, env, role } = await fixture();
		await engine.exec(`INSERT INTO tedis (id, organization_id, name, slug, status, scope, owner_user_id) VALUES ('source','org-1','Source','source','active','personal','member-robin');
   INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, resource_type, provider_resource_id, name, created_by_kind, created_by_id, created_at, updated_at) VALUES ('link','org-1','ws-private','tedix','tenant','skill','skill','Skill','user','member-robin','2026-11-01','2026-11-01');`);
		await withCoreStore(env, () =>
			transferWorkspaceSkillTediRoles(
				{ ...base, authType: "apikey" } as BaseContext,
				{
					organizationId: "org-1",
					skillId: "skill",
					fromTediId: "source",
					toTediId: "tedi-research",
				},
			),
		);
		expect(await role("ws-private")).toBe("build");
	});

	it("lets a tedi builder grant access and removes the dependent role when its own grant goes", async () => {
		const { base, engine, role, edge, ensure } = await fixture();
		await engine.exec(
			`INSERT INTO tedis (id, organization_id, name, slug, status, scope) VALUES ('builder','org-1','Builder','builder','active','organization');`,
		);
		await ensure(
			{
				...base,
				authType: "user",
				user: { sub: "member-robin" },
			} as BaseContext,
			{
				organizationId: "org-1",
				workspaceId: "ws-private",
				tediId: "builder",
				note: "Builder",
			},
		);
		await ensure(
			{ ...base, authType: "tedi", tediId: "builder" } as BaseContext,
			{
				organizationId: "org-1",
				workspaceId: "ws-private",
				tediId: "tedi-research",
				note: "Delegation",
			},
		);
		expect(await edge("ws-private")).toEqual([
			{ kind: "tedi", sharer: "builder", role: "build" },
		]);
		expect(await role("ws-private")).toBe("build");
		await engine.exec(
			"DELETE FROM os_workspace_access_edges WHERE target_user_id = 'builder'",
		);
		expect(await role("ws-private")).toBeNull();
	});

	it("records nothing when the caller has no builder identity", async () => {
		const { base, edge, ensure } = await fixture();
		for (const context of [
			{ ...base, authType: "apikey", apiKey: { id: "key-1" } },
			{ ...base, authType: "tedi", tediId: "tedi-other" },
		] as BaseContext[])
			for (const workspaceId of ["ws-private", "ws-org"])
				expect(
					await ensure(context, {
						organizationId: "org-1",
						workspaceId,
						tediId: "tedi-research",
						note: "test",
					}),
				).toBe(false);
		expect(await edge("ws-private")).toEqual([]);
		expect(await edge("ws-org")).toEqual([]);
	});

	it("records nothing when the calling person cannot build there", async () => {
		const { base, edge, ensure } = await fixture();
		const context = {
			...base,
			authType: "user",
			user: { sub: "member-kim" },
		} as BaseContext;
		expect(
			await ensure(context, {
				organizationId: "org-1",
				workspaceId: "ws-private",
				tediId: "tedi-research",
				note: "test",
			}),
		).toBe(false);
		expect(await edge("ws-private")).toEqual([]);
	});
});
