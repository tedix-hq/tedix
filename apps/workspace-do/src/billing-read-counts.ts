import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedReads } from "@tedix/api-contract/utils/withheld-billing";
import { tableNames } from "./organization-store-census";

/** Rows of one table that name a billing read. No text of a row leaves a store. */
export interface BillingReadCount {
	table: string;
	/** Rows that name a billing read. */
	rows: number;
	/** Of those, rows where one line quotes the read with its figure. */
	quoting: number;
	/** Set when the table could not be read; its counts say nothing then. */
	failed?: true;
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Counts every table and the key-value records, but not the kept originals. */
export function countBillingReads({
	sql,
	kv,
}: Pick<DurableObjectStorage, "sql" | "kv">): BillingReadCount[] {
	const count = (table: string, records: () => Iterable<unknown>) => {
		const total: BillingReadCount = { table, rows: 0, quoting: 0 };
		try {
			for (const record of records()) {
				const text = JSON.stringify(record) ?? "";
				if (!BILLING_FIGURE_TOOLS.some((tool) => text.includes(tool))) continue;
				total.rows++;
				const value = JSON.parse(text) as JsonValue;
				if (withoutQuotedReads(value) !== value) total.quoting++;
			}
		} catch {
			total.failed = true;
		}
		return total;
	};
	return [
		...tableNames(sql)
			.filter((name) => name !== "withheld_records")
			.map((name) =>
				count(name, () => {
					const body = sql
						.exec<{ name: string }>(
							"SELECT name FROM pragma_table_info(?)",
							name,
						)
						.toArray()
						.map((column) => `coalesce(${quoted(column.name)}, '')`)
						.join(" || ' ' || ");
					return sql.exec(
						`SELECT * FROM ${quoted(name)} WHERE ${BILLING_FIGURE_TOOLS.map(
							(tool) => `instr(${body}, '${tool}') > 0`,
						).join(" OR ")}`,
					);
				}),
			),
		count("key-value records", function* () {
			for (const [key, value] of kv.list()) yield [key, value];
		}),
	].filter(({ rows, failed }) => rows > 0 || failed);
}
