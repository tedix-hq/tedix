import { and, desc, eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { containsWords } from "../../core-store/pg-sql";
import { recallTerms } from "../memory-graph/lexical-recall-terms";
import { tediRationaleRecords } from "../../schema-pg/tables/tedis";
import { type DecisionReader, decisionReadableBy } from "./readable-by";

type TediRationaleRecord = typeof tediRationaleRecords.$inferSelect;

export interface ListRationaleRecordsOptions {
	reader: DecisionReader;
	orgId?: string;
	tediId?: string;
	category?: string;
	outcomeStatus?: TediRationaleRecord["outcomeStatus"];
	search?: string;
	limit?: number;
	offset?: number;
}

function rationaleListConditions(options: ListRationaleRecordsOptions): SQL[] {
	const conditions: SQL[] = [decisionReadableBy(options.reader)];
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

/**
 * The organization's decisions that share the most words with a question,
 * best first. Any word may match, unlike the search box above: a question
 * holds words the decision never used. English stemming drops "which" and
 * "did" and matches "desk" to "desks". Only the decision itself is matched:
 * adding the reason took 0.75-1.6 s over 50,000 records, this 90-180 ms.
 */
export async function findRationaleRecordsForQuestion(
	db: DbClient,
	options: {
		orgId: string;
		question: string;
		limit: number;
		reader: DecisionReader;
	},
): Promise<TediRationaleRecord[]> {
	const terms = recallTerms(options.question);
	if (!terms.length) return [];
	const match = sql`to_tsquery('english', ${terms.map((term) => `'${term}'`).join(" | ")})`;
	const words = sql`to_tsvector('english', ${tediRationaleRecords.action})`;
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.orgId, options.orgId),
				decisionReadableBy(options.reader),
				sql`${words} @@ ${match}`,
			),
		)
		.orderBy(
			desc(sql`ts_rank(${words}, ${match})`),
			desc(tediRationaleRecords.createdAt),
			desc(tediRationaleRecords.id),
		)
		.limit(options.limit);
}
