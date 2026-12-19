import type { GraphDecisionEdge, GraphSyncEdge, SyncEvent } from "./types";

export function assertCanonicalEnvelope(event: SyncEvent): void {
	if (typeof event.id !== "string" || event.id.length === 0) {
		throw new Error("Graph projection event is missing its canonical identity");
	}
	if (typeof event.orgId !== "string" || event.orgId.length === 0) {
		throw new Error("Graph projection event is missing its organization scope");
	}
}

export function payloadRecord(
	event: SyncEvent,
	operation: string,
): Record<string, unknown> {
	if (!event.payload) throw new Error(`${operation} requires payload`);
	return event.payload as unknown as Record<string, unknown>;
}

export function assertCanonicalScope(
	event: SyncEvent,
	payload: Record<string, unknown>,
	operation: string,
	options?: { requireId?: boolean; allowMissingOrgId?: boolean },
): void {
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
}

export function normalizedEdge(event: SyncEvent): GraphSyncEdge {
	const payload = payloadRecord(event, "upsert_edge");
	assertCanonicalScope(event, payload, "upsert_edge", {
		allowMissingOrgId: true,
	});
	if (
		payload.id !== undefined &&
		payload.id !== null &&
		payload.id !== event.id
	) {
		throw new Error(
			"upsert_edge payload identity does not match its canonical event envelope",
		);
	}
	const normalized: Record<string, unknown> = {
		...payload,
		id: event.id,
		orgId: event.orgId,
		updatedAt: payload.updatedAt ?? null,
	};
	if (
		!normalized.sourceFactId ||
		!normalized.targetFactId ||
		!normalized.relationType
	) {
		throw new Error(
			"Invalid edge payload: missing sourceFactId, targetFactId, or relationType",
		);
	}
	return normalized as unknown as GraphSyncEdge;
}

export function decisionGraphEdgePayload(event: SyncEvent): GraphDecisionEdge {
	const payload = payloadRecord(event, event.op);
	assertCanonicalScope(event, payload, event.op, { requireId: true });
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
	return payload as unknown as GraphDecisionEdge;
}
