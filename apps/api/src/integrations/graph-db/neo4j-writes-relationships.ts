import { runQuery, type HttpClient } from "./neo4j-http";
import {
	capabilityLinkLabel,
	factRelationshipType,
	graphEdgeParams,
	toNumber,
	type AdoptUnownedLegacyNodes,
} from "./neo4j-params";
import type { GraphSyncEdge } from "./types";
import type { GraphWriter } from "./graph-writer";

export function createNeo4jRelationshipWrites(
	http: HttpClient,
	adoptUnownedLegacyNodes: AdoptUnownedLegacyNodes,
): Pick<
	GraphWriter,
	| "upsertEdge"
	| "upsertEdges"
	| "deleteEdge"
	| "upsertCapabilityLink"
	| "deleteCapabilityLink"
	| "upsertTediExpertise"
	| "deleteTediExpertise"
> {
	return {
		async upsertEdge(edge) {
			const relType = factRelationshipType(edge.relationType);
			const params = graphEdgeParams(edge);
			await runQuery(
				http,
				`
				MATCH (source:Fact {id: $sourceFactId, orgId: $orgId})
				MATCH (target:Fact {id: $targetFactId, orgId: $orgId})
				OPTIONAL MATCH (source)-[existing:${relType}]->(target)
				WITH source, target, existing
				ORDER BY elementId(existing)
				WITH source, target, collect(existing) AS existingRelationships
				FOREACH (duplicate IN tail(existingRelationships) | DELETE duplicate)
				WITH source, target
				MERGE (source)-[r:${relType}]->(target)
				SET r.id = $id,
					r.orgId = $orgId,
					r.strength = $strength,
					r.context = $context,
					r.relationType = $relationType,
					r.updatedAt = $updatedAt,
					r.projectionEpoch = coalesce($projectionEpoch, r.projectionEpoch),
					r.projectionRepairEpoch = coalesce($projectionRepairEpoch, r.projectionRepairEpoch)
				`,
				params,
			);
			const records = await runQuery(
				http,
				`
				MATCH (source:Fact {id: $sourceFactId, orgId: $orgId})
					-[r:${relType}]->
					(target:Fact {id: $targetFactId, orgId: $orgId})
				WHERE r.id = $id
					AND r.orgId = $orgId
					AND r.relationType = $relationType
					AND r.strength = $strength
					AND (r.context = $context OR (r.context IS NULL AND $context IS NULL))
					AND (r.updatedAt = $updatedAt OR (r.updatedAt IS NULL AND $updatedAt IS NULL))
					AND (
						r.projectionEpoch = $projectionEpoch
						OR (r.projectionEpoch IS NULL AND $projectionEpoch IS NULL)
					)
					AND (
						r.projectionRepairEpoch = $projectionRepairEpoch
						OR (
							r.projectionRepairEpoch IS NULL
							AND $projectionRepairEpoch IS NULL
						)
					)
				RETURN count(r) AS written
				`,
				params,
			);
			const written = toNumber(records[0]?.written);
			if (written !== 1) {
				throw new Error(
					`Neo4j ${relType} verification failed: expected 1, wrote ${written}`,
				);
			}
		},

		async upsertEdges(edges) {
			if (edges.length === 0) return;
			if (
				edges.some(
					(edge) =>
						typeof edge.projectionEpoch !== "string" ||
						edge.projectionEpoch.length === 0,
				)
			) {
				throw new Error(
					"Neo4j verified edge batches require a stable projectionEpoch",
				);
			}
			// One outbox page can carry several upserts of the same relationship
			// (an update, or a delete and re-create under a new id). MERGE folds
			// them into one relationship, so keep only the last edge per endpoint
			// pair; otherwise verification can never reach the group size.
			const byType = new Map<string, Map<string, GraphSyncEdge>>();
			for (const edge of edges) {
				const relType = factRelationshipType(edge.relationType);
				const group = byType.get(relType) ?? new Map<string, GraphSyncEdge>();
				const key = JSON.stringify([
					edge.orgId,
					edge.sourceFactId,
					edge.targetFactId,
				]);
				group.delete(key);
				group.set(key, edge);
				byType.set(relType, group);
			}
			// Cypher cannot parameterize relationship labels. The allowlisted
			// relation groups bound a page to at most eight HTTP calls.
			for (const [relType, groupByEndpoints] of byType) {
				const group = [...groupByEndpoints.values()];
				const projectedEdges = group.map(graphEdgeParams);
				await runQuery(
					http,
					`
					UNWIND $edges AS row
					MATCH (source:Fact {id: row.sourceFactId, orgId: row.orgId})
					MATCH (target:Fact {id: row.targetFactId, orgId: row.orgId})
					OPTIONAL MATCH (source)-[existing:${relType}]->(target)
					WITH row, source, target, existing
					ORDER BY elementId(existing)
					WITH row, source, target, collect(existing) AS existingRelationships
					FOREACH (duplicate IN tail(existingRelationships) | DELETE duplicate)
					WITH row, source, target
					MERGE (source)-[r:${relType}]->(target)
					SET r.id = row.id,
						r.orgId = row.orgId,
						r.strength = row.strength,
						r.context = row.context,
						r.relationType = row.relationType,
						r.updatedAt = row.updatedAt,
						r.projectionEpoch = coalesce(row.projectionEpoch, r.projectionEpoch),
						r.projectionRepairEpoch = coalesce(row.projectionRepairEpoch, r.projectionRepairEpoch)
					`,
					{ edges: projectedEdges },
				);
				const records = await runQuery(
					http,
					`
					UNWIND $edges AS row
					MATCH (source:Fact {id: row.sourceFactId, orgId: row.orgId})
						-[r:${relType}]->
						(target:Fact {id: row.targetFactId, orgId: row.orgId})
					WHERE r.id = row.id
						AND r.orgId = row.orgId
						AND r.relationType = row.relationType
						AND r.strength = row.strength
						AND (r.context = row.context OR (r.context IS NULL AND row.context IS NULL))
						AND (r.updatedAt = row.updatedAt OR (r.updatedAt IS NULL AND row.updatedAt IS NULL))
						AND r.projectionEpoch = row.projectionEpoch
						AND (
							r.projectionRepairEpoch = row.projectionRepairEpoch
							OR (
								r.projectionRepairEpoch IS NULL
								AND row.projectionRepairEpoch IS NULL
							)
						)
					RETURN count(r) AS written
					`,
					{ edges: projectedEdges },
				);
				const written = toNumber(records[0]?.written);
				if (written !== group.length) {
					throw new Error(
						`Neo4j ${relType} batch verification failed: expected ${group.length}, wrote ${written}`,
					);
				}
			}
		},

		async deleteEdge(sourceFactId, targetFactId, relationType, orgId) {
			const relType = factRelationshipType(relationType);
			await runQuery(
				http,
				`
				MATCH (a:Fact {id: $sourceFactId, orgId: $orgId})-[r:${relType}]->(b:Fact {id: $targetFactId, orgId: $orgId})
				DELETE r
				`,
				{ sourceFactId, targetFactId, orgId },
			);
		},

		async upsertCapabilityLink(link) {
			const label = capabilityLinkLabel(link.entityKind);
			await adoptUnownedLegacyNodes([
				{
					label: "Capability",
					id: link.capabilityId,
					orgId: link.orgId,
				},
				{ label, id: link.entityId, orgId: link.orgId },
			]);
			await runQuery(
				http,
				`
				MERGE (c:Capability {id: $capabilityId, orgId: $orgId})
				SET c.projectionEpoch = coalesce($projectionEpoch, c.projectionEpoch),
					c.projectionRepairEpoch = coalesce($projectionRepairEpoch, c.projectionRepairEpoch)
				MERGE (e:${label} {id: $entityId, orgId: $orgId})
				SET e.projectionEpoch = coalesce($projectionEpoch, e.projectionEpoch),
					e.projectionRepairEpoch = coalesce($projectionRepairEpoch, e.projectionRepairEpoch)
				MERGE (e)-[r:SUPPORTS]->(c)
				SET r.orgId = $orgId,
					r.updatedAt = datetime(),
					r.projectionEpoch = coalesce($projectionEpoch, r.projectionEpoch),
					r.projectionRepairEpoch = coalesce($projectionRepairEpoch, r.projectionRepairEpoch)
				`,
				{
					capabilityId: link.capabilityId,
					entityId: link.entityId,
					orgId: link.orgId,
					projectionEpoch: link.projectionEpoch ?? null,
					projectionRepairEpoch: link.projectionRepairEpoch ?? null,
				},
			);
		},

		async deleteCapabilityLink(link) {
			const label = capabilityLinkLabel(link.entityKind);
			await runQuery(
				http,
				`
				MATCH (e:${label} {id: $entityId, orgId: $orgId})-[r:SUPPORTS]->(c:Capability {id: $capabilityId, orgId: $orgId})
				DELETE r
				`,
				{
					capabilityId: link.capabilityId,
					entityId: link.entityId,
					orgId: link.orgId,
				},
			);
		},

		async upsertTediExpertise(
			tediId,
			domainId,
			level,
			avgConfidence,
			orgId,
			projectionRepairEpoch,
			projectionEpoch,
		) {
			await adoptUnownedLegacyNodes([
				{ label: "Tedi", id: tediId, orgId },
				{ label: "Domain", id: domainId, orgId },
			]);
			await runQuery(
				http,
				`
				MERGE (t:Tedi {id: $tediId, orgId: $orgId})
				SET t.projectionEpoch = coalesce($projectionEpoch, t.projectionEpoch),
					t.projectionRepairEpoch = coalesce($projectionRepairEpoch, t.projectionRepairEpoch)
				MERGE (d:Domain {id: $domainId, orgId: $orgId})
				SET d.projectionEpoch = coalesce($projectionEpoch, d.projectionEpoch),
					d.projectionRepairEpoch = coalesce($projectionRepairEpoch, d.projectionRepairEpoch)
				MERGE (t)-[e:EXPERT_IN]->(d)
				SET e.orgId = $orgId,
					e.level = $level,
					e.avgConfidence = $avgConfidence,
					e.updatedAt = datetime(),
					e.projectionEpoch = coalesce($projectionEpoch, e.projectionEpoch),
					e.projectionRepairEpoch = coalesce($projectionRepairEpoch, e.projectionRepairEpoch)
				`,
				{
					tediId,
					domainId,
					level,
					avgConfidence,
					orgId,
					projectionEpoch: projectionEpoch ?? null,
					projectionRepairEpoch: projectionRepairEpoch ?? null,
				},
			);
		},

		async deleteTediExpertise(tediId, domainId, orgId) {
			await runQuery(
				http,
				`
				MATCH (t:Tedi {id: $tediId, orgId: $orgId})-[e:EXPERT_IN]->(d:Domain {id: $domainId, orgId: $orgId})
				DELETE e
				`,
				{ tediId, domainId, orgId },
			);
		},
	};
}
