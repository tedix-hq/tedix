/**
 * Statements of the reviewed production report catalog. Each one is a bounded
 * aggregate, catalog-statistics or query-plan read: none returns a stored row,
 * none writes, and none takes SQL from its caller. Postgres plans use plain
 * `EXPLAIN`, which plans the statement without running it.
 */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	max,
	ne,
	notLike,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { tediArtifacts as schemaTediArtifacts } from "../schema/cognitive-runtime";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	containsText,
	coreStore,
	insertionSequence,
	jsonRead,
	jsonType,
	likeText,
	type CoreStore,
} from "../core-store/dialect";
import { apps as schemaApps } from "../schema/apps";
import { tediApprovalRequests as schemaApprovalRequests } from "../schema/approvals";
import {
	billingSettlementCursors as schemaBillingSettlementCursors,
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageQuarantines as schemaBillingUsageQuarantines,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../schema/billing-usage";
import { billingCostRollups as schemaBillingCostRollups } from "../schema/billing-cost-rollups";
import { appCatalogSyncLogs as schemaAppCatalogSyncLogs } from "../schema/catalog";
import {
	skillEntries as schemaSkillEntries,
	skillRuns as schemaSkillRuns,
} from "../schema/cognitive";
import { tediCronExecutions as schemaTediCronExecutions } from "../schema/cron-executions";
import { harnessVersions as schemaHarnessVersions } from "../schema/harness-versions";
import { osBlueprintRevisions as schemaOsBlueprintRevisions } from "../schema/os-workspaces";
import { platformCronCheckpoints as schemaPlatformCronCheckpoints } from "../schema/platform-cron-executions";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../schema/provider-executions";
import { runtimeSubmissions as schemaRuntimeSubmissions } from "../schema/runtime-submissions";
import { tediObjectives as schemaTediObjectives } from "../schema/tedi-objectives";
import {
	tediCallCosts as schemaTediCallCosts,
	tedis as schemaTedis,
} from "../schema/tedis";
import { aggregateEntryMissingAppId } from "./app-reference-maintenance";
import { workInteractions as schemaWorkInteractions } from "../schema/work-factory";
import {
	workAttempts as schemaWorkAttempts,
	workEvidence as schemaWorkEvidence,
	workItems as schemaWorkItems,
} from "../schema/work-items";
import {
	D1_RETENTION_TABLES,
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	listActiveD1RetentionPolicies,
} from "./d1-retention";
import {
	D1RetentionEstimateDeadlineError,
	estimateD1RetentionBacklog,
} from "./d1-retention-estimate";
import {
	buildScorecardActivityAttemptsQuery,
	buildScorecardHistoryAttemptsQuery,
	buildScorecardSessionsQuery,
} from "./work-items/agent-scorecard";
import { iterateProjectsWithRecurringWork } from "./projects";
import { uncontractedChildWorkItem } from "./work-items/stale-delegation-sweep";

/** A plan line, indented by its depth in the plan tree. */
export async function explainReportQuery(
	db: DbQueryClient,
	query: { getSQL(): SQL },
): Promise<string[]> {
	if (coreStore(db) === "postgres") {
		const rows = (await db.all(
			sql`EXPLAIN (COSTS TRUE, FORMAT TEXT) ${query.getSQL()}`,
		)) as Array<Record<string, unknown>>;
		return rows.map((row) => String(row["QUERY PLAN"] ?? ""));
	}
	const rows = (await db.all(
		sql`EXPLAIN QUERY PLAN ${query.getSQL()}`,
	)) as Array<{ id: number; parent: number; detail: string }>;
	const depth = new Map<number, number>();
	return rows.map((row) => {
		const level = (depth.get(Number(row.parent)) ?? -1) + 1;
		depth.set(Number(row.id), level);
		return `${"  ".repeat(level)}${row.detail}`;
	});
}

/**
 * Plans of the scorecard reads (Work 4a2f7397) for one organization. The
 * session read is planned for a full chunk of placeholder Work ids, the
 * largest list one statement binds.
 */
export async function explainAgentScorecardReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const now = input.now.toISOString();
	const day = (days: number) =>
		new Date(input.now.getTime() - days * 86_400_000).toISOString();
	const workIds = Array.from(
		{ length: 500 },
		(_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
	);
	const statements = [
		{
			name: "scorecard_history_attempts_30d",
			query: buildScorecardHistoryAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(30),
				now,
			}),
		},
		{
			name: "scorecard_activity_attempts_24h",
			query: buildScorecardActivityAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(1),
				now,
			}),
		},
		{
			name: "scorecard_sessions_for_work_chunk",
			query: buildScorecardSessionsQuery(db, input.orgId, workIds),
		},
	];
	const plans: Array<{ name: string; plan: string[] }> = [];
	for (const statement of statements)
		plans.push({
			name: statement.name,
			plan: await explainReportQuery(db, statement.query),
		});
	return plans;
}

export interface RetentionBacklogReportRow {
	table: string;
	store: CoreStore;
	/** "active" when a retention policy row runs on the table. */
	policy: "active" | "none";
	keepDays: number;
	/**
	 * D1: the rowid span, an upper bound on stored rows. Postgres: the
	 * planner's row estimate across the table and its partitions.
	 */
	estimatedRows: number | null;
	/** Rows older than the keep window; null when only "some" is known. */
	eligibleRows: number | null;
	/** UTC day of the oldest stored row, D1 only. */
	oldestDay: string | null;
	/** Set when this table could not be read; the other tables still report. */
	error?: "read_failed";
}

