import { sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";

export function byteLength(content: string): number {
	return new TextEncoder().encode(content).byteLength;
}

/** INSERT … SELECT resolves untyped Postgres parameters to text. */
export function artifactSizeBytes(db: DbClient, content: string): SQL<number> {
	const value = byteLength(content);
	return coreStore(db) === "postgres"
		? sql<number>`${value}::bigint`
		: sql<number>`${value}`;
}
