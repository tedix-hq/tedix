import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { inArray, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	coreStore,
	indexedIdPredicates,
	jsonRead,
	jsonType,
} from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { billingUsageQuarantines } from "../schema/billing-usage";
import {
	skillRuns as schemaSkillRuns,
	skillRunArtifacts,
	skillRuns,
} from "../schema/cognitive";
import { tediArtifacts as schemaTediArtifacts } from "../schema/tedi-artifacts";
import {
	externalAgentAttributions,
	externalAgentReviewEvidence,
} from "../schema/external-agent-identity";
import { memoryFacts as schemaMemoryFacts } from "../schema/memory-facts";
import { osGadgetExecutions as schemaOsGadgetExecutions } from "../schema/os-gadget-executions";
import { platformCronExecutions } from "../schema/platform-cron-executions";
import { providerExecutionAttempts } from "../schema/provider-executions";
import {
	siteReconciliationFindings,
	siteReconciliationRuns,
} from "../schema/site-reconciliation";
import { tediCallCosts } from "../schema/tedi-usage";
import { workEvidence as schemaWorkEvidence } from "../schema/work-evidence";
import { workflowRunLedger } from "../schema/workflow-runs";
import {
	D1_RETENTION_PAGE_ROWS,
	D1RetentionPolicyCutoff,
	D1RetentionTableSpec,
	retentionExpiredPredicate,
} from "./d1-retention";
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