async function estimatedTableRows(
	db: DbQueryClient,
	tableName: string,
	table: (typeof D1_RETENTION_TABLES)[string]["table"],
): Promise<number | null> {
	if (coreStore(db) === "postgres") {
		const [row] =
			(await db.all(sql`SELECT coalesce(sum(greatest(c.reltuples, 0)), 0) AS estimated_rows
			FROM pg_class c
			WHERE c.oid = to_regclass(${tableName})
				OR c.oid IN (SELECT i.inhrelid FROM pg_inherits i WHERE i.inhparent = to_regclass(${tableName}))`)) as Array<{
				estimated_rows: number | string | null;
			}>;
		const value = Number(row?.estimated_rows ?? Number.NaN);
		return Number.isFinite(value) ? Math.round(value) : null;
	}
	const [row] = (await db.all(
		sql`SELECT (SELECT max(rowid) FROM ${table}) - (SELECT min(rowid) FROM ${table}) + 1 AS estimated_rows`,
	)) as Array<{ estimated_rows: number | null }>;
	return row?.estimated_rows == null ? 0 : Number(row.estimated_rows);
}

function utcDay(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value))
		return new Date(value * 1000).toISOString().slice(0, 10);
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value))
		return value.slice(0, 10);
	return null;
}

/**
 * Stored and expired row estimates for every retention-engine table, from
 * indexed probes and planner statistics. Never counts or scans a table. Stops
 * at the deadline and reports which tables it reached.
 */
export async function readRetentionBacklogReport(
	db: DbQueryClient,
	input: { now: Date; deadline: number },
): Promise<{ rows: RetentionBacklogReportRow[]; complete: boolean }> {
	const policies = new Map(
		(await listActiveD1RetentionPolicies(db)).map((policy) => [
			policy.tableName,
			policy,
		]),
	);
	const store = coreStore(db);
	const rows: RetentionBacklogReportRow[] = [];
	for (const tableSpec of Object.values(D1_RETENTION_TABLES)) {
		if (Date.now() >= input.deadline) return { rows, complete: false };
		const policy = policies.get(tableSpec.tableName);
		const keepDays = d1RetentionEffectiveKeepDays(tableSpec, {
			keepDays: policy?.keepDays ?? tableSpec.minKeepDays,
		});
		const base = {
			table: tableSpec.tableName,
			store,
			policy: policy ? ("active" as const) : ("none" as const),
			keepDays,
		};
		try {
			const estimate = await estimateD1RetentionBacklog(
				db,
				tableSpec,
				d1RetentionPolicyCutoff(tableSpec, input.now, { keepDays }),
				input.deadline,
			);
			rows.push({
				...base,
				estimatedRows: await estimatedTableRows(
					db,
					tableSpec.tableName,
					tableSpec.table,
				),
				eligibleRows: estimate.eligibleRows,
				oldestDay: utcDay(estimate.oldest),
			});
		} catch (error) {
			if (error instanceof D1RetentionEstimateDeadlineError)
				return { rows, complete: false };
			rows.push({
				...base,
				estimatedRows: null,
				eligibleRows: null,
				oldestDay: null,
				error: "read_failed",
			});
		}
	}
	return { rows, complete: true };
}

/**
 * One page of live tedis across every organization, in id order, with only
 * the fields that address their runtime object. For platform reports that
 * inspect runtime storage; it returns no tedi content.
 */
export async function listTediRuntimeTargetsPage(
	db: DbQueryClient,
	input: { afterId?: string; limit: number },
): Promise<Array<{ id: string; slug: string }>> {
	const tedis = coreTable(db, schemaTedis);
	return db
		.select({ id: tedis.id, slug: tedis.slug })
		.from(tedis)
		.where(
			and(
				isNull(tedis.retiredAt),
				input.afterId ? gt(tedis.id, input.afterId) : undefined,
			),
		)
		.orderBy(asc(tedis.id))
		.limit(input.limit);
}

/**
 * Counts of stored app metadata still in a shape that a read path converts at
 * read time (Work 3ff56d3e). Each count decides whether that conversion can be
 * deleted: zero means no stored row needs it.
 */
export interface LegacyAppMetadataReport {
	apps: number;
	/** D1 text that is not JSON; Postgres jsonb cannot hold it. */
	metadataNotJson: number;
	/** The whole metadata value is a JSON string (double-encoded). */
	metadataJsonString: number;
	/** mcpConfig.scopeSync.registerPath, syncPathTemplate or syncMethod set. */
	scopeSyncLegacyKeys: number;
	blogConfigLanguage: number;
	/** Apps with an aggregateApps or inactiveAggregateApps entry without appId. */
	aggregateEntriesWithoutAppId: number;
	/** Catalog base apps without a boolean mcpConfig.autoSync. */
	catalogBaseAppsWithoutAutoSync: number;
	/** OpenAPI-synced apps that still hold a top-level mcpConfig.connectionLabel. */
	openApiAppsWithConnectionLabel: number;
	appsWithConnectionLabel: number;
	/** Sync logs labelled only by a `*-live` filesProcessed entry. */
	syncLogsWithLiveFileMarker: number;
}

