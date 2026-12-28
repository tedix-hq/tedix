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
import {
	archiveColumnFilter,
	mergeLogStoreRows,
	readArchivedLogRows,
	readLogStoresAndArchives,
} from "../utils/log-store";
import { tediCallCosts as partitionCosts } from "../schema/tedi-usage";
import { tediCallCosts, tedis } from "../schema-pg/tables/tedis";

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
	const conditions = callCostLedgerConditions(filters, partitionCosts);
	// Hydrate small pages in main so tedis and reviewed evidence keep their
	// existing join semantics; historical stores hold neither parent table.
	const hydrate = async (rows: (typeof partitionCosts.$inferSelect)[]) => {
		const hydrated: Awaited<ReturnType<typeof readOrgCallCostLedger>> = [];
		for (let start = 0; start < rows.length; start += 100) {
			hydrated.push(
				...(await readOrgCallCostLedger(
					stores.main,
					filters,
					effectiveCallCostsRelation(rows.slice(start, start + 100)),
				)),
			);
		}
		return hydrated;
	};
	const { cursor } = filters;
	const pages = await readLogStoresAndArchives(
		db,
		async (store) => {
			if (store === stores.main)
				return readOrgCallCostLedger(stores.main, filters);
			const rows = await store
				.select()
				.from(partitionCosts)
				.where(and(...conditions))
				.orderBy(desc(partitionCosts.snapshotAt), desc(partitionCosts.id))
				.limit(filters.limit ?? 500);
			return hydrate(rows);
		},
		{
			from: filters.from,
			to: filters.to,
			readArchive: async (source) =>
				hydrate(
					await readArchivedLogRows<typeof partitionCosts.$inferSelect>(
						source,
						{
							table: "tedi_call_costs",
							ownerId: filters.organizationId,
							from: filters.from,
							to: filters.to,
							cursor: cursor && `${cursor.snapshotAt}\u0000${cursor.id}`,
							order: "desc",
							limit: filters.limit ?? 500,
							filters: {
								...archiveColumnFilter("tedi_id", filters.tediId),
								...archiveColumnFilter("source", filters.source),
								...(filters.includeUnattributed === false
									? { session_type: { notIn: ["unattributed"] } }
									: {}),
							},
						},
						(row) =>
							!filters.model ||
							row.model === filters.model ||
							row.deployment === filters.model,
					),
				),
		},
	);
	return mergeLogStoreRows(pages ?? [], {
		compare: (a, b) =>
			b.snapshotAt.localeCompare(a.snapshotAt) || b.id.localeCompare(a.id),
		limit: filters.limit ?? 500,
	});
}

function callCostLedgerConditions(
	filters: UsageLedgerFilters,
	costs: typeof tediCallCosts | typeof partitionCosts,
): SQL[] {
	// Organization attribution is stamped directly on gateway rows. Do not infer
	// it through tedis: kernel rows and valid org-attributed rows without a tedi
	// would disappear behind an inner join.
	const conditions: SQL[] = [eq(costs.orgId, filters.organizationId)];

	if (filters.from) conditions.push(gte(costs.snapshotAt, filters.from));
	if (filters.to) conditions.push(lte(costs.snapshotAt, filters.to));
	if (filters.tediId) conditions.push(eq(costs.tediId, filters.tediId));
	if (filters.source) conditions.push(eq(costs.source, filters.source));
	if (filters.model) {
		// People see provider deployment ids (us.amazon.nova-micro-v1:0) in the
		// chat picker and on provider cards; rows store the normalized model.
		conditions.push(
			or(eq(costs.model, filters.model), eq(costs.deployment, filters.model))!,
		);
	}
	if (filters.includeUnattributed === false) {
		// "unattributed" is now a sessionType value (no tedi/kernel metadata on the
		// source gateway log row), not a sentinel `source` string.
		conditions.push(ne(costs.sessionType, "unattributed"));
	}
	if (filters.cursor) {
		conditions.push(
			or(
				lt(costs.snapshotAt, filters.cursor.snapshotAt),
				and(
					eq(costs.snapshotAt, filters.cursor.snapshotAt),
					lt(costs.id, filters.cursor.id),
				),
			)!,
		);
	}

	return conditions;
}

async function readOrgCallCostLedger(
	db: DbClient,
	filters: UsageLedgerFilters,
	relation = effectiveCallCostsRelation(),
) {
	const conditions = callCostLedgerConditions(filters, tediCallCosts);
	// The insertion sequence belongs to core settlement, not the public ledger.
	const { sequence: _sequence, ...columns } = getColumns(tediCallCosts);
	const rows = await db
		.select({
			...columns,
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
