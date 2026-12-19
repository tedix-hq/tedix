import { isRecord } from "@tedix/api-contract/utils/is-record";

export type DataTableColumn = string | DataTableColumnConfig;

interface DataTableColumnConfig {
	header?: unknown;
	label?: unknown;
	field?: unknown;
	key?: unknown;
	accessor?: unknown;
	accessorKey?: unknown;
	id?: unknown;
	format?: "text" | "number" | "currency" | "percent" | "date" | "badge" | null;
	align?: "left" | "center" | "right" | null;
	sortable?: boolean | null;
	width?: string | null;
}

export interface NormalizedDataTableColumn {
	header: string;
	field: string;
	format?: DataTableColumnConfig["format"];
	align?: DataTableColumnConfig["align"];
	sortable?: boolean | null;
	width?: string | null;
}

export function normalizeColumns(
	columns: DataTableColumn[] | null | undefined,
	rows: Record<string, unknown>[],
): NormalizedDataTableColumn[] {
	const inputColumns = Array.isArray(columns) ? columns : [];
	const normalized = inputColumns
		.map((column) => normalizeColumn(column))
		.filter((column): column is NormalizedDataTableColumn => column != null);
	if (normalized.length > 0) return normalized;
	return inferColumns(rows);
}

function normalizeColumn(
	column: DataTableColumn,
): NormalizedDataTableColumn | null {
	if (typeof column === "string") {
		return {
			field: column,
			header: humanizeTableLabel(column),
			sortable: true,
		};
	}
	if (!isRecord(column)) return null;
	const field =
		stringFrom(column.field) ??
		stringFrom(column.key) ??
		stringFrom(column.accessorKey) ??
		stringFrom(column.accessor) ??
		stringFrom(column.id);
	if (!field) return null;
	const header =
		stringFrom(column.header) ??
		stringFrom(column.label) ??
		labelFromObject(column.header) ??
		labelFromObject(column.label) ??
		humanizeTableLabel(field);
	return {
		field,
		header,
		format: isColumnFormat(column.format) ? column.format : undefined,
		align: isColumnAlign(column.align) ? column.align : undefined,
		sortable: typeof column.sortable === "boolean" ? column.sortable : true,
		width: typeof column.width === "string" ? column.width : undefined,
	};
}

function inferColumns(
	rows: Record<string, unknown>[],
): NormalizedDataTableColumn[] {
	const keys = Array.from(
		new Set(
			rows
				.flatMap((row) => Object.keys(row))
				.filter((key) =>
					rows.some((row) => {
						const value = row[key];
						return (
							value == null ||
							typeof value === "string" ||
							typeof value === "number" ||
							typeof value === "boolean"
						);
					}),
				),
		),
	);
	return keys.slice(0, 6).map((key) => ({
		field: key,
		header: humanizeTableLabel(key),
		sortable: true,
	}));
}

function labelFromObject(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	return (
		stringFrom(value.label) ??
		stringFrom(value.name) ??
		stringFrom(value.title) ??
		stringFrom(value.value) ??
		stringFrom(value.key)
	);
}

function stringFrom(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value;
	if (typeof value === "number" || typeof value === "boolean")
		return String(value);
	return undefined;
}

function isColumnFormat(
	value: unknown,
): value is NonNullable<NormalizedDataTableColumn["format"]> {
	return (
		value === "text" ||
		value === "number" ||
		value === "currency" ||
		value === "percent" ||
		value === "date" ||
		value === "badge"
	);
}

function isColumnAlign(
	value: unknown,
): value is NonNullable<NormalizedDataTableColumn["align"]> {
	return value === "left" || value === "center" || value === "right";
}

export function humanizeTableLabel(value: string): string {
	return value
		.replace(/[_-]+/g, " ")
		.replace(/\b[a-z]/g, (match) => match.toUpperCase());
}