export async function readLegacyAppMetadataReport(
	db: DbQueryClient,
): Promise<LegacyAppMetadataReport> {
	const apps = coreTable(db, schemaApps);
	const logs = coreTable(db, schemaAppCatalogSyncLogs);
	const postgres = coreStore(db) === "postgres";
	const metadata = apps.metadata;
	const present = (path: readonly string[]) =>
		sql`coalesce(${jsonType(db, metadata, path)}, 'null') <> 'null'`;
	// D1 json_extract raises on text that is not JSON, so every path read
	// runs only on rows whose metadata is a JSON object.
	const object = postgres
		? sql`jsonb_typeof(${metadata}) = 'object'`
		: sql`json_valid(${metadata}) AND json_type(${metadata}) = 'object'`;
	const count = (condition: SQL) =>
		sql<number>`coalesce(sum(CASE WHEN ${object} THEN CASE WHEN ${condition} THEN 1 ELSE 0 END ELSE 0 END), 0)`.mapWith(
			Number,
		);
	const [appCounts] = await db
		.select({
			apps: sql<number>`count(*)`.mapWith(Number).as("apps"),
			metadataNotJson: (postgres
				? sql<number>`0`
				: sql<number>`coalesce(sum(CASE WHEN ${metadata} IS NOT NULL AND NOT json_valid(${metadata}) THEN 1 ELSE 0 END), 0)`
			)
				.mapWith(Number)
				.as("metadata_not_json"),
			metadataJsonString: (postgres
				? sql<number>`coalesce(sum(CASE WHEN jsonb_typeof(${metadata}) = 'string' THEN 1 ELSE 0 END), 0)`
				: sql<number>`coalesce(sum(CASE WHEN json_valid(${metadata}) AND json_type(${metadata}) = 'text' THEN 1 ELSE 0 END), 0)`
			)
				.mapWith(Number)
				.as("metadata_json_string"),
			scopeSyncLegacyKeys: count(
				sql`(${present(["mcpConfig", "scopeSync", "registerPath"])} OR ${present(["mcpConfig", "scopeSync", "syncPathTemplate"])} OR ${present(["mcpConfig", "scopeSync", "syncMethod"])})`,
			).as("scope_sync_legacy_keys"),
			blogConfigLanguage: count(present(["blogConfig", "language"])).as(
				"blog_config_language",
			),
			aggregateEntriesWithoutAppId: count(aggregateEntryMissingAppId(db)).as(
				"aggregate_entries_without_app_id",
			),
			catalogBaseAppsWithoutAutoSync:
				sql<number>`coalesce(sum(CASE WHEN ${apps.sourceAppId} IS NULL AND ${apps.catalogAppId} IS NOT NULL AND coalesce(CASE WHEN ${object} THEN ${jsonType(db, metadata, ["mcpConfig", "autoSync"])} END, '') <> 'boolean' THEN 1 ELSE 0 END), 0)`
					.mapWith(Number)
					.as("catalog_base_apps_without_auto_sync"),
			openApiAppsWithConnectionLabel: count(
				sql`(${present(["mcpConfig", "openApiSync"])} AND ${present(["mcpConfig", "connectionLabel"])})`,
			).as("openapi_apps_with_connection_label"),
			appsWithConnectionLabel: count(
				present(["mcpConfig", "connectionLabel"]),
			).as("apps_with_connection_label"),
		})
		.from(apps);
	const detailsText = postgres
		? sql`${logs.details}::text`
		: sql`${logs.details}`;
	const detailsSource = postgres
		? sql`${logs.details} ->> 'source'`
		: sql`CASE WHEN json_valid(${logs.details}) THEN json_extract(${logs.details}, '$.source') END`;
	const [logCounts] = await db
		.select({
			syncLogsWithLiveFileMarker: sql<number>`count(*)`
				.mapWith(Number)
				.as("sync_logs_with_live_file_marker"),
		})
		.from(logs)
		.where(
			and(
				isNull(logs.source),
				sql`${detailsSource} IS NULL`,
				likeText(db, detailsText, '%-live"%'),
			),
		);
	return {
		apps: appCounts?.apps ?? 0,
		metadataNotJson: appCounts?.metadataNotJson ?? 0,
		metadataJsonString: appCounts?.metadataJsonString ?? 0,
		scopeSyncLegacyKeys: appCounts?.scopeSyncLegacyKeys ?? 0,
		blogConfigLanguage: appCounts?.blogConfigLanguage ?? 0,
		aggregateEntriesWithoutAppId: appCounts?.aggregateEntriesWithoutAppId ?? 0,
		catalogBaseAppsWithoutAutoSync:
			appCounts?.catalogBaseAppsWithoutAutoSync ?? 0,
		openApiAppsWithConnectionLabel:
			appCounts?.openApiAppsWithConnectionLabel ?? 0,
		appsWithConnectionLabel: appCounts?.appsWithConnectionLabel ?? 0,
		syncLogsWithLiveFileMarker: logCounts?.syncLogsWithLiveFileMarker ?? 0,
	};
}

/**
 * UTC day managed inference moved from D1 reservations to wallet holds
 * (e079543c7f). A bare day compares correctly against both ISO timestamps and
 * SQLite's `CURRENT_TIMESTAMP` form, so a bound never splits the cutover day.
 */
export const WALLET_CUTOVER_DAY = "2026-11-23";

export type LegacyBillingReportRow = Record<
	string,
	string | number | boolean | null
> & { check: string };

/**
 * Aggregates that decide whether the pre-wallet billing paths can be deleted
 * (Work 5f6ad08d): unreserved Gateway token calls since the wallet cutover,
 * the unreserved queue's cursor against the ledger head, pre-cutover inference
 * reservations an admission could still replay, and calls per cost basis from
 * the daily rollups (the raw ledger has no cost-basis index to count from).
 * Every check is a count or a maximum; a failed or late check reports itself
 * and the others still run.
 */
