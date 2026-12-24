import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** Postgres SUM(bigint) is numeric. Keep integral totals in the bigint codec. */
export function wholeSum(sum: SQLWrapper): SQL<number> {
	return sql<number>`(${sum})::bigint`;
}

export function notSame(left: SQLWrapper, right: SQLWrapper): SQL {
	return sql`${left} IS DISTINCT FROM ${right}`;
}

export function gatewayLogSource(source: SQLWrapper): SQL {
	return sql`(${source} = 'ai-gateway-log' OR translate(${source}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE 'ai-gateway-log:%')`;
}
