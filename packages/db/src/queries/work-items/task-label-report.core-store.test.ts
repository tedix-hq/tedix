import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { tedis } from "../../schema/tedis";
import { workAdmissions } from "../../schema/work-factory";
import { workAttemptOutcomes, workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { createMigratedStore } from "../../test/migrated-stores";
import { buildAttemptOutcomeInsert } from "./attempt-outcome-insert";
import { summarizeRoutingOutcomes } from "./routing-outcome-summaries";
import { summarizeTaskLabels } from "./task-label-report";

const now = "2026-11-28T00:00:00.000Z";

for (const store of ["d1", "postgres"] as const)
	describe(`task label report on ${store}`, () => {
		let fixture: Awaited<ReturnType<typeof createMigratedStore>>;
		let db: DbClient;
		beforeAll(async () => {
			fixture = await createMigratedStore(store);
			db = fixture.db;
		}, 120000);
		afterAll(() => fixture?.close());

		it("reads realized labels from new and historical settled outcomes", async () => {
			const orgId = "task-label-org";
			const workItemId = "task-label-work";
			const observed = {
				difficulty: "mechanical",
				area: "api",
				size: "small",
			} as const;
			const prediction = {
				difficulty: "hard",
				area: "api",
				size: "large",
			} as const;
			await db
				.insert(coreTable(db, organizations))
				.values({ id: orgId, name: orgId, slug: orgId });
			await db.insert(coreTable(db, tedis)).values({
				id: "task-label-worker",
				organizationId: orgId,
				name: "Worker",
				slug: "worker",
			});
			const expiresAt = "2099-01-01T00:00:00.000Z";
			await db.insert(coreTable(db, workItems)).values({
				id: workItemId,
				orgId,
				title: "Work",
				disposition: "accepted",
				createdAt: now,
				workClass: "maintenance",
				admissionSpecRevision: "task-label-spec",
			});
			for (const attemptNumber of [1, 2]) {
				const attemptId = `task-label-attempt-${attemptNumber}`;
				const admissionId = `task-label-admission-${attemptNumber}`;
				const identity = {
					orgId,
					workItemId,
					executorType: "tedi",
					executorId: "task-label-worker",
					expiresAt,
				} as const;
				await db.insert(coreTable(db, workAdmissions)).values({
					...identity,
					id: admissionId,
					workItemVersion: 1,
					admissionSpecRevision: "task-label-spec",
					decision: "admitted",
					decidedAt: now,
					createdAt: now,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					...identity,
					id: attemptId,
					admissionId,
					attemptNumber,
					runtimeState: "finished",
					outcome: "succeeded",
					startedAt: now,
					heartbeatAt: now,
					finishedAt: now,
					metadata: {
						routing: { clef: { features: prediction } },
						runnerChanges: { area: "api", areaCount: 1, filesChanged: 1 },
						runnerMetrics: { tokensOut: 200 },
					},
				});
				await buildAttemptOutcomeInsert(db, {
					attemptId,
					orgId,
					workItemId,
					version: 1,
					runtimeState: "finished",
					outcome: "succeeded",
					finishedAt: now,
				});
				const outcomes = coreTable(db, workAttemptOutcomes);
				const [persisted] = await db
					.select({ metadata: outcomes.metadata })
					.from(outcomes)
					.where(eq(outcomes.attemptId, attemptId));
				expect(persisted?.metadata.realizedTaskFeatures).toEqual({
					...observed,
					effort: "small",
				});
				// The second outcome looks like a row settled before realized
				// labels were stored, so the report must derive them.
				if (attemptNumber === 2)
					await db
						.update(outcomes)
						.set({ metadata: { routing: { clef: { features: prediction } } } })
						.where(eq(outcomes.attemptId, attemptId));
			}
			const { groups } = await summarizeTaskLabels(db, {
				orgId,
				now: Date.parse(now),
			});
			const effort = groups.filter((group) => group.dimension === "effort");
			expect(effort).toHaveLength(2);
			expect(effort).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						workClass: "maintenance",
						compared: 1,
						matched: 0,
					}),
					expect.objectContaining({ workClass: null, compared: 1, matched: 0 }),
				]),
			);
			expect(
				await summarizeRoutingOutcomes(db, {
					orgId,
					since: now,
					until: now,
					features: observed,
				}),
			).toMatchObject([{ attempts: 2, successes: 2 }]);
		});
	});
