import {
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import { explainPageReads } from "@tedix/db/queries/report-explain";
import { readRetentionBacklogReport } from "@tedix/db/queries/retention-backlog-report";
import { readLegacyAppMetadataReport } from "@tedix/db/queries/legacy-app-billing-reports";
import {
	readCmsDocsPreflight,
	readApiBranchPreflight,
	readLeftoverTablePreflight,
} from "@tedix/db/queries/legacy-cleanup-preflight-reports";
import { readWidgetEventLogCounts } from "@tedix/db/queries/legacy-cleanup-preflight/leftover-tables";
import { createLogPartitionClient, getLogStores } from "@tedix/db/log-stores";
import {
	readCatalogSearchIndexes,
	readDuplicateIndexes,
} from "@tedix/db/queries/duplicate-index-report";
import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import {
	readProviderExecutionTransportConstraintStatus,
	readProviderExecutionTransportTraffic,
	readProviderExecutionTransportPreflight,
} from "@tedix/db/queries/provider-execution-transport-preflight";
import {
	listUnreservedTokenCallGroups,
	listUnreservedTokenCallOrganizations,
	readUnreservedTokenCallTotals,
	WALLET_CUTOVER_DAY,
} from "@tedix/db/queries/billing/unreserved-token-calls";
import { readAgentUsage } from "./agent-usage";
import type { BaseContext } from "../rpc/context";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

export async function runRetentionBacklog(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const report = await readRetentionBacklogReport(db, {
		now: input.now,
		deadline: input.deadline,
	});
	return {
		rows: report.rows.map((row) => ({ ...row })),
		complete: report.complete,
		nextCursor: null,
		store: "postgres",
	};
}

export async function runPageReadPlans(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const plans = await explainPageReads(input.context.db, {
		orgId: input.organizationId,
		now: input.now,
	});
	return {
		// A report cell holds at most 200 lines of 500 characters; an id list
		// in an index condition is longer.
		rows: plans.map((plan) => ({
			statement: plan.name,
			plan: plan.plan
				.slice(0, 200)
				.map((line) => (line.length > 500 ? `${line.slice(0, 499)}…` : line)),
		})),
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

/** The figures stay here: a report row holds timings only. */
export async function runUsagePageTimings(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const rows: ProductionReportRow[] = [];
	let slowestMs = 0;
	while (rows.length < 10 && Date.now() + slowestMs < input.deadline) {
		const { timings } = await readAgentUsage(
			input.context,
			input.organizationId,
			{ period: "7d" },
		);
		slowestMs = Math.max(slowestMs, timings.wallMs);
		rows.push({ open: rows.length + 1, ...timings });
	}
	return {
		rows,
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

export async function runLegacyAppMetadataShapes(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	return {
		rows: [{ ...(await readLegacyAppMetadataReport(db)) }],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

export async function runUnreservedTokenCalls(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const window = { sinceInclusive: WALLET_CUTOVER_DAY };
	const rows: ProductionReportRow[] = [];
	const totals = await readUnreservedTokenCallTotals(db, window);
	rows.push({ check: "totals", ...totals });
	if (Date.now() >= input.deadline)
		return { rows, complete: false, nextCursor: null, store: "postgres" };
	const paths = await listUnreservedTokenCallGroups(db, window, {
		limit: 120,
	});
	rows.push(...paths.groups.map((group) => ({ check: "by_path", ...group })));
	if (Date.now() >= input.deadline)
		return { rows, complete: false, nextCursor: null, store: "postgres" };
	const orgs = await listUnreservedTokenCallOrganizations(db, window, {
		limit: 60,
	});
	rows.push(
		...orgs.organizations.map((org) => ({ check: "by_organization", ...org })),
	);
	return {
		rows,
		complete:
			Date.now() < input.deadline &&
			paths.totalGroups <= paths.groups.length &&
			orgs.totalOrganizations <= orgs.organizations.length,
		nextCursor: null,
		store: "postgres",
	};
}

function preflightRunner(
	label: string,
	read: (
		db: BaseContext["db"],
		input: { deadline: number; now: Date },
	) => Promise<{ rows: ProductionReportRow[]; complete: boolean }>,
) {
	return async (
		input: ProductionReportRunInput,
	): Promise<ProductionReportRun> => {
		const { rows, complete, store } = await withCachedCoreRead(
			input.context.env,
			input.context.db,
			`production_report.${label}`,
			async (db) => ({
				...(await read(db, { deadline: input.deadline, now: input.now })),
				store: "postgres",
			}),
		);
		return { rows, complete, nextCursor: null, store };
	};
}

export const runCmsDocsPreflight = preflightRunner(
	"legacy_cms_docs_preflight",
	readCmsDocsPreflight,
);

export const runApiBranchPreflight = preflightRunner(
	"api_branch_preflight",
	readApiBranchPreflight,
);

function withProviderExecutionTransportReplica<T>(
	input: ProductionReportRunInput,
	reportId: string,
	read: (db: BaseContext["db"]) => Promise<T>,
): Promise<T> {
	const { db, env } = input.context;
	const connectionString = env.CORE_HYPERDRIVE_CACHED?.connectionString;
	if (!connectionString)
		throw new Error("Missing the read-only Postgres replica binding");
	return withCachedCoreRead(
		{ CORE_HYPERDRIVE_CACHED: { connectionString } },
		db,
		`production_report.${reportId}`,
		read,
	);
}

export async function runProviderExecutionTransportConstraintStatus(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const rows = await withProviderExecutionTransportReplica(
		input,
		"provider_execution_transport_constraint",
		async (readDb) => {
			const [status, traffic] = await readDb.batch([
				readProviderExecutionTransportConstraintStatus(readDb),
				readProviderExecutionTransportTraffic(readDb, input.now),
			]);
			return [
				...status.map((row) => ({ check: "constraint", ...row })),
				...traffic.map((row) => ({ check: "traffic", ...row })),
			];
		},
	);
	return {
		rows,
		complete: Date.now() < input.deadline,
		nextCursor: null,
		store: "postgres",
	};
}

export async function runProviderExecutionTransportPreflight(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { database, groups } = await withProviderExecutionTransportReplica(
		input,
		"provider_execution_transport_preflight",
		(readDb) =>
			readProviderExecutionTransportPreflight(
				readDb,
				PRODUCTION_REPORT_ROW_LIMIT,
			),
	);
	return {
		rows: [{ check: "database", ...database }, ...groups],
		complete: Date.now() < input.deadline,
		nextCursor: null,
		store: "postgres",
	};
}

const readLeftoverTables = preflightRunner(
	"leftover_table_preflight",
	readLeftoverTablePreflight,
);

/** Deletion-only bindings are sealed logs databases readers no longer open. */
export async function runLeftoverTablePreflight(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { db, env } = input.context;
	const partitions = [
		...(getLogStores(db)?.partitions ?? []),
		...Object.entries(env)
			.filter(([name]) => /^DELETION_LOGS_DB_\d+$/.test(name))
			.map(([binding, value]) => ({
				binding,
				db: createLogPartitionClient(value as D1Database),
			})),
	];
	const [core, logs] = await Promise.all([
		readLeftoverTables(input),
		readWidgetEventLogCounts(partitions, { deadline: input.deadline }),
	]);
	return {
		...core,
		rows: [...core.rows, ...logs.rows],
		complete: core.complete && logs.complete,
	};
}

/** Each server counts its own index use, so the primary and the replica are both read. */
export async function runDuplicateIndexes(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { db, env } = input.context;
	const read = async (client: typeof db) => [
		...(await readCatalogSearchIndexes(client)),
		...(await readDuplicateIndexes(client)),
	];
	const [primary, cached] = await Promise.all([
		read(db),
		withCachedCoreRead(env, db, "production_report.duplicate_indexes", read),
	]);
	return {
		// Without a replica the second read reaches the primary again.
		rows: [...primary, ...cached.filter((row) => row.server === "replica")],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}
