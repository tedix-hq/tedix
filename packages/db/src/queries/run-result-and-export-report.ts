import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import {
	osGadgetExecutions as executions,
	osGadgetRevisions as revisions,
	skillRuns,
} from "../schema-pg/core";

/** Platform-report input. The report caller checks operator organization and Attempt. */
export function readStoredRunResultsForReport(
	db: DbQueryClient,
	after: string | undefined,
	deadline: number,
) {
	return withinStatementBudget(
		db,
		db
			.select({ id: skillRuns.id, result: skillRuns.result })
			.from(skillRuns)
			.where(
				and(
					isNotNull(skillRuns.result),
					after ? gt(skillRuns.id, after) : undefined,
				),
			)
			.orderBy(asc(skillRuns.id))
			.limit(50),
		deadline - Date.now(),
	);
}

/** Resolve the immutable revision pinned by each completed, run-backed execution. */
export function readDeclaredExportCandidatesForReport(
	db: DbQueryClient,
	after: string | undefined,
	deadline: number,
) {
	return withinStatementBudget(
		db,
		db
			.select({
				id: executions.id,
				organizationId: executions.organizationId,
				runId: executions.runId,
				manifest: revisions.manifest,
			})
			.from(executions)
			.leftJoin(
				revisions,
				and(
					eq(revisions.id, executions.revisionId),
					eq(revisions.organizationId, executions.organizationId),
					eq(revisions.gadgetId, executions.gadgetId),
				),
			)
			.where(
				and(
					eq(executions.status, "completed"),
					isNotNull(executions.runId),
					isNotNull(executions.revisionId),
					after ? gt(executions.id, after) : undefined,
				),
			)
			.orderBy(asc(executions.id))
			.limit(10),
		deadline - Date.now(),
	);
}
