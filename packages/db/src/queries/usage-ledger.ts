import {
	normalizeEffectiveCallCost,
	effectiveCallCostsRelation,
	providerCostEvidenceProjection,
	sourceRetiredProjection,
} from "./billing/effective-call-costs";
import {
	and,
	desc,
	eq,
	gte,
	lt,
	lte,
	ne,
	or,
	getColumns,
	type SQL,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import { mergeLogStoreRows, readLogStores } from "../utils/log-store";
import { tediCallCosts as logCosts } from "../schema/tedi-usage";
import { coreStore } from "../core-store/dialect";
import { tedis as logTedis } from "../schema/tedis";
import {
	tediCallCosts as coreCosts,
	tedis as coreTedis,
} from "../schema-pg/core";

export interface UsageLedgerFilters {
	organizationId: string;
	from?: string;
	to?: string;
	tediId?: string;
	source?: string;
	model?: string;
	includeUnattributed?: boolean;
	limit?: number;
	cursor?: {
		snapshotAt: string;
		id: string;
	};
}

export async function listOrgCallCostLedger(
	db: DbClient,
	filters: UsageLedgerFilters,
) {
	const stores = getLogStores(db);
	if (!stores) return readOrgCallCostLedger(db, filters);
	const conditions = callCostLedgerConditions(filters, logCosts);
	const pages = await readLogStores(
		db,
		async (store) => {
			if (store === stores.main)
				return readOrgCallCostLedger(stores.main, filters);
			const rows = await store
				.select()
				.from(logCosts)
				.where(and(...conditions))
				.orderBy(desc(logCosts.snapshotAt), desc(logCosts.id))
				.limit(filters.limit ?? 500);
			// Hydrate small pages in main so tedis and reviewed evidence keep their
			// existing join semantics; a logs partition holds neither parent table.
			const hydrated: Awaited<ReturnType<typeof readOrgCallCostLedger>> = [];
			for (let start = 0; start < rows.length; start += 100) {
				hydrated.push(
					...(await readOrgCallCostLedger(
						stores.main,
						filters,
						effectiveCallCostsRelation(
							rows.slice(start, start + 100),
							stores.main,
						),
					)),
				);
			}
			return hydrated;
		},
		{ from: filters.from, to: filters.to },
	);
	return mergeLogStoreRows(pages ?? [], {
		compare: (a, b) =>
			b.snapshotAt.localeCompare(a.snapshotAt) || b.id.localeCompare(a.id),
		limit: filters.limit ?? 500,
	});
}

function callCostLedgerConditions(
	filters: UsageLedgerFilters,
	tediCallCosts: typeof coreCosts | typeof logCosts,
): SQL[] {
	// Organization attribution is stamped directly on gateway rows. Do not infer
	// it through tedis: kernel rows and valid org-attributed rows without a tedi
	// would disappear behind an inner join.
	const conditions: SQL[] = [eq(tediCallCosts.orgId, filters.organizationId)];

	if (filters.from)
		conditions.push(gte(tediCallCosts.snapshotAt, filters.from));
	if (filters.to) conditions.push(lte(tediCallCosts.snapshotAt, filters.to));
	if (filters.tediId) conditions.push(eq(tediCallCosts.tediId, filters.tediId));
	if (filters.source) conditions.push(eq(tediCallCosts.source, filters.source));
	if (filters.model) {
		// People see provider deployment ids (us.amazon.nova-micro-v1:0) in the
		// chat picker and on provider cards; rows store the normalized model.
		conditions.push(
			or(
				eq(tediCallCosts.model, filters.model),
				eq(tediCallCosts.deployment, filters.model),
			)!,
		);
	}
	if (filters.includeUnattributed === false) {
		// "unattributed" is now a sessionType value (no tedi/kernel metadata on the
		// source gateway log row), not a sentinel `source` string.
		conditions.push(ne(tediCallCosts.sessionType, "unattributed"));
	}
	if (filters.cursor) {
		conditions.push(
			or(
				lt(tediCallCosts.snapshotAt, filters.cursor.snapshotAt),
				and(
					eq(tediCallCosts.snapshotAt, filters.cursor.snapshotAt),
					lt(tediCallCosts.id, filters.cursor.id),
				),
			)!,
		);
	}

	return conditions;
}

async function readOrgCallCostLedger(
	db: DbClient,
	filters: UsageLedgerFilters,
	relation = effectiveCallCostsRelation(undefined, db),
) {
	const postgres = coreStore(db) === "postgres";
	const tediCallCosts = postgres ? coreCosts : logCosts;
	const tedis = postgres ? coreTedis : logTedis;
	const conditions = callCostLedgerConditions(filters, tediCallCosts);
	// The insertion sequence belongs to core settlement, not the public ledger.
	const { sequence: _sequence, ...columns } = getColumns(coreCosts);
	const rows = await db
		.select({
			...(postgres ? columns : getColumns(logCosts)),
			providerCostEvidence: providerCostEvidenceProjection,
			sourceRetired: sourceRetiredProjection,
			tediName: tedis.name,
			tediSlug: tedis.slug,
		})
		.from(relation)
		.leftJoin(
			tedis,
			and(
				eq(tediCallCosts.tediId, tedis.id),
				eq(tediCallCosts.orgId, tedis.organizationId),
			),
		)
		.where(and(...conditions))
		.orderBy(desc(tediCallCosts.snapshotAt), desc(tediCallCosts.id))
		.limit(filters.limit ?? 500);
	return rows.map(normalizeEffectiveCallCost);
}

export type OrgCallCostLedgerRow = Awaited<
	ReturnType<typeof listOrgCallCostLedger>
>[number];
