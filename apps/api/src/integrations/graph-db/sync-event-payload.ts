import {
	DECISION_GRAPH_EDGE_KINDS,
	DECISION_GRAPH_NODE_KINDS,
} from "@tedix/api-contract/schemas/decision-graph";
import type {
	GraphDecisionEdge,
	GraphDecisionEdgeRef,
	GraphSyncEdge,
	GraphTombstone,
	SyncEvent,
	SyncEventOf,
	SyncOperation,
} from "./types";

export function assertCanonicalEnvelope(event: SyncEvent): void {
	if (typeof event.id !== "string" || event.id.length === 0) {
		throw new Error("Graph projection event is missing its canonical identity");
	}
	if (typeof event.orgId !== "string" || event.orgId.length === 0) {
		throw new Error("Graph projection event is missing its organization scope");
	}
}

/** The event's payload, once its organization and identity match the envelope. */
export function canonicalPayload<
	Payload extends { id?: unknown; orgId?: unknown },
>(
	event: Pick<SyncEvent, "op" | "id" | "orgId"> & { payload?: Payload },
	options?: { requireId?: boolean; allowMissingOrgId?: boolean },
): Payload {
	const { op: operation, payload } = event;
	if (!payload) throw new Error(`${operation} requires payload`);
	const payloadOrgId = payload.orgId;
	if (
		payloadOrgId !== undefined &&
		payloadOrgId !== null &&
		payloadOrgId !== event.orgId
	) {
		throw new Error(
			`${operation} payload organization does not match its canonical event envelope`,
		);
	}
	if (
		!options?.allowMissingOrgId &&
		(typeof payloadOrgId !== "string" || payloadOrgId.length === 0)
	) {
		throw new Error(`${operation} payload is missing its organization scope`);
	}
	if (
		options?.requireId &&
		(typeof payload.id !== "string" || payload.id !== event.id)
	) {
		throw new Error(
			`${operation} payload identity does not match its canonical event envelope`,
		);
	}
	return payload;
}

/** A text field that the delete trigger wrote into the stored hint. */
export function tombstoneText(
	operation: SyncOperation,
	payload: GraphTombstone,
	field: string,
): string {
	const value = payload[field];
	if (typeof value !== "string" || value.length === 0)
		throw new Error(`Invalid ${operation} payload: missing ${field}`);
	return value;
}

/** The same field, when only some values are allowed. */
export function tombstoneKind<Kind extends string>(
	operation: SyncOperation,
	payload: GraphTombstone,
	field: string,
	kinds: readonly Kind[],
): Kind {
	const value = tombstoneText(operation, payload, field);
	const kind = kinds.find((candidate) => candidate === value);
	if (!kind) throw new Error(`Invalid ${operation} payload: unknown ${field}`);
	return kind;
}

export function normalizedEdge(
	event: SyncEventOf<"upsert_edge">,
): GraphSyncEdge {
	const payload = canonicalPayload(event, { allowMissingOrgId: true });
	if (
		payload.id !== undefined &&
		payload.id !== null &&
		payload.id !== event.id
	) {
		throw new Error(
			"upsert_edge payload identity does not match its canonical event envelope",
		);
	}
	if (!payload.sourceFactId || !payload.targetFactId || !payload.relationType) {
		throw new Error(
			"Invalid edge payload: missing sourceFactId, targetFactId, or relationType",
		);
	}
	return {
		...payload,
		id: event.id,
		orgId: event.orgId,
		updatedAt: payload.updatedAt ?? null,
	};
}

export function decisionGraphEdgePayload(
	event: SyncEventOf<"upsert_decision_graph_edge">,
): GraphDecisionEdge {
	const payload = canonicalPayload(event, { requireId: true });
	if (
		!payload.kind ||
		!payload.fromKind ||
		!payload.fromId ||
		!payload.toKind ||
		!payload.toId
	) {
		throw new Error(
			`Invalid decision graph edge payload: missing kind or endpoints`,
		);
	}
	return payload;
}

/** The deleted edge, from the endpoints its delete trigger stored. */
export function deletedDecisionGraphEdge(
	event: SyncEventOf<"delete_decision_graph_edge">,
): GraphDecisionEdgeRef {
	const { op } = event;
	const payload = canonicalPayload(event, { requireId: true });
	return {
		id: event.id,
		orgId: event.orgId,
		kind: tombstoneKind(op, payload, "kind", DECISION_GRAPH_EDGE_KINDS),
		fromKind: tombstoneKind(op, payload, "fromKind", DECISION_GRAPH_NODE_KINDS),
		fromId: tombstoneText(op, payload, "fromId"),
		toKind: tombstoneKind(op, payload, "toKind", DECISION_GRAPH_NODE_KINDS),
		toId: tombstoneText(op, payload, "toId"),
	};
}

/** The event with its projection marks on the payload. */
export function stampSyncEvent(
	event: SyncEvent,
	marks: { projectionEpoch: string; projectionRepairEpoch?: string },
): SyncEvent {
	// Every payload may carry the marks, so its operation still fits it.
	return { ...event, payload: { ...event.payload, ...marks } } as SyncEvent;
}
