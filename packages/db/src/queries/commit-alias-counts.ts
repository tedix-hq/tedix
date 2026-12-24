import {
	and,
	eq,
	exists,
	gt,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { observerFlag } from "./repository-observer";
import { pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { externalAgentAttributions as partitionAttributions } from "../schema/external-agent-identity";
import {
	externalAgentAttributions,
	externalAgentReviewEvidence,
	gitCommitAliases,
	kernelRequests,
	learningInteractionEvents,
	workAttempts,
	workInteractionCardRevisions,
	workInteractions,
	workItemComments,
	workItems,
} from "../schema-pg/core";

/** The jsonb documents read back as JSON text. */
function sources(db: DbQueryClient) {
	const text = (column: SQLWrapper) => sql<string | null>`${column}::text`;
	const object = (pairs: SQL) =>
		sql<string | null>`jsonb_build_object(${pairs})::text`;
	return {
		"work_attempts.metadata": {
			table: workAttempts,
			value: text(workAttempts.metadata),
			state: sql<string | null>`${workAttempts.runtimeState}`,
			eligible: sql<number>`1`,
		},
		"work_items.metadata": {
			table: workItems,
			value: text(workItems.metadata),
			state: sql<string | null>`${workItems.disposition}`,
			eligible: sql<number>`${observerFlag(db, workItems)} = 1`,
		},
		"kernel_requests.snapshot": {
			table: kernelRequests,
			value: text(kernelRequests.snapshot),
			state: sql<string | null>`NULL`,
			eligible: sql<number>`1`,
		},
		"external_agent_attributions.target_id": {
			table: externalAgentAttributions,
			value: object(sql`'targetId', ${externalAgentAttributions.targetId}`),
			state: sql<string | null>`NULL`,
			eligible: sql<number>`${externalAgentAttributions.targetType} = 'commit'`,
		},
		external_agent_review_evidence: {
			table: externalAgentReviewEvidence,
			value: object(
				sql`'targetId', ${externalAgentReviewEvidence.targetId}, 'repositoryVersion', ${externalAgentReviewEvidence.repositoryVersion}`,
			),
			state: sql<string | null>`NULL`,
			eligible: sql<number>`1`,
		},
		"learning_interaction_events.metadata": {
			table: learningInteractionEvents,
			value: text(learningInteractionEvents.metadata),
			state: sql<string | null>`NULL`,
			eligible: sql<number>`1`,
		},
		"work_interactions.metadata": {
			table: workInteractions,
			value: text(workInteractions.metadata),
			state: sql<string | null>`${workInteractions.status}`,
			eligible: sql<number>`1`,
		},
		"work_item_comments.metadata": {
			table: workItemComments,
			value: text(workItemComments.metadata),
			state: sql<string | null>`NULL`,
			eligible: sql<number>`1`,
		},
		"work_interaction_card_revisions.proposal": {
			table: workInteractionCardRevisions,
			value: text(workInteractionCardRevisions.proposal),
			state: sql<string | null>`NULL`,
			eligible: sql<number>`1`,
		},
	} as const;
}
export type CountLocation = keyof ReturnType<typeof sources>;

export function hasCommitAliases(db: DbQueryClient, repository: string) {
	return db
		.select({ present: sql<number>`1`.as("present") })
		.from(gitCommitAliases)
		.where(eq(gitCommitAliases.repository, repository))
		.limit(1);
}

export function readCommitAliasCountPage(
	db: DbQueryClient,
	location: CountLocation,
	after: string,
) {
	const source = sources(db)[location];
	// Filter after paging so sparse locations cannot turn a page into a table scan.
	return db
		.select({
			id: source.table.id,
			value: source.value.as("value"),
			state: source.state.as("state"),
			eligible: source.eligible.as("eligible"),
		})
		.from(source.table)
		.where(gt(source.table.id, after))
		.orderBy(source.table.id)
		.limit(200);
}

/** The same page of commit attributions that retention moved to a D1 log partition. */
export async function readPartitionCommitAliasCountPage(
	partition: DbQueryClient,
	after: string,
) {
	const page = partition
		.select({
			id: partitionAttributions.id,
			value: sql<
				string | null
			>`json_object('targetId', ${partitionAttributions.targetId})`.as("value"),
			state: sql<string | null>`NULL`.as("state"),
			eligible: sql<number>`${partitionAttributions.targetType} = 'commit'`.as(
				"eligible",
			),
		})
		.from(partitionAttributions)
		.where(gt(partitionAttributions.id, after))
		.orderBy(partitionAttributions.id)
		.limit(200);
	await partition.all(sql`EXPLAIN QUERY PLAN ${page.getSQL()}`);
	return await page;
}

export function findStoredOldCommits(
	db: DbQueryClient,
	repository: string,
	candidates: string[],
	shortIds: boolean,
) {
	const candidate = sql<string>`candidate.value`;
	// EXISTS counts an ambiguous short prefix once without resolving it to a new id.
	const match = db
		.select({ present: sql<number>`1` })
		.from(gitCommitAliases)
		.where(
			and(
				eq(gitCommitAliases.repository, repository),
				shortIds
					? sql`${gitCommitAliases.oldSha} >= ${candidate} AND ${gitCommitAliases.oldSha} < ${candidate} || 'g'`
					: eq(gitCommitAliases.oldSha, candidate),
			),
		);
	return db
		.select({ sha: candidate.as("sha") })
		.from(sql`unnest(${pgTextArray(candidates)}::text[]) AS candidate(value)`)
		.where(exists(match))
		.limit(200);
}