export async function readLegacyBillingRetirementReport(
	db: DbQueryClient,
	input: { now: Date; deadline: number },
): Promise<{ rows: LegacyBillingReportRow[]; complete: boolean }> {
	const calls = coreTable(db, schemaTediCallCosts);
	const charges = coreTable(db, schemaBillingUsageCharges);
	const quarantines = coreTable(db, schemaBillingUsageQuarantines);
	const cursors = coreTable(db, schemaBillingSettlementCursors);
	const reservations = coreTable(db, schemaBillingUsageReservations);
	const attempts = coreTable(db, schemaProviderExecutionAttempts);
	const rollups = coreTable(db, schemaBillingCostRollups);
	const now = input.now.toISOString();
	const checks: Array<{
		check: string;
		read: () => Promise<LegacyBillingReportRow[]>;
	}> = [
		{
			// The ledger stores both wallet holds and D1 reservations in
			// billing_reservation_id. Use the ingestion timestamp so a newly
			// written row with an older source timestamp still counts.
			check: "unreserved_token_calls_ingested_since_cutover",
			read: async () => {
				const [row] = await db
					.select({
						calls: count(calls.id).as("calls"),
						charged: count(charges.id).as("charged"),
						quarantined: count(quarantines.id).as("quarantined"),
						newestSnapshotAt: max(calls.snapshotAt).as("newest_snapshot_at"),
					})
					.from(
						coreStore(db) === "d1"
							? sql`${calls} INDEXED BY idx_call_costs_created_id`
							: calls,
					)
					.leftJoin(charges, eq(charges.gatewayLogId, calls.gatewayLogId))
					.leftJoin(
						quarantines,
						eq(quarantines.gatewayLogId, calls.gatewayLogId),
					)
					.where(
						and(
							isNotNull(calls.orgId),
							isNull(calls.billingReservationId),
							or(isNull(calls.provider), ne(calls.provider, "tenant")),
							isNull(calls.usageKind),
							eq(calls.success, true),
							gte(calls.createdAt, WALLET_CUTOVER_DAY),
						),
					);
				return [
					{
						check: "unreserved_token_calls_ingested_since_cutover",
						calls: Number(row?.calls ?? 0),
						charged: Number(row?.charged ?? 0),
						quarantined: Number(row?.quarantined ?? 0),
						newestSnapshotAt: row?.newestSnapshotAt ?? null,
					},
				];
			},
		},
		{
			check: "unreserved_queue_cursor",
			read: async () => {
				const [head] = await db
					.select({
						rowid: insertionSequence(db, calls)
							.mapWith(Number)
							.as("head_rowid"),
					})
					.from(calls)
					.orderBy(desc(insertionSequence(db, calls)))
					.limit(1);
				const rows = await db
					.select({
						name: cursors.name,
						afterRowid: cursors.afterRowid,
						fullSweepAt: cursors.fullSweepAt,
						updatedAt: cursors.updatedAt,
					})
					.from(cursors)
					.where(
						inArray(cursors.name, [
							"legacy_unreserved_gateway_calls",
							"legacy_unreserved_gateway_calls:backstop",
						]),
					);
				return rows.map((cursor) => ({
					check: "unreserved_queue_cursor",
					cursor: cursor.name,
					afterRowid: cursor.afterRowid,
					headRowid: head?.rowid ?? 0,
					sequenceGap: (head?.rowid ?? 0) - cursor.afterRowid,
					fullSweepAt: cursor.fullSweepAt || null,
					updatedAt: cursor.updatedAt,
				}));
			},
		},
		{
			// Voice billing still writes reservations under `voice:` keys; only
			// the other keys can reach the inference replay branch.
			check: "pre_cutover_inference_reservations",
			read: async () => {
				const rows = await db
					.select({
						status: reservations.status,
						reservations: count(reservations.id).as("reservations"),
						unexpired:
							sql<number>`sum(CASE WHEN ${reservations.expiresAt} > ${now} THEN 1 ELSE 0 END)`
								.mapWith(Number)
								.as("unexpired"),
						newestCreatedAt: max(reservations.createdAt).as(
							"newest_created_at",
						),
					})
					.from(reservations)
					.where(
						and(
							lt(reservations.createdAt, WALLET_CUTOVER_DAY),
							notLike(reservations.idempotencyKey, "voice:%"),
						),
					)
					.groupBy(reservations.status);
				return rows.map((row) => ({
					check: "pre_cutover_inference_reservations",
					status: row.status,
					reservations: Number(row.reservations),
					unexpired: Number(row.unexpired ?? 0),
					newestCreatedAt: row.newestCreatedAt ?? null,
				}));
			},
		},
		{
			// A retry must match all three keys and reuse its original window.
			// Count every match with an open window as a potential retry.
			check: "retryable_attempts_on_pre_cutover_reservations",
			read: async () => {
				const [row] = await db
					.select({
						attempts: count(attempts.id).as("attempts"),
						openWindow:
							sql<number>`sum(CASE WHEN ${attempts.sendBefore} > ${now} THEN 1 ELSE 0 END)`
								.mapWith(Number)
								.as("open_window"),
					})
					.from(reservations)
					// Start at reservations and use the attempt's unique org/key
					// index, including attempts authorized on or after cutover.
					.crossJoin(attempts)
					.where(
						and(
							lt(reservations.createdAt, WALLET_CUTOVER_DAY),
							eq(attempts.organizationId, reservations.organizationId),
							eq(attempts.idempotencyKey, reservations.idempotencyKey),
							eq(attempts.billingReservationId, reservations.id),
						),
					);
				return [
					{
						check: "retryable_attempts_on_pre_cutover_reservations",
						attempts: Number(row?.attempts ?? 0),
						openWindow: Number(row?.openWindow ?? 0),
					},
				];
			},
		},
		{
			check: "rollup_cost_basis",
			read: async () =>
				(
					await db
						.select({
							costBasis: rollups.costBasis,
							calls: sql<number>`sum(${rollups.callCount})`
								.mapWith(Number)
								.as("calls"),
							newestDay: max(rollups.day).as("newest_day"),
						})
						.from(rollups)
						.groupBy(rollups.costBasis)
				).map((row) => ({
					check: "rollup_cost_basis",
					costBasis: row.costBasis,
					calls: Number(row.calls ?? 0),
					newestDay: row.newestDay ?? null,
				})),
		},
	];
	const rows: LegacyBillingReportRow[] = [];
	for (const { check, read } of checks) {
		if (Date.now() >= input.deadline) return { rows, complete: false };
		try {
			rows.push(...(await read()));
		} catch {
			rows.push({ check, error: "read_failed" });
		}
	}
	return {
		rows,
		complete: Date.now() < input.deadline && !rows.some((row) => row.error),
	};
}

