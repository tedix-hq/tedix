import { expect, it, onTestFinished } from "vite-plus/test";
import {
	memoryFacts,
	organizations,
	tediRationaleRecords,
	tedis,
} from "../../schema-pg/core";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	getFactConfidenceHistogram,
	getFactTierDistribution,
} from "./fact-lifecycle";
import { getTaskTypeLearningCurves } from "./learning-curves";
import { getLearningReplayValidation } from "./learning-replay";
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
			baseline: { successRate: 0, averageSteps: 1 },
			recent: { successRate: 1, averageSteps: 1 },
		},
	]);
	const replay = await getLearningReplayValidation(db, access);
	expect(replay.transitions).toMatchObject([
		{
			failureDecisionId: "first",
			successDecisionId: "second",
			sharedEvidenceCount: 1,
		},
	]);
	const quality = await getBrainProducerQuality(db, access);
	expect(quality.producers).toMatchObject([
		{ producer: "reviewer", factsLearned: 1, citedFacts: 1 },
	]);
	expect(await getFactTierDistribution(db, access.orgId)).toMatchObject([
		{ tier: "active_high", cnt: 1 },
	]);
	expect(await getFactConfidenceHistogram(db, access.orgId)).toMatchObject([
		{ bucket: "70-80%", cnt: 1 },
	]);
});
