import {
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import { readCutoverLossReport } from "@tedix/db/queries/cutover-loss-report";
import {
	explainAgentScorecardReads,
	explainPageReads,
} from "@tedix/db/queries/report-explain";
import { readRetentionBacklogReport } from "@tedix/db/queries/retention-backlog-report";
import { readLegacyAppMetadataReport } from "@tedix/db/queries/legacy-app-billing-reports";
import {
	countLegacyDisplayStates,
	readLegacySkillRunFallbacksReport,
} from "@tedix/db/queries/legacy-skill-display-reports";
import { readWorkLegacyShapesReport } from "@tedix/db/queries/work-legacy-shapes-report";
import {
	readCmsDocsPreflight,
	readColumnFixPreflight,
	readGraphRepairState,
	readIdentityPreflight,
	readLeftoverTablePreflight,
	readMemoryPreflight,
	readOrganizationStoreCounts,
	readSettingsPolicyPreflight,
} from "@tedix/db/queries/legacy-cleanup-preflight-reports";
import { readWidgetEventLogCounts } from "@tedix/db/queries/legacy-cleanup-preflight/leftover-tables";
import { createLogPartitionClient, getLogStores } from "@tedix/db/log-stores";
import { readDuplicateIndexes } from "@tedix/db/queries/duplicate-index-report";
import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import {
	listUnreservedTokenCallGroups,
	listUnreservedTokenCallOrganizations,
	readUnreservedTokenCallTotals,
	WALLET_CUTOVER_DAY,
} from "@tedix/db/queries/billing/unreserved-token-calls";
import { MACHINE_FINISHED_CALL_RETENTION_MS } from "@tedix/api-contract/schemas/machine-constants";
import { readMachineHistoryPreflight } from "@tedix/db/queries/machines/tool-calls";
import { readAgentUsage } from "./agent-usage";
import { organizationMachineRuntime } from "./organization-machine";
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

export async function runScorecardQueryPlan(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	return planRows(
		input,
		await explainAgentScorecardReads(input.context.db, {
			orgId: input.organizationId,
			now: input.now,
		}),
	);
}

export async function runPageReadPlans(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	return planRows(
		input,
		await explainPageReads(input.context.db, {
			orgId: input.organizationId,
			now: input.now,
		}),
	);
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

function planRows(
	input: ProductionReportRunInput,
	plans: Array<{ name: string; plan: string[] }>,
): ProductionReportRun {
	const db = input.context.db;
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

export async function runLegacySkillRunFallbacks(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	return {
		rows: [{ ...(await readLegacySkillRunFallbacksReport(db, input.now)) }],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

export async function runLegacyDisplayStates(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const rows = await countLegacyDisplayStates(db);
	return {
		rows: rows.map((row) => ({ ...row })),
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

export async function runWorkLegacyShapes(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const report = await readWorkLegacyShapesReport(db, {
		deadline: input.deadline,
	});
	return {
		rows: report.rows.map((row) => ({ ...row })),
		complete: report.complete,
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

export const runSettingsPolicyPreflight = preflightRunner(
	"legacy_settings_policy_preflight",
	readSettingsPolicyPreflight,
);
export const runColumnFixPreflight = preflightRunner(
	"legacy_column_fix_preflight",
	readColumnFixPreflight,
);
export const runIdentityPreflight = preflightRunner(
	"legacy_identity_preflight",
	readIdentityPreflight,
);
export const runMemoryPreflight = preflightRunner(
	"legacy_memory_preflight",
	readMemoryPreflight,
);
export const runCmsDocsPreflight = preflightRunner(
	"legacy_cms_docs_preflight",
	readCmsDocsPreflight,
);
export async function runMachineHistoryPreflight(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const runtime = organizationMachineRuntime(input.context.env);
	const { calls, leases } = await readMachineHistoryPreflight(input.context.db);
	// The organization's store deletes a call 30 days after it finished.
	const cutoff = new Date(
		input.now.getTime() - MACHINE_FINISHED_CALL_RETENTION_MS,
	).toISOString();
	const kept = calls.filter(
		(call) => call.finishedAt === null || call.finishedAt >= cutoff,
	);
	let sharedOnly = 0;
	for (const [orgId, rows] of Map.groupBy(kept, (row) => row.orgId)) {
		for (let offset = 0; offset < rows.length; offset += 500) {
			if (Date.now() >= input.deadline)
				throw new Error("Machine history report timed out");
			const ids = rows.slice(offset, offset + 500).map((row) => row.id);
			const copied = await runtime.organizationMachineCallCoverage({
				orgId,
				ids,
			});
			if (!Number.isInteger(copied) || copied < 0 || copied > ids.length)
				throw new Error("Invalid machine history count");
			sharedOnly += ids.length - copied;
		}
	}
	return {
		rows: [
			{
				sharedCalls: calls.length,
				pastRetention: calls.length - kept.length,
				sharedOnly,
				...leases,
			},
		],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}

/** The findings can pass one call's row limit; the cursor is a row offset. */
export async function runCutoverLossAccounting(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const all = await readCutoverLossReport(input.context.db, {
		now: input.now,
		deadline: input.deadline,
	});
	const offset = Number(input.cursor ?? 0);
	const end = offset + PRODUCTION_REPORT_ROW_LIMIT;
	return {
		rows: all.slice(offset, end),
		complete: end >= all.length,
		nextCursor: end >= all.length ? null : String(end),
		store: "postgres",
	};
}

export const runOrganizationStoreCounts = preflightRunner(
	"organization_store_counts",
	readOrganizationStoreCounts,
);

export const runGraphRepairState = preflightRunner(
	"graph_repair_state",
	readGraphRepairState,
);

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
	const [primary, cached] = await Promise.all([
		readDuplicateIndexes(db),
		withCachedCoreRead(
			env,
			db,
			"production_report.duplicate_indexes",
			readDuplicateIndexes,
		),
	]);
	return {
		// Without a replica the second read reaches the primary again.
		rows: [...primary, ...cached.filter((row) => row.server === "replica")],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}
