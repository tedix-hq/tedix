import { and, asc, eq, gte } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	dispatcherHealthReports as d1DispatcherHealthReports,
	type DispatcherHealthReportRow,
	type NewDispatcherHealthReportRow,
} from "../../schema/dispatcher-health";

export type UpsertDispatcherHealthReportParams = Omit<
	NewDispatcherHealthReportRow,
	"orgId"
> & { orgId: string };

/** Replace one reporter's current snapshot for one executor lane. */
export async function upsertDispatcherHealthReport(
	db: DbQueryClient,
	params: UpsertDispatcherHealthReportParams,
): Promise<DispatcherHealthReportRow> {
	const dispatcherHealthReports = coreTable(db, d1DispatcherHealthReports);
	const [row] = await db
		.insert(dispatcherHealthReports)
		.values(params)
		.onConflictDoUpdate({
			target: [
				dispatcherHealthReports.orgId,
				dispatcherHealthReports.reporterId,
				dispatcherHealthReports.executor,
				dispatcherHealthReports.lane,
			],
			set: {
				running: params.running,
				observedAt: params.observedAt,
				reportedAt: params.reportedAt,
				lastAdmissionAt: params.lastAdmissionAt ?? null,
				topReason: params.topReason ?? null,
				topReasonCount: params.topReasonCount ?? null,
				duty: params.duty ?? null,
				machineName: params.machineName ?? null,
				cliVersion: params.cliVersion ?? null,
				machineTools: params.machineTools ?? null,
				reportedBy: params.reportedBy ?? null,
				rulesSkillId: params.rulesSkillId ?? null,
			},
		})
		.returning();
	if (!row) throw new Error("Dispatcher health report upsert returned no row");
	return row;
}

/** Dispatcher lane snapshots for one organization, optionally bounded by server report time. */
export function listDispatcherHealthReports(
	db: DbQueryClient,
	orgId: string,
	reportedSince?: string,
): Promise<DispatcherHealthReportRow[]> {
	const dispatcherHealthReports = coreTable(db, d1DispatcherHealthReports);
	return db
		.select()
		.from(dispatcherHealthReports)
		.where(
			and(
				eq(dispatcherHealthReports.orgId, orgId),
				reportedSince === undefined
					? undefined
					: gte(dispatcherHealthReports.reportedAt, reportedSince),
			),
		)
		.orderBy(
			asc(dispatcherHealthReports.executor),
			asc(dispatcherHealthReports.lane),
			asc(dispatcherHealthReports.reporterId),
		);
}
