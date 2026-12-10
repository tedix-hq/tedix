import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const graphMocks = vi.hoisted(() => ({
	runCypherWithParams: vi.fn(),
}));

vi.mock("../integrations/graph-db/client", () => ({
	runCypherWithParams: graphMocks.runCypherWithParams,
}));

import {
	GRAPH_PROJECTION_INDEX_STATEMENTS,
	GRAPH_PROJECTION_SCHEMA_STATEMENTS,
	readGraphProjectionSchemaState,
	sweepGraphProjectionRepair,
} from "./graph-projection-schema";

function completeConstraintRows(type = "UNIQUENESS") {
	return GRAPH_PROJECTION_SCHEMA_STATEMENTS.map(({ name }, index) => ({
		name: index === 0 ? "legacy_equivalent_name" : name,
		type,
		entityType: "NODE",
		labelsOrTypes: [
			name
				.replace("graph_projection_", "")
				.replace("_org_id_v1", "")
				.replace("approvalrequest", "ApprovalRequest")
				.replace("entityresolutiondecision", "EntityResolutionDecision")
				.replace("entityresolution", "EntityResolution")
				.replace("knowledgeentry", "KnowledgeEntry")
				.replace(/^\w/, (value) => value.toUpperCase()),
		],
		properties: ["orgId", "id"],
	}));
}

describe("graph projection Neo4j schema and repair sweep", () => {
	beforeEach(() => {
		graphMocks.runCypherWithParams.mockReset();
		graphMocks.runCypherWithParams.mockResolvedValue([]);
	});

	it("rejects unsupported tenant identity constraint types and properties", async () => {
		for (const constraintRows of [
			completeConstraintRows("NODE_PROPERTY_EXISTENCE"),
			completeConstraintRows().map((row, index) =>
				index === 0 ? { ...row, properties: ["orgId", "wrongId"] } : row,
			),
			completeConstraintRows().map((row, index) =>
				index === 0 ? { ...row, properties: ["orgId"] } : row,
			),
		]) {
			graphMocks.runCypherWithParams.mockResolvedValueOnce(constraintRows);
			graphMocks.runCypherWithParams.mockResolvedValueOnce([
				{
					name: GRAPH_PROJECTION_INDEX_STATEMENTS[0].name,
					type: "RANGE",
					entityType: "NODE",
					labelsOrTypes: ["Decision"],
					properties: ["orgId", "tediId", "category", "createdAt"],
					state: "ONLINE",
				},
			]);

			await expect(
				readGraphProjectionSchemaState({} as CloudflareEnv),
			).resolves.toMatchObject({
				complete: false,
			});
		}
	});

	it("sweeps only managed rows inside one organization and repair epoch", async () => {
		graphMocks.runCypherWithParams
			.mockResolvedValueOnce([{ removed: 3 }])
			.mockResolvedValueOnce([{ removed: 4 }])
			.mockResolvedValueOnce([{ removed: 2 }])
			.mockResolvedValueOnce([{ removed: 1 }]);

		await expect(
			sweepGraphProjectionRepair({
				env: {} as CloudflareEnv,
				organizationId: "org-1",
				repairEpoch: "repair-7",
			}),
		).resolves.toEqual({
			relationshipsRemoved: 3,
			attachedRelationshipsRemoved: 4,
			nodesRemoved: 2,
			duplicateRelationshipsRemoved: 1,
		});

		const [, relationshipQuery, relationshipParameters] =
			graphMocks.runCypherWithParams.mock.calls[0]!;
		const [, nodeQuery, nodeParameters] =
			graphMocks.runCypherWithParams.mock.calls[2]!;
		expect(relationshipQuery).toContain(
			"MATCH (source {orgId: $orgId})-[r]->(target {orgId: $orgId})",
		);
		expect(relationshipQuery).toContain("LIMIT $batchSize");
		expect(nodeQuery).toContain("MATCH (n {orgId: $orgId})");
		expect(nodeQuery).toContain("AND NOT (n)--()");
		expect(relationshipParameters).toMatchObject({
			orgId: "org-1",
			repairEpoch: "repair-7",
			batchSize: 500,
		});
		expect(nodeParameters).toMatchObject({
			orgId: "org-1",
			repairEpoch: "repair-7",
			batchSize: 500,
		});
	});
});
