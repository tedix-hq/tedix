import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { migratedCoreFixture } from "../../test/core-postgres";
import { organizations } from "@tedix/db/schema/organizations";
import { projects } from "@tedix/db/schema/projects";
import {
	workInteractions,
	workInteractionResponses,
} from "@tedix/db/schema/work-interactions";
import { DecisionExposureInputSchema } from "@tedix/api-contract/schemas/decision-learning";
import {
	recordDecisionExposure,
	labelDecisionOutcomes,
} from "./decision-instrumentation";
import { listDecisionInstrumentation } from "@tedix/db/queries/decision-instrumentation";

const now = new Date("2030-01-01T12:00:00Z");
async function fixture() {
	const fixture = await migratedCoreFixture();
	// Cases set cards and responses to chosen versions directly; the
	// interaction guards are covered by the interaction query suites.
	await fixture.engine.exec(`
		ALTER TABLE work_interactions DISABLE TRIGGER work_interaction_insert_guard;
		ALTER TABLE work_interactions DISABLE TRIGGER work_interaction_update_guard;
		ALTER TABLE work_interactions DISABLE TRIGGER work_interaction_delegation_guard;
		ALTER TABLE work_interaction_responses DISABLE TRIGGER work_interaction_response_insert_guard;
	`);
	return fixture;
}
async function request(
	db: DbClient,
	id = "decision-a",
	orgId = "org-lighthouse",
	targetId = "person-lighthouse",
) {
	await db
		.insert(organizations)
		.values({ id: orgId, name: "Fictional Lighthouse", slug: orgId })
		.onConflictDoNothing();
	const projectId = `${orgId}-project`;
	await db
		.insert(projects)
		.values({
			id: projectId,
			orgId,
			key: "draft",
			name: "Draft review",
			createdAt: now.toISOString(),
		})
		.onConflictDoNothing();
	await db.insert(workInteractions).values({
		id,
		orgId,
		projectId,
		kind: "question",
		subject: "Approve the fictional draft",
		prompt: "Draft on card",
		creatorType: "tedi",
		creatorId: "tedi-lighthouse",
		targetType: "user",
		targetId,
		createdAt: now.toISOString(),
		metadata: { decisionClass: "draft" },
	});
}
function input(cardId = "decision-a") {
	return DecisionExposureInputSchema.parse({
		clientEventId: crypto.randomUUID(),
		sessionId: crypto.randomUUID(),
		cardId,
		sourceVersion: 1,
		position: 0,
		aboveFold: ["title", "options"],
		railOpened: false,
		timezone: "UTC",
		ranking: { version: "decision-learning-v1", score: 0, features: [] },
		candidates: [{ cardId, score: 0, reason: "shown", position: 0 }],
		candidateCount: 1,
		candidateSetComplete: true,
	});
}
async function expose(db: DbClient, value = input(), at = now) {
	return recordDecisionExposure(
		db,
		{
			organizationId: "org-lighthouse",
			actorId: "person-lighthouse",
			mayReadApprovals: false,
			input: value,
		},
		at,
	);
}
async function respond(
	db: DbClient,
	metadata: Record<string, string>,
	id = "response-a",
	at = "2030-01-01T12:01:00Z",
	resolvedRequestVersion = 2,
) {
	await db.insert(workInteractionResponses).values({
		id,
		orgId: "org-lighthouse",
		interactionId: "decision-a",
		resolvedRequestVersion,
		resolutionFence: id,
		responderType: "user",
		responderId: "person-lighthouse",
		body: "My decision",
		responseKind: "answer",
		metadata,
		respondedAt: at,
	});
}

describe("decision instrumentation", () => {
	it("fences other tenants and people from a card's exposure", async () => {
		const { db } = await fixture();
		await request(db);
		await request(db, "decision-private", "org-harbor", "person-harbor");
		await expose(db);
		await expect(expose(db, { ...input("decision-private") })).rejects.toThrow(
			"unavailable",
		);
		await expect(
			recordDecisionExposure(
				db,
				{
					organizationId: "org-lighthouse",
					actorId: "person-other",
					mayReadApprovals: false,
					input: input(),
				},
				now,
			),
		).rejects.toThrow("unavailable");
		expect(
			(
				await listDecisionInstrumentation(db, {
					organizationId: "org-harbor",
					actorId: "person-lighthouse",
					now: now.toISOString(),
					limit: 20,
				})
			).exposures,
		).toEqual([]);
	});
});

it("enforces immutable database observations while allowing retention deletion", async () => {
	// These append-only triggers are part of the legacy D1 migration contract.
	using sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`DROP TRIGGER work_interaction_insert_guard;
		DROP TRIGGER work_interaction_update_guard;
		DROP TRIGGER work_interaction_delegation_guard;
		DROP TRIGGER work_interaction_response_insert_guard;`);
	const db = createDbClient(createD1Facade(sqlite));
	await request(db);
	await expose(db);
	expect(() =>
		sqlite.exec("UPDATE decision_exposures SET class_id='changed'"),
	).toThrow("append-only");
	await respond(db, {
		decisionChoice: "approve",
		feedbackSignal: "approve-as-is",
	});
	await labelDecisionOutcomes(db, new Date("2030-01-01T12:02:00Z"));
	expect(() =>
		sqlite.exec("UPDATE decision_outcome_labels SET class_id='changed'"),
	).toThrow("append-only");
	await labelDecisionOutcomes(db, new Date("2031-01-01T00:00:00Z"));
	expect(sqlite.prepare("SELECT id FROM decision_exposures").all()).toEqual([]);
});
