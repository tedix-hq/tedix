import { inArray, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	coreStore,
	indexedIdPredicates,
	jsonType,
} from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { billingUsageQuarantines } from "../schema/billing-usage";
import { skillRunArtifacts, skillRuns } from "../schema/cognitive";
import {
	externalAgentAttributions,
	externalAgentReviewEvidence,
} from "../schema/external-agent-identity";
import { platformCronExecutions } from "../schema/platform-cron-executions";
import { providerExecutionAttempts } from "../schema/provider-executions";
import {
	siteReconciliationFindings,
	siteReconciliationRuns,
} from "../schema/site-reconciliation";
import { tediCallCosts } from "../schema/tedi-usage";
import { workflowRunLedger } from "../schema/workflow-runs";
import {
	type D1RetentionPolicyCutoff,
	retentionExpiredPredicate,
} from "./d1-retention";
import {
	D1_RETENTION_PAGE_ROWS,
	type D1RetentionTableSpec,
} from "./d1-retention-tables";
import { movableArtifactIds } from "./d1-retention-artifact-pins";
import { d1RetentionRowId } from "./d1-retention-copy";
import { D1RetentionRow, rowFingerprint } from "./d1-retention-rows";

/** An artifact row's run must be finished and not queued for a restart. */
function artifactRunIsTerminal(): SQL {
	return sql`EXISTS (
		SELECT 1 FROM ${skillRuns}
		WHERE ${skillRuns.id} = ${skillRunArtifacts.runId}
		AND ${skillRuns.status} IN ('completed', 'failed', 'canceled')
		AND ${skillRuns.completedAt} IS NOT NULL
		AND ${skillRuns.restartRequestedAt} IS NULL
	)`;
}

/**
 * Work-bound and reviewable receipts stay in core. Existing reviews use
 * the (organization, execution) unique index to keep their source pinned.
 */
function attributionIsMovable(db: DbQueryClient): SQL {
	return sql`${externalAgentAttributions.targetType} = 'mcp_execution'
		AND ${externalAgentAttributions.workItemId} IS NULL
		AND ${jsonType(db, externalAgentAttributions.metadata, ["reputationContext"])} IS NULL
		AND NOT EXISTS (
		SELECT 1 FROM ${externalAgentReviewEvidence}
		WHERE ${externalAgentReviewEvidence.organizationId} = ${externalAgentAttributions.organizationId}
		AND ${externalAgentReviewEvidence.executionAttributionId} = ${externalAgentAttributions.id}
	)`;
}

/** Workers AI's reported charge is present, including a reported zero charge. */
export function platformCallCostCanBeCopied(row: D1RetentionRow): boolean {
	return (
		row.org_id === null &&
		row.tedi_id === null &&
		row.session_type === "unattributed" &&
		row.run_id === null &&
		row.work_item_id === null &&
		row.billing_reservation_id === null &&
		row.provider_execution_id === null &&
		row.usage_kind === null &&
		row.usage_unit === null &&
		row.usage_quantity === null &&
		row.source === "ai-gateway-log" &&
		row.provider === "workers-ai" &&
		row.cost_basis === "gateway_reported" &&
		row.data_quality === "ok" &&
		typeof row.raw_reported_cost_usd === "number" &&
		row.raw_reported_cost_usd >= 0 &&
		Number.isSafeInteger(Math.round(row.raw_reported_cost_usd * 1_000_000)) &&
		row.raw_reported_cost_usd === row.estimated_cost_usd
	);
}

/**
 * Filter expired candidates before copying. Keep the raw page's cursor and
 * end marker: an entirely pinned page does not mean the sweep has ended.
 * Callers accumulate referencedRows in the run report.
 */
