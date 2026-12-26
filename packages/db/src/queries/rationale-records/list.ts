import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { containsWords } from "../../core-store/pg-sql";
import { tediRationaleRecords } from "../../schema-pg/core";

type TediRationaleRecord = typeof tediRationaleRecords.$inferSelect;

export interface ListRationaleRecordsOptions {
	orgId?: string;
	tediId?: string;
	category?: string;
	outcomeStatus?: TediRationaleRecord["outcomeStatus"];
	search?: string;
	limit?: number;
	offset?: number;
}

function rationaleListConditions(options: ListRationaleRecordsOptions): SQL[] {
	const conditions: SQL[] = [];
	if (options.orgId) {
		conditions.push(eq(tediRationaleRecords.orgId, options.orgId));
	}
	if (options.tediId) {
		conditions.push(eq(tediRationaleRecords.tediId, options.tediId));
	}
	if (options.category) {
		conditions.push(eq(tediRationaleRecords.category, options.category));
	}
	if (options.outcomeStatus) {
		conditions.push(
			eq(tediRationaleRecords.outcomeStatus, options.outcomeStatus),
		);
	}
	if (options.search) {
		conditions.push(
			...containsWords(
				sql`lower(${tediRationaleRecords.action} || ' ' || ${tediRationaleRecords.rationale})`,
				options.search,
			),
		);
	}
	return conditions;
}

/** List rationale records with optional filters and pagination. */
export async function listRationaleRecords(
	db: DbClient,
	options: ListRationaleRecordsOptions,
): Promise<{ data: TediRationaleRecord[]; total: number }> {
	const { limit = 50, offset = 0 } = options;
	const conditions = rationaleListConditions(options);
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
		db.$count(tediRationaleRecords, whereClause),
	]);

	return { data, total };
}