/**
 * Counts of stored skill-run, scheduler, submission, harness and approval rows
 * that a fallback still reads (Work 4158787a). Each count decides whether that
 * fallback can be deleted: zero means no stored row needs it.
 */
export interface LegacySkillRunFallbacksReport {
	/** Factory workflow.ts still holding the template-v1 slot guard. */
	factoryWorkflowsWithSlotGuard: number;
	/** Runs fenced only by a REVOKED error marker, without workflow_retired_at. */
	revokedRunsWithoutRetirement: number;
	runsWithoutRevision: number;
	/** Of those, runs that are still the latest run of their skill. */
	latestRunsWithoutRevision: number;
	submissionsWithoutPhase: number;
	openSubmissionsWithoutPhase: number;
	/** Open skill_workflow submissions whose metadata has no workflowExecutionEpoch. */
	openWorkflowSubmissionsWithoutEpoch: number;
	harnessVersionsWithoutOrg: number;
	/** Pending or approved, unconsumed owner tool approvals without target.dispatchHash. */
	ownerToolApprovalsWithoutDispatchHash: number;
	/** Pending or approved repo commit approvals without a changeFingerprint. */
	repoCommitApprovalsWithoutFingerprint: number;
	commitmentWakeCheckpointRows: number;
	cronLedgerRows: number;
	cronLedgerRowsLast24h: number;
}

export async function readLegacySkillRunFallbacksReport(
	db: DbQueryClient,
	now: Date,
): Promise<LegacySkillRunFallbacksReport> {
	const postgres = coreStore(db) === "postgres";
	const skills = coreTable(db, schemaSkillEntries);
	const runs = coreTable(db, schemaSkillRuns);
	const submissions = coreTable(db, schemaRuntimeSubmissions);
	const harness = coreTable(db, schemaHarnessVersions);
	const approvals = coreTable(db, schemaApprovalRequests);
	const checkpoints = coreTable(db, schemaPlatformCronCheckpoints);
	const cron = coreTable(db, schemaTediCronExecutions);
	const countWhere = (condition: SQL) =>
		sql<number>`coalesce(sum(CASE WHEN ${condition} THEN 1 ELSE 0 END), 0)`.mapWith(
			Number,
		);
	// D1 json_type raises on text that is not JSON; read a path only on valid JSON.
	const validJson = (column: SQLWrapper) =>
		postgres ? sql`${column} IS NOT NULL` : sql`json_valid(${column})`;
	const absent = (column: SQLWrapper, path: readonly string[]) =>
		sql`NOT coalesce(${validJson(column)} AND coalesce(${jsonType(db, column, path)}, 'null') <> 'null', false)`;
	const jsonText = (column: SQLWrapper, path: readonly string[]) =>
		sql`CASE WHEN ${validJson(column)} THEN ${jsonRead(db, column, path)} END`;
	const openSubmission = sql`${submissions.status} IN ('admitted', 'running', 'reserved')`;
	const liveApproval = sql`${approvals.status} IN ('pending', 'approved')`;

	const [skillCounts] = await db
		.select({
			factoryWorkflowsWithSlotGuard: countWhere(
				containsText(
					db,
					postgres ? sql`${skills.files}::text` : sql`${skills.files}`,
					"Outside the local slot window",
				),
			).as("factory_workflows_with_slot_guard"),
		})
		.from(skills);
	const [runCounts] = await db
		.select({
			revokedRunsWithoutRetirement: countWhere(
				sql`${runs.workflowRetiredAt} IS NULL AND (${runs.error} = 'REVOKED' OR substr(${runs.error}, 1, 8) = 'REVOKED:')`,
			).as("revoked_runs_without_retirement"),
			runsWithoutRevision: countWhere(sql`${runs.skillRevision} IS NULL`).as(
				"runs_without_revision",
			),
			latestRunsWithoutRevision: countWhere(
				sql`${runs.skillRevision} IS NULL AND NOT EXISTS (SELECT 1 FROM ${runs} AS later WHERE later.skill_id = ${runs.skillId} AND later.started_at > ${runs.startedAt})`,
			).as("latest_runs_without_revision"),
		})
		.from(runs);
	const [submissionCounts] = await db
		.select({
			submissionsWithoutPhase: countWhere(sql`${submissions.phase} IS NULL`).as(
				"submissions_without_phase",
			),
			openSubmissionsWithoutPhase: countWhere(
				sql`${openSubmission} AND ${submissions.phase} IS NULL`,
			).as("open_submissions_without_phase"),
			openWorkflowSubmissionsWithoutEpoch: countWhere(
				sql`${openSubmission} AND ${submissions.sourceKind} = 'skill_workflow' AND ${absent(submissions.metadata, ["workflowExecutionEpoch"])}`,
			).as("open_workflow_submissions_without_epoch"),
		})
		.from(submissions);
	const [harnessCounts] = await db
		.select({
			harnessVersionsWithoutOrg: countWhere(sql`${harness.orgId} IS NULL`).as(
				"harness_versions_without_org",
			),
		})
		.from(harness);
	const [approvalCounts] = await db
		.select({
			ownerToolApprovalsWithoutDispatchHash: countWhere(
				sql`${liveApproval} AND ${approvals.actionType} = 'mcp.tool_call' AND ${approvals.consumedAt} IS NULL AND NOT ${absent(approvals.payload, ["target"])} AND ${absent(approvals.payload, ["target", "dispatchHash"])}`,
			).as("owner_tool_approvals_without_dispatch_hash"),
			repoCommitApprovalsWithoutFingerprint: countWhere(
				sql`${liveApproval} AND ${jsonText(approvals.payload, ["kind"])} = 'repo_commit_write' AND ${absent(approvals.payload, ["changeFingerprint"])}`,
			).as("repo_commit_approvals_without_fingerprint"),
		})
		.from(approvals);
	const [checkpointCounts] = await db
		.select({
			commitmentWakeCheckpointRows: countWhere(
				sql`${checkpoints.scheduleId} = 'commitment-wakes'`,
			).as("commitment_wake_checkpoint_rows"),
		})
		.from(checkpoints);
	const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
	const [cronCounts] = await db
		.select({
			cronLedgerRows: sql<number>`count(*)`
				.mapWith(Number)
				.as("cron_ledger_rows"),
			cronLedgerRowsLast24h: countWhere(sql`${cron.startedAt} >= ${dayAgo}`).as(
				"cron_ledger_rows_last_24h",
			),
		})
		.from(cron);
	return {
		factoryWorkflowsWithSlotGuard:
			skillCounts?.factoryWorkflowsWithSlotGuard ?? 0,
		revokedRunsWithoutRetirement: runCounts?.revokedRunsWithoutRetirement ?? 0,
		runsWithoutRevision: runCounts?.runsWithoutRevision ?? 0,
		latestRunsWithoutRevision: runCounts?.latestRunsWithoutRevision ?? 0,
		submissionsWithoutPhase: submissionCounts?.submissionsWithoutPhase ?? 0,
		openSubmissionsWithoutPhase:
			submissionCounts?.openSubmissionsWithoutPhase ?? 0,
		openWorkflowSubmissionsWithoutEpoch:
			submissionCounts?.openWorkflowSubmissionsWithoutEpoch ?? 0,
		harnessVersionsWithoutOrg: harnessCounts?.harnessVersionsWithoutOrg ?? 0,
		ownerToolApprovalsWithoutDispatchHash:
			approvalCounts?.ownerToolApprovalsWithoutDispatchHash ?? 0,
		repoCommitApprovalsWithoutFingerprint:
			approvalCounts?.repoCommitApprovalsWithoutFingerprint ?? 0,
		commitmentWakeCheckpointRows:
			checkpointCounts?.commitmentWakeCheckpointRows ?? 0,
		cronLedgerRows: cronCounts?.cronLedgerRows ?? 0,
		cronLedgerRowsLast24h: cronCounts?.cronLedgerRowsLast24h ?? 0,
	};
}

