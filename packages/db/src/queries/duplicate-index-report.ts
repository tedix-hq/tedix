/**
 * Indexes that repeat another index of the same table exactly: the same
 * columns, order, operator classes, collations, included columns, expressions
 * and condition. Reads the Postgres catalog and usage counters only, never a
 * table's rows.
 */
import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export interface DuplicateIndexRow {
	[key: string]: string | number | boolean | null;
	/** Usage counters are kept per server, so a replica has its own. */
	server: "primary" | "replica";
	table: string;
	index: string;
	definition: string;
	keptIndex: string;
	keptDefinition: string;
	keptUnique: boolean;
	/** False when Postgres would not use the index that stays. */
	keptValid: boolean;
	bytes: number;
	keptBytes: number;
	tableBytes: number;
	estimatedRows: number;
	scans: number;
	keptScans: number;
	lastScan: string | null;
	keptLastScan: string | null;
	/** Row changes since `countersSince`; each may write to the index. */
	inserts: number;
	updates: number;
	/** Updates that wrote to no index. */
	hotUpdates: number;
	deletes: number;
	countersSince: string | null;
}

/**
 * One row per index that could go. An index behind a constraint, a unique
 * index and a replica identity are never named as the one to go; of two plain
 * twins the newer is.
 */
export async function readDuplicateIndexes(
	db: DbQueryClient,
): Promise<DuplicateIndexRow[]> {
	return (await db.all(sql`
		SELECT CASE WHEN pg_is_in_recovery() THEN 'replica' ELSE 'primary' END AS server,
			n.nspname || '.' || t.relname AS "table",
			dc.relname AS "index",
			pg_get_indexdef(d.indexrelid) AS definition,
			kc.relname AS "keptIndex",
			pg_get_indexdef(k.indexrelid) AS "keptDefinition",
			k.indisunique AS "keptUnique",
			k.indisvalid AND k.indisready AS "keptValid",
			pg_relation_size(d.indexrelid)::float8 AS bytes,
			pg_relation_size(k.indexrelid)::float8 AS "keptBytes",
			pg_table_size(t.oid)::float8 AS "tableBytes",
			t.reltuples::float8 AS "estimatedRows",
			coalesce(ds.idx_scan, 0)::float8 AS scans,
			coalesce(ks.idx_scan, 0)::float8 AS "keptScans",
			ds.last_idx_scan::text AS "lastScan",
			ks.last_idx_scan::text AS "keptLastScan",
			coalesce(ts.n_tup_ins, 0)::float8 AS inserts,
			coalesce(ts.n_tup_upd, 0)::float8 AS updates,
			coalesce(ts.n_tup_hot_upd, 0)::float8 AS "hotUpdates",
			coalesce(ts.n_tup_del, 0)::float8 AS deletes,
			(SELECT stats_reset::text FROM pg_stat_database
				WHERE datname = current_database()) AS "countersSince"
		FROM pg_index AS d
		INNER JOIN pg_index AS k ON k.indrelid = d.indrelid
			AND k.indexrelid <> d.indexrelid
			AND k.indnkeyatts = d.indnkeyatts
			AND k.indkey::text = d.indkey::text
			AND k.indclass::text = d.indclass::text
			AND k.indcollation::text = d.indcollation::text
			AND k.indoption::text = d.indoption::text
			AND pg_get_expr(k.indexprs, k.indrelid) IS NOT DISTINCT FROM pg_get_expr(d.indexprs, d.indrelid)
			AND pg_get_expr(k.indpred, k.indrelid) IS NOT DISTINCT FROM pg_get_expr(d.indpred, d.indrelid)
		INNER JOIN pg_class AS dc ON dc.oid = d.indexrelid
		INNER JOIN pg_class AS kc ON kc.oid = k.indexrelid AND kc.relam = dc.relam
		INNER JOIN pg_class AS t ON t.oid = d.indrelid
		INNER JOIN pg_namespace AS n ON n.oid = t.relnamespace
		LEFT JOIN pg_stat_all_indexes AS ds ON ds.indexrelid = d.indexrelid
		LEFT JOIN pg_stat_all_indexes AS ks ON ks.indexrelid = k.indexrelid
		LEFT JOIN pg_stat_all_tables AS ts ON ts.relid = t.oid
		WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
			AND NOT d.indisunique AND NOT d.indisreplident
			AND NOT EXISTS (SELECT 1 FROM pg_constraint AS c WHERE c.conindid = d.indexrelid)
			AND (k.indisunique OR k.indexrelid < d.indexrelid)
		ORDER BY bytes DESC, "table", "index", "keptIndex"`)) as DuplicateIndexRow[];
}

/**
 * Work 8dc5fcd1: proof for the pending migration
 * 20261210200213_drop-superseded-catalog-search-indexes. One row for each
 * index it drops and each lower(...) index that replaces one. Remove once the
 * migration is applied.
 */
export async function readCatalogSearchIndexes(db: DbQueryClient) {
	return (await db.all(sql`
		SELECT CASE WHEN pg_is_in_recovery() THEN 'replica' ELSE 'primary' END AS server,
			'catalog search index' AS "check",
			named.role,
			named.name AS "index",
			i.indexrelid IS NOT NULL AS "exists",
			i.indisvalid AS valid,
			i.indisready AS ready,
			pg_relation_size(i.indexrelid)::float8 AS bytes,
			s.idx_scan::float8 AS scans,
			s.last_idx_scan::text AS "lastScan"
		FROM (VALUES
			('dropped', 'app_catalog_search_trgm_idx'),
			('dropped', 'mcp_tools_name_title_trgm_idx'),
			('dropped', 'mcp_tools_description_trgm_idx'),
			('replacement', 'app_catalog_search_lower_trgm_idx'),
			('replacement', 'mcp_tools_name_title_lower_trgm_idx'),
			('replacement', 'mcp_tools_description_lower_trgm_idx')
		) AS named(role, name)
		LEFT JOIN pg_index AS i ON i.indexrelid = to_regclass('catalog.' || named.name)
		LEFT JOIN pg_stat_all_indexes AS s ON s.indexrelid = i.indexrelid
		ORDER BY named.role, named.name`)) as Array<
		Record<string, string | number | boolean | null>
	>;
}
