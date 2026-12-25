import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { type DbQueryClient } from "@tedix/db/query-client";

export function readRuntimeReplicaFirst<T>(
	env: CoreStoreEnv,
	read: (db: DbQueryClient) => Promise<T>,
): Promise<T> {
	return read(coreQueryDb(env));
}
