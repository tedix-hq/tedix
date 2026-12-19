import type { DbQueryClient } from "../../query-client";
import {
	DECISION_EDGE_UPSERT_LIMIT,
	type DecisionEdgeInput,
	upsertDecisionEdges,
} from "../decision-edges";

export function warnDecisionEdgeWriteSkipped(source: string) {
	// Source text and database errors can contain credential material.
	console.warn("[decision-graph] edge write skipped", { source });
}

export async function writeDecisionEdgesBestEffort(
	db: DbQueryClient,
	orgId: string,
	edges: readonly DecisionEdgeInput[],
) {
	for (
		let offset = 0;
		offset < edges.length;
		offset += DECISION_EDGE_UPSERT_LIMIT
	) {
		try {
			await upsertDecisionEdges(
				db,
				orgId,
				edges.slice(offset, offset + DECISION_EDGE_UPSERT_LIMIT),
			);
		} catch {
			warnDecisionEdgeWriteSkipped(edges[offset]!.source);
		}
	}
}
