import { and, asc, eq, gte, lte } from "drizzle-orm";
import { noteWorkItemChange } from "../../core-store/work-change";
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

function linkedWorkObservations(
	report: Pick<DispatcherHealthReportRow, "duty" | "running"> | undefined,
) {
	const facts = new Map<string, unknown[]>();
	if (!report) return facts;
	for (const { id, phase, nativeActivity } of report.duty?.activity?.current ??
		[])
		facts.set(id, [report.running, phase, nativeActivity]);
	for (const { workItemId, reason, since, retryAt } of report.duty?.skips
		?.entries ?? [])
		facts.set(workItemId, [
			...(facts.get(workItemId) ?? []),
			reason,
			since,
			retryAt,
		]);
	return facts;
}

/** Replace one reporter's current snapshot for one executor lane. */
export async function upsertDispatcherHealthReport(
	db: DbQueryClient,
	params: UpsertDispatcherHealthReportParams,
): Promise<DispatcherHealthReportRow> {
	const dispatcherHealthReports = coreTable(db, d1DispatcherHealthReports);
	const sameLane = and(
		eq(dispatcherHealthReports.orgId, params.orgId),
		eq(dispatcherHealthReports.reporterId, params.reporterId),
		eq(dispatcherHealthReports.executor, params.executor),
		eq(dispatcherHealthReports.lane, params.lane),
	);
	const readLane = () =>
		db.select().from(dispatcherHealthReports).where(sameLane).limit(1);
	const [previous] = await readLane();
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
			setWhere: lte(dispatcherHealthReports.observedAt, params.observedAt),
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
	if (!row) {
		const [current] = await readLane();
		if (!current)
			throw new Error("Dispatcher health report upsert returned no row");
		return current;
	}
	const before = linkedWorkObservations(previous);
	const after = linkedWorkObservations(row);
	for (const id of new Set([...before.keys(), ...after.keys()])) {
		if (JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)))
			noteWorkItemChange(params.orgId, id);
	}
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
