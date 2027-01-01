/**
 * Reads behind the weekly "what credits paid for" view. Totals come from the
 * credit ledger; runs come from each model call's settled charge.
 */

import { and, eq, gt, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { anyIds } from "../../core-store/pg-sql";
import {
	billingCreditConsumptions,
	billingUsageCharges as charge,
	billingUsageReservations as reservation,
} from "../../schema-pg/tables/billing";
import { kernelRuntimeRuns } from "../../schema-pg/tables/kernel";
import { providerExecutionAttempts as execution } from "../../schema-pg/tables/routing";
import { skillRuns } from "../../schema-pg/tables/skills";
import { tediArtifacts, tediRuntimeEvents } from "../../schema-pg/tables/tedis";
import { projects, workAttempts, workItems } from "../../schema-pg/tables/work";
import { workspaceOutputIndex } from "../../schema-pg/tables/workspaces";

type Window = { organizationId: string; from: string; to: string };

const sumCredits = (column: SQL | typeof charge.credits) =>
	sql<number>`sum(${column})`.mapWith(Number);

/** Ledger credits per person and tedi; `userId` limits it to one member. */
export async function listWeeklyCredits(
	db: DbQueryClient,
	input: Window & { userId?: string },
) {
	const row = billingCreditConsumptions;
	return db
		.select({
			userId: row.userId,
			tediId: row.tediId,
			credits: sql<number>`sum(${row.credits})`
				.mapWith(Number)
				.as("week_credits"),
		})
		.from(row)
		.where(
			and(
				eq(row.organizationId, input.organizationId),
				// Narrows to the organization's billing periods that touch the week.
				gt(row.periodEnd, input.from),
				lt(row.periodStart, input.to),
				gte(row.createdAt, input.from),
				lt(row.createdAt, input.to),
				input.userId ? eq(row.userId, input.userId) : undefined,
			),
		)
		.groupBy(row.userId, row.tediId);
}

/**
 * Charged model calls of the week, summed per run. The person and Work Item
 * come from the call's admission record, matched by its reservation.
 */
export async function listWeeklyRunCharges(
	db: DbQueryClient,
	input: Window & { userId?: string; admittedFrom: string },
) {
	const admitted = db
		.select({
			reservationId: execution.billingReservationId,
			userId: sql<string | null>`max(${execution.userId})`.as("admitted_user"),
			workItemId: sql<string | null>`max(${execution.workItemId})`.as(
				"admitted_work_item",
			),
		})
		.from(execution)
		.where(
			and(
				eq(execution.organizationId, input.organizationId),
				gte(execution.authorizedAt, input.admittedFrom),
				lt(execution.authorizedAt, input.to),
			),
		)
		.groupBy(execution.billingReservationId)
		.as("admitted");
	const runId = sql<
		string | null
	>`COALESCE(${reservation.runId}, ${charge.metadata} #>> '{runId}'::text[])`;
	const userId = sql<
		string | null
	>`COALESCE(${admitted.userId}, ${reservation.userId})`;
	const workItemId = sql<
		string | null
	>`COALESCE(${admitted.workItemId}, ${charge.metadata} #>> '{workItemId}'::text[])`;
	const workspaceId = sql<
		string | null
	>`COALESCE(${reservation.metadata} ->> 'workspaceId', ${charge.metadata} #>> '{reservation,workspaceId}'::text[])`;
	return (
		db
			.select({
				runId: runId.as("week_run_id"),
				userId: userId.as("week_user_id"),
				tediId: charge.tediId,
				workItemId: workItemId.as("week_work_item_id"),
				workspaceId: workspaceId.as("week_workspace_id"),
				credits: sumCredits(charge.credits).as("run_credits"),
			})
			.from(charge)
			.leftJoin(reservation, eq(reservation.id, charge.reservationId))
			.leftJoin(
				admitted,
				eq(
					admitted.reservationId,
					sql`COALESCE(${charge.reservationId}, ${charge.metadata} #>> '{walletHoldId}'::text[])`,
				),
			)
			.where(
				and(
					eq(charge.organizationId, input.organizationId),
					gte(charge.occurredAt, input.from),
					lt(charge.occurredAt, input.to),
					gt(charge.credits, 0),
					input.userId ? sql`${userId} = ${input.userId}` : undefined,
				),
			)
			// Output positions: the expressions above carry bound parameters.
			.groupBy(sql`1, 2, 3, 4, 5`)
	);
}

/** Every recorded outcome of `runIds`, from whichever runtime ran each one. */
export async function listRunOutcomeRecords(
	db: DbQueryClient,
	organizationId: string,
	runIds: readonly string[],
) {
	if (!runIds.length) return { attempts: [], home: [], skills: [], tedi: [] };
	const [attempts, home, skills, tedi] = await Promise.all([
		db
			.select({
				id: workAttempts.id,
				runId: workAttempts.runId,
				workItemId: workAttempts.workItemId,
				outcome: workAttempts.outcome,
				runtimeState: workAttempts.runtimeState,
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, organizationId),
					anyIds(workAttempts.runId, runIds),
				),
			),
		db
			.select({
				runId: kernelRuntimeRuns.id,
				status: kernelRuntimeRuns.status,
				workItemId: kernelRuntimeRuns.workItemId,
			})
			.from(kernelRuntimeRuns)
			.where(
				and(
					eq(kernelRuntimeRuns.organizationId, organizationId),
					anyIds(kernelRuntimeRuns.id, runIds),
				),
			),
		db
			.select({ runId: skillRuns.id, status: skillRuns.status })
			.from(skillRuns)
			.where(
				and(
					eq(skillRuns.organizationId, organizationId),
					anyIds(skillRuns.id, runIds),
				),
			),
		db
			.selectDistinct({
				runId: tediRuntimeEvents.runId,
				kind: tediRuntimeEvents.kind,
				messageId: tediRuntimeEvents.messageId,
			})
			.from(tediRuntimeEvents)
			.where(
				and(
					eq(tediRuntimeEvents.organizationId, organizationId),
					anyIds(tediRuntimeEvents.runId, runIds),
					inArray(tediRuntimeEvents.kind, [
						"run.completed",
						"run.failed",
						"run.canceled",
						"message.completed",
					]),
				),
			),
	]);
	return { attempts, home, skills, tedi };
}

