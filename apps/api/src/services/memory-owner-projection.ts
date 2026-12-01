import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import { queryOwnerProjection } from "@tedix/db/queries/memory-graph/owner-projection";
import type { MemoryOwnerAccess } from "@tedix/db/tenant-store/memory-owner";
import {
	processSyncEvent,
	type GraphWriter,
} from "../integrations/graph-db/sync";
import {
	deleteEventFor,
	graphEdgeFromCanonical,
	graphFactFromCanonical,
} from "./graph-projection-drain";
import {
	graphEntityFromCanonical,
	graphEntityResolutionFromCanonical,
} from "./graph-projection-entities";

type PilotSource = {
	config: Parameters<typeof queryOwnerProjection>[0];
	owner: Extract<MemoryOwnerScope, { kind: "organization" }>;
	access: MemoryOwnerAccess;
};

/**
 * Replay one bounded prefix into the pilot's dedicated graph database. The
 * shared graph is keyed by organization, so the pilot needs an isolated writer.
 * User reads still go through the authoritative owner memory policy checks.
 */
export async function replayOwnerMemoryProjection(
	source: PilotSource,
	pilotWriter: GraphWriter,
) {
	const { config, owner, access } = source;
	const token = crypto.randomUUID();
	if (
		!(await queryOwnerProjection(config, owner, access, {
			kind: "acquire",
			token,
		}))
	)
		return { status: "leased" } as const;
	try {
		const { cursor, through, changes } = await queryOwnerProjection(
			config,
			owner,
			access,
			{
				kind: "batch",
				token,
			},
		);
		if (cursor === through) return { status: "drained", cursor } as const;

		for (const change of changes) {
			const { event } = change;
			// Deliver source order. A relationship may be removed and reinserted
			// under the same tuple within a single prefix.
			switch (change.kind) {
				case "fact":
					if (change.row) {
						await pilotWriter.upsertFact(graphFactFromCanonical(change.row));
						continue;
					}
					break;
				case "edge":
					if (change.row && change.facts.every((fact) => fact !== null)) {
						for (const fact of change.facts) {
							if (fact)
								await pilotWriter.upsertFact(graphFactFromCanonical(fact));
						}
						await pilotWriter.upsertEdge(graphEdgeFromCanonical(change.row));
						continue;
					}
					break;
				case "entity":
					if (change.row) {
						await pilotWriter.upsertEntity(
							graphEntityFromCanonical(change.row),
						);
						continue;
					}
					break;
				case "entity_resolution":
					if (change.row?.entityId && change.entity) {
						if (change.row.sourceFactId && !change.fact)
							throw new Error(
								"Owner projection resolution is missing its source fact",
							);
						await pilotWriter.upsertEntity(
							graphEntityFromCanonical(change.entity),
						);
						if (change.fact)
							await pilotWriter.upsertFact(graphFactFromCanonical(change.fact));
						await pilotWriter.upsertEntityResolution(
							graphEntityResolutionFromCanonical({
								...change.row,
								entityId: change.row.entityId,
							}),
						);
						continue;
					}
					break;
				case "tombstone":
					break;
			}
			await processSyncEvent(deleteEventFor(event), pilotWriter);
		}

		// If delivery fails or the caller dies before this acknowledgement,
		// the same prefix can run again. Graph writes merge or delete by identity.
		const advanced = await queryOwnerProjection(config, owner, access, {
			kind: "checkpoint",
			token,
			from: cursor,
			through,
		});
		if (!advanced) throw new Error("Owner projection checkpoint was fenced");
		return { status: "delivered", cursor: through } as const;
	} finally {
		await queryOwnerProjection(config, owner, access, {
			kind: "release",
			token,
		});
	}
}

/** Rebuild a canonical edge page into an empty pilot graph before starting replay. */
export async function rebuildOwnerMemoryEdges(
	{ config, owner, access }: PilotSource,
	pilotWriter: GraphWriter,
	afterId?: string,
) {
	const page = await queryOwnerProjection(config, owner, access, {
		kind: "edges",
		afterId,
	});
	for (const fact of page.facts) {
		if (!fact) throw new Error("Owner edge rebuild lost a canonical endpoint");
		await pilotWriter.upsertFact(graphFactFromCanonical(fact));
	}
	for (const edge of page.rows)
		await pilotWriter.upsertEdge(graphEdgeFromCanonical(edge));
	return { nextCursor: page.nextCursor, rebuilt: page.rows.length };
}
