import { sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../../client";

export function byteLength(content: string): number {
	return new TextEncoder().encode(content).byteLength;
}

/** INSERT … SELECT resolves untyped Postgres parameters to text. */
export function artifactSizeBytes(content: string): SQL<number> {
	const value = byteLength(content);
	return sql<number>`${value}::bigint`;
}
