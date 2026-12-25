import {
	and,
	asc,
	eq,
	getColumns,
	gt,
	gte,
	lt,
	lte,
	type SQL,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { QueryBuilder } from "drizzle-orm/sqlite-core";
import * as core from "../schema-pg/core";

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

/** Read a D1 log database, or the archive lake's frozen D1 export, through a query callback. */
export function createHistoryReader(source: HistoryRead) {
	const db = new QueryBuilder();
	const read = (query: {
		toSQL(): { sql: string; params: unknown[] };
	}): Promise<HistoryRow[]> => {
		const built = query.toSQL();
		return source(built.sql, built.params as (string | number | null)[]);
	};
	return {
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

const CORE_TABLES: Readonly<Record<string, PgTable>> = {
	audit_events: core.auditEvents,
	audit_metadata_refs: core.auditMetadataRefs,
	tedi_runtime_events: core.tediRuntimeEvents,
	kernel_runtime_events: core.kernelRuntimeEvents,
	skill_run_artifacts: core.skillRunArtifacts,
	external_agent_attributions: core.externalAgentAttributions,
	tedi_call_costs: core.tediCallCosts,
	kernel_request_events: core.kernelRequestEvents,
	tedi_usage_events: core.tediUsageEvents,
	widget_events: core.widgetEvents,
	work_events: core.workEvents,
	skill_runs: core.skillRuns,
	tedis: core.tedis,
};

/**
 * Read one organization's history from the core Postgres database.
 *
 * Rows arrive as one JSON text column, so no driver decodes them. They have
 * the shape of the logs databases and archives: JSON columns as text, epoch
 * seconds for timestamps and 0 or 1 for booleans.
 */
export function createPostgresHistoryReader(source: HistoryRead) {
	const dialect = new PgDialect();
	/** Read up to one page of a subquery named `page`. */
	const read = async (page: SQL): Promise<HistoryRow[]> => {
		const query = dialect.sqlToQuery(
			sql`SELECT row_to_json(page)::text AS row FROM (${page} LIMIT 500) AS page`,
		);
		const rows = await source(
			query.sql,
			query.params as (string | number | null)[],
		);
		return rows.map((row) => JSON.parse(String(row.row)) as HistoryRow);
	};
	const coreTable = (name: string) => {
		const table = CORE_TABLES[name];
		if (!table) throw new Error(`Unknown core history table ${name}`);
		return table;
	};
	const projection = (table: PgTable) =>
		sql.join(
			Object.values(getColumns(table)).map((column) => {
				const type = column.getSQLType();
				const value =
					type === "jsonb"
						? sql`${column}::text`
						: type.startsWith("timestamp")
							? sql`extract(epoch FROM ${column})::double precision`
							: type === "boolean"
								? sql`${column}::integer`
								: sql`${column}`;
				return sql`${value} AS ${sql.identifier(column.name)}`;
			}),
			sql`, `,
		);
	return {
		async owners(table: "skill_runs" | "tedis", organization: string) {
			const ids: string[] = [];
			while (true) {
				const rows = await read(
					sql`SELECT id FROM ${coreTable(table)} WHERE organization_id = ${organization} AND id > ${ids.at(-1) ?? ""} ORDER BY id`,
				);
				for (const row of rows) ids.push(String(row.id));
				if (rows.length < 500) return ids;
			}
		},
		/** The next rows in `postgresHistoryKey` order after the key `after`. */
		page(
			table: HistoryTable,
			params: { organization: string; from: string; to: string; after: string },
		) {
			const owner = sql.identifier(table.owner);
			const key = sql.identifier(postgresHistoryKey(table));
			const conditions = [
				table.indirect
					? sql`${owner} IN (SELECT id FROM ${coreTable(table.indirect)} WHERE organization_id = ${params.organization})`
					: eq(owner, params.organization),
				gt(key, params.after),
			];
			if (table.time) {
				const column = sql.identifier(table.time);
				// Text times without a zone are UTC, whatever the session's zone is.
				const time = table.epoch
					? sql`${column}`
					: sql`(CASE WHEN ${column} ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${column} ELSE ${column} || 'Z' END)::timestamptz`;
				conditions.push(
					gte(time, sql`${params.from}::timestamptz`),
					lt(time, sql`${params.to}::timestamptz`),
				);
			}
			const source = coreTable(table.table);
			return read(
				sql`SELECT ${projection(source)} FROM ${source} WHERE ${and(...conditions)} ORDER BY ${key}`,
			);
		},
	};
}

/** Unique within one organization: the dictionary's key is (organization, ref). */
export function postgresHistoryKey(table: HistoryTable): string {
	return table.table === "audit_metadata_refs" ? "ref" : "id";
}
