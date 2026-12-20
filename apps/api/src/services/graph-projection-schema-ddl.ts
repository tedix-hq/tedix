/**
 * Versioned Neo4j schema for graph projection.
 *
 * D1 migrations cannot create Neo4j constraints. The first scheduled/manual
 * writer in each Worker isolate idempotently provisions the current schema
 * before applying or certifying projection data.
 */

/// <reference path="../../worker-configuration.d.ts" />

import { runCypherWithParams } from "../integrations/graph-db/client";

export const GRAPH_PROJECTION_SCHEMA_VERSION = "graph-projection-schema-v2";

export type GraphProjectionSchemaState = {
	version: string;
	constraints: string[];
	complete: boolean;
};

export const MANAGED_NODE_LABELS = [
	"Fact",
	"Domain",
	"Tedi",
	"Decision",
	"Episode",
	"KnowledgeEntry",
	"Skill",
	"Capability",
	"Entity",
	"EntityResolution",
	"EntityResolutionDecision",
	"Outcome",
	"Objective",
	"ApprovalRequest",
	"App",
] as const;

export const GRAPH_PROJECTION_SCHEMA_STATEMENTS = MANAGED_NODE_LABELS.map(
	(label) => ({
		name: `graph_projection_${label.toLowerCase()}_org_id_v1`,
		query: `CREATE CONSTRAINT graph_projection_${label.toLowerCase()}_org_id_v1 IF NOT EXISTS
			FOR (n:${label}) REQUIRE (n.orgId, n.id) IS UNIQUE`,
	}),
);

export const GRAPH_PROJECTION_INDEX_STATEMENTS = [
	{
		name: "graph_projection_decision_predecessor_lookup_v1",
		query: `CREATE RANGE INDEX graph_projection_decision_predecessor_lookup_v1 IF NOT EXISTS
			FOR (d:Decision) ON (d.orgId, d.tediId, d.category, d.createdAt)`,
	},
	{
		// Decision graph nodes: one per (org, "<kind>:<id>"), outside the
		// managed epoch sweep.
		name: "graph_projection_decision_node_key_v1",
		query: `CREATE CONSTRAINT graph_projection_decision_node_key_v1 IF NOT EXISTS
			FOR (n:DecisionNode) REQUIRE (n.orgId, n.key) IS UNIQUE`,
	},
] as const;

let schemaProvisioning: Promise<void> | null = null;

export async function ensureGraphProjectionSchema(
	env: CloudflareEnv,
): Promise<void> {
	if (!schemaProvisioning) {
		schemaProvisioning = (async () => {
			for (const statement of GRAPH_PROJECTION_SCHEMA_STATEMENTS) {
				await runCypherWithParams(env, statement.query, {});
			}
			for (const statement of GRAPH_PROJECTION_INDEX_STATEMENTS) {
				await runCypherWithParams(env, statement.query, {});
			}
		})().catch((error) => {
			schemaProvisioning = null;
			throw error;
		});
	}
	await schemaProvisioning;
}

export async function readGraphProjectionSchemaState(
	env: CloudflareEnv,
): Promise<GraphProjectionSchemaState> {
	const constraintRows = await runCypherWithParams(
		env,
		`SHOW CONSTRAINTS
		 YIELD name, type, entityType, labelsOrTypes, properties
		 RETURN name, type, entityType, labelsOrTypes, properties
		 ORDER BY name`,
		{},
	);
	const indexRows = await runCypherWithParams(
		env,
		`SHOW INDEXES
		 YIELD name, type, entityType, labelsOrTypes, properties, state
		 RETURN name, type, entityType, labelsOrTypes, properties, state
		 ORDER BY name`,
		{},
	);
	const constraints = constraintRows
		.map((row) => String(row.name ?? ""))
		.filter(Boolean);
	const hasTenantIdentityConstraint = (label: string) =>
		constraintRows.some((row) => {
			const labels = Array.isArray(row.labelsOrTypes)
				? row.labelsOrTypes.map(String)
				: [];
			const properties = Array.isArray(row.properties)
				? row.properties.map(String)
				: [];
			return (
				String(row.entityType ?? "").toUpperCase() === "NODE" &&
				["UNIQUENESS", "NODE_PROPERTY_UNIQUENESS", "NODE_KEY"].includes(
					String(row.type ?? "").toUpperCase(),
				) &&
				labels.includes(label) &&
				properties.length === 2 &&
				properties.includes("orgId") &&
				properties.includes("id")
			);
		});
	const hasDecisionPredecessorIndex = indexRows.some((row) => {
		const labels = Array.isArray(row.labelsOrTypes)
			? row.labelsOrTypes.map(String)
			: [];
		const properties = Array.isArray(row.properties)
			? row.properties.map(String)
			: [];
		const expectedProperties = ["orgId", "tediId", "category", "createdAt"];
		return (
			String(row.type ?? "").toUpperCase() === "RANGE" &&
			String(row.entityType ?? "").toUpperCase() === "NODE" &&
			String(row.state ?? "").toUpperCase() === "ONLINE" &&
			labels.length === 1 &&
			labels[0] === "Decision" &&
			properties.length === expectedProperties.length &&
			properties.every(
				(property, index) => property === expectedProperties[index],
			)
		);
	});
	return {
		version: GRAPH_PROJECTION_SCHEMA_VERSION,
		constraints,
		// Neo4j IF NOT EXISTS accepts a semantically equivalent pre-existing
		// constraint without creating our preferred name. Readiness therefore
		// certifies the actual tenant-identity schema, not a naming convention.
		complete:
			MANAGED_NODE_LABELS.every(hasTenantIdentityConstraint) &&
			hasDecisionPredecessorIndex,
	};
}
