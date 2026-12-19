import { type SQL, sql } from "drizzle-orm";
import { alias as pgAlias, type PgTable } from "drizzle-orm/pg-core";
import {
	alias as sqliteAlias,
	type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { coreStore } from "../../core-store/dialect";
import type { appCatalog } from "../../schema/catalog";

type VendorIdentityColumns = Pick<typeof appCatalog, "website" | "name">;
type CatalogInventoryColumns = Pick<
	typeof appCatalog,
	"mcpToolCount" | "mcpResourceCount" | "mcpPromptCount"
>;
type CatalogRunnableColumns = CatalogInventoryColumns &
	Pick<
		typeof appCatalog,
		"connectorType" | "baseUrl" | "mcpEndpointNormalized"
	>;

/**
 * SQL mirror of `extractVendorDomain(website)`: lowercased host without a
 * scheme, path, query, fragment, port or leading `www.`; NULL when empty.
 */
function vendorDomainSql(db: object, table: VendorIdentityColumns): SQL {
	const postgres = coreStore(db) === "postgres";
	const unschemed = sql`replace(replace(lower(trim(${table.website})), 'https://', ''), 'http://', '')`;
	const delimited = sql`replace(replace(replace(${unschemed}, '?', '/'), '#', '/'), ':', '/')`;
	const host = postgres
		? sql`substr(${delimited}, 1, strpos(${delimited} || '/', '/') - 1)`
		: sql`substr(${delimited}, 1, instr(${delimited} || '/', '/') - 1)`;
	return sql`nullif(substr(${host}, CASE WHEN ${host} LIKE 'www.%' THEN 5 ELSE 1 END), '')`;
}

/**
 * SQL mirror of `normalizeVendorName(name)`: trimmed, lowercased, internal
 * whitespace collapsed (runs of up to 16 characters); NULL when empty.
 */
function vendorNameSql(db: object, table: VendorIdentityColumns): SQL {
	const postgres = coreStore(db) === "postgres";
	const chr = (code: number) =>
		postgres ? sql`chr(${code})` : sql`char(${code})`;
	let collapsed = sql`replace(replace(replace(lower(${table.name}), ${chr(9)}, ' '), ${chr(10)}, ' '), ${chr(13)}, ' ')`;
	for (let pass = 0; pass < 4; pass += 1) {
		collapsed = sql`replace(${collapsed}, '  ', ' ')`;
	}
	return sql`nullif(trim(${collapsed}), '')`;
}

/** `domain|name` vendor key, NULL when either half is missing. */
export function catalogVendorKeySql(
	db: object,
	table: VendorIdentityColumns,
): SQL {
	return sql`(${vendorDomainSql(db, table)} || '|' || ${vendorNameSql(db, table)})`;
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

export function catalogAlias<T extends SQLiteTable>(
	db: object,
	table: T,
	name: string,
): T {
	return (coreStore(db) === "d1"
		? sqliteAlias(table, name)
		: pgAlias(table as unknown as PgTable, name)) as unknown as T;
}
