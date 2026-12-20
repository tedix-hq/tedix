import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { workItemAcceptanceActor } from "./steward-policy";

async function fixture(scopes: string[] = ["mcp:work.admin"]) {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org", "another-org");

	await core.engine.exec(`
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status)
		VALUES('member','org','owner','subject','owner@example.test','owner','active');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at)
		VALUES('principal','org','owner-host-example','Plugin hosts of owner','owner_user','owner','user','owner','2026-10-29T00:00:00Z','2026-10-29T00:00:00Z');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,credit_eligible,started_at,last_seen_at)
		VALUES('session','org','principal','codex:example:owner-host','codex','1','openai','example','1','explicit',false,'2026-10-29T00:00:00Z','2026-10-29T00:00:00Z');
	`);
	const context = {
		db: core.db,
		authType: "user",
		organizationId: "org",
		user: { sub: "subject", scopes },
		userId: "owner",
		ownerHostSessionId: "session",
	} as BaseContext;
	return { core, context };
}

describe("owner-host Work acceptance", () => {
	it.each(["owner", "admin"])(
		"uses the verified %s grant and preserves agent attribution",
		async (role) => {
			const { core, context } = await fixture();
			await core.engine.query("UPDATE organization_members SET role=$1", [
				role,
			]);
			await expect(workItemAcceptanceActor(context, "org")).resolves.toEqual({
				type: "external_agent",
				id: "principal",
			});
		},
	);

	it.each([
		{ scopes: [] },
		{ scopes: ["mcp:work.write"] },
		{ scopes: ["platform:admin"] },
		{ scopes: ["work:accept"] },
	])(
		"refuses an owner-host without the MCP Work admin grant: $scopes",
		async ({ scopes }) => {
			const { context } = await fixture(scopes);
			await expect(
				workItemAcceptanceActor(context, "org"),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		},
	);

	it.each([
		"UPDATE organization_members SET role='member'",
		"UPDATE organization_members SET status='suspended'",
		"UPDATE external_agent_principals SET status='retired'",
		"UPDATE external_agent_sessions SET status='ended', ended_at='2026-10-29T00:01:00Z'",
		"UPDATE external_agent_principals SET credential_binding_id='another-owner'",
	])("rechecks current membership and session: %s", async (sql) => {
		const { core, context } = await fixture();
		await core.engine.exec(sql);
		await expect(workItemAcceptanceActor(context, "org")).rejects.toThrow();
	});

	it("rejects a session from another organization", async () => {
		const { context } = await fixture();
		await expect(
			workItemAcceptanceActor(context, "another-org"),
		).rejects.toThrow();
	});

	it("keeps ordinary human owner acceptance independent of token scopes", async () => {
		const { context } = await fixture([]);
		context.ownerHostSessionId = undefined;
		await expect(workItemAcceptanceActor(context, "org")).resolves.toEqual({
			type: "user",
			id: "owner",
		});
	});
});
