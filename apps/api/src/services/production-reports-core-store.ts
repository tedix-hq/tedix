import {
	LEDGER_REPORT_CURSOR_LIMIT,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import {
	explainAgentScorecardReads,
	explainRunnerUsageReads,
} from "@tedix/db/queries/report-explain";
import { readRetentionBacklogReport } from "@tedix/db/queries/retention-backlog-report";
import { readLegacyAppMetadataReport } from "@tedix/db/queries/legacy-app-billing-reports";
import {
	countLegacyDisplayStates,
	readLegacySkillRunFallbacksReport,
} from "@tedix/db/queries/legacy-skill-display-reports";
import { readWorkLegacyShapesReport } from "@tedix/db/queries/work-legacy-shapes-report";
import { readRetiredPluginTablesReport } from "@tedix/db/queries/retired-plugin-tables-report";
import { readUnusedTableCountsReport } from "@tedix/db/queries/unused-table-counts-report";
import {
	countTedisWithoutRuntimeProfile,
	readLedgerTimestampCensusPage,
} from "@tedix/db/queries/tedi-storage-census";
import {
	decryptSecret,
	encryptSecret,
} from "@tedix/db/utils/secrets-encryption";
import {
	readCmsDocsPreflight,
	readColumnFixPreflight,
	readIdentityPreflight,
	readMemoryPreflight,
	readOrganizationStoreCounts,
	readSettingsPolicyPreflight,
} from "@tedix/db/queries/legacy-cleanup-preflight-reports";
import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import {
	listUnreservedTokenCallGroups,
	listUnreservedTokenCallOrganizations,
	readUnreservedTokenCallTotals,
	WALLET_CUTOVER_DAY,
} from "@tedix/db/queries/billing/unreserved-token-calls";
import { MACHINE_FINISHED_CALL_RETENTION_MS } from "@tedix/api-contract/schemas/machine-constants";
import { readMachineHistoryPreflight } from "@tedix/db/queries/machines/tool-calls";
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

export async function runRunnerUsageQueryPlan(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	return planRows(
		input,
		await explainRunnerUsageReads(input.context.db, {
			orgId: input.organizationId,
			now: input.now,
		}),
	);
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

export async function runRetiredPluginTables(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const report = await readRetiredPluginTablesReport(db, {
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

export async function runLedgerTimestampCensus(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { db, env } = input.context;
	const cursorScope = `production-report:legacy_ledger_timestamps:${input.organizationId}`;
	const afterId = input.cursor
		? await decryptSecret(env.SECRETS_MASTER_KEY, cursorScope, input.cursor)
		: undefined;
	const result = await readLedgerTimestampCensusPage(
		db,
		afterId,
		input.deadline - Date.now(),
	);
	const nextCursor =
		result.afterId === null
			? null
			: await encryptSecret(
					env.SECRETS_MASTER_KEY,
					cursorScope,
					result.afterId,
				);
	if (nextCursor && nextCursor.length > LEDGER_REPORT_CURSOR_LIMIT)
		throw new Error("Ledger report cursor exceeds the production report limit");
	return {
		rows: [{ ...result.counts }],
		complete: nextCursor === null,
		nextCursor,
		store: "postgres",
	};
}

export async function runTedisWithoutRuntimeProfile(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { db } = input.context;
	const tedisWithoutRuntimeProfile = await countTedisWithoutRuntimeProfile(
		db,
		input.deadline - Date.now(),
	);
	return {
		rows: [{ tedisWithoutRuntimeProfile }],
		complete: true,
		nextCursor: null,
		store: "postgres",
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

export const runOrganizationStoreCounts = preflightRunner(
	"organization_store_counts",
	readOrganizationStoreCounts,
);
export const runUnusedTableCounts = preflightRunner(
	"unused_table_counts",
	readUnusedTableCountsReport,
);