export async function filterD1RetentionReferencedRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: D1RetentionRow[],
	_cutoff: D1RetentionPolicyCutoff,
): Promise<{ rows: D1RetentionRow[]; referencedRows: number }> {
	if (tableSpec.tableName === "tedi_call_costs") {
		const eligible = rows.filter(platformCallCostCanBeCopied);
		return { rows: eligible, referencedRows: rows.length - eligible.length };
	}
	if (
		rows.length === 0 ||
		![
			"skill_run_artifacts",
			"external_agent_attributions",
			"provider_execution_attempts",
			"billing_usage_quarantines",
			"site_reconciliation_runs",
			"platform_cron_executions",
			"workflow_run_ledger",
		].includes(tableSpec.tableName)
	)
		return { rows, referencedRows: 0 };
	let movable: Set<string>;
	if (tableSpec.tableName === "skill_run_artifacts") {
		movable = await movableArtifactIds(db, rows);
	} else {
		const id = sql<string>`${tableSpec.table}.id`;
		const found = await db
			.select({ id })
			.from(coreTable(db, tableSpec.table))
			.where(
				sql`${anyIds(
					db,
					id,
					rows.map((row) => String(row.id)),
				)} AND ${retentionDeleteGuard(db, tableSpec)}`,
			);
		movable = new Set(found.map((row) => row.id));
	}
	const filtered = rows.filter((row) => movable.has(String(row.id)));
	return { rows: filtered, referencedRows: rows.length - filtered.length };
}

/** Table-specific condition every retention delete repeats. */
function retentionDeleteGuard(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
): SQL {
	if (tableSpec.tableName === "provider_execution_attempts")
		return sql`NOT EXISTS (SELECT 1 FROM ${tediCallCosts} WHERE ${tediCallCosts.executionId} = ${providerExecutionAttempts.id})`;
	if (tableSpec.tableName === "billing_usage_quarantines")
		return sql`NOT EXISTS (SELECT 1 FROM ${tediCallCosts} WHERE ${tediCallCosts.gatewayLogId} = ${billingUsageQuarantines.gatewayLogId})`;
	if (tableSpec.tableName === "site_reconciliation_runs")
		return sql`NOT EXISTS (SELECT 1 FROM ${siteReconciliationFindings} WHERE ${siteReconciliationFindings.runId} = ${siteReconciliationRuns.id})
			AND EXISTS (SELECT 1 FROM site_reconciliation_runs newer
				WHERE newer.organization_id = ${siteReconciliationRuns.organizationId}
				AND newer.completed_at > ${siteReconciliationRuns.completedAt})`;
	if (tableSpec.tableName === "skill_run_artifacts")
		return artifactRunIsTerminal();
	if (tableSpec.tableName === "external_agent_attributions")
		return attributionIsMovable(db);
	if (tableSpec.tableName === "tedi_call_costs") return sql`1 = 0`;
	// A running row is still updated by its finish or the abandonment sweep.
	if (tableSpec.tableName === "platform_cron_executions")
		return sql`${platformCronExecutions.status} <> 'running'`;
	if (tableSpec.tableName === "workflow_run_ledger")
		return sql`${workflowRunLedger.status} NOT IN ('queued', 'running')`;
	return sql`1 = 1`;
}

/**
 * Delete statements for rows the run already read and judged expired, grouped
 * by primary keys and fingerprints. The cutoff is tested
 * again so a row can never be removed while
 * it is still inside the keep window. Artifact rows also require a finished,
 * non-restarting run; `deleteD1RetentionRows` re-applies the reference pins
 * before building these. Attribution rows are re-tested against
 * `attributionIsMovable`, so a review recorded since the copy keeps its row.
 * Every row must still match the fingerprint read with it: a row updated
 * after its copy is left in place, and a later run copies and archives the
 * new version before removing it.
 */
