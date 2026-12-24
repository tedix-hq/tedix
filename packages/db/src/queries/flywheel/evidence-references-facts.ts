import { sql } from "drizzle-orm";

/** Rationale evidence that names a durable brain fact. */
export function evidenceReferencesFactsSql() {
	return sql`(
		evidence::text ILIKE '%"factId"%'
		OR evidence::text ILIKE '%"fact_id"%'
		OR evidence::text ILIKE '%"factIds"%'
		OR evidence::text ILIKE '%"fact_ids"%'
		OR evidence::text ILIKE '%"memoryFactId"%'
		OR evidence::text ILIKE '%"memory_fact_id"%'
		OR evidence::text ILIKE '%"memoryFactIds"%'
		OR evidence::text ILIKE '%"memory_fact_ids"%'
		OR evidence::text ILIKE '%"retrievedFactIds"%'
		OR evidence::text ILIKE '%"retrieved_fact_ids"%'
		OR evidence::text ILIKE '%"retrievedFacts"%'
		OR evidence::text ILIKE '%"retrieved_facts"%'
		OR evidence::text ILIKE '%"usedFactIds"%'
		OR evidence::text ILIKE '%"used_fact_ids"%'
		OR evidence::text ILIKE '%"ignoredFactIds"%'
		OR evidence::text ILIKE '%"ignored_fact_ids"%'
		OR evidence::text ILIKE '%"notUsedFactIds"%'
		OR evidence::text ILIKE '%"not_used_fact_ids"%'
		OR evidence::text ILIKE '%"failedFactIds"%'
		OR evidence::text ILIKE '%"failed_fact_ids"%'
	)`;
}
