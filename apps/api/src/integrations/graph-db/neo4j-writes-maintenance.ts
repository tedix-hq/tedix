import type { GraphWriter } from "./graph-writer";
import { runQuery, type HttpClient } from "./neo4j-http";

export function createNeo4jMaintenanceWrites(
	http: HttpClient,
): Pick<
	GraphWriter,
	| "deleteFact"
	| "deleteDomain"
	| "deleteTedi"
	| "deleteKnowledgeEntry"
	| "deleteSkill"
	| "deleteCapability"
	| "deleteProject"
	| "deleteWorkItem"
	| "deleteWorkItemSource"
> {
	return {
		async deleteFact(id, orgId) {
			await runQuery(
				http,
				"MATCH (f:Fact {id: $id, orgId: $orgId}) DETACH DELETE f",
				{ id, orgId },
			);
		},

		async deleteDomain(id, orgId) {
			await runQuery(
				http,
				"MATCH (d:Domain {id: $id, orgId: $orgId}) DETACH DELETE d",
				{ id, orgId },
			);
		},

		async deleteTedi(id, orgId) {
			await runQuery(
				http,
				"MATCH (t:Tedi {id: $id, orgId: $orgId}) DETACH DELETE t",
				{ id, orgId },
			);
		},

		async deleteKnowledgeEntry(id, orgId) {
			await runQuery(
				http,
				"MATCH (ke:KnowledgeEntry {id: $id, orgId: $orgId}) DETACH DELETE ke",
				{ id, orgId },
			);
		},

		async deleteSkill(id, orgId) {
			await runQuery(
				http,
				"MATCH (s:Skill {id: $id, orgId: $orgId}) DETACH DELETE s",
				{ id, orgId },
			);
		},

		async deleteCapability(id, orgId) {
			await runQuery(
				http,
				"MATCH (c:Capability {id: $id, orgId: $orgId}) DETACH DELETE c",
				{ id, orgId },
			);
		},

		async deleteProject(id, orgId) {
			await runQuery(
				http,
				"MATCH (p:Project {id: $id, orgId: $orgId}) DETACH DELETE p",
				{ id, orgId },
			);
		},

		async deleteWorkItem(id, orgId) {
			await runQuery(
				http,
				"MATCH (w:WorkItem {id: $id, orgId: $orgId}) DETACH DELETE w",
				{ id, orgId },
			);
		},

		async deleteWorkItemSource(id, orgId) {
			await runQuery(
				http,
				"MATCH (s:WorkItemSource {id: $id, orgId: $orgId}) DETACH DELETE s",
				{ id, orgId },
			);
		},
	};
}