/** One stored shape an old display path still handles, and how many rows hold it. */
export interface LegacyDisplayStateRow {
	path: string;
	state: string;
	rows: number;
}

const LEGACY_DELEGATION_PREFIXES = [
	"Delegated tedi returned%",
	"Delegated tedi reported%",
	"Delegated tedi produced%",
	"Delegated tedi failed%",
];

/** Markdown a decision-capture subject can still carry when an older CLI wrote it. */
const MARKDOWN_INLINE = ["**", "`", "~~", "]("];
const MARKDOWN_LEADING = ["#%", "> %", "- %", "* %", "+ %", "[ ] %", "[x] %"];

/**
 * Counts of stored rows still in a shape only an old display path handles
 * (Work 37410d0e). Each count is one aggregate statement across every
 * organization; none returns stored text.
 */
export async function countLegacyDisplayStates(
	db: DbQueryClient,
): Promise<LegacyDisplayStateRow[]> {
	const attempts = coreTable(db, schemaWorkAttempts);
	const interactions = coreTable(db, schemaWorkInteractions);
	const delegationText = (column: SQL) =>
		or(
			...LEGACY_DELEGATION_PREFIXES.map((prefix) =>
				likeText(db, column, prefix),
			),
		);
	const feedSentence = jsonRead(db, attempts.metadata, ["feedSentence"]);
	const subject = sql`${interactions.subject}`;
	const skillRuns = coreTable(db, schemaSkillRuns);
	const artifacts = coreTable(db, schemaTediArtifacts);
	const callCosts = coreTable(db, schemaTediCallCosts);
	const rollups = coreTable(db, schemaBillingCostRollups);
	const skills = coreTable(db, schemaSkillEntries);
	const statements: Array<{
		path: string;
		state: string;
		query: PromiseLike<Array<{ rows: number }>>;
	}> = [
		{
			path: "mcp-28",
			state:
				"attempt summary or feed sentence starts with 'Delegated tedi <verb>'",
			query: db
				.select({ rows: count() })
				.from(attempts)
				.where(
					or(
						delegationText(sql`${attempts.summary}`),
						delegationText(feedSentence),
					),
				),
		},
		{
			path: "clients-20",
			state: "decision-capture subject with Markdown markers",
			query: db
				.select({ rows: count() })
				.from(interactions)
				.where(
					and(
						eq(
							jsonRead(db, interactions.metadata, ["schema"]),
							"tedix.decision-capture.v1",
						),
						or(
							...MARKDOWN_INLINE.map((marker) =>
								containsText(db, subject, marker),
							),
							...MARKDOWN_LEADING.map((pattern) =>
								likeText(db, subject, pattern),
							),
						),
					),
				),
		},
		{
			path: "clients-21",
			state:
				"skill run without revision evidence (legacy_run_missing_revision_evidence)",
			query: db
				.select({ rows: count() })
				.from(skillRuns)
				.where(isNull(skillRuns.skillRevision)),
		},
		{
			path: "clients-21",
			state: "artifact without access classification (unverified_legacy)",
			query: db
				.select({ rows: count() })
				.from(artifacts)
				.where(isNull(artifacts.accessClassification)),
		},
		{
			path: "clients-21",
			state: "call cost with cost basis legacy_estimate",
			query: db
				.select({ rows: count() })
				.from(callCosts)
				.where(sql`${callCosts.costBasis} = 'legacy_estimate'`),
		},
		{
			path: "clients-21",
			state: "cost rollup with cost basis legacy_estimate",
			query: db
				.select({ rows: count() })
				.from(rollups)
				.where(eq(rollups.costBasis, "legacy_estimate")),
		},
		{
			path: "clients-21",
			state: "skill with no lifecycle state",
			query: db
				.select({ rows: count() })
				.from(skills)
				.where(isNull(skills.lifecycleState)),
		},
	];
	const results = [];
	for (const statement of statements) {
		const [row] = await statement.query;
		results.push({
			path: statement.path,
			state: statement.state,
			rows: Number(row?.rows ?? 0),
		});
	}
	return results;
}
export interface WorkLegacyShapeReportRow {
	/** The legacy cohort counted. */
	check: string;
	/** The sweep inventory ids whose removal waits on this count. */
	inventory: string;
	count: number | null;
	/** Set when this count could not be read; the other counts still report. */
	error?: "read_failed" | "deadline";
}

