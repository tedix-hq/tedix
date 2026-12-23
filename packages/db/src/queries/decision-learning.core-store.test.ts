import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizationMembers } from "../schema/organization-members";
import {
	organizations,
	type OrganizationMetadata,
} from "../schema/organizations";
import { projects } from "../schema/projects";
import { tedis } from "../schema/tedis";
import {
	decisionExposures,
	decisionOutcomeLabels,
	learningInteractionEvents,
} from "../schema/learning-feedback";
import { memoryFacts } from "../schema/memory-facts";
import { tediApprovalRequests } from "../schema/approvals";
import {
	workInteractions,
	workInteractionResponses,
} from "../schema/work-interactions";
import {
	listDeckSourceObjectivesAndWorkFacts,
	recordDeckSweepReceipt,
} from "./work-items/deck-sweep";
import { listWorkInteractionInboxEnrichment } from "@tedix/db/queries/work-items/interaction-inbox";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getDecisionLearningAndSweep,
	listDecisionLearningInputs,
	getDecisionLearningConfig,
	setDecisionLearningConfig,
} from "./decision-learning-config";
import {
	insertDecisionExposure,
	listDecisionInstrumentation,
	listDecisionInstrumentationSources,
} from "./decision-instrumentation";
import { advanceDecisionLabelScanCheckpoint } from "./decision-label-checkpoints";
import {
	beginDecisionLabelSweep,
	finishDecisionLabelSweep,
	listUnlabelledDecisionApprovals,
	listUnlabelledDecisionResponses,
} from "./decision-label-sweep";
import {
	getDecisionDeferralTime,
	getDecisionExposure,
	getDecisionLabelEvidence,
	insertDecisionOutcomeLabel,
	listDueDecisionLabels,
	listUnlabelledDecisionDeferrals,
	pruneDecisionInstrumentation,
} from "./decision-learning";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import type {
	DecisionExposureInput,
	DecisionSnapshot,
} from "@tedix/api-contract/schemas/decision-learning";

