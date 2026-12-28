import type { DbClient } from "@tedix/db/client";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import { describe, expect, it } from "vite-plus/test";
import { upsertEvent } from "../workflows/graph-projection-drain-operations";
import { graphFactFromCanonical } from "./graph-canonical-mapping";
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

it("sends a rule no one approved to the graph as not in use until it is approved", () => {
	const rule = {
		id: "rule",
		topicKey: "learning-feed:lesson:reports",
		reviewStatus: "pending",
		validTo: null,
		archivedAt: null,
		updatedAt: "2026-12-01T00:00:00.000Z",
	} as Parameters<typeof graphFactFromCanonical>[0];
	expect(graphFactFromCanonical(rule).archivedAt).toBe(rule.updatedAt);
	expect(
		graphFactFromCanonical({ ...rule, reviewStatus: "confirmed" }).archivedAt,
	).toBeNull();
	// The scheduled drain reads the same rule as a raw row.
	expect(
		upsertEvent(
			{ ...outbox("entity", "rule"), entityKind: "fact" },
			{
				id: "rule",
				organization_id: "org-1",
				content: "Send reports on Monday",
				fact_type: "lesson",
				topic_key: rule.topicKey,
				review_status: "pending",
				valid_to: null,
				archived_at: null,
				updated_at: rule.updatedAt,
			},
			"epoch",
		),
	).toMatchObject({
		op: "upsert_fact",
		payload: { archivedAt: rule.updatedAt },
	});
	// A closed rule keeps its stored dates, which the health check compares.
	expect(
		graphFactFromCanonical({ ...rule, validTo: "2026-12-02T00:00:00.000Z" })
			.archivedAt,
	).toBeNull();
});
