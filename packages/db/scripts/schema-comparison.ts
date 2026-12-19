import type { SchemaDescription } from "./schema-description";
import type { SchemaColumn } from "./schema-introspection";

export type SchemaDifference =
	| { kind: "missing_table"; table: string }
	| { kind: "unexpected_table"; table: string }
	| { kind: "missing_column"; table: string; column: string }
	| { kind: "unexpected_column"; table: string; column: string }
	| {
			kind: "column_changed";
			table: string;
			column: string;
			field: "type" | "notNull" | "default" | "primaryKey";
			expected: string;
			actual: string;
	  }
	| { kind: "missing_index"; index: string; table: string }
	| { kind: "unexpected_index"; index: string; table: string }
	| { kind: "index_changed"; index: string; expected: string; actual: string }
	| { kind: "missing_object"; object: string; objectType: string }
	| { kind: "unexpected_object"; object: string; objectType: string }
	| {
			kind: "object_changed";
			object: string;
			expected: string;
			actual: string;
	  };

function compareColumns(
	table: string,
	expected: readonly SchemaColumn[],
	actual: readonly SchemaColumn[],
): SchemaDifference[] {
	const differences: SchemaDifference[] = [];
	const actualByName = new Map(actual.map((column) => [column.name, column]));
	const expectedNames = new Set(expected.map((column) => column.name));

	for (const column of expected) {
		const live = actualByName.get(column.name);
		if (!live) {
			differences.push({ kind: "missing_column", table, column: column.name });
			continue;
		}
		if (live.type !== column.type) {
			differences.push({
				kind: "column_changed",
				table,
				column: column.name,
				field: "type",
				expected: column.type,
				actual: live.type,
			});
		}
		if (live.notNull !== column.notNull) {
			differences.push({
				kind: "column_changed",
				table,
				column: column.name,
				field: "notNull",
				expected: String(column.notNull),
				actual: String(live.notNull),
			});
		}
		if ((live.defaultValue ?? "") !== (column.defaultValue ?? "")) {
			differences.push({
				kind: "column_changed",
				table,
				column: column.name,
				field: "default",
				expected: column.defaultValue ?? "<none>",
				actual: live.defaultValue ?? "<none>",
			});
		}
		if (live.primaryKey !== column.primaryKey) {
			differences.push({
				kind: "column_changed",
				table,
				column: column.name,
				field: "primaryKey",
				expected: String(column.primaryKey),
				actual: String(live.primaryKey),
			});
		}
	}

	for (const column of actual) {
		if (!expectedNames.has(column.name)) {
			differences.push({
				kind: "unexpected_column",
				table,
				column: column.name,
			});
		}
	}

	return differences;
}

/**
 * Compare the declared schema against the live one.
 *
 * `expected` is what the reviewed migration chain builds; `actual` is what
 * production reports. An empty result is the only thing that certifies a clean
 * schema — the caller must never treat a thrown error or an unobtainable
 * description as an empty diff.
 */
export function compareSchemaDescriptions(
	expected: SchemaDescription,
	actual: SchemaDescription,
): SchemaDifference[] {
	const differences: SchemaDifference[] = [];

	const actualTables = new Map(
		actual.tables.map((table) => [table.name, table]),
	);
	const expectedTables = new Map(
		expected.tables.map((table) => [table.name, table]),
	);
	for (const table of expected.tables) {
		const live = actualTables.get(table.name);
		if (!live) {
			differences.push({ kind: "missing_table", table: table.name });
			continue;
		}
		differences.push(
			...compareColumns(table.name, table.columns, live.columns),
		);
	}
	for (const table of actual.tables) {
		if (!expectedTables.has(table.name)) {
			differences.push({ kind: "unexpected_table", table: table.name });
		}
	}

	const actualIndexes = new Map(
		actual.indexes.map((index) => [index.name, index]),
	);
	const expectedIndexes = new Map(
		expected.indexes.map((index) => [index.name, index]),
	);
	for (const index of expected.indexes) {
		const live = actualIndexes.get(index.name);
		if (!live) {
			differences.push({
				kind: "missing_index",
				index: index.name,
				table: index.table,
			});
			continue;
		}
		if (live.definition !== index.definition) {
			differences.push({
				kind: "index_changed",
				index: index.name,
				expected: index.definition,
				actual: live.definition,
			});
		}
	}
	for (const index of actual.indexes) {
		if (!expectedIndexes.has(index.name)) {
			differences.push({
				kind: "unexpected_index",
				index: index.name,
				table: index.table,
			});
		}
	}

	const actualObjects = new Map(
		actual.objects.map((object) => [object.name, object]),
	);
	const expectedObjects = new Map(
		expected.objects.map((object) => [object.name, object]),
	);
	for (const object of expected.objects) {
		const live = actualObjects.get(object.name);
		if (!live) {
			differences.push({
				kind: "missing_object",
				object: object.name,
				objectType: object.type,
			});
			continue;
		}
		if (live.definition !== object.definition) {
			differences.push({
				kind: "object_changed",
				object: object.name,
				expected: object.definition,
				actual: live.definition,
			});
		}
	}
	for (const object of actual.objects) {
		if (!expectedObjects.has(object.name)) {
			differences.push({
				kind: "unexpected_object",
				object: object.name,
				objectType: object.type,
			});
		}
	}

	return differences;
}

/** One operator-readable line per difference. */
function renderSchemaDifference(difference: SchemaDifference): string {
	switch (difference.kind) {
		case "missing_table":
			return `table ${difference.table} is declared but MISSING from live D1`;
		case "unexpected_table":
			return `table ${difference.table} exists in live D1 but is not declared`;
		case "missing_column":
			return `column ${difference.table}.${difference.column} is declared but MISSING from live D1`;
		case "unexpected_column":
			return `column ${difference.table}.${difference.column} exists in live D1 but is not declared`;
		case "column_changed":
			return `column ${difference.table}.${difference.column} ${difference.field}: declared ${difference.expected}, live ${difference.actual}`;
		case "missing_index":
			return `index ${difference.index} on ${difference.table} is declared but MISSING from live D1`;
		case "unexpected_index":
			return `index ${difference.index} on ${difference.table} exists in live D1 but is not declared`;
		case "index_changed":
			return `index ${difference.index} differs:\n  declared: ${difference.expected}\n  live:     ${difference.actual}`;
		case "missing_object":
			return `${difference.objectType} ${difference.object} is declared but MISSING from live D1`;
		case "unexpected_object":
			return `${difference.objectType} ${difference.object} exists in live D1 but is not declared`;
		case "object_changed":
			return `object ${difference.object} differs:\n  declared: ${difference.expected}\n  live:     ${difference.actual}`;
	}
}

export function renderSchemaDifferences(
	differences: readonly SchemaDifference[],
): string {
	return differences.map(renderSchemaDifference).join("\n");
}
