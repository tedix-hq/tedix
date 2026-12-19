import { and, desc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type OutcomeStatus,
	rationaleOrgCounts as schemaRationaleOrgCounts,
	type TediRationaleRecord,
	tediRationaleRecords as schemaTediRationaleRecords,
} from "../../schema/rationale-records";

export interface ListRationaleRecordsOptions {
	orgId?: string;
	tediId?: string;
	category?: string;
	outcomeStatus?: OutcomeStatus;
	limit?: number;
	offset?: number;
}

function rationaleListConditions(
	table: typeof schemaTediRationaleRecords,
	options: ListRationaleRecordsOptions,
): ReturnType<typeof eq>[] {
	const conditions: ReturnType<typeof eq>[] = [];
	if (options.orgId) {
		conditions.push(eq(table.orgId, options.orgId));
	}
	if (options.tediId) {
		conditions.push(eq(table.tediId, options.tediId));
	}
	if (options.category) {
		conditions.push(eq(table.category, options.category));
	}
	if (options.outcomeStatus) {
		conditions.push(eq(table.outcomeStatus, options.outcomeStatus));
	}
	return conditions;
}

/** List rationale records with optional filters and pagination. */
export async function listRationaleRecords(
	db: DbClient,
	options: ListRationaleRecordsOptions,
): Promise<{ data: TediRationaleRecord[]; total: number }> {
	const rationaleOrgCounts = coreTable(db, schemaRationaleOrgCounts);
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const { orgId, limit = 50, offset = 0 } = options;
	const conditions = rationaleListConditions(tediRationaleRecords, options);
	const whereClause = and(...conditions);

	const [data, total] = await Promise.all([
		db
			.select()
			.from(tediRationaleRecords)
			.where(whereClause)
			.orderBy(
				desc(tediRationaleRecords.createdAt),
				desc(tediRationaleRecords.id),
			)
			.limit(limit)
			.offset(offset),
		// D1 triggers maintain the org count table; Postgres has none, so it counts.
		orgId && conditions.length === 1 && coreStore(db) === "d1"
			? db
					.select({ total: rationaleOrgCounts.total })
					.from(rationaleOrgCounts)
					.where(eq(rationaleOrgCounts.orgId, orgId))
					.then((rows) => rows[0]?.total ?? 0)
			: db.$count(tediRationaleRecords, whereClause),
	]);

	return { data, total };
}
