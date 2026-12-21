import postgres from "postgres";
import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";

type Row = Record<string, unknown>;

/** postgres.js query port over a Hyperdrive connection string. */
export function hyperdriveQuery(
	connectionString: string,
	onnotice?: (notice: postgres.Notice) => void,
): {
	query: PgQuery;
	copyQuery: PgQuery;
	end(): Promise<void>;
} {
	const sql = postgres(connectionString, {
		prepare: true,
		fetch_types: false,
		max: 5,
		onnotice,
	});
	// One reserved connection keeps BEGIN…COMMIT migration files on a single
	// session instead of hopping pooled connections between chunks.
	let reserved: ReturnType<typeof sql.reserve> | undefined;
	const connection = () => (reserved ??= sql.reserve());
	return {
		query: async (text, params) => {
			const conn = await connection();
			// No parameters means postgres.js uses the simple protocol, which
			// accepts the occasional migration chunk holding several statements.
			const rows =
				params.length === 0
					? await conn.unsafe(text)
					: await conn.unsafe(text, params as never[]);
			return { rows: rows as unknown as Row[] };
		},
		copyQuery: async (text, params) => {
			const conn = await connection();
			await conn.unsafe("BEGIN");
			try {
				// Replica mode skips user triggers and foreign-key checks for this
				// transaction only.
				await conn.unsafe("SET LOCAL session_replication_role = replica");
				const rows = await conn.unsafe(text, params as never[]);
				await conn.unsafe("COMMIT");
				return { rows: rows as unknown as Row[] };
			} catch (error) {
				await conn.unsafe("ROLLBACK").catch(() => undefined);
				throw error;
			}
		},
		end: async () => {
			const conn = await reserved?.catch(() => undefined);
			conn?.release();
			await sql.end();
		},
	};
}
