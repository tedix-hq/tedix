import { getColumns } from "drizzle-orm";
import { getTableConfig, type SQLiteTable } from "drizzle-orm/sqlite-core";
import type { WorkspaceTenantScope } from "./router";

/** Rows per import call; each row is one statement inside one transaction. */
export const TENANT_STORE_IMPORT_MAX_ROWS = 1000;

/** A raw SQLite row keyed by SQL column name. */
export type TenantStoreImportRow = Record<
	string,
	string | number | null | ArrayBuffer
>;

export interface TenantStoreImportBatch {
	/** Stable per source chunk; a repeated ID returns the first receipt. */
	batchId: string;
	/** SQL name of a table in the store definition's `importTables`. */
	table: string;
	rows: TenantStoreImportRow[];
}

export interface TenantStoreImportResult {
	batchId: string;
	table: string;
	rowCount: number;
	status: "imported" | "duplicate";
}

/** The one workspace an object serves and when it was first bound. */
export interface TenantStoreIdentity extends WorkspaceTenantScope {
	createdAt: string;
}

export interface TenantStoreDescription extends TenantStoreIdentity {
	migrations: string[];
}

/** Schema chain and import targets one TenantStore class serves. */
export interface TenantStoreDefinition {
	migrations: Record<string, string>;
	/** Tables `importRowsSync` may load, keyed by SQL table name. */
	importTables: Record<string, SQLiteTable>;
}

/** Scope columns that imported rows must match when a table has them. */
const SCOPE_COLUMNS = {
	organization_id: "organizationId",
	org_id: "organizationId",
	workspace_id: "workspaceId",
} as const satisfies Record<string, keyof WorkspaceTenantScope>;

export function validateImportBatch(
	batch: TenantStoreImportBatch,
	importTables: TenantStoreDefinition["importTables"],
): SQLiteTable {
	if (!batch.batchId?.trim()) {
		throw new Error("TenantStore import requires batchId");
	}
	const table = importTables[batch.table];
	if (!table) {
		throw new Error(`TenantStore cannot import table ${batch.table}`);
	}
	if (batch.rows.length > TENANT_STORE_IMPORT_MAX_ROWS) {
		throw new Error(
			`TenantStore import batch exceeds ${TENANT_STORE_IMPORT_MAX_ROWS} rows`,
		);
	}
	return table;
}

export function buildImportStatements(
	table: SQLiteTable,
	scope: WorkspaceTenantScope,
	rows: TenantStoreImportRow[],
) {
	const { name: tableName } = getTableConfig(table);
	const knownColumns = new Set(
		Object.values(getColumns(table)).map((column) => column.name),
	);
	return rows.map((row) => buildInsert(tableName, knownColumns, scope, row));
}

function buildInsert(
	tableName: string,
	knownColumns: ReadonlySet<string>,
	scope: WorkspaceTenantScope,
	row: TenantStoreImportRow,
): { query: string; values: (string | number | null | ArrayBuffer)[] } {
	const columns = Object.keys(row);
	if (columns.length === 0) {
		throw new Error(`TenantStore import row for ${tableName} is empty`);
	}
	for (const column of columns) {
		if (!knownColumns.has(column)) {
			throw new Error(
				`TenantStore import: ${tableName} has no column ${column}`,
			);
		}
		const value = row[column];
		if (
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number" &&
			!(value instanceof ArrayBuffer)
		) {
			throw new Error(
				`TenantStore import: ${tableName}.${column} has an unsupported value`,
			);
		}
	}
	for (const [column, key] of Object.entries(SCOPE_COLUMNS)) {
		if (knownColumns.has(column) && row[column] !== scope[key]) {
			throw new Error(
				`TenantStore import: ${tableName}.${column} is outside this workspace`,
			);
		}
	}
	return {
		query: `INSERT INTO "${tableName}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		values: columns.map((column) => row[column] ?? null),
	};
}
