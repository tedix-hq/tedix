/** Reads of recorded historical exposures and decisions. */
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	billingHistoricalDecisions as schemaBillingHistoricalDecisions,
	billingHistoricalExposures as schemaBillingHistoricalExposures,
} from "../../schema/billing-provider-costs";
import { historicalRequestHash } from "./historical-request-hash";

export async function listHistoricalExposures(
	db: DbQueryClient,
	organizationId: string,
	tediId: string,
) {
	const exposures = coreTable(db, schemaBillingHistoricalExposures);
	return db
		.select()
		.from(exposures)
		.where(
			and(
				eq(exposures.organizationId, organizationId),
				eq(exposures.tediId, tediId),
			),
		)
		.orderBy(asc(exposures.id));
}
export async function historicalExposureSet(
	db: DbQueryClient,
	organizationId: string,
	tediId: string,
) {
	const rows = await listHistoricalExposures(db, organizationId, tediId);
	return {
		rows,
		hash: await historicalRequestHash(rows.map((r) => [r.id, r.requestHash])),
		revision: rows.length,
	};
}
export async function latestHistoricalDecision(
	db: DbQueryClient,
	org: string,
	tediId: string,
) {
	const decisions = coreTable(db, schemaBillingHistoricalDecisions);
	const [row] = await db
		.select()
		.from(decisions)
		.where(and(eq(decisions.organizationId, org), eq(decisions.tediId, tediId)))
		.orderBy(sql`${decisions.revision} DESC`)
		.limit(1);
	return row ?? null;
}

export async function getHistoricalDecisionOperation(
	db: DbQueryClient,
	organizationId: string,
	tediId: string,
	operationId: string,
) {
	const decisions = coreTable(db, schemaBillingHistoricalDecisions);
	const [row] = await db
		.select()
		.from(decisions)
		.where(
			and(
				eq(decisions.organizationId, organizationId),
				eq(decisions.tediId, tediId),
				eq(decisions.operationId, operationId),
			),
		)
		.limit(1);
	return row ?? null;
}
