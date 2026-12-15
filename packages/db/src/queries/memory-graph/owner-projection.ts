import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import type { DbClient } from "../../client";
import {
	authorizeMemoryOwner,
	memoryStoreName,
	type MemoryOwnerAccess,
} from "../../tenant-store/memory-owner";
import type { TenantStore } from "../../tenant-store/store";
import { readGraphEdgeBackfillPage } from "../graph-projection/hydration";
import {
	acquireGraphProjectionLease,
	advanceGraphProjectionCursor,
	getGraphProjectionCursor,
	readGraphProjectionBatch,
	releaseGraphProjectionLease,
	renewGraphProjectionLease,
} from "../graph-projection/lease-cursor";
import {
	getMemoryEntityProjection,
	getMemoryEntityResolutionProjection,
} from "../graph-projection-entities";
import {
	getProjectionEdge,
	getProjectionFact,
} from "../graph-projection-read-model";
import type { GraphProjectionOutboxEvent } from "../../schema/graph-projection";

type OwnerProjectionOperation =
	| { kind: "acquire" | "release"; token: string }
	| { kind: "batch"; token: string }
	| { kind: "checkpoint"; token: string; from: number; through: number }
	| { kind: "edges"; afterId?: string };

async function hydrateChange(db: DbClient, event: GraphProjectionOutboxEvent) {
	const ids = {
		organizationId: event.organizationId,
		entityId: event.entityId,
	};
	if (event.operation === "delete" && event.entityKind !== "entity_resolution")
		return { event, kind: "tombstone" } as const;
	switch (event.entityKind) {
		case "fact":
			return {
				event,
				kind: "fact",
				row: await getProjectionFact(db, ids),
			} as const;
		case "edge": {
			const row = await getProjectionEdge(db, ids);
			const facts = row
				? await Promise.all(
						[...new Set([row.sourceFactId, row.targetFactId])].map((entityId) =>
							getProjectionFact(db, { ...ids, entityId }),
						),
					)
				: [];
			return { event, kind: "edge", row, facts } as const;
		}
		case "entity":
			return {
				event,
				kind: "entity",
				row: await getMemoryEntityProjection(db, ids),
			} as const;
		case "entity_resolution": {
			const row = await getMemoryEntityResolutionProjection(db, {
				organizationId: ids.organizationId,
				resolutionId: ids.entityId,
			});
			const entity = row?.entityId
				? await getMemoryEntityProjection(db, {
						...ids,
						entityId: row.entityId,
					})
				: null;
			const fact = row?.sourceFactId
				? await getProjectionFact(db, { ...ids, entityId: row.sourceFactId })
				: null;
			return { event, kind: "entity_resolution", row, entity, fact } as const;
		}
		default:
			throw new Error(`Unexpected owner projection kind: ${event.entityKind}`);
	}
}

type Change = Awaited<ReturnType<typeof hydrateChange>>;

async function readRebuildEdges(
	db: DbClient,
	organizationId: string,
	afterId?: string,
) {
	const page = await readGraphEdgeBackfillPage(db, organizationId, {
		afterId,
		limit: BATCH_SIZE,
	});
	const endpointIds = new Set(
		page.rows.flatMap((edge) => [edge.sourceFactId, edge.targetFactId]),
	);
	const facts = await Promise.all(
		[...endpointIds].map((entityId) =>
			getProjectionFact(db, { organizationId, entityId }),
		),
	);
	return { ...page, facts };
}

type OwnerProjectionResults = {
	acquire: boolean;
	release: void;
	batch: { cursor: number; through: number; changes: Change[] };
	checkpoint: boolean;
	edges: Awaited<ReturnType<typeof readRebuildEdges>>;
};

const BATCH_SIZE = 32;

/** Called only by the named-owner DO RPC. Local sequences never enter the shared graph cursor. */
export async function executeOwnerProjection(
	db: DbClient,
	organizationId: string,
	operation: OwnerProjectionOperation,
) {
	switch (operation.kind) {
		case "acquire":
			return acquireGraphProjectionLease(db, organizationId, operation.token);
		case "release":
			return releaseGraphProjectionLease(db, organizationId, operation.token);
		case "checkpoint":
			return advanceGraphProjectionCursor(
				db,
				organizationId,
				operation.token,
				operation.through,
				{
					expectedCursor: operation.from,
				},
			);
		case "edges":
			return readRebuildEdges(db, organizationId, operation.afterId);
		case "batch": {
			if (
				!(await renewGraphProjectionLease(db, organizationId, operation.token))
			)
				throw new Error("Owner projection lease lost");
			const cursor = await getGraphProjectionCursor(db, organizationId);
			const events = await readGraphProjectionBatch(
				db,
				organizationId,
				cursor,
				BATCH_SIZE,
			);
			// Domain mutations keep their place in the sequence. Domain delivery belongs to the later wave.
			const changes = await Promise.all(
				events
					.filter((event) => event.entityKind !== "domain")
					.map((event) => hydrateChange(db, event)),
			);
			return { cursor, through: events.at(-1)?.sequence ?? cursor, changes };
		}
		default:
			throw new Error("Unknown owner projection operation");
	}
}

/** Internal operator port. Source selection is explicit and has no shared-store fallback. */
export async function queryOwnerProjection<
	K extends keyof OwnerProjectionResults,
>(
	config: { namespace: DurableObjectNamespace<TenantStore>; env: unknown },
	requested: Extract<MemoryOwnerScope, { kind: "organization" }>,
	access: MemoryOwnerAccess,
	operation: OwnerProjectionOperation & { kind: K },
): Promise<OwnerProjectionResults[K]> {
	const owner = authorizeMemoryOwner(requested, access);
	const store = durableObjectStubByName(
		config.namespace,
		config.env,
		memoryStoreName(owner),
	);
	return store.ownedMemoryProjection(owner, operation) as Promise<
		OwnerProjectionResults[K]
	>;
}
