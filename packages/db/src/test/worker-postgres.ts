import { sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../client";
import { createPostgresStore } from "../core-store/postgres";
import { getPostgresRelations } from "../schema-pg/relations";
import { invalidateAuthContextCache } from "../queries/auth-context-cache";
import { batchNonEmpty } from "../utils/batch";

/**
 * The core database of a workerd suite, for seeding and reading rows from a
 * test. The suite runs `worker-postgres-global-setup.ts` and binds its URL as
 * CORE_DATABASE_URL, with CORE_STORE=postgres.
 */
export function workerCorePostgres(url: string) {
	const seedUrl = new URL(url);
	seedUrl.searchParams.set("options", "-c session_replication_role=replica");
	// A socket belongs to the Durable Object that opened it, and tests also run
	// inside one, so every use opens its own client. Idle ones close themselves.
	const open = (target: string): DbClient =>
		createPostgresStore(target, undefined, undefined, getPostgresRelations())
			.db;

	/** `?` takes the next value and `?2` the second. */
	const parse = (text: string, values: unknown[]): SQL => {
		let next = 0;
		return sql.join(
			text.split(/\?(\d*)/).map((part, index) => {
				if (index % 2 === 0) return sql.raw(part);
				const position = part ? Number(part) - 1 : next++;
				if (position >= values.length)
					throw new Error(`Missing value ${position + 1}: ${text}`);
				return sql`${values[position]}`;
			}),
		);
	};
	const runAll = async (queries: SQL[]): Promise<void> => {
		const db = open(seedUrl.href);
		await db.batch(batchNonEmpty(queries.map((query) => db.run(query))));
		// Triggers would have advanced the fence that cached roles depend on.
		await invalidateAuthContextCache(db);
	};
	const statement = (text: string, ...values: unknown[]) => {
		const query = parse(text, values);
		return {
			query,
			async run(): Promise<void> {
				await runAll([query]);
			},
			async all<T extends object = Record<string, unknown>>(): Promise<{
				results: T[];
			}> {
				return { results: await open(seedUrl.href).all<T>(query) };
			},
			async first<
				T extends object = Record<string, unknown>,
			>(): Promise<T | null> {
				return (await open(seedUrl.href).all<T>(query))[0] ?? null;
			},
		};
	};
	return {
		/** The database as the Worker uses it. */
		get db(): DbClient {
			return open(url);
		},
		/** Skips triggers, so a case can seed a row without its history. */
		get seed(): DbClient {
			return open(seedUrl.href);
		},
		/** One seed or read statement. */
		statement,
		/** Run seed statements in one transaction. */
		async batch(statements: { query: SQL }[]): Promise<void> {
			await runAll(statements.map(({ query }) => query));
		},
		/** Empty every table a case filled. */
		async reset(): Promise<void> {
			await open(seedUrl.href).run(sql`SELECT fixture_reset()`);
		},
	};
}
