import { coreTable } from "./core-store/client";
import { createMigratedPostgres } from "./test/test-postgres";
import { organizations } from "./schema/organizations";
import { describe, expect, it } from "vite-plus/test";
import { memoryFacts } from "./schema/memory-facts";
import { normalizeTenantScope, type TenantScope } from "./tenant-scope";
import {
	createFacts,
	getFactById,
	getFactsByIds,
	recordFactAccess,
	updateFact,
} from "./queries/memory-graph/facts";
import { recordRunArtifact } from "./queries/artifact-writes";

const scope: TenantScope = {
	organizationId: "fictional-orchard",
	workspaceId: "fictional-workspace",
};

describe("tenant query scope", () => {
	it("keeps opaque IDs and the workspace while dropping storage-specific keys", () => {
		expect(
			normalizeTenantScope({ ...scope, orgId: "other" } as TenantScope),
		).toEqual(scope);
		expect(
			normalizeTenantScope({ organizationId: scope.organizationId }),
		).toEqual({ organizationId: scope.organizationId });
	});

	it.each([
		{},
		{ orgId: "other" },
		{ organizationId: "" },
		{ organizationId: " " },
		{ ...scope, workspaceId: "" },
	])(
		"rejects a missing or ambiguous routing identity before storing an artifact: %j",
		async (input) => {
			const untouched = new Proxy(
				{},
				{
					get() {
						throw new Error("database was touched");
					},
				},
			);
			await expect(
				recordRunArtifact(
					untouched as Parameters<typeof recordRunArtifact>[0],
					input as TenantScope,
					{ runId: "fictional-run", path: "result.json", value: {} },
				),
			).rejects.toThrow(/Tenant scope/);
		},
	);

	it("fences fact IDs and bulk writes to the supplied organization", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		try {
			await db.insert(coreTable(db, organizations)).values([
				{ id: scope.organizationId, name: "Orchard", slug: "orchard" },
				{ id: "fictional-other", name: "Other", slug: "other" },
			]);
			await db.insert(coreTable(db, memoryFacts)).values([
				{
					id: "own-fact",
					organizationId: scope.organizationId,
					content: "Own",
					factType: "technical",
					confidence: 0.5,
				},
				{
					id: "other-fact",
					organizationId: "fictional-other",
					content: "Other",
					factType: "technical",
					confidence: 0.5,
				},
			]);
			expect(await getFactById(db, scope, "other-fact")).toBeUndefined();
			expect(
				(
					await getFactsByIds(db, scope, ["own-fact", "other-fact"], {
						includeGraphAnchors: true,
					})
				).map((row) => row.id),
			).toEqual(["own-fact"]);
			await recordFactAccess(db, scope, "other-fact");
			await updateFact(db, scope, "other-fact", { confidence: 0.9 });
			expect(
				(
					await engine.query(
						"SELECT confidence, access_count::int FROM memory_facts WHERE id = 'other-fact'",
					)
				).rows[0],
			).toMatchObject({ confidence: 0.5, access_count: 0 });
			await expect(
				createFacts(db, scope, [
					{
						id: "wrong-fact",
						organizationId: "fictional-other",
						content: "Wrong",
						factType: "technical",
					},
				]),
			).rejects.toThrow("must belong to the tenant scope");
			expect(
				(await engine.query("SELECT count(*)::int AS n FROM memory_facts"))
					.rows[0],
			).toMatchObject({ n: 2 });
		} finally {
			await close();
		}
	});
});