for (const store of ["d1", "postgres"] as const)
	describe(`decision learning ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		const t0 = "2026-11-20T10:00:00.000Z";
		const due = "2026-11-19T00:00:00.000Z";
		const t1 = "2026-11-20T11:00:00.000Z";
		const t2 = "2026-11-20T12:00:00.000Z";
		const laterAt = "2026-11-20T12:30:00.000Z";
		const t4 = "2026-11-20T13:00:00.000Z";
		const until = "2026-11-20T14:00:00.000Z";
		const expiry = "2026-12-20T00:00:00.000Z";
		const exposure = {
			organizationId: "org",
			actorId: "river",
			sessionId: "session",
			classId: "cls",
			snapshot: {} as DecisionSnapshot,
			context: {} as DecisionExposureInput,
			occurredAt: t0,
			expiresAt: expiry,
		};
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
			}
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", name: "Org", slug: "org" });
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi",
				organizationId: "org",
				name: "Tedi",
				slug: "tedi",
			});
			await db.insert(coreTable(db, organizationMembers)).values({
				id: "mem",
				organizationId: "org",
				userId: "river",
				descopeUserId: "river-descope",
				email: "river@example.com",
				status: "active",
			});
			await db.insert(coreTable(db, projects)).values({
				id: "proj",
				orgId: "org",
				key: "P",
				name: "Project",
				createdAt: t0,
			});
			await db.insert(coreTable(db, workInteractions)).values(
				["card", "other-card"].map((id) => ({
					id,
					orgId: "org",
					projectId: "proj",
					kind: "question" as const,
					status: "open" as const,
					subject: id,
					prompt: id,
					creatorType: "user" as const,
					creatorId: "river",
					targetType: "user" as const,
					targetId: "river",
					version: 1,
					createdAt: t0,
				})),
			);
			// The response trigger resolves the open request (version 1 -> 2).
			await db.insert(coreTable(db, workInteractionResponses)).values({
				id: "resp",
				orgId: "org",
				interactionId: "card",
				resolvedRequestVersion: 2,
				resolutionFence: "fence",
				responderType: "user",
				responderId: "river",
				body: "approve",
				responseKind: "answer",
				resolvesRequest: true,
				metadata: { decisionChoice: "approve" },
				respondedAt: t2,
			});
			await db.insert(coreTable(db, decisionExposures)).values([
				{
					...exposure,
					id: "exp",
					cardId: "card",
					// Matches the response's request version so the sweep pairs them.
					context: { sourceVersion: 1 } as DecisionExposureInput,
					occurredAt: t1,
				},
				{ ...exposure, id: "exp-approval", cardId: "approval:appr" },
			]);
			await db.insert(coreTable(db, tediApprovalRequests)).values({
				id: "appr",
				tediId: "tedi",
				orgId: "org",
				actionType: "review",
				description: "Review",
				payload: {},
				status: "approved",
				createdAt: t0,
				expiresAt: expiry,
				resolvedAt: t2,
				resolvedBy: "river",
			});
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("round-trips the tenant config without clobbering other metadata", async () => {
			await db
				.update(coreTable(db, organizations))
				.set({ metadata: { keep: true } as OrganizationMetadata })
				.where(sql`id = 'org'`);
			await setDecisionLearningConfig(
				db,
				"org",
				DecisionLearningConfigSchema.parse({ enabled: true }),
			);
			expect((await getDecisionLearningConfig(db, "org")).enabled).toBe(true);
			const [row] = await db
				.select({ metadata: coreTable(db, organizations).metadata })
				.from(coreTable(db, organizations))
				.where(sql`id = 'org'`);
			expect(row?.metadata).toMatchObject({
				keep: true,
				decisionLearning: { enabled: true },
			});
		});

		it("lists and inserts exposures and instrumentation rows", async () => {
			await insertDecisionExposure(db, {
				...exposure,
				id: "exp-2",
				cardId: "other-card",
				occurredAt: laterAt,
			});
			const input = {
				organizationId: "org",
				actorId: "river",
				cardIds: [
					"card",
					"approval:appr",
					...Array.from({ length: 120 }, (_, i) => `missing-${i}`),
				],
				mayReadApprovals: false,
			};
			const hidden = await listDecisionInstrumentationSources(db, input);
			expect(hidden.interactions.map((r) => r.id)).toEqual(["card"]);
			expect(hidden.approvals).toEqual([]);
			expect(
				(
					await listDecisionInstrumentationSources(db, {
						...input,
						mayReadApprovals: true,
					})
				).approvals.map((r) => r.id),
			).toEqual(["appr"]);
			expect(
				(
					await listDecisionInstrumentationSources(db, {
						...input,
						actorId: "peer",
					})
				).interactions,
			).toEqual([]);

			const listed = await listDecisionInstrumentation(db, {
				organizationId: "org",
				actorId: "river",
				now: t4,
				limit: 10,
			});
			expect(listed.exposures.map((row) => row.id).sort()).toEqual([
				"exp",
				"exp-2",
				"exp-approval",
			]);
			expect(
				await getDecisionExposure(db, {
					organizationId: "org",
					actorId: "river",
					id: "exp",
				}),
			).toMatchObject({ cardId: "card" });
		});

		it("sweeps labelled and unlabelled receipts through sequence/rowid ranges", async () => {
			const responseScan = await beginDecisionLabelSweep(db, "responses", t4);
			const unlabelled = await listUnlabelledDecisionResponses(
				db,
				t4,
				50,
				null,
				{
					afterRowid: 0,
					throughRowid: responseScan!.throughRowid,
				},
			);
			expect(unlabelled.map((row) => row.responseId)).toEqual(["resp"]);
			const approvalScan = await beginDecisionLabelSweep(db, "approvals", t4);
			const approvals = await listUnlabelledDecisionApprovals(
				db,
				t4,
				50,
				null,
				{
					afterRowid: 0,
					throughRowid: approvalScan!.throughRowid,
				},
			);
			expect(approvals.map((row) => row.receiptId)).toEqual(["appr"]);
			await finishDecisionLabelSweep(db, responseScan!, t4, 0, 50);
			expect(
				await insertDecisionOutcomeLabel(db, {
					id: "org:resp:immediate",
					organizationId: "org",
					actorId: "river",
					cardId: "card",
					classId: "cls",
					window: "immediate",
					outcome: {
						label: "unchanged_approval",
						evidenceSource: "canonical_receipt",
						reason: null,
						exposureId: "exp",
						receiptId: "resp",
						decidedAt: t2,
						laterToDecisionMs: null,
					},
					observedAt: t4,
					dueAt: due,
					expiresAt: expiry,
				}),
			).toBe(true);
			expect(
				await listUnlabelledDecisionResponses(db, t4, 50, null, {
					afterRowid: 0,
					throughRowid: responseScan!.throughRowid,
				}),
			).toEqual([]);
			const dueLabels = await listDueDecisionLabels(db, t4, "day_1");
			expect(dueLabels.map((row) => row.id)).toEqual(["org:resp:immediate"]);
		});

		it("reads deferral, evidence and follow-up signals across the dialect boundary", async () => {
			const events = coreTable(db, learningInteractionEvents);
			const insertEvent = async (
				clientEventId: string,
				metadata: typeof learningInteractionEvents.$inferInsert.metadata,
				occurredAt: string,
			) => {
				const [row] = await db
					.insert(events)
					.values({
						organizationId: "org",
						actorType: "user",
						actorId: "river",
						clientEventId,
						eventKind: "accepted",
						scopeKind: "personal",
						scopeId: "river",
						surface: "decision_deck",
						targetId: "card",
						metadata,
						occurredAt,
					})
					.returning({ id: events.id });
				return row!;
			};
			const defer = await insertEvent("defer", { decisionChoice: "later" }, t1);
			const signal = await insertEvent(
				"signal",
				{ serverObserved: true },
				laterAt,
			);
			await db.insert(coreTable(db, memoryFacts)).values({
				id: "lesson",
				organizationId: "org",
				content: "Lesson",
				factType: "decision",
				metadata: {
					learningFeed: {
						ownerUserId: "river",
						evidenceEventIds: [signal.id],
					},
				},
				createdAt: t4,
			});
			expect(
				await getDecisionDeferralTime(db, {
					organizationId: "org",
					actorId: "river",
					cardId: "card",
					before: t2,
				}),
			).toBe(t1);
			expect(
				(await listUnlabelledDecisionDeferrals(db, t4)).map(
					(row) => row.eventId,
				),
			).toEqual([defer.id]);
			const evidence = await getDecisionLabelEvidence(db, {
				organizationId: "org",
				actorId: "river",
				cardId: "card",
				receiptId: "resp",
				exposureId: "exp",
				decidedAt: t2,
				until,
			});
			expect(evidence.events.map((row) => row.id)).toEqual([signal.id]);
			expect(evidence.lessons.map((row) => row.id)).toEqual(["lesson"]);
			expect(evidence.work).toBeNull();
			expect(evidence.followUps).toEqual([]);
		});

		it("batches deck config, learning inputs, and inbox enrichment with tenant isolation", async () => {
			await recordDeckSweepReceipt(db, "org", {
				at: t4,
				mode: "enforce",
				recipients: 1,
				retired: 0,
				merged: 0,
				proposed: 0,
				ranked: 0,
				rankNotes: {},
				hidden: 0,
				wouldRetire: 0,
				errors: 0,
				removed: [],
				metrics: [],
			});
			expect(await getDecisionLearningAndSweep(db, "org")).toMatchObject({
				config: { enabled: true },
				sweepReceipt: { at: t4 },
			});
			expect(
				(await getDecisionLearningAndSweep(db, "other-org")).sweepReceipt,
			).toBeNull();

			// These batches must execute on both dialects; their row shapes are
			// covered by the learning-feedback and deck-sweep suites.
			await listDecisionLearningInputs(db, {
				organizationId: "org",
				personalScopeId: "river",
				historyLimit: 50,
				lessonTopicPrefix: "learning-feed:",
			});
			await listDeckSourceObjectivesAndWorkFacts(db, "org", ["missing-work"]);

			const enrich = (orgId: string) =>
				listWorkInteractionInboxEnrichment(db, {
					orgId,
					personId: "river",
					requests: [
						{
							id: "card",
							version: 1,
							targetType: "user",
							targetId: "river",
							workItemId: null,
							creatorType: "tedi",
							creatorId: "tedi",
							creatorSessionId: null,
						},
					],
					shortIds: [],
				});
			expect((await enrich("org")).tedis.map((t) => t.id)).toEqual(["tedi"]);
			expect((await enrich("other-org")).tedis).toEqual([]);
		});

		it("prunes expired instrumentation", async () => {
			await pruneDecisionInstrumentation(db, "2027-01-01T00:00:00.000Z");
			expect(
				await getDecisionExposure(db, {
					organizationId: "org",
					actorId: "river",
					id: "exp",
				}),
			).toBeNull();
			expect(
				await listDueDecisionLabels(db, "2027-01-01T00:00:00.000Z", "day_1"),
			).toEqual([]);
			await advanceDecisionLabelScanCheckpoint(
				db,
				"responses:sweep",
				null,
				"{}",
			);
		});

		it("filters live exposures by card and class before taking the newest rows", async () => {
			const actorId = "filter-reader";
			const matching = { ...exposure, actorId, cardId: "card", occurredAt: t2 };
			await db.insert(coreTable(db, decisionExposures)).values([
				{ ...matching, id: "tie-b" },
				{ ...matching, id: "older", occurredAt: t1 },
				{ ...matching, id: "tie-a" },
				{
					...matching,
					id: "wrong-card",
					cardId: "other-card",
					occurredAt: laterAt,
				},
				{
					...matching,
					id: "wrong-class",
					classId: "other-class",
					occurredAt: laterAt,
				},
				{ ...matching, id: "expired", expiresAt: t4, occurredAt: laterAt },
			]);
			const input = {
				organizationId: "org",
				actorId,
				cardId: "card",
				classId: "cls",
				now: t4,
			};
			const ids = async (limit: number) =>
				(
					await listDecisionInstrumentation(db, { ...input, limit })
				).exposures.map((row) => row.id);
			expect(await ids(10)).toEqual(["tie-a", "tie-b", "older"]);
			expect(await ids(1)).toEqual(["tie-a"]);
		});
	});
