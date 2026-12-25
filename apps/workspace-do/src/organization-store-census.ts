import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";

type StoreCensus = ReturnType<typeof storeCensus>;

function tableNames(sql: SqlStorage) {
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

/** Reads each named organization store; the IDs come from the provider's inventory. */
export function readOrganizationStoreCensus(
	env: WorkspaceEnv,
	objectIds: string[],
): Promise<Array<StoreCensus | { error: "unavailable" }>> {
	if (objectIds.length > 100)
		throw new Error("The store census accepts at most 100 object IDs");
	const binding = (
		env as WorkspaceEnv & { ORGANIZATION_INTERACTIONS?: DurableObjectNamespace }
	).ORGANIZATION_INTERACTIONS;
	if (!binding) throw new Error("Organization Work store is unavailable");
	const namespace = durableObjectNamespace(binding, env);
	return Promise.all(
		objectIds.map(async (objectId) => {
			try {
				const stub = namespace.get(
					durableObjectIdFromString(binding, env, objectId),
				) as unknown as { census(): Promise<StoreCensus> };
				return await stub.census();
			} catch {
				return { error: "unavailable" as const };
			}
		}),
	);
}
