import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	type NewTenantToolPolicyRow,
	tenantToolPolicies,
} from "../schema/tenant-tool-policy";
import {
	findTenantToolPolicyCandidatesBySource,
	findTenantToolPolicyRevisions,
	findTenantToolPolicySubjectFences,
	hasTenantToolPolicyFenceForSource,
	hasTenantToolPolicyFenceInOrganization,
	listDeletedTenantPolicyFences,
	replaceTenantToolPolicy,
	revokeTenantToolPolicy,
} from "./tenant-tool-policy/policies";
import {
	consumeTenantToolPolicyPreparation,
	createTenantToolPolicyPreparation,
} from "./tenant-tool-policy/preparations";
import { tenantPolicySubjectKey } from "./tenant-tool-policy/subject-key";

const mount = {
	organizationId: "org",
	rootAppId: "root",
	mountedToolId: "mount",
};
const source = {
	sourceAppId: "source",
	sourceToolRowId: "tool",
	sourceToolId: "write",
};
const profile = {
	kind: "profile",
	actorUserId: "owner",
	mount: { sourceToolId: source.sourceToolId },
};
const machine = {
	kind: "machine",
	subject: { scope: "principal", principalId: "p", mcpServerId: "server" },
	mount: profile.mount,
};
const firstCreatedAt = "2026-01-01T00:00:00Z";
const nextCreatedAt = "2026-01-01T00:01:00Z";
const revokedAt = "2026-01-01T00:02:00Z";