/** `/runs/<id>/` segments of a `skill://` URI; the trailing slash is implied. */
function skillUriRunIds(uri: unknown): string[] {
	if (typeof uri !== "string" || !uri.startsWith("skill://")) return [];
	const ids: string[] = [];
	for (const match of `${uri}/`.matchAll(/\/runs\/([^/]+)\//g)) {
		if (match[1]) ids.push(match[1]);
	}
	return ids;
}

function pinKey(organizationId: unknown, id: unknown): string {
	return `${String(organizationId)}\u0000${String(id)}`;
}

/**
 * Everything that currently pins a skill run or one of its artifacts inside
 * its organization: a memory fact whose `skill://` source names the run, Work
 * evidence that cites the artifact directly, and Work evidence that cites a
 * registry artifact produced by the run (by run id, by its governed producer
 * execution, or by a `skill://` URI). The pinned set is small (a few hundred
 * rows live) while the artifact ledger holds hundreds of thousands, so it is
 * read once per page and applied in memory. A correlated `NOT EXISTS` per
 * candidate row scanned every fact of the organization again for each row
 * (millions of rows read per page), which exhausted D1's CPU budget in
 * production.
 */
interface D1ArtifactPins {
	/** `organization\0runId` */
	runs: Set<string>;
	/** `organization\0artifactId` */
	artifacts: Set<string>;
}

async function loadArtifactPins(db: DbQueryClient): Promise<D1ArtifactPins> {
	const osGadgetExecutions = coreTable(db, schemaOsGadgetExecutions);
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	const workEvidence = coreTable(db, schemaWorkEvidence);
	const memoryFacts = coreTable(db, schemaMemoryFacts);
	const pins: D1ArtifactPins = { runs: new Set(), artifacts: new Set() };
	const facts = await db
		.select({
			organizationId: memoryFacts.organizationId,
			source: memoryFacts.source,
		})
		.from(memoryFacts)
		// A binary prefix range seeks idx_memory_facts_source; substr scanned
		// every organization's facts on each retention page and delete recheck.
		.where(
			sql`${memoryFacts.source} >= 'skill://' AND ${memoryFacts.source} < 'skill:/0'`,
		);
	for (const fact of facts) {
		for (const runId of skillUriRunIds(fact.source))
			pins.runs.add(pinKey(fact.organizationId, runId));
	}
	const evidence = await db
		.select({
			orgId: workEvidence.orgId,
			uri: workEvidence.uri,
			resolvedArtifactId: jsonRead(db, workEvidence.metadata, [
				"_tedixEvidence",
				"artifactId",
			]).mapWith(String),
		})
		.from(workEvidence)
		.where(sql`substr(${workEvidence.uri}, 1, 11) = 'artifact://'`);
	// Registry artifact ids each evidence row may name, by organization.
	const registryCandidates = new Map<string, Set<string>>();
	for (const row of evidence) {
		const direct = row.uri.slice("artifact://".length);
		pins.artifacts.add(pinKey(row.orgId, direct));
		const candidates = registryCandidates.get(direct) ?? new Set<string>();
		candidates.add(row.orgId);
		registryCandidates.set(direct, candidates);
		if (typeof row.resolvedArtifactId === "string" && row.resolvedArtifactId) {
			const resolved =
				registryCandidates.get(row.resolvedArtifactId) ?? new Set<string>();
			resolved.add(row.orgId);
			registryCandidates.set(row.resolvedArtifactId, resolved);
		}
	}
	const producerExecutions = new Map<string, Set<string>>();
	const candidateIds = [...registryCandidates.keys()];
	for (
		let start = 0;
		start < candidateIds.length;
		start += D1_RETENTION_PAGE_ROWS
	) {
		const chunk = candidateIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const registered = await db
			.select({
				id: tediArtifacts.id,
				organizationId: tediArtifacts.organizationId,
				runId: tediArtifacts.runId,
				producerExecutionId: tediArtifacts.producerExecutionId,
				uri: tediArtifacts.uri,
			})
			.from(tediArtifacts)
			.where(anyIds(db, tediArtifacts.id, chunk));
		for (const artifact of registered) {
			// Evidence pins a registry artifact only inside its own organization.
			if (!registryCandidates.get(artifact.id)?.has(artifact.organizationId))
				continue;
			if (artifact.runId)
				pins.runs.add(pinKey(artifact.organizationId, artifact.runId));
			for (const runId of skillUriRunIds(artifact.uri))
				pins.runs.add(pinKey(artifact.organizationId, runId));
			if (artifact.producerExecutionId) {
				const orgs =
					producerExecutions.get(artifact.producerExecutionId) ??
					new Set<string>();
				orgs.add(artifact.organizationId);
				producerExecutions.set(artifact.producerExecutionId, orgs);
			}
		}
	}
	const executionIds = [...producerExecutions.keys()];
	for (
		let start = 0;
		start < executionIds.length;
		start += D1_RETENTION_PAGE_ROWS
	) {
		const chunk = executionIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const executions = await db
			.select({
				id: osGadgetExecutions.id,
				organizationId: osGadgetExecutions.organizationId,
				runId: osGadgetExecutions.runId,
			})
			.from(osGadgetExecutions)
			.where(anyIds(db, osGadgetExecutions.id, chunk));
		for (const execution of executions) {
			if (
				execution.runId &&
				producerExecutions.get(execution.id)?.has(execution.organizationId)
			)
				pins.runs.add(pinKey(execution.organizationId, execution.runId));
		}
	}
	return pins;
}

/** The columns the reference check needs from an artifact row. */
interface D1ArtifactCandidate {
	id?: JsonValue;
	run_id?: JsonValue;
}

/**
 * IDs of artifact rows that may leave the main database right now: the run
 * exists, is finished and not restarting, and neither the run nor the artifact
 * is pinned. Reads the current pins and the rows' runs, so a reference added
 * after an earlier check is honoured.
 */
async function movableArtifactIds(
	db: DbQueryClient,
	rows: readonly D1ArtifactCandidate[],
): Promise<Set<string>> {
	const skillRuns = coreTable(db, schemaSkillRuns);
	const movable = new Set<string>();
	if (rows.length === 0) return movable;
	const pins = await loadArtifactPins(db);
	const runIds = [...new Set(rows.map((row) => String(row.run_id)))];
	const runs = new Map<
		string,
		{
			id: string;
			organizationId: string;
			status: string;
			completedAt: unknown;
			restartRequestedAt: unknown;
		}
	>();
	for (let start = 0; start < runIds.length; start += D1_RETENTION_PAGE_ROWS) {
		const chunk = runIds.slice(start, start + D1_RETENTION_PAGE_ROWS);
		const found = await db
			.select({
				id: skillRuns.id,
				organizationId: skillRuns.organizationId,
				status: skillRuns.status,
				completedAt: skillRuns.completedAt,
				restartRequestedAt: skillRuns.restartRequestedAt,
			})
			.from(skillRuns)
			.where(anyIds(db, skillRuns.id, chunk));
		for (const run of found) runs.set(run.id, run);
	}
	for (const row of rows) {
		const run = runs.get(String(row.run_id));
		if (
			!run ||
			!["completed", "failed", "canceled"].includes(run.status) ||
			run.completedAt === null ||
			run.completedAt === undefined ||
			run.restartRequestedAt !== null
		)
			continue;
		if (pins.runs.has(pinKey(run.organizationId, run.id))) continue;
		if (pins.artifacts.has(pinKey(run.organizationId, row.id))) continue;
		movable.add(String(row.id));
	}
	return movable;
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
