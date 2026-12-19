import type { DbQueryClient } from "../../query-client";
import type { NewWorkItemRelation } from "../../schema/work-items";
import { writeDecisionEdgesBestEffort } from "./best-effort";

export async function recordWorkRelationEdges(
	db: DbQueryClient,
	orgId: string,
	relations: readonly NewWorkItemRelation[],
) {
	await writeDecisionEdgesBestEffort(
		db,
		orgId,
		relations.flatMap((relation) =>
			relation.orgId === orgId &&
			(relation.relationType === "blocks" ||
				relation.relationType === "supersedes")
				? [
						{
							kind: relation.relationType,
							from: { kind: "work_item" as const, id: relation.fromWorkItemId },
							to: { kind: "work_item" as const, id: relation.toWorkItemId },
							source: "work_link",
							evidenceRef: `work-relation:${relation.id}`,
							note:
								relation.relationType === "blocks"
									? "Waiting Work"
									: "Replaced Work",
							occurredAt: relation.createdAt,
						},
					]
				: [],
		),
	);
}