/** Replies the Home agent wrote for `runIds`. */
export async function listHomeReplyRunIds(
	db: DbQueryClient,
	organizationId: string,
	runIds: readonly string[],
) {
	if (!runIds.length) return [];
	const rows = await db
		.select({ runId: kernelRuntimeRuns.id })
		.from(kernelRuntimeRuns)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, organizationId),
				anyIds(kernelRuntimeRuns.id, runIds),
				sql`${kernelRuntimeRuns.outputMessageId} IS NOT NULL`,
			),
		);
	return rows.map((row) => row.runId);
}

/** Work Items, their projects, and files that the week's runs produced. */
export async function listWeeklyRunResults(
	db: DbQueryClient,
	input: Window & {
		runIds: readonly string[];
		workItemIds: readonly string[];
	},
) {
	const [items, artifacts, outputs] = await Promise.all([
		input.workItemIds.length
			? db
					.select({
						id: workItems.id,
						title: workItems.title,
						disposition: workItems.disposition,
						completedAt: workItems.completedAt,
						projectId: workItems.projectId,
						projectName: projects.name,
					})
					.from(workItems)
					.leftJoin(
						projects,
						and(
							eq(projects.id, workItems.projectId),
							eq(projects.orgId, workItems.orgId),
						),
					)
					.where(
						and(
							eq(workItems.orgId, input.organizationId),
							anyIds(workItems.id, input.workItemIds),
						),
					)
			: [],
		input.runIds.length
			? db
					.select({
						id: tediArtifacts.id,
						title: tediArtifacts.name,
						tediId: tediArtifacts.tediId,
						runId: tediArtifacts.runId,
					})
					.from(tediArtifacts)
					.where(
						and(
							eq(tediArtifacts.organizationId, input.organizationId),
							anyIds(tediArtifacts.runId, input.runIds),
						),
					)
			: [],
		input.runIds.length
			? db
					.select({
						id: workspaceOutputIndex.outputId,
						title: workspaceOutputIndex.title,
						runId: workspaceOutputIndex.skillRunId,
					})
					.from(workspaceOutputIndex)
					.where(
						and(
							eq(workspaceOutputIndex.organizationId, input.organizationId),
							eq(workspaceOutputIndex.isCurrent, 1),
							anyIds(workspaceOutputIndex.skillRunId, input.runIds),
						),
					)
			: [],
	]);
	return { items, artifacts, outputs };
}
