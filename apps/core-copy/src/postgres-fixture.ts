import setupTestPostgres from "@tedix/db/test/postgres-global-setup";
import {
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import { hyperdriveQuery } from "./hyperdrive-query";

export interface CopyPostgresFixture {
	connectionString: string;
	exec(text: string): Promise<void>;
	query<T = Record<string, unknown>>(
		text: string,
		params?: unknown[],
	): Promise<{ rows: T[] }>;
}

export function copyPostgresServer() {
	let server: ReturnType<typeof setupTestPostgres> | undefined;
	return {
		async withPg<T>(
			run: (engine: CopyPostgresFixture) => Promise<T>,
			schema: "empty" | "migrated" = "empty",
		): Promise<T> {
			await (server ??= setupTestPostgres());
			const url = testPostgresUrl();
			const database = await createIsolatedDatabase(
				url,
				schema === "migrated" ? await migratedTemplate(url) : undefined,
			);
			const client = hyperdriveQuery(database.url);
			const engine: CopyPostgresFixture = {
				connectionString: database.url,
				exec: async (text) => {
					await client.query(text, []);
				},
				query: async <Row>(text: string, params: unknown[] = []) => {
					const { rows } = await client.query(text, params);
					return { rows: rows.map((row) => ({ ...row }) as Row) };
				},
			};
			try {
				return await run(engine);
			} finally {
				try {
					await client.end();
				} finally {
					await database.drop();
				}
			}
		},
		async close() {
			const stop = await server?.catch(() => undefined);
			await stop?.();
		},
	};
}
