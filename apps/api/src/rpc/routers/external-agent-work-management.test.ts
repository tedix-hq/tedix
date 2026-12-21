import { createRouterClient } from "@orpc/server";
import { externalAgentPrincipals } from "@tedix/db/schema/external-agent-identity";
import { projects } from "@tedix/db/schema/projects";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { beforeEach, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../test/core-postgres";
import { externalAgentIdentityContractRouter } from "./external-agent-identity";
import type { BaseContext } from "../orpc";

const ORG = "00000000-0000-4000-8000-000000000001";
const PRINCIPAL = "00000000-0000-4000-8000-000000000002";
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let context: BaseContext;
const query = async (sql: string, params: unknown[] = []) =>
	(await core.engine.query(sql, params)).rows;
beforeEach(async () => {
	core = await migratedCoreFixture();
	const db = core.db;
	await seedCoreOrganizations(db, ORG);
	await db.insert(externalAgentPrincipals).values({
		id: PRINCIPAL,
		organizationId: ORG,
		key: "example-agent",
		displayName: "Example agent",
		status: "active",
		credentialBindingType: "api_key",
		credentialBindingId: "key",
		createdByType: "user",
		createdById: "owner",
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		metadata: { unrelated: "preserved" },
	});
	await db.insert(organizationMembers).values({
		id: "member",
		organizationId: ORG,
		userId: "owner",
		descopeUserId: "owner",
		email: "owner@example.test",
		role: "owner",
		status: "active",
	});
	context = {
		db,
		authType: "user",
		user: { sub: "owner" },
		userRole: "owner",
		organizationId: ORG,
		headers: new Headers(),
		env: { ENVIRONMENT: "test" },
		url: new URL("https://api.example.test/rpc"),
		rateLimiter: { limit: async () => ({ success: true }) },
		waitUntil: () => {},
	} as unknown as BaseContext;
});
const change = (
	grant: {
		scope: "organization";
		actions: ("specification" | "cancellation")[];
	} | null,
	principalId = PRINCIPAL,
) =>
	createRouterClient(externalAgentIdentityContractRouter, {
		context,
	}).setWorkManagement({ principalId, grant });

it.each(["owner", "admin"])(
	"lets an active %s grant and revoke with atomic audit and preserved metadata",
	async (role) => {
		await query("UPDATE organization_members SET role=$1", [role]);
		const grant = {
			scope: "organization" as const,
			actions: ["specification", "cancellation"] as (
				| "specification"
				| "cancellation"
			)[],
		};
		expect(await change(grant)).toMatchObject({
			metadata: { unrelated: "preserved", workManagement: grant },
		});
		const revoked = await change(null);
		expect(revoked.metadata).toEqual({ unrelated: "preserved" });
		// Both events share a timestamp, so match the revocation by content.
		const rows = await query(
			"SELECT actor_type, actor_id, metadata FROM audit_events",
		);
		expect(rows).toHaveLength(2);
		for (const row of rows)
			expect(row).toMatchObject({ actor_type: "user", actor_id: "owner" });
		expect(rows.map((row) => row.metadata)).toContainEqual({
			previousGrant: grant,
			grant: null,
		});
	},
);
it.each(["member", "viewer", "inactive"])(
	"rejects %s despite stale token owner role",
	async (state) => {
		if (state === "inactive")
			await query("UPDATE organization_members SET status='suspended'");
		else await query("UPDATE organization_members SET role=$1", [state]);
		await expect(change(null)).rejects.toMatchObject({ code: "FORBIDDEN" });
	},
);
it("rejects an agent using owner OAuth and wildcard machine credentials", async () => {
	context.externalAgentPrincipalId = PRINCIPAL;
	await expect(change(null)).rejects.toMatchObject({ code: "FORBIDDEN" });
	context.externalAgentPrincipalId = undefined;
	context.authType = "apikey";
	context.apiKey = {
		id: "key",
		name: "machine",
		organizationId: ORG,
		scopes: ["*"],
	};
	await expect(change(null)).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("does not touch another organization's principal or audit", async () => {
	await seedUnchecked(
		core.engine,
		"UPDATE external_agent_principals SET organization_id='other-org'",
	);
	await expect(change(null)).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(await query("SELECT count(*)::int AS n FROM audit_events")).toEqual([
		{ n: 0 },
	]);
});
it("rolls back grant when audit persistence fails", async () => {
	await core.engine
		.exec(`CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'audit unavailable'; END $$;
		CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
		FOR EACH ROW EXECUTE FUNCTION fail_audit();`);
	await expect(
		change({ scope: "organization", actions: ["specification"] }),
	).rejects.toThrow();
	expect(await query("SELECT metadata FROM external_agent_principals")).toEqual(
		[{ metadata: { unrelated: "preserved" } }],
	);
});

it("accepts a named project only in the owner's organization", async () => {
	const projectId = "00000000-0000-4000-8000-000000000003";
	await context.db.insert(projects).values({
		id: projectId,
		orgId: ORG,
		key: "EXAMPLE",
		name: "Example",
		createdAt: new Date().toISOString(),
	});
	const client = createRouterClient(externalAgentIdentityContractRouter, {
		context,
	});
	const input = {
		organizationId: ORG,
		principalId: PRINCIPAL,
		grant: {
			scope: "project" as const,
			projectId,
			actions: ["specification" as const],
		},
	};
	expect(await client.setWorkManagement(input)).toMatchObject({
		metadata: { workManagement: input.grant },
	});
	await seedUnchecked(core.engine, "UPDATE projects SET org_id='other-org'");
	await expect(client.setWorkManagement(input)).rejects.toMatchObject({
		code: "NOT_FOUND",
	});
});

it("rolls back the audit when the principal update fails", async () => {
	await core.engine
		.exec(`CREATE FUNCTION fail_update() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'update unavailable'; END $$;
		CREATE TRIGGER fail_update BEFORE UPDATE ON external_agent_principals
		FOR EACH ROW EXECUTE FUNCTION fail_update();`);
	await expect(
		change({ scope: "organization", actions: ["specification"] }),
	).rejects.toThrow();
	expect(await query("SELECT count(*)::int AS n FROM audit_events")).toEqual([
		{ n: 0 },
	]);
});
