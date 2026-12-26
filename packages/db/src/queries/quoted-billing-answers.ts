/**
 * Takes billing answers out of saved Work text (Work bb615848). A task, its
 * history and its notes quote what a billing read returned, also in the lines
 * and tables below the one that names the read. The words stay; the original
 * row goes to `withheld_records` first, which nothing serves.
 *
 * Finished attempts, requests, card versions and answers are not here: the
 * store refuses to change them, and their reads leave quoted answers out.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { sql } from "drizzle-orm";
import { jsonParameter } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { DERIVED_TABLES, QUOTING_TABLES } from "./billing-figure-withholding";

type Row = Record<string, JsonValue>;

interface AnswerTable {
	table: string;
	organization: string;
	created: string;
	/** Columns with text, and columns with JSON. */
	text?: readonly string[];
	json?: readonly string[];
	/** JSON columns that say what has to be reached: their limits are targets. */
	goals?: readonly string[];
}

/**
 * Every table the clean-up of agent runs changes, once each with all its
 * columns: someone may also quote an answer there that no known run read.
 */
function runTables(): AnswerTable[] {
	const tables = new Map<string, AnswerTable>();
	for (const { table, organization, created, text, json } of [
		...QUOTING_TABLES,
		...DERIVED_TABLES,
	]) {
		const known = tables.get(table);
		tables.set(table, {
			table,
			organization,
			created,
			text: [...new Set([...(known?.text ?? []), ...(text ?? [])])],
			json: [...new Set([...(known?.json ?? []), ...(json ?? [])])],
		});
	}
	return [...tables.values()];
}

export const ANSWER_TABLES: readonly AnswerTable[] = [
	{
		table: "work_items",
		organization: "org_id",
		created: "created_at",
		text: ["title", "description", "root_goal", "report"],
		json: ["acceptance_contract", "metadata", "provenance"],
		goals: ["acceptance_contract"],
	},
	{
		table: "work_events",
		organization: "org_id",
		created: "occurred_at",
		json: ["payload"],
	},
	{
		table: "work_attempt_messages",
		organization: "org_id",
		created: "created_at",
		text: ["body"],
	},
	{
		table: "work_attempt_steps",
		organization: "org_id",
		created: "at",
		text: ["text"],
		json: ["choices"],
	},
	{
		table: "work_evidence",
		organization: "org_id",
		created: "submitted_at",
		text: ["label", "review_reason"],
		json: ["metadata"],
	},
	{
		table: "work_agent_sessions",
		organization: "organization_id",
		created: "created_at",
		text: ["label", "summary"],
		json: ["telemetry"],
	},
	...runTables(),
];

const PAGE_ROWS = 500;

/** Saved times are UTC, with or without the zone, or milliseconds. */
const savedAt = (time: JsonValue | undefined) =>
	typeof time === "number"
		? time
		: Date.parse(
				/[zZ]|[+-]\d\d:?\d\d$/.test(String(time))
					? String(time)
					: `${String(time).replace(" ", "T")}Z`,
			);

export interface AnswerPage {
	/** Rows that quote an answer; changed unless only counted. */
	matched: number;
	next: string | null;
}

/** One page of a table: every row that quotes a billing answer loses it. */
export async function withholdQuotedAnswers(
	db: DbQueryClient,
	{ table, organization, created, text, json, goals }: AnswerTable,
	after: string,
	options: {
		now: Date;
		/** Count the rows left from before this time, and change nothing. */
		countBefore?: Date;
	},
): Promise<AnswerPage> {
	const columns = [...(text ?? []), ...(json ?? [])];
	const name = sql.identifier(table);
	const body = sql`concat_ws(' ', ${sql.join(
		columns.map((column) => sql`t.${sql.identifier(column)}`),
		sql`, `,
	)})`;
	const names = sql.join(
		BILLING_FIGURE_TOOLS.map((tool) => sql`strpos(p.body, ${tool}) > 0`),
		sql` OR `,
	);
	const rows =
		(await db.all(sql`SELECT p.id, CASE WHEN ${names} THEN p.record END AS record,
			p.row_version
		FROM (SELECT t.id, ${body} AS body, to_jsonb(t) AS record,
				t.xmin::text AS row_version
			FROM ${name} AS t WHERE t.id > ${after} ORDER BY t.id LIMIT ${PAGE_ROWS}) AS p
		ORDER BY p.id`)) as Array<{
			id: string;
			record: Row | null;
			row_version: string;
		}>;
	const page: AnswerPage = {
		matched: 0,
		next: rows.length === PAGE_ROWS ? rows.at(-1)!.id : null,
	};
	for (const { id, record, row_version } of rows) {
		if (!record) continue;
		const set = columns.flatMap((column) => {
			const value = record[column] ?? null;
			const next = withoutQuotedAnswers(value, goals?.includes(column));
			return next === value
				? []
				: [
						sql`${sql.identifier(column)} = ${
							json?.includes(column) ? jsonParameter(next) : next
						}`,
					];
		});
		if (!set.length) continue;
		if (
			options.countBefore &&
			savedAt(record[created]) >= options.countBefore.getTime()
		)
			continue;
		page.matched++;
		if (options.countBefore) continue;
		// Someone may save the row in between: then both statements find nothing.
		const same = sql`t.id = ${id} AND t.xmin::text = ${row_version}`;
		const source = `core:${table}`;
		await db.batch([
			db.run(sql`INSERT INTO withheld_records
				(id, organization_id, source, source_key, record, source_created_at, withheld_at)
				SELECT ${`${source}:${id}`}, t.${sql.identifier(organization)}, ${source}, t.id,
					to_jsonb(t), t.${sql.identifier(created)}::text, ${options.now.toISOString()}
				FROM ${name} AS t WHERE ${same} FOR UPDATE OF t
				ON CONFLICT (id) DO NOTHING`),
			db.run(
				sql`UPDATE ${name} AS t SET ${sql.join(set, sql`, `)} WHERE ${same}`,
			),
		]);
	}
	return page;
}
