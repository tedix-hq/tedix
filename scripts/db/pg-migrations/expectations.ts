export interface ReviewedIndexKeyExpectation {
	pos: number;
	column: string | null;
	opclass: string;
	opclassSchema: string;
	extension: string | null;
	extensionVersion: string | null;
}

export interface ReviewedIndexExpectation {
	kind: "index";
	schema: string;
	tableSchema: string;
	table: string;
	name: string;
	method: string;
	unique: boolean;
	concurrently: boolean;
	expectedIndexDef: string;
	expectedExprs: string | null;
	expectedPred: string | null;
	expectedKeys: readonly ReviewedIndexKeyExpectation[];
}

export interface ReviewedExtensionExpectation {
	kind: "extension";
	name: string;
	schema: string;
	version: string;
}

export interface ReviewedTableColumnExpectation {
	name: string;
	/** format_type(atttypid, atttypmod) */
	dataType: string;
	udtSchema: string;
	udtName: string;
	nullable: boolean;
	/** pg_get_expr(adbin, adrelid), as information_schema.columns.column_default prints it */
	columnDefault: string | null;
	/** pg_attribute.attidentity ("" when not an identity column) */
	identity: string;
	/** pg_attribute.attgenerated ("" when not generated) */
	generated: string;
}

export interface ReviewedTableExpectation {
	kind: "table";
	schema: string;
	name: string;
	columns: readonly ReviewedTableColumnExpectation[];
	primaryKey: { name: string; columns: readonly string[] };
}

export interface ReviewedForeignKeyExpectation {
	kind: "foreignKey";
	schema: string;
	table: string;
	name: string;
	/** Exact pg_get_constraintdef(oid) output; the constraint must also be convalidated. */
	expectedDef: string;
}

/** A plain text/bigint column with an optional constant default. */
export interface ReviewedPlainColumn {
	/** format_type(atttypid, atttypmod) */
	dataType: "text" | "bigint";
	nullable: boolean;
	/** pg_get_expr(adbin, adrelid), or null for no default */
	columnDefault: string | null;
}
