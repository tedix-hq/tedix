import { buildDecisionLearningHistoryStatement } from "./learning-interactions";
import { buildApprovedAgentLessonsStatement } from "./memory-graph/agent-lesson-statements";
import { filterApprovedAgentLessons } from "./memory-graph/agent-lessons";
import { eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { jsonWrite } from "../core-store/dialect";
import {
	DecisionLearningConfigSchema,
	type DecisionLearningConfig,
} from "@tedix/api-contract/schemas/decision-learning";
import {
	DeckSweepReceiptSchema,
	type DeckSweepReceipt,
} from "@tedix/api-contract/schemas/deck-pipeline";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema/organizations";

export async function getDecisionLearningConfig(
	db: DbQueryClient,
	organizationId: string,
) {
	return (await getDecisionLearningAndSweep(db, organizationId)).config;
}

/** Read decision-learning config and the latest deck sweep receipt in one org metadata read. */
export async function getDecisionLearningAndSweep(
	db: DbQueryClient,
	organizationId: string,
): Promise<{
	config: DecisionLearningConfig;
	sweepReceipt: DeckSweepReceipt | null;
}> {
	const orgs = coreTable(db, organizations);
	const [row] = await db
		.select({ metadata: orgs.metadata })
		.from(orgs)
		.where(eq(orgs.id, organizationId))
		.limit(1);
	const config = DecisionLearningConfigSchema.parse(
		row?.metadata?.decisionLearning ?? {},
	);
	const rawReceipt = (
		row?.metadata as Record<string, unknown> | null | undefined
	)?.deckSweep;
	const parsedReceipt = rawReceipt
		? DeckSweepReceiptSchema.safeParse(
				typeof rawReceipt === "string" ? JSON.parse(rawReceipt) : rawReceipt,
			)
		: null;
	return {
		config,
		sweepReceipt: parsedReceipt?.success ? parsedReceipt.data : null,
	};
}

/** Read learning history and approved lessons in one database batch. */
export async function listDecisionLearningInputs(
	db: DbQueryClient,
	input: {
		organizationId: string;
		personalScopeId: string | null;
		historyLimit: number;
		lessonTopicPrefix: string;
		personalOnly?: boolean;
		lessonLimit?: number;
	},
) {
	const [events, lessonRows] = await db.batch([
		buildDecisionLearningHistoryStatement(db, {
			organizationId: input.organizationId,
			personalScopeId: input.personalScopeId,
			limit: input.historyLimit,
		}),
		buildApprovedAgentLessonsStatement(
			db,
			{ organizationId: input.organizationId },
			input.lessonTopicPrefix,
			{
				viewerUserId: input.personalScopeId,
				personalOnly: input.personalOnly,
				limit: input.lessonLimit ?? 50,
			},
		),
	]);
	const lessons = await filterApprovedAgentLessons(
		db,
		{ organizationId: input.organizationId },
		lessonRows,
	);
	return { events, lessons };
}
export async function setDecisionLearningConfig(
	db: DbQueryClient,
	organizationId: string,
	config: DecisionLearningConfig,
) {
	const parsed = DecisionLearningConfigSchema.parse(config);
	const orgs = coreTable(db, organizations);
	await db
		.update(orgs)
		.set({
			metadata: jsonWrite(db, orgs.metadata, ["decisionLearning"], parsed),
		})
		.where(eq(orgs.id, organizationId));
	return parsed;
}
