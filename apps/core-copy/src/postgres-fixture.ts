import { randomUUID } from "node:crypto";
import {
	startLocalPostgres,
	type LocalPostgres,
} from "@tedix/db/test/local-postgres";
import {
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import type postgres from "postgres";
import { hyperdriveQuery } from "./hyperdrive-query";

export interface CopyPostgresFixture {
	connectionString: string;
	exec(text: string): Promise<void>;
	query<T = Record<string, unknown>>(
		text: string,
		params?: unknown[],
	): Promise<{ rows: T[] }>;
	copyQuery: ReturnType<typeof hyperdriveQuery>["copyQuery"];
	onNotice?: (notice: postgres.Notice) => void;
}

export function copyPostgresServer() {
	let server: Promise<LocalPostgres> | undefined;
	return {
		async withPg<T>(
			run: (engine: CopyPostgresFixture) => Promise<T>,
			schema: "empty" | "migrated" = "empty",
		): Promise<T> {
			const url = process.env.TEST_POSTGRES_URL
				? testPostgresUrl()
				: (
						await (server ??= startLocalPostgres({
							container: `tedix-copy-test-${randomUUID()}`,
							settings: ["fsync=off"],
						}))
					).url;
			const database = await createIsolatedDatabase(
				url,
				schema === "migrated" ? await migratedTemplate(url) : undefined,
			);
			const client = hyperdriveQuery(database.url, (notice) =>
				engine.onNotice?.(notice),
			);
			const engine: CopyPostgresFixture = {
				connectionString: database.url,
				exec: async (text) => {
					await client.query(text, []);
				},
				query: async <Row>(text: string, params: unknown[] = []) => {
					const { rows } = await client.query(text, params);
					return { rows: rows.map((row) => ({ ...row }) as Row) };
				},
				copyQuery: client.copyQuery,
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
			const local = await server?.catch(() => undefined);
			local?.stop({ remove: true });
		},
	};
}
