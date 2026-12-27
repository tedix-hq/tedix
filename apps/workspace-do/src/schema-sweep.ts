import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import type { WorkspaceRpc } from "./workspace-rpc";
import type { WorkspaceEnv } from "./env";
import { WORKSPACE_SCHEMA_VERSION } from "./workspace-schema";

/** Rows of the unread copy of Postgres Home pages; null without its table. */
export function countHomePageCopies(sql: SqlStorage): number | null {
	if (
		!sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_home_pages'",
			)
			.toArray().length
	)
		return null;
	return sql
		.exec<{ total: number }>(
			"SELECT count(*) AS total FROM personal_home_pages",
		)
		.one().total;
}

/** One page from the provider's complete WORKSPACE namespace object inventory. */
export async function sweepWorkspaceSchemaVersions(
	env: WorkspaceEnv,
	objectIds: string[],
) {
	if (objectIds.length > 100)
		throw new Error("Schema sweep accepts at most 100 object IDs per page");
	const namespace = durableObjectNamespace(env.WORKSPACE, env);
	const stores = await Promise.all(
		objectIds.map(async (objectId) => {
			try {
				const id = durableObjectIdFromString(env.WORKSPACE, env, objectId);
				const stub = namespace.get(id) as unknown as WorkspaceRpc;
				return await stub.readOwnSchemaVersion();
			} catch {
				return { objectId, error: "unavailable" as const };
			}
		}),
	);
	return { expectedVersion: WORKSPACE_SCHEMA_VERSION, stores };
}
