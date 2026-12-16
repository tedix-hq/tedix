import {
	and,
	count,
	desc,
	eq,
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
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	coreStore,
	insertionSequence,
	jsonType,
	likeText,
} from "../core-store/dialect";
import { apps as schemaApps } from "../schema/apps";
import {
	billingSettlementCursors as schemaBillingSettlementCursors,
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageQuarantines as schemaBillingUsageQuarantines,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../schema/billing-usage";
import { billingCostRollups as schemaBillingCostRollups } from "../schema/billing-cost-rollups";
import { appCatalogSyncLogs as schemaAppCatalogSyncLogs } from "../schema/catalog";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../schema/provider-executions";
import { tediCallCosts as schemaTediCallCosts } from "../schema/tedis";
import { aggregateEntryMissingAppId } from "./app-reference-maintenance";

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
