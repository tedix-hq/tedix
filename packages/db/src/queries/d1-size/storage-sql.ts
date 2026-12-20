import { sql } from "drizzle-orm";

export interface IndexColumn {
	seqno: number;
	cid: number;
	name: string | null;
}

export const identifier = (name: string) =>
	sql.raw(`"${name.replaceAll('"', '""')}"`);

/** Extract only SQLite-validated index expressions/predicate from sqlite_master. */
function indexDefinition(definition: string): {
	terms: string[];
	predicate: string;
} {
	let depth = 0;
	let start = 0;
	const terms: string[] = [];
	for (let i = 0; i < definition.length; i++) {
		const char = definition[i]!;
		if (char === "'" || char === '"' || char === "`" || char === "[") {
			const end = char === "[" ? "]" : char;
			while (++i < definition.length) {
				if (definition[i] !== end) continue;
				if (char !== "[" && definition[i + 1] === end) {
					i++;
					continue;
				}
				break;
			}
		} else if (definition.slice(i, i + 2) === "--") {
			const newline = definition.indexOf("\n", i + 2);
			i = newline < 0 ? definition.length : newline;
		} else if (definition.slice(i, i + 2) === "/*") {
			const end = definition.indexOf("*/", i + 2);
			if (end < 0) throw new Error("Unterminated index comment");
			i = end + 1;
		} else if (char === "(") {
			if (depth++ === 0) start = i + 1;
		} else if (char === "," && depth === 1) {
			terms.push(definition.slice(start, i));
			start = i + 1;
		} else if (char === ")" && --depth === 0) {
			terms.push(definition.slice(start, i));
			const suffix = definition
				.slice(i + 1)
				.trim()
				.replace(/;\s*$/, "");
			if (suffix && !/^WHERE\s/i.test(suffix))
				throw new Error("Unrecognized index suffix");
			return {
				terms: terms.map((term) =>
					term.trim().replace(/\s+(ASC|DESC)\s*$/i, ""),
				),
				predicate: suffix ? suffix.replace(/^WHERE\s+/i, "") : "1",
			};
		}
	}
	throw new Error("Unrecognized index definition");
}

export function columnSizeProjection(
	column: { name: string },
	position: number,
) {
	// length(CAST AS BLOB) measures UTF-8 bytes, including embedded NULs.
	// Integer/real sizes remain textual approximations, explicitly labelled.
	return sql`coalesce(length(CAST(${identifier(column.name)} AS BLOB)), 0) AS ${identifier(`c${position}`)}`;
}

export function indexSizeProjections(
	columns: IndexColumn[],
	ddl: string | null,
	position: number,
) {
	const definition = ddl ? indexDefinition(ddl) : null;
	const sizes = columns.map((column) => {
		if (column.cid === -1) return sql`8`;
		const expression = definition?.terms[column.seqno];
		const term =
			column.name !== null
				? identifier(column.name)
				: expression
					? sql.raw(expression)
					: null;
		if (!term) throw new Error("Unrecognized indexed expression");
		return sql`coalesce(length(CAST((${term}) AS BLOB)), 0)`;
	});
	if (!sizes.length) throw new Error("Index has no visible storage columns");
	const predicate = sql.raw(definition?.predicate ?? "1");
	return [
		sql`CASE WHEN (${predicate}) THEN (${sql.join(sizes, sql` + `)}) ELSE 0 END AS ${identifier(`ib${position}`)}`,
		sql`CASE WHEN (${predicate}) THEN 1 ELSE 0 END AS ${identifier(`ir${position}`)}`,
	];
}
