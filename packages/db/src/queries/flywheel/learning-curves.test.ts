import { expect, it, onTestFinished } from "vite-plus/test";
import { organizations } from "../../schema-pg/tables/access";
import { memoryEdges, memoryFacts } from "../../schema-pg/tables/memory";
import { tediRationaleRecords, tedis } from "../../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getFactLifecycle } from "./fact-lifecycle";
import { getMemoryHealthExtended } from "../memory-graph/health";
import { getTaskTypeLearningCurves } from "./learning-curves";
import { getBrainProducerQuality } from "./producer-quality";

it("keeps a failed episode and its proven recovery linked to the cited fact", async () => {
	const { db, pg, close } = await createMigratedPostgres();
	onTestFinished(close);
	const access = { orgId: "example-org", tediId: "example-tedi" };
	await pg
		.insert(organizations)
		.values({ id: access.orgId, name: "Example", slug: "example" });
	await pg.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: access.tediId,
		organizationId: access.orgId,
		name: "Example",
		slug: "example",
	});
	const started = Date.now() - 60_000;
	await pg.insert(memoryFacts).values({
		id: "fact",
		organizationId: access.orgId,
		factType: "technical",
		content: "Review the dependency",
		createdAt: new Date(started).toISOString(),
		confidence: 0.75,
		metadata: { producer: "reviewer" },
	});
	const episode = {
		...access,
		action: "Review",
		rationale: "Checked the dependency",
		workItemId: "work",
		evidence: { taskType: "review", factId: "fact" },
		toolCallRefs: ["call"],
	};
	await pg.insert(tediRationaleRecords).values([
		{
			...episode,
			id: "first",
			outcomeStatus: "failure",
			createdAt: new Date(started).toISOString(),
		},
		{
			...episode,
			id: "second",
			outcomeStatus: "success",
			proofRef: { kind: "run", ref: "proof" },
			createdAt: new Date(started + 1000).toISOString(),
		},
	]);
	const curves = await getTaskTypeLearningCurves(db, access, {
		minEpisodes: 2,
	});
	expect(curves.curves).toMatchObject([
		{
			taskType: "review",
			cohort: "operator",
			totalEpisodes: 2,
			direction: "improved",
			baseline: { successRate: 0, averageSteps: 1 },
			recent: { successRate: 1, averageSteps: 1 },
		},
	]);
	const quality = await getBrainProducerQuality(db, access);
	expect(quality.producers).toMatchObject([
		{ producer: "reviewer", factsLearned: 1, citedFacts: 1 },
	]);
	await pg.insert(memoryFacts).values(
		[
			{ id: "gold", confidence: 0.95, accessCount: 6 },
			{ id: "high", confidence: 0.85 },
			{ id: "gap", confidence: 0.45, factType: "gap" as const },
			{ id: "old", confidence: 0.9, archivedAt: "2026-01-01T00:00:00.000Z" },
		].map((fact) => ({
			organizationId: access.orgId,
			factType: "opinion" as const,
			content: fact.id,
			createdAt: "2026-01-01T00:00:00.000Z",
			...fact,
		})),
	);
	await pg.insert(memoryEdges).values([
		{
			id: "e1",
			sourceFactId: "gold",
			targetFactId: "high",
			relationType: "contradicts",
		},
		{
			id: "e2",
			sourceFactId: "gold",
			targetFactId: "gap",
			relationType: "related_to",
		},
	]);
	const lifecycle = await getFactLifecycle(db, access.orgId);
	expect(lifecycle.histogram).toEqual([
		{ bucket: "40-50%", cnt: 1 },
		{ bucket: "70-80%", cnt: 1 },
		{ bucket: "80-90%", cnt: 1 },
		{ bucket: "90-100%", cnt: 1 },
	]);
	expect(lifecycle.tiers).toEqual([
		{ tier: "active_low", cnt: 1, avgConf: 0.45 },
		{ tier: "active_high", cnt: 2, avgConf: 0.8 },
		{ tier: "gold", cnt: 1, avgConf: 0.95 },
	]);
	expect(
		await getMemoryHealthExtended(db, { organizationId: access.orgId }),
	).toMatchObject({
		totalFacts: 5,
		activeFacts: 4,
		archivedFacts: 1,
		totalGaps: 1,
		totalOpinions: 2,
		totalEdges: 2,
		avgConfidence: 0.75,
		orphanRatio: 0.75,
		staleFacts: 3,
		contradictions: 1,
	});
});

it("counts faster runs as improvement only when runs still succeed", async () => {
	const { db, pg, close } = await createMigratedPostgres();
	onTestFinished(close);
	const access = { orgId: "example-org", tediId: "example-tedi" };
	await pg
		.insert(organizations)
		.values({ id: access.orgId, name: "Example", slug: "example" });
	await pg.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: access.tediId,
		organizationId: access.orgId,
		name: "Example",
		slug: "example",
	});

	const started = Date.now() - 60_000;
	await pg.insert(tediRationaleRecords).values(
		(["failure", "success"] as const).flatMap((outcomeStatus) =>
			[3000, 3000, 1000, 1000].map((duration, index) => {
				const id = `${outcomeStatus}-${index}`;
				const createdAt = started + index * 5000;
				return {
					...access,
					id,
					action: "Review",
					rationale: "Checked the dependency",
					workItemId: "work",
					evidence: { taskType: outcomeStatus },
					outcomeStatus,
					proofRef:
						outcomeStatus === "success"
							? { kind: "run" as const, ref: id }
							: null,
					createdAt: new Date(createdAt).toISOString(),
					completedAt: new Date(createdAt + duration).toISOString(),
					toolCallRefs: ["call"],
				};
			}),
		),
	);

	const { curves } = await getTaskTypeLearningCurves(db, access);
	expect(curves).toMatchObject([
		{
			taskType: "failure",
			direction: "flat",
			baseline: { successRate: 0, averageDurationMs: 3000 },
			recent: { successRate: 0, averageDurationMs: 1000 },
		},
		{
			taskType: "success",
			direction: "improved",
			baseline: { successRate: 1, averageDurationMs: 3000 },
			recent: { successRate: 1, averageDurationMs: 1000 },
		},
	]);
});
