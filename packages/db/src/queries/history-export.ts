import {
	and,
	asc,
	eq,
	gt,
	gte,
	lt,
	lte,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/sqlite-core";

/** Raw storage rows for evidence, without Drizzle's timestamp/JSON coercion. */
export type HistoryRow = Record<string, unknown>;
export type HistoryRead = (
	sql: string,
	params: (string | number | null)[],
) => Promise<HistoryRow[]>;

export interface HistoryTable {
	table: string;
	time: string | null;
	owner: string;
	indirect?: "skill_runs" | "tedis";
	epoch?: boolean;
	logs: boolean;
}

/** Tenant history plus the dictionaries/checkpoints needed to interpret it. */
export const HISTORY_TABLES: readonly HistoryTable[] = [
	{
		table: "audit_events",
		time: "timestamp",
		owner: "organization_id",
		epoch: true,
		logs: true,
	},
	{
		table: "audit_metadata_refs",
		time: null,
		owner: "organization_id",
		logs: true,
	},
	{
		table: "tedi_runtime_events",
		time: "created_at",
		owner: "organization_id",
		logs: true,
	},
	{
		table: "kernel_runtime_events",
		time: "created_at",
		owner: "organization_id",
		logs: true,
	},
	{
		table: "skill_run_artifacts",
		time: "created_at",
		owner: "run_id",
		indirect: "skill_runs",
		logs: true,
	},
	{
		table: "external_agent_attributions",
		time: "occurred_at",
		owner: "organization_id",
		logs: true,
	},
	{ table: "tedi_call_costs", time: "created_at", owner: "org_id", logs: true },
	{
		table: "kernel_request_events",
		time: "created_at",
		owner: "organization_id",
		logs: true,
	},
	{
		table: "tedi_usage_events",
		time: "created_at",
		owner: "tedi_id",
		indirect: "tedis",
		logs: true,
	},
	{
		table: "widget_events",
		time: "created_at",
		owner: "organization_id",
		logs: true,
	},
	{ table: "work_events", time: "occurred_at", owner: "org_id", logs: false },
];

/** `rowid` is a D1 table's insertion order, used as the page cursor. */
const sequence = sql.identifier("rowid");

function anyIds(column: SQLWrapper, ids: readonly string[]) {
	return sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
}

/** Read the D1 core backup and the D1 log databases through a query callback. */
export function createHistoryReader(source: HistoryRead) {
	const db = new QueryBuilder();
	const read = (query: {
		toSQL(): { sql: string; params: unknown[] };
	}): Promise<HistoryRow[]> => {
		const built = query.toSQL();
		return source(built.sql, built.params as (string | number | null)[]);
	};
	return {
		async owners(table: "skill_runs" | "tedis", organization: string) {
			const ids: string[] = [];
			let after = "";
			while (true) {
				const rows = await read(
					db
						.select({ id: sql`id` })
						.from(sql`${sql.identifier(table)}`)
						.where(
							and(eq(sql`organization_id`, organization), gt(sql`id`, after)),
						)
						.orderBy(asc(sql`id`))
						.limit(500),
				);
				for (const row of rows) ids.push(String(row.id));
				if (rows.length < 500) return ids;
				after = String(rows.at(-1)!.id);
			}
		},
		/** Current organization of each tedi; deleted tedis are absent. */
		async tediOrganizations(ids: readonly string[]) {
			const owners = new Map<string, string>();
			for (let start = 0; start < ids.length; start += 500) {
				const rows = await read(
					db
						.select({
							id: sql`id`,
							organization_id: sql`organization_id`.as("organization_id"),
						})
						.from(sql`tedis`)
						.where(anyIds(sql`id`, ids.slice(start, start + 500))),
				);
				for (const row of rows)
					owners.set(String(row.id), String(row.organization_id));
			}
			return owners;
		},
		/** Every owner's rows after a sequence cursor, for the paced lake export. */
		sequencePage(
			table: HistoryTable,
			params: { after: number; highWater: number },
		) {
			return read(
				db
					.select({ __rowid: sql`${sequence}`.as("__rowid"), row: sql`*` })
					.from(sql`${sql.identifier(table.table)}`)
					.where(
						and(gt(sequence, params.after), lte(sequence, params.highWater)),
					)
					.orderBy(asc(sequence))
					.limit(500),
			);
		},
		async highWater(table: HistoryTable) {
			const rows = await read(
				db
					.select({
						high_water: sql`coalesce(max(${sequence}), 0)`.as("high_water"),
					})
					.from(sql`${sql.identifier(table.table)}`),
			);
			const value = rows[0]?.high_water;
			if (typeof value !== "number" || !Number.isSafeInteger(value))
				throw new Error("Invalid history high water");
			return value;
		},
		page(
			table: HistoryTable,
			params: {
				organization: string;
				from: string;
				to: string;
				after: number;
				highWater: number;
				owners?: string[];
			},
		) {
			const owner = sql.identifier(table.owner);
			const conditions = [
				table.indirect
					? anyIds(owner, params.owners ?? [])
					: eq(owner, params.organization),
				gt(sequence, params.after),
				lte(sequence, params.highWater),
			];
			if (table.time) {
				const column = sql.identifier(table.time);
				const time = table.epoch ? column : sql`julianday(${column})`;
				const bound = (value: string) =>
					table.epoch ? Date.parse(value) / 1000 : sql`julianday(${value})`;
				conditions.push(
					gte(time, bound(params.from)),
					lt(time, bound(params.to)),
				);
			}
			// Execute without Drizzle row decoding: archives retain physical column names and storage values.
			return read(
				db
					.select({ __rowid: sql`${sequence}`.as("__rowid"), row: sql`*` })
					.from(sql`${sql.identifier(table.table)}`)
					.where(and(...conditions))
					.orderBy(asc(sequence))
					.limit(500),
			);
		},
	};
}
