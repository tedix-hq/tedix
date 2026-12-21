import { sql, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";
import { sumFlag, wholeSum } from "./provider-health-sql";

export function attributionTotals(
	db: DbClient,
	c: {
		totalTokens: SQLWrapper;
		ownership: SQLWrapper;
		expiredObserved: SQLWrapper;
		billingReservationId: SQLWrapper;
		disposition: SQLWrapper;
		chargeMatch: SQLWrapper;
		holdMatch: SQLWrapper;
		chargeConflict: SQLWrapper;
		holdConflict: SQLWrapper;
	},
) {
	const postgres = coreStore(db) === "postgres";
	const expired = postgres ? sql`${c.expiredObserved} <> 0` : c.expiredObserved;
	const countWhere = (condition: SQLWrapper) =>
		sql<number>`COALESCE(SUM(${sumFlag(db, condition)}),0)`;
	return {
		invalidTokenRows: sql<number>`COALESCE(SUM(${
			postgres
				? sql`CASE WHEN pg_typeof(${c.totalTokens}) NOT IN ('smallint','integer','bigint') OR ${c.totalTokens} < 0 OR ${c.totalTokens} > 9007199254740991 THEN 1 ELSE 0 END`
				: sql`typeof(${c.totalTokens}) <> 'integer' OR ${c.totalTokens} < 0 OR ${c.totalTokens} > 9007199254740991`
		}),0)`.as("invalidTokenRows"),
		totalRows: sql<number>`COUNT(*)`.as("totalRows"),
		totalTokens: wholeSum(db, sql`COALESCE(SUM(${c.totalTokens}),0)`).as(
			"totalTokens",
		),
		unattributedRows: countWhere(sql`${c.ownership} = 'unproven'`).as(
			"unattributedRows",
		),
		unattributedTokens: wholeSum(
			db,
			sql`COALESCE(SUM(CASE WHEN ${c.ownership} = 'unproven' THEN ${c.totalTokens} ELSE 0 END),0)`,
		).as("unattributedTokens"),
		expiredObservedRows: wholeSum(
			db,
			sql`COALESCE(SUM(${c.expiredObserved}),0)`,
		).as("expiredObservedRows"),
		expiredReservations:
			sql<number>`COUNT(DISTINCT CASE WHEN ${expired} THEN ${c.billingReservationId} END)`.as(
				"expiredReservations",
			),
		expiredUnresolvedRows: countWhere(
			sql`${expired} AND ${c.disposition} = 'unresolved'`,
		).as("expiredUnresolvedRows"),
		expiredHeldRows: countWhere(
			sql`${expired} AND ${c.disposition} = 'held'`,
		).as("expiredHeldRows"),
		expiredSettledRows: countWhere(
			sql`${expired} AND ${c.disposition} = 'settled'`,
		).as("expiredSettledRows"),
		relationshipUnprovenRows: countWhere(
			sql`${c.disposition} = 'relationship_unproven'`,
		).as("relationshipUnprovenRows"),
		historicalHoldRows: countWhere(sql`${c.chargeMatch} AND ${c.holdMatch}`).as(
			"historicalHoldRows",
		),
		conflictingReceiptRows: countWhere(
			sql`${c.chargeConflict} OR ${c.holdConflict}`,
		).as("conflictingReceiptRows"),
	};
}

type AttributionRow = Record<
	keyof ReturnType<typeof attributionTotals>,
	number
> & {
	totalGroups: number;
	provider: string | null;
	ownership: string | null;
	pricing: string | null;
	disposition: string | null;
	rowCount: number | null;
	tokens: number | null;
};

function count(value: number) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new Error("Invalid provider attribution health aggregate");
	return value;
}

export function formatAttributionHealth(rows: AttributionRow[]) {
	const row = rows[0]!;
	if (row.invalidTokenRows !== 0)
		throw new Error("Invalid provider attribution health source tokens");
	const groups = rows
		.filter((group) => group.ownership !== null)
		.map((group) => ({
			provider: group.provider!,
			ownership: group.ownership!,
			pricing: group.pricing!,
			disposition: group.disposition!,
			rowCount: count(group.rowCount!),
			tokens: count(group.tokens!),
		}));
	return {
		totalRows: count(row.totalRows),
		totalTokens: count(row.totalTokens),
		unattributedRows: count(row.unattributedRows),
		unattributedTokens: count(row.unattributedTokens),
		expiredObservedRows: count(row.expiredObservedRows),
		expiredReservations: count(row.expiredReservations),
		expiredUnresolvedRows: count(row.expiredUnresolvedRows),
		expiredHeldRows: count(row.expiredHeldRows),
		expiredSettledRows: count(row.expiredSettledRows),
		relationshipUnprovenRows: count(row.relationshipUnprovenRows),
		historicalHoldRows: count(row.historicalHoldRows),
		conflictingReceiptRows: count(row.conflictingReceiptRows),
		omittedGroupCount: Math.max(0, count(row.totalGroups) - groups.length),
		groups,
	};
}
