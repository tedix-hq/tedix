import type { DbClient } from "@tedix/db/client";
import { hydrateCanonicalGraphProjectionRows } from "@tedix/db/queries/graph-projection/hydration";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import type { SyncEvent } from "../integrations/graph-db/types";
import {
	coreDeleteEvent,
	entityDeleteEvent,
	upsertPayload,
} from "./graph-projection-drain-operations";

async function hydrateEntityProjectionEvent(
	db: DbClient,
	event: GraphProjectionOutboxEvent,
	projectionEpoch: string,
): Promise<SyncEvent> {
	if (
		event.entityKind !== "entity" &&
		event.entityKind !== "entity_resolution"
	) {
		throw new Error(`Unsupported entity projection kind: ${event.entityKind}`);
	}
	if (event.operation === "delete") return entityDeleteEvent(event);
	const { hydrateMemoryEntityProjectionEvent } =
		await import("../services/graph-projection-entities");
	const hydrated = await hydrateMemoryEntityProjectionEvent(db, event);
	if (!hydrated?.payload) {
		// An upsert whose canonical row disappeared is the final delete state.
		return entityDeleteEvent(event);
	}
	return {
		...hydrated,
		payload: {
			...(hydrated.payload as unknown as Record<string, unknown>),
			projectionEpoch,
		} as SyncEvent["payload"],
	};
}

export async function hydrateGraphProjectionBatch(
	db: DbClient,
	events: GraphProjectionOutboxEvent[],
	projectionEpoch: string,
): Promise<SyncEvent[]> {
	const coreEvents = events.filter(
		(event) =>
			event.entityKind !== "entity" && event.entityKind !== "entity_resolution",
	);
	const results =
		coreEvents.length === 0
			? []
			: await hydrateCanonicalGraphProjectionRows(db, coreEvents);
	let coreIndex = 0;
	const hydratedEvents = await Promise.all(
		events.map(async (event) => {
			if (
				event.entityKind === "entity" ||
				event.entityKind === "entity_resolution"
			) {
				return hydrateEntityProjectionEvent(db, event, projectionEpoch);
			}
			const row = results[coreIndex++] ?? null;
			if (event.operation === "delete" || !row) {
				return coreDeleteEvent(event);
			}
			const hydrated = upsertPayload(event, row, projectionEpoch);
			return {
				...hydrated,
				orgId: event.organizationId,
				timestamp: Date.parse(event.createdAt),
			};
		}),
	);
	const organizationId = events[0]?.organizationId;
	if (!organizationId) return hydratedEvents;
	// Same safety net the service drain uses: an edge whose endpoint Fact is not
	// in Neo4j yet cannot merge, and the endpoint's own event may sit far later
	// in the sequence. processProjectionBatch writes nodes before relationships,
	// so carrying the endpoints in the batch makes the edge satisfiable. Without
	// this the edge fails, is retried, and is finally poisoned and skipped —
	// which no longer deadlocks the organization but does silently drop the edge.
	const { edgeEndpointFactEvents } =
		await import("../services/graph-projection-hydrate");
	const endpoints = await edgeEndpointFactEvents(
		db,
		organizationId,
		hydratedEvents,
		projectionEpoch,
	);
	return endpoints.length === 0
		? hydratedEvents
		: [...endpoints, ...hydratedEvents];
}