export function buildD1RetentionDeleteStatements(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	cutoff: D1RetentionPolicyCutoff,
) {
	const statements = [];
	const id = sql`${tableSpec.table}.id`;
	const indexed =
		tableSpec.tableName === "audit_events" && coreStore(db) === "d1";
	const chunkSize = indexed ? 96 : D1_RETENTION_PAGE_ROWS;
	for (let start = 0; start < rows.length; start += chunkSize) {
		const chunk = rows.slice(start, start + chunkSize);
		for (const row of chunk) {
			if (typeof row.__fingerprint !== "string")
				throw new Error(
					`retention delete needs the fingerprint read with row ${row.id}`,
				);
		}
		const snapshots = JSON.stringify(
			chunk.map((row) => ({ id: row.id, fingerprint: row.__fingerprint })),
		);
		const snapshotMatch =
			coreStore(db) === "postgres"
				? sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${snapshots}::text::jsonb) AS snapshot(entry) WHERE snapshot.entry->>'id' = ${id} AND snapshot.entry->>'fingerprint' = ${rowFingerprint(db, tableSpec)})`
				: sql`EXISTS (SELECT 1 FROM json_each(${snapshots}) AS snapshot WHERE json_extract(snapshot.value, '$.id') = ${id} AND json_extract(snapshot.value, '$.fingerprint') = ${rowFingerprint(db, tableSpec)})`;
		const ids = chunk.map(d1RetentionRowId);
		// bound-params: D1 audit deletes slice to 96 IDs, plus up to 3 retention cutoff/action binds and 1 snapshot bind.
		const cohort = indexed ? inArray(id, ids) : anyIds(db, id, ids);
		statements.push(
			db
				.delete(coreTable(db, tableSpec.table))
				.where(sql`${cohort}
			AND ${retentionExpiredPredicate(db, tableSpec, cutoff)} AND ${snapshotMatch} AND ${retentionDeleteGuard(db, tableSpec)}`)
				.returning({ id: sql<string>`id` }),
		);
	}
	return statements;
}

/** Recheck current references, age and fingerprint before removing a verified page. */
export async function deleteD1RetentionRows(
	db: DbQueryClient,
	tableSpec: D1RetentionTableSpec,
	rows: readonly D1RetentionRow[],
	cutoff: D1RetentionPolicyCutoff,
	observation?: { deleted: string[]; remaining: string[] },
): Promise<number> {
	const artifacts = coreTable(db, skillRunArtifacts);
	const current =
		tableSpec.tableName === "skill_run_artifacts"
			? await db
					.select({ id: artifacts.id, run_id: artifacts.runId })
					.from(artifacts)
					.where(
						anyIds(
							db,
							artifacts.id,
							rows.map((row) => String(row.id)),
						),
					)
			: [];
	const movable =
		tableSpec.tableName === "skill_run_artifacts"
			? await movableArtifactIds(db, current)
			: null;
	const deletable = movable
		? rows.filter((row) => movable.has(String(row.id)))
		: rows;
	const [first, ...rest] = buildD1RetentionDeleteStatements(
		db,
		tableSpec,
		deletable,
		cutoff,
	);
	if (observation) {
		const id = sql<string>`${tableSpec.table}.id`;
		const ids = rows.map(d1RetentionRowId);
		const cohorts =
			tableSpec.tableName === "audit_events"
				? indexedIdPredicates(db, id, ids)
				: [anyIds(db, id, ids)];
		const remaining = cohorts.map((cohort) =>
			db.select({ id }).from(coreTable(db, tableSpec.table)).where(cohort),
		);
		const [readFirst, ...readRest] = remaining;
		const results = first
			? await db.batch([first, ...rest, ...remaining])
			: readFirst
				? await db.batch([readFirst, ...readRest])
				: [];
		const deleteCount = first ? 1 + rest.length : 0;
		observation.remaining = results
			.slice(deleteCount)
			.flatMap((rows) => rows.map(({ id }) => id));
		observation.deleted = results
			.slice(0, deleteCount)
			.flatMap((rows) => rows.map(({ id }) => id));
		return observation.deleted.length;
	}
	if (!first) return 0;
	const results = await db.batch([first, ...rest]);
	return results.reduce((sum, rows) => sum + rows.length, 0);
}
