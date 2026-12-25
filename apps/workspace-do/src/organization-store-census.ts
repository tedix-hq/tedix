import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";

type StoreCensus = ReturnType<typeof storeCensus>;

export function tableNames(sql: SqlStorage) {
	return sql
		.exec<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table'
				AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
		)
		.toArray()
		.map((row) => row.name);
}

/** Rows per table, plus the IDs whose state only this store may know. */
export function storeCensus(sql: SqlStorage) {
	const names = tableNames(sql);
	const ids = (table: string, query: string) =>
		names.includes(table)
			? sql
					.exec<{ id: string }>(query)
					.toArray()
					.map((row) => row.id)
			: [];
	return {
		tables: names.map((name) => ({
			name,
			rows: sql
				.exec<{ total: number }>(`SELECT count(*) AS total FROM "${name}"`)
				.one().total,
		})),
		closedSessionIds: ids(
			"agent_sessions",
			"SELECT session_id AS id FROM agent_sessions WHERE state != 'active'",
		),
		waitingResponseIds: ids(
			"pending_mirrors",
			"SELECT response_id AS id FROM pending_mirrors",
		),
	};
}

type Unavailable = { error: "unavailable" };

/** Reads each named organization store; the IDs come from the provider's inventory. */
export function readOrganizationStoreCensus(
	env: WorkspaceEnv,
	objectIds: string[],
): Promise<Array<StoreCensus | Unavailable>> {
	return readStores<StoreCensus>(env, "ORGANIZATION_INTERACTIONS", objectIds);
}

/** Table names of each organization log store. Opening one applies its schema. */
export function readOrganizationLogCensus(
	env: WorkspaceEnv,
	objectIds: string[],
): Promise<Array<{ tables: string[] } | Unavailable>> {
	return readStores<{ tables: string[] }>(env, "ORGANIZATION_LOG", objectIds);
}

function readStores<T>(
	env: WorkspaceEnv,
	name: "ORGANIZATION_INTERACTIONS" | "ORGANIZATION_LOG",
	objectIds: string[],
): Promise<Array<T | Unavailable>> {
	if (objectIds.length > 100)
		throw new Error("The store census accepts at most 100 object IDs");
	const binding = (env as Partial<Record<typeof name, DurableObjectNamespace>>)[
		name
	];
	if (!binding) throw new Error(`${name} is unavailable`);
	const namespace = durableObjectNamespace(binding, env);
	return Promise.all(
		objectIds.map(async (objectId) => {
			try {
				const stub = namespace.get(
					durableObjectIdFromString(binding, env, objectId),
				) as unknown as { census(): Promise<T> };
				return await stub.census();
			} catch {
				return { error: "unavailable" as const };
			}
		}),
	);
}
