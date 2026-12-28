import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias, type PgTable } from "drizzle-orm/pg-core";
import { apps } from "../../schema-pg/tables/access";

type Columns<K extends string> = Record<K, SQLWrapper>;
type VendorIdentityColumns = Columns<"website" | "name">;
type CatalogInventoryColumns = Columns<
	"mcpToolCount" | "mcpResourceCount" | "mcpPromptCount"
>;
type CatalogRunnableColumns = CatalogInventoryColumns &
	Columns<"connectorType" | "baseUrl" | "mcpEndpointNormalized">;

/**
 * SQL mirror of `extractVendorDomain(website)`: lowercased host without a
 * scheme, path, query, fragment, port or leading `www.`; NULL when empty.
 */
function vendorDomainSql(table: VendorIdentityColumns): SQL {
	const unschemed = sql`replace(replace(lower(trim(${table.website})), 'https://', ''), 'http://', '')`;
	const delimited = sql`replace(replace(replace(${unschemed}, '?', '/'), '#', '/'), ':', '/')`;
	const host = sql`substr(${delimited}, 1, strpos(${delimited} || '/', '/') - 1)`;
	return sql`nullif(substr(${host}, CASE WHEN ${host} LIKE 'www.%' THEN 5 ELSE 1 END), '')`;
}

/**
 * SQL mirror of `normalizeVendorName(name)`: trimmed, lowercased, internal
 * whitespace collapsed (runs of up to 16 characters); NULL when empty.
 */
function vendorNameSql(table: VendorIdentityColumns): SQL {
	const chr = (code: number) => sql`chr(${code})`;
	let collapsed = sql`replace(replace(replace(lower(${table.name}), ${chr(9)}, ' '), ${chr(10)}, ' '), ${chr(13)}, ' ')`;
	for (let pass = 0; pass < 4; pass += 1) {
		collapsed = sql`replace(${collapsed}, '  ', ' ')`;
	}
	return sql`nullif(trim(${collapsed}), '')`;
}

/** `domain|name` vendor key, NULL when either half is missing. */
export function catalogVendorKeySql(table: VendorIdentityColumns): SQL {
	return sql`(${vendorDomainSql(table)} || '|' || ${vendorNameSql(table)})`;
}

/** Discovered MCP tools + resources + prompts. */
export function catalogInventorySql(table: CatalogInventoryColumns): SQL {
	return sql`(coalesce(${table.mcpToolCount}, 0) + coalesce(${table.mcpResourceCount}, 0) + coalesce(${table.mcpPromptCount}, 0))`;
}

/**
 * True when a row is not a first-party directory card and has discovered MCP
 * inventory or is an MCP connector with an endpoint. Mirrors the
 * endpoint/inventory half of the API's `calculateCatalogInstallability`.
 */
export function catalogRunnableSql(table: CatalogRunnableColumns): SQL {
	const connector = sql`coalesce(${table.connectorType}, '')`;
	const inventory = catalogInventorySql(table);
	const hasEndpoint = sql`(coalesce(${table.mcpEndpointNormalized}, '') <> '' OR coalesce(${table.baseUrl}, '') <> '')`;
	return sql`(${connector} <> 'FIRST_PARTY_ECOSYSTEM' AND (${inventory} > 0 OR (${connector} = 'MCP' AND ${hasEndpoint})))`;
}

/**
 * True when a team can add the row now: it is runnable and has a prepared base
 * app. Base apps are few and the subquery is uncorrelated, so it runs once per
 * statement. Mirrors the API's `calculateCatalogInstallability`.
 */
export function catalogPreparedSql(
	table: CatalogRunnableColumns & Columns<"id">,
): SQL {
	return sql`(${table.id} IN (SELECT ${apps.catalogAppId} FROM ${apps} WHERE ${apps.catalogAppId} IS NOT NULL AND ${apps.sourceAppId} IS NULL AND jsonb_path_exists(coalesce(${apps.metadata}, '{}'::jsonb), '$.mcpConfig.aggregateApps[0]') = false) AND ${catalogRunnableSql(table)})`;
}

export function catalogAlias<T extends object>(table: T, name: string): T {
	return alias(table as unknown as PgTable, name) as unknown as T;
}
