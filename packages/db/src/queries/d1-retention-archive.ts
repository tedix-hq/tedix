import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getColumns } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { ParquetColumnSpec } from "../utils/parquet-schema";
import type { D1RetentionTableSpec } from "./d1-retention-tables";

/** Return `[currentMonth, ...next monthsAhead]` in UTC `YYYY-MM` form. */
export function upcomingRetentionMonths(now: Date, monthsAhead = 2): string[] {
	const months: string[] = [];
	const year = now.getUTCFullYear();
	const monthIndex = now.getUTCMonth();
	for (let offset = 0; offset <= monthsAhead; offset++) {
		const d = new Date(Date.UTC(year, monthIndex + offset, 1));
		months.push(
			`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`,
		);
	}
	return months;
}

/** Build flat Parquet column specs for a retention table (excluding generated columns). */
export function parquetColumnsForRetentionTable(
	tableSpec: D1RetentionTableSpec,
): ParquetColumnSpec[] {
	const columns = Object.values(
		getColumns(tableSpec.table),
	) as AnySQLiteColumn[];
	return columns
		.filter((col) => !col.generated)
		.map((col) => {
			if (col.dataType === "object date" || col.dataType === "boolean")
				return { name: col.name, type: "int64" };
			if (col.dataType === "number" || col.dataType === "bigint")
				return { name: col.name, type: "double" };
			return { name: col.name, type: "string" };
		});
}

/** Convert a decoded raw Parquet row back into its Drizzle camelCase row shape. */
export function hydrateRetentionArchiveRow(
	tableSpec: D1RetentionTableSpec,
	raw: Record<string, JsonValue>,
): Record<string, unknown> {
	const entries = Object.entries(getColumns(tableSpec.table)) as Array<
		[string, AnySQLiteColumn]
	>;
	const hydrated: Record<string, unknown> = {};
	for (const [propKey, col] of entries) {
		if (col.generated) {
			hydrated[propKey] = null;
			continue;
		}
		const val = raw[col.name] ?? null;
		if (val === null || val === undefined) {
			hydrated[propKey] = null;
			continue;
		}
		if (col.dataType === "object date") {
			hydrated[propKey] = new Date(Number(val) * 1000);
		} else if (col.dataType === "object json") {
			hydrated[propKey] = typeof val === "string" ? JSON.parse(val) : val;
		} else if (col.dataType === "boolean") {
			hydrated[propKey] = Boolean(val);
		} else if (col.dataType.startsWith("number ")) {
			// Parquet v1 can store Drizzle's tagged numeric columns as strings.
			hydrated[propKey] = Number(val);
		} else {
			hydrated[propKey] = val;
		}
	}
	return hydrated;
}
