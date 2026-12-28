import { buildDecisionLearningHistoryStatement } from "./learning-interactions";
import { buildApprovedAgentLessonsStatement } from "./memory-graph/agent-lesson-statements";
import { filterApprovedAgentLessons } from "./memory-graph/agent-lessons";
import { eq, sql } from "drizzle-orm";
import {
	DecisionLearningConfigSchema,
	type DecisionLearningConfig,
} from "@tedix/api-contract/schemas/decision-learning";
import {
	DelegatedApprovalsPolicySchema,
	type DelegatedApprovalsPolicy,
} from "@tedix/api-contract/schemas/delegated-approvals";
import {
	DeckSweepReceiptSchema,
	type DeckSweepReceipt,
} from "@tedix/api-contract/schemas/deck-pipeline";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";

export async function getDecisionLearningConfig(
	db: DbQueryClient,
	organizationId: string,
) {
	return (await getDecisionLearningAndSweep(db, organizationId)).config;
}

/** Read every org setting the Deck needs in one metadata read. */
export async function getDecisionLearningAndSweep(
	db: DbQueryClient,
	organizationId: string,
): Promise<{
	config: DecisionLearningConfig;
	sweepReceipt: DeckSweepReceipt | null;
	delegatedApprovals: DelegatedApprovalsPolicy | null;
}> {
	const [row] = await db
		.select({
			config: sql<unknown>`${organizations.metadata} -> 'decisionLearning'`,
			receipt: sql<unknown>`${organizations.metadata} -> 'deckSweep'`,
			delegatedApprovals: sql<unknown>`${organizations.metadata} -> 'delegatedApprovals'`,
		})
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	const config = DecisionLearningConfigSchema.parse(row?.config ?? {});
	const rawReceipt = row?.receipt;
	const parsedReceipt = rawReceipt
		? DeckSweepReceiptSchema.safeParse(
				typeof rawReceipt === "string" ? JSON.parse(rawReceipt) : rawReceipt,
			)
		: null;
	return {
		config,
		sweepReceipt: parsedReceipt?.success ? parsedReceipt.data : null,
		delegatedApprovals:
			DelegatedApprovalsPolicySchema.safeParse(row?.delegatedApprovals).data ??
			null,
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
	await db
		.update(organizations)
		.set({
			metadata: sql`jsonb_set(coalesce(${organizations.metadata}, '{}'::jsonb), '{decisionLearning}', ${sql.param(parsed, organizations.metadata)}::jsonb)`,
		})
		.where(eq(organizations.id, organizationId));
	return parsed;
}