function policy(id: string, overrides: Partial<NewTenantToolPolicyRow> = {}) {
	return {
		...mount,
		id,
		appId: source.sourceAppId,
		toolRowId: source.sourceToolRowId,
		toolDigest: "tool-hash",
		ruleDigest: "rule-hash",
		mountDescriptor: profile,
		predicate: {},
		effect: {},
		createdBy: "owner",
		createdAt: firstCreatedAt,
		...overrides,
	} satisfies NewTenantToolPolicyRow;
}

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
 INSERT INTO organizations (id,name,slug) VALUES ('org','Example','example');
 INSERT INTO apps (id,organization_id,name,slug) VALUES ('source','org','Source','source'), ('new-source','org','New source','new-source');
 INSERT INTO app_tools (id,app_id,tool_type_id,tool_id,title) VALUES ('tool','source','mcp','write','Write'), ('new-tool','new-source','mcp','write','Write');
 `);
	return { db, engine };
}

describe("tenant tool policy persistence", () => {
	it("rolls back the policy if its durable fence cannot be written", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`
			CREATE FUNCTION reject_fence() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'fence failed'; END; $$;
			CREATE TRIGGER reject_fence BEFORE INSERT ON tenant_tool_policy_mount_revisions
			FOR EACH ROW EXECUTE FUNCTION reject_fence();
		`);
		await expect(
			replaceTenantToolPolicy(db, policy("new"), null),
		).rejects.toThrow("fence failed");
		expect(
			await db
				.select({ id: tenantToolPolicies.id })
				.from(coreTable(db, tenantToolPolicies)),
		).toEqual([]);
	});

	it("keeps separate subject fences and never revives a superseded policy", async () => {
		const { db } = await fixture();
		const profileKey = tenantPolicySubjectKey(profile)!;
		const machineKey = tenantPolicySubjectKey(machine)!;
		await replaceTenantToolPolicy(db, policy("old"), null);
		await replaceTenantToolPolicy(
			db,
			policy("machine", { mountDescriptor: machine, createdAt: nextCreatedAt }),
			null,
		);
		// A source rebind can have the same timestamp as the prior revision.
		await replaceTenantToolPolicy(
			db,
			policy("latest", { appId: "new-source", toolRowId: "new-tool" }),
			"old",
		);
		await revokeTenantToolPolicy(
			db,
			{ organizationId: mount.organizationId, id: "latest" },
			revokedAt,
		);

		const profileScope = { ...mount, subjectKey: profileKey };
		expect(await findTenantToolPolicyRevisions(db, profileScope)).toMatchObject(
			[{ id: "latest", revokedAt }],
		);
		expect(
			await findTenantToolPolicyRevisions(db, {
				...mount,
				subjectKey: machineKey,
			}),
		).toMatchObject([{ id: "machine", revokedAt: null }]);
		expect(
			await findTenantToolPolicyRevisions(db, {
				...profileScope,
				organizationId: "other",
			}),
		).toEqual([]);

		await db
			.delete(coreTable(db, tenantToolPolicies))
			.where(eq(tenantToolPolicies.id, "latest"));
		expect(await findTenantToolPolicyRevisions(db, profileScope)).toEqual([]);
		const fences = await findTenantToolPolicySubjectFences(db, mount);
		expect(fences).toHaveLength(2);
		expect(fences).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					subjectKey: profileKey,
					policyId: "latest",
					policyRowId: null,
				}),
				expect.objectContaining({
					subjectKey: machineKey,
					policyRowId: "machine",
					revokedAt: null,
				}),
			]),
		);
	});

	it("consumes a reviewed preparation only once with its original binding before expiry", async () => {
		const { db } = await fixture();
		const receipt = {
			id: "receipt",
			organizationId: mount.organizationId,
			ownerId: profile.actorUserId,
			descriptorDigest: "digest",
		};
		const expiresAt = "2026-01-01T00:10:00Z";
		await createTenantToolPolicyPreparation(db, {
			...receipt,
			descriptor: {},
			expiresAt,
		});
		const valid = { ...receipt, now: firstCreatedAt };

		for (const mismatch of [
			{ ownerId: "other" },
			{ organizationId: "other" },
			{ descriptorDigest: "different" },
			{ now: expiresAt },
		]) {
			expect(
				await consumeTenantToolPolicyPreparation(db, { ...valid, ...mismatch }),
				JSON.stringify(mismatch),
			).toBeUndefined();
		}
		expect(await consumeTenantToolPolicyPreparation(db, valid)).toMatchObject({
			id: receipt.id,
		});
		expect(await consumeTenantToolPolicyPreparation(db, valid)).toBeUndefined();
	});

	it("returns current source candidates across mounts, filtered by tenant, root and subject", async () => {
		const { db } = await fixture();
		await replaceTenantToolPolicy(db, policy("old"), null);
		await replaceTenantToolPolicy(
			db,
			policy("latest", { createdAt: nextCreatedAt }),
			"old",
		);
		await replaceTenantToolPolicy(
			db,
			policy("other-mount", {
				mountedToolId: "other-mount",
				mountDescriptor: machine,
				createdAt: "2026-01-01T00:03:00Z",
			}),
			null,
		);
		await replaceTenantToolPolicy(
			db,
			policy("other-root", {
				rootAppId: "other-root",
				createdAt: "2026-01-01T00:04:00Z",
			}),
			null,
		);

		const scope = { ...source, organizationId: mount.organizationId };
		const candidates = await findTenantToolPolicyCandidatesBySource(db, scope);
		expect(candidates.map(({ id }) => id).sort()).toEqual([
			"latest",
			"other-mount",
			"other-root",
		]);
		const rootScope = { ...scope, rootAppId: mount.rootAppId };
		const rootCandidates = await findTenantToolPolicyCandidatesBySource(
			db,
			rootScope,
		);
		expect(rootCandidates.map(({ id }) => id).sort()).toEqual([
			"latest",
			"other-mount",
		]);
		expect(
			await findTenantToolPolicyCandidatesBySource(db, {
				...rootScope,
				subjectKeys: [tenantPolicySubjectKey(machine)!],
			}),
		).toMatchObject([{ id: "other-mount" }]);
		expect(
			await findTenantToolPolicyCandidatesBySource(db, {
				...rootScope,
				organizationId: "other",
			}),
		).toEqual([]);
	});

	it("keeps tenant, source and mount fences after a policy is deleted", async () => {
		const { db } = await fixture();
		await replaceTenantToolPolicy(db, policy("deleted"), null);
		await db
			.delete(coreTable(db, tenantToolPolicies))
			.where(eq(tenantToolPolicies.id, "deleted"));

		const scope = { ...mount, ...source };
		const recreatedSource = {
			...scope,
			mountedToolId: "other-mount",
			sourceToolRowId: "recreated-tool",
		};
		const differentSource = {
			...scope,
			sourceToolRowId: "search-row",
			sourceToolId: "search",
		};
		expect(await hasTenantToolPolicyFenceForSource(db, recreatedSource)).toBe(
			true,
		);
		expect(await hasTenantToolPolicyFenceForSource(db, differentSource)).toBe(
			true,
		);
		expect(
			await hasTenantToolPolicyFenceForSource(db, {
				...differentSource,
				mountedToolId: "other-mount",
			}),
		).toBe(false);
		expect(
			await hasTenantToolPolicyFenceForSource(db, {
				...scope,
				organizationId: "other",
			}),
		).toBe(false);
		expect(
			await hasTenantToolPolicyFenceInOrganization(db, mount.organizationId),
		).toBe(true);
		expect(await hasTenantToolPolicyFenceInOrganization(db, "other")).toBe(
			false,
		);
	});

	it("rejects stale edits and only regrants the explicitly identified revoked revision", async () => {
		const { db } = await fixture();
		await replaceTenantToolPolicy(db, policy("first"), null);
		await replaceTenantToolPolicy(
			db,
			policy("second", { createdAt: nextCreatedAt }),
			"first",
		);
		const replacement = policy("replacement", {
			createdAt: "2026-01-01T00:03:00Z",
		});

		expect(
			await replaceTenantToolPolicy(db, replacement, null),
		).toBeUndefined();
		expect(
			await replaceTenantToolPolicy(db, replacement, "first"),
		).toBeUndefined();
		await revokeTenantToolPolicy(
			db,
			{ organizationId: mount.organizationId, id: "second" },
			revokedAt,
		);
		expect(
			await replaceTenantToolPolicy(db, replacement, "second"),
		).toBeUndefined();
		expect(
			await replaceTenantToolPolicy(db, replacement, "first", true),
		).toBeUndefined();
		expect(
			await replaceTenantToolPolicy(db, replacement, "second", true),
		).toMatchObject({
			id: "replacement",
			revokedAt: null,
		});
		expect(
			await db
				.select({ revokedAt: tenantToolPolicies.revokedAt })
				.from(coreTable(db, tenantToolPolicies))
				.where(eq(tenantToolPolicies.id, "second")),
		).toEqual([{ revokedAt }]);
	});

	it("recovers a deleted latest revision only with an explicit matching fence", async () => {
		const { db } = await fixture();
		await replaceTenantToolPolicy(db, policy("deleted"), null);
		await db
			.delete(coreTable(db, tenantToolPolicies))
			.where(eq(tenantToolPolicies.id, "deleted"));
		expect(
			await listDeletedTenantPolicyFences(db, mount.organizationId),
		).toMatchObject([
			{
				rootAppId: mount.rootAppId,
				mountedToolId: mount.mountedToolId,
				revisionId: "deleted",
			},
		]);
		expect(await listDeletedTenantPolicyFences(db, "other")).toEqual([]);

		const recovered = policy("recovered", { createdAt: nextCreatedAt });
		expect(
			await replaceTenantToolPolicy(db, recovered, "deleted"),
		).toBeUndefined();
		expect(
			await replaceTenantToolPolicy(db, recovered, "deleted", false, true),
		).toMatchObject({ id: "recovered" });
		expect(
			await listDeletedTenantPolicyFences(db, mount.organizationId),
		).toEqual([]);
		expect(
			await replaceTenantToolPolicy(
				db,
				policy("stale"),
				"deleted",
				false,
				true,
			),
		).toBeUndefined();
	});
});
