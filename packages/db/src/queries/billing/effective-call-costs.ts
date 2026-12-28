import { getColumns, type SQL, sql, Subquery } from "drizzle-orm";
import {
	ProviderCostEvidenceProjectionSchema,
	type ProviderCostEvidenceProjection,
} from "@tedix/api-contract/schemas/provider-cost-evidence";
import type { tediCallCosts as archiveCallCosts } from "../../schema/tedi-usage";
import { tediCallCosts } from "../../schema-pg/tables/tedis";
import { snapshotValue } from "./snapshot-json-sql";

export function normalizeEffectiveCallCost<
	T extends typeof archiveCallCosts.$inferSelect,
>(
	row: T & { providerCostEvidence: string | null; sourceRetired: number },
): Omit<T, "providerCostEvidence" | "sourceRetired"> & {
	providerCostEvidence: ProviderCostEvidenceProjection | null;
	sourceRetired: boolean;
} {
	if (row.sourceRetired !== 0 && row.sourceRetired !== 1)
		throw new Error("Invalid retired source flag");
	return {
		...row,
		sourceRetired: row.sourceRetired === 1,
		providerCostEvidence:
			row.providerCostEvidence === null
				? null
				: ProviderCostEvidenceProjectionSchema.parse(
						JSON.parse(row.providerCostEvidence),
					),
	};
}

/**
 * One row per original call, including retained snapshots whose source was
 * deleted. `archivedRows` is a bounded page read from a log partition; a
 * column its rows leave out reads as NULL.
 */
export function effectiveCallCostsRelation(
	archivedRows?: readonly Partial<typeof archiveCallCosts.$inferSelect>[],
	runScope?: { organizationId: string; runIds: SQL },
) {
	const fields = getColumns(tediCallCosts);
	const columns = Object.entries(fields);
	const original = sql.join(
		columns.map(
			([, c]) =>
				sql`original.${sql.identifier(c.name)} AS ${sql.identifier(c.name)}`,
		),
		sql`, `,
	);
	const document = sql`leaf.original_source_snapshot`;
	// Raw: the CTE + UNION ALL is exposed as a shadowing Subquery that the
	// builders cannot construct with these output names.
	const retired = sql.join(
		columns.map(
			([key, c]) =>
				sql`${snapshotValue(document, tediCallCosts, key)} AS ${sql.identifier(c.name)}`,
		),
		sql`, `,
	);
	// Archived pages are filtered and bounded in their store. Join their original
	// values to authority in main; authority tables never move to the logs DB.
	const source =
		archivedRows === undefined
			? sql`tedi_call_costs`
			: sql`(SELECT ${sql.join(
					columns.map(
						([key, c]) =>
							sql`${snapshotValue(sql`value`, tediCallCosts, key)} AS ${sql.identifier(c.name)}`,
					),
					sql`, `,
				)} FROM jsonb_array_elements(${JSON.stringify(archivedRows)}::text::jsonb) AS archived(value))`;
	const snapshotField = (key: string) =>
		snapshotValue(document, undefined, key, true);
	// Apply run scope inside the union: a left join can materialize both arms.
	const liveScope = runScope
		? sql`WHERE original.org_id = ${runScope.organizationId} AND original.run_id IN (${runScope.runIds})`
		: sql.empty();
	const reviewedScope = runScope
		? sql`AND version.original_org_id = ${runScope.organizationId}`
		: sql.empty();
	const retiredScope = runScope
		? sql`AND ${snapshotValue(document, tediCallCosts, "runId")} IN (${runScope.runIds})`
		: sql.empty();
	const evidenceJson = sql`(jsonb_build_object('versionId',leaf.id,'pricingBasis',leaf.pricing_basis,'providerEstimatedCostMicros',leaf.provider_estimated_cost_micros,'basisFactsDigest',leaf.basis_facts_digest,'sourceSnapshotDigest',leaf.original_source_digest,'effectiveCostBasis','reviewed_provider_estimate','originalCostBasis',${snapshotField("costBasis")},'originalCostReason',${snapshotField("costReason")},'originalDataQuality',${snapshotField("dataQuality")},'originalEstimatedCostUsd',${snapshotField("estimatedCostUsd")}))::text`;
	const query = sql`WITH leaf AS (SELECT version.* FROM billing_provider_cost_evidence_versions version WHERE NOT EXISTS
	(SELECT 1 FROM billing_provider_cost_evidence_versions child WHERE child.supersedes_evidence_version_id = version.id) ${reviewedScope})
	SELECT ${original}, leaf.provider_estimated_cost_micros AS reviewed_cost_micros,
	CASE WHEN leaf.id IS NULL THEN NULL ELSE ${evidenceJson} END AS provider_cost_evidence, 0 AS source_retired
	FROM ${source} original LEFT JOIN leaf ON leaf.original_org_id = original.org_id AND leaf.source_call_id = original.id
	AND leaf.source_gateway_id = original.gateway_id AND leaf.gateway_log_id = original.gateway_log_id
	${liveScope}
	UNION ALL SELECT ${retired}, leaf.provider_estimated_cost_micros AS reviewed_cost_micros,
	${evidenceJson} AS provider_cost_evidence, 1 AS source_retired
	FROM leaf WHERE ${Number(archivedRows === undefined)} = 1
	${retiredScope}
	AND NOT EXISTS (SELECT 1 FROM tedi_call_costs original WHERE original.id = leaf.source_call_id)`;
	return new Subquery(query, fields, "tedi_call_costs", false);
}
export const reviewedCostMicros = sql<
	number | null
>`"tedi_call_costs"."reviewed_cost_micros"`;
export const providerCostEvidenceProjection = sql<
	string | null
>`"tedi_call_costs"."provider_cost_evidence"`;
export const sourceRetiredProjection = sql<number>`"tedi_call_costs"."source_retired"`;
export const effectiveCostUsd = sql<
	number | null
>`CASE WHEN ${reviewedCostMicros} IS NOT NULL THEN ${reviewedCostMicros} / 1000000.0 ELSE ${tediCallCosts.estimatedCostUsd} END`;
export const effectiveCostKnown = sql`(${reviewedCostMicros} IS NOT NULL OR (${tediCallCosts.dataQuality} = 'ok' AND ${tediCallCosts.costBasis} != 'unknown' AND ${tediCallCosts.estimatedCostUsd} IS NOT NULL AND ${tediCallCosts.estimatedCostUsd} >= 0))`;
