import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { learningInteractionEvents } from "../schema/learning-feedback";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { listPendingFactoryCardRevisions } from "./factory-card-revisions";
import {
	recordLearningInteraction,
	recordLearningInteractionsBatch,
	buildDecisionLearningHistoryStatement,
	listLearningInteractionsForReflection,
	listFactoryVerdictEvents,
	getLearningInteractionsByIds,
} from "./learning-interactions";
import {
	attributeLearningFeedback,
	getLearningAttributionsForEvents,
} from "./learning-attribution";
import {
	recordLearningMeasurement,
	getLearningMeasurementsByIds,
	getLearningFeedbackSummary,
} from "./learning-measurements";
import {
	proposeLearningImprovement,
	updateLearningImprovementProposal,
	getLearningImprovementProposal,
} from "./learning-feedback";

for (const store of ["d1", "postgres"] as const)
	describe(`learning feedback ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		const at = "2026-11-20T12:00:00.000Z";
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values(
				["org", "other", "factory-card-org", "batch-org"].map((id) => ({
					id,
					name: id,
					slug: id,
				})),
			);
		}, 30000);
		afterAll(async () => {
			await close?.();
		});
		const signal = (clientEventId: string, scopeId = "owner") => ({
			organizationId: "org",
			actorType: "user" as const,
			actorId: scopeId,
			clientEventId,
			eventKind: "rejected" as const,
			scopeKind: "personal" as const,
			scopeId,
			surface: "decision_deck",
			occurredAt: at,
			issueKey: "queue",
			metadata: { decisionClass: "factory:example:queue" },
		});

		it("returns pending factory card requests with parsed metadata", async () => {
			const organizationId = "factory-card-org";
			const targetId = "factory-card-output";
			const metadata = {
				schema: "tedix.factory-card-change.v1",
				cardId: "card",
				instruction: "Shorten the draft",
				sourceRevision: 2,
			};
			const request = {
				...signal("factory-card-pending"),
				organizationId,
				targetType: "output",
				targetId,
				metadata,
			};
			const pending = await recordLearningInteraction(db, request);
			const paired = await recordLearningInteraction(db, {
				...request,
				clientEventId: "factory-card-paired",
			});
			await recordLearningInteractionsBatch(db, [
				{
					...signal(`factory-card-rewrite:${paired.event.id}`),
					organizationId,
					eventKind: "edited",
					targetId,
				},
				{
					...signal(`factory-card-rewrite:${pending.event.id}`),
					organizationId: "other",
					eventKind: "edited",
					targetId,
				},
			]);

			expect(
				await listPendingFactoryCardRevisions(
					db,
					organizationId,
					targetId,
					"owner",
				),
			).toEqual([expect.objectContaining({ id: pending.event.id, metadata })]);
		});

		it("keeps exact event reads current and scopes decision history and corrections", async () => {
			const privateSignal = signal("private");
			const { event } = await recordLearningInteraction(db, privateSignal);
			expect(
				(await recordLearningInteraction(db, privateSignal)).duplicate,
			).toBe(true);
			await expect(
				recordLearningInteraction(db, {
					...privateSignal,
					actorId: "stranger",
				}),
			).rejects.toThrow(/Idempotency/);
			await recordLearningInteraction(db, {
				...privateSignal,
				organizationId: "other",
			});
			const { event: shared } = await recordLearningInteraction(db, {
				...signal("shared"),
				scopeKind: "organization",
				scopeId: "org",
			});
			await recordLearningInteractionsBatch(db, [
				{ ...signal("stranger", "stranger"), metadata: {} },
				{
					...signal("feed-impression"),
					occurredAt: "2026-02-01T00:00:00.000Z",
					eventKind: "delivered",
					signalClass: "lifecycle",
					surface: "focus_feed",
				},
			]);

			const events = coreTable(db, learningInteractionEvents);
			await db
				.update(events)
				.set({ signalClass: "governance" })
				.where(eq(events.id, event.id));
			expect(await getLearningInteractionsByIds(db, "org", [event.id])).toEqual(
				[{ ...event, signalClass: "governance" }],
			);
			const history = { organizationId: "org", limit: 20 };
			expect(
				(
					await buildDecisionLearningHistoryStatement(db, {
						...history,
						personalScopeId: null,
					})
				).map((row) => row.id),
			).toEqual([shared.id]);
			expect(
				(
					await buildDecisionLearningHistoryStatement(db, {
						...history,
						personalScopeId: "owner",
					})
				)
					.map((row) => row.id)
					.sort(),
			).toEqual([event.id, shared.id].sort());

			await recordLearningInteraction(db, {
				...signal("correction"),
				eventKind: "undone",
				metadata: {
					...privateSignal.metadata,
					learningCorrection: true,
					correctsEventId: event.id,
				},
			});
			const recent = { ...history, since: "2026-01-01" };
			const reflected = await listLearningInteractionsForReflection(db, {
				...recent,
				surfaces: ["decision_deck"],
			});
			expect(reflected.map((row) => row.clientEventId).sort()).toEqual([
				"correction",
				"shared",
				"stranger",
			]);
			const verdicts = await listFactoryVerdictEvents(db, {
				...recent,
				classPrefix: "factory:example:",
			});
			expect(verdicts.map((row) => row.clientEventId).sort()).toEqual([
				"correction",
				"shared",
			]);
		});

		it("records and attributes a large event set atomically and reads it without exceeding D1 parameter limits", async () => {
			const organizationId = "batch-org";
			const rows = Array.from({ length: 120 }, (_, index) => ({
				...signal(`batch-${index}`),
				organizationId,
			}));
			expect(await recordLearningInteractionsBatch(db, rows)).toEqual({
				recorded: 120,
			});
			expect(await recordLearningInteractionsBatch(db, rows)).toEqual({
				recorded: 0,
			});
			const history = await listLearningInteractionsForReflection(db, {
				organizationId,
				surfaces: ["decision_deck"],
				since: "2026-01-01",
				limit: 200,
			});
			const ids = history.map((row) => row.id);
			const candidates = [
				...Array.from({ length: 250 }, (_, i) => `missing-${i}`),
				...ids,
			];
			expect(
				await getLearningInteractionsByIds(db, "other", candidates),
			).toEqual([]);
			expect(
				await getLearningInteractionsByIds(db, organizationId, candidates),
			).toHaveLength(120);
			const subject = {
				organizationId,
				subjectKind: "harness_version" as const,
				subjectId: "version",
			};
			const input = {
				...subject,
				clientAttributionId: "attribution",
				feedbackEventIds: ids,
				changeKind: "promoted" as const,
				evidenceRefs: ["trace://example"],
				occurredAt: at,
			};
			const attributed = await attributeLearningFeedback(db, input);
			expect((await attributeLearningFeedback(db, input)).duplicates).toBe(120);
			expect(
				await getLearningAttributionsForEvents(db, {
					...input,
					organizationId: "other",
				}),
			).toEqual([]);
			expect(await getLearningAttributionsForEvents(db, input)).toHaveLength(
				120,
			);
			const rollback = {
				...input,
				clientAttributionId: "rollback-attribution",
				subjectId: "rollback-version",
				feedbackEventIds: [...ids, "missing-event"],
			};
			await expect(attributeLearningFeedback(db, rollback)).rejects.toThrow();
			expect(await getLearningAttributionsForEvents(db, rollback)).toEqual([]);
			const { measurement } = await recordLearningMeasurement(db, {
				organizationId,
				clientMeasurementId: "measurement",
				attributionId: attributed.attributions[0]!.id,
				windowKind: "baseline",
				windowStart: "2026-01-01",
				windowEnd: "2026-01-02",
				opportunityCount: 10,
				recurrenceCount: 3,
				successCount: 7,
			});
			expect(
				await getLearningMeasurementsByIds(db, organizationId, [
					...candidates,
					measurement.id,
				]),
			).toMatchObject([{ id: measurement.id, opportunityCount: 10 }]);
			expect(
				await getLearningFeedbackSummary(db, {
					...subject,
					personalScopeId: "owner",
				}),
			).toMatchObject({
				attributionCount: 120,
				baseline: { recurrenceRate: 0.3, successRate: 0.7 },
			});
		});

		it("keeps proposal CAS updates within the tenant, expected state and version", async () => {
			const input = {
				organizationId: "org",
				clientProposalId: "proposal",
				tediId: null,
				scopeKind: "personal" as const,
				scopeId: "owner",
				issueKey: "queue",
				subjectKind: "harness_version" as const,
				subjectId: "version",
				recommendation: "Use the measured version",
				evidenceEventIds: [],
				proposedByType: "user" as const,
				proposedById: "owner",
			};
			const { proposal } = await proposeLearningImprovement(db, input);
			expect((await proposeLearningImprovement(db, input)).duplicate).toBe(
				true,
			);
			const update = {
				organizationId: "org",
				id: proposal.id,
				status: "evaluating" as const,
				fromStatuses: ["proposed" as const],
				expectedUpdatedAt: proposal.updatedAt,
			};
			expect(
				await updateLearningImprovementProposal(db, {
					...update,
					organizationId: "other",
				}),
			).toBeNull();
			expect(
				await updateLearningImprovementProposal(db, {
					...update,
					expectedUpdatedAt: "stale",
				}),
			).toBeNull();
			const updated = await updateLearningImprovementProposal(db, update);
			expect(updated?.status).toBe("evaluating");
			expect(
				await updateLearningImprovementProposal(db, {
					...update,
					expectedUpdatedAt: updated!.updatedAt,
				}),
			).toBeNull();
			expect(
				await getLearningImprovementProposal(db, "other", proposal.id),
			).toBeNull();
		});
	});