const OPEN_WORK = ["proposed", "accepted"] as const;
const ACTIVE_ATTEMPT_STATES = ["queued", "running", "waiting", "retrying"];
const LEGACY_LANE_HOLD_REASON =
	"An earlier run already recorded a result for this version of the task, so no agent starts it again.";
const LEGACY_RECURRING_PRIORITIES = new Set(["medium", "critical"]);
const BLUEPRINT_PAGE = 200;

async function countRows(db: DbQueryClient, statement: SQL): Promise<number> {
	const [row] = (await db.all(statement)) as Array<{
		legacy_count: number | string | null;
	}>;
	return Number(row?.legacy_count ?? 0);
}

/**
 * Counts of every stored legacy Work shape that a compatibility path still
 * reads (Work 7fb79539): rows only an old writer produced, which a data
 * migration must rewrite before the reader goes. Counts only; returns no row.
 */
export async function readWorkLegacyShapesReport(
	db: DbQueryClient,
	input: { deadline: number },
): Promise<{ rows: WorkLegacyShapeReportRow[]; complete: boolean }> {
	const items = coreTable(db, schemaWorkItems);
	const attempts = coreTable(db, schemaWorkAttempts);
	const evidence = coreTable(db, schemaWorkEvidence);
	const objectives = coreTable(db, schemaTediObjectives);
	const openWork = inArray(items.disposition, [...OPEN_WORK]);
	const counts: Array<{
		check: string;
		inventory: string;
		read: () => Promise<number>;
	}> = [
		{
			check: "work_items.acceptance_contract.claims",
			inventory: "api-rpc-o12, db-42",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${jsonType(db, items.acceptanceContract, ["claims"])} IS NOT NULL`,
				),
		},
		{
			check: "work_items.metadata.executor",
			inventory: "api-rpc-o25",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${jsonType(db, items.metadata, ["executor"])} IS NOT NULL`,
				),
		},
		{
			check: "open work_items.metadata.runBlock capability without capability",
			inventory: "api-rpc-o24",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						openWork,
						sql`${jsonRead(db, items.metadata, ["runBlock", "kind"])} = 'capability'`,
						sql`coalesce(${jsonType(db, items.metadata, ["runBlock", "capability"])}, '') <> 'string'`,
					)}`,
				),
		},
		{
			check: "work_items.work_class NULL (all)",
			inventory: "db-21, db-20",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${isNull(items.workClass)}`,
				),
		},
		{
			check: "work_items.work_class NULL (open)",
			inventory: "db-21, db-20",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(openWork, isNull(items.workClass))}`,
				),
		},
		{
			check: "tedi_objectives.purpose_charter_id NULL",
			inventory: "db-20",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${objectives} WHERE ${isNull(objectives.purposeCharterId)}`,
				),
		},
		{
			check: "work_items.reviewer_lease_expires_at set",
			inventory: "db-43",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${isNotNull(items.reviewerLeaseExpiresAt)}`,
				),
		},
		{
			check: "work_items.admission_spec_revision = 'legacy'",
			inventory: "db-43",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${items.admissionSpecRevision} = 'legacy'`,
				),
		},
		{
			check: "held work_items with the legacy earlier-result lane hold",
			inventory: "db-35",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						eq(items.disposition, "accepted"),
						eq(items.dispatchState, "held"),
						sql`${jsonRead(db, items.metadata, ["laneDispatch", "reason"])} = ${LEGACY_LANE_HOLD_REASON}`,
					)}`,
				),
		},
		{
			check:
				"open work_items carrying retry history across a legacy hold (retryHoldReleasedAtVersion = version)",
			inventory: "db-35",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						openWork,
						sql`${jsonRead(db, items.metadata, ["retryHoldReleasedAtVersion"], "number")} = ${items.version}`,
					)}`,
				),
		},
		{
			check:
				"open work_items whose latest Attempt is an undated deferral (no notBefore or until)",
			inventory: "db-38",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						openWork,
						sql`EXISTS (
							SELECT 1 FROM ${attempts} AS deferred_attempt
							WHERE deferred_attempt.org_id = ${items.orgId}
								AND deferred_attempt.work_item_id = ${items.id}
								AND deferred_attempt.outcome = 'cancelled'
								AND ${jsonRead(db, sql`deferred_attempt.metadata`, ["laneResult", "outcome"])} = 'deferred'
								AND coalesce(${jsonType(db, sql`deferred_attempt.metadata`, ["laneResult", "notBefore"])}, '') <> 'string'
								AND coalesce(${jsonType(db, sql`deferred_attempt.metadata`, ["laneResult", "until"])}, '') <> 'string'
								AND deferred_attempt.attempt_number = (
									SELECT max(latest.attempt_number) FROM ${attempts} AS latest
									WHERE latest.org_id = ${items.orgId} AND latest.work_item_id = ${items.id}
								)
						)`,
					)}`,
				),
		},
		{
			check:
				"work_evidence repository_candidate_publication with the attempt-id claim key",
			inventory: "db-39",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${evidence} WHERE ${and(
						eq(evidence.kind, "repository_candidate_publication"),
						// The legacy key is `repository_candidate_publication:<attempt uuid>:<digest>`;
						// the current one carries a hex digest where the uuid has its dashes.
						sql`substr(${evidence.claimKey}, 1, 33) = 'repository_candidate_publication:'`,
						sql`substr(${evidence.claimKey}, 42, 1) = '-'`,
						sql`substr(${evidence.claimKey}, 70, 1) = ':'`,
					)}`,
				),
		},
		{
			check: "active work_attempts with NULL expires_at",
			inventory: "api-rpc-k9",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${attempts} WHERE ${and(
						// bound-params: fixed constant list of Attempt runtime states
						inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES as never),
						isNull(attempts.expiresAt),
					)}`,
				),
		},
		{
			check: "work_attempts with NULL expires_at (all)",
			inventory: "api-rpc-k9",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${attempts} WHERE ${isNull(attempts.expiresAt)}`,
				),
		},
		{
			check:
				"open work_items held by an unanswered retired runQuestion on the current version",
			inventory: "clients-14",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${and(
						openWork,
						sql`EXISTS (
							SELECT 1 FROM ${attempts} AS question_attempt
							WHERE question_attempt.org_id = ${items.orgId}
								AND question_attempt.work_item_id = ${items.id}
								AND question_attempt.outcome = 'cancelled'
								AND ${jsonType(db, sql`question_attempt.metadata`, ["runQuestion"])} = 'object'
								AND ${jsonRead(db, sql`question_attempt.metadata`, ["dispatchVersion"], "number")} = ${items.version}
								AND coalesce(${jsonRead(db, items.metadata, ["questionContinuation", "attemptId"])}, '') <> question_attempt.id
						)`,
					)}`,
				),
		},
		{
			check: "work_attempts with a retired runQuestion (all)",
			inventory: "clients-14",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${attempts} WHERE ${jsonType(db, attempts.metadata, ["runQuestion"])} IS NOT NULL`,
				),
		},
		{
			check:
				"stale delegation sweep candidates (children without a task contract)",
			inventory: "db-45",
			read: () =>
				countRows(
					db,
					sql`SELECT count(*) AS legacy_count FROM ${items} WHERE ${uncontractedChildWorkItem(db)}`,
				),
		},
		{
			check: "projects.metadata.recurringWork[] on the old priority scale",
			inventory: "api-core-13",
			read: async () => {
				let legacy = 0;
				for await (const project of iterateProjectsWithRecurringWork(db)) {
					const templates = (
						project.metadata as { recurringWork?: unknown } | null
					)?.recurringWork;
					if (!Array.isArray(templates)) continue;
					for (const template of templates)
						if (
							isRecord(template) &&
							typeof template.priority === "string" &&
							LEGACY_RECURRING_PRIORITIES.has(template.priority)
						)
							legacy++;
				}
				return legacy;
			},
		},
	];
	const rows: WorkLegacyShapeReportRow[] = [];
	let complete = true;
	for (const count of counts) {
		if (Date.now() >= input.deadline) {
			complete = false;
			rows.push({
				check: count.check,
				inventory: count.inventory,
				count: null,
				error: "deadline",
			});
			continue;
		}
		try {
			rows.push({
				check: count.check,
				inventory: count.inventory,
				count: await count.read(),
			});
		} catch (error) {
			console.warn("[production-report] legacy shape count failed", {
				check: count.check,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			complete = false;
			rows.push({
				check: count.check,
				inventory: count.inventory,
				count: null,
				error: "read_failed",
			});
		}
	}
	const blueprints = await countLegacyBlueprintRevisions(db, input.deadline);
	if (!blueprints.complete) complete = false;
	rows.push(
		{
			check:
				"os_blueprint_revisions with factory.templates[].acceptanceContract.claims",
			inventory: "api-core-35",
			count: blueprints.complete ? blueprints.claims : null,
			...(blueprints.complete ? {} : { error: blueprints.error }),
		},
		{
			check: "os_blueprint_revisions with factory.maintenance.reviewPolicy",
			inventory: "mcp-22",
			count: blueprints.complete ? blueprints.reviewPolicy : null,
			...(blueprints.complete ? {} : { error: blueprints.error }),
		},
	);
	return { rows, complete };
}

/** Pages every stored blueprint revision and counts the retired keys its reader strips. */
async function countLegacyBlueprintRevisions(
	db: DbQueryClient,
	deadline: number,
): Promise<
	| { complete: true; claims: number; reviewPolicy: number }
	| { complete: false; error: "read_failed" | "deadline" }
> {
	const revisions = coreTable(db, schemaOsBlueprintRevisions);
	let claims = 0;
	let reviewPolicy = 0;
	let afterId: string | undefined;
	try {
		for (;;) {
			if (Date.now() >= deadline) return { complete: false, error: "deadline" };
			const page = await db
				.select({ id: revisions.id, definition: revisions.definition })
				.from(revisions)
				.where(afterId ? gt(revisions.id, afterId) : undefined)
				.orderBy(asc(revisions.id))
				.limit(BLUEPRINT_PAGE);
			for (const revision of page) {
				const definition: unknown =
					typeof revision.definition === "string"
						? JSON.parse(revision.definition)
						: revision.definition;
				const factory = isRecord(definition) ? definition.factory : null;
				if (!isRecord(factory)) continue;
				if (
					Array.isArray(factory.templates) &&
					factory.templates.some(
						(template) =>
							isRecord(template) &&
							isRecord(template.acceptanceContract) &&
							"claims" in template.acceptanceContract,
					)
				)
					claims++;
				if (
					isRecord(factory.maintenance) &&
					"reviewPolicy" in factory.maintenance
				)
					reviewPolicy++;
			}
			if (page.length < BLUEPRINT_PAGE)
				return { complete: true, claims, reviewPolicy };
			afterId = page.at(-1)?.id;
		}
	} catch (error) {
		console.warn("[production-report] blueprint revision count failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return { complete: false, error: "read_failed" };
	}
}
