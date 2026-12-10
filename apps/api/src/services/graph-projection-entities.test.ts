import type { DbClient } from "@tedix/db/client";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import { describe, expect, it } from "vite-plus/test";
import { hydrateMemoryEntityProjectionEvent } from "./graph-projection-entities";

function outbox(
	entityKind: "entity" | "entity_resolution",
	entityId: string,
): GraphProjectionOutboxEvent {
	return {
		sequence: 1,
		eventId: `event:${entityKind}:${entityId}`,
		organizationId: "org-1",
		entityKind,
		entityId,
		operation: "upsert",
		payload: null,
		schemaVersion: 1,
		attemptCount: 0,
		nextAttemptAt: null,
		lastError: null,
		poisonedAt: null,
		createdAt: "2026-07-27T00:00:00.000Z",
	};
}

function dbReturning(rows: unknown[]): DbClient {
	const chain: Record<string, unknown> = {};
	chain.from = () => chain;
	chain.innerJoin = () => chain;
	chain.where = () => chain;
	chain.limit = async () => rows;
	return {
		select: () => chain,
	} as unknown as DbClient;
}

describe("memory entity graph projection hydration", () => {
	it("skips unresolved state but preserves revoked temporal history", async () => {
		const event = outbox("entity_resolution", "resolution-2");
		const unresolved = await hydrateMemoryEntityProjectionEvent(
			dbReturning([
				{
					id: "resolution-2",
					organizationId: "org-1",
					mentionId: "mention-2",
					entityId: null,
					decisionId: "decision-2",
					resolutionKind: "unresolved",
					status: "active",
					confidence: 1,
					validFrom: event.createdAt,
					validTo: null,
					sourceFactId: null,
				},
			]),
			event,
		);
		const revoked = await hydrateMemoryEntityProjectionEvent(
			dbReturning([
				{
					id: "resolution-2",
					organizationId: "org-1",
					mentionId: "mention-2",
					entityId: "entity-2",
					decisionId: "decision-2",
					resolutionKind: "linked",
					status: "revoked",
					confidence: 1,
					validFrom: event.createdAt,
					validTo: event.createdAt,
					sourceFactId: null,
				},
			]),
			event,
		);

		expect(unresolved).toBeNull();
		expect(revoked).toMatchObject({
			op: "upsert_entity_resolution",
			id: "resolution-2",
			payload: {
				entityId: "entity-2",
				status: "revoked",
				validTo: event.createdAt,
			},
		});
	});
});
